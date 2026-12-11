import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import { makeWebhookSignature, safeEqual, parseBearer } from '../src/lib/security.js';
import { extractMessageText, normalizeWhatsAppNumber, stableConversationId } from '../src/lib/message.js';
import { StateStore } from '../src/lib/state-store.js';

test('webhook HMAC signature matches exact timestamp, event ID and raw bytes', () => {
  const raw = Buffer.from('{"event_id":"event_123","message":"hello"}', 'utf8');
  const sig = makeWebhookSignature('test-secret-which-is-long-enough', '1765400000', 'event_123', raw);
  assert.match(sig, /^sha256=[0-9a-f]{64}$/);
  assert.equal(safeEqual(sig, makeWebhookSignature('test-secret-which-is-long-enough', '1765400000', 'event_123', raw)), true);
  assert.equal(safeEqual(sig, makeWebhookSignature('different-secret-value-which-is-long', '1765400000', 'event_123', raw)), false);
  assert.equal(safeEqual(sig, makeWebhookSignature('test-secret-which-is-long-enough', '1765400000', 'event_124', raw)), false);
  assert.equal(safeEqual(sig, makeWebhookSignature('test-secret-which-is-long-enough', '1765400000', 'event_123', Buffer.from('changed'))), false);
});

test('authorization header parser accepts Bearer form only', () => {
  assert.equal(parseBearer('Bearer abc123'), 'abc123');
  assert.equal(parseBearer('bearer xyz'), 'xyz');
  assert.equal(parseBearer('Basic abc123'), '');
  assert.equal(parseBearer(undefined), '');
});

test('extractMessageText supports common text and caption payloads', () => {
  assert.equal(extractMessageText({ message: { conversation: 'hello' } }), 'hello');
  assert.equal(extractMessageText({ message: { extendedTextMessage: { text: 'how are you?' } } }), 'how are you?');
  assert.equal(extractMessageText({ message: { imageMessage: { caption: 'see this' } } }), 'see this');
  assert.equal(extractMessageText({ message: { videoMessage: { caption: 'video text' } } }), 'video text');
  assert.equal(extractMessageText(null), '');
});

test('stable conversation ID is deterministic and tenant-isolated', () => {
  const a = stableConversationId('biz_a', 'wa_a', '923001234567@s.whatsapp.net');
  const b = stableConversationId('biz_a', 'wa_a', '923001234567@s.whatsapp.net');
  const c = stableConversationId('biz_b', 'wa_a', '923001234567@s.whatsapp.net');
  assert.equal(a, b);
  assert.notEqual(a, c);
  assert.match(a, /^conv_[a-f0-9]{24}$/);
});

test('WhatsApp phone normalization requires country code digits', () => {
  assert.equal(normalizeWhatsAppNumber('+92 300-1234567'), '923001234567');
  assert.throws(() => normalizeWhatsAppNumber('123'), /8–16 digits/);
});

