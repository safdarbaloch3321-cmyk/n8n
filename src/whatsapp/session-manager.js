import fs from 'node:fs/promises';
import path from 'node:path';
import pino from 'pino';
import qrcode from 'qrcode';
import makeWASocket, { DisconnectReason, useMultiFileAuthState } from '@whiskeysockets/baileys';
import { normalizeWhatsAppNumber, safeId, stableConversationId, extractMessageText } from '../lib/message.js';

const logger = pino({ level: process.env.LOG_LEVEL || 'info' });

function messageKind(message) {
  if (!message) return 'unsupported';
  if (message.conversation || message.extendedTextMessage?.text) return 'text';
  if (message.imageMessage) return 'image';
  if (message.videoMessage) return 'video';
  if (message.audioMessage) return 'audio';
  if (message.documentMessage) return 'document';
  if (message.stickerMessage) return 'sticker';
  if (message.locationMessage || message.liveLocationMessage) return 'location';
  return 'unsupported';
}

function statusCodeFrom(error) {
  return error?.output?.statusCode || error?.statusCode || error?.data?.statusCode;
}

export class SessionManager {
  constructor({ store, eventQueue, config }) {
    this.store = store;
    this.eventQueue = eventQueue;
    this.config = config;
    this.runtime = new Map();
  }

  async initialize() {
    await fs.mkdir(this.config.authDir, { recursive: true });
    for (const session of this.store.listSessions()) {
      if (session.auto_connect) {
        this.connect(session.session_id).catch(error => logger.error({ sessionId: session.session_id, err: error }, 'Session restore failed'));
      }
    }
  }

  async create({ business_id, account_id, business_name = '', account_name = '', phone_number = '' }) {
    const businessId = safeId(business_id, 'business_id');
    const accountId = safeId(account_id, 'account_id');
    const sessionId = `wa_${safeId(`${businessId}_${accountId}`, 'session id')}`;
    const existing = this.store.getSession(sessionId);
    if (existing) return this.publicSession(existing);

    const session = {
      session_id: sessionId,
      business_id: businessId,
      account_id: accountId,
      business_name: String(business_name).slice(0, 160),
      account_name: String(account_name).slice(0, 160),
      phone_number: phone_number ? normalizeWhatsAppNumber(phone_number) : '',
      connection_status: 'disconnected',
      auto_connect: false,
      created_at: new Date().toISOString(),
    };
    const saved = await this.store.upsertSession(session);
    return this.publicSession(saved);
  }

  publicSession(session) {
    const runtime = this.runtime.get(session.session_id);
    return {
      session_id: session.session_id,
      business_id: session.business_id,
      account_id: session.account_id,
      business_name: session.business_name || '',
      account_name: session.account_name || '',
      phone_number: session.phone_number || '',
      connection_status: runtime?.status || session.connection_status || 'disconnected',
      connected: (runtime?.status || session.connection_status) === 'connected',
      auto_connect: session.auto_connect === true,
    };
  }

  list() { return this.store.listSessions().map(s => this.publicSession(s)); }

  get(sessionId) {
    const id = safeId(sessionId, 'sessionId');
    const session = this.store.getSession(id);
    if (!session) return null;
    return this.publicSession(session);
  }

  async connect(sessionId) {
    const id = safeId(sessionId, 'sessionId');
    const session = this.store.getSession(id);
    if (!session) throw Object.assign(new Error('Session not found'), { status: 404 });

    const current = this.runtime.get(id);
    if (current?.status === 'connected' || current?.status === 'connecting' || current?.status === 'qr') {
      return this.getQrOrStatus(id);
    }

    await this.store.upsertSession({ ...session, auto_connect: true, connection_status: 'connecting' });
    const authPath = path.join(this.config.authDir, id);
    await fs.mkdir(authPath, { recursive: true });
    const { state, saveCreds } = await useMultiFileAuthState(authPath);

    const socket = makeWASocket({
      auth: state,
      logger: logger.child({ sessionId: id }),
      printQRInTerminal: false,
      markOnlineOnConnect: false,
      syncFullHistory: false,
      shouldIgnoreJid: jid => this.config.ignoreGroups && (jid?.endsWith('@g.us') || jid?.endsWith('@broadcast')),
    });

    const runtime = {
      socket,
      status: 'connecting',
      qr: null,
      qrDataUrl: null,
      reconnectAttempt: 0,
      reconnectTimer: null,
      saveCreds,
      lastError: null,
    };
    this.runtime.set(id, runtime);

    socket.ev.on('creds.update', async () => {
      try { await saveCreds(); }
      catch (error) { logger.error({ sessionId: id, err: error }, 'Could not persist Baileys auth state'); }
    });

    socket.ev.on('connection.update', update => {
      this.handleConnectionUpdate(id, socket, update).catch(error => logger.error({ sessionId: id, err: error }, 'Connection update handler failed'));
    });

    socket.ev.on('messages.upsert', upsert => {
      this.handleMessages(id, socket, upsert).catch(error => logger.error({ sessionId: id, err: error }, 'Incoming message handler failed'));
    });

    socket.ev.on('messages.update', updates => {
      this.handleMessageStatuses(id, updates).catch(error => logger.error({ sessionId: id, err: error }, 'Message status handler failed'));
    });

    return this.getQrOrStatus(id);
  }

