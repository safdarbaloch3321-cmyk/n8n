import { createHash } from 'node:crypto';

export function extractMessageText(message) {
  if (!message) return '';
  const content = message.message || message;
  return (
    content.conversation ||
    content.extendedTextMessage?.text ||
    content.imageMessage?.caption ||
    content.videoMessage?.caption ||
    content.documentMessage?.caption ||
    content.buttonsResponseMessage?.selectedDisplayText ||
    content.listResponseMessage?.title ||
    content.templateButtonReplyMessage?.selectedDisplayText ||
    ''
  ).trim();
}

export function stableConversationId(businessId, accountId, remoteJid) {
  const digest = createHash('sha256')
    .update(`${businessId}|${accountId}|${remoteJid}`)
    .digest('hex')
    .slice(0, 24);
  return `conv_${digest}`;
}

export function normalizeWhatsAppNumber(value) {
  const number = String(value || '').replace(/\D/g, '');
  if (number.length < 8 || number.length > 16) {
    throw new Error('Phone number must include country code and contain 8–16 digits');
  }
  return number;
}

export function safeId(value, label = 'id') {
  const id = String(value || '').trim();
  if (!/^[a-zA-Z0-9_-]{2,100}$/.test(id)) {
    throw new Error(`${label} may contain only letters, numbers, underscores and hyphens`);
  }
  return id;
}
