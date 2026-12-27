// Draws a parsed note as a PDF: ink as Bézier paths, typed text as text,
// imported PDF pages and SVGs as vectors. Photos stay the bitmaps they are.

const { PDFDocument, PDFName, PDFNumber, PDFArray, PDFDict, PDFStream, PDFRef, PDFString, PDFHexString, PDFObjectCopier } = PDFLib;
const HIGHLIGHTER_ALPHA = 100 / 255, PENCIL_ALPHA = 0.6;
const A4_WIDTH = 595.28;
const SABER = { version: '1.38.0', format: 19 }; // what this converter was checked against

/* ---------- Fonts ---------- */
const FONT_NAMES = ['Neucha', 'Dekko', 'DejaVuSans', 'FiraMono', 'FiraMonoBold', 'Atkinson', 'AtkinsonMedium', 'AtkinsonSemiBold'];
const fontBytes = {};
const getFontBytes = (name) => fontBytes[name];
// Downloaded once when the page opens; conversion waits for this.
const fontsReady = Promise.all(FONT_NAMES.map(async (name) => {
  const response = await fetch(`fonts/${name}.ttf`);
  if (!response.ok) throw new Error(`Font ${name} could not be loaded (${response.status})`);
  fontBytes[name] = new Uint8Array(await response.arrayBuffer());
}));
fontsReady.catch(console.error); // reported to the user when a note is converted

const FONT_FEATURES = { liga: false, clig: false, calt: false, dlig: false };

class FontBook {
  constructor(doc, windows) { this.doc = doc; this.loaded = {}; this.windows = windows; }
  get(name) {
    if (!this.loaded[name]) {
      const fk = fontkit.create(getFontBytes(name)), em = fk.unitsPerEm, os2 = fk['OS/2'];
      // Windows measures line height from other numbers in the font file, so text sits slightly lower there.
      const win = this.windows && !os2.fsSelection.useTypoMetrics;
      const up = win ? os2.winAscent : fk.ascent, down = win ? os2.winDescent : -fk.descent;
      const gap = Math.max(0, (fk.lineGap || 0) - (up + down - fk.ascent + fk.descent)) / 2;
      this.loaded[name] = {
        name, fk, em, isBold: /bold/i.test(name) || name === 'AtkinsonMedium', cache: new Map(), pdf: null,
        ascent: (up + gap) / em, descent: (down + gap) / em,
        underline: [-fk.underlinePosition / em, fk.underlineThickness / em],
        strike: [os2.yStrikeoutPosition / em, os2.yStrikeoutSize / em],
      };
    }
    return this.loaded[name];
  }
  /** Adds a font to the PDF the first time text is drawn with it. */
  async embed(font) {
    font.pdf ??= await this.doc.embedFont(getFontBytes(font.name), { subset: true, features: FONT_FEATURES });
  }
  pick(segment, family, bold) {
    const order = family === 'ui' ? [bold ? 'AtkinsonSemiBold' : 'AtkinsonMedium', 'DejaVuSans'] : family === 'mono' ? [bold ? 'FiraMonoBold' : 'FiraMono', 'DejaVuSans'] : ['Neucha', 'Dekko', 'DejaVuSans'];
    if (EMOJI.test(segment) && !/^[\u0000-\u2bff]$/.test(segment)) return null;
    const chars = [...segment].filter((c) => !/[\ufe00-\ufe0f\u200b-\u200f]/.test(c));
    for (const name of order) {
      const font = this.get(name);
      if (chars.every((c) => font.fk.hasGlyphForCodePoint(c.codePointAt(0)))) return font;
    }
    return null;
  }
  shape(font, text) {
    let s = font.cache.get(text);
    if (!s) {
      const run = font.fk.layout(text, FONT_FEATURES);
      const glyphs = run.glyphs.map((g, i) => ({ natural: g.advanceWidth, advance: run.positions[i].xAdvance, dx: run.positions[i].xOffset, dy: run.positions[i].yOffset }));
      s = { glyphs, width: glyphs.reduce((w, g) => w + g.advance, 0) / font.em };
      font.cache.set(text, s);
    }
    return s;
  }
}

