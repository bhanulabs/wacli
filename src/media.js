import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { HOME, logger } from './config.js';

const MB = 1024 * 1024;
const MAX_MEDIA = 100 * MB;      // WhatsApp's limit for photos/videos/audio
const MAX_DOCUMENT = 2048 * MB;  // and for documents

const MIME = {
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', gif: 'image/gif',
  bmp: 'image/bmp', tif: 'image/tiff', tiff: 'image/tiff', heic: 'image/heic', heif: 'image/heif', avif: 'image/avif',
  mp4: 'video/mp4', mov: 'video/quicktime', '3gp': 'video/3gpp', mkv: 'video/x-matroska', webm: 'video/webm', avi: 'video/x-msvideo',
  mp3: 'audio/mpeg', m4a: 'audio/mp4', aac: 'audio/aac', ogg: 'audio/ogg', opus: 'audio/ogg', wav: 'audio/wav', amr: 'audio/amr',
  pdf: 'application/pdf', txt: 'text/plain', csv: 'text/csv', zip: 'application/zip', json: 'application/json',
  doc: 'application/msword', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ppt: 'application/vnd.ms-powerpoint', pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
};
// Images we convert to JPEG and send as a photo. GIF stays a file so it keeps its animation.
const PHOTO = new Set(['jpg', 'jpeg', 'png', 'webp', 'bmp', 'tif', 'tiff', 'avif', 'heic', 'heif']);
// WhatsApp only plays these inline; other video formats go as files.
const VIDEO = new Set(['mp4', '3gp']);
const AUDIO = new Set(['mp3', 'm4a', 'aac', 'ogg', 'opus', 'amr']);

const ext = (file) => path.extname(file).slice(1).toLowerCase();

export function kindOf(file) {
  const e = ext(file);
  if (PHOTO.has(e)) return 'photo';
  if (VIDEO.has(e)) return 'video';
  if (AUDIO.has(e)) return 'audio';
  return 'file';
}

export const KIND_ICON = { photo: '📷', video: '🎥', audio: '🎤', file: '📄', gif: '🎞️' };

