import { readFileSync, writeFileSync, renameSync, rmSync } from 'node:fs';
import { EventEmitter } from 'node:events';
import path from 'node:path';
import { MEDIA_DIR, STORE_FILE, logger } from './config.js';

const PER_CHAT_LIMIT = 500;

/**
 * Local copy of chats, messages and contact names.
 * Chat ids are WhatsApp JIDs: `<number>@s.whatsapp.net`, or `<id>@lid` when WhatsApp
 * hides the phone number and we haven't learned it yet.
 *
 * Emits 'change' whenever something visible changed.
 */
class Store extends EventEmitter {
  constructor() {
    super();
    this.reset();
    this.activeChat = null; // set by the UI: messages arriving here don't count as unread
    this.saveTimer = null;
  }

  reset() {
    this.chats = {};    // id -> { id, name, unread, lastTs }
    this.messages = {}; // id -> [entry] sorted by ts
    this.contacts = {}; // id -> { name, notify, verifiedName }
    this.aliases = {};  // id -> name you set with /name
    this.lidMap = {};   // lid jid -> phone jid
    this.index = new Map(); // message id -> chat id
  }

  load() {
    let data;
    try {
      data = JSON.parse(readFileSync(STORE_FILE, 'utf8'));
    } catch (err) {
      if (err.code !== 'ENOENT') logger.warn({ err }, 'could not read store');
      return;
    }
    Object.assign(this, {
      chats: data.chats || {},
      messages: data.messages || {},
      contacts: data.contacts || {},
      aliases: data.aliases || {},
      lidMap: data.lidMap || {},
    });
    for (const [chat, list] of Object.entries(this.messages)) {
      for (const m of list) {
        this.index.set(m.id, chat);
        // A download cut off by quitting: allow it to be retried.
        if (m.photo?.status === 'downloading') m.photo.status = m.photo.raw ? 'remote' : 'failed';
      }
    }
  }

  save() {
    clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => this.flush(), 1000);
  }

  flush() {
    clearTimeout(this.saveTimer);
    const { chats, messages, contacts, aliases, lidMap } = this;
    try {
      writeFileSync(STORE_FILE + '.tmp', JSON.stringify({ chats, messages, contacts, aliases, lidMap }));
      renameSync(STORE_FILE + '.tmp', STORE_FILE);
    } catch (err) {
      logger.warn({ err }, 'could not save store');
    }
  }

  changed() {
    this.save();
    this.emit('change');
  }

  ensureChat(id) {
    return (this.chats[id] ||= { id, name: null, unread: 0, lastTs: 0 });
  }

  /** Newest first. */
  sortedChats() {
    return Object.values(this.chats).sort((a, b) => (b.lastTs || 0) - (a.lastTs || 0));
  }

  history(chat) {
    return this.messages[chat] || [];
  }

  lastMessage(chat) {
    const list = this.messages[chat];
    return list?.length ? list[list.length - 1] : null;
  }

  totalUnread() {
    return Object.values(this.chats).reduce((n, c) => n + (c.unread || 0), 0);
  }

  displayName(id) {
    const c = this.contacts[id] || {};
    return this.aliases[id] || c.name || c.notify || c.verifiedName || this.chats[id]?.name || formatJid(id);
  }

  /**
   * Adds a message. `live` = arrived just now (counts as unread unless the chat is open).
   * Returns the stored entry, or null for a duplicate.
   */
  addMessage(chat, entry, { live = false } = {}) {
    if (this.index.has(entry.id)) return null;
    const list = (this.messages[chat] ||= []);
    // History sync can deliver out of order: insert in timestamp order.
    let i = list.length;
    while (i > 0 && list[i - 1].ts > entry.ts) i--;
    list.splice(i, 0, entry);
    this.index.set(entry.id, chat);
    if (list.length > PER_CHAT_LIMIT) {
      for (const old of list.splice(0, list.length - PER_CHAT_LIMIT)) {
        this.index.delete(old.id);
        if (old.photo?.file) rmSync(path.join(MEDIA_DIR, old.photo.file), { force: true });
      }
    }

    const c = this.ensureChat(chat);
    c.lastTs = Math.max(c.lastTs || 0, entry.ts);
    if (live) {
      if (entry.fromMe) c.unread = 0; // you replied (maybe from your phone), so it's read
      else if (this.activeChat !== chat) c.unread = (c.unread || 0) + 1;
    }
    this.changed();
    return entry;
  }

  /** Delivery ticks of our own messages. Only ever moves forward, except to mark a failure. */
  setStatus(id, status) {
    const chat = this.index.get(id);
    const entry = chat && this.messages[chat].find((m) => m.id === id);
    if (!entry) return false;
    const cur = entry.status ?? 1;
    const next = status === 0 ? (cur <= 1 ? 0 : cur) : Math.max(cur, status);
    if (next !== entry.status) { entry.status = next; this.changed(); }
    return true;
  }

  upsertContact(id, fields) {
    const c = (this.contacts[id] ||= {});
    let dirty = false;
    for (const k of ['name', 'notify', 'verifiedName']) {
      if (fields[k] && fields[k] !== c[k]) { c[k] = fields[k]; dirty = true; }
    }
    if (dirty) this.changed();
  }

  setAlias(id, name) {
    if (name) this.aliases[id] = name;
    else delete this.aliases[id];
    this.changed();
  }

  /** Records that a hidden-number chat (lid) belongs to a phone number, and merges the two. */
  linkLid(lid, pn) {
    if (this.lidMap[lid] === pn) return;
    this.lidMap[lid] = pn;
    if (this.chats[lid] || this.messages[lid] || this.contacts[lid] || this.aliases[lid]) {
      this.mergeChat(lid, pn);
    }
    this.changed();
  }

  mergeChat(from, to) {
    const src = this.chats[from];
    if (src) {
      const dst = this.ensureChat(to);
      dst.unread = (dst.unread || 0) + (src.unread || 0);
      dst.lastTs = Math.max(dst.lastTs || 0, src.lastTs || 0);
      dst.name ||= src.name;
      delete this.chats[from];
    }
    if (this.messages[from]) {
      const ids = new Set((this.messages[to] || []).map((m) => m.id));
      const merged = [...(this.messages[to] || []), ...this.messages[from].filter((m) => !ids.has(m.id))]
        .sort((a, b) => a.ts - b.ts)
        .slice(-PER_CHAT_LIMIT);
      for (const m of this.messages[from]) this.index.delete(m.id);
      for (const m of merged) this.index.set(m.id, to);
      this.messages[to] = merged;
      delete this.messages[from];
    }
    if (this.contacts[from]) {
      this.contacts[to] = { ...this.contacts[from], ...this.contacts[to] };
      delete this.contacts[from];
    }
    if (this.aliases[from] && !this.aliases[to]) this.aliases[to] = this.aliases[from];
    delete this.aliases[from];
    if (this.activeChat === from) this.activeChat = to;
    this.emit('merged', from, to);
  }

  /** Forget everything (used on logout, so another account doesn't see these chats). */
  clear() {
    this.reset();
    this.activeChat = null;
    this.flush();
    this.emit('change');
  }
}

export function formatJid(id) {
  const [user, server] = String(id).split('@');
  if (server === 's.whatsapp.net') return '+' + user.split(':')[0];
  if (server === 'lid') return 'Unknown (hidden number)';
  return id;
}

export const store = new Store();
