// Lays out Saber's typed text (a Quill delta) the way its editor does.
// Returns draw commands; pdf.js turns them into real PDF text.

const BREAK_AFTER = /[\s\-–—\u200b]/, CJK = /[\u2e80-\u9fff\uac00-\ud7af\uf900-\ufaff\uff00-\uffef]/;
const NO_LINE_START = /[、。，．！？：；）」』】〉》ー々」]/;
const RTL = /[\u0590-\u08ff\ufb1d-\ufdff\ufe70-\ufeff]/, NEUTRAL = /^[^\p{L}\p{N}]+$/u;
const EMOJI = /\p{Extended_Pictographic}/u;
const BLUE = 0xff2196f3, RED = 0xfff44336;

function cssColor(v, fallback = null) {
  if (typeof v !== 'string') return fallback;
  let m = /^#?([0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i.exec(v.trim());
  if (m) {
    let h = m[1];
    if (h.length === 3) h = [...h].map((c) => c + c).join('');
    return parseInt(h.length === 6 ? 'ff' + h : h, 16) >>> 0;
  }
  m = /^rgba?\(([^)]+)\)$/i.exec(v);
  if (m) {
    const [r, g, b, a = 1] = m[1].split(',').map(Number);
    return ((Math.round(a * 255) << 24) | (r << 16) | (g << 8) | b) >>> 0;
  }
  const named = { black: 0xff000000, white: 0xffffffff, red: RED, blue: BLUE, green: 0xff4caf50, yellow: 0xffffeb3b,
    orange: 0xffff9800, purple: 0xff9c27b0, pink: 0xffe91e63, brown: 0xff795548, grey: 0xff9e9e9e, transparent: 0 };
  return named[v] ?? fallback;
}
const withAlpha = (c, a) => (((Math.round(a * 255) << 24) >>> 0) | (c & 0xffffff)) >>> 0;

/** Delta ops to lines: [{runs: [{text, attrs}], attrs}] */
function deltaLines(ops) {
  const lines = [];
  let runs = [];
  for (const op of ops) {
    const attrs = op.attributes ?? {};
    if (typeof op.insert !== 'string') { runs.push({ embed: op.insert, attrs }); continue; }
    op.insert.split('\n').forEach((text, i) => {
      if (i > 0) { lines.push({ runs, attrs }); runs = []; }
      if (text) runs.push({ text, attrs });
    });
  }
  if (runs.length) lines.push({ runs, attrs: {} });
  return lines;
}

const BLOCK_KEYS = ['list', 'code-block', 'blockquote', 'indent', 'align', 'direction'];
const blockKey = (a) => BLOCK_KEYS.filter((k) => a[k] != null && a[k] !== false).map((k) => k + a[k]).join('|');
// Saber's editor drops a heading's underline from any part that has one of these styles.
const CLEARS_UNDERLINE = ['bold', 'italic', 'small', 'strike', 'script', 'code'];

function orderedLabel(n, level) {
  if (level % 3 === 1) { let s = ''; while (n > 0) { n--; s = String.fromCharCode(97 + (n % 26)) + s; n = Math.floor(n / 26); } return s; }
  if (level % 3 === 2) {
    const R = [[1000, 'm'], [900, 'cm'], [500, 'd'], [400, 'cd'], [100, 'c'], [90, 'xc'], [50, 'l'], [40, 'xl'], [10, 'x'], [9, 'ix'], [5, 'v'], [4, 'iv'], [1, 'i']];
    let s = ''; for (const [v, t] of R) while (n >= v) { s += t; n -= v; } return s;
  }
  return String(n);
}

/** Text to pieces that must stay on one line. */
function splitWords(text) {
  const chars = [...text], out = [];
  let cur = '';
  chars.forEach((ch, i) => {
    cur += ch;
    const next = chars[i + 1];
    if (next === undefined || /\s/.test(next)) return;
    const spaceBreak = /\s/.test(ch);
    const dash = BREAK_AFTER.test(ch) && cur.length > 1 && !/\d/.test(next);
    const slash = ch === '/' && /[a-z]/i.test(next);
    const cjk = (CJK.test(ch) || CJK.test(next)) && !NO_LINE_START.test(next);
    if (spaceBreak || dash || slash || cjk) { out.push(cur); cur = ''; }
  });
  if (cur) out.push(cur);
  return out;
}