export function formatSize(bytes) {
  if (bytes >= MB) return `${(bytes / MB).toFixed(bytes >= 10 * MB ? 0 : 1)} MB`;
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

function existingFile(p) {
  try {
    const st = statSync(p);
    return st.isFile() ? { path: path.resolve(p), size: st.size } : null;
  } catch {
    return null;
  }
}

/** Turns one pasted path (in any shell's quoting style) into a local path. */
function normalizePath(p) {
  p = p.trim();
  if (/^file:\/\//i.test(p)) {
    try { return fileURLToPath(p); } catch { return p; }
  }
  if (p === '~' || p.startsWith('~/') || p.startsWith('~\\')) p = path.join(os.homedir(), p.slice(1));
  if (process.platform === 'win32') {
    // Git Bash / MSYS style /c/Users/... and WSL style /mnt/c/Users/...
    const m = /^\/(?:mnt\/)?([a-z])\/(.*)$/i.exec(p);
    if (m) p = `${m[1].toUpperCase()}:/${m[2]}`;
  }
  return p;
}

/**
 * Dropping files onto a terminal "types" their paths. Returns the files if `text` is
 * nothing but one or more paths to existing files, otherwise null (so it's normal text).
 */
export function parseDroppedFiles(text) {
  text = String(text || '').trim();
  if (!text || text.length > 10000) return null;

  // Some terminals don't quote a single path with spaces in it.
  const whole = existingFile(normalizePath(text.replace(/^(["'])(.*)\1$/s, '$2')));
  if (whole) return [whole];

  const files = [];
  const re = process.platform === 'win32'
    ? /"([^"]+)"|'([^']+)'|(\S+)/g
    : /"([^"]+)"|'([^']+)'|((?:\\.|\S)+)/g; // macOS/Linux escape spaces as "\ "
  for (const m of text.matchAll(re)) {
    let p = m[1] ?? m[2] ?? m[3];
    if (m[3] && process.platform !== 'win32') p = p.replace(/\\(.)/g, '$1');
    const f = existingFile(normalizePath(p));
    if (!f) return null;
    files.push(f);
  }
  return files.length ? files : null;
}

/** Does this look like it could be a path (cheap check before touching the disk)? */
export function looksLikePath(text) {
  return /^\s*(["']?([a-z]:[\\/]|[\\/]|~[\\/]|\.{1,2}[\\/]|file:\/\/))/i.test(text);
}

/** Describes a file for the attachment bar. Throws if it can't be sent. */
export function describe(file) {
  const kind = file.kind || kindOf(file.path);
  const name = file.name || path.basename(file.path);
  const limit = kind === 'file' ? MAX_DOCUMENT : MAX_MEDIA;
  if (file.size > limit) throw new Error(`${name} is too big (${formatSize(file.size)}, max ${formatSize(limit)})`);
  if (file.size === 0) throw new Error(`${name} is empty`);
  return { ...file, name, kind };
}

// ---------------- clipboard (Alt+V): GIFs from Win + . , screenshots, copied files ----------------

export const TMP_DIR = path.join(HOME, 'tmp');

/** Files fetched from the clipboard/web are kept only until sent; clear leftovers from last time. */
export function cleanTmp() {
  rmSync(TMP_DIR, { recursive: true, force: true });
}

function tmpFile(ext) {
  mkdirSync(TMP_DIR, { recursive: true });
  return path.join(TMP_DIR, `${Date.now()}-${Math.random().toString(36).slice(2, 8)}.${ext}`);
}

// Reads the Windows clipboard: copied files, an <img> in copied HTML (the emoji panel's GIFs
// arrive like this), or a bitmap (screenshots). Prints one line of JSON.
const CLIPBOARD_PS = `
Add-Type -AssemblyName System.Windows.Forms, System.Drawing
$d = [System.Windows.Forms.Clipboard]::GetDataObject()
$r = @{}
if ($d) {
  if ($d.GetDataPresent('FileDrop')) { $r.files = @($d.GetData('FileDrop')) }
  if ($d.GetDataPresent('HTML Format')) {
    $h = [string]$d.GetData('HTML Format')
    if ($h -match '<img[^>]+src="([^"]+)"') { $r.imgSrc = $matches[1] }
  }
  if ($d.GetDataPresent('Bitmap')) {
    $img = [System.Windows.Forms.Clipboard]::GetImage()
    if ($img) { $img.Save($env:WATUI_CLIP_OUT, [System.Drawing.Imaging.ImageFormat]::Png); $r.image = $env:WATUI_CLIP_OUT }
  }
  if ($d.GetDataPresent('Text')) { $r.text = [string]$d.GetData('Text') }
}
$r | ConvertTo-Json -Compress
`;

/** Runs a program and resolves to its stdout as a Buffer. */
function runProgram(cmd, args, { env } = {}) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { encoding: 'buffer', maxBuffer: 128 * MB, timeout: 15000, windowsHide: true, env: env || process.env },
      (err, stdout, stderr) => {
        if (err) reject(Object.assign(err, { stderr: String(stderr || '') }));
        else resolve(stdout);
      });
  });
}

/** What the clipboard readers use; tests swap these out. */
export const clipboardSystem = { run: runProgram, platform: process.platform, env: process.env };

/**
 * Every reader returns the same shape:
 * { files?: [path], imgSrc?: url from copied HTML, image?: temp file with a copied image, text?: string }
 */
async function readWindowsClipboard() {
  const out = tmpFile('png');
  let stdout;
  try {
    stdout = await clipboardSystem.run('powershell.exe', ['-NoProfile', '-NonInteractive', '-STA', '-Command', CLIPBOARD_PS],
      { env: { ...clipboardSystem.env, WATUI_CLIP_OUT: out } });
  } catch (err) {
    throw new Error(`Couldn't read the clipboard: ${err.message}`);
  }
  try {
    return JSON.parse(stdout.toString('utf8').trim() || '{}');
  } catch {
    return {};
  }
}

