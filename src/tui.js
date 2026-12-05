import readline from 'node:readline';
import { store, formatJid } from './store.js';
import * as wa from './whatsapp.js';
import { fit, graphemes, width, wrap } from './text.js';
import { logger, MEDIA_DIR } from './config.js';
import { encodeSixel, graphics, makePreview, previewCells } from './sixel.js';
import { rmSync } from 'node:fs';
import path from 'node:path';
import { describe, filesFromClipboard, formatSize, KIND_ICON, looksLikePath, parseDroppedFiles, TMP_DIR } from './media.js';

// ---------------- styling ----------------
const S = {
  reset: '\x1b[0m',
  bold: '\x1b[1m',
  dim: '\x1b[2m',
  inverse: '\x1b[7m',
  red: '\x1b[31m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  cyan: '\x1b[36m',
  blue: '\x1b[94m',
  gray: '\x1b[90m',
  selected: '\x1b[100m', // gray background
  bar: '\x1b[42m\x1b[30m', // green bar with black text
};
const paint = (style, text) => (style ? style + text + S.reset : text);

const TICKS = { 0: ['✗', S.red], 1: ['🕓', S.gray], 2: ['✓', S.gray], 3: ['✓✓', S.gray], 4: ['✓✓', S.blue], 5: ['✓✓', S.blue] };

// Windows Terminal keeps Ctrl+V for its own text paste, so wacli uses Alt+V there (like Claude Code).
// Mac and Linux terminals paste with Cmd+V / Ctrl+Shift+V and pass Ctrl+V through, and Option+V on a Mac types "√".
const PASTE_KEY = process.platform === 'win32' ? 'Alt+V' : 'Ctrl+V';

const HELP = [
  ['Keys', ''],
  ['Tab', 'switch between chat list and message box'],
  ['↑ / ↓', 'move in the chat list, or scroll messages'],
  ['Enter', 'open the selected chat / send the message'],
  ['Ctrl+J', 'new line in the message'],
  ['drop a file', 'drag files onto the window to attach (or paste a path)'],
  [PASTE_KEY, process.platform === 'win32' ? 'paste an image/screenshot, a GIF (Win + .) or copied files' : 'paste an image/screenshot or copied files'],
  ['Ctrl+O', 'open the latest photo in this chat'],
  ['Backspace', 'on an empty message box: remove the last attached file'],
  ['PgUp / PgDn', 'scroll messages a page'],
  ['Ctrl+N / Ctrl+P', 'next / previous chat'],
  ['Esc', 'back to the chat list / clear the search'],
  ['Ctrl+C', 'quit'],
  ['', ''],
  ['Chat list', ''],
  ['type', 'search by name or number'],
  ['number + Enter', 'start a chat with a new number (with country code)'],
  ['', ''],
  ['Commands', '(type in the message box)'],
  ['/new <number>', 'start a chat, e.g. /new 919876543210'],
  ['/open <n>', 'open photo #n of this chat (downloads it if needed)'],
  ['/name <name>', 'give this chat a name (only in wacli); /name alone removes it'],
  ['/logout', 'unlink this device from your phone'],
  ['/quit', 'exit wacli'],
  ['//text', 'send a message that starts with /'],
];

// ---------------- dates ----------------
const dayKey = (ts) => new Date(ts).toDateString();
const timeOf = (ts) => new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

function dayLabel(ts) {
  const d = new Date(ts);
  const today = new Date();
  const yesterday = new Date(Date.now() - 86400000);
  if (d.toDateString() === today.toDateString()) return 'Today';
  if (d.toDateString() === yesterday.toDateString()) return 'Yesterday';
  return d.toLocaleDateString([], { weekday: 'short', day: 'numeric', month: 'short', year: d.getFullYear() === today.getFullYear() ? undefined : 'numeric' });
}

function shortWhen(ts) {
  if (!ts) return '';
  const d = new Date(ts);
  const now = new Date();
  if (d.toDateString() === now.toDateString()) return timeOf(ts);
  if (d.toDateString() === new Date(Date.now() - 86400000).toDateString()) return 'Yesterday';
  if (now - d < 6 * 86400000) return d.toLocaleDateString([], { weekday: 'short' });
  return d.toLocaleDateString([], { day: 'numeric', month: 'numeric', year: '2-digit' });
}

/**
 * Full-screen terminal UI. Each frame is a list of rows; a row is a list of
 * [column, styledText] parts placed with absolute cursor moves, so a wide emoji that the
 * terminal measures differently can't push the rest of the screen out of line.
 */
export class App {
  constructor({ onQuit }) {
    this.out = process.stdout;
    this.in = process.stdin;
    this.onQuit = onQuit;
    this.active = false;

    this.focus = 'list'; // list | input
    this.filter = '';
    this.selected = 0;
    this.listScroll = 0;
    this.chat = null;      // open chat id
    this.scroll = 0;       // message lines scrolled up from the bottom
    this.input = [];       // graphemes
    this.cursor = 0;
    this.inputScroll = 0;
    this.help = false;
    this.flashMsg = null;
    this.presence = {};    // chat -> 'composing' | 'available' | ...
    this.sync = null;
    this.busy = false;
    this.prevRows = [];
    this.lineCache = new Map();
    this.typing = { chat: null, at: 0, timer: null };
    this.pasting = false;
    this.pasteBuf = '';
    this.pendingFiles = {}; // chat -> files waiting to be sent
    this.sending = false;
    this.lastKeyReturn = false;
    this.previews = new Map();   // photo previews: "id|maxCols|maxRows" -> { state, img }
    this.sixelCache = new Map(); // encoded (and cropped) previews
    this.drawnImages = new Set();
    this.frameImages = [];

    this.onKey = this.onKey.bind(this);
    this.render = this.render.bind(this);
    this.scheduleRender = this.scheduleRender.bind(this);

    store.on('change', this.scheduleRender);
    store.on('merged', (from, to) => {
      if (this.chat === from) this.chat = to;
      if (this.presence[from]) this.presence[to] = this.presence[from];
    });
    wa.wa.on('status', this.scheduleRender);
    wa.wa.on('sync', (p) => { this.sync = p; this.scheduleRender(); });
    wa.wa.on('presence', (chat, p) => {
      this.presence[chat] = p;
      clearTimeout(this.presenceTimer?.[chat]);
      // "typing…" without a follow-up update shouldn't stick forever.
      if (p === 'composing' || p === 'recording') {
        (this.presenceTimer ||= {})[chat] = setTimeout(() => {
          if (this.presence[chat] === p) { this.presence[chat] = 'available'; this.scheduleRender(); }
        }, 25000);
      }
      this.scheduleRender();
    });
  }

  // ---------------- lifecycle ----------------
  start() {
    if (this.active) return;
    this.active = true;
    this.prevRows = [];
    this.drawnImages = new Set();
    // alternate screen, hide cursor, no auto-wrap, bracketed paste
    this.out.write('\x1b[?1049h\x1b[?25l\x1b[?7l\x1b[?2004h\x1b[2J');
    readline.emitKeypressEvents(this.in);
    if (this.in.isTTY) this.in.setRawMode(true);
    this.in.on('keypress', this.onKey);
    this.in.resume();
    this.out.on('resize', this.onResize = () => { this.prevRows = []; this.out.write('\x1b[2J'); this.render(); });
    if (this.chat) this.openChat(this.chat, { focus: this.focus });
    this.render();
  }

  stop() {
    if (!this.active) return;
    this.active = false;
    this.in.off('keypress', this.onKey);
    this.out.off('resize', this.onResize);
    if (this.in.isTTY) this.in.setRawMode(false);
    this.in.pause();
    this.out.write('\x1b[0m\x1b[?2004l\x1b[?7h\x1b[?25h\x1b[?1049l\x1b]0;\x07');
  }

  /** Called after logout: forget the open chat etc. */
  resetView() {
    Object.assign(this, { focus: 'list', filter: '', selected: 0, listScroll: 0, chat: null, scroll: 0, input: [], cursor: 0, presence: {}, pendingFiles: {} });
    store.activeChat = null;
    this.lineCache.clear();
  }

  scheduleRender() {
    if (!this.active || this.renderQueued) return;
    this.renderQueued = true;
    setTimeout(() => { this.renderQueued = false; this.render(); }, 16);
  }

  flash(text, style = S.yellow) {
    this.flashMsg = { text, style };
    clearTimeout(this.flashTimer);
    this.flashTimer = setTimeout(() => { this.flashMsg = null; this.scheduleRender(); }, 4000);
    this.scheduleRender();
  }

  // ---------------- data helpers ----------------
  listItems() {
    const q = this.filter.trim().toLowerCase();
    const digits = q.replace(/[\s+\-()]/g, '');
    let chats = store.sortedChats();
    if (q) {
      chats = chats.filter((c) => {
        const name = store.displayName(c.id).toLowerCase();
        const num = c.id.split('@')[0];
        return name.includes(q) || (/^\d+$/.test(digits) && num.includes(digits));
      });
    }
    const items = chats.map((c) => ({ type: 'chat', id: c.id }));
    if (/^\d{8,15}$/.test(digits) && !chats.some((c) => c.id === `${digits}@s.whatsapp.net`)) {
      items.push({ type: 'new', number: digits });
    }
    return items;
  }

  openChat(id, { focus = 'input' } = {}) {
    if (this.chat && this.chat !== id) this.stopTyping();
    this.chat = id;
    store.activeChat = id;
    this.scroll = 0;
    this.focus = focus;
    this.help = false;
    wa.markRead(id);
    wa.subscribePresence(id);
    const idx = this.listItems().findIndex((it) => it.id === id);
    if (idx >= 0) this.selected = idx;
    this.scheduleRender();
  }

  async startNewChat(number) {
    this.flash(`Looking up +${number}…`, S.gray);
    try {
      const id = await wa.findNumber(number);
      store.ensureChat(id);
      if (!store.chats[id].lastTs) store.chats[id].lastTs = Date.now(); // show it at the top
      store.changed();
      this.filter = '';
      this.openChat(id);
      this.flash(`Chat with ${store.displayName(id)} opened`, S.green);
    } catch (err) {
      this.flash(err instanceof wa.UserError ? err.message : `Lookup failed: ${err.message}`, S.red);
    }
  }

  // ---------------- input ----------------
  onKey(str, key = {}) {
    try {
      this.handleKey(str, key);
    } catch (err) {
      logger.error({ err }, 'key handler failed');
      this.flash(err.message, S.red);
    }
    this.scheduleRender();
  }

  handleKey(str, key) {
    const name = key.name;
    if (name === 'paste-start') { this.pasting = true; this.pasteBuf = ''; return; }
    if (name === 'paste-end') { this.pasting = false; return this.handlePaste(this.pasteBuf); }

    if (this.pasting) {
      // Collect the whole paste first: dropped files arrive as a pasted path.
      // Pasted line breaks become new lines in the message instead of sending it.
      if (name === 'return' || name === 'enter') {
        if (!(name === 'enter' && this.lastKeyReturn)) this.pasteBuf += '\n';
        this.lastKeyReturn = name === 'return';
        return;
      }
      this.lastKeyReturn = false;
      if (str && !key.ctrl && !key.meta) this.pasteBuf += str.replace(/\r\n?/g, '\n');
      return;
    }

    if (key.ctrl && name === 'c') return this.onQuit();
    if (this.help) { this.help = false; return; }
    if (name === 'f1') { this.help = true; return; }

    // Paste an image, a GIF or copied files from the clipboard. Both keys work everywhere;
    // PASTE_KEY is the one that reaches wacli on this platform.
    if ((key.meta || key.ctrl) && name === 'v') return void this.pasteFromClipboard();
    if (key.ctrl && name === 'o') return void this.openPhoto(); // the latest photo in this chat
    if (key.ctrl && (name === 'n' || name === 'p')) return this.cycleChat(name === 'n' ? 1 : -1);
    if (name === 'pageup') return this.scrollBy(this.msgHeight() - 1);
    if (name === 'pagedown') return this.scrollBy(-(this.msgHeight() - 1));
    if (name === 'tab') {
      if (this.focus === 'list' && this.chat) this.focus = 'input';
      else this.focus = 'list';
      return;
    }

    if (this.focus === 'list') return this.listKey(str, key);
    return this.inputKey(str, key);
  }

  listKey(str, key) {
    const items = this.listItems();
    const name = key.name;
    if (name === 'up') this.selected = Math.max(0, this.selected - 1);
    else if (name === 'down') this.selected = Math.min(items.length - 1, this.selected + 1);
    else if (name === 'home') this.selected = 0;
    else if (name === 'end') this.selected = items.length - 1;
    else if (name === 'return') {
      const it = items[this.selected];
      if (!it) return;
      if (it.type === 'new') return void this.startNewChat(it.number);
      this.filter = '';
      this.openChat(it.id);
    } else if (name === 'escape') {
      if (this.filter) { this.filter = ''; this.selected = 0; }
      else if (this.chat) this.focus = 'input';
    } else if (name === 'backspace') {
      this.filter = graphemes(this.filter).slice(0, -1).join('');
      this.selected = 0;
    } else if (isPrintable(str, key)) {
      this.filter += str;
      this.selected = 0;
      this.checkTypedPath();
    }
    this.selected = Math.max(0, Math.min(this.selected, this.listItems().length - 1));
  }

  inputKey(str, key) {
    const name = key.name;
    if (name === 'return' && !key.meta) return this.submit();
    if (name === 'enter' || (name === 'return' && key.meta)) return this.insertText('\n');
    if (name === 'escape') { this.focus = 'list'; return; }
    if (name === 'up') return this.scrollBy(3);
    if (name === 'down') return this.scrollBy(-3);
    if (name === 'left') this.cursor = Math.max(0, this.cursor - 1);
    else if (name === 'right') this.cursor = Math.min(this.input.length, this.cursor + 1);
    else if (name === 'home' || (key.ctrl && name === 'a')) this.cursor = 0;
    else if (name === 'end' || (key.ctrl && name === 'e')) this.cursor = this.input.length;
    else if (name === 'backspace') {
      if (!this.input.length && this.attachments.length) {
        const removed = this.attachments.pop();
        discardTemp(removed);
        this.flash(`Removed ${removed.name}`, S.gray);
      } else if (key.ctrl || key.meta) this.deleteWord();
      else if (this.cursor > 0) { this.input.splice(this.cursor - 1, 1); this.cursor--; }
    } else if (name === 'delete') this.input.splice(this.cursor, 1);
    else if (key.ctrl && name === 'w') this.deleteWord();
    else if (key.ctrl && name === 'u') { this.input.splice(0, this.cursor); this.cursor = 0; }
    else if (key.ctrl && name === 'k') this.input.splice(this.cursor);
    else if (isPrintable(str, key)) { this.insertText(str); this.checkTypedPath(); }
    else return;
    this.onTyped();
  }

  // ---------------- attachments (drag and drop) ----------------

  /** Files waiting to be sent in the open chat. Kept per chat, so switching chats doesn't lose them. */
  get attachments() {
    if (!this.chat) return [];
    return (this.pendingFiles[this.chat] ||= []);
  }

  handlePaste(text) {
    // Some terminals send an empty paste when the clipboard holds only an image: read it ourselves.
    if (!text) return void this.pasteFromClipboard();
    const files = parseDroppedFiles(text);
    if (files) return this.attach(files);
    this.insertText(text);
  }

  /**
   * Terminals without bracketed paste "type" a dropped path one character at a time.
   * Shortly after typing stops, check whether the box holds nothing but file paths.
   */
  checkTypedPath() {
    clearTimeout(this.pathTimer);
    this.pathTimer = setTimeout(() => {
      const inList = this.focus === 'list';
      const text = inList ? this.filter : this.input.join('');
      if (!looksLikePath(text)) return;
      const files = parseDroppedFiles(text);
      if (!files) return;
      if (inList) this.filter = '';
      else { this.input = []; this.cursor = 0; }
      this.attach(files);
      this.scheduleRender();
    }, 30);
  }

  async pasteFromClipboard() {
    if (!this.chat) return this.flash('Open a chat first, then paste', S.red);
    if (this.clipBusy) return;
    this.clipBusy = true;
    this.flash('Reading the clipboard…', S.gray);
    try {
      this.attach(await filesFromClipboard());
    } catch (err) {
      logger.warn({ err }, 'clipboard paste failed');
      this.flash(err.message, S.red);
    } finally {
      this.clipBusy = false;
      this.scheduleRender();
    }
  }

  attach(files) {
    if (!this.chat) return this.flash('Open a chat first, then drop the file into it', S.red);
    let added = 0;
    for (const f of files) {
      if (this.attachments.some((a) => a.path === f.path)) continue;
      try {
        this.attachments.push(describe(f));
        added++;
      } catch (err) {
        this.flash(err.message, S.red);
      }
    }
    this.focus = 'input';
    if (added) this.flash(`Attached ${added === 1 ? this.attachments.at(-1).name : `${added} files`}. Add a caption if you like, then Enter to send`, S.green);
  }

  insertText(text) {
    if (this.focus === 'list') {
      // Pasting into the list searches.
      this.filter += text.replace(/\n/g, ' ');
      this.selected = 0;
      return;
    }
    const gs = graphemes(text);
    this.input.splice(this.cursor, 0, ...gs);
    this.cursor += gs.length;
    this.onTyped();
  }

  deleteWord() {
    let i = this.cursor;
    while (i > 0 && /\s/.test(this.input[i - 1])) i--;
    while (i > 0 && !/\s/.test(this.input[i - 1])) i--;
    this.input.splice(i, this.cursor - i);
    this.cursor = i;
  }

  /** Shows "typing…" to the other person while you write, like the phone app does. */
  onTyped() {
    if (!this.chat) return;
    const t = this.typing;
    if (!this.input.length || this.input[0] === '/') return this.stopTyping();
    if (t.chat !== this.chat || Date.now() - t.at > 10000) {
      wa.sendTyping(this.chat, true);
      Object.assign(t, { chat: this.chat, at: Date.now() });
    }
    clearTimeout(t.timer);
    t.timer = setTimeout(() => this.stopTyping(), 5000);
  }

  stopTyping() {
    const t = this.typing;
    clearTimeout(t.timer);
    if (t.chat) wa.sendTyping(t.chat, false);
    t.chat = null;
  }

  async submit() {
    const raw = this.input.join('');
    const text = raw.trim();
    if (this.sending) return this.flash('Still sending, one moment…', S.gray);
    if (text.startsWith('/') && !text.startsWith('//')) return this.command(text);
    if (this.attachments.length) return this.sendAttachments(text.startsWith('//') ? text.slice(1) : text);
    if (!text) return;
    // Safety net: never send a dropped file's path as a message if the drop wasn't caught earlier.
    const dropped = looksLikePath(text) && parseDroppedFiles(text);
    if (dropped && this.chat) {
      this.input = [];
      this.cursor = 0;
      return this.attach(dropped);
    }

    if (!this.chat) return this.flash('Open a chat first (Tab to the list)', S.red);
    const message = text.startsWith('//') ? text.slice(1) : text;
    const chat = this.chat;
    this.input = [];
    this.cursor = 0;
    this.scroll = 0;
    this.stopTyping();
    try {
      await wa.sendText(chat, message);
    } catch (err) {
      logger.warn({ err }, 'send failed');
      this.flash(err instanceof wa.UserError ? err.message : `Not sent: ${err.message}`, S.red);
      if (!this.input.length) { this.input = graphemes(raw); this.cursor = this.input.length; }
    }
    this.scheduleRender();
  }

  /** Sends the attached files one by one; the caption goes with the first. */
  async sendAttachments(caption) {
    const chat = this.chat;
    const queue = this.attachments;
    const total = queue.length;
    this.sending = true;
    this.stopTyping();
    this.scroll = 0;
    let n = 0;
    try {
      while (queue.length) {
        const att = queue[0];
        n++;
        this.flash(`Sending ${total > 1 ? `${n}/${total} ` : ''}${att.name}…`, S.gray);
        await wa.sendFile(chat, att, n === 1 ? caption : '');
        discardTemp(queue.shift());
        if (n === 1 && this.chat === chat) { this.input = []; this.cursor = 0; } // caption went out
      }
      this.flash(total > 1 ? `Sent ${total} files` : 'Sent', S.green);
    } catch (err) {
      logger.warn({ err }, 'file send failed');
      this.flash(`Couldn't send ${queue[0]?.name ?? 'the file'}: ${err.message}`, S.red);
    } finally {
      this.sending = false;
      this.scheduleRender();
    }
  }

  async command(text) {
    const [cmd, ...rest] = text.split(/\s+/);
    const arg = text.slice(cmd.length).trim();
    const clear = () => { this.input = []; this.cursor = 0; };
    switch (cmd.toLowerCase()) {
      case '/help': case '/?':
        clear(); this.help = true; break;
      case '/quit': case '/exit': case '/q':
        clear(); this.onQuit(); break;
      case '/new': case '/chat':
        if (!rest.length) return this.flash('Usage: /new 919876543210', S.red);
        clear(); await this.startNewChat(arg); break;
      case '/open':
        clear();
        await this.openPhoto(arg ? Number(arg.replace('#', '')) : undefined);
        break;
      case '/name':
        if (!this.chat) return this.flash('Open a chat first', S.red);
        store.setAlias(this.chat, arg || null);
        clear();
        this.flash(arg ? `Named ${formatJid(this.chat)} "${arg}"` : 'Name removed', S.green);
        break;
      case '/logout':
        clear();
        try {
          this.flash('Logging out…', S.gray);
          await wa.logout();
        } catch (err) {
          this.flash(err.message, S.red);
        }
        break;
      default:
        this.flash(`Unknown command ${cmd}. Type /help (or //text to send it as a message)`, S.red);
    }
    this.scheduleRender();
  }

  /** Opens photo #n of this chat (default: the latest) in the system image viewer, downloading it first if needed. */
  async openPhoto(n) {
    if (!this.chat) return this.flash('Open a chat first', S.red);
    const photos = store.history(this.chat).filter((m) => m.photo);
    if (!photos.length) return this.flash('No photos in this chat', S.red);
    if (n !== undefined && !(Number.isInteger(n) && n >= 1 && n <= photos.length)) {
      return this.flash(`Use /open 1 to /open ${photos.length}`, S.red);
    }
    const no = n ?? photos.length;
    const entry = photos[no - 1];
    try {
      if (entry.photo.status !== 'ready') this.flash(`Downloading photo #${no}…`, S.gray);
      const file = await wa.downloadPhoto(entry);
      wa.openFile(file);
      this.flash(`Opened photo #${no}`, S.green);
    } catch (err) {
      this.flash(err.message, S.red);
    }
    this.scheduleRender();
  }

  cycleChat(dir) {
    const items = this.listItems().filter((it) => it.type === 'chat');
    if (!items.length) return;
    const cur = items.findIndex((it) => it.id === this.chat);
    const next = items[(cur + dir + items.length) % items.length];
    this.openChat(next.id, { focus: this.focus });
  }

  scrollBy(n) {
    this.scroll = Math.max(0, this.scroll + n); // upper bound is applied while rendering
  }

  // ---------------- layout ----------------
  layout() {
    const cols = Math.max(20, this.out.columns || 80);
    const rows = Math.max(8, this.out.rows || 24);
    const top = 2;                 // row 1 = title bar
    const bottom = rows - 2;       // rows-1 = rule, rows = input
    const height = bottom - top + 1;
    if (cols < 70) {
      // Narrow terminal: one pane at a time.
      const showList = this.focus === 'list' || !this.chat;
      return { cols, rows, top, height, list: showList ? { x: 1, w: cols } : null, msgs: showList ? null : { x: 1, w: cols } };
    }
    const lw = Math.min(38, Math.max(24, Math.floor(cols * 0.3)));
    return { cols, rows, top, height, list: { x: 1, w: lw }, sep: lw + 1, msgs: { x: lw + 2, w: cols - lw - 1 } };
  }

  msgHeight() {
    return Math.max(1, this.layout().height - 2);
  }

  // ---------------- rendering ----------------
  render() {
    if (!this.active) return;
    const L = this.layout();
    const rows = Array.from({ length: L.rows }, () => []);
    const put = (r, x, text) => { if (r >= 1 && r <= L.rows) rows[r - 1].push([x, text]); };
    this.frameImages = []; // photo previews placed by renderMessages

    this.renderTitle(put, L);
    // Side by side, the chat list runs to the bottom and the input sits under the conversation.
    L.input = L.msgs && L.list ? L.msgs : { x: 1, w: L.cols };
    if (L.list) this.renderList(put, L.list.x, L.list.w, L.top, L.height + (L.sep ? 2 : 0));
    if (L.sep) for (let r = L.top; r <= L.rows; r++) put(r, L.sep, paint(S.gray, '│'));
    if (L.msgs) {
      if (this.help) this.renderHelp(put, L.msgs.x, L.msgs.w, L.top, L.height);
      else this.renderMessages(put, L.msgs.x, L.msgs.w, L.top, L.height);
    } else if (this.help) {
      this.renderHelp(put, 1, L.cols, L.top, L.height);
    }
    this.renderAttachments(put, L.rows - 1, L.input.x, L.input.w);
    const cursor = this.renderInput(put, L);

    // Rows a photo covers carry its id in their key, so they get cleared when it moves away.
    const rowTags = new Array(L.rows).fill('');
    for (const im of this.frameImages) {
      for (let k = 0; k < im.count; k++) rowTags[im.r - 1 + k] += `${im.pkey}@${im.c}/${im.from};`;
    }

    // Write only the rows that changed.
    let buf = '\x1b[?2026h\x1b[?25l';
    const rewritten = new Set();
    rows.forEach((parts, i) => {
      const line = parts.map(([x, t]) => `\x1b[${i + 1};${x}H${t}`).join('');
      const key = rowTags[i] ? `${line}\0${rowTags[i]}` : line;
      if (this.prevRows[i] !== key) {
        buf += `\x1b[${i + 1};1H\x1b[2K${line}${S.reset}`;
        this.prevRows[i] = key;
        rewritten.add(i + 1);
      }
    });

    // Draw photos that are new here, or whose rows were just cleared by a rewrite.
    const drawn = new Set();
    for (const im of this.frameImages) {
      const sig = `${im.pkey}@${im.r},${im.c}/${im.from}+${im.count}`;
      let needed = !this.drawnImages?.has(sig);
      for (let k = 0; k < im.count && !needed; k++) if (rewritten.has(im.r + k)) needed = true;
      if (needed) {
        const six = this.sixelFor(im);
        if (!six) continue; // not ready yet: try again next frame
        buf += `\x1b[${im.r};${im.c}H${six}`;
      }
      drawn.add(sig);
    }
    this.drawnImages = drawn;

    if (cursor) buf += `\x1b[${cursor.r};${cursor.c}H\x1b[?25h`;
    buf += '\x1b[?2026l';
    const unread = store.totalUnread();
    const title = unread ? `(${unread}) wacli` : 'wacli';
    if (title !== this.lastTitle) { buf += `\x1b]0;${title}\x07`; this.lastTitle = title; }
    this.out.write(buf);
  }

  renderTitle(put, L) {
    const st = wa.state;
    let status;
    if (st.status === 'open') {
      const me = st.me ? `${st.me.name ? st.me.name + ' ' : ''}${formatJid(st.me.id)}` : '';
      status = `● ${me}`;
      if (this.sync != null) status += `  · syncing history ${Math.round(this.sync)}%`;
    } else if (st.status === 'qr' || st.status === 'logged_out') status = '○ Logged out';
    else status = '○ Reconnecting…';
    const left = ` wacli  ${status}`;
    const right = this.flashMsg ? '' : L.cols < 80 ? 'F1 help · Esc back ' : 'F1 help · Tab switch · Ctrl+C quit ';
    const rightW = width(right);
    put(1, 1, paint(S.bar, fit(left, L.cols - rightW, { ellipsis: true }) + right));
    if (this.flashMsg) {
      const msg = ` ${this.flashMsg.text} `;
      const w = Math.min(width(msg), Math.max(10, L.cols - width(left) - 2));
      put(1, L.cols - w + 1, paint(S.inverse + this.flashMsg.style, fit(msg, w)));
    }
  }

  renderList(put, x, w, top, height) {
    const focused = this.focus === 'list';
    // Search row
    let search;
    if (this.filter) search = paint(S.bold, fit(` Search: ${this.filter}`, w));
    else search = paint(S.gray, fit(focused ? ' Type to search or enter a number' : ` Chats (${Object.keys(store.chats).length})`, w));
    put(top, x, search);
    put(top + 1, x, paint(S.gray, '─'.repeat(w)));

    const items = this.listItems();
    const per = 2;
    const visible = Math.max(1, Math.floor((height - 2) / per));
    if (this.selected < this.listScroll) this.listScroll = this.selected;
    if (this.selected >= this.listScroll + visible) this.listScroll = this.selected - visible + 1;
    this.listScroll = Math.max(0, Math.min(this.listScroll, Math.max(0, items.length - visible)));

    if (!items.length) {
      const msg = this.filter ? ' No matches' : wa.state.status === 'open' ? ' No chats yet. Waiting for history…' : ' Connecting…';
      put(top + 2, x, paint(S.gray, fit(msg, w)));
      if (!this.filter) put(top + 3, x, paint(S.gray, fit(' Type a number to start a chat', w)));
    }

    for (let i = 0; i < visible; i++) {
      const it = items[this.listScroll + i];
      if (!it) break;
      const r = top + 2 + i * per;
      const isSel = this.listScroll + i === this.selected;
      const bg = isSel ? (focused ? S.selected : '') : '';
      const marker = isSel ? paint(S.green + S.bold, '▌') : ' ';

      if (it.type === 'new') {
        put(r, x, marker + paint(bg + S.green, fit(` + New chat with +${it.number}`, w - 1)));
        put(r + 1, x, ' ' + paint(bg + S.gray, fit('   press Enter', w - 1)));
        continue;
      }
      const chat = store.chats[it.id];
      const last = store.lastMessage(it.id);
      const unread = chat.unread || 0;
      const when = shortWhen(chat.lastTs || last?.ts);
      const isOpen = it.id === this.chat;

      const nameW = Math.max(1, w - 2 - width(when) - 1);
      const nameStyle = unread ? S.bold : isOpen ? S.green : '';
      put(r, x, marker + paint(bg + nameStyle, ' ' + fit(store.displayName(it.id), nameW)) + paint(bg + (unread ? S.green : S.gray), when + ' '));

      const badge = unread ? ` ${unread > 99 ? '99+' : unread} ` : '';
      let preview = '';
      if (last) {
        const tick = last.fromMe ? (TICKS[last.status ?? 2]?.[0] || '') + ' ' : '';
        preview = tick + last.text.replace(/\s+/g, ' ');
      }
      const prevW = Math.max(1, w - 2 - width(badge) - (badge ? 1 : 0));
      put(r + 1, x, ' ' + paint(bg + S.gray, ' ' + fit(preview, prevW)) + (badge ? paint(S.bar + S.bold, badge) + paint(bg, ' ') : ''));
    }

    if (items.length > visible) {
      const more = this.listScroll + visible < items.length ? '▼' : ' ';
      put(top + height - 1, x + w - 1, paint(S.gray, more));
    }
  }

  // ---------------- inline photo previews (sixel) ----------------

  /**
   * Size (in cells) of a photo's inline preview, starting its generation if needed.
   * Returns null when there's no preview to show (not supported, not downloaded, failed).
   */
  previewFor(entry, w) {
    if (!graphics.sixel || entry.photo?.status !== 'ready' || !entry.photo.file) return null;
    const maxCols = Math.max(8, Math.min(48, Math.floor(w * 0.6)));
    const maxRows = Math.max(3, Math.min(12, Math.floor(this.msgHeight() * 0.6)));
    const pkey = `${entry.id}|${maxCols}|${maxRows}`;
    let p = this.previews.get(pkey);
    if (!p) {
      p = { state: 'loading' };
      this.previews.set(pkey, p);
      if (this.previews.size > 300) this.previews.delete(this.previews.keys().next().value);
      makePreview(path.join(MEDIA_DIR, entry.photo.file), maxCols, maxRows)
        .then((img) => { p.state = 'ready'; p.img = img; })
        .catch((err) => { p.state = 'failed'; logger.warn({ err, id: entry.id }, 'preview failed'); })
        .finally(() => this.scheduleRender());
    }
    if (p.state === 'failed') return null;
    if (p.state === 'ready') return { pkey, cols: p.img.cols, rows: p.img.rows };
    // Not ready yet: make room using the size WhatsApp told us, so the chat doesn't jump.
    const est = previewCells(entry.photo.w, entry.photo.h, maxCols, maxRows);
    return est && { pkey, ...est };
  }

  /** Sixel data for a placed preview (cropped if partly scrolled out), or null if not ready. */
  sixelFor(im) {
    const p = this.previews.get(im.pkey);
    if (p?.state !== 'ready') return null;
    const key = `${im.pkey}|${im.from}|${im.count}`;
    let six = this.sixelCache.get(key);
    if (six === undefined) {
      six = encodeSixel(p.img, im.from, im.count);
      this.sixelCache.set(key, six);
      if (this.sixelCache.size > 60) this.sixelCache.delete(this.sixelCache.keys().next().value);
    }
    return six;
  }

  /** Display lines for one message: [{ indent, parts: [[style, text]] }]. Cached. */
  messageLines(m, w, photoNo = 0) {
    const pv = m.photo ? this.previewFor(m, w) : null;
    const keyStr = `${m.id}|${w}|${m.status}|${m.text.length}|${photoNo}|${m.photo?.status}|${pv ? `${pv.pkey}:${pv.cols}x${pv.rows}` : ''}`;
    const cached = this.lineCache.get(keyStr);
    if (cached) return cached;

    const maxW = Math.max(16, Math.floor(w * 0.75));
    const meta = timeOf(m.ts);
    const tick = m.fromMe ? TICKS[m.status ?? 2] : null;
    const metaW = width(meta) + (tick ? 1 + width(tick[0]) : 0);
    const textStyle = m.fromMe ? S.green : m.media ? S.cyan : '';

    // Photos get a number to open them by, and a line saying where the download is at.
    let text = m.text;
    let tag = null;
    if (m.photo && photoNo) {
      text = text.replace(/^📷 Photo/, `📷 Photo #${photoNo}`);
      tag = {
        ready: pv ? `/open ${photoNo} for full size` : `/open ${photoNo} to view`,
        downloading: 'downloading…',
        remote: `/open ${photoNo} to download and view`,
        failed: `download failed · /open ${photoNo} to retry`,
      }[m.photo.status] || null;
    }
    const styled = wrap(text, maxW).map((t) => [textStyle, t]);
    if (tag) styled.push(...wrap(tag, maxW).map((t) => [S.gray, t]));
    const textLines = styled.map(([, t]) => t);
    const lastW = width(textLines[textLines.length - 1]);
    const metaInline = lastW + 2 + metaW <= maxW;
    const blockW = Math.max(...textLines.map(width), metaInline ? lastW + 2 + metaW : metaW, pv ? pv.cols : 0);
    const indent = m.fromMe ? Math.max(0, w - 1 - blockW) : 1;

    const metaParts = [[S.gray, meta], ...(tick ? [[S.gray, ' '], [tick[1], tick[0]]] : [])];
    const lines = styled.map(([style, t]) => ({ indent, parts: [[style, t]] }));
    // The photo itself goes above its caption: blank rows that the preview is drawn over.
    if (pv) {
      const imgIndent = m.fromMe ? indent + blockW - pv.cols : indent; // your photos hug the right edge
      const imageRows = Array.from({ length: pv.rows }, (_, row) => ({ indent: imgIndent, parts: [], image: { pkey: pv.pkey, row, rows: pv.rows } }));
      lines.unshift(...imageRows);
    }
    const last = lines[lines.length - 1];
    if (metaInline) {
      // Right-align the time inside the bubble, like the phone does.
      last.parts.push(['', ' '.repeat(blockW - lastW - metaW)], ...metaParts);
    } else {
      lines.push({ indent: indent + blockW - metaW, parts: metaParts });
    }
    if (this.lineCache.size > 5000) this.lineCache.clear();
    this.lineCache.set(keyStr, lines);
    return lines;
  }

  renderMessages(put, x, w, top, height) {
    if (!this.chat) {
      const lines = [
        '',
        paint(S.bold, 'Welcome to wacli'),
        '',
        'Pick a chat on the left with ↑/↓ and Enter,',
        'or type a phone number with country code to start one.',
        '',
        paint(S.gray, 'F1 or /help shows all keys and commands.'),
      ];
      lines.forEach((l, i) => put(top + 1 + i, x + 2, l));
      return;
    }

    // Header
    const name = store.displayName(this.chat);
    const num = formatJid(this.chat);
    const p = this.presence[this.chat];
    const pres = p === 'composing' ? 'typing…' : p === 'recording' ? 'recording audio…' : p === 'available' ? 'online' : '';
    let header = ' ' + paint(S.bold, name);
    let hw = 1 + width(name);
    if (num !== name) { header += paint(S.gray, '  ' + num); hw += 2 + width(num); }
    if (pres) { header += paint(S.green, '  ' + pres); hw += 2 + width(pres); }
    put(top, x, hw > w ? paint(S.bold, ' ' + fit(name, w - 1)) : header);
    put(top + 1, x, paint(S.gray, '─'.repeat(w)));

    // Messages, bottom-aligned
    const msgH = height - 2;
    const lines = [];
    let lastDay = null;
    let photoNo = 0;
    for (const m of store.history(this.chat)) {
      if (m.photo) photoNo++;
      const d = dayKey(m.ts);
      if (d !== lastDay) {
        if (lines.length) lines.push(null);
        const label = ` ${dayLabel(m.ts)} `;
        const side = Math.max(0, Math.floor((w - width(label)) / 2));
        lines.push({ indent: side, parts: [[S.gray, label]] });
        lastDay = d;
      }
      lines.push(null); // blank line between messages
      lines.push(...this.messageLines(m, w, m.photo ? photoNo : 0));
    }
    if (!store.history(this.chat).length) {
      lines.push(null, { indent: 2, parts: [[S.gray, 'No messages here yet. Say hi 👋']] });
    }

    const maxScroll = Math.max(0, lines.length - msgH);
    this.scroll = Math.min(this.scroll, maxScroll);
    const end = lines.length - this.scroll;
    const start = Math.max(0, end - msgH);
    const view = lines.slice(start, end);
    const offset = msgH - view.length;
    // Where each visible photo lands, and which of its rows are on screen (it may be cut off at the top or bottom).
    const placed = new Map();
    view.forEach((line, i) => {
      if (!line?.image) return;
      const r = top + 2 + offset + i;
      const im = placed.get(line.image.pkey);
      if (im) im.count++;
      else placed.set(line.image.pkey, { pkey: line.image.pkey, r, c: x + line.indent, from: line.image.row, count: 1 });
    });
    this.frameImages.push(...placed.values());
    view.forEach((line, i) => {
      if (!line || line.image) return;
      put(top + 2 + offset + i, x + line.indent, line.parts.map(([s, t]) => paint(s, t)).join(''));
    });
    if (this.scroll > 0) {
      const hint = ` ↓ ${this.scroll} more lines (PgDn) `;
      put(top + height - 1, x + Math.max(0, w - width(hint) - 1), paint(S.inverse, hint));
    }
    if (start > 0 && this.scroll === maxScroll && maxScroll > 0) {
      put(top + 2, x + Math.max(0, Math.floor((w - 22) / 2)), paint(S.gray, '(start of saved history)'));
    }
  }

  renderHelp(put, x, w, top, height) {
    put(top, x, paint(S.bold, fit(' Help', w)));
    put(top + 1, x, paint(S.gray, '─'.repeat(w)));
    const keyW = 18;
    const rows = HELP.length > height - 3 ? HELP.filter(([k, d]) => k || d) : HELP; // drop spacing when short
    rows.slice(0, height - 3).forEach(([k, d], i) => {
      const r = top + 2 + i;
      if (!d && k) put(r, x + 1, paint(S.bold + S.green, k));
      else if (k || d) put(r, x + 1, paint(S.cyan, fit(k, keyW)) + fit(d, Math.max(1, w - keyW - 2)));
    });
    put(top + height - 1, x + 1, paint(S.gray, 'Press any key to close'));
  }

  /** The line above the message box: a plain rule, or the files waiting to be sent. */
  renderAttachments(put, r, x, w) {
    const atts = this.attachments;
    if (!atts.length) return put(r, x, paint(S.gray, '─'.repeat(w)));
    let line = paint(S.gray, '─ ') + '📎 ';
    let used = 5;
    for (let i = 0; i < atts.length; i++) {
      const a = atts[i];
      const chip = ` ${KIND_ICON[a.kind]} ${a.name}  ${formatSize(a.size)} `;
      const left = atts.length - i - 1;
      const reserve = left ? width(` +${left} more`) : 0;
      let chipW = width(chip);
      if (used + chipW + 1 + reserve > w) {
        chipW = w - used - 1 - reserve;
        if (chipW < 12) { // no room for even a short name
          line += paint(S.gray, ` +${atts.length - i} more`);
          used += width(` +${atts.length - i} more`);
          break;
        }
      }
      line += paint(S.inverse, fit(chip, chipW)) + ' ';
      used += chipW + 1;
      if (chipW < width(chip) && left) {
        line += paint(S.gray, `+${left} more`);
        used += width(`+${left} more`);
        break;
      }
    }
    if (used < w) line += paint(S.gray, '─'.repeat(w - used));
    put(r, x, line);
  }

  renderInput(put, L) {
    const r = L.rows;
    const { x, w } = L.input;
    if (this.focus !== 'input' || !this.chat) {
      const hint = this.chat
        ? ' ↑↓ choose · Enter open · Tab back to the message box · F1 help'
        : ' ↑↓ choose a chat · Enter open · type to search · F1 help';
      put(r, x, paint(S.gray, fit(hint, w)));
      return null;
    }
    const prompt = ' › ';
    const avail = Math.max(4, w - width(prompt) - 1);
    const shown = this.input.map((g) => (g === '\n' ? '↵' : g));
    const widths = shown.map(width);
    // Keep the cursor visible by scrolling the line sideways.
    if (this.cursor < this.inputScroll) this.inputScroll = this.cursor;
    const span = (a, b) => widths.slice(a, b).reduce((s, n) => s + n, 0);
    while (this.inputScroll < this.cursor && span(this.inputScroll, this.cursor) > avail - 1) this.inputScroll++;
    let used = 0;
    let text = '';
    for (let i = this.inputScroll; i < shown.length && used + widths[i] <= avail; i++) {
      text += shown[i] === '↵' ? paint(S.gray, '↵') : shown[i];
      used += widths[i];
    }
    if (!shown.length) {
      text = paint(S.gray, this.attachments.length
        ? 'Add a caption (optional) · Enter send · Backspace remove file'
        : `Message ${store.displayName(this.chat)} · drop a file or ${PASTE_KEY} to paste an image`);
    }
    put(r, x, paint(S.green + S.bold, prompt) + text);
    return { r, c: x + width(prompt) + span(this.inputScroll, this.cursor) };
  }
}

/** Pasted images and GIFs are downloaded to a temp folder; delete them once sent or removed. */
function discardTemp(att) {
  if (att?.path && path.resolve(att.path).startsWith(TMP_DIR + path.sep)) rmSync(att.path, { force: true });
}

function isPrintable(str, key) {
  if (!str || key.ctrl || key.meta) return false;
  // eslint-disable-next-line no-control-regex
  return !/[\x00-\x1f\x7f]/.test(str);
}