  async handleConnectionUpdate(sessionId, socket, update) {
    const runtime = this.runtime.get(sessionId);
    if (!runtime || runtime.socket !== socket) return;

    if (update.qr) {
      runtime.qr = update.qr;
      runtime.qrDataUrl = await qrcode.toDataURL(update.qr, { errorCorrectionLevel: 'M', margin: 2, width: 320 });
      runtime.status = 'qr';
      await this.persistRuntimeStatus(sessionId, 'qr');
      logger.info({ sessionId }, 'WhatsApp QR is ready');
    }

    if (update.connection === 'connecting') {
      runtime.status = runtime.qr ? 'qr' : 'connecting';
      await this.persistRuntimeStatus(sessionId, runtime.status);
    }

    if (update.connection === 'open') {
      runtime.status = 'connected';
      runtime.qr = null;
      runtime.qrDataUrl = null;
      runtime.reconnectAttempt = 0;
      runtime.lastError = null;
      await this.persistRuntimeStatus(sessionId, 'connected', socket.user?.id || '');
      logger.info({ sessionId }, 'WhatsApp connected');
    }

    if (update.connection === 'close') {
      const code = statusCodeFrom(update.lastDisconnect?.error);
      const loggedOut = code === DisconnectReason.loggedOut;
      runtime.status = loggedOut ? 'logged_out' : 'disconnected';
      runtime.qr = null;
      runtime.qrDataUrl = null;
      runtime.lastError = update.lastDisconnect?.error?.message || 'Connection closed';
      await this.persistRuntimeStatus(sessionId, runtime.status);
      if (!loggedOut && this.store.getSession(sessionId)?.auto_connect) this.scheduleReconnect(sessionId);
      logger.warn({ sessionId, code, loggedOut }, 'WhatsApp connection closed');
    }
  }

  async persistRuntimeStatus(sessionId, status, userId = '') {
    const session = this.store.getSession(sessionId);
    if (!session) return;
    await this.store.upsertSession({
      ...session,
      connection_status: status,
      ...(userId ? { whatsapp_user_id: userId } : {}),
    });
  }

  scheduleReconnect(sessionId) {
    const runtime = this.runtime.get(sessionId);
    if (!runtime || runtime.reconnectTimer) return;
    runtime.reconnectAttempt += 1;
    const delay = Math.min(60_000, 1_500 * (2 ** Math.min(runtime.reconnectAttempt - 1, 6))) + Math.floor(Math.random() * 750);
    runtime.status = 'reconnecting';
    this.persistRuntimeStatus(sessionId, 'reconnecting').catch(() => {});
    runtime.reconnectTimer = setTimeout(() => {
      runtime.reconnectTimer = null;
      this.runtime.delete(sessionId);
      this.connect(sessionId).catch(error => {
        logger.error({ sessionId, err: error }, 'Automatic reconnect failed');
        this.scheduleReconnect(sessionId);
      });
    }, delay);
    runtime.reconnectTimer.unref?.();
    logger.info({ sessionId, delay }, 'Scheduled WhatsApp reconnect');
  }