// macOS: JavaScript for Automation (built into every Mac via osascript) talking to NSPasteboard.
// Writes a copied image to argv[0] and prints JSON.
const CLIPBOARD_JXA = `
ObjC.import('AppKit');
function run(argv) {
  var out = argv[0];
  var pb = $.NSPasteboard.generalPasteboard;
  var r = {};
  var str = function (type) {
    var s = pb.stringForType(type);
    return (s && !s.isNil()) ? ObjC.unwrap(s) : null;
  };
  try {
    var urls = pb.readObjectsForClassesOptions($([$.NSURL]), $({}));
    if (urls && !urls.isNil() && urls.count > 0) {
      var files = [];
      for (var i = 0; i < urls.count; i++) {
        var u = urls.objectAtIndex(i);
        if (u.isFileURL) files.push(ObjC.unwrap(u.path));
      }
      if (files.length) r.files = files;
    }
  } catch (e) {}
  try {
    var html = str('public.html');
    if (html) {
      var m = /<img[^>]+src="([^"]+)"/i.exec(html);
      if (m) r.imgSrc = m[1];
    }
  } catch (e) {}
  try {
    var types = [['public.png', 'png'], ['public.jpeg', 'jpg'], ['public.tiff', 'tiff']];
    for (var t = 0; t < types.length; t++) {
      var data = pb.dataForType(types[t][0]);
      if (data && !data.isNil() && data.length > 0) {
        var file = out + '.' + types[t][1];
        if (data.writeToFileAtomically(file, true)) r.image = file;
        break;
      }
    }
  } catch (e) {}
  try {
    var text = str('public.utf8-plain-text');
    if (text) r.text = text;
  } catch (e) {}
  return JSON.stringify(r);
}
`;

async function readMacClipboard() {
  const out = tmpFile('clip').replace(/\.clip$/, ''); // the script adds .png / .jpg / .tiff
  let stdout;
  try {
    stdout = await clipboardSystem.run('osascript', ['-l', 'JavaScript', '-e', CLIPBOARD_JXA, out]);
  } catch (err) {
    throw new Error(`Couldn't read the clipboard: ${(err.stderr || err.message).trim()}`);
  }
  try {
    return JSON.parse(stdout.toString('utf8').trim() || '{}');
  } catch {
    return {};
  }
}

// Linux: wl-paste (Wayland, package "wl-clipboard") or xclip (X11).
const IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/bmp', 'image/tiff', 'image/gif'];
const IMAGE_EXT = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/bmp': 'bmp', 'image/tiff': 'tiff', 'image/gif': 'gif' };

function linuxTools() {
  const { env } = clipboardSystem;
  const wl = {
    name: 'wl-paste',
    list: () => clipboardSystem.run('wl-paste', ['--list-types']),
    get: (type) => clipboardSystem.run('wl-paste', ['--no-newline', '--type', type]),
  };
  const x = {
    name: 'xclip',
    list: () => clipboardSystem.run('xclip', ['-selection', 'clipboard', '-t', 'TARGETS', '-o']),
    get: (type) => clipboardSystem.run('xclip', ['-selection', 'clipboard', '-t', type, '-o']),
  };
  const tools = [];
  if (env.WAYLAND_DISPLAY) tools.push(wl);
  if (env.DISPLAY) tools.push(x);
  if (!tools.length) tools.push(wl, x); // unknown session: try both
  return tools;
}

