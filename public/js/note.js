// Reads Saber notes (.sba / .sbn2 / .sbn) into a plain object. No rendering here.

const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n));

/* ---------- BSON (only what Saber writes, plus the types it might) ---------- */
function decodeBson(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const utf8 = new TextDecoder();
  let at = 0;
  const cstring = () => {
    const start = at;
    while (bytes[at] !== 0) if (++at >= bytes.length) throw new Error('Unexpected end of note data');
    return utf8.decode(bytes.subarray(start, at++));
  };
  const int32 = () => { const v = view.getInt32(at, true); at += 4; return v; };
  const value = (type) => {
    switch (type) {
      case 0x01: { const v = view.getFloat64(at, true); at += 8; return v; }
      case 0x02: case 0x0d: case 0x0e: {
        const len = int32(); const s = utf8.decode(bytes.subarray(at, at + len - 1)); at += len; return s;
      }
      case 0x03: return document_(false);
      case 0x04: return document_(true);
      case 0x05: {
        const len = int32(); at++; // skip subtype
        const v = bytes.subarray(at, at + len); at += len; return v;
      }
      case 0x06: case 0x0a: return null;
      case 0x07: { const v = bytes.subarray(at, at + 12); at += 12; return v; }
      case 0x08: return bytes[at++] === 1;
      case 0x09: case 0x11: case 0x12: { const v = Number(view.getBigInt64(at, true)); at += 8; return v; }
      case 0x10: return int32();
      default: throw new Error(`Unsupported data type 0x${type.toString(16)} in note`);
    }
  };
  function document_(isArray) {
    const start = at;
    const end = start + int32();
    if (end > bytes.length || end < start + 5) throw new Error('Note data is cut short');
    const out = isArray ? [] : {};
    for (let type; (type = bytes[at++]) !== 0;) {
      const key = cstring();
      const v = value(type);
      if (isArray) out.push(v); else out[key] = v;
    }
    at = end;
    return out;
  }
  return document_(false);
}

/* ---------- Containers ---------- */
const isZip = (b) => b[0] === 0x50 && b[1] === 0x4b && (b[2] === 3 || b[2] === 5);
const baseName = (path) => path.split(/[\\/]/).pop();
const stem = (path) => baseName(path).replace(/\.(sba|sbn2?|zip)$/i, '');

/**
 * Takes [{name, bytes}] and returns [{name, main, assets: Map<int, bytes>}].
 * Understands .sba, a .zip of .sba files (Saber's bulk export), and raw
 * .sbn2/.sbn files with their numbered asset files beside them.
 */
function collectNotes(files) {
  const notes = [], loose = new Map(), rejected = [];
  for (const file of files) {
    const loosePart = /^(.*\.sbn2?)(?:\.(\d+))?$/i.exec(baseName(file.name));
    if (isZip(file.bytes)) {
      try {
        const entries = Object.entries(fflate.unzipSync(file.bytes)).filter(([n]) => !n.endsWith('/'));
        const main = entries.find(([n]) => /sbn2?$/i.test(n));
        if (main) {
          const assets = new Map();
          for (const [n, bytes] of entries) {
            const m = /\.(\d+)$/.exec(n);
            if (m) assets.set(+m[1], bytes);
          }
          notes.push({ name: stem(file.name), main: main[1], assets });
        } else {
          const nested = entries.filter(([n, b]) => /\.sba$/i.test(n) && isZip(b));
          if (!nested.length) throw new Error('No Saber note found inside this file');
          const inner = collectNotes(nested.map(([name, bytes]) => ({ name, bytes })));
          notes.push(...inner.notes); rejected.push(...inner.rejected);
        }
      } catch (e) {
        rejected.push({ name: file.name, error: /note found/.test(e.message) ? e.message : 'This archive is damaged and can’t be opened' });
      }
    } else if (loosePart) {
      const key = loosePart[1];
      if (!loose.has(key)) loose.set(key, { name: stem(key), main: null, assets: new Map() });
      if (loosePart[2] === undefined) loose.get(key).main = file.bytes;
      else loose.get(key).assets.set(+loosePart[2], file.bytes);
    } else {
      rejected.push({ name: file.name, error: 'Not a Saber note. Choose an .sba file' });
    }
  }
  for (const [key, note] of loose) {
    if (note.main) notes.push(note);
    else rejected.push({ name: key, error: 'Attachment without its .sbn2 note' });
  }
  return { notes, rejected };
}

/* ---------- Model ---------- */
const DEFAULT_W = 1000, DEFAULT_H = 1400;
const TOOL_ORDER = ['Highlighter', 'fountainPen', 'ballpointPen', 'Pencil', 'ShapePen'];
const base64Bytes = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

