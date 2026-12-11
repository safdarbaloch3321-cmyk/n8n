import fs from 'node:fs/promises';
import pino from 'pino';
import { config } from './config.js';
import { StateStore } from './lib/state-store.js';
import { EventQueue } from './event-queue.js';
import { SessionManager } from './whatsapp/session-manager.js';
import { createServer } from './server.js';

const logger = pino({ level: process.env.LOG_LEVEL || (config.nodeEnv === 'production' ? 'info' : 'debug') });

await fs.mkdir(config.dataDir, { recursive: true });
const store = await new StateStore(config.stateFile).init();
let sessions;
const eventQueue = new EventQueue({
  store,
  config,
  sessionManagerRef: () => sessions,
});
sessions = new SessionManager({ store, eventQueue, config });
const app = createServer({ config, store, sessions, eventQueue, logger });
const server = app.listen(config.port, '0.0.0.0', async () => {
  logger.info({ port: config.port, dataDir: config.dataDir }, 'Baileys Gateway listening');
  await eventQueue.startRecovery();
  await sessions.initialize();
});

let shuttingDown = false;
async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info({ signal }, 'Shutting down Baileys Gateway');
  eventQueue.shutdown();
  await sessions.shutdown();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(1), 10_000).unref();
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('unhandledRejection', error => logger.error({ err: error }, 'Unhandled promise rejection'));
process.on('uncaughtException', error => {
  logger.fatal({ err: error }, 'Uncaught exception');
  shutdown('uncaughtException').catch(() => process.exit(1));
});
