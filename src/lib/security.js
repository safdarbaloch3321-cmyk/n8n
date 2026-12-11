import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

export function makeWebhookSignature(secret, timestamp, eventId, rawBody) {
  const payload = Buffer.concat([
    Buffer.from(`${timestamp}.${eventId}.`, 'utf8'),
    Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(rawBody),
  ]);
  return `sha256=${createHmac('sha256', secret).update(payload).digest('hex')}`;
}

export function safeEqual(left, right) {
  if (typeof left !== 'string' || typeof right !== 'string') return false;
  const a = Buffer.from(left, 'utf8');
  const b = Buffer.from(right, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

export function createLeaseToken() {
  return randomBytes(32).toString('base64url');
}

export function createApiKey() {
  return randomBytes(48).toString('base64url');
}

export function parseBearer(header) {
  if (typeof header !== 'string') return '';
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  return match?.[1]?.trim() || '';
}
