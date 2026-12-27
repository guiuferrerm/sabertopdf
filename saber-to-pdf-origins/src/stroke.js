// Turns pen input into outlines. Port of perfect_freehand for Dart (MIT, Steve Ruiz),
// the library Saber draws with, so the ink has the same shape as in the app.

const lerp = (a, b, t) => a + (b - a) * t;
const dist2 = (a, b) => (a[0] - b[0]) ** 2 + (a[1] - b[1]) ** 2;
const unitTo = (a, b) => { const dx = b[0] - a[0], dy = b[1] - a[1], d = Math.hypot(dx, dy); return d ? [dx / d, dy / d] : [0, 0]; };
const rotAround = (p, c, r) => {
  const s = Math.sin(r), k = Math.cos(r), x = p[0] - c[0], y = p[1] - c[1];
  return [x * k - y * s + c[0], x * s + y * k + c[1]];
};

function strokePoints(input, o) {
  const t = 0.15 + (1 - o.streamline) * 0.85;
  let pts = input.map((p) => [p[0], p[1], p[2] ?? 0.5]);
  const same = (a, b) => a[0] === b[0] && a[1] === b[1];
  if (pts.length === 2 && same(pts[0], pts[1]) && pts[0][2] === pts[1][2]) pts.pop();
  if (pts.length === 2) {
    const [a, b] = pts;
    pts = [a];
    for (let i = 1; i < 5; i++) pts.push([lerp(a[0], b[0], i / 4), lerp(a[1], b[1], i / 4), lerp(a[2], b[2], i / 4)]);
  }
  if (pts.length === 1) pts.push([pts[0][0] + 1, pts[0][1] + 1, pts[0][2]]);

  const out = [{ p: pts[0], vec: [1, 1], d: 0, len: 0 }];
  let prev = out[0], len = 0, longEnough = false;
  const last = pts.length - 1;
  for (let i = 0; i <= last; i++) {
    const p = o.complete && i === last ? pts[i]
      : [lerp(prev.p[0], pts[i][0], t), lerp(prev.p[1], pts[i][1], t), lerp(prev.p[2], pts[i][2], t)];
    if (same(p, prev.p)) continue;
    const d = Math.sqrt(dist2(p, prev.p));
    len += d;
    if (i < last && !longEnough) {
      if (len < o.size) continue;
      longEnough = true;
    }
    prev = { p, vec: unitTo(p, prev.p), d, len };
    out.push(prev);
  }
  out[0].vec = out.length > 1 ? out[1].vec : [0, 0];
  return out;
}

