import stringWidth from 'string-width';

const segmenter = new Intl.Segmenter();

/** Splits text into user-perceived characters (so emoji and accents stay whole). */
export function graphemes(text) {
  return Array.from(segmenter.segment(text), (s) => s.segment);
}

/** Columns the text takes in the terminal. */
export function width(text) {
  return stringWidth(text);
}

/** Cuts plain text to at most `cols` columns and pads it with spaces to exactly `cols`. */
export function fit(text, cols, { ellipsis = true } = {}) {
  if (cols <= 0) return '';
  text = String(text ?? '').replace(/[\r\n\t]+/g, ' ');
  const w = stringWidth(text);
  if (w <= cols) return text + ' '.repeat(cols - w);
  let out = '';
  let used = 0;
  const limit = ellipsis ? cols - 1 : cols;
  for (const g of graphemes(text)) {
    const gw = stringWidth(g);
    if (used + gw > limit) break;
    out += g;
    used += gw;
  }
  if (ellipsis) { out += '…'; used += 1; }
  return out + ' '.repeat(Math.max(0, cols - used));
}

/** Word-wraps plain text into lines of at most `cols` columns. Keeps explicit line breaks. */
export function wrap(text, cols) {
  cols = Math.max(1, cols);
  const lines = [];
  for (const para of String(text ?? '').replace(/\r\n?/g, '\n').replace(/\t/g, '  ').split('\n')) {
    if (!para) { lines.push(''); continue; }
    let line = '';
    let lineW = 0;
    // Tokens are runs of spaces or runs of non-spaces.
    for (const token of para.match(/\s+|\S+/g)) {
      const tw = stringWidth(token);
      if (lineW + tw <= cols) { line += token; lineW += tw; continue; }
      if (/^\s+$/.test(token)) { lines.push(line); line = ''; lineW = 0; continue; }
      if (tw <= cols) {
        lines.push(line.trimEnd());
        line = token; lineW = tw;
        continue;
      }
      // A word longer than the line: break it by characters.
      for (const g of graphemes(token)) {
        const gw = stringWidth(g);
        if (lineW + gw > cols) { lines.push(line.trimEnd()); line = ''; lineW = 0; }
        line += g; lineW += gw;
      }
    }
    lines.push(line.trimEnd());
  }
  return lines;
}
