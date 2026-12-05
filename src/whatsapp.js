import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import path from 'node:path';
import makeWASocket, {
  Browsers,
  DisconnectReason,
  downloadMediaMessage,
  fetchLatestBaileysVersion,
  proto,
  getContentType,
  isJidBroadcast,
  isJidGroup,
  isJidNewsletter,
  isJidStatusBroadcast,
  isLidUser,
  isPnUser,
  jidNormalizedUser,
  normalizeMessageContent,
  useMultiFileAuthState,
} from '@whiskeysockets/baileys';
import { AUTH_DIR, MEDIA_DIR, logger } from './config.js';
import { store } from './store.js';
import { buildContent } from './media.js';

/**
 * WhatsApp connection (Baileys, as a "linked device").
 *
 * Events:
 *   'status' (status)        connecting | qr | open | closed | logged_out
 *   'qr' (qrString)          show this to the user to scan
 *   'pairing-code' (code)    alternative to the QR (--pair)
 *   'open' (me)              logged in
 *   'logged-out'             session ended; a new QR will follow
 *   'presence' (chat, state) typing… / online / offline for a subscribed chat
 *   'sync' (percent|null)    history sync progress after linking
 */
export const wa = new EventEmitter();

export const options = {
  pairNumber: null,   // digits; use a pairing code instead of the QR
  readReceipts: true, // send blue ticks when you open a chat
  online: true,       // show as online while watui runs (needed to see "typing…")
};

export const state = { status: 'starting', me: null, lastError: null };

let sock = null;
let generation = 0;
let reconnectTimer = null;
let pairingRequested = false;

function setStatus(status) {
  state.status = status;
  wa.emit('status', status);
}

