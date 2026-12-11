import { randomUUID } from 'node:crypto';
import { makeWebhookSignature, safeEqual, createLeaseToken } from './lib/security.js';

function calculateBackoff(base, max, attempts) {
  return Math.min(max, base * (2 ** Math.min(Math.max(0, attempts - 1), 8))) + Math.floor(Math.random() * 500);
}

export class EventQueue {
  constructor({ store, config, sessionManagerRef }) {
    this.store = store;
    this.config = config;
    this.sessionManagerRef = sessionManagerRef;
    this.timers = new Map();
    this.recoveryTimer = null;
  }

  async enqueue(event) {
    const created = await this.store.createEvent(event);
    if (!created) return { queued: false, duplicate: true };
    this.schedule(event.event_id, 0);
    return { queued: true, event_id: event.event_id };
  }

  schedule(eventId, delayMs) {
    const existing = this.timers.get(eventId);
    if (existing) clearTimeout(existing);
    const timer = setTimeout(() => {
      this.timers.delete(eventId);
      this.deliver(eventId).catch(() => {});
    }, Math.max(0, delayMs));
    timer.unref?.();
    this.timers.set(eventId, timer);
  }

  async deliver(eventId) {
    const row = this.store.getEvent(eventId);
    if (!row || ['completed', 'dead_letter'].includes(row.status)) return;
    const now = Date.now();
    const rawBody = Buffer.from(JSON.stringify(row.event), 'utf8');
    const timestamp = String(Math.floor(now / 1000));
    const signature = makeWebhookSignature(this.config.webhookSigningSecret, timestamp, eventId, rawBody);
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.config.webhookTimeoutMs);

