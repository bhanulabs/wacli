#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import QRCode from 'qrcode';
import { HOME, LOG_FILE, logger } from '../src/config.js';
import { store } from '../src/store.js';
import * as wa from '../src/whatsapp.js';
import { App } from '../src/tui.js';
import { cleanTmp } from '../src/media.js';
import { detectGraphics } from '../src/sixel.js';

const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

const USAGE = `watui ${pkg.version} - chat with your WhatsApp contacts from the terminal

Usage: watui [options]

  --pair <number>      log in with an 8-character code instead of scanning a QR
                       (your number with country code, e.g. 919876543210)
  --no-read-receipts   don't send blue ticks when you open a chat
  --invisible          don't appear "online" (you won't see "typing…" either)
  --no-images          don't show photo previews in the chat
  -h, --help           show this help
  -v, --version        show the version

Data (login session, messages) is kept in ${HOME}
Set WATUI_HOME to use another folder, e.g. for a second account.
`;

// ---------------- arguments ----------------
const args = process.argv.slice(2);
let showImages = true;
for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a === '-h' || a === '--help') { process.stdout.write(USAGE); process.exit(0); }
  else if (a === '-v' || a === '--version') { process.stdout.write(pkg.version + '\n'); process.exit(0); }
  else if (a === '--no-read-receipts') wa.options.readReceipts = false;
  else if (a === '--invisible') wa.options.online = false;
  else if (a === '--no-images') showImages = false;
  else if (a === '--pair' || a.startsWith('--pair=')) {
    const value = a.includes('=') ? a.split('=')[1] : args[++i];
    const digits = String(value || '').replace(/\D/g, '');
    if (digits.length < 8 || digits.length > 15) fail('--pair needs your number with country code, e.g. --pair 919876543210');
    wa.options.pairNumber = digits;
  } else fail(`Unknown option: ${a}\n\n${USAGE}`);
}

function fail(msg) {
  process.stderr.write(msg + '\n');
  process.exit(1);
}

if (!process.stdin.isTTY || !process.stdout.isTTY) fail('watui needs an interactive terminal.');

// ---------------- app ----------------
const write = (s) => process.stdout.write(s);
const clearScreen = () => write('\x1b[2J\x1b[3J\x1b[H');
let quitting = false;

const app = new App({ onQuit: quit });

async function quit(code = 0) {
  if (quitting) return;
  quitting = true;
  app.stopTyping?.();
  app.stop();
  store.flush();
  await wa.stop();
  process.exit(code);
}

// Before login the normal terminal is used, so Ctrl+C works as usual.
process.on('SIGINT', () => quit(0));
process.on('SIGTERM', () => quit(0));

wa.wa.on('qr', async (qr) => {
  app.stop();
  const code = await QRCode.toString(qr, { type: 'terminal', small: true });
  clearScreen();
  write('\n  watui: link your WhatsApp\n\n');
  write('  1. Open WhatsApp on your phone\n');
  write('  2. Settings (iPhone) or ⋮ menu (Android) → Linked devices → Link a device\n');
  write('  3. Point the phone at this QR code\n\n');
  write(code.replace(/^/gm, '  ') + '\n');
  write('  The code refreshes every ~20 seconds. Can\'t scan it? Run: watui --pair <your number>\n');
  if (wa.state.lastError) write(`\n  ${wa.state.lastError}\n`);
  write('  Ctrl+C to quit\n');
});

wa.wa.on('pairing-code', (code) => {
  app.stop();
  clearScreen();
  write('\n  watui: link your WhatsApp with a code\n\n');
  write('  1. Open WhatsApp on your phone\n');
  write('  2. Settings (iPhone) or ⋮ menu (Android) → Linked devices → Link a device\n');
  write('  3. Tap "Link with phone number instead" and enter:\n\n');
  write(`        \x1b[1m${code}\x1b[0m\n\n`);
  write('  Ctrl+C to quit\n');
});

wa.wa.on('logged-out', () => {
  app.stop();
  app.resetView();
  clearScreen();
  write('\n  Logged out. This device was unlinked, and its saved chats were removed.\n  Getting a new QR code…\n');
});

wa.wa.on('open', () => {
  clearScreen();
  app.start();
});

process.on('unhandledRejection', (err) => logger.error({ err }, 'unhandled rejection'));
process.on('uncaughtException', (err) => {
  logger.fatal({ err }, 'crash');
  app.stop();
  store.flush();
  process.stderr.write(`watui crashed: ${err.stack || err}\nDetails are in ${LOG_FILE}\n`);
  process.exit(1);
});
process.on('exit', () => app.stop());

store.load();
cleanTmp();
// Ask the terminal whether it can show images, before anything else reads the keyboard.
await detectGraphics({ enabled: showImages });
write('Connecting to WhatsApp…\n');
wa.start().catch((err) => fail(`Could not start: ${err.message}`));