/**
 * @param fonts {pick(char, family, bold) -> font, shape(font, text) -> {glyphs, width}}
 *   where font has {ascent, descent, underline, strike} per em, half the line gap included.
 */
function layoutQuill(ops, page, lh, fonts) {
  const cmds = [], links = [];
  const pad = lh * 0.5, X0 = pad, X1 = page.width - pad;
  const body = lh * 0.7, INK = 0xff000000;
  let y = lh * 1.2;
  const lines = deltaLines(ops);
  const HEAD = { 1: [1.15, 0.6], 2: [1, 0.5], 3: [0.9, 0.4] };

  const styleOf = (a, line) => {
    const head = HEAD[clamp(line.header | 0, 0, 3)];
    const quote = !!line.blockquote, codeBlock = !!line['code-block'];
    const inherited = head ? { color: withAlpha(INK, head[1]), thickness: 3 } : null;
    const st = {
      size: head ? lh * head[0] : body, family: codeBlock ? 'mono' : 'hand', height: lh,
      color: quote ? withAlpha(INK, 0.6) : INK, bold: !!a.bold, italic: !!a.italic,
      underline: CLEARS_UNDERLINE.some((k) => a[k]) ? null : inherited, strike: null, bg: null, code: false, shift: 0,
      link: typeof a.link === 'string' ? a.link : null,
    };
    if (a.small) st.size = lh * 0.4;
    if (st.link) { st.color = RED; st.underline = inherited ?? { color: RED, thickness: 1 }; }
    const own = cssColor(a.color);
    if (a.underline) st.underline = { color: own ?? inherited?.color ?? st.color, thickness: inherited ? 3 : 1 };
    if (a.strike) st.strike = { color: own ?? st.color };
    if (a.code) { st.family = 'mono'; st.code = true; }
    if (/mono/i.test(a.font ?? '')) st.family = 'mono';
    if (a.size && !['small', 'large', 'huge'].includes(a.size)) {
      const s = parseFloat(a.size);
      if (s > 0) { st.height = lh * (s / st.size); st.size = s; }
    }
    if (own !== null) st.color = own;
    st.bg = cssColor(a.background);
    if (a.script === 'super' || a.script === 'sub') { // set in the app's interface font, resting on the line's bottom edge
      st.script = (a.script === 'super' ? -0.4 : 0.14) * st.size; st.size *= 0.7; st.family = 'ui'; st.height = 0;
    }
    return st;
  };
  const extents = (font, height) => {
    const m = height / (font.ascent + font.descent);
    return [font.ascent * m, font.descent * m];
  };

  /** One word to pieces of a single font and style. */
  const shapeWord = (word, st) => {
    const parts = [];
    for (const { segment } of new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(word.replace(/[\t\u00a0]/g, ' '))) {
      const prev = parts[parts.length - 1];
      const font = fonts.pick(segment, st.family, st.bold);
      if (prev && prev.font === font && font) prev.text += segment;
      else parts.push({ text: segment, font });
    }
    return parts.map((p) => {
      if (!p.font) return { ...p, st, width: st.size * (EMOJI.test(p.text) ? 1.17 : 1), glyphs: null };
      const s = fonts.shape(p.font, p.text);
      return { ...p, st, width: s.width * st.size, glyphs: s.glyphs };
    });
  };

  const drawLine = (items, left, right, baseline, asc, desc, attrs, isLast) => {
    // Trailing spaces hang; they don't take part in alignment.
    const trail = items.length ? items[items.length - 1] : null;
    const hang = trail && trail.font && / +$/.test(trail.text)
      ? fonts.shape(trail.font, trail.text.match(/ +$/)[0]).width * trail.st.size : 0;
    const width = items.reduce((s, i) => s + i.width, 0) - hang;
    const rtl = attrs.direction === 'rtl';
    let x = left, gap = 0;
    const end = rtl ? attrs.align !== 'left' && attrs.align !== 'right' : attrs.align === 'right';
    if (attrs.align === 'center') x = left + (right - left - width) / 2;
    else if (end) x = right - width;
    else if (attrs.align === 'justify' && !isLast) {
      const spaces = items.slice(0, -1).filter((i) => / $/.test(i.text)).length;
      if (spaces) gap = Math.max(0, (right - left - width) / spaces);
    }
    // Visual order: runs of right-to-left words are flipped as a group.
    const ordered = [];
    for (let i = 0; i < items.length;) {
      let j = i;
      if (RTL.test(items[i].text)) {
        while (j < items.length && (RTL.test(items[j].text) || NEUTRAL.test(items[j].text))) j++;
        while (j > i + 1 && !RTL.test(items[j - 1].text)) j--;
        ordered.push(items.slice(i, j).reverse());
      } else { j = i + 1; ordered.push([items[i]]); }
      i = j;
    }
    if (rtl) ordered.reverse();
    for (const it of items) if (it.st.script !== undefined) it.st.shift = desc - (it.font ? it.font.descent : 0.3) * it.st.size + it.st.script;
    const placed = [];
    for (const it of ordered.flat()) { placed.push({ ...it, x }); x += it.width + (/ $/.test(it.text) ? gap : 0); }

    const spans = (pick, draw) => {
      for (let i = 0; i < placed.length;) {
        const key = pick(placed[i].st);
        let j = i + 1;
        while (j < placed.length && placed[j].st === placed[i].st) j++;
        if (key) {
          const l = placed[i].x, last = placed[j - 1];
          let r = last.x + last.width;
          if (last === placed[placed.length - 1] && !rtl) r -= hang;
          if (r > l) draw(key, l, r, placed[i]);
        }
        i = j;
      }
    };
    const top = baseline - asc, bottom = baseline + desc;
    const boxOf = (it) => (it.font ? extents(it.font, it.st.height) : [asc, desc]);
    spans((s) => s.code, (_, l, r, it) => { const [a, d] = boxOf(it); cmds.push({ op: 'fill', path: roundRectPath(l - 2, baseline - a + 1, r - l + 4, a + d, 3), color: withAlpha(0xff9e9e9e, 0.2) }); });
    spans((s) => s.bg, (c, l, r, it) => { const [a, d] = boxOf(it); cmds.push({ op: 'fill', path: `${num(l)} ${num(baseline - a)} ${num(r - l)} ${num(a + d)} re`, color: c }); });
    const rule = (l, r, cy, h, color) => cmds.push({ op: 'fill', path: `${num(l)} ${num(cy - h / 2)} ${num(r - l)} ${num(h)} re`, color });
    spans((s) => s.underline, (u, l, r, it) => {
      const [pos, th] = it.font ? it.font.underline : [0.07, 0.05];
      rule(l, r, baseline + pos * it.st.size, th * it.st.size * u.thickness, u.color);
    });
    for (const it of placed) {
      if (it.glyphs) cmds.push({ op: 'text', font: it.font, text: it.text, glyphs: it.glyphs, x: it.x, y: baseline + it.st.shift, size: it.st.size, color: it.st.color, italic: it.st.italic, fakeBold: it.st.bold && !it.font.isBold });
      else cmds.push({ op: 'glyphImage', text: it.text, x: it.x, y: baseline + it.st.shift, size: it.st.size, width: it.width, color: it.st.color, bold: it.st.bold });
    }
    spans((s) => s.strike, (s, l, r, it) => {
      const [pos, th] = it.font ? it.font.strike : [0.25, 0.05];
      rule(l, r, baseline - pos * it.st.size, th * it.st.size, s.color);
    });
    spans((s) => s.link, (uri, l, r) => links.push({ uri, x: l, y: top, w: r - l, h: bottom - top }));
  };

  /** A paragraph; returns first baseline. */
  const paragraph = (line, left, right) => {
    const base = styleOf({}, line.attrs);
    const baseFont = fonts.pick('x', base.family, false);
    const [bA, bD] = extents(baseFont, base.height);
    let items = [], x = 0, firstBaseline = null;
    const commit = (isLast) => {
      let asc = bA, desc = bD;
      for (const it of items) if (it.font) { const [a, d] = extents(it.font, it.st.height); asc = Math.max(asc, a); desc = Math.max(desc, d); }
      const baseline = y + asc;
      firstBaseline ??= baseline;
      drawLine(items, left, right, baseline, asc, desc, line.attrs, isLast);
      y += asc + desc; items = []; x = 0;
    };
    const room = right - left;
    // Words may span style changes, so break on the joined text.
    const units = [];
    for (const run of line.runs) {
      if (run.embed !== undefined) continue;
      const st = styleOf(run.attrs, line.attrs);
      splitWords(run.text).forEach((w, i) => {
        const prev = units[units.length - 1];
        const parts = shapeWord(w, st);
        const glued = i === 0 && prev && !BREAK_AFTER.test(prev.tail) && !/^\s/.test(w) && !CJK.test(prev.tail);
        if (glued) { prev.parts.push(...parts); prev.tail = w.slice(-1); }
        else units.push({ parts, tail: w.slice(-1) });
      });
    }
    for (const u of units) {
      const width = u.parts.reduce((s, p) => s + p.width, 0);
      const last = u.parts[u.parts.length - 1];
      const spaces = last.font && / +$/.exec(last.text);
      const solid = width - (spaces ? fonts.shape(last.font, spaces[0]).width * last.st.size : 0);
      if (items.length && x + solid > room + 0.01) commit(false);
      if (solid > room) { // longer than a line: break anywhere
        for (const p of u.parts) for (const ch of p.text) for (const c of shapeWord(ch, p.st)) {
          if (items.length && x + c.width > room) commit(false);
          items.push(c); x += c.width;
        }
      } else { items.push(...u.parts); x += width; }
    }
    commit(true);
    return firstBaseline;
  };

  let counts = {}, prevOrdered = false;
  for (let i = 0; i < lines.length;) {
    const attrs = lines[i].attrs, key = blockKey(attrs);
    if (!key) { prevOrdered = false; counts = {}; paragraph(lines[i], X0, X1); i++; continue; }
    let j = i + 1;
    while (j < lines.length && blockKey(lines[j].attrs) === key) j++;
    const block = lines.slice(i, j), n = block.length;
    const isCode = !!attrs['code-block'], isQuote = !!attrs.blockquote, list = attrs.list, level = attrs.indent | 0;
    if (list !== 'ordered' || !prevOrdered) counts = {};
    prevOrdered = list === 'ordered';
    let left = X0 + body * level, right = X1;
    const digits = String(n).length;
    const lead = list === 'ordered' && digits > 2 ? body * (digits - (digits - 2) / 2) : body * 2;
    if (isQuote) left += body;
    else if (list) left += lead;
    else if (isCode) { left = X0 + body / 2 + 4; right = X1 - body / 2 - 4; y -= lh * 0.16; }
    const top = y, at = cmds.length;
    if (isCode) y += 16;
    for (const line of block) {
      const lineTop = y, base = paragraph(line, left, right);
      if (!list) continue;
      const a0 = line.runs[0]?.attrs ?? {}, color = cssColor(a0.color, INK), edge = left - body / 2;
      if (list === 'checked' || list === 'unchecked') {
        const bx = edge - body, by = lineTop + (lh - body) / 2, on = list === 'checked';
        if (on) {
          cmds.push({ op: 'fill', path: roundRectPath(bx, by, body, body, 2), color: BLUE });
          const P = (u, v) => xy([bx + u * body, by + v * body]);
          cmds.push({ op: 'stroke', path: `${P(0.2, 0.52)} m ${P(0.41, 0.73)} l ${P(0.82, 0.29)} l`, width: body * 0.09, color: 0xffffffff });
        } else cmds.push({ op: 'stroke', path: roundRectPath(bx + 0.5, by + 0.5, body - 1, body - 1, 2), width: 1, color: withAlpha(INK, 0.5) });
      } else {
        const ordered = list === 'ordered';
        if (ordered) { counts[level] = (counts[level] ?? 0) + 1; for (const k in counts) if (+k > level) delete counts[k]; }
        const label = ordered ? orderedLabel(counts[level], level) + '.' : '•';
        const parts = shapeWord(label, { ...styleOf({ bold: !ordered }, {}), color });
        let x = edge - parts.reduce((s, p) => s + p.width, 0);
        for (const p of parts) {
          if (p.glyphs) cmds.push({ op: 'text', font: p.font, text: p.text, glyphs: p.glyphs, x, y: base, size: body, color, italic: false, fakeBold: !ordered });
          x += p.width;
        }
      }
    }
    if (isCode) {
      y += 16;
      cmds.splice(at, 0, { op: 'fill', path: roundRectPath(X0, top, X1 - X0, y - top, 3), color: withAlpha(0xff9e9e9e, 0.2) });
      y += lh * 0.8;
    }
    if (isQuote) cmds.splice(at, 0, { op: 'fill', path: `${num(X0)} ${num(top)} 4 ${num(y - top)} re`, color: withAlpha(INK, 0.6) });
    i = j;
  }
  return { cmds, links };
}
