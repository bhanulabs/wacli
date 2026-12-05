import { inflateSync } from 'node:zlib';
import { logger } from './config.js';

/**
 * Inline photo previews with sixel graphics (Windows Terminal 1.22+, WezTerm, foot, mlterm, xterm -ti 340…).
 *
 * The terminal is asked once at startup whether it supports sixel (it lists "4" in its
 * device attributes) and how many pixels a text cell has. Windows Terminal draws sixel
 * images on a virtual 10x20 pixel cell whatever the font size, which is also the default here.
 */
export const graphics = { sixel: false, cellW: 10, cellH: 20 };

/** Asks the terminal what it can do. Call before anything else reads stdin. */
export function detectGraphics({ enabled = true } = {}) {
  const env = process.env.WACLI_IMAGES;
  if (!enabled || env === '0' || !process.stdin.isTTY || !process.stdout.isTTY) return Promise.resolve();
  return new Promise((resolve) => {
    const { stdin, stdout } = process;
    let reply = '';
    const finish = () => {
      clearTimeout(timer);
      stdin.off('data', onData);
      stdin.setRawMode(false);
      stdin.pause();
      const da = /\x1b\[\?([\d;]*)c/.exec(reply);
      graphics.sixel = env === '1' || Boolean(da && da[1].split(';').includes('4'));
      const cell = /\x1b\[6;(\d+);(\d+)t/.exec(reply);
      if (cell && +cell[1] > 0 && +cell[2] > 0) { graphics.cellH = +cell[1]; graphics.cellW = +cell[2]; }
      logger.info({ graphics, reply: JSON.stringify(reply) }, 'terminal graphics');
      resolve();
    };
    const onData = (d) => {
      reply += d.toString('latin1');
      // Every terminal answers the device-attributes query, and it was asked last.
      if (/\x1b\[\?[\d;]*c/.test(reply)) finish();
    };
    const timer = setTimeout(finish, 700);
    stdin.setRawMode(true);
    stdin.on('data', onData);
    stdin.resume();
    stdout.write('\x1b[16t\x1b[c'); // cell size in pixels, then device attributes
  });
}

// ---------------- making a preview ----------------

/**
 * Scales a photo to fit `maxCols` x `maxRows` text cells and reduces it to a palette.
 * Returns { cols, rows, w, h, pixels: Uint8Array of palette indexes, palette: [[r,g,b]] }.
 */
export async function makePreview(file, maxCols, maxRows) {
  const sharp = (await import('sharp')).default;
  const { cellW, cellH } = graphics;
  const png = await sharp(file, { failOn: 'none' })
    .rotate()
    .resize({ width: maxCols * cellW, height: maxRows * cellH, fit: 'inside', withoutEnlargement: true })
    .flatten({ background: '#ffffff' })
    .png({ palette: true, colors: 255, dither: 0.8, effort: 4 })
    .toBuffer();
  const img = decodeIndexedPng(png);
  return { ...img, cols: Math.ceil(img.w / cellW), rows: Math.ceil(img.h / cellH) };
}

/** Size in cells a w x h photo will get, matching makePreview (for laying out before it's ready). */
export function previewCells(w, h, maxCols, maxRows) {
  if (!w || !h) return null;
  const { cellW, cellH } = graphics;
  const s = Math.min(1, (maxCols * cellW) / w, (maxRows * cellH) / h);
  return { cols: Math.ceil(Math.round(w * s) / cellW), rows: Math.ceil(Math.round(h * s) / cellH) };
}

/** Minimal PNG reader for the palette PNGs sharp writes (color type 3, no interlace). */
function decodeIndexedPng(buf) {
  let pos = 8;
  let w = 0, h = 0, depth = 8, type = 0, interlace = 0;
  let palette = [];
  const idat = [];
  while (pos < buf.length) {
    const len = buf.readUInt32BE(pos);
    const kind = buf.toString('ascii', pos + 4, pos + 8);
    const data = buf.subarray(pos + 8, pos + 8 + len);
    if (kind === 'IHDR') {
      w = data.readUInt32BE(0); h = data.readUInt32BE(4);
      depth = data[8]; type = data[9]; interlace = data[12];
    } else if (kind === 'PLTE') {
      palette = [];
      for (let i = 0; i + 2 < data.length; i += 3) palette.push([data[i], data[i + 1], data[i + 2]]);
    } else if (kind === 'IDAT') idat.push(data);
    else if (kind === 'IEND') break;
    pos += 12 + len;
  }
  if (type !== 3 || interlace !== 0) throw new Error(`unexpected PNG (type ${type}, interlace ${interlace})`);

  const raw = inflateSync(Buffer.concat(idat));
  const stride = Math.ceil((w * depth) / 8);
  const rows = Buffer.alloc(stride * h);
  let prev = Buffer.alloc(stride);
  for (let y = 0; y < h; y++) {
    const filter = raw[y * (stride + 1)];
    const line = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    const out = rows.subarray(y * stride, (y + 1) * stride);
    for (let i = 0; i < stride; i++) {
      const a = i > 0 ? out[i - 1] : 0; // bytes per pixel is 1 for palette images
      const b = prev[i];
      const c = i > 0 ? prev[i - 1] : 0;
      let v = line[i];
      if (filter === 1) v += a;
      else if (filter === 2) v += b;
      else if (filter === 3) v += (a + b) >> 1;
      else if (filter === 4) {
        const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
        v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      }
      out[i] = v & 0xff;
    }
    prev = out;
  }

  const pixels = new Uint8Array(w * h);
  const perByte = 8 / depth;
  const mask = (1 << depth) - 1;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const byte = rows[y * stride + Math.floor(x / perByte)];
      const shift = 8 - depth * ((x % perByte) + 1);
      pixels[y * w + x] = (byte >> shift) & mask;
    }
  }
  return { w, h, pixels, palette };
}

// ---------------- encoding ----------------

/**
 * Sixel data for rows [fromRow, fromRow + rowCount) of text cells of a preview, so a photo
 * that's partly scrolled out of view can still be drawn.
 */
export function encodeSixel(img, fromRow = 0, rowCount = img.rows) {
  const { w, pixels, palette } = img;
  const y0 = Math.min(img.h, fromRow * graphics.cellH);
  const y1 = Math.min(img.h, (fromRow + rowCount) * graphics.cellH);
  const h = y1 - y0;
  if (h <= 0) return '';

  const used = new Set();
  for (let i = y0 * w; i < y1 * w; i++) used.add(pixels[i]);
  // P2=1: pixels we don't set stay as they are. "1;1;w;h = square pixels and the image size.
  let out = `\x1bP0;1;0q"1;1;${w};${h}`;
  for (const i of used) {
    const [r, g, b] = palette[i] || [0, 0, 0];
    out += `#${i};2;${Math.round((r * 100) / 255)};${Math.round((g * 100) / 255)};${Math.round((b * 100) / 255)}`;
  }

  for (let y = y0; y < y1; y += 6) {
    const band = new Map(); // color -> six-pixel column bits across the row
    const bandH = Math.min(6, y1 - y);
    for (let dy = 0; dy < bandH; dy++) {
      const rowStart = (y + dy) * w;
      for (let x = 0; x < w; x++) {
        const c = pixels[rowStart + x];
        let bits = band.get(c);
        if (!bits) band.set(c, (bits = new Uint8Array(w)));
        bits[x] |= 1 << dy;
      }
    }
    let first = true;
    for (const [c, bits] of band) {
      out += `${first ? '' : '$'}#${c}`;
      first = false;
      // run-length encode: !<count><char>
      let x = 0;
      while (x < w) {
        const v = bits[x];
        let n = 1;
        while (x + n < w && bits[x + n] === v) n++;
        const ch = String.fromCharCode(63 + v);
        out += n > 3 ? `!${n}${ch}` : ch.repeat(n);
        x += n;
      }
    }
    if (y + 6 < y1) out += '-'; // next band (not after the last, so the screen can't scroll)
  }
  return out + '\x1b\\';
}