  async handleMessages(sessionId, socket, upsert) {
    if (upsert.type !== 'notify' && upsert.type !== 'append') return;
    const session = this.store.getSession(sessionId);
    if (!session) return;

    for (const message of upsert.messages || []) {
      if (!message?.message || !message.key?.remoteJid || message.key.fromMe) continue;
      const remoteJid = message.key.remoteJid;
      if (this.config.ignoreGroups && (remoteJid.endsWith('@g.us') || remoteJid.endsWith('@broadcast'))) continue;

      const messageId = message.key.id;
      if (!messageId) continue;
      const inboundKey = `${sessionId}:${messageId}`;
      if (this.store.wasInboundSeen(inboundKey)) continue;

      const text = extractMessageText(message);
      const type = messageKind(message.message);
      const customerNumber = remoteJid.split('@')[0].split(':')[0];
      const conversationId = stableConversationId(session.business_id, session.account_id, remoteJid);
      const customerName = String(message.pushName || '').slice(0, 160);

      await this.store.upsertConversation(conversationId, {
        business_id: session.business_id,
        account_id: session.account_id,
        session_id: sessionId,
        remote_jid: remoteJid,
        customer_number: customerNumber,
        customer_name: customerName,
        ai_paused: this.store.getConversation(conversationId)?.ai_paused === true,
      });

      const event = {
        event_id: `${sessionId}_${messageId}`.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 120),
        event_type: 'message.received',
        business_id: session.business_id,
        business_name: session.business_name || '',
        account_id: session.account_id,
        session_id: sessionId,
        customer_number: customerNumber,
        customer_name: customerName,
        message_id: messageId,
        message_type: type,
        message_content: text || (type === 'unsupported' ? '[unsupported WhatsApp message]' : `[${type} message]`),
        conversation_id: conversationId,
        timestamp: new Date(Number(message.messageTimestamp || Math.floor(Date.now() / 1000)) * 1000).toISOString(),
      };
      await this.eventQueue.enqueue(event);
      await this.store.markInboundSeen(inboundKey);
    }
  }

  async handleMessageStatuses(sessionId, updates) {
    const session = this.store.getSession(sessionId);
    if (!session) return;
    for (const update of updates || []) {
      if (!update?.key?.id) continue;
      const status = update.update?.status;
      if (!status) continue;
      // Status events can be added to MongoDB later; incoming chat replies are the MVP path.
      logger.debug({ sessionId, messageId: update.key.id, status }, 'WhatsApp message status update');
    }
  }

  getQrOrStatus(sessionId) {
    const runtime = this.runtime.get(sessionId);
    const session = this.store.getSession(sessionId);
    return {
      session: this.get(sessionId),
      qr: runtime?.qrDataUrl || null,
      qr_text: runtime?.qr || null,
      last_error: runtime?.lastError || null,
    };
  }

  async getPairingCode(sessionId, phoneNumber) {
    const id = safeId(sessionId, 'sessionId');
    const number = normalizeWhatsAppNumber(phoneNumber);
    let runtime = this.runtime.get(id);
    if (!runtime) {
      await this.connect(id);
      runtime = this.runtime.get(id);
    }
    if (!runtime?.socket) throw Object.assign(new Error('WhatsApp session is not initialized'), { status: 409 });
    if (runtime.socket.authState?.creds?.registered) {
      throw Object.assign(new Error('This WhatsApp session is already registered. Use its saved session instead.'), { status: 409 });
    }
    const code = await runtime.socket.requestPairingCode(number);
    return { session_id: id, pairing_code: code };
  }

  async disconnect(sessionId, logout = false) {
    const id = safeId(sessionId, 'sessionId');
    const session = this.store.getSession(id);
    if (!session) throw Object.assign(new Error('Session not found'), { status: 404 });
    const runtime = this.runtime.get(id);
    if (runtime?.reconnectTimer) clearTimeout(runtime.reconnectTimer);
    await this.store.upsertSession({ ...session, auto_connect: false, connection_status: logout ? 'logged_out' : 'disconnected' });
    if (runtime?.socket) {
      try {
        if (logout) await runtime.socket.logout();
        else runtime.socket.end(new Error('Disconnected by administrator'));
      } catch (error) {
        logger.warn({ sessionId: id, err: error }, 'Socket close returned an error');
      }
    }
    this.runtime.delete(id);
    if (logout) {
      await fs.rm(path.join(this.config.authDir, id), { recursive: true, force: true });
    }
    return this.get(id);
  }

  async sendText({ business_id, conversation_id, text, sender = 'ai', idempotency_key, event_id }) {
    const businessId = safeId(business_id, 'business_id');
    const conversationId = safeId(conversation_id, 'conversation_id');
    const messageText = String(text || '').trim();
    if (!messageText || messageText.length > 4096) throw Object.assign(new Error('Message text must contain 1–4096 characters'), { status: 400 });
    const key = String(idempotency_key || '').trim();
    if (key.length < 8 || key.length > 160) throw Object.assign(new Error('A valid idempotency_key is required'), { status: 400 });

    const conversation = this.store.getConversation(conversationId);
    if (!conversation || conversation.business_id !== businessId) {
      throw Object.assign(new Error('Conversation not found for this business'), { status: 404 });
    }
    if (conversation.ai_paused === true && sender === 'ai') {
      throw Object.assign(new Error('AI is paused because a human agent is handling this conversation'), { status: 409 });
    }
    const session = this.store.getSession(conversation.session_id);
    const runtime = this.runtime.get(conversation.session_id);
    if (!session || !runtime?.socket || runtime.status !== 'connected') {
      throw Object.assign(new Error('WhatsApp session is not connected'), { status: 409 });
    }

    const idemKey = `${businessId}:${conversation.account_id}:${key}`;
    const previous = this.store.getIdempotency(idemKey);
    if (previous?.status === 'sent') return { ...previous.result, duplicate: true };
    if (previous?.status === 'sending') {
      throw Object.assign(new Error('This idempotent send is already in progress; do not retry with a new key'), { status: 409 });
    }
    if (previous?.status === 'failed') {
      // A prior failure is safe to retry with the same key.
    }

    await this.store.setIdempotency(idemKey, { status: 'sending', event_id: event_id || null, conversation_id: conversationId });
    try {
      const result = await runtime.socket.sendMessage(conversation.remote_jid, { text: messageText });
      const response = {
        success: true,
        message_id: result?.key?.id || null,
        conversation_id: conversationId,
        session_id: conversation.session_id,
        to: conversation.customer_number,
        sender,
        timestamp: new Date().toISOString(),
      };
      await this.store.updateIdempotency(idemKey, { status: 'sent', result: response });
      return response;
    } catch (error) {
      await this.store.updateIdempotency(idemKey, { status: 'failed', error: String(error.message || error).slice(0, 500) });
      throw Object.assign(new Error('WhatsApp send failed'), { status: 502, cause: error });
    }
  }

  async handoff(conversationId, { business_id, reason = '', source = 'ai' }) {
    const conversation = this.store.getConversation(safeId(conversationId, 'conversation_id'));
    if (!conversation || conversation.business_id !== business_id) throw Object.assign(new Error('Conversation not found'), { status: 404 });
    const updated = await this.store.upsertConversation(conversationId, {
      ai_paused: true,
      status: 'human_required',
      handoff_reason: String(reason).slice(0, 500),
      handoff_source: String(source).slice(0, 40),
      handoff_at: new Date().toISOString(),
    });
    return { success: true, conversation_id: conversationId, ai_paused: true, status: updated.status };
  }

  async resume(conversationId, { business_id }) {
    const conversation = this.store.getConversation(safeId(conversationId, 'conversation_id'));
    if (!conversation || conversation.business_id !== business_id) throw Object.assign(new Error('Conversation not found'), { status: 404 });
    const updated = await this.store.upsertConversation(conversationId, { ai_paused: false, status: 'ai_active', resumed_at: new Date().toISOString() });
    return { success: true, conversation_id: conversationId, ai_paused: false, status: updated.status };
  }

  async notifyAdmin(conversationId, { business_id, reason }) {
    if (!this.config.adminWhatsappNumber) return { success: true, sent: false, reason: 'ADMIN_WHATSAPP_NUMBER_NOT_CONFIGURED' };
    const conversation = this.store.getConversation(safeId(conversationId, 'conversation_id'));
    if (!conversation || conversation.business_id !== business_id) throw Object.assign(new Error('Conversation not found'), { status: 404 });
    const runtime = this.runtime.get(conversation.session_id);
    if (!runtime?.socket || runtime.status !== 'connected') throw Object.assign(new Error('WhatsApp session is not connected'), { status: 409 });
    const jid = `${this.config.adminWhatsappNumber}@s.whatsapp.net`;
    await runtime.socket.sendMessage(jid, { text: `Urgent WhatsApp inquiry\nCustomer: ${conversation.customer_number}\nReason: ${String(reason || 'Urgent request').slice(0, 500)}\nConversation: ${conversationId}` });
    return { success: true, sent: true };
  }

  async shutdown() {
    for (const [id, runtime] of this.runtime.entries()) {
      if (runtime.reconnectTimer) clearTimeout(runtime.reconnectTimer);
      try { runtime.socket?.end(new Error('Service shutting down')); } catch {}
      await this.persistRuntimeStatus(id, 'disconnected').catch(() => {});
    }
    this.runtime.clear();
  }
}