// Some viewers round colours and some truncate. Aiming just above the exact value gives the same result in both.
const channel = (n) => (n === 0 ? 0 : Math.min(1, +((n + 0.02) / 255).toFixed(5)));

/* ---------- One page's content stream ---------- */
class Canvas {
  constructor(ctx) { this.ctx = ctx; this.ops = []; this.res = { Font: {}, XObject: {}, ExtGState: {} }; this.names = new Map(); this.color = {}; }
  push(...s) { this.ops.push(...s); }
  name(kind, prefix, ref) {
    const key = kind + ref.toString();
    if (!this.names.has(key)) {
      const n = prefix + (this.names.size + 1);
      this.names.set(key, n); this.res[kind][n] = ref;
    }
    return '/' + this.names.get(key);
  }
  state(alpha, blend = 'Normal') {
    const cache = (this.ctx.saberStates ??= {}), key = alpha.toFixed(5) + blend;
    cache[key] ??= this.ctx.register(this.ctx.obj({ Type: 'ExtGState', ca: +alpha.toFixed(3), CA: +alpha.toFixed(3), BM: blend }));
    return this.name('ExtGState', 'G', cache[key]) + ' gs';
  }
  /** Sets colour and opacity only when they change. */
  paint(argb, op = 'rg', alpha = (argb >>> 24) / 255) {
    const rgb = [16, 8, 0].map((s) => channel((argb >>> s) & 255)).join(' ');
    if (this.color[op] !== rgb) { this.push(`${rgb} ${op}`); this.color[op] = rgb; }
    if (this.color.alpha !== alpha) {
      if (alpha !== 1 || this.color.alpha !== undefined) this.push(this.state(alpha));
      this.color.alpha = alpha;
    }
  }
  isolated(fn) { const saved = { ...this.color }; this.push('q'); fn(); this.push('Q'); this.color = saved; }
  /** Embedded content expects PDF's default pen, not whatever was used last. */
  xobject(ref, m) { this.push('q', '0 g 0 G 1 w 0 J 0 j 10 M [] 0 d', m.map((n) => +n.toFixed(6)).join(' ') + ' cm', this.name('XObject', 'X', ref) + ' Do', 'Q'); }
  resources() {
    const r = {};
    for (const k in this.res) if (Object.keys(this.res[k]).length) r[k] = this.res[k];
    return this.ctx.obj(r);
  }
}

function drawStroke(c, s, color, alpha) {
  if (s.shape) {
    if (s.shape === 'circle' ? !(s.r > 0) : !(s.w || s.h)) return;
    c.paint(color, 'RG', alpha);
    c.push(`${num(s.size)} w`, s.shape === 'circle' ? circlePath(s.cx, s.cy, s.r) : roundRectPath(s.x, s.y, s.w, s.h, s.size / 4), 'S');
    return;
  }
  const path = outlineToPath(strokeOutline(s), s.complete);
  if (!path) return;
  c.paint(color, 'rg', alpha);
  c.push(path, 'f');
}