async function readLinuxClipboard() {
  let tool = null;
  let types = [];
  let missing = 0;
  for (const t of linuxTools()) {
    try {
      types = (await t.list()).toString('utf8').split('\n').map((s) => s.trim()).filter(Boolean);
      tool = t;
      break;
    } catch (err) {
      if (err.code === 'ENOENT') { missing++; continue; }
      // The tool ran but the clipboard is empty (both tools exit with an error then).
      tool = t;
      types = [];
      break;
    }
  }
  if (!tool) {
    throw new Error(missing
      ? 'To paste from the clipboard, install wl-clipboard (Wayland) or xclip (X11), e.g. sudo apt install wl-clipboard xclip'
      : "Couldn't read the clipboard");
  }

  const r = {};
  const get = async (type) => { try { return await tool.get(type); } catch { return null; } };
  const has = (type) => types.includes(type);

  // Files copied in a file manager
  const uriType = has('text/uri-list') ? 'text/uri-list' : has('x-special/gnome-copied-files') ? 'x-special/gnome-copied-files' : null;
  if (uriType) {
    const list = (await get(uriType))?.toString('utf8') || '';
    const files = list.split(/\r?\n/).map((s) => s.trim())
      .filter((s) => /^file:\/\//i.test(s))
      .map((s) => { try { return fileURLToPath(s); } catch { return null; } })
      .filter(Boolean);
    if (files.length) r.files = files;
  }
  if (has('text/html')) {
    const html = (await get('text/html'))?.toString('utf8') || '';
    const m = /<img[^>]+src="([^"]+)"/i.exec(html);
    if (m) r.imgSrc = m[1];
  }
  const imageType = IMAGE_TYPES.find(has) || types.find((t) => t.startsWith('image/'));
  if (imageType) {
    const data = await get(imageType);
    if (data?.length) {
      const file = tmpFile(IMAGE_EXT[imageType] || 'png');
      writeFileSync(file, data);
      r.image = file;
    }
  }
  const textType = ['text/plain;charset=utf-8', 'UTF8_STRING', 'text/plain', 'STRING'].find(has);
  if (textType) {
    const text = (await get(textType))?.toString('utf8');
    if (text) r.text = text;
  }
  return r;
}

const decodeHtml = (s) => s.replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>');

async function download(url, ext, wantType) {
  const res = await fetch(url, { signal: AbortSignal.timeout(30000), redirect: 'follow' });
  if (!res.ok) throw new Error(`download failed (HTTP ${res.status})`);
  const type = res.headers.get('content-type') || '';
  if (wantType && !type.startsWith(wantType)) throw new Error(`expected ${wantType}, got ${type || 'unknown'}`);
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length > MAX_MEDIA) throw new Error('too big');
  const file = tmpFile(ext);
  writeFileSync(file, buf);
  return { path: file, size: buf.length };
}

/**
 * A GIF from GIPHY. WhatsApp's "GIFs" are really short looping MP4s, and GIPHY serves an
 * MP4 next to every GIF, so we fetch that and send it with gifPlayback (no conversion needed).
 */