export async function start() {
  clearTimeout(reconnectTimer);
  const myGen = ++generation;
  setStatus('connecting');

  const { state: auth, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
  let version;
  try {
    ({ version } = await fetchLatestBaileysVersion());
  } catch {
    // fall back to the version bundled with Baileys
  }

  sock = makeWASocket({
    auth,
    version,
    logger,
    browser: Browsers.windows('watui'),
    markOnlineOnConnect: false,
    syncFullHistory: false,
  });
  const current = sock;
  const live = (fn) => (...args) => { if (myGen === generation) return fn(...args); };

  current.ev.on('creds.update', saveCreds);

  current.ev.on('connection.update', live(async ({ connection, lastDisconnect, qr }) => {
    if (qr) {
      if (options.pairNumber && !auth.creds.registered) {
        if (!pairingRequested) {
          pairingRequested = true;
          try {
            const code = await current.requestPairingCode(options.pairNumber);
            setStatus('qr');
            wa.emit('pairing-code', code.match(/.{1,4}/g).join('-'));
          } catch (err) {
            pairingRequested = false;
            state.lastError = `Could not get a pairing code: ${err.message}`;
            setStatus('qr');
            wa.emit('qr', qr);
          }
        }
      } else {
        setStatus('qr');
        wa.emit('qr', qr);
      }
    }

    if (connection === 'open') {
      state.lastError = null;
      state.me = current.user ? { id: jidNormalizedUser(current.user.id), name: current.user.name || null } : null;
      setStatus('open');
      wa.emit('open', state.me);
      if (options.online) current.sendPresenceUpdate('available').catch(() => {});
    }

    if (connection === 'close') {
      const code = lastDisconnect?.error?.output?.statusCode;
      if (code === DisconnectReason.loggedOut) {
        // Unlinked from the phone or with /logout: the saved session is dead.
        clearAuth();
        store.clear();
        rmSync(MEDIA_DIR, { recursive: true, force: true }); // that account's photos
        state.me = null;
        pairingRequested = false;
        setStatus('logged_out');
        wa.emit('logged-out');
        reconnectTimer = setTimeout(() => start().catch(onStartError), 1000);
        return;
      }
      state.lastError = lastDisconnect?.error?.message || null;
      setStatus('closed');
      const delay = code === DisconnectReason.restartRequired ? 0 : 3000;
      reconnectTimer = setTimeout(() => start().catch(onStartError), delay);
    }
  }));

  current.ev.on('messaging-history.set', live(async ({ chats, contacts, messages, lidPnMappings, progress }) => {
    for (const { lid, pn } of lidPnMappings || []) rememberLid(lid, pn);
    for (const c of contacts || []) addContact(c);
    for (const c of chats || []) {
      const id = await chatIdFor(c.id, c.pnJid);
      if (!id) continue;
      const chat = store.ensureChat(id);
      chat.name ||= c.name || null;
      chat.unread = Math.max(chat.unread || 0, Number(c.unreadCount) || 0);
      chat.lastTs = Math.max(chat.lastTs || 0, (Number(c.conversationTimestamp) || 0) * 1000);
    }
    for (const m of messages || []) await recordMessage(m, { live: false });
    store.changed();
    wa.emit('sync', typeof progress === 'number' && progress < 100 ? progress : null);
  }));

  current.ev.on('messages.upsert', live(async ({ messages, type }) => {
    for (const m of messages) {
      try {
        await recordMessage(m, { live: type === 'notify' });
      } catch (err) {
        logger.warn({ err }, 'failed to process message');
      }
    }
  }));

  // Ticks on our messages: 2 sent, 3 delivered, 4 read, 5 played.
  current.ev.on('messages.update', live((updates) => {
    for (const { key, update } of updates) {
      if (key?.fromMe && typeof update?.status === 'number') setStatusLater(key.id, update.status);
    }
  }));

  current.ev.on('contacts.upsert', live((list) => list.forEach(addContact)));
  current.ev.on('contacts.update', live((list) => list.forEach(addContact)));
  current.ev.on('lid-mapping.update', live(({ lid, pn }) => rememberLid(lid, pn)));

  const onChats = live(async (list) => {
    for (const c of list) {
      const id = await chatIdFor(c.id, c.pnJid);
      if (!id || !store.chats[id]) continue;
      // unreadCount 0 means it was read somewhere else (e.g. on your phone).
      if (c.unreadCount === 0 && store.chats[id].unread) { store.chats[id].unread = 0; store.changed(); }
    }
  });
  current.ev.on('chats.update', onChats);
  current.ev.on('chats.upsert', onChats);

  current.ev.on('presence.update', live(({ id, presences }) => {
    const chat = chatIdSync(id);
    const p = Object.values(presences || {})[0]?.lastKnownPresence;
    if (chat && p) wa.emit('presence', chat, p);
  }));
}

function onStartError(err) {
  logger.error({ err }, 'failed to start socket');
  state.lastError = err.message;
  setStatus('closed');
  reconnectTimer = setTimeout(() => start().catch(onStartError), 5000);
}

function clearAuth() {
  rmSync(AUTH_DIR, { recursive: true, force: true });
}

// ---------------- chat ids (phone numbers vs hidden "lid" ids) ----------------

function rememberLid(lid, pn) {
  if (!lid || !pn) return;
  lid = jidNormalizedUser(lid);
  pn = jidNormalizedUser(pn);
  if (isLidUser(lid) && isPnUser(pn)) store.linkLid(lid, pn);
}

function isDirect(jid) {
  return jid && !isJidGroup(jid) && !isJidBroadcast(jid) && !isJidNewsletter(jid) && !isJidStatusBroadcast(jid)
    && (isPnUser(jid) || isLidUser(jid));
}

/** Without network lookups: the phone JID if known, else the JID as given. */
function chatIdSync(jid) {
  if (!jid) return null;
  jid = jidNormalizedUser(jid);
  return store.lidMap[jid] || jid;
}

/** Chat id for a direct chat (phone JID when we can find it), or null for groups etc. */
async function chatIdFor(jid, alt) {
  if (!isDirect(jid)) return null;
  jid = jidNormalizedUser(jid);
  if (!isLidUser(jid)) return jid;
  if (alt && isPnUser(alt)) { rememberLid(jid, alt); return jidNormalizedUser(alt); }
  if (store.lidMap[jid]) return store.lidMap[jid];
  try {
    const pn = await sock?.signalRepository?.lidMapping?.getPNForLID(jid);
    if (pn) { rememberLid(jid, pn); return jidNormalizedUser(pn); }
  } catch {}
  return jid;
}

function addContact(c) {
  if (!c?.id) return;
  let id = jidNormalizedUser(c.id);
  if (isLidUser(id) && c.phoneNumber) { rememberLid(id, c.phoneNumber); id = jidNormalizedUser(c.phoneNumber); }
  else if (isPnUser(id) && c.lid) rememberLid(c.lid, id);
  if (!isDirect(id)) return;
  store.upsertContact(chatIdSync(id), c);
}

// ---------------- messages ----------------

const pendingStatus = new Map(); // ticks that arrived before the message was stored

function setStatusLater(id, status) {
  if (store.setStatus(id, status)) return;
  pendingStatus.set(id, Math.max(pendingStatus.get(id) ?? -1, status));
  setTimeout(() => pendingStatus.delete(id), 60_000).unref?.();
}

const LABELS = {
  imageMessage: '📷 Photo',
  videoMessage: '🎥 Video',
  ptvMessage: '🎥 Video note',
  audioMessage: '🎤 Audio',
  documentMessage: '📄 Document',
  documentWithCaptionMessage: '📄 Document',
  stickerMessage: '🏷️ Sticker',
  contactMessage: '👤 Contact',
  contactsArrayMessage: '👥 Contacts',
  locationMessage: '📍 Location',
  liveLocationMessage: '📍 Live location',
  pollCreationMessage: '📊 Poll',
  pollCreationMessageV2: '📊 Poll',
  pollCreationMessageV3: '📊 Poll',
  eventMessage: '📅 Event',
};

const IGNORED = new Set([
  'protocolMessage', 'senderKeyDistributionMessage', 'reactionMessage', 'pollUpdateMessage',
  'messageContextInfo', 'keepInChatMessage', 'editedMessage', 'encReactionMessage', 'pinInChatMessage',
]);

function extractText(message) {
  const content = normalizeMessageContent(message);
  const kind = getContentType(content);
  if (!kind || IGNORED.has(kind)) return null;
  const body = content[kind];
  if (kind === 'conversation') return { kind, text: body || '' };
  if (kind === 'extendedTextMessage') return { kind, text: body?.text || '' };
  let label = LABELS[kind] || `[${kind.replace(/Message$/, '')}]`;
  if (kind === 'audioMessage' && body?.ptt) label = '🎤 Voice message';
  if (kind === 'videoMessage' && body?.gifPlayback) label = '🎞️ GIF';
  // View-once media is meant to be seen once on the phone, so it's never downloaded.
  const viewOnce = Boolean(body?.viewOnce || message?.viewOnceMessage || message?.viewOnceMessageV2 || message?.viewOnceMessageV2Extension);
  if (viewOnce) label = `👁️ View-once ${label.split(' ').pop().toLowerCase()}`;
  const extra = body?.caption || body?.fileName || body?.displayName || body?.name || body?.title || '';
  return { kind, text: extra ? `${label}: ${extra}` : label, media: true, viewOnce };
}

async function recordMessage(msg, { live, localImage = null }) {
  const { key } = msg;
  if (!key?.remoteJid || !msg.message) return;
  const chat = await chatIdFor(key.remoteJid, key.remoteJidAlt);
  if (!chat) return; // groups, status updates, channels

  const extracted = extractText(msg.message);
  if (!extracted) return;

  if (!key.fromMe && msg.pushName) store.upsertContact(chat, { notify: msg.pushName });

  const entry = {
    id: key.id,
    ts: (Number(msg.messageTimestamp) || Math.floor(Date.now() / 1000)) * 1000,
    fromMe: !!key.fromMe,
    text: extracted.text,
    key: { remoteJid: key.remoteJid, id: key.id, fromMe: !!key.fromMe, ...(key.participant && { participant: key.participant }) },
    ...(extracted.media && { media: true }),
  };
  if (entry.fromMe) {
    entry.status = Math.max(typeof msg.status === 'number' ? msg.status : 2, pendingStatus.get(key.id) ?? 0);
    pendingStatus.delete(key.id);
  }

  // Photos: keep what's needed to download them (now, or later on /open).
  const image = extracted.kind === 'imageMessage' && !extracted.viewOnce ? normalizeMessageContent(msg.message).imageMessage : null;
  if (image?.mediaKey) {
    entry.photo = {
      status: 'remote',
      mime: image.mimetype || 'image/jpeg',
      w: Number(image.width) || 0, // used to make room for the inline preview
      h: Number(image.height) || 0,
      raw: Buffer.from(proto.Message.ImageMessage.encode({ ...image, jpegThumbnail: undefined }).finish()).toString('base64'),
    };
    if (localImage) savePhoto(entry, localImage); // one we just sent: we already have the bytes
  }

  const added = store.addMessage(chat, entry, { live });
  // Message arrived in the chat you're looking at: it's read.
  if (added && live && !added.fromMe && store.activeChat === chat) markRead(chat, [added]);
  // New photos download right away; ones from the history sync only when you open them.
  if (added?.photo?.status === 'remote' && live) downloadPhoto(added).catch(() => {});
}

// ---------------- photos ----------------

function savePhoto(entry, buffer) {
  const ext = /png/.test(entry.photo.mime) ? 'png' : /webp/.test(entry.photo.mime) ? 'webp' : 'jpg';
  const file = `${entry.id.replace(/[^\w-]/g, '')}.${ext}`;
  mkdirSync(MEDIA_DIR, { recursive: true });
  writeFileSync(path.join(MEDIA_DIR, file), buffer);
  Object.assign(entry.photo, { status: 'ready', file, size: buffer.length });
  delete entry.photo.raw; // no longer needed
}

const downloads = new Map(); // message id -> promise

/** Downloads a photo into ~/.watui/media. Safe to call twice; resolves to the file path. */
export function downloadPhoto(entry) {
  const p = entry.photo;
  if (!p) return Promise.reject(new UserError('That message has no photo'));
  if (p.status === 'ready' && p.file && existsSync(path.join(MEDIA_DIR, p.file))) return Promise.resolve(path.join(MEDIA_DIR, p.file));
  if (downloads.has(entry.id)) return downloads.get(entry.id);
  if (!p.raw) return Promise.reject(new UserError('This photo can no longer be downloaded'));

  const job = (async () => {
    requireOpen();
    p.status = 'downloading';
    store.changed();
    try {
      const message = { key: entry.key, message: { imageMessage: proto.Message.ImageMessage.decode(Buffer.from(p.raw, 'base64')) } };
      const buffer = await downloadMediaMessage(message, 'buffer', {}, {
        logger,
        reuploadRequest: (m) => sock.updateMediaMessage(m), // asks the sender's phone to re-upload expired photos
      });
      savePhoto(entry, buffer);
      return path.join(MEDIA_DIR, entry.photo.file);
    } catch (err) {
      logger.warn({ err, id: entry.id }, 'photo download failed');
      p.status = 'failed';
      throw new UserError(`Couldn't download the photo: ${err.message}`);
    } finally {
      downloads.delete(entry.id);
      store.changed();
    }
  })();
  downloads.set(entry.id, job);
  return job;
}

/** For tests only: feed messages through the real handler with a stand-in socket. */
export const _test = { recordMessage, setSocket: (s) => { sock = s; }, setOpener: (fn) => { opener = fn; } };

let opener = null;

/** Opens a file in the system's default app (Photos on Windows). */
export function openFile(file) {
  if (opener) return opener(file);
  const [cmd, args] = process.platform === 'win32' ? ['explorer.exe', [file]]
    : process.platform === 'darwin' ? ['open', [file]] : ['xdg-open', [file]];
  spawn(cmd, args, { detached: true, stdio: 'ignore', windowsHide: true }).on('error', () => {}).unref();
}

// ---------------- actions used by the UI ----------------

export class UserError extends Error {}

function requireOpen() {
  if (state.status !== 'open' || !sock) throw new UserError('Not connected to WhatsApp right now.');
}

export async function sendText(chat, text) {
  requireOpen();
  const sent = await sock.sendMessage(chat, { text });
  if (sent) {
    sent.status = 2;
    await recordMessage(sent, { live: true });
  }
}

/**
 * Sends a file (from the attachment bar). Photos are converted to JPEG first.
 * Voice/audio messages can't carry a caption, so it goes as a separate text.
 */
export async function sendFile(chat, attachment, caption = '') {
  requireOpen();
  const content = await buildContent(attachment, caption);
  const sent = await sock.sendMessage(chat, content);
  if (sent) {
    sent.status = 2;
    await recordMessage(sent, { live: true, localImage: Buffer.isBuffer(content.image) ? content.image : null });
  }
  if (caption && !('caption' in content)) await sendText(chat, caption);
}

/** Looks up a phone number. Returns its chat id, or throws if it isn't on WhatsApp. */
export async function findNumber(input) {
  requireOpen();
  const digits = String(input).replace(/\D/g, '');
  if (digits.length < 8 || digits.length > 15) {
    throw new UserError('Use the full number with country code, e.g. 919876543210');
  }
  const [result] = (await sock.onWhatsApp(digits)) || [];
  if (!result?.exists) throw new UserError(`+${digits} is not on WhatsApp`);
  return (await chatIdFor(result.jid)) || `${digits}@s.whatsapp.net`;
}

/** Sends blue ticks for the unread messages in a chat. */
export function markRead(chat, entries) {
  const c = store.chats[chat];
  if (!entries) {
    const unread = c?.unread || 0;
    entries = unread ? store.history(chat).filter((m) => !m.fromMe).slice(-unread) : [];
  }
  if (c?.unread) { c.unread = 0; store.changed(); }
  if (!options.readReceipts || !entries.length || !sock || state.status !== 'open') return;
  sock.readMessages(entries.map((m) => m.key).filter(Boolean)).catch((err) => logger.warn({ err }, 'readMessages failed'));
}

export function subscribePresence(chat) {
  if (sock && state.status === 'open' && options.online) sock.presenceSubscribe(chat).catch(() => {});
}

export function sendTyping(chat, typing) {
  if (sock && state.status === 'open') sock.sendPresenceUpdate(typing ? 'composing' : 'paused', chat).catch(() => {});
}

export async function logout() {
  requireOpen();
  await sock.logout(); // the 'close' event clears the session and shows a new QR
}

export async function stop() {
  clearTimeout(reconnectTimer);
  generation++;
  if (sock && state.status === 'open' && options.online) {
    await Promise.race([sock.sendPresenceUpdate('unavailable').catch(() => {}), new Promise((r) => setTimeout(r, 500))]);
  }
  try { sock?.end(undefined); } catch {}
}