function drawPattern(c, note, page) {
  const { width: W, height: H } = page, lh = note.lineHeight, main = withAlpha(BLUE, 0.2), side = withAlpha(RED, 0.2);
  const line = (x1, y1, x2, y2) => `${num(x1)} ${num(y1)} m ${num(x2)} ${num(y2)} l`;
  const lines = [], margin = [], dots = [];
  switch (note.pattern) {
    case 'college': case 'college-rtl': case 'lined':
      for (let y = lh * 2; y < H; y += lh) lines.push(line(0, y, W, y));
      if (note.pattern === 'college') margin.push(line(lh * 2, 0, lh * 2, H));
      if (note.pattern === 'college-rtl') margin.push(line(W - lh * 2, 0, W - lh * 2, H));
      break;
    case 'grid':
      for (let y = lh * 2; y < H; y += lh) lines.push(line(0, y, W, y));
      for (let x = 0; x < W; x += lh) lines.push(line(x, lh * 2, x, H));
      break;
    case 'dots':
      for (let y = lh * 2; y <= H; y += lh) for (let x = 0; x <= W; x += lh) dots.push(circlePath(x, y, note.lineThickness * 4 / 3));
      break;
    case 'staffs': case 'tablature': {
      const spaces = note.pattern === 'staffs' ? 4 : 5, h = lh * spaces;
      for (let top = lh * 2; top + h < H; top += h + lh * 3) {
        for (let i = 0; i <= spaces; i++) lines.push(line(lh, top + lh * i, W - lh, top + lh * i));
        lines.push(line(lh, top, lh, top + h), line(W - lh, top, W - lh, top + h));
      }
      break;
    }
    case 'cornell':
      lines.push(line(lh, lh * 2, W / 2 - lh / 2, lh * 2), line(W / 2 + lh / 2, lh * 2, W - lh, lh * 2), line(lh, lh * 3, W - lh, lh * 3));
      for (let y = lh * 5; y < H * 0.7; y += lh) lines.push(line(W * 0.35, y, W - lh, y));
  }
  // Stroked one by one, so crossings look as they do in the app.
  c.push(`${num(note.lineThickness)} w`);
  if (lines.length) { c.paint(main, 'RG'); c.push(...lines.map((l) => l + ' S')); }
  if (margin.length) { c.paint(side, 'RG'); c.push(...margin.map((l) => l + ' S')); }
  if (dots.length) { c.paint(main, 'rg'); c.push(dots.join('\n'), 'f'); }
}

/* ---------- Pictures ---------- */
const sniff = (b) => {
  if (!b?.length) return 'empty';
  if (b[0] === 0xff && b[1] === 0xd8) return 'jpg';
  if (b[0] === 0x89 && b[1] === 0x50) return 'png';
  const head = new TextDecoder('latin1').decode(b.subarray(0, 1024));
  if (head.includes('%PDF-')) return 'pdf';
  if (/<svg[\s>]|<\?xml/i.test(new TextDecoder().decode(b.subarray(0, 4096)))) return 'svg';
  return 'other';
};

function jpegOrientation(b) {
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
  try {
    for (let i = 2; i < b.length - 12 && b[i] === 0xff; i += 2 + v.getUint16(i + 2)) {
      if (b[i + 1] === 0xda) break;
      if (b[i + 1] !== 0xe1 || v.getUint32(i + 4) !== 0x45786966) continue;
      const t = i + 10, le = v.getUint16(t) === 0x4949, dir = t + v.getUint32(t + 4, le);
      for (let n = v.getUint16(dir, le), k = 0; k < n; k++) {
        if (v.getUint16(dir + 2 + k * 12, le) === 0x112) return v.getUint16(dir + 10 + k * 12, le) || 1;
      }
    }
  } catch { /* unreadable EXIF: treat as upright */ }
  return 1;
}

async function rasterToPng(source, w, h) {
  const canvas = Object.assign(document.createElement('canvas'), { width: Math.max(1, Math.round(w)), height: Math.max(1, Math.round(h)) });
  canvas.getContext('2d').drawImage(source, 0, 0, canvas.width, canvas.height);
  const blob = await new Promise((ok) => canvas.toBlob(ok, 'image/png'));
  return new Uint8Array(await blob.arrayBuffer());
}

