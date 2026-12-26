/* The maths behind Layer transform (transform.js): no page, no canvas - plain arrays, so it can be tested alone.
   - resampling: exact perspective (homography) and textured triangles, bicubic, with mip levels when shrinking.
     Alpha is weighted in, so no dark fringes. The picture's own border stays crisp at any size:
     smoothed over one target pixel, not over one (enlarged) source pixel.
   - grid warp: a smooth (Catmull-Rom) surface through the grid points.
   - outline mesh: the layer's outline (alpha) is traced and filled with triangles (Delaunay).
   - puppet: as-rigid-as-possible deformation of that mesh, held by pins.
   A source is {data (RGBA bytes), w, h, x, y}: pixels and where they lie in the document. */
'use strict';
const Warp = (function () {
  const W = {};

  /* ---------- sources and sampling ---------- */
  function mip(S, l) {
    const m = S.mips || (S.mips = [{ d: S.data, w: S.w, h: S.h }]);
    while (m.length <= l) {
      const a = m[m.length - 1], w = Math.max(1, (a.w + 1) >> 1), h = Math.max(1, (a.h + 1) >> 1), d = new Uint8ClampedArray(w * h * 4);
      for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
        let r = 0, g = 0, b = 0, al = 0;
        for (let j = 0; j < 2; j++) for (let i = 0; i < 2; i++) {
          const xx = x * 2 + i, yy = y * 2 + j;
          if (xx >= a.w || yy >= a.h) continue;
          const o = (yy * a.w + xx) * 4, k = a.d[o + 3];
          r += a.d[o] * k; g += a.d[o + 1] * k; b += a.d[o + 2] * k; al += k;
        }
        const o = (y * w + x) * 4;
        if (al) { d[o] = r / al; d[o + 1] = g / al; d[o + 2] = b / al; d[o + 3] = al / 4; }
      }
      m.push({ d, w, h });
      if (w === 1 && h === 1) break;
    }
    return m[Math.min(l, m.length - 1)];
  }
  const P4 = new Float64Array(4);                  // the sampled colour: R G B weighted by alpha, and alpha
  function bilinear(m, u, v) {
    const w = m.w, h = m.h, d = m.d;
    u -= 0.5; v -= 0.5;
    const x = Math.floor(u), y = Math.floor(v), fx = u - x, fy = v - y;
    const xa = x < 0 ? 0 : x >= w ? w - 1 : x, xb = x + 1 < 0 ? 0 : x + 1 >= w ? w - 1 : x + 1;
    const ya = (y < 0 ? 0 : y >= h ? h - 1 : y) * w, yb = (y + 1 < 0 ? 0 : y + 1 >= h ? h - 1 : y + 1) * w;
    const o0 = (ya + xa) * 4, o1 = (ya + xb) * 4, o2 = (yb + xa) * 4, o3 = (yb + xb) * 4;
    const k0 = (1 - fx) * (1 - fy) * d[o0 + 3], k1 = fx * (1 - fy) * d[o1 + 3], k2 = (1 - fx) * fy * d[o2 + 3], k3 = fx * fy * d[o3 + 3];
    P4[0] = d[o0] * k0 + d[o1] * k1 + d[o2] * k2 + d[o3] * k3;
    P4[1] = d[o0 + 1] * k0 + d[o1 + 1] * k1 + d[o2 + 1] * k2 + d[o3 + 1] * k3;
    P4[2] = d[o0 + 2] * k0 + d[o1 + 2] * k1 + d[o2 + 2] * k2 + d[o3 + 2] * k3;
    P4[3] = k0 + k1 + k2 + k3;
  }
  const wx = new Float64Array(4), wy = new Float64Array(4);
  function cub(t, o) {                             // Catmull-Rom weights
    const t2 = t * t, t3 = t2 * t;
    o[0] = -0.5 * t + t2 - 0.5 * t3; o[1] = 1 - 2.5 * t2 + 1.5 * t3; o[2] = 0.5 * t + 2 * t2 - 1.5 * t3; o[3] = -0.5 * t2 + 0.5 * t3;
  }
  function bicubic(m, u, v) {
    const w = m.w, h = m.h, d = m.d;
    u -= 0.5; v -= 0.5;
    const x = Math.floor(u) - 1, y = Math.floor(v) - 1;
    cub(u - x - 1, wx); cub(v - y - 1, wy);
    const inside = x >= 0 && y >= 0 && x + 3 < w && y + 3 < h;
    let r = 0, g = 0, b = 0, a = 0;
    for (let j = 0; j < 4; j++) {
      const kj = wy[j]; if (kj === 0) continue;
      const yy = y + j, row = (inside ? yy : yy < 0 ? 0 : yy >= h ? h - 1 : yy) * w;
      for (let i = 0; i < 4; i++) {
        const xx = x + i, o = (row + (inside ? xx : xx < 0 ? 0 : xx >= w ? w - 1 : xx)) * 4, k = wx[i] * kj * d[o + 3];
        r += d[o] * k; g += d[o + 1] * k; b += d[o + 2] * k; a += k;
      }
    }
    P4[0] = r; P4[1] = g; P4[2] = b; P4[3] = a;
  }
  function sample(S, u, v, lod, hq) {
    if (lod <= 0.02) { const m = S.mips ? S.mips[0] : mip(S, 0); if (hq) bicubic(m, u, v); else bilinear(m, u, v); return; }
    const l = Math.floor(lod), f = lod - l, s = 1 / (1 << l);
    bilinear(mip(S, l), u * s, v * s);
    if (f > 0.02) {
      const r = P4[0], g = P4[1], b = P4[2], a = P4[3];
      bilinear(mip(S, l + 1), u * s / 2, v * s / 2);
      P4[0] = r + (P4[0] - r) * f; P4[1] = g + (P4[1] - g) * f; P4[2] = b + (P4[2] - b) * f; P4[3] = a + (P4[3] - a) * f;
    }
  }
  const c01 = v => v < 0 ? 0 : v > 1 ? 1 : v;
  /* how much of a target pixel lies on the picture; du / dv: source px per target px */
  function cover(S, u, v, du, dv) {
    if (u < -S.w || v < -S.h || u > 2 * S.w || v > 2 * S.h) return 0;       // far off (also next to a horizon)
    if (u > du && v > dv && u < S.w - du && v < S.h - dv) return 1;
    return c01(u / du + 0.5) * c01((S.w - u) / du + 0.5) * c01(v / dv + 0.5) * c01((S.h - v) / dv + 0.5);
  }
  function put(out, o, c) {                        // the sampled colour over what is already there
    const A = P4[3];
    if (A * c < 0.25) return;
    const a = (A > 255 ? 255 : A) * c, r = P4[0] / A, g = P4[1] / A, b = P4[2] / A, ob = out[o + 3];
    if (ob === 0 || a >= 254.5) { out[o] = r; out[o + 1] = g; out[o + 2] = b; out[o + 3] = a; return; }
    const k = a / 255, kb = ob / 255 * (1 - k), t = k + kb;
    out[o] = (r * k + out[o] * kb) / t; out[o + 1] = (g * k + out[o + 1] * kb) / t; out[o + 2] = (b * k + out[o + 2] * kb) / t; out[o + 3] = t * 255;
  }

  /* ---------- perspective ---------- */
  /* rectangle b -> quad q (corners TL TR BR BL): 3x3 matrix as 9 numbers; null when it can't be done */
  W.homography = function (b, q) {
    const [p0, p1, p2, p3] = q;
    const sx = p0.x - p1.x + p2.x - p3.x, sy = p0.y - p1.y + p2.y - p3.y;
    const dx1 = p1.x - p2.x, dx2 = p3.x - p2.x, dy1 = p1.y - p2.y, dy2 = p3.y - p2.y, den = dx1 * dy2 - dx2 * dy1;
    if (Math.abs(den) < 1e-9) return null;
    const g = (sx * dy2 - dx2 * sy) / den, h = (dx1 * sy - sx * dy1) / den;
    const a = p1.x - p0.x + g * p1.x, c = p3.x - p0.x + h * p3.x, d = p1.y - p0.y + g * p1.y, e = p3.y - p0.y + h * p3.y;
    // unit square -> quad, after rectangle -> unit square
    const iw = 1 / b.w, ih = 1 / b.h;
    const m = [a * iw, c * ih, p0.x - a * iw * b.x - c * ih * b.y, d * iw, e * ih, p0.y - d * iw * b.x - e * ih * b.y,
      g * iw, h * ih, 1 - g * iw * b.x - h * ih * b.y];
    return m;
  };
  W.invert3 = function (m) {
    const [a, b, c, d, e, f, g, h, i] = m, A0 = e * i - f * h, B0 = f * g - d * i, C0 = d * h - e * g, det = a * A0 + b * B0 + c * C0;
    if (!det) return null;
    return [A0, c * h - b * i, b * f - c * e, B0, a * i - c * g, c * d - a * f, C0, b * g - a * h, a * e - b * d].map(x => x / det);
  };
  W.apply3 = (m, x, y) => { const w = m[6] * x + m[7] * y + m[8]; return { x: (m[0] * x + m[1] * y + m[2]) / w, y: (m[3] * x + m[4] * y + m[5]) / w, w }; };
  /* a quad a picture can be put on: convex, not folded, not a line */
  W.goodQuad = function (q, min = 1) {
    let s = 0;
    for (let i = 0; i < 4; i++) {
      const a = q[i], b = q[(i + 1) % 4], c = q[(i + 2) % 4], k = (b.x - a.x) * (c.y - b.y) - (b.y - a.y) * (c.x - b.x);
      if (Math.abs(k) < min || (s && Math.sign(k) !== s)) return false;
      s = Math.sign(k);
    }
    return true;
  };
  /* target: {x, y, w, h} in document px, k = target pixels per document px. inv: document -> source document px */
  W.renderHomography = function (S, inv, t, k, hq) {
    const w = Math.max(1, Math.round(t.w * k)), h = Math.max(1, Math.round(t.h * k)), out = new Uint8ClampedArray(w * h * 4), st = 1 / k;
    const [a, b, cc, d, e, f, g, hh, i] = inv;
    // the horizon: only points on the picture's side of it are drawn. inv maps the document back to the source; the
    // forward matrix has w > 0 on the picture, so the middle of the picture tells which side that is
    const mid = W.apply3(W.invert3(inv), S.x + S.w / 2, S.y + S.h / 2), side = Math.sign(g * mid.x + hh * mid.y + i) || 1;
    for (let y = 0; y < h; y++) {
      const Y = t.y + (y + 0.5) * st;
      let lod = 0, du = 1, dv = 1;
      for (let x = 0; x < w; x++) {
        const X = t.x + (x + 0.5) * st, q = g * X + hh * Y + i;
        if (q * side <= 1e-12) continue;
        const u = (a * X + b * Y + cc) / q, v = (d * X + e * Y + f) / q;
        if ((x & 15) === 0 || lod < 0) {
          const ux = (a - u * g) / q, uy = (b - u * hh) / q, vx = (d - v * g) / q, vy = (e - v * hh) / q;
          du = Math.max(1e-9, Math.hypot(ux, uy) * st); dv = Math.max(1e-9, Math.hypot(vx, vy) * st);
          lod = Math.max(0, Math.min(12, Math.log2(Math.max(Math.hypot(ux, vx), Math.hypot(uy, vy), 1e-9) * st)));
        }
        const su = u - S.x, sv = v - S.y;
        const c = cover(S, su, sv, du, dv);
        if (c <= 0) continue;
        sample(S, su, sv, lod, hq); put(out, (y * w + x) * 4, c);
      }
    }
    return { data: out, w, h };
  };

  /* ---------- triangles ---------- */
  /* src / dst: flat [x0, y0, x1, y1 ...] in document px, tris: flat vertex numbers. Shared edges leave no gap. */
  W.renderMesh = function (S, src, dst, tris, t, k, hq) {
    const w = Math.max(1, Math.round(t.w * k)), h = Math.max(1, Math.round(t.h * k)), out = new Uint8ClampedArray(w * h * 4);
    const X = i => (dst[i * 2] - t.x) * k, Y = i => (dst[i * 2 + 1] - t.y) * k;
    const edgeX = (i, j, y) => {                    // always computed from the upper end, so both triangles agree
      let x0 = X(i), y0 = Y(i), x1 = X(j), y1 = Y(j);
      if (y0 > y1 || (y0 === y1 && x0 > x1)) { let q = x0; x0 = x1; x1 = q; q = y0; y0 = y1; y1 = q; }
      return x0 + (y - y0) * (x1 - x0) / (y1 - y0);
    };
    for (let n = 0; n < tris.length; n += 3) {
      const v = [tris[n], tris[n + 1], tris[n + 2]];
      const x0 = X(v[0]), y0 = Y(v[0]), x1 = X(v[1]), y1 = Y(v[1]), x2 = X(v[2]), y2 = Y(v[2]);
      const det = (x1 - x0) * (y2 - y0) - (x2 - x0) * (y1 - y0);
      if (Math.abs(det) < 1e-9) continue;
      const sx0 = src[v[0] * 2], sy0 = src[v[0] * 2 + 1], ax = src[v[1] * 2] - sx0, ay = src[v[1] * 2 + 1] - sy0, bx = src[v[2] * 2] - sx0, by = src[v[2] * 2 + 1] - sy0;
      const ux = (ax * (y2 - y0) - bx * (y1 - y0)) / det, uy = (bx * (x1 - x0) - ax * (x2 - x0)) / det;
      const vx = (ay * (y2 - y0) - by * (y1 - y0)) / det, vy = (by * (x1 - x0) - ay * (x2 - x0)) / det;
      const lod = Math.max(0, Math.min(12, Math.log2(Math.max(Math.hypot(ux, vx), Math.hypot(uy, vy), 1e-9))));
      const du = Math.max(1e-9, Math.hypot(ux, uy)), dv = Math.max(1e-9, Math.hypot(vx, vy));
      const ya = Math.max(0, Math.ceil(Math.min(y0, y1, y2) - 0.5)), yb = Math.min(h - 1, Math.ceil(Math.max(y0, y1, y2) - 0.5) - 1);
      for (let y = ya; y <= yb; y++) {
        const yc = y + 0.5;
        let lo = Infinity, hi = -Infinity;
        for (let e = 0; e < 3; e++) {
          const i = v[e], j = v[(e + 1) % 3], ey0 = Y(i), ey1 = Y(j);
          if ((ey0 <= yc) === (ey1 <= yc)) continue;
          const x = edgeX(i, j, yc);
          if (x < lo) lo = x; if (x > hi) hi = x;
        }
        const xa = Math.max(0, Math.ceil(lo - 0.5)), xb = Math.min(w - 1, Math.ceil(hi - 0.5) - 1);
        for (let x = xa; x <= xb; x++) {
          const dx = x + 0.5 - x0, dy = yc - y0;
          const u = sx0 + ux * dx + uy * dy - S.x, q = sy0 + vx * dx + vy * dy - S.y;
          const c = cover(S, u, q, du, dv);
          if (c <= 0) continue;
          sample(S, u, q, lod, hq); put(out, (y * w + x) * 4, c);
        }
      }
    }
    return { data: out, w, h };
  };

  /* ---------- grid warp ---------- */
  W.gridPoints = function (b, n) {
    const p = [];
    for (let j = 0; j <= n; j++) for (let i = 0; i <= n; i++) p.push({ x: b.x + b.w * i / n, y: b.y + b.h * j / n });
    return p;
  };
  const cr = (a, b, c, d, t) => b + 0.5 * t * (c - a + t * (2 * a - 5 * b + 4 * c - d + t * (3 * (b - c) + d - a)));
  /* fine triangles that follow a smooth surface through the (n+1) x (n+1) points */
  W.gridMesh = function (b, n, pts, step = 16) {
    const D = (i, j, key) => {                      // how far a point was moved; beyond the edge: straight on
      if (i < 0) return 2 * D(0, j, key) - D(1, j, key);
      if (i > n) return 2 * D(n, j, key) - D(n - 1, j, key);
      if (j < 0) return 2 * D(i, 0, key) - D(i, 1, key);
      if (j > n) return 2 * D(i, n, key) - D(i, n - 1, key);
      const p = pts[j * (n + 1) + i];
      return key === 'x' ? p.x - (b.x + b.w * i / n) : p.y - (b.y + b.h * j / n);
    };
    const T = { x: [], y: [] };
    for (const key of ['x', 'y']) for (let j = -1; j <= n + 1; j++) for (let i = -1; i <= n + 1; i++) T[key].push(D(i, j, key));
    const ev = (key, u, v) => {
      const i = Math.min(n - 1, Math.max(0, Math.floor(u))), j = Math.min(n - 1, Math.max(0, Math.floor(v))), fu = u - i, fv = v - j, q = [], a = T[key];
      for (let r = 0; r < 4; r++) { const o = (j + r) * (n + 3) + i; q.push(cr(a[o], a[o + 1], a[o + 2], a[o + 3], fu)); }
      return cr(q[0], q[1], q[2], q[3], fv);
    };
    const N = n * step, src = new Float64Array((N + 1) * (N + 1) * 2), dst = new Float64Array(src.length), tris = new Uint32Array(N * N * 6), pad = 2;
    for (let j = 0; j <= N; j++) for (let i = 0; i <= N; i++) {
      const o = (j * (N + 1) + i) * 2, u = i / step, v = j / step;
      // the outermost lines reach 2 px over the picture, so its edge stays smooth
      const x = b.x + b.w * u / n + (i === 0 ? -pad : i === N ? pad : 0), y = b.y + b.h * v / n + (j === 0 ? -pad : j === N ? pad : 0);
      src[o] = x; src[o + 1] = y; dst[o] = x + ev('x', u, v); dst[o + 1] = y + ev('y', u, v);
    }
    let q = 0;
    for (let j = 0; j < N; j++) for (let i = 0; i < N; i++) {
      const a = j * (N + 1) + i, c = a + N + 1;
      tris.set([a, a + 1, c + 1, a, c + 1, c], q); q += 6;
    }
    return { src, dst, tris, line: (u, v) => ({ x: b.x + b.w * u / n + ev('x', u, v), y: b.y + b.h * v / n + ev('y', u, v) }) };
  };

  /* ---------- outline mesh ---------- */
  function simplify(p, eps) {                       // Douglas-Peucker on an open line
    const keep = new Uint8Array(p.length), st = [[0, p.length - 1]];
    keep[0] = keep[p.length - 1] = 1;
    while (st.length) {
      const [a, b] = st.pop();
      if (b - a < 2) continue;
      const dx = p[b].x - p[a].x, dy = p[b].y - p[a].y, L = Math.hypot(dx, dy);
      let m = -1, best = eps;
      for (let i = a + 1; i < b; i++) {
        let t = L ? ((p[i].x - p[a].x) * dx + (p[i].y - p[a].y) * dy) / (L * L) : 0; t = Math.max(0, Math.min(1, t));
        const d = Math.hypot(p[i].x - p[a].x - dx * t, p[i].y - p[a].y - dy * t);
        if (d > best) { best = d; m = i; }
      }
      if (m > 0) { keep[m] = 1; st.push([a, m], [m, b]); }
    }
    return p.filter((_, i) => keep[i]);
  }
  W.delaunay = function (P) {
    const n = P.length;
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const p of P) { x0 = Math.min(x0, p.x); y0 = Math.min(y0, p.y); x1 = Math.max(x1, p.x); y1 = Math.max(y1, p.y); }
    const s = Math.max(x1 - x0, y1 - y0, 1) * 1000, mx = (x0 + x1) / 2, my = (y0 + y1) / 2;
    const Q = P.concat([{ x: mx - 2 * s, y: my - s }, { x: mx, y: my + 2 * s }, { x: mx + 2 * s, y: my - s }]);
    const mk = (a, b, c) => {
      const A0 = Q[a], bx = Q[b].x - A0.x, by = Q[b].y - A0.y, cx = Q[c].x - A0.x, cy = Q[c].y - A0.y, d = 2 * (bx * cy - by * cx);
      if (!d) return { a, b, c, x: 0, y: 0, r: Infinity };
      const b2 = bx * bx + by * by, c2 = cx * cx + cy * cy, ux = (cy * b2 - by * c2) / d, uy = (bx * c2 - cx * b2) / d;
      return { a, b, c, x: ux + A0.x, y: uy + A0.y, r: ux * ux + uy * uy };
    };
    let T = [mk(n, n + 1, n + 2)];
    const M = n + 3;
    for (let i = 0; i < n; i++) {
      const p = Q[i], keep = [], edges = new Map();
      for (const t of T) {
        const dx = p.x - t.x, dy = p.y - t.y;
        if (dx * dx + dy * dy < t.r) for (const [u, v] of [[t.a, t.b], [t.b, t.c], [t.c, t.a]]) {
          const k = u < v ? u * M + v : v * M + u;
          if (edges.has(k)) edges.set(k, null); else edges.set(k, [u, v]);
        } else keep.push(t);
      }
      for (const e of edges.values()) if (e) keep.push(mk(e[0], e[1], i));
      T = keep;
    }
    return T.filter(t => t.a < n && t.b < n && t.c < n).map(t => [t.a, t.b, t.c]);
  };
  /* sources (the layers together) -> {src: flat points, tris: flat numbers, h: point spacing}; div: how fine */
  W.outlineMesh = function (list, b, div) {
    const big = Math.max(b.w, b.h), cell = Math.max(1, Math.ceil(big / 360));
    let h = Math.max(big / div, 3 * cell, 4);
    for (let round = 0; ; round++, h *= 1.3) {
      const m = Math.max(2.5 * cell, h * 0.25, 2), pad = Math.ceil(m / cell) + 2;
      const cw = Math.ceil(b.w / cell) + 2 * pad, ch = Math.ceil(b.h / cell) + 2 * pad, ox = b.x - pad * cell, oy = b.y - pad * cell;
      const D = new Float32Array(cw * ch).fill(1e9);
      for (const S of list) for (let y = 0; y < S.h; y++) {
        const cy = Math.floor((S.y + y - oy) / cell) * cw;
        for (let x = 0; x < S.w; x++) if (S.data[(y * S.w + x) * 4 + 3]) { const c = cy + Math.floor((S.x + x - ox) / cell); if (c >= 0 && c < D.length) D[c] = 0; }
      }
      // distance to the painted cells (chamfer)
      const rl = (i, j, v) => { if (D[j] + v < D[i]) D[i] = D[j] + v; }, q2 = Math.SQRT2;
      for (let y = 1; y < ch - 1; y++) for (let x = 1; x < cw - 1; x++) { const i = y * cw + x; rl(i, i - 1, 1); rl(i, i - cw, 1); rl(i, i - cw - 1, q2); rl(i, i - cw + 1, q2); }
      for (let y = ch - 2; y > 0; y--) for (let x = cw - 2; x > 0; x--) { const i = y * cw + x; rl(i, i + 1, 1); rl(i, i + cw, 1); rl(i, i + cw + 1, q2); rl(i, i + cw - 1, q2); }
      const lim = m / cell, In = (x, y) => x >= 0 && y >= 0 && x < cw && y < ch && D[y * cw + x] <= lim;
      // trace every outline (holes too) along the cell borders, the inside on the right
      const next = new Map(), VW = cw + 1, add = (x0, y0, x1, y1) => { const k = y0 * VW + x0; if (next.has(k)) next.get(k).push(y1 * VW + x1); else next.set(k, [y1 * VW + x1]); };
      for (let y = 0; y < ch; y++) for (let x = 0; x < cw; x++) if (In(x, y)) {
        if (!In(x, y - 1)) add(x, y, x + 1, y); if (!In(x + 1, y)) add(x + 1, y, x + 1, y + 1);
        if (!In(x, y + 1)) add(x + 1, y + 1, x, y + 1); if (!In(x - 1, y)) add(x, y + 1, x, y);
      }
      const P = [], eps = Math.max(0.9 * cell, h * 0.12);
      for (const start of [...next.keys()]) {
        while (next.has(start)) {
          const loop = []; let k = start;
          while (next.has(k)) { loop.push({ x: ox + (k % VW) * cell, y: oy + Math.floor(k / VW) * cell }); const l = next.get(k), n = l.pop(); if (!l.length) next.delete(k); k = n; if (k === start) break; }
          if (loop.length < 4) continue;
          let f = 0, fd = -1;
          loop.forEach((p, i) => { const d = Math.hypot(p.x - loop[0].x, p.y - loop[0].y); if (d > fd) { fd = d; f = i; } });
          let ring = simplify(loop.slice(0, f + 1), eps).slice(0, -1).concat(simplify(loop.slice(f).concat([loop[0]]), eps).slice(0, -1));
          if (ring.length < 3) { const xs = loop.map(p => p.x), ys = loop.map(p => p.y), a = Math.min(...xs), c = Math.max(...xs), d = Math.min(...ys), e = Math.max(...ys); ring = [{ x: a, y: d }, { x: c, y: d }, { x: c, y: e }, { x: a, y: e }]; }
          ring.forEach((p, i) => {
            const q = ring[(i + 1) % ring.length], n = Math.max(1, Math.round(Math.hypot(q.x - p.x, q.y - p.y) / h));
            for (let j = 0; j < n; j++) P.push({ x: p.x + (q.x - p.x) * j / n, y: p.y + (q.y - p.y) * j / n });
          });
        }
      }
      if (P.length > 700 && round < 12) continue;
      // points inside, in staggered rows
      const nb = P.length, rowH = h * Math.sqrt(3) / 2, near = (0.55 * h) ** 2;
      for (let y = b.y + rowH / 2, r = 0; y < b.y + b.h; y += rowH, r++) for (let x = b.x + (r & 1 ? h : h / 2); x < b.x + b.w; x += h) {
        if (!In(Math.floor((x - ox) / cell), Math.floor((y - oy) / cell))) continue;
        let ok = true;
        for (let i = 0; i < nb && ok; i++) ok = (P[i].x - x) ** 2 + (P[i].y - y) ** 2 > near;
        if (ok) P.push({ x, y });
      }
      if (P.length > 1000 && round < 12) continue;
      // a hair of irregularity: rows of points on one line or circle have no single best triangulation
      let seed = 7; const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647 - 0.5;
      for (const p of P) { p.x += rnd() * h * 0.004; p.y += rnd() * h * 0.004; }
      const keep = W.delaunay(P).filter(t => {
        const [p, q, r] = t.map(i => ({ x: (P[i].x - ox) / cell, y: (P[i].y - oy) / cell }));
        const det = (q.x - p.x) * (r.y - p.y) - (r.x - p.x) * (q.y - p.y);
        if (Math.abs(det) < 1e-6) return false;
        let seen = false;
        for (let y = Math.max(0, Math.floor(Math.min(p.y, q.y, r.y))); y <= Math.min(ch - 1, Math.max(p.y, q.y, r.y)); y++)
          for (let x = Math.max(0, Math.floor(Math.min(p.x, q.x, r.x))); x <= Math.min(cw - 1, Math.max(p.x, q.x, r.x)); x++) {
            const dx = x + 0.5 - p.x, dy = y + 0.5 - p.y, u = (dx * (r.y - p.y) - dy * (r.x - p.x)) / det, v = (dy * (q.x - p.x) - dx * (q.y - p.y)) / det;
            if (u < 0 || v < 0 || u + v > 1) continue;
            seen = true;
            if (D[y * cw + x] <= 1.5) return true;       // picture in it (or right beside it)
          }
        return !seen && In(Math.floor((p.x + q.x + r.x) / 3), Math.floor((p.y + q.y + r.y) / 3));
      });
      if (!keep.length) return null;
      const id = new Map(), src = [], tris = [];
      for (const t of keep) for (const i of t) { if (!id.has(i)) { id.set(i, id.size); src.push(P[i].x, P[i].y); } tris.push(id.get(i)); }
      return { src: Float64Array.from(src), tris: Uint32Array.from(tris), h };
    }
  };
  /* the triangle under a point: {t: first index in tris, a, b, c: weights}; the last drawn (topmost) wins */
  W.hitMesh = function (pts, tris, x, y) {
    for (let n = tris.length - 3; n >= 0; n -= 3) {
      const i = tris[n] * 2, j = tris[n + 1] * 2, k = tris[n + 2] * 2;
      const x0 = pts[i], y0 = pts[i + 1], ax = pts[j] - x0, ay = pts[j + 1] - y0, bx = pts[k] - x0, by = pts[k + 1] - y0, det = ax * by - bx * ay;
      if (!det) continue;
      const u = ((x - x0) * by - (y - y0) * bx) / det, v = ((y - y0) * ax - (x - x0) * ay) / det;
      if (u >= 0 && v >= 0 && u + v <= 1) return { t: n, a: 1 - u - v, b: u, c: v };
    }
    return null;
  };

  /* ---------- smooth surface through a triangle mesh ----------
     The mesh points say where things go; in between, the picture must flow without a crease at the triangles' sides.
     So every triangle becomes n x n small ones that lie on a surface with a continuous slope (Clough-Tocher cubic; slopes at
     the points from their neighbours). Returns {src, tris, map(dst)}: the fine mesh, and where it goes for given points. */
  const smooth = new WeakMap();
  W.smoother = function (src, tris, n) {
    let c = smooth.get(src); if (!c) smooth.set(src, c = {});
    if (c[n]) return c[n];
    const N = src.length / 2, T = tris.length / 3, nb = Array.from({ length: N }, () => new Set()), edge = new Map(), ek = (a, b) => a < b ? a * N + b : b * N + a;
    for (let t = 0; t < T; t++) for (let e = 0; e < 3; e++) { const a = tris[t * 3 + e], b = tris[t * 3 + (e + 1) % 3]; nb[a].add(b); nb[b].add(a); const k = ek(a, b); if (edge.has(k)) edge.get(k).push(t); else edge.set(k, [t]); }
    // slope at a point: the plane that fits its neighbours best, near ones count more
    const plane = nb.map((set, i) => {
      let xx = 0, xy = 0, yy = 0; const l = [...set];
      const w = l.map(j => { const x = src[j * 2] - src[i * 2], y = src[j * 2 + 1] - src[i * 2 + 1], k = 1 / (x * x + y * y || 1); xx += k * x * x; xy += k * x * y; yy += k * y * y; return [x * k, y * k]; });
      const r = 1e-9 * (xx + yy) + 1e-30; xx += r; yy += r; const det = xx * yy - xy * xy;
      return l.map((j, m) => [j, (yy * w[m][0] - xy * w[m][1]) / det, (xx * w[m][1] - xy * w[m][0]) / det]);
    });
    // per triangle: how each side's cross direction is chosen, so both triangles at a side agree
    const G = new Float64Array(T * 3), P = i => [src[i * 2], src[i * 2 + 1]];
    for (let t = 0; t < T; t++) {
      const v = [tris[t * 3], tris[t * 3 + 1], tris[t * 3 + 2]], [x0, y0] = P(v[0]), [x1, y1] = P(v[1]), [x2, y2] = P(v[2]), det = (x1 - x0) * (y2 - y0) - (x2 - x0) * (y1 - y0);
      for (let k = 0; k < 3; k++) {
        const o = edge.get(ek(v[(k + 1) % 3], v[(k + 2) % 3])), u = o.length === 2 ? (o[0] === t ? o[1] : o[0]) : -1; let g = -0.5;
        if (u >= 0 && det) {
          let x = 0, y = 0; for (let e = 0; e < 3; e++) { x += src[tris[u * 3 + e] * 2] / 3; y += src[tris[u * 3 + e] * 2 + 1] / 3; }
          const c1 = ((x - x0) * (y2 - y0) - (x2 - x0) * (y - y0)) / det, c2 = ((x1 - x0) * (y - y0) - (x - x0) * (y1 - y0)) / det, C = [1 - c1 - c2, c1, c2];
          const a = C[(k + 2) % 3], b = C[(k + 1) % 3], q = 2 - 3 * a - 3 * b; if (Math.abs(q) > 1e-9) g = (2 * a + b - 1) / q;
        }
        G[t * 3 + k] = Math.max(-1.5, Math.min(0.5, g));
      }
    }
    // the fine mesh; points on corners and sides are shared between triangles
    const S = [], from = [], ft = [], seen = new Map();
    for (let t = 0; t < T; t++) {
      const v = [tris[t * 3], tris[t * 3 + 1], tris[t * 3 + 2]], id = [];
      for (let i = 0; i <= n; i++) for (let j = 0; j <= n - i; j++) {
        const b = [(n - i - j) / n, i / n, j / n], z = [n - i - j, i, j], zero = z.filter(q => !q).length; let key = null;
        if (zero === 2) key = 'v' + v[z.findIndex(q => q)];
        else if (zero === 1) { const [p, q] = [0, 1, 2].filter(e => z[e]), a = v[p], c2 = v[q]; key = a < c2 ? `${a},${c2},${z[p]}` : `${c2},${a},${z[q]}`; }
        let m = key === null ? undefined : seen.get(key);
        if (m === undefined) { m = S.length / 2; S.push(b[0] * src[v[0] * 2] + b[1] * src[v[1] * 2] + b[2] * src[v[2] * 2], b[0] * src[v[0] * 2 + 1] + b[1] * src[v[1] * 2 + 1] + b[2] * src[v[2] * 2 + 1]); from.push(t, b[0], b[1], b[2]); if (key !== null) seen.set(key, m); }
        id.push(m);
      }
      const at = (i, j) => id[i * (n + 1) - i * (i - 1) / 2 + j];
      for (let i = 0; i < n; i++) for (let j = 0; j < n - i; j++) { ft.push(at(i, j), at(i + 1, j), at(i, j + 1)); if (j < n - i - 1) ft.push(at(i + 1, j), at(i + 1, j + 1), at(i, j + 1)); }
    }
    const fine = Float64Array.from(S), tf = Uint32Array.from(ft), K = S.length / 2;
    const map = function (dst) {
      const out = new Float64Array(K * 2), C = new Float64Array(19), gx = new Float64Array(N), gy = new Float64Array(N);
      for (let c2 = 0; c2 < 2; c2++) {
        const F = i => dst[i * 2 + c2] - src[i * 2 + c2];           // how far a point was moved
        for (let i = 0; i < N; i++) { let a = 0, b = 0; const f = F(i); for (const [j, x, y] of plane[i]) { const d = F(j) - f; a += d * x; b += d * y; } gx[i] = a; gy[i] = b; }
        let last = -1;
        for (let m = 0; m < K; m++) {
          const t = from[m * 4];
          if (t !== last) {
            last = t; const v0 = tris[t * 3], v1 = tris[t * 3 + 1], v2 = tris[t * 3 + 2], ax = src[v1 * 2] - src[v0 * 2], ay = src[v1 * 2 + 1] - src[v0 * 2 + 1], bx = src[v2 * 2] - src[v1 * 2], by = src[v2 * 2 + 1] - src[v1 * 2 + 1], cx = src[v0 * 2] - src[v2 * 2], cy = src[v0 * 2 + 1] - src[v2 * 2 + 1];
            const c3000 = F(v0), c0300 = F(v1), c0030 = F(v2), g0 = G[t * 3], g1 = G[t * 3 + 1], g2 = G[t * 3 + 2];
            const c2100 = c3000 + (gx[v0] * ax + gy[v0] * ay) / 3, c2010 = c3000 - (gx[v0] * cx + gy[v0] * cy) / 3, c1200 = c0300 - (gx[v1] * ax + gy[v1] * ay) / 3, c0210 = c0300 + (gx[v1] * bx + gy[v1] * by) / 3, c1020 = c0030 + (gx[v2] * cx + gy[v2] * cy) / 3, c0120 = c0030 - (gx[v2] * bx + gy[v2] * by) / 3;
            const c2001 = (c2100 + c2010 + c3000) / 3, c0201 = (c1200 + c0300 + c0210) / 3, c0021 = (c1020 + c0120 + c0030) / 3;
            const c0111 = (g0 * (-c0300 + 3 * c0210 - 3 * c0120 + c0030) + (-c0300 + 2 * c0210 - c0120 + c0021 + c0201)) / 2, c1011 = (g1 * (-c0030 + 3 * c1020 - 3 * c2010 + c3000) + (-c0030 + 2 * c1020 - c2010 + c2001 + c0021)) / 2, c1101 = (g2 * (-c3000 + 3 * c2100 - 3 * c1200 + c0300) + (-c3000 + 2 * c2100 - c1200 + c2001 + c0201)) / 2;
            const c1002 = (c1101 + c1011 + c2001) / 3, c0102 = (c1101 + c0111 + c0201) / 3, c0012 = (c1011 + c0111 + c0021) / 3;
            C.set([c3000, c2100, c2010, c2001, c1200, c1101, c1020, c1011, c1002, c0300, c0210, c0201, c0120, c0111, c0102, c0030, c0021, c0012, (c1002 + c0102 + c0012) / 3]);
          }
          const lo = Math.min(from[m * 4 + 1], from[m * 4 + 2], from[m * 4 + 3]), a = from[m * 4 + 1] - lo, b = from[m * 4 + 2] - lo, c = from[m * 4 + 3] - lo, d = 3 * lo;
          out[m * 2 + c2] = fine[m * 2 + c2] + a * a * (a * C[0] + 3 * (b * C[1] + c * C[2] + d * C[3])) + 3 * a * (b * b * C[4] + c * c * C[6] + d * d * C[8]) + 6 * a * d * (b * C[5] + c * C[7])
            + b * b * (b * C[9] + 3 * (c * C[10] + d * C[11])) + 3 * b * (c * c * C[12] + d * d * C[14]) + 6 * b * c * d * C[13] + c * c * (c * C[15] + 3 * d * C[16]) + d * d * (3 * c * C[17] + d * C[18]);
        }
      }
      return out;
    };
    return c[n] = { src: fine, tris: tf, map };
  };
  /* n x n parts per triangle: fine, but never more than the renderer handles quickly */
  W.smoothOp = function (src, dst, tris, hq) { const m = W.smoother(src, tris, Math.max(2, Math.min(hq ? 12 : 4, Math.floor(Math.sqrt((hq ? 80000 : 16000) / (tris.length / 3)))))); return { src: m.src, dst: m.map(dst), tris: m.tris, key: m.src }; };
  /* a regular mesh of a rectangle: its corners and sides are exactly the rectangle's. div: parts along the longer side */
  W.boxMesh = function (b, div) {
    const h = Math.max(b.w, b.h) / div, nx = Math.max(2, Math.round(b.w / h)), ny = Math.max(2, Math.round(b.h / h)), src = [], tris = [];
    for (let j = 0; j <= ny; j++) for (let i = 0; i <= nx; i++) src.push(b.x + b.w * i / nx, b.y + b.h * j / ny);
    for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) { const a = j * (nx + 1) + i, c = a + nx + 1; if ((i + j) & 1) tris.push(a, a + 1, c, a + 1, c + 1, c); else tris.push(a, a + 1, c + 1, a, c + 1, c); }
    return { src: Float64Array.from(src), tris: Uint32Array.from(tris), h };
  };
  /* points of the original, carried to where a state puts them */
  W.forward = function (st, p) {
    if (st.H) return through(st.H, p);
    const at = W.locate(st.src, st.tris, p), o = new Float64Array(p.length);
    for (let i = 0; i < p.length / 2; i++) for (let e = 0; e < 3; e++) { const v = st.tris[at.T[i] + e] * 2, w = at.A[i * 3 + e]; o[i * 2] += st.dst[v] * w; o[i * 2 + 1] += st.dst[v + 1] * w; }
    return o;
  };
  /* how much a state enlarges the picture where it does so most (a few odd triangles aside) */
  W.zoom = function (st, b) {
    if (st.H) { let m = 0; for (const [u, v] of [[0, 0], [1, 0], [1, 1], [0, 1], [0.5, 0.5]]) { const x = b.x + b.w * u, y = b.y + b.h * v, e = 1e-3 * Math.max(b.w, b.h), p = W.apply3(st.H, x, y), q = W.apply3(st.H, x + e, y), r = W.apply3(st.H, x, y + e); m = Math.max(m, Math.hypot(q.x - p.x, q.y - p.y) / e, Math.hypot(r.x - p.x, r.y - p.y) / e); } return m; }
    const l = [];
    for (let i = 0; i < st.tris.length; i += 3) for (let e = 0; e < 3; e++) { const a = st.tris[i + e] * 2, c = st.tris[i + (e + 1) % 3] * 2, s = Math.hypot(st.src[a] - st.src[c], st.src[a + 1] - st.src[c + 1]); if (s > 1e-6) l.push(Math.hypot(st.dst[a] - st.dst[c], st.dst[a + 1] - st.dst[c + 1]) / s); }
    l.sort((a, b2) => a - b2); return l.length ? l[Math.floor((l.length - 1) * 0.98)] : 1;
  };
  /* a picture made n times too large, brought down: every pixel is the mean of n x n */
  W.shrink = function (r, n) {
    const w = Math.floor(r.w / n), h = Math.floor(r.h / n), o = new Uint8ClampedArray(w * h * 4), d = r.data;
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      let R = 0, g = 0, b = 0, a = 0;
      for (let j = 0; j < n; j++) for (let i = 0, k = ((y * n + j) * r.w + x * n) * 4; i < n; i++, k += 4) { const q = d[k + 3]; R += d[k] * q; g += d[k + 1] * q; b += d[k + 2] * q; a += q; }
      if (a) { const k = (y * w + x) * 4; o[k] = R / a; o[k + 1] = g / a; o[k + 2] = b / a; o[k + 3] = a / (n * n); }
    }
    return Object.assign({}, r, { data: o, w, h });
  };

  /* ---------- several changes one after the other, as one ----------
     A change ("op") is {H: matrix} or {src, dst, tris} (triangles, document px). A state is what a row of them amounts to,
     from the original picture to the document - in the same two shapes. So a picture is always sampled once, from the
     original, however many changes there were. */
  W.ID3 = [1, 0, 0, 0, 1, 0, 0, 0, 1];
  W.mul3 = (a, b) => { const o = []; for (let r = 0; r < 3; r++) for (let c = 0; c < 3; c++) o.push(a[r * 3] * b[c] + a[r * 3 + 1] * b[c + 3] + a[r * 3 + 2] * b[c + 6]); return W.norm3(o); };
  W.norm3 = m => Math.abs(m[8]) > 1e-12 && m[8] !== 1 ? m.map(v => v / m[8]) : m;
  W.isAffine = m => Math.abs(m[6] / m[8]) < 1e-10 && Math.abs(m[7] / m[8]) < 1e-10;
  const through = (H, p) => { const o = new Float64Array(p.length); for (let i = 0; i < p.length; i += 2) { const q = W.apply3(H, p[i], p[i + 1]); o[i] = q.x; o[i + 1] = q.y; } return o; };
  const span = p => { let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity; for (let i = 0; i < p.length; i += 2) { x0 = Math.min(x0, p[i]); y0 = Math.min(y0, p[i + 1]); x1 = Math.max(x1, p[i]); y1 = Math.max(y1, p[i + 1]); } return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 }; };
  /* every triangle into four, until no side is longer than 1 / div of the whole; by: which positions count */
  W.refine = function (m, div, by) {
    let { src, dst, tris } = m;
    for (let round = 0; round < 6 && tris.length < 90000; round++) {
      const p = by === 'src' ? src : dst, b = span(p), lim = Math.max(b.w, b.h) / div; let far = 0;
      for (let i = 0; i < tris.length; i += 3) for (let e = 0; e < 3; e++) { const a = tris[i + e] * 2, c = tris[i + (e + 1) % 3] * 2; far = Math.max(far, Math.hypot(p[a] - p[c], p[a + 1] - p[c + 1])); }
      if (far <= lim) break;
      const s = Array.from(src), d = Array.from(dst), t = [], mid = new Map(), n = src.length / 2;
      const half = (a, c) => { const k = a < c ? a * n + c : c * n + a; let v = mid.get(k); if (v === undefined) { v = s.length / 2; mid.set(k, v); for (const q of [s, d]) q.push((q[a * 2] + q[c * 2]) / 2, (q[a * 2 + 1] + q[c * 2 + 1]) / 2); } return v; };
      for (let i = 0; i < tris.length; i += 3) { const a = tris[i], b2 = tris[i + 1], c = tris[i + 2], x = half(a, b2), y = half(b2, c), z = half(c, a); t.push(a, x, z, x, b2, y, z, y, c, x, y, z); }
      src = Float64Array.from(s); dst = Float64Array.from(d); tris = Uint32Array.from(t);
    }
    return { src, dst, tris };
  };
  /* which triangle of a mesh each point lies in, with its weights; outside of all: the nearest one, carried on */
  W.locate = function (pts, tris, p) {
    const n = p.length / 2, T = new Uint32Array(n), A = new Float64Array(n * 3), b = span(pts), G = Math.max(1, Math.min(96, Math.ceil(Math.sqrt(tris.length / 6)))), cw = (b.w || 1) / G, ch = (b.h || 1) / G, bins = Array.from({ length: G * G }, () => []);
    const cell = (v, o, c) => Math.max(0, Math.min(G - 1, Math.floor((v - o) / c)));
    const w3 = (t, x, y) => { const i = tris[t] * 2, j = tris[t + 1] * 2, k = tris[t + 2] * 2, x0 = pts[i], y0 = pts[i + 1], ax = pts[j] - x0, ay = pts[j + 1] - y0, bx = pts[k] - x0, by = pts[k + 1] - y0, det = ax * by - bx * ay; if (!det) return null; const u = ((x - x0) * by - (y - y0) * bx) / det, v = ((y - y0) * ax - (x - x0) * ay) / det; return [1 - u - v, u, v]; };
    for (let t = 0; t < tris.length; t += 3) {
      const xs = [0, 1, 2].map(e => pts[tris[t + e] * 2]), ys = [0, 1, 2].map(e => pts[tris[t + e] * 2 + 1]);
      for (let y = cell(Math.min(...ys), b.y, ch); y <= cell(Math.max(...ys), b.y, ch); y++) for (let x = cell(Math.min(...xs), b.x, cw); x <= cell(Math.max(...xs), b.x, cw); x++) bins[y * G + x].push(t);
    }
    for (let i = 0; i < n; i++) {
      const x = p[i * 2], y = p[i * 2 + 1]; let got = -1, w = null;
      for (const t of bins[cell(y, b.y, ch) * G + cell(x, b.x, cw)]) { const q = w3(t, x, y); if (q && q[0] >= -1e-9 && q[1] >= -1e-9 && q[2] >= -1e-9) { got = t; w = q; break; } }
      if (got < 0) { let best = Infinity; for (let t = 0; t < tris.length; t += 3) { const q = w3(t, x, y); if (!q) continue; const out = Math.max(0, -q[0], -q[1], -q[2]); if (out < best) { best = out; got = t; w = q; } } }
      T[i] = Math.max(0, got); if (w) A.set(w, i * 3); else A[i * 3] = 1;
    }
    return { T, A };
  };
  /* state, then op. memo: an object kept by the caller; while only op.dst changes (dragging), the search is not repeated */
  W.then = function (st, op, memo) {
    if (op.H) {
      if (st.H) return { H: W.mul3(op.H, st.H) };
      const m = W.isAffine(op.H) ? st : W.refine(st, 40);
      return { src: m.src, dst: through(op.H, m.dst), tris: m.tris };
    }
    if (st.H) {
      const inv = W.invert3(st.H); if (!inv) return st;
      const m = W.isAffine(st.H) ? op : W.refine(op, 40, 'src');
      return { src: through(inv, m.src), dst: m.dst, tris: m.tris };
    }
    const key = op.key || op.src;
    if (!memo || memo.st !== st || memo.key !== key) { const d = W.refine(st, 56), at = W.locate(op.src, op.tris, d.dst); memo = Object.assign(memo || {}, { st, key, d, at }); }
    const { d, at } = memo, dst = new Float64Array(d.dst.length), o = op.dst, t = op.tris;
    for (let i = 0; i < dst.length / 2; i++) for (let e = 0; e < 3; e++) { const v = t[at.T[i] + e] * 2, w = at.A[i * 3 + e]; dst[i * 2] += o[v] * w; dst[i * 2 + 1] += o[v + 1] * w; }
    return { src: d.src, dst, tris: d.tris };
  };
  /* where a rectangle of the original ends up: its bounds */
  W.stateBox = function (st, b) {
    if (st.H) return span([[0, 0], [1, 0], [1, 1], [0, 1]].flatMap(([u, v]) => { const q = W.apply3(st.H, b.x + b.w * u, b.y + b.h * v); return [q.x, q.y]; }));
    const p = []; for (let i = 0; i < st.src.length; i += 2) if (st.src[i] >= b.x - 3 && st.src[i] <= b.x + b.w + 3 && st.src[i + 1] >= b.y - 3 && st.src[i + 1] <= b.y + b.h + 3) p.push(st.dst[i], st.dst[i + 1]);
    return span(p.length ? p : st.dst);
  };
  /* the picture S after all of it: {data, w, h, x, y, dw, dh} or null. k: pixels per document px, clip: only this part, max: longest side */
  W.renderState = function (S, st, k, hq, clip, max = 16384) {
    let b, inv;
    if (st.H) { inv = W.invert3(st.H); if (!inv) return null; b = W.stateBox(st, S); } else b = span(st.dst);
    let x0 = Math.floor(b.x + 1e-6), y0 = Math.floor(b.y + 1e-6), x1 = Math.ceil(b.x + b.w - 1e-6), y1 = Math.ceil(b.y + b.h - 1e-6);
    if (clip) { x0 = Math.max(x0, clip.x); y0 = Math.max(y0, clip.y); x1 = Math.min(x1, clip.x + clip.w); y1 = Math.min(y1, clip.y + clip.h); }
    if (!(x1 > x0 && y1 > y0)) return null;
    if (x1 - x0 > max) { const c = Math.round((x0 + x1 - max) / 2); x0 = c; x1 = c + max; }
    if (y1 - y0 > max) { const c = Math.round((y0 + y1 - max) / 2); y0 = c; y1 = c + max; }
    const t = { x: x0, y: y0, w: x1 - x0, h: y1 - y0 }, r = st.H ? W.renderHomography(S, inv, t, k, hq) : W.renderMesh(S, st.src, st.dst, st.tris, t, k, hq);
    return { data: r.data, w: r.w, h: r.h, x: x0, y: y0, dw: t.w, dh: t.h };
  };

  /* ---------- puppet: as-rigid-as-possible (Sorkine & Alexa), pins as strong springs ---------- */
  W.Puppet = function (src, tris) {
    const n = src.length / 2, nb = Array.from({ length: n }, () => new Map());
    const cot = (a, b, c) => {                      // at corner c, opposite the edge a-b
      const ux = src[a * 2] - src[c * 2], uy = src[a * 2 + 1] - src[c * 2 + 1], vx = src[b * 2] - src[c * 2], vy = src[b * 2 + 1] - src[c * 2 + 1];
      return Math.max(0.05, Math.min(5, (ux * vx + uy * vy) / Math.max(1e-9, Math.abs(ux * vy - uy * vx)))) / 2;
    };
    for (let t = 0; t < tris.length; t += 3) for (let e = 0; e < 3; e++) {
      const a = tris[t + e], b = tris[t + (e + 1) % 3], w = cot(a, b, tris[t + (e + 2) % 3]);
      nb[a].set(b, (nb[a].get(b) || 0) + w); nb[b].set(a, (nb[b].get(a) || 0) + w);
    }
    const N = nb.map(m => [...m.entries()]), PIN = 1000, REST = 1e-6;
    let L = null, key = '';
    const factor = pins => {
      const k = pins.map(p => [p.t, p.a.toFixed(6), p.b.toFixed(6)].join()).join(';');
      if (L && k === key) return;
      key = k; L = new Float64Array(n * n);
      for (let i = 0; i < n; i++) { let s = REST; for (const [j, w] of N[i]) { s += w; L[i * n + j] = -w; } L[i * n + i] = s; }
      for (const p of pins) { const v = [tris[p.t], tris[p.t + 1], tris[p.t + 2]], w = [p.a, p.b, p.c]; for (let r = 0; r < 3; r++) for (let c = 0; c < 3; c++) L[v[r] * n + v[c]] += PIN * w[r] * w[c]; }
      for (let j = 0; j < n; j++) {                 // Cholesky, in place (lower half)
        const jr = j * n;
        for (let i = j; i < n; i++) {
          const ir = i * n; let s = L[ir + j];
          for (let q = 0; q < j; q++) s -= L[ir + q] * L[jr + q];
          L[ir + j] = i === j ? Math.sqrt(Math.max(s, 1e-12)) : s / L[jr + j];
        }
      }
    };
    /* pos: flat start positions (changed in place); pins: {t, a, b, c, x, y}. Runs until it settles or time is up. */
    this.solve = function (pos, pins, ms = 12, max = 200) {
      if (!pins.length) return 0;
      factor(pins);
      const co = new Float64Array(n), si = new Float64Array(n), rx = new Float64Array(n), ry = new Float64Array(n), t0 = Date.now();
      let it = 0;
      for (; it < max; it++) {
        for (let i = 0; i < n; i++) {
          let a = 0, b = 0;
          for (const [j, w] of N[i]) {
            const ex = src[i * 2] - src[j * 2], ey = src[i * 2 + 1] - src[j * 2 + 1], fx = pos[i * 2] - pos[j * 2], fy = pos[i * 2 + 1] - pos[j * 2 + 1];
            a += w * (ex * fx + ey * fy); b += w * (ex * fy - ey * fx);
          }
          const l = Math.hypot(a, b) || 1; co[i] = l > 1e-12 ? a / l : 1; si[i] = b / l;
        }
        for (let i = 0; i < n; i++) {
          let x = REST * src[i * 2], y = REST * src[i * 2 + 1];
          for (const [j, w] of N[i]) {
            const ex = src[i * 2] - src[j * 2], ey = src[i * 2 + 1] - src[j * 2 + 1], c = (co[i] + co[j]) * w / 2, s = (si[i] + si[j]) * w / 2;
            x += c * ex - s * ey; y += s * ex + c * ey;
          }
          rx[i] = x; ry[i] = y;
        }
        for (const p of pins) [[tris[p.t], p.a], [tris[p.t + 1], p.b], [tris[p.t + 2], p.c]].forEach(([v, w]) => { rx[v] += PIN * w * p.x; ry[v] += PIN * w * p.y; });
        for (let i = 0; i < n; i++) { const r = i * n; let x = rx[i], y = ry[i]; for (let q = 0; q < i; q++) { x -= L[r + q] * rx[q]; y -= L[r + q] * ry[q]; } rx[i] = x / L[r + i]; ry[i] = y / L[r + i]; }
        for (let i = n - 1; i >= 0; i--) { const d = L[i * n + i]; const x = rx[i] /= d, y = ry[i] /= d; for (let q = 0, r = i * n; q < i; q++) { rx[q] -= L[r + q] * x; ry[q] -= L[r + q] * y; } }
        let mv = 0;
        for (let i = 0; i < n; i++) { mv = Math.max(mv, Math.abs(rx[i] - pos[i * 2]), Math.abs(ry[i] - pos[i * 2 + 1])); pos[i * 2] = rx[i]; pos[i * 2 + 1] = ry[i]; }
        if (mv < 0.03 || Date.now() - t0 > ms) { it++; break; }
      }
      return it;
    };
  };

  /* cut a rendered picture to what is painted; null when nothing is */
  W.trim = function (r) {
    const d = new Uint32Array(r.data.buffer, r.data.byteOffset, r.w * r.h);
    let x0 = r.w, y0 = r.h, x1 = -1, y1 = -1;
    for (let y = 0; y < r.h; y++) for (let x = 0; x < r.w; x++) if (d[y * r.w + x] >>> 24) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; y1 = y; }
    if (x1 < 0) return null;
    const w = x1 - x0 + 1, h = y1 - y0 + 1, o = new Uint8ClampedArray(w * h * 4), o32 = new Uint32Array(o.buffer);
    for (let y = 0; y < h; y++) o32.set(d.subarray((y + y0) * r.w + x0, (y + y0) * r.w + x0 + w), y * w);
    return { data: o, w, h, dx: x0, dy: y0 };
  };
  return W;
})();
if (typeof module !== 'undefined') module.exports = Warp;
