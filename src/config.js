import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import util from 'node:util';
import pino from 'pino';

/** Everything watui keeps (session, messages, log) lives here. Override with WATUI_HOME. */
export const HOME = path.resolve(process.env.WATUI_HOME || path.join(os.homedir(), '.watui'));
export const AUTH_DIR = path.join(HOME, 'auth');
export const STORE_FILE = path.join(HOME, 'store.json');
export const LOG_FILE = path.join(HOME, 'watui.log');
export const MEDIA_DIR = path.join(HOME, 'media'); // downloaded photos

fs.mkdirSync(HOME, { recursive: true });

// Start a fresh log when it gets big.
try {
  if (fs.statSync(LOG_FILE).size > 5 * 1024 * 1024) fs.rmSync(LOG_FILE);
} catch {}

export const logger = pino(
  { level: process.env.LOG_LEVEL || 'warn' },
  pino.destination({ dest: LOG_FILE, sync: true, mkdir: true }),
);

// Baileys' crypto library prints to console ("Closing session…" etc.), which would draw
// over the chat screen. Send all console output to the log file instead.
for (const level of ['log', 'info', 'debug', 'warn', 'error']) {
  console[level] = (...args) => logger[level === 'log' || level === 'debug' ? 'info' : level](util.format(...args));
}