function parseNote({ main, assets }) {
  // Old notes are JSON text, which never contains a zero byte; BSON always does near the start.
  const isJson = !main.subarray(0, 64).includes(0);
  const json = isJson ? JSON.parse(new TextDecoder().decode(main)) : decodeBson(main);
  const root = Array.isArray(json) ? { v: 0, s: json } : json;
  const version = root.v ?? 0;

  if (Array.isArray(root.a)) {
    root.a.forEach((a, i) => assets.set(i, typeof a === 'string' ? base64Bytes(a) : Uint8Array.from(a)));
  }

  const newPage = (w, h) => ({ width: w > 0 ? w : DEFAULT_W, height: h > 0 ? h : DEFAULT_H, strokes: [], images: [], quill: [], background: null });
  const pages = (root.z ?? []).map((p) => {
    if (Array.isArray(p)) return newPage(p[0], p[1]);
    const page = newPage(p.w, p.h);
    page.strokes = (p.s ?? []).map((s) => parseStroke(s, version));
    page.images = (p.i ?? []).map(parseImage);
    page.quill = Array.isArray(p.q) ? p.q : [];
    page.background = p.b ? parseImage(p.b) : null;
    return page;
  });
  // Before v8, strokes and images were stored at the top level.
  const pageAt = (i) => { while (pages.length <= i) pages.push(newPage(root.w, root.h)); return pages[i]; };
  for (const s of root.s ?? []) pageAt(s.i ?? 0).strokes.push(parseStroke(s, version));
  for (const im of root.i ?? []) pageAt(im.i ?? 0).images.push(parseImage(im));

  for (const page of pages) {
    page.strokes.sort((a, b) => a.order - b.order || (a.tool === 'Highlighter' ? a.color - b.color : 0));
  }
  // Saber always keeps an empty page at the end; its own export drops it too.
  while (pages.length > 1 && isEmptyPage(pages[pages.length - 1])) pages.pop();
  if (!pages.length) pages.push(newPage());

  return {
    version, pages, assets,
    paper: root.b ?? 0xfffcfcfc,
    pattern: root.p ?? '',
    lineHeight: root.l > 0 ? root.l : 40,
    lineThickness: root.lt ?? 3,
  };
}

function isEmptyPage(p) {
  return !p.strokes.length && !p.images.length && !p.background &&
    p.quill.every((op) => typeof op.insert === 'string' && !op.insert.replace(/\n/g, ''));
}

function parseImage(j) {
  return {
    ext: (j.e ?? '').toLowerCase(), asset: j.a, inline: j.b, fit: j.f ?? 1, pdfPage: j.pdfi ?? 0,
    x: j.x ?? 0, y: j.y ?? 0, w: j.w ?? 0, h: j.h ?? 0, nw: j.nw ?? 0, nh: j.nh ?? 0,
  };
}

function parseStroke(j, version) {
  let tool = j.ty === 'Pen' ? 'fountainPen' : j.ty;
  if (!TOOL_ORDER.includes(tool)) tool = j.shape ? 'ShapePen' : 'fountainPen';
  const color = (j.c ?? 0xff000000) >>> 0;
  const base = { tool, order: TOOL_ORDER.indexOf(tool), color, size: j.s ?? 10 };
  if (j.shape === 'circle') return { ...base, shape: 'circle', cx: j.cx ?? 0, cy: j.cy ?? 0, r: j.r ?? 0 };
  if (j.shape === 'rect') return { ...base, shape: 'rect', x: j.rl ?? 0, y: j.rt ?? 0, w: j.rw ?? 0, h: j.rh ?? 0 };

  const ox = j.ox ?? 0, oy = j.oy ?? 0;
  let points = (j.p ?? []).map((p) => {
    if (p instanceof Uint8Array) {
      const v = new DataView(p.buffer, p.byteOffset, p.byteLength);
      return [v.getFloat32(0, true) + ox, v.getFloat32(4, true) + oy, p.byteLength >= 12 ? v.getFloat32(8, true) : null];
    }
    return [p.x + ox, p.y + oy, p.p ?? null];
  }).filter((p) => isFinite(p[0]) && isFinite(p[1]));
  if (version < 12) points = dropDuplicatePoints(points, base.size * 0.1);

  const taper = (v) => (v == null || v === 0 ? null : v === -1 ? 'auto' : v);
  const isShapePen = tool === 'ShapePen';
  return {
    ...base, points,
    thinning: j.t ?? 0.5,
    smoothing: isShapePen ? 0 : j.sm ?? 0,
    streamline: isShapePen ? 0 : j.sl ?? 0.5,
    simulatePressure: j.pe === false ? false : j.sp ?? true,
    taperStart: taper(j.ts), taperEnd: taper(j.te),
    capStart: j.cs ?? true, capEnd: j.ce ?? true,
    complete: j.f ?? true,
  };
}

function dropDuplicatePoints(points, minDistance) {
  if (points.length <= 3) return points;
  const kept = points.some((p) => p[2] != null) ? points.filter((p) => p[2] != null) : points.slice();
  const close = (a, b) => (a[0] - b[0]) ** 2 + (a[1] - b[1]) ** 2 < minDistance ** 2;
  for (let i = 1; i < kept.length - 1; i++) {
    if (close(kept[i - 1], kept[i]) && close(kept[i], kept[i + 1])) kept.splice(i--, 1);
  }
  return kept;
}
