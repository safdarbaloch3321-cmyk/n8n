import path from 'node:path';

function required(name) {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`Missing required environment variable: ${name}`);
  return value;
}

function positiveInt(name, fallback) {
  const raw = process.env[name];
  if (!raw) return fallback;
  const value = Number.parseInt(raw, 10);
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(`${name} must be a positive integer`);
  }
  return value;
}

const dataDir = path.resolve(process.env.DATA_DIR || './data');

export const config = {
  port: positiveInt('PORT', 8080),
  nodeEnv: process.env.NODE_ENV || 'development',
  gatewayApiKey: required('GATEWAY_API_KEY'),
  webhookSigningSecret: required('WEBHOOK_SIGNING_SECRET'),
  n8nWebhookUrl: required('N8N_WEBHOOK_URL'),
  dataDir,
  authDir: path.resolve(process.env.AUTH_DIR || path.join(dataDir, 'auth')),
  stateFile: path.resolve(process.env.STATE_FILE || path.join(dataDir, 'gateway-state.json')),
  adminWhatsappNumber: (process.env.ADMIN_WHATSAPP_NUMBER || '').replace(/\D/g, ''),
  ignoreGroups: (process.env.IGNORE_GROUPS || 'true').toLowerCase() !== 'false',
  eventLeaseSeconds: positiveInt('EVENT_LEASE_SECONDS', 300),
  eventMaxAttempts: positiveInt('EVENT_MAX_ATTEMPTS', 8),
  eventRetryBaseMs: positiveInt('EVENT_RETRY_BASE_MS', 1500),
  eventRetryMaxMs: positiveInt('EVENT_RETRY_MAX_MS', 60000),
  webhookTimeoutMs: positiveInt('WEBHOOK_TIMEOUT_MS', 15000),
  corsOrigins: (process.env.CORS_ORIGINS || '').split(',').map(v => v.trim()).filter(Boolean),
};

if (!/^https:\/\//i.test(config.n8nWebhookUrl)) {
  throw new Error('N8N_WEBHOOK_URL must be an HTTPS URL');
}
if (config.gatewayApiKey.length < 32) {
  throw new Error('GATEWAY_API_KEY must be at least 32 characters');
}
if (config.webhookSigningSecret.length < 32) {
  throw new Error('WEBHOOK_SIGNING_SECRET must be at least 32 characters');
}