    try {
      const response = await fetch(this.config.n8nWebhookUrl, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-gateway-event-id': eventId,
          'x-gateway-timestamp': timestamp,
          'x-gateway-signature': signature,
        },
        body: rawBody,
        signal: controller.signal,
      });
      const responseText = await response.text().catch(() => '');
      if (response.ok) {
        await this.store.updateEvent(eventId, {
          delivery_status: 'accepted_by_n8n',
          delivered_at: new Date().toISOString(),
          last_delivery_http_status: response.status,
          last_error: null,
        });
        return;
      }
      const latest = this.store.getEvent(eventId);
      const attempts = (latest?.attempts || 0) + 1;
      const deadLetter = attempts >= this.config.eventMaxAttempts;
      const delay = calculateBackoff(this.config.eventRetryBaseMs, this.config.eventRetryMaxMs, attempts);
      await this.store.updateEvent(eventId, {
        status: deadLetter ? 'dead_letter' : latest?.status || 'pending',
        delivery_status: deadLetter ? 'dead_letter' : 'retry_pending',
        attempts,
        last_delivery_http_status: response.status,
        last_error: `n8n returned HTTP ${response.status}: ${responseText.slice(0, 500)}`,
        next_attempt_at: Date.now() + delay,
      });
      if (!deadLetter) this.schedule(eventId, delay);
    } catch (error) {
      const latest = this.store.getEvent(eventId);
      const attempts = (latest?.attempts || 0) + 1;
      const deadLetter = attempts >= this.config.eventMaxAttempts;
      const delay = calculateBackoff(this.config.eventRetryBaseMs, this.config.eventRetryMaxMs, attempts);
      await this.store.updateEvent(eventId, {
        status: deadLetter ? 'dead_letter' : latest?.status || 'pending',
        delivery_status: deadLetter ? 'dead_letter' : 'retry_pending',
        attempts,
        last_error: String(error?.message || error).slice(0, 500),
        next_attempt_at: Date.now() + delay,
      });
      if (!deadLetter) this.schedule(eventId, delay);
    } finally {
      clearTimeout(timeout);
    }
  }

  async verifyAndClaim(input) {
    const eventId = String(input.event_id || '').trim();
    const timestamp = String(input.timestamp || '').trim();
    const signature = String(input.signature || '').trim();
    const base64 = String(input.raw_body_base64 || '');
    if (!eventId || !timestamp || !signature || !base64 || base64.length > 2_000_000) {
      return { decision: 'invalid', reason: 'missing_or_invalid_verification_fields' };
    }
    if (!/^\d{10,13}$/.test(timestamp)) return { decision: 'invalid', reason: 'invalid_timestamp' };
    const timestampMs = timestamp.length === 13 ? Number(timestamp) : Number(timestamp) * 1000;
    if (!Number.isFinite(timestampMs) || Math.abs(Date.now() - timestampMs) > 300_000) {
      return { decision: 'invalid', reason: 'timestamp_outside_300_second_window' };
    }

    let rawBody;
    let event;
    try {
      rawBody = Buffer.from(base64, 'base64');
      event = JSON.parse(rawBody.toString('utf8'));
    } catch {
      return { decision: 'invalid', reason: 'raw_body_is_not_valid_json' };
    }
    if (!rawBody.length || event?.event_id !== eventId) {
      return { decision: 'invalid', reason: 'event_id_or_raw_body_mismatch' };
    }
    const expected = makeWebhookSignature(this.config.webhookSigningSecret, timestamp, eventId, rawBody);
    if (!safeEqual(expected, signature)) return { decision: 'invalid', reason: 'signature_mismatch' };

    const persisted = this.store.getEvent(eventId);
    if (!persisted) return { decision: 'invalid', reason: 'unknown_event_id' };
    const registeredSession = this.store.getSession(event.session_id);
    if (!registeredSession || registeredSession.business_id !== event.business_id || registeredSession.account_id !== event.account_id) {
      return { decision: 'unknown_account' };
    }

    const current = this.store.getEvent(eventId);
    if (current.status === 'completed') return { decision: 'duplicate', event_id: eventId };
    if (current.status === 'dead_letter' || (current.processing_attempts || 0) >= this.config.eventMaxAttempts) {
      await this.store.updateEvent(eventId, { status: 'dead_letter', lease_token: null, lease_until: null });
      return { decision: 'dead_letter', event_id: eventId };
    }
    if (current.status === 'processing' && current.lease_until > Date.now()) {
      return { decision: 'in_progress', event_id: eventId };
    }

    const leaseToken = createLeaseToken();
    const attempt = (current.processing_attempts || 0) + 1;
    await this.store.updateEvent(eventId, {
      status: 'processing',
      processing_attempts: attempt,
      lease_token: leaseToken,
      lease_until: Date.now() + this.config.eventLeaseSeconds * 1000,
      last_error: null,
    });

    const conversation = this.store.getConversation(event.conversation_id);
    const context = {
      business: {
        business_id: registeredSession.business_id,
        name: registeredSession.business_name || event.business_name || '',
      },
      account: {
        account_id: registeredSession.account_id,
        connection_status: this.sessionManagerRef()?.get(registeredSession.session_id)?.connection_status || registeredSession.connection_status || 'unknown',
      },
      customer: {
        name: event.customer_name || '',
        wa_id: event.customer_number || '',
      },
      conversation: {
        conversation_id: event.conversation_id,
        ai_paused: conversation?.ai_paused === true,
        status: conversation?.status || 'ai_active',
      },
      lead: {},
    };

    return {
      decision: 'claimed',
      event_id: eventId,
      lease_token: leaseToken,
      attempt,
      event,
      context,
    };
  }

  async complete({ event_id, lease_token, outcome = 'completed', details = {} }) {
    const row = this.store.getEvent(String(event_id || ''));
    if (!row) throw Object.assign(new Error('Event not found'), { status: 404 });
    if (row.status === 'completed') return { success: true, already_completed: true };
    if (row.status !== 'processing' || !safeEqual(row.lease_token || '', String(lease_token || ''))) {
      throw Object.assign(new Error('Invalid or expired event lease'), { status: 409 });
    }
    await this.store.updateEvent(event_id, {
      status: 'completed',
      outcome: String(outcome).slice(0, 100),
      completion_details: details && typeof details === 'object' ? details : {},
      completed_at: new Date().toISOString(),
      lease_token: null,
      lease_until: null,
    });
    return { success: true, event_id };
  }

  async fail({ event_id, lease_token, stage = 'unknown', retryable = true, error = '' }) {
    const row = this.store.getEvent(String(event_id || ''));
    if (!row) throw Object.assign(new Error('Event not found'), { status: 404 });
    if (row.status !== 'processing' || !safeEqual(row.lease_token || '', String(lease_token || ''))) {
      throw Object.assign(new Error('Invalid or expired event lease'), { status: 409 });
    }
    const attempts = row.processing_attempts || 1;
    const deadLetter = !retryable || attempts >= this.config.eventMaxAttempts;
    const delay = calculateBackoff(this.config.eventRetryBaseMs, this.config.eventRetryMaxMs, attempts);
    await this.store.updateEvent(event_id, {
      status: deadLetter ? 'dead_letter' : 'pending',
      delivery_status: deadLetter ? 'dead_letter' : 'retry_pending',
      failed_stage: String(stage).slice(0, 80),
      last_error: String(error).slice(0, 1000),
      lease_token: null,
      lease_until: null,
      next_attempt_at: Date.now() + delay,
    });
    if (!deadLetter) this.schedule(event_id, delay);
    return { success: true, retry_scheduled: !deadLetter, dead_letter: deadLetter, event_id };
  }

  async startRecovery() {
    const expired = this.store.listExpiredLeases();
    for (const id of expired) {
      await this.store.updateEvent(id, { status: 'pending', lease_token: null, lease_until: null, next_attempt_at: Date.now() });
      this.schedule(id, 0);
    }
    for (const id of this.store.listDueEvents()) this.schedule(id, 0);
    this.recoveryTimer = setInterval(() => {
      this.recover().catch(() => {});
    }, 30_000);
    this.recoveryTimer.unref?.();
  }

  async recover() {
    for (const id of this.store.listExpiredLeases()) {
      await this.store.updateEvent(id, { status: 'pending', lease_token: null, lease_until: null, next_attempt_at: Date.now() });
      this.schedule(id, 0);
    }
    for (const id of this.store.listDueEvents()) {
      if (!this.timers.has(id)) this.schedule(id, 0);
    }
  }

  shutdown() {
    if (this.recoveryTimer) clearInterval(this.recoveryTimer);
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
  }
}