/** Closed polygon around the stroke. */
function strokeOutline(o) {
  if (!o.points.length || o.size <= 0) return [];
  const pts = strokePoints(o.points, o);
  const n = pts.length, total = pts[n - 1].len, { size } = o;
  const taperS = o.taperStart === null ? 0 : o.taperStart === 'auto' ? Math.max(size, total) : o.taperStart;
  const taperE = o.taperEnd === null ? 0 : o.taperEnd === 'auto' ? Math.max(size, total) : o.taperEnd;
  const minDist = (size * o.smoothing) ** 2;
  const radiusAt = (pressure) => size * (0.5 - o.thinning * (0.5 - pressure));
  const simulate = (pt, before) => {
    const sp = Math.min(1, pt.d / size), rp = Math.min(1, 1 - sp);
    return Math.min(1, before + (rp - before) * (sp * 0.275));
  };
  const perp = (v, r) => [v[1] * r, -v[0] * r];
  const add = (a, b) => [a[0] + b[0], a[1] + b[1]], sub = (a, b) => [a[0] - b[0], a[1] - b[1]];
  const dot = (a, b) => a[0] * b[0] + a[1] * b[1];
  // Accumulated on purpose: the original stops one step early through rounding.
  const steps = (from, step) => { const s = []; for (let t = from; t <= 1; t += step) s.push(t); return s; };

  const left = [], right = [];
  let pressure = pts[0].p[2];
  for (const pt of pts.slice(0, Math.min(10, n - 1))) {
    pressure = (pressure + (o.simulatePressure ? simulate(pt, pressure) : pt.p[2])) / 2;
  }
  let radius = radiusAt(pts[n - 1].p[2]), firstRadius = null;
  let prevVec = pts[0].vec, pl = pts[0].p, pr = pl, wasCorner = false;

  for (let i = 0; i < n; i++) {
    const { p, vec, len } = pts[i];
    if (i < n - 1 && o.complete && !wasCorner && total - len < size / 2) continue;

    if (o.thinning !== 0) {
      if (o.simulatePressure) radius = radiusAt(pressure = simulate(pts[i], pressure));
      else radius = radiusAt(p[2]);
    } else radius = size / 2;
    firstRadius ??= radius;

    const a = len / taperS, b = (total - len) / taperE - 1;
    const ts = len < taperS ? a * (2 - a) : 1;
    const te = total - len < taperE ? b ** 3 + 1 : 1;
    radius = Math.max(0.01, radius * Math.min(ts, te));

    const next = i < n - 1 ? pts[i + 1].vec : vec;
    const nextDot = i < n - 1 ? dot(vec, next) : 1;
    const limit = size / 128;
    const isCorner = dot(vec, prevVec) < limit && !wasCorner;
    const nextCorner = nextDot < limit;

    if (isCorner || nextCorner) {
      const off = perp(prevVec, radius);
      for (const t of steps(0, 1 / 13)) {
        left.push(rotAround(sub(p, off), p, Math.PI * t));
        right.push(rotAround(add(p, off), p, -Math.PI * t));
      }
      const nOff = perp(next, radius);
      const tl = rotAround(add(p, nOff), p, -Math.PI), tr = rotAround(sub(p, nOff), p, Math.PI);
      left.push(tl); right.push(tr);
      pl = tr; pr = tl;
      if (nextCorner) wasCorner = true;
      continue;
    }
    wasCorner = false;

    if (i === n - 1) {
      const off = perp(vec, radius);
      left.push(sub(p, off)); right.push(add(p, off));
      continue;
    }
    const off = perp([lerp(next[0], vec[0], nextDot), lerp(next[1], vec[1], nextDot)], radius);
    const tl = sub(p, off), tr = add(p, off);
    if (i <= 1 || dist2(pl, tl) > minDist) { left.push(tl); pl = tl; }
    if (i <= 1 || dist2(pr, tr) > minDist) { right.push(tr); pr = tr; }
    prevVec = vec;
  }

  const first = pts[0].p, end = n > 1 ? pts[n - 1].p : add(first, pts[0].vec);
  if (n === 1) {
    const u = unitTo(first, [2 * first[0] - end[0], 2 * first[1] - end[1]]);
    const v = u[0] || u[1] ? [u[1], -u[0]] : [1, 0], r = firstRadius ?? radius;
    const start = [first[0] - v[0] * r, first[1] - v[1] * r];
    return steps(1 / 13, 1 / 13).map((t) => rotAround(start, first, Math.PI * 2 * t));
  }

  const startCap = [], endCap = [];
  if (!taperS && right.length) {
    if (o.capStart) for (const t of steps(1 / 13, 1 / 13)) startCap.push(rotAround(right[0], first, Math.PI * t));
    else {
      const c = sub(left[0], right[0]);
      for (const k of [-0.5, -0.51, 0.51, 0.5]) startCap.push([first[0] + c[0] * k, first[1] + c[1] * k]);
    }
  }
  const v = pts[n - 1].vec, dir = [-v[1], v[0]];
  const along = (k) => [end[0] + dir[0] * k, end[1] + dir[1] * k];
  if (taperE) endCap.push([end[0], end[1]]);
  else if (o.capEnd) for (const t of steps(1 / 29, 1 / 29)) endCap.push(rotAround(along(radius), end, Math.PI * 3 * t));
  else endCap.push(along(radius), along(radius * 0.99), along(-radius * 0.99), along(-radius));

  return [...left, ...endCap, ...right.reverse(), ...startCap];
}

