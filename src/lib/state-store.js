import fs from 'node:fs/promises';
import path from 'node:path';

const EMPTY_STATE = () => ({
  version: 1,
  sessions: {},
  conversations: {},
  events: {},
  idempotency: {},
  inboundSeen: {},
});

export class StateStore {
  #file;
  #state = EMPTY_STATE();
  #writeChain = Promise.resolve();

  constructor(filePath) {
    this.#file = filePath;
  }

  async init() {
    await fs.mkdir(path.dirname(this.#file), { recursive: true });
    try {
      const parsed = JSON.parse(await fs.readFile(this.#file, 'utf8'));
      this.#state = { ...EMPTY_STATE(), ...parsed };
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      await this.persist();
    }
    return this;
  }

  snapshot() {
    return structuredClone(this.#state);
  }

  getSession(id) { return this.#state.sessions[id] || null; }
  listSessions() { return Object.values(this.#state.sessions).map(v => structuredClone(v)); }
  getConversation(id) { return this.#state.conversations[id] || null; }
  getEvent(id) { return this.#state.events[id] || null; }
  getIdempotency(key) { return this.#state.idempotency[key] || null; }
  wasInboundSeen(key) { return Boolean(this.#state.inboundSeen[key]); }

  async upsertSession(session) {
    this.#state.sessions[session.session_id] = {
      ...this.#state.sessions[session.session_id],
      ...session,
      updated_at: new Date().toISOString(),
    };
    await this.persist();
    return structuredClone(this.#state.sessions[session.session_id]);
  }

  async removeSession(id) {
    delete this.#state.sessions[id];
    await this.persist();
  }

  async upsertConversation(id, patch) {
    this.#state.conversations[id] = {
      ...(this.#state.conversations[id] || {}),
      ...patch,
      conversation_id: id,
      updated_at: new Date().toISOString(),
    };
    await this.persist();
    return structuredClone(this.#state.conversations[id]);
  }

  async markInboundSeen(key) {
    this.#state.inboundSeen[key] = Date.now();
    this.#prune();
    await this.persist();
  }

  async createEvent(event) {
    if (this.#state.events[event.event_id]) return false;
    this.#state.events[event.event_id] = {
      event,
      status: 'pending',
      attempts: 0,
      created_at: new Date().toISOString(),
      next_attempt_at: Date.now(),
      last_error: null,
      lease_token: null,
      lease_until: null,
      delivered_at: null,
    };
    await this.persist();
    return true;
  }

  async updateEvent(id, patch) {
    const row = this.#state.events[id];
    if (!row) return null;
    Object.assign(row, patch, { updated_at: new Date().toISOString() });
    await this.persist();
    return structuredClone(row);
  }

  listDueEvents(now = Date.now()) {
    return Object.entries(this.#state.events)
      .filter(([, event]) => event.status === 'pending' && (event.next_attempt_at || 0) <= now)
      .map(([id]) => id);
  }

  listExpiredLeases(now = Date.now()) {
    return Object.entries(this.#state.events)
      .filter(([, event]) => event.status === 'processing' && event.lease_until && event.lease_until <= now)
      .map(([id]) => id);
  }

  async setIdempotency(key, value) {
    this.#state.idempotency[key] = { ...value, updated_at: new Date().toISOString() };
    this.#prune();
    await this.persist();
  }

  async updateIdempotency(key, patch) {
    const current = this.#state.idempotency[key];
    if (!current) return null;
    Object.assign(current, patch, { updated_at: new Date().toISOString() });
    await this.persist();
    return structuredClone(current);
  }

  #prune() {
    const now = Date.now();
    const ttl = 30 * 24 * 60 * 60 * 1000;
    for (const [key, row] of Object.entries(this.#state.inboundSeen)) {
      if (now - row > ttl) delete this.#state.inboundSeen[key];
    }
    for (const [key, row] of Object.entries(this.#state.idempotency)) {
      const updated = Date.parse(row.updated_at || 0);
      if (Number.isFinite(updated) && now - updated > ttl) delete this.#state.idempotency[key];
    }
    // Keep a bounded, recent event journal. Never prune events that are actively leased.
    const events = Object.entries(this.#state.events);
    if (events.length > 5000) {
      const removable = events
        .filter(([, row]) => ['completed', 'dead_letter'].includes(row.status))
        .sort((a, b) => Date.parse(a[1].updated_at || a[1].created_at) - Date.parse(b[1].updated_at || b[1].created_at));
      for (const [id] of removable.slice(0, Math.max(0, events.length - 4000))) delete this.#state.events[id];
    }
  }

  async persist() {
    const content = JSON.stringify(this.#state);
    this.#writeChain = this.#writeChain.then(async () => {
      const temp = `${this.#file}.tmp`;
      await fs.writeFile(temp, content, { mode: 0o600 });
      await fs.rename(temp, this.#file);
    });
    return this.#writeChain;
  }
}
