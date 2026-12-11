import express from 'express';
import { parseBearer, safeEqual } from './lib/security.js';
import { safeId, normalizeWhatsAppNumber } from './lib/message.js';

function asyncRoute(handler) {
  return (req, res, next) => Promise.resolve(handler(req, res, next)).catch(next);
}

export function createServer({ config, store, sessions, eventQueue, logger }) {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1);

  if (config.corsOrigins.length) {
    app.use((req, res, next) => {
      const origin = req.headers.origin;
      if (origin && config.corsOrigins.includes(origin)) {
        res.setHeader('Access-Control-Allow-Origin', origin);
        res.setHeader('Vary', 'Origin');
        res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
        res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PATCH, OPTIONS');
      }
      if (req.method === 'OPTIONS') return res.sendStatus(204);
      next();
    });
  }

  app.use(express.json({ limit: '1mb', strict: true }));

  app.get('/health', (req, res) => res.json({ ok: true, service: 'baileys-gateway', time: new Date().toISOString() }));
  app.get('/health/ready', (req, res) => res.json({ ready: true, sessions_loaded: store.listSessions().length }));

  app.use('/api/v1', (req, res, next) => {
    const supplied = parseBearer(req.headers.authorization);
    if (!safeEqual(supplied, config.gatewayApiKey)) return res.status(401).json({ error: 'unauthorized' });
    next();
  });

  app.post('/api/v1/businesses', asyncRoute(async (req, res) => {
    const business_id = safeId(req.body.business_id, 'business_id');
    const record = { business_id, name: String(req.body.name || '').slice(0, 160), updated_at: new Date().toISOString() };
    await store.upsertSession({ session_id: `business_${business_id}`, business_id, account_id: 'business_meta', business_name: record.name, auto_connect: false, connection_status: 'metadata_only' });
    res.status(201).json({ success: true, business: record });
  }));

  app.get('/api/v1/businesses', (req, res) => {
    const unique = new Map();
    for (const session of store.listSessions()) {
      if (!session.account_id.startsWith('business_')) unique.set(session.business_id, { business_id: session.business_id, name: session.business_name || '' });
    }
    res.json({ businesses: [...unique.values()] });
  });

  app.post('/api/v1/sessions', asyncRoute(async (req, res) => {
    const session = await sessions.create(req.body || {});
    res.status(201).json({ success: true, session });
  }));

  app.get('/api/v1/sessions', (req, res) => res.json({ sessions: sessions.list() }));

  app.post('/api/v1/sessions/:sessionId/connect', asyncRoute(async (req, res) => {
    const result = await sessions.connect(req.params.sessionId);
    res.json({ success: true, ...result });
  }));

  app.get('/api/v1/sessions/:sessionId/status', (req, res) => {
    const session = sessions.get(req.params.sessionId);
    if (!session) return res.status(404).json({ error: 'session_not_found' });
    res.json({ session });
  });

  app.get('/api/v1/sessions/:sessionId/qr', (req, res) => {
    const result = sessions.getQrOrStatus(req.params.sessionId);
    if (!result.session) return res.status(404).json({ error: 'session_not_found' });
    res.json(result);
  });

  app.post('/api/v1/sessions/:sessionId/pairing-code', asyncRoute(async (req, res) => {
    const result = await sessions.getPairingCode(req.params.sessionId, req.body.phone_number);
    res.json({ success: true, ...result });
  }));

  app.post('/api/v1/sessions/:sessionId/disconnect', asyncRoute(async (req, res) => {
    const result = await sessions.disconnect(req.params.sessionId, false);
    res.json({ success: true, session: result, auth_preserved: true });
  }));

  app.post('/api/v1/sessions/:sessionId/logout', asyncRoute(async (req, res) => {
    const result = await sessions.disconnect(req.params.sessionId, true);
    res.json({ success: true, session: result, auth_preserved: false });
  }));

  app.post('/api/v1/messages/send', asyncRoute(async (req, res) => {
    const result = await sessions.sendText(req.body || {});
    res.json(result);
  }));

  app.post('/api/v1/webhook/verify-and-claim', asyncRoute(async (req, res) => {
    const result = await eventQueue.verifyAndClaim(req.body || {});
    const code = result.decision === 'unknown_account' ? 404 : result.decision === 'invalid' ? 401 : 200;
    res.status(code).json(result);
  }));

  app.post('/api/v1/webhook/events/complete', asyncRoute(async (req, res) => {
    const result = await eventQueue.complete(req.body || {});
    res.json(result);
  }));

  app.post('/api/v1/webhook/events/fail', asyncRoute(async (req, res) => {
    const result = await eventQueue.fail(req.body || {});
    res.json(result);
  }));

  app.post('/api/v1/conversations/:id/handoff', asyncRoute(async (req, res) => {
    const result = await sessions.handoff(req.params.id, req.body || {});
    res.json(result);
  }));

  app.post('/api/v1/conversations/:id/resume', asyncRoute(async (req, res) => {
    const result = await sessions.resume(req.params.id, req.body || {});
    res.json(result);
  }));

  app.post('/api/v1/conversations/:id/alert', asyncRoute(async (req, res) => {
    const result = await sessions.notifyAdmin(req.params.id, req.body || {});
    res.status(202).json(result);
  }));

  app.get('/api/v1/conversations', (req, res) => {
    const snapshot = store.snapshot();
    res.json({ conversations: Object.values(snapshot.conversations).map(c => ({
      conversation_id: c.conversation_id,
      business_id: c.business_id,
      account_id: c.account_id,
      customer_number: c.customer_number,
      customer_name: c.customer_name,
      status: c.status || (c.ai_paused ? 'human_required' : 'ai_active'),
      ai_paused: c.ai_paused === true,
      updated_at: c.updated_at,
    })) });
  });

  app.use((req, res) => res.status(404).json({ error: 'not_found', path: req.path }));

  app.use((error, req, res, next) => {
    const status = Number.isInteger(error.status) ? error.status : 500;
    if (status >= 500) logger.error({ err: error, path: req.path }, 'API request failed');
    else logger.warn({ status, message: error.message, path: req.path }, 'API request rejected');
    res.status(status).json({ error: status >= 500 ? 'internal_error' : error.message, message: status >= 500 ? 'Request could not be completed' : error.message });
  });

  return app;
}