/* ---------- Outline to PDF path ---------- */
const TOLERANCE = 0.02; // page units; a full page is 1000 wide, so this is invisible
const num = (n) => { const s = n.toFixed(2); return s.includes('.') ? s.replace(/\.?0+$/, '') : s; };
const xy = (p) => `${num(p[0])} ${num(p[1])}`;

function segmentDistance2(p, a, b) {
  const dx = b[0] - a[0], dy = b[1] - a[1], l = dx * dx + dy * dy;
  const t = l ? clamp(((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / l, 0, 1) : 0;
  return dist2(p, [a[0] + t * dx, a[1] + t * dy]);
}

/** Drops points of a polyline that lie on the line between their neighbours. */
function simplify(pts) {
  if (pts.length < 3) return pts;
  const keep = new Uint8Array(pts.length), stack = [[0, pts.length - 1]];
  keep[0] = keep[pts.length - 1] = 1;
  while (stack.length) {
    const [a, b] = stack.pop();
    let worst = TOLERANCE ** 2, at = -1;
    for (let i = a + 1; i < b; i++) {
      const d = segmentDistance2(pts[i], pts[a], pts[b]);
      if (d > worst) { worst = d; at = i; }
    }
    if (at > 0) { keep[at] = 1; stack.push([a, at], [at, b]); }
  }
  return pts.filter((_, i) => keep[i]);
}

/** Smooth closed path through the outline: true Bézier curves, straight runs as lines. */
function outlineToPath(poly, smooth) {
  poly = poly.filter((p) => isFinite(p[0]) && isFinite(p[1]));
  if (!poly.length) return '';
  const out = [`${xy(poly[0])} m`];
  let run = [poly[0]];
  const flush = () => { for (const p of simplify(run).slice(1)) out.push(`${xy(p)} l`); run = [run[run.length - 1]]; };
  if (!smooth) { run = poly.slice(); flush(); }
  else for (let i = 1; i < poly.length - 1; i++) {
    const from = run[run.length - 1], c = poly[i], to = [(c[0] + poly[i + 1][0]) / 2, (c[1] + poly[i + 1][1]) / 2];
    // A quadratic strays from its chord by half its control point's distance.
    if (segmentDistance2(c, from, to) < (2 * TOLERANCE) ** 2) { run.push(to); continue; }
    flush();
    const c1 = [from[0] + (c[0] - from[0]) * 2 / 3, from[1] + (c[1] - from[1]) * 2 / 3];
    const c2 = [to[0] + (c[0] - to[0]) * 2 / 3, to[1] + (c[1] - to[1]) * 2 / 3];
    out.push(`${xy(c1)} ${xy(c2)} ${xy(to)} c`);
    run = [to];
  }
  flush();
  out.push('h');
  return out.join('\n');
}

function circlePath(cx, cy, r) {
  const k = r * 0.5522848, P = (x, y) => xy([cx + x, cy + y]);
  return `${P(r, 0)} m ${P(r, k)} ${P(k, r)} ${P(0, r)} c ${P(-k, r)} ${P(-r, k)} ${P(-r, 0)} c ` +
    `${P(-r, -k)} ${P(-k, -r)} ${P(0, -r)} c ${P(k, -r)} ${P(r, -k)} ${P(r, 0)} c h`;
}

function roundRectPath(x, y, w, h, r) {
  r = Math.min(r, Math.abs(w) / 2, Math.abs(h) / 2);
  if (!(r > 0)) return `${num(x)} ${num(y)} ${num(w)} ${num(h)} re`;
  const k = r * 0.4477152, X = x + w, Y = y + h, P = (a, b) => xy([a, b]);
  return `${P(x + r, y)} m ${P(X - r, y)} l ${P(X - k, y)} ${P(X, y + k)} ${P(X, y + r)} c ` +
    `${P(X, Y - r)} l ${P(X, Y - k)} ${P(X - k, Y)} ${P(X - r, Y)} c ` +
    `${P(x + r, Y)} l ${P(x + k, Y)} ${P(x, Y - k)} ${P(x, Y - r)} c ` +
    `${P(x, y + r)} l ${P(x, y + k)} ${P(x + k, y)} ${P(x + r, y)} c h`;
}