async function fetchGiphy(url) {
  const id = /\/media\/(?:[^/]+\/)?([A-Za-z0-9]+)\/[^/]+\.(?:gif|webp|mp4)/.exec(url)?.[1]
    || /giphy\.com\/(?:gifs|stickers)\/(?:[^/?#]*-)?([A-Za-z0-9]+)\/?(?:[?#].*)?$/.exec(url)?.[1]; // a giphy.com page link
  const candidates = [url.replace(/\/[^/]+\.(gif|webp)(\?.*)?$/i, '/giphy.mp4')];
  if (id) candidates.push(`https://media.giphy.com/media/${id}/giphy.mp4`);
  let lastErr;
  for (const mp4 of candidates) {
    try {
      const f = await download(mp4, 'mp4', 'video/mp4');
      return { ...f, kind: 'gif', name: 'GIF from GIPHY' };
    } catch (err) {
      lastErr = err;
    }
  }
  throw new Error(`Couldn't get the GIF: ${lastErr?.message}`);
}

const isGiphy = (url) => /^https?:\/\/([a-z0-9-]+\.)*giphy\.com\//i.test(url);

/**
 * What Alt+V should attach: a list of files ready for describe(), or throws a message to show.
 * Works on Windows (PowerShell), macOS (osascript) and Linux (wl-paste or xclip).
 */
export async function filesFromClipboard() {
  const { platform } = clipboardSystem;
  const clip = platform === 'win32' ? await readWindowsClipboard()
    : platform === 'darwin' ? await readMacClipboard()
      : await readLinuxClipboard();
  const keepImage = (clip.image && existsSync(clip.image)) ? clip.image : null;
  const dropImage = () => { if (keepImage) rmSync(keepImage, { force: true }); };

  // 1. Copied files (Explorer, Finder, a Linux file manager)
  if (clip.files?.length) {
    dropImage();
    const files = clip.files.map((p) => { try { const st = statSync(p); return st.isFile() ? { path: p, size: st.size } : null; } catch { return null; } }).filter(Boolean);
    if (files.length) return files;
  }

  const src = clip.imgSrc ? decodeHtml(clip.imgSrc) : null;
  // 2. A GIF picked in the emoji panel (Win + .) arrives as HTML with a GIPHY link
  if (src && isGiphy(src)) {
    dropImage();
    return [await fetchGiphy(src)];
  }
  // 3. An image: screenshots (Win + Shift + S, Cmd + Ctrl + Shift + 4, PrtScn), "Copy image" in a browser
  if (keepImage) {
    return [{ path: keepImage, size: statSync(keepImage).size, kind: 'photo', name: `Pasted image.${ext(keepImage) || 'png'}` }];
  }
  // 4. An image link without a bitmap
  if (src && /^https?:\/\//i.test(src)) {
    const e = ext(new URL(src).pathname) || 'jpg';
    if (e === 'gif') throw new Error('Only GIFs from GIPHY can be sent as GIFs. Save it and drag it in to send it as a file.');
    const f = await download(src, PHOTO.has(e) ? e : 'jpg', 'image/');
    return [{ ...f, kind: 'photo', name: 'Pasted image' }];
  }
  // 5. Copied text that is a GIPHY link or a file path
  const text = clip.text?.trim();
  if (text && isGiphy(text) && !/\s/.test(text)) return [await fetchGiphy(text)];
  if (text) {
    const files = parseDroppedFiles(text);
    if (files) return files;
  }
  throw new Error('No image, GIF or file on the clipboard');
}

/** Baileys message content for a file. The caption goes with photos, videos and files. */
export async function buildContent(att, caption) {
  const e = ext(att.path);
  const mimetype = MIME[e] || 'application/octet-stream';
  const asFile = () => ({ document: { url: att.path }, mimetype, fileName: att.name, ...(caption && { caption }) });

  if (att.kind === 'gif') {
    // Plays and loops like a GIF on the phone.
    return { video: { url: att.path }, gifPlayback: true, mimetype: 'video/mp4', ...(caption && { caption }) };
  }
  if (att.kind === 'photo') {
    try {
      // Like the phone app: fix rotation, cap the size, send as JPEG.
      const sharp = (await import('sharp')).default;
      const image = await sharp(att.path, { failOn: 'none' })
        .rotate()
        .resize({ width: 2560, height: 2560, fit: 'inside', withoutEnlargement: true })
        .flatten({ background: '#ffffff' })
        .jpeg({ quality: 85 })
        .toBuffer();
      return { image, mimetype: 'image/jpeg', ...(caption && { caption }) };
    } catch (err) {
      logger.warn({ err, file: att.path }, 'could not convert image, sending as a file');
      return asFile();
    }
  }
  if (att.kind === 'video' && att.size <= MAX_MEDIA) {
    return { video: { url: att.path }, mimetype, ...(caption && { caption }) };
  }
  if (att.kind === 'audio' && att.size <= MAX_MEDIA) {
    return { audio: { url: att.path }, mimetype: e === 'opus' ? 'audio/ogg; codecs=opus' : mimetype };
  }
  return asFile();
}