test('state store persists sessions, events and idempotency state', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'baileys-gateway-test-'));
  const file = path.join(dir, 'gateway-state.json');
  try {
    const store = await new StateStore(file).init();
    await store.upsertSession({ session_id: 'wa_biz_account', business_id: 'biz', account_id: 'account', auto_connect: false });
    await store.upsertConversation('conv_0123456789abcdef01234567', { business_id: 'biz', ai_paused: true });
    await store.createEvent({ event_id: 'event_123', event_type: 'message.received' });
    await store.setIdempotency('biz:account:key-12345678', { status: 'sent', result: { success: true } });

    const restored = await new StateStore(file).init();
    assert.equal(restored.getSession('wa_biz_account').business_id, 'biz');
    assert.equal(restored.getConversation('conv_0123456789abcdef01234567').ai_paused, true);
    assert.equal(restored.getEvent('event_123').status, 'pending');
    assert.equal(restored.getIdempotency('biz:account:key-12345678').result.success, true);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('signed event claim is leased, completed once, and then treated as duplicate', async () => {
  const { EventQueue } = await import('../src/event-queue.js');
  const { randomUUID } = await import('node:crypto');
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'baileys-event-test-'));
  try {
    const store = await new StateStore(path.join(dir, 'state.json')).init();
    const eventId = 'event_123';
    const event = {
      event_id: eventId,
      event_type: 'message.received',
      business_id: 'biz_a',
      business_name: 'Test Business',
      account_id: 'wa_a',
      session_id: 'wa_biz_a_wa_a',
      customer_number: '923001234567',
      customer_name: 'Test Customer',
      conversation_id: 'conv_0123456789abcdef01234567',
      message_type: 'text',
      message_content: 'Hello',
    };
    await store.upsertSession({ session_id: event.session_id, business_id: 'biz_a', account_id: 'wa_a', business_name: 'Test Business', auto_connect: true });
    await store.upsertConversation(event.conversation_id, { business_id: 'biz_a', ai_paused: false });
    await store.createEvent(event);

    const config = {
      webhookSigningSecret: 'test-webhook-secret-is-at-least-32-characters',
      eventLeaseSeconds: 300,
      eventMaxAttempts: 5,
      eventRetryBaseMs: 10000,
      eventRetryMaxMs: 60000,
    };
    const queue = new EventQueue({ store, config, sessionManagerRef: () => ({ get: () => ({ connection_status: 'connected' }) }) });
    const raw = Buffer.from(JSON.stringify(event));
    const timestamp = String(Math.floor(Date.now() / 1000));
    const signature = makeWebhookSignature(config.webhookSigningSecret, timestamp, eventId, raw);
    const verification = { event_id: eventId, timestamp, signature, raw_body_base64: raw.toString('base64') };

    const claimed = await queue.verifyAndClaim(verification);
    assert.equal(claimed.decision, 'claimed');
    assert.equal(claimed.context.account.connection_status, 'connected');
    assert.equal((await queue.verifyAndClaim(verification)).decision, 'in_progress');

    await queue.complete({ event_id: eventId, lease_token: claimed.lease_token, outcome: 'replied' });
    assert.equal((await queue.verifyAndClaim(verification)).decision, 'duplicate');
    queue.shutdown();
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('retryable event failure releases its lease for a newly signed retry', async () => {
  const { EventQueue } = await import('../src/event-queue.js');
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'baileys-event-retry-test-'));
  try {
    const store = await new StateStore(path.join(dir, 'state.json')).init();
    const eventId = 'event_retry_123';
    const event = { event_id: eventId, event_type: 'message.received', business_id: 'biz_a', account_id: 'wa_a', session_id: 'wa_biz_a_wa_a', customer_number: '923001234567', conversation_id: 'conv_0123456789abcdef01234567', message_type: 'text', message_content: 'Hi' };
    await store.upsertSession({ session_id: event.session_id, business_id: 'biz_a', account_id: 'wa_a', auto_connect: true });
    await store.createEvent(event);
    const config = { webhookSigningSecret: 'test-webhook-secret-is-at-least-32-characters', eventLeaseSeconds: 300, eventMaxAttempts: 5, eventRetryBaseMs: 10000, eventRetryMaxMs: 60000 };
    const queue = new EventQueue({ store, config, sessionManagerRef: () => ({ get: () => ({ connection_status: 'connected' }) }) });
    queue.schedule = () => {};
    const raw = Buffer.from(JSON.stringify(event));
    const makeVerification = () => {
      const timestamp = String(Math.floor(Date.now() / 1000));
      return { event_id: eventId, timestamp, signature: makeWebhookSignature(config.webhookSigningSecret, timestamp, eventId, raw), raw_body_base64: raw.toString('base64') };
    };
    const first = await queue.verifyAndClaim(makeVerification());
    assert.equal(first.decision, 'claimed');
    const failed = await queue.fail({ event_id: eventId, lease_token: first.lease_token, stage: 'test', retryable: true, error: 'temporary failure' });
    assert.equal(failed.retry_scheduled, true);
    assert.equal(store.getEvent(eventId).status, 'pending');
    const second = await queue.verifyAndClaim(makeVerification());
    assert.equal(second.decision, 'claimed');
    assert.equal(second.attempt, 2);
    queue.shutdown();
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