function cleanSvg(text) {
  const svg = new DOMParser().parseFromString(text, 'image/svg+xml').documentElement;
  if (svg.localName !== 'svg') throw new Error('not an SVG');
  for (const el of [svg, ...svg.querySelectorAll('*')]) {
    if (/^(script|foreignObject|iframe|animate.*|set)$/i.test(el.localName)) { el.remove(); continue; }
    for (const a of [...el.attributes]) {
      if (/^on/i.test(a.name) || (/href$/i.test(a.name) && !/^(#|data:image\/(png|jpe?g))/i.test(a.value.trim()))) el.removeAttribute(a.name);
    }
  }
  return svg;
}

/** Loads each attachment once per document and draws it wherever it is used. */
class Pictures {
  constructor(doc, note, warn) { Object.assign(this, { doc, note, warn, cache: new Map(), pdfs: new Map() }); }

  bytes(im) {
    if (im.asset != null) return this.note.assets.get(im.asset);
    if (typeof im.inline === 'string') return new TextEncoder().encode(im.inline);
    return im.inline ? Uint8Array.from(im.inline) : undefined;
  }

  /** -> {ref, w, h, matrix} where matrix maps the picture to a unit square, y down */
  async get(im) {
    const key = `${im.asset ?? Math.random()}/${im.pdfPage}`;
    if (!this.cache.has(key)) this.cache.set(key, await this.load(im));
    return this.cache.get(key);
  }

  async load(im) {
    const bytes = this.bytes(im);
    const kind = sniff(bytes);
    if (kind === 'empty') { this.warn('An attached picture is missing from the note file'); return null; }
    try {
      if (kind === 'pdf') return await this.pdfPage(bytes, im);
      if (kind === 'svg') return await this.svg(bytes, im);
      return await this.bitmap(bytes, kind);
    } catch (e) {
      console.error(e);
      this.warn(kind === 'pdf' ? 'An imported PDF is damaged or password-protected, so its page is blank' : 'A picture could not be read and was left out');
      return null;
    }
  }

  async bitmap(bytes, kind) {
    let img, turn = 1;
    try {
      if (kind === 'jpg') { img = await this.doc.embedJpg(bytes); turn = jpegOrientation(bytes); }
      else if (kind === 'png') { img = await this.doc.embedPng(bytes); }
      if (img) await img.embed();
    } catch { img = null; }
    if (!img) { // WebP, GIF, BMP, or an unusual PNG/JPEG
      const b = await createImageBitmap(new Blob([bytes]));
      img = await this.doc.embedPng(await rasterToPng(b, b.width, b.height));
      turn = 1;
    }
    // PDF image space has v up; these map (u, v) to an upright unit square with y down.
    const M = { 1: [1, 0, 0, -1, 0, 1], 2: [-1, 0, 0, -1, 1, 1], 3: [-1, 0, 0, 1, 1, 0], 4: [1, 0, 0, 1, 0, 0],
      5: [0, 1, -1, 0, 1, 0], 6: [0, 1, 1, 0, 0, 0], 7: [0, -1, 1, 0, 0, 1], 8: [0, -1, -1, 0, 1, 1] }[turn] ?? [1, 0, 0, -1, 0, 1];
    const side = turn >= 5;
    return { ref: img.ref, w: side ? img.height : img.width, h: side ? img.width : img.height, matrix: M };
  }

  async svg(bytes, im) {
    const svg = cleanSvg(new TextDecoder().decode(bytes));
    const box = (svg.getAttribute('viewBox') ?? '').trim().split(/[\s,]+/).map(Number);
    const size = (a) => { const v = svg.getAttribute(a) ?? ''; return /%|^$/.test(v) ? 0 : parseFloat(v) || 0; };
    const w = size('width') || box[2] || im.nw || 300, h = size('height') || box[3] || im.nh || 300;
    if (box.length !== 4 || !(box[2] > 0)) svg.setAttribute('viewBox', `0 0 ${w} ${h}`);
    svg.setAttribute('width', w); svg.setAttribute('height', h);
    const holder = document.createElement('div');
    holder.style.cssText = 'position:absolute;left:-99999px;top:0;visibility:hidden';
    holder.append(document.importNode(svg, true));
    document.body.append(holder);
    try {
      const out = new jspdf.jsPDF({ unit: 'pt', format: [w, h], orientation: w > h ? 'l' : 'p', compress: true });
      await out.svg(holder.firstChild, { x: 0, y: 0, width: w, height: h });
      const src = await PDFDocument.load(out.output('arraybuffer'));
      const [page] = await this.doc.embedPdf(src, [0]);
      await page.embed();
      return { ref: page.ref, w, h, matrix: [1 / w, 0, 0, -1 / h, 0, 1] };
    } catch (e) {
      console.warn('SVG kept as a bitmap:', e);
      const url = URL.createObjectURL(new Blob([new XMLSerializer().serializeToString(svg)], { type: 'image/svg+xml' }));
      const img = Object.assign(new Image(), { src: url });
      await img.decode().finally(() => URL.revokeObjectURL(url));
      const png = await this.doc.embedPng(await rasterToPng(img, w * 3, h * 3));
      this.warn('An SVG uses features PDF can’t draw, so it was added as a bitmap');
      return { ref: png.ref, w, h, matrix: [1, 0, 0, -1, 0, 1] };
    } finally { holder.remove(); }
  }

  /** An imported PDF page, copied as is: its text and vectors stay intact. */
  async pdfPage(bytes, im) {
    let src = this.pdfs.get(im.asset);
    if (!src) {
      const pdf = await PDFDocument.load(bytes, { password: '', updateMetadata: false, throwOnInvalidObject: false });
      src = { pdf, copier: PDFObjectCopier.for(pdf.context, this.doc.context) };
      this.pdfs.set(im.asset, src);
    }
    const page = src.pdf.getPage(clamp(im.pdfPage, 0, src.pdf.getPageCount() - 1));
    const crop = page.getCropBox(), media = page.getMediaBox();
    const x0 = Math.max(crop.x, media.x), y0 = Math.max(crop.y, media.y);
    let w = Math.min(crop.x + crop.width, media.x + media.width) - x0, h = Math.min(crop.y + crop.height, media.y + media.height) - y0;
    const box = w > 0 && h > 0 ? [x0, y0, w, h] : [media.x, media.y, w = media.width, h = media.height];
    const [bx, by] = box, ctx = this.doc.context, src_ = src.pdf.context;

    const { Contents, Resources } = page.node.normalizedEntries();
    const parts = [];
    const read = (s) => {
      if (s instanceof PDFLib.PDFRawStream) parts.push(PDFLib.decodePDFRawStream(s).decode());
      else if (s instanceof PDFStream) parts.push(s.getUnencodedContents());
    };
    if (Contents instanceof PDFArray) for (let i = 0; i < Contents.size(); i++) read(src_.lookup(Contents.get(i)));
    else if (Contents) read(src_.lookup(Contents));
    const nl = new Uint8Array([10]);
    const pieces = [new TextEncoder().encode('q\n'), ...parts.flatMap((p) => [p, nl]), new TextEncoder().encode('Q\n')];
    const res = Resources ? src.copier.copy(Resources) : ctx.obj({});

    // Filled-in form fields, highlights and comments live outside the page content.
    const uris = [], annots = page.node.Annots?.();
    const extra = [], xobjects = {};
    for (let i = 0; annots && i < annots.size(); i++) {
      try {
        const a = src_.lookup(annots.get(i));
        if (!(a instanceof PDFDict)) continue;
        const get = (d, ...path) => path.reduce((o, k) => (o instanceof PDFDict ? src_.lookup(o.get(PDFName.of(k))) : undefined), d);
        const nums = (arr) => arr.asArray().map((n) => src_.lookup(n).asNumber());
        const flags = get(a, 'F')?.asNumber?.() ?? 0, type = get(a, 'Subtype')?.asString?.();
        const r = nums(get(a, 'Rect')), rect = [Math.min(r[0], r[2]), Math.min(r[1], r[3]), Math.max(r[0], r[2]), Math.max(r[1], r[3])];
        const uri = type === '/Link' && get(a, 'A', 'URI');
        if (uri) uris.push({ uri: uri.decodeText(), rect });
        if (flags & 0b100010 || type === '/Popup') continue;
        let normal = a.get(PDFName.of('AP')) && src_.lookup(a.get(PDFName.of('AP'))).get(PDFName.of('N'));
        if (src_.lookup(normal) instanceof PDFDict) { const as = get(a, 'AS'); normal = as && src_.lookup(normal).get(as); }
        const form = normal && src_.lookup(normal);
        if (!(form instanceof PDFStream) || !(normal instanceof PDFRef)) continue;
        const bb = nums(get(form.dict, 'BBox')), m = get(form.dict, 'Matrix') ? nums(get(form.dict, 'Matrix')) : [1, 0, 0, 1, 0, 0];
        const corners = [[bb[0], bb[1]], [bb[2], bb[1]], [bb[0], bb[3]], [bb[2], bb[3]]].map(([x, y]) => [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]]);
        const xs = corners.map((c) => c[0]), ys = corners.map((c) => c[1]);
        const tx = Math.min(...xs), ty = Math.min(...ys), tw = Math.max(...xs) - tx, th = Math.max(...ys) - ty;
        if (!(tw > 0 && th > 0)) continue;
        const sx = (rect[2] - rect[0]) / tw, sy = (rect[3] - rect[1]) / th;
        xobjects['A' + i] = src.copier.copy(normal);
        const copied = ctx.lookup(xobjects['A' + i]).dict; // some writers leave these out
        copied.set(PDFName.of('Type'), PDFName.of('XObject')); copied.set(PDFName.of('Subtype'), PDFName.of('Form'));
        extra.push(`q ${type === '/Highlight' ? '/M gs ' : ''}${[sx, 0, 0, sy, rect[0] - tx * sx, rect[1] - ty * sy].map((n) => n.toFixed(5)).join(' ')} cm /A${i} Do Q`);
      } catch (e) { console.warn('Skipped an annotation:', e); }
    }
    const form = (data, resources) => ctx.register(ctx.flateStream(data, {
      Type: 'XObject', Subtype: 'Form', FormType: 1, BBox: [bx, by, bx + w, by + h], Resources: resources,
      Group: { Type: 'Group', S: 'Transparency', CS: 'DeviceRGB' },
    }));
    const total = pieces.reduce((n, p) => n + p.length, 0), joined = new Uint8Array(total);
    let at = 0; for (const p of pieces) { joined.set(p, at); at += p.length; }
    let ref = form(joined, res);
    if (extra.length) ref = form('/P Do\n' + extra.join('\n'), ctx.obj({ XObject: { P: ref, ...xobjects }, ExtGState: { M: { BM: 'Multiply' } } }));

    const rot = ((page.getRotation().angle % 360) + 360) % 360;
    const M = { // page box to an upright unit square, y down
      0: [1 / w, 0, 0, -1 / h, -bx / w, 1 + by / h],
      90: [0, 1 / w, 1 / h, 0, -by / h, -bx / w],
      180: [-1 / w, 0, 0, 1 / h, 1 + bx / w, -by / h],
      270: [0, -1 / w, -1 / h, 0, 1 + by / h, 1 + bx / w],
    }[rot];
    const side = rot % 180 === 90;
    return { ref, w: side ? h : w, h: side ? w : h, matrix: M, uris };
  }

  async draw(c, im, page, isBackground) {
    const pic = await this.get(im);
    if (!pic) return [];
    let box = isBackground ? [0, 0, page.width, page.height] : [im.x, im.y, im.w || pic.w, im.h || pic.h];
    const isPdf = !!pic.uris;
    const fit = isPdf ? 'contain' : isBackground ? ['fill', 'contain', 'cover', 'fitWidth', 'fitHeight', 'none', 'scaleDown'][im.fit] ?? 'contain' : 'fill';
    const outer = box, [x, y, w, h] = box;
    if (fit !== 'fill') {
      const a = w / pic.w, b = h / pic.h;
      const s = { contain: Math.min(a, b), cover: Math.max(a, b), fitWidth: a, fitHeight: b, none: 1, scaleDown: Math.min(1, a, b) }[fit];
      box = [x + (w - pic.w * s) / 2, y + (h - pic.h * s) / 2, pic.w * s, pic.h * s];
    }
    const [X, Y, W, H] = box, m = pic.matrix;
    const full = [m[0] * W, m[1] * H, m[2] * W, m[3] * H, m[4] * W + X, m[5] * H + Y];
    c.isolated(() => {
      if (fit !== 'fill') c.push(`${outer.map(num).join(' ')} re W n`);
      if (c.color.alpha !== undefined && c.color.alpha !== 1) c.push(c.state(1));
      if (isPdf) c.push('1 1 1 rg', `${box.map(num).join(' ')} re f`);
      c.xobject(pic.ref, full);
    });
    return (pic.uris ?? []).map(({ uri, rect: [a, b, d, e] }) => {
      const P = (u, v) => [full[0] * u + full[2] * v + full[4], full[1] * u + full[3] * v + full[5]];
      const p = P(a, b), q = P(d, e);
      return { uri, x: Math.min(p[0], q[0]), y: Math.min(p[1], q[1]), w: Math.abs(p[0] - q[0]), h: Math.abs(p[1] - q[1]) };
    });
  }
}

/* ---------- Typed text ---------- */
function drawText(c, cmd) {
  const { font, glyphs, text, size, color } = cmd;
  const hex = font.pdf.encodeText(text).asString();
  const codes = hex.match(/.{4}/g) ?? [];
  const ref = c.name('Font', 'F', font.pdf.ref);
  c.paint(color, 'rg');
  if (cmd.fakeBold) c.paint(color, 'RG');
  c.push('BT', `${ref} ${num(size)} Tf`);
  if (cmd.fakeBold) c.push(`2 Tr ${num(size / clamp(24 + (size - 9) * 8 / 27, 24, 32))} w`);
  const tm = (x, y) => `1 0 ${cmd.italic ? '0.25' : '0'} -1 ${num(x)} ${num(y)} Tm`;
  if (glyphs.some((g) => g.dx || g.dy) && glyphs.length === codes.length) { // accents placed by the font
    let x = cmd.x; const k = size / font.em;
    glyphs.forEach((g, i) => { c.push(tm(x + g.dx * k, cmd.y - g.dy * k), `<${codes[i]}> Tj`); x += g.advance * k; });
  } else {
    let tj = '<';
    codes.forEach((code, i) => {
      const g = glyphs[i], kern = g && i < codes.length - 1 ? Math.round((g.natural - g.advance) * 1000 / font.em) : 0;
      tj += code + (kern ? `> ${kern} <` : '');
    });
    c.push(tm(cmd.x, cmd.y), `[${tj}>] TJ`);
  }
  if (cmd.fakeBold) c.push('0 Tr');
  c.push('ET');
}

/** Characters no bundled font has (emoji, CJK): a sharp image that still copies as text. */
async function drawGlyphImage(c, cmd, doc, cache) {
  const key = `${cmd.text}|${cmd.color}|${cmd.bold}`;
  if (!cache.has(key)) {
    const px = 256, canvas = Object.assign(document.createElement('canvas'), { width: px * 1.5, height: px * 1.5 });
    const g = canvas.getContext('2d');
    g.font = `${cmd.bold ? 'bold ' : ''}${px}px sans-serif`;
    g.fillStyle = `#${(cmd.color & 0xffffff).toString(16).padStart(6, '0')}`;
    g.fillText(cmd.text, px * 0.1, px * 1.1);
    cache.set(key, await doc.embedPng(await rasterToPng(canvas, canvas.width, canvas.height)));
  }
  const s = cmd.size, actual = PDFHexString.fromText(cmd.text).toString();
  c.isolated(() => {
    c.push(c.state((cmd.color >>> 24) / 255), `/Span <</ActualText ${actual}>> BDC`);
    c.xobject(cache.get(key).ref, [s * 1.5, 0, 0, -s * 1.5, cmd.x - s * 0.1, cmd.y + s * 0.4]);
    c.push('EMC');
  });
}

/* ---------- The document ---------- */
async function noteToPdf(source, { title, a4 = true, paper = true, windows = false, onProgress = () => {} } = {}) {
  const note = parseNote(source);
  const warnings = new Set(), warn = (w) => warnings.add(w);
  const doc = await PDFDocument.create({ updateMetadata: true });
  const ctx = doc.context;
  doc.registerFontkit(fontkit);
  doc.setTitle(title ?? 'Saber note'); doc.setProducer('Saber to PDF (pdf-lib)'); doc.setCreator('Saber');
  const fonts = new FontBook(doc, windows), pictures = new Pictures(doc, note, warn), glyphImages = new Map();
  if (note.version > SABER.format) warn('Made with a newer Saber than this converter knows. Check the result');

  for (const [index, page] of note.pages.entries()) {
    onProgress(index, note.pages.length);
    await new Promise((r) => setTimeout(r));
    const { width: W, height: H } = page, k = a4 ? A4_WIDTH / DEFAULT_W : 1;
    const c = new Canvas(ctx);
    const links = [];
    c.push('q', `${k.toFixed(6)} 0 0 ${(-k).toFixed(6)} 0 ${num(H * k)} cm`); // Saber's units, y down

    const onWhite = !!page.background;
    if (paper && !onWhite) {
      c.paint(note.paper, 'rg'); c.push(`0 0 ${num(W)} ${num(H)} re f`);
      drawPattern(c, note, page);
    }
    if (page.background) links.push(...await pictures.draw(c, page.background, page, true));

    if (page.quill.some((op) => typeof op.insert === 'string' && op.insert.trim())) {
      const layout = layoutQuill(page.quill, page, note.lineHeight, fonts);
      links.push(...layout.links);
      for (const cmd of layout.cmds) {
        if (cmd.op === 'text') { await fonts.embed(cmd.font); drawText(c, cmd); }
        else if (cmd.op === 'glyphImage') {
          await drawGlyphImage(c, cmd, doc, glyphImages);
          warn(EMOJI.test(cmd.text) ? 'Emoji were added as small images' : 'Some characters aren’t in the built-in fonts, so they were added as small images');
        } else if (cmd.op === 'fill') { c.paint(cmd.color, 'rg'); c.push(cmd.path, 'f'); }
        else { c.paint(cmd.color, 'RG'); c.push(`${num(cmd.width)} w`, cmd.path, 'S'); }
      }
    }
    for (const im of page.images) links.push(...await pictures.draw(c, im, page, false));

    // Highlighter: each colour is one see-through layer, so overlaps don't get darker.
    const marks = page.strokes.filter((s) => s.tool === 'Highlighter');
    for (let i = 0; i < marks.length;) {
      let j = i; const rgb = marks[i].color & 0xffffff, layer = new Canvas(ctx);
      while (j < marks.length && (marks[j].color & 0xffffff) === rgb) drawStroke(layer, marks[j++], marks[i].color, 1);
      const form = ctx.register(ctx.flateStream(layer.ops.join('\n'), {
        Type: 'XObject', Subtype: 'Form', FormType: 1, BBox: [0, 0, W, H], Resources: layer.resources(),
        Group: { Type: 'Group', S: 'Transparency', CS: 'DeviceRGB', I: true },
      }));
      c.isolated(() => c.push(c.state(HIGHLIGHTER_ALPHA, 'Darken'), c.name('XObject', 'X', form) + ' Do'));
      i = j;
    }
    for (const s of page.strokes) {
      if (s.tool === 'Highlighter') continue;
      const alpha = (s.color >>> 24) / 255;
      drawStroke(c, s, s.color, s.tool === 'Pencil' ? alpha * PENCIL_ALPHA : alpha);
    }
    c.push('Q');

    const pdfPage = doc.addPage([W * k, H * k]);
    pdfPage.node.set(PDFName.of('Contents'), ctx.register(ctx.flateStream(c.ops.join('\n'))));
    pdfPage.node.set(PDFName.of('Resources'), c.resources());
    pdfPage.node.set(PDFName.of('Group'), ctx.obj({ Type: 'Group', S: 'Transparency', CS: 'DeviceRGB' }));
    const annots = links.filter((l) => /^(https?|mailto|tel):/i.test(l.uri)).map((l) => ctx.register(ctx.obj({
      Type: 'Annot', Subtype: 'Link', Border: [0, 0, 0], F: 4,
      Rect: [l.x * k, (H - l.y - l.h) * k, (l.x + l.w) * k, (H - l.y) * k],
      A: { Type: 'Action', S: 'URI', URI: PDFString.of(encodeURI(decodeURISafe(l.uri)).replace(/[()\\]/g, '\\$&')) },
    })));
    if (annots.length) pdfPage.node.set(PDFName.of('Annots'), ctx.obj(annots));
  }
  onProgress(note.pages.length, note.pages.length);
  const bytes = await doc.save();
  return { bytes, pages: note.pages.length, warnings: [...warnings] };
}
const decodeURISafe = (u) => { try { return decodeURI(u); } catch { return u; } };
