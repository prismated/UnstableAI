/* 3D View tab: one picture -> a 3D gaussian splat (TripoSplat in ComfyUI), viewed here.
   Picture (file, paste, a Canvas tab's box, Send Bbox / Layer To › 3D View) -> optional background removal (BiRefNet)
   -> shape hint (TripoSplat reads no text: the description becomes the silhouette shaded as a volume, blended in
   by its strength) -> Generate -> orbit the splat, set the field of view and the background -> Snapshot: copied to
   the clipboard (paste it in any Canvas tab), saved, or sent to another tab.
   The viewer is a small WebGL2 gaussian splat renderer (sorted, alpha-blended elliptical splats) for the .ksplat
   file ComfyUI writes. */
'use strict';
(function () {
  const V = () => App.v3;
  App.freshV3 = () => ({
    src: null, orig: null, srcName: '', cutDone: false, bg: 'auto', desc: '', shape: 'auto', strength: 0.3,
    engine: null, seed: 0, random: true, steps: 20, cfg: 3, gaussians: 262144, exportFmt: 'spz', live: true,
    splat: null, results: [], cam: null, front: 90, fov: 35, transparent: true, bgColor: '#808080', flip: false,
    snapSize: 'view', snaps: [], selSnap: -1,
    xf: { t: [0, 0, 0], r: [0, 0, 0], s: 1 }, objMode: false,
    pivot: null, blend: null, blWatch: true, blSize: null,
  });
  const XF0 = () => ({ t: [0, 0, 0], r: [0, 0, 0], s: 1 });
  const xfOf = v => { if (!v.xf || !Array.isArray(v.xf.t)) v.xf = XF0(); return v.xf; };
  const SNAP_SIZES = { view: null, '1024': [1024, 1024], '1536x1024': [1536, 1024], '1024x1536': [1024, 1536], '2048': [2048, 2048] };

  /* ================================================================ splat renderer ===================== */
  const VS = `#version 300 es
precision highp float; precision highp int;
uniform highp sampler2D uData; uniform highp sampler2D uCol;
uniform mat3 uRot; uniform vec3 uEye; uniform vec2 uFocal; uniform vec2 uSize; uniform float uScale;
uniform mat3 uM; uniform vec3 uPivot; uniform vec3 uT;   // the object's move / rotate / scale
in vec2 aCorner; in uint aIndex;
out vec4 vColor; out vec2 vPos;
ivec2 tc(uint k) { return ivec2(int(k & 2047u), int(k >> 11u)); }
void main() {
  uint b = aIndex * 3u;
  vec3 c = uM * (texelFetch(uData, tc(b), 0).xyz - uPivot) + uPivot + uT;
  vec3 s0 = texelFetch(uData, tc(b + 1u), 0).xyz;
  vec3 s1 = texelFetch(uData, tc(b + 2u), 0).xyz;
  vec3 t = uRot * (c - uEye);                 // camera space: x right, y down, z forward
  if (t.z < 0.02) { gl_Position = vec4(0.0, 0.0, 2.0, 1.0); return; }
  mat3 S = uM * mat3(s0.x, s0.y, s0.z, s0.y, s1.x, s1.y, s0.z, s1.y, s1.z) * transpose(uM);
  float z2 = t.z * t.z;
  mat3 J = mat3(uFocal.x / t.z, 0.0, 0.0, 0.0, uFocal.y / t.z, 0.0, -uFocal.x * t.x / z2, -uFocal.y * t.y / z2, 0.0);
  mat3 T = J * uRot;
  mat3 C = T * S * transpose(T);
  float a = C[0][0] * uScale + 0.3, bb = C[0][1] * uScale, d = C[1][1] * uScale + 0.3;
  float mid = 0.5 * (a + d), rad = length(vec2(0.5 * (a - d), bb));
  float l1 = mid + rad, l2 = mid - rad;
  if (l2 <= 0.0) { gl_Position = vec4(0.0, 0.0, 2.0, 1.0); return; }
  vec2 dir = abs(bb) < 1e-8 ? (a >= d ? vec2(1.0, 0.0) : vec2(0.0, 1.0)) : normalize(vec2(bb, l1 - a));
  vec2 major = min(sqrt(2.0 * l1), 2048.0) * dir;
  vec2 minor = min(sqrt(2.0 * l2), 2048.0) * vec2(dir.y, -dir.x);
  vec2 px = vec2(uFocal.x * t.x / t.z, uFocal.y * t.y / t.z) + 0.5 * uSize + aCorner.x * major + aCorner.y * minor;
  vColor = texelFetch(uCol, tc(aIndex), 0);
  vPos = aCorner;
  gl_Position = vec4(px.x / uSize.x * 2.0 - 1.0, 1.0 - px.y / uSize.y * 2.0, 0.0, 1.0);
}`;
  const FS = `#version 300 es
precision highp float;
in vec4 vColor; in vec2 vPos; out vec4 frag;
void main() {
  float A = -dot(vPos, vPos);
  if (A < -4.0) discard;
  float B = exp(A) * vColor.a;
  if (B < 1.0 / 255.0) discard;
  frag = vec4(B * vColor.rgb, B);
}`;

  class SplatView {
    constructor(canvas) {
      this.canvas = canvas;
      const gl = canvas.getContext('webgl2', { premultipliedAlpha: true, alpha: true, antialias: false, preserveDrawingBuffer: false });
      this.gl = gl;
      if (!gl) return;
      const sh = (type, src) => { const s = gl.createShader(type); gl.shaderSource(s, src); gl.compileShader(s);
        if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s)); return s; };
      const p = gl.createProgram();
      gl.attachShader(p, sh(gl.VERTEX_SHADER, VS)); gl.attachShader(p, sh(gl.FRAGMENT_SHADER, FS));
      gl.linkProgram(p);
      if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p));
      this.prog = p;
      this.u = {}; for (const n of ['uData', 'uCol', 'uRot', 'uEye', 'uFocal', 'uSize', 'uScale', 'uM', 'uPivot', 'uT']) this.u[n] = gl.getUniformLocation(p, n);
      this.vao = gl.createVertexArray(); gl.bindVertexArray(this.vao);
      const qb = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, qb);
      gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-2, -2, 2, -2, -2, 2, 2, 2]), gl.STATIC_DRAW);
      const ac = gl.getAttribLocation(p, 'aCorner'); gl.enableVertexAttribArray(ac); gl.vertexAttribPointer(ac, 2, gl.FLOAT, false, 0, 0);
      this.ib = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, this.ib);
      const ai = gl.getAttribLocation(p, 'aIndex'); gl.enableVertexAttribArray(ai); gl.vertexAttribIPointer(ai, 1, gl.UNSIGNED_INT, 0, 0);
      gl.vertexAttribDivisor(ai, 1);
      gl.bindVertexArray(null);
      this.n = 0; this.flip = false;
    }
    get ok() { return !!this.gl; }
    /* .ksplat level 0 (ComfyUI's SplatToFile3D): 4096-byte header, 1024-byte section headers, 44-byte records:
       center xyz, scale xyz (linear), rotation wxyz (float32), rgba (uint8; a = opacity). */
    load(buf, flip) {
      const dv = new DataView(buf);
      const maxSections = dv.getUint32(4, true), n = dv.getUint32(16, true), level = dv.getUint16(20, true);
      if (level !== 0) throw new Error('Compressed .ksplat files are not supported here (level ' + level + ').');
      const off = 4096 + 1024 * maxSections;
      if (off + n * 44 > buf.byteLength || !n) throw new Error('Not a readable .ksplat file.');
      this.raw = { buf, off, n };
      this.flip = !!flip;
      this.build();
    }
    build() {
      const { buf, off, n } = this.raw, f = new Float32Array(buf.slice(off, off + n * 44)), u8 = new Uint8Array(buf, off, n * 44);
      // the file is in the 3D gaussian splat convention (Y down, Z forward); the viewer works Y up: (x, -y, -z)
      const F = this.flip ? [1, 1, 1] : [1, -1, -1];
      const W = 2048, rows = Math.ceil(n * 3 / W), data = new Float32Array(W * rows * 4);
      const crow = Math.ceil(n / W), col = new Uint8Array(W * crow * 4);
      const pos = new Float32Array(n * 3);
      for (let i = 0; i < n; i++) {
        const k = i * 11, x = f[k] * F[0], y = f[k + 1] * F[1], z = f[k + 2] * F[2];
        const sx = f[k + 3], sy = f[k + 4], sz = f[k + 5];
        let qw = f[k + 6], qx = f[k + 7], qy = f[k + 8], qz = f[k + 9];
        const ql = Math.hypot(qw, qx, qy, qz) || 1; qw /= ql; qx /= ql; qy /= ql; qz /= ql;
        // R (row-major) * diag(s)
        const r00 = 1 - 2 * (qy * qy + qz * qz), r01 = 2 * (qx * qy - qw * qz), r02 = 2 * (qx * qz + qw * qy);
        const r10 = 2 * (qx * qy + qw * qz), r11 = 1 - 2 * (qx * qx + qz * qz), r12 = 2 * (qy * qz - qw * qx);
        const r20 = 2 * (qx * qz - qw * qy), r21 = 2 * (qy * qz + qw * qx), r22 = 1 - 2 * (qx * qx + qy * qy);
        const m00 = r00 * sx, m01 = r01 * sy, m02 = r02 * sz, m10 = r10 * sx, m11 = r11 * sy, m12 = r12 * sz, m20 = r20 * sx, m21 = r21 * sy, m22 = r22 * sz;
        let c00 = m00 * m00 + m01 * m01 + m02 * m02, c01 = m00 * m10 + m01 * m11 + m02 * m12, c02 = m00 * m20 + m01 * m21 + m02 * m22;
        let c11 = m10 * m10 + m11 * m11 + m12 * m12, c12 = m10 * m20 + m11 * m21 + m12 * m22, c22 = m20 * m20 + m21 * m21 + m22 * m22;
        c01 *= F[0] * F[1]; c02 *= F[0] * F[2]; c12 *= F[1] * F[2];
        const b = i * 12;
        data[b] = x; data[b + 1] = y; data[b + 2] = z;
        data[b + 4] = c00; data[b + 5] = c01; data[b + 6] = c02;
        data[b + 8] = c11; data[b + 9] = c12; data[b + 10] = c22;
        pos[i * 3] = x; pos[i * 3 + 1] = y; pos[i * 3 + 2] = z;
        const cb = i * 44 + 40;
        col[i * 4] = u8[cb]; col[i * 4 + 1] = u8[cb + 1]; col[i * 4 + 2] = u8[cb + 2]; col[i * 4 + 3] = u8[cb + 3];
      }
      const gl = this.gl;
      const tex = (old, fmt, ifmt, type, w, h, arr) => {
        if (old) gl.deleteTexture(old);
        const t = gl.createTexture(); gl.bindTexture(gl.TEXTURE_2D, t);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
        gl.texImage2D(gl.TEXTURE_2D, 0, ifmt, w, h, 0, fmt, type, arr);
        return t;
      };
      this.tData = tex(this.tData, gl.RGBA, gl.RGBA32F, gl.FLOAT, W, rows, data);
      this.tCol = tex(this.tCol, gl.RGBA, gl.RGBA8, gl.UNSIGNED_BYTE, W, crow, col);
      this.n = n; this.pos = pos;
      this.depth = new Float32Array(n); this.order = new Uint32Array(n); this.counts = new Uint32Array(65536);
      this.sortedFor = null;
      // framing: the middle of the dense part, and the radius that holds 97% of it
      const opa = i => u8[i * 44 + 43];
      let sx = 0, sy = 0, sz = 0, cnt = 0;
      for (let i = 0; i < n; i++) if (opa(i) > 40) { sx += pos[i * 3]; sy += pos[i * 3 + 1]; sz += pos[i * 3 + 2]; cnt++; }
      if (!cnt) cnt = 1;
      this.center = [sx / cnt, sy / cnt, sz / cnt];
      const ds = [];
      for (let i = 0; i < n; i += Math.max(1, Math.floor(n / 20000))) if (opa(i) > 40) ds.push(Math.hypot(pos[i * 3] - this.center[0], pos[i * 3 + 1] - this.center[1], pos[i * 3 + 2] - this.center[2]));
      ds.sort((a, b) => a - b);
      this.radius = ds.length ? ds[Math.floor(ds.length * 0.97)] || 1 : 1;
    }
    setFlip(flip) { if (this.raw && !!flip !== this.flip) { this.flip = !!flip; this.build(); } }
    static basis(cam) {
      const y = cam.yaw * Math.PI / 180, p = cam.pitch * Math.PI / 180;
      const off = [Math.cos(p) * Math.sin(y), Math.sin(p), Math.cos(p) * Math.cos(y)];
      const eye = [cam.target[0] + cam.dist * off[0], cam.target[1] + cam.dist * off[1], cam.target[2] + cam.dist * off[2]];
      const fwd = [-off[0], -off[1], -off[2]];
      const cr = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
      const nz = v => { const l = Math.hypot(...v) || 1; return v.map(x => x / l); };
      const right = nz(cr(fwd, [0, 1, 0])), down = nz(cr(fwd, right));
      return { eye, right, down, fwd };
    }
    /* The object's transform: M = scale * rotation (Euler degrees: X tilt, then Y turn, Z roll; R = Ry Rx Rz),
       about the object's middle (pivot), then moved by t. Returns {m: row-major 3x3, pivot, t}. */
    xform(xf) {
      xf = xf || {};
      const r = (xf.r || [0, 0, 0]).map(a => a * Math.PI / 180), s = xf.s || 1, t = xf.t || [0, 0, 0];
      const [cx, sx] = [Math.cos(r[0]), Math.sin(r[0])], [cy, sy] = [Math.cos(r[1]), Math.sin(r[1])], [cz, sz] = [Math.cos(r[2]), Math.sin(r[2])];
      const mul = (A, B) => A.map((_, i) => [0, 1, 2].map(j => A[i][0] * B[0][j] + A[i][1] * B[1][j] + A[i][2] * B[2][j]));
      const Rx = [[1, 0, 0], [0, cx, -sx], [0, sx, cx]], Ry = [[cy, 0, sy], [0, 1, 0], [-sy, 0, cy]], Rz = [[cz, -sz, 0], [sz, cz, 0], [0, 0, 1]];
      const m = mul(mul(Ry, Rx), Rz).map(row => row.map(x => x * s));
      return { m, pivot: this.pivot || this.center || [0, 0, 0], t };
    }
    sort(B, X) {
      const key = B.fwd.join(',') + B.eye.join(',') + JSON.stringify(X.m) + X.t.join(',');
      if (this.sortedFor === key) return;
      const { pos, depth, order, counts, n } = this;
      // depth of M (p - pivot) + pivot + t along fwd = (M^T fwd) . (p - pivot) + fwd . (pivot + t - eye)
      const f = [0, 1, 2].map(j => X.m[0][j] * B.fwd[0] + X.m[1][j] * B.fwd[1] + X.m[2][j] * B.fwd[2]);
      const P = X.pivot, base = [0, 1, 2].reduce((a, i) => a + B.fwd[i] * (P[i] + X.t[i] - B.eye[i]), 0);
      let lo = Infinity, hi = -Infinity;
      for (let i = 0; i < n; i++) {
        const d = (pos[i * 3] - P[0]) * f[0] + (pos[i * 3 + 1] - P[1]) * f[1] + (pos[i * 3 + 2] - P[2]) * f[2] + base;
        depth[i] = d; if (d < lo) lo = d; if (d > hi) hi = d;
      }
      const k = 65535 / Math.max(1e-9, hi - lo);
      counts.fill(0);
      for (let i = 0; i < n; i++) { const q = ((hi - depth[i]) * k) | 0; depth[i] = q; counts[q]++; }   // far first
      for (let i = 1; i < 65536; i++) counts[i] += counts[i - 1];
      for (let i = n - 1; i >= 0; i--) order[--counts[depth[i]]] = i;
      const gl = this.gl;
      gl.bindBuffer(gl.ARRAY_BUFFER, this.ib); gl.bufferData(gl.ARRAY_BUFFER, order, gl.DYNAMIC_DRAW);
      this.sortedFor = key;
    }
    /* Draw with camera cam {target, yaw, pitch, dist, fov} into the current framebuffer of w x h. */
    draw(cam, w, h, bg, xf) {
      const gl = this.gl;
      gl.viewport(0, 0, w, h);
      if (bg) gl.clearColor(bg[0] * bg[3], bg[1] * bg[3], bg[2] * bg[3], bg[3]); else gl.clearColor(0, 0, 0, 0);
      gl.clear(gl.COLOR_BUFFER_BIT);
      if (!this.n) return;
      const B = SplatView.basis(cam), X = this.xform(xf);
      this.sort(B, X);
      gl.useProgram(this.prog);
      gl.disable(gl.DEPTH_TEST);
      gl.enable(gl.BLEND); gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
      const f = (h / 2) / Math.tan(cam.fov * Math.PI / 360);
      gl.uniformMatrix3fv(this.u.uRot, false, new Float32Array([B.right[0], B.down[0], B.fwd[0], B.right[1], B.down[1], B.fwd[1], B.right[2], B.down[2], B.fwd[2]]));
      gl.uniform3fv(this.u.uEye, B.eye); gl.uniform2f(this.u.uFocal, f, f); gl.uniform2f(this.u.uSize, w, h); gl.uniform1f(this.u.uScale, 1);
      const m = X.m;                       // GLSL mat3 is column-major
      gl.uniformMatrix3fv(this.u.uM, false, new Float32Array([m[0][0], m[1][0], m[2][0], m[0][1], m[1][1], m[2][1], m[0][2], m[1][2], m[2][2]]));
      gl.uniform3fv(this.u.uPivot, X.pivot); gl.uniform3fv(this.u.uT, X.t);
      gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, this.tData); gl.uniform1i(this.u.uData, 0);
      gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, this.tCol); gl.uniform1i(this.u.uCol, 1);
      gl.bindVertexArray(this.vao);
      gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, this.n);
      gl.bindVertexArray(null);
    }
    /* A picture of w x h (2D canvas, straight alpha) from the camera. */
    snapshot(cam, w, h, bg, xf) {
      const gl = this.gl;
      const max = Math.min(gl.getParameter(gl.MAX_TEXTURE_SIZE), gl.getParameter(gl.MAX_RENDERBUFFER_SIZE), 4096);
      const k = Math.min(1, max / Math.max(w, h)); w = Math.round(w * k); h = Math.round(h * k);
      const t = gl.createTexture(); gl.bindTexture(gl.TEXTURE_2D, t);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
      const fb = gl.createFramebuffer(); gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, t, 0);
      this.draw(cam, w, h, bg, xf);
      const px = new Uint8Array(w * h * 4);
      gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, px);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null); gl.deleteFramebuffer(fb); gl.deleteTexture(t);
      const c = App.makeCanvas(w, h), x = c.getContext('2d'), im = x.createImageData(w, h);
      for (let y = 0; y < h; y++) {           // GL rows are bottom-up; colours are premultiplied
        const src = (h - 1 - y) * w * 4, dst = y * w * 4;
        for (let i = 0; i < w * 4; i += 4) {
          const a = px[src + i + 3];
          if (!a) continue;
          const m = 255 / a;
          im.data[dst + i] = Math.min(255, px[src + i] * m); im.data[dst + i + 1] = Math.min(255, px[src + i + 1] * m);
          im.data[dst + i + 2] = Math.min(255, px[src + i + 2] * m); im.data[dst + i + 3] = a;
        }
      }
      x.putImageData(im, 0, 0);
      return c;
    }
  }
  App.SplatView = SplatView;

  /* ================================================================ viewer state ======================== */
  let view = null, loadedKey = null, loading = null, dirty = true;
  const cache = new Map();                    // file -> ArrayBuffer (the last few)
  function camOf(v) {
    if (!v.cam) v.cam = { target: [0, 0, 0], yaw: v.front, pitch: 10, dist: 2.5 };
    v.cam.fov = v.fov;
    return v.cam;
  }
  function frame(v, keepAngles) {
    if (!view || !view.n) return;
    const c = camOf(v);
    const xf = xfOf(v);
    c.target = (view.pivot || view.center).map((x, i) => x + xf.t[i]);
    c.dist = view.radius * (xf.s || 1) / Math.sin(v.fov * Math.PI / 360) * 1.25;
    if (!keepAngles) { c.yaw = v.front; c.pitch = 10; }
    redraw();
  }
  const redraw = () => { dirty = true; };
  function bgOf(v) {
    if (v.transparent) return null;
    const h = v.bgColor.replace('#', '');
    return [parseInt(h.slice(0, 2), 16) / 255, parseInt(h.slice(2, 4), 16) / 255, parseInt(h.slice(4, 6), 16) / 255, 1];
  }
  function loop() {
    requestAnimationFrame(loop);
    if (!dirty || App.mode() !== 'view3d' || !view || !view.ok) return;
    const cv = $('#v3Canvas'), r = cv.getBoundingClientRect();
    if (!r.width || !r.height) return;
    const dpr = Math.min(2, window.devicePixelRatio || 1), w = Math.round(r.width * dpr), h = Math.round(r.height * dpr);
    if (cv.width !== w || cv.height !== h) { cv.width = w; cv.height = h; }
    dirty = false;
    const v = V();
    view.pivot = v.pivot || null;
    view.draw(camOf(v), w, h, bgOf(v), xfOf(v));
    hud();
  }
  function hud() {
    const v = V(), c = v && v.cam;
    const x = v && xfOf(v), moved = x && (x.s !== 1 || x.r.some(a => a) || x.t.some(a => a));
    $('#v3Hud').textContent = c && view && view.n ? `yaw ${Math.round(c.yaw)}° · pitch ${Math.round(c.pitch)}° · FOV ${Math.round(v.fov)}° · ${(view.n / 1000).toFixed(0)}k splats`
      + (moved ? ` · object: rotated ${x.r.map(a => Math.round(a) + '°').join(' / ')}, scale ${(+x.s).toFixed(2)}` : '')
      + (v.objMode ? ' · OBJECT MODE: drag = rotate, right-drag = move, wheel = scale' : '') : '';
  }
  async function ensureLoaded() {
    const v = V();
    if (!v || !v.splat || !v.splat.file) { if (view && view.n && loadedKey) { loadedKey = null; view.n = 0; redraw(); } showStage(); return; }
    const key = v.splat.file + '|' + (v.flip ? 1 : 0);
    if (loadedKey === key || loading === key) { if (view) view.setFlip(v.flip); showStage(); return; }
    loading = key;
    try {
      let buf = cache.get(v.splat.file);
      if (!buf) {
        const r = await fetch(App.fileUrl(v.splat.file));
        if (!r.ok) throw new Error(r.status === 404 ? 'The splat file was moved or deleted: ' + v.splat.file : 'HTTP ' + r.status);
        buf = await r.arrayBuffer();
        cache.set(v.splat.file, buf); if (cache.size > 3) cache.delete(cache.keys().next().value);
      }
      if (V() !== v) return;
      view.load(buf, v.flip);
      loadedKey = key;
      if (!v.cam) frame(v);
    } catch (e) { App.toast('3D View: ' + e.message, 6000); }
    finally { if (loading === key) loading = null; showStage(); redraw(); renderBlender(); }
  }

  /* ================================================================ panel ================================ */
  function S(k, val) { const v = V(); if (!v) return; v[k] = val; App.saveStateSoon(); }
  let cueTimer = 0, cueSeq = 0;
  function cueSoon() { clearTimeout(cueTimer); cueTimer = setTimeout(cue, 250); }
  async function cue() {
    const v = V(); if (!v) return;
    const seq = ++cueSeq;
    let r;
    try { r = await App.api('/api/view3d/cue', { image: v.src, description: v.desc, shape: v.shape }); } catch (e) { return; }
    if (seq !== cueSeq || V() !== v) return;
    const img = $('#v3Cue'), note = $('#v3CueNote');
    img.hidden = !r.image; if (r.image) img.src = r.image;
    const lab = r.shape ? (SHAPES[r.shape] || {}).label || r.shape : null;
    note.textContent = !r.shape
      ? (v.desc.trim() ? 'No shape word found – no hint. Try: round, tubular, ring, cubic, flat, or an object (head, headband, car, bottle …), or pick the shape.'
        : 'Describe the object, or pick a shape. Without one, TripoSplat guesses the volume from the picture alone.')
      : `Read as: ${lab}` + (r.word ? ` (from "${r.word}")` : '') + (+v.strength > 0 ? ` · strength ${(+v.strength).toFixed(2)}` : ' · strength 0 = off')
        + (v.src && !r.alpha ? ' · the picture has no transparency: the hint covers the whole rectangle until the background is removed' : '');
    note.classList.toggle('warn', !!(v.src && r.shape && !r.alpha));
  }
  let SHAPES = {};
  async function loadShapes() {
    try {
      const r = await App.api('/api/view3d/shapes');
      SHAPES = Object.fromEntries(r.shapes.map(s => [s.key, s]));
      const sel = $('#v3Shape'); sel.textContent = '';
      sel.append(App.el('option', { value: 'auto' }, 'Auto (from the description)'));
      // two groups: what the thing is (a person, a character, an animal …) and plain volumes (round, tubular …)
      for (const g of ['Subject', 'Volume']) {
        const og = App.el('optgroup', { label: g === 'Subject' ? 'What it is' : 'Volume' });
        for (const s of r.shapes.filter(x => (x.group || 'Volume') === g)) og.append(App.el('option', { value: s.key, title: s.tip }, s.label));
        if (og.children.length) sel.append(og);
      }
      if (V()) sel.value = V().shape;
    } catch (e) { /* server not ready */ }
  }
  function renderSrc() {
    const v = V();
    const img = $('#v3Src');
    img.hidden = !v.src; if (v.src) img.src = v.src;
    $('#v3SrcEmpty').hidden = !!v.src;
    $('#v3SrcName').textContent = v.src ? (v.srcName || 'picture') + (v.cutDone ? ' · background removed' : '') : '';
    $('#v3Uncut').disabled = !v.orig;
    $('#v3Cut').disabled = !v.src;
  }
  // TripoSplat or Idol: the tab's choice, else whichever is installed (Idol first)
  const engineOf = v => {
    const st = (App.models || {}).view3d, en = (st && st.engines) || {};
    if (v.engine && en[v.engine]) return v.engine;
    return en.idol && en.idol.ok ? 'idol' : (st && st.default) || 'triposplat';
  };
  function renderModels() {
    const st0 = (App.models || {}).view3d, box = $('#v3ModelList'), v = V();
    box.textContent = '';
    if (!st0) { box.append(App.el('div', { class: 'muted' }, 'ComfyUI not connected.')); return; }
    const eng = engineOf(v), es = (st0.engines || {})[eng] || {};
    const st = Object.assign({}, st0, { models: es.models || st0.models, missing: es.missing || st0.missing, ok: es.ok != null ? es.ok : st0.ok });
    const sel = $('#v3Engine');
    sel.value = eng;
    for (const o of sel.options) { const e = (st0.engines || {})[o.value]; o.textContent = (o.value === 'idol' ? 'Idol (TripoSplat fine-tune)' : 'TripoSplat') + (e && !e.ok ? ' – missing files' : ''); }
    box.append(App.el('div', { class: 'muted' }, (es.label || eng) + ':'));
    if (st.missing_nodes && st.missing_nodes.length) box.append(App.el('div', { class: 'warn' }, 'This ComfyUI has no TripoSplat nodes – update ComfyUI (Manager › Workflows › Update ComfyUI).'));
    for (const role of ['unet', 'dino', 'splat_vae', 'flux2_vae', 'birefnet']) {
      const f = (st.models || {})[role];
      box.append(App.el('div', { class: f ? 'mgrhave' : 'mgrmiss', title: f || 'Manager › Models › 3D View (TripoSplat)' }, (f ? '✓ ' : '✗ ') + ((st.labels || {})[role] || role) + (f ? ': ' + f.split(/[\\/]/).pop() : role === 'birefnet' ? ' (only for removing backgrounds)' : '')));
    }
    if (!st.ok && eng === 'idol') box.append(App.el('div', { class: 'muted' }, 'Idol\'s files: Manager › Models › 3D View, or tools\\get_idol_models.bat (downloads to G:\\AI_3\\idol and links them into ComfyUI).'));
    if (!st.guide) box.append(App.el('div', { class: 'warn' }, 'The shape hint needs UnstableAI\'s nodes in ComfyUI: Manager › Node packs › UnstableAI nodes (then restart ComfyUI).'));
    $('#v3ModelsSum').textContent = st.ok ? (st.guide ? '' : ' · shape hint off') : ' · missing';
    $('#v3ModelsSum').className = st.ok && st.guide ? 'muted' : 'warn';
  }
  function showStage() {
    const v = V(); if (!v) return;
    const has = !!(view && view.n && v.splat);
    $('#v3View').classList.toggle('has', has);
    $('#v3Empty').textContent = view && !view.ok ? 'This browser has no WebGL 2 – the 3D view cannot be shown.'
      : v.splat ? 'Loading the splat…' : v.src ? 'Press Generate to make the 3D splat (Ctrl+Enter).' : 'Choose a picture: drop it here or on the left panel, paste it (Ctrl+V), take a Canvas tab\'s box, or use Send Bbox / Layer To › 3D View in a Canvas tab.';
    $('#v3Snap').disabled = !has;
    $('#v3Export').hidden = !(v.splat && v.splat.export_file);
    const st = $('#v3Stage');
    st.classList.toggle('checker', !!v.transparent);
    st.style.background = v.transparent ? '' : v.bgColor;
  }
  App.renderV3 = function () {
    const v = V();
    if (App.mode() !== 'view3d' || !v) return;
    if (!view) {
      try { view = new SplatView($('#v3Canvas')); } catch (e) { console.error(e); view = { ok: false }; }
      if (view.ok) { initControls(); requestAnimationFrame(loop); }
    }
    renderSrc();
    for (const [id, k] of [['#v3Desc', 'desc'], ['#v3Steps', 'steps'], ['#v3Cfg', 'cfg'], ['#v3Seed', 'seed']]) if (document.activeElement !== $(id)) $(id).value = v[k];
    $('#v3Shape').value = v.shape; $('#v3Bg').value = v.bg; $('#v3Gauss').value = String(v.gaussians); $('#v3ExportFmt').value = v.exportFmt;
    $('#v3Random').checked = v.random; $('#v3Seed').disabled = v.random; $('#v3Live').checked = v.live;
    $('#v3Str').value = v.strength; $('#v3StrVal').textContent = (+v.strength).toFixed(2);
    $('#v3Fov').value = v.fov; $('#v3FovVal').textContent = Math.round(v.fov) + '°';
    $('#v3Transp').checked = v.transparent; $('#v3BgColor').value = v.bgColor; $('#v3BgColor').disabled = v.transparent; $('#v3Flip').checked = v.flip;
    $('#v3SnapSize').value = v.snapSize;
    renderModels(); renderSnaps(); renderResults(); cueSoon(); syncXf(); renderBlender();
    ensureLoaded(); showStage(); redraw();
  };

  /* ---------- picture in ---------- */
  App.v3SetSource = async function (src, name) {
    try { src = await App.toDataUrl(src); } catch (e) { App.toast(e.message); return; }
    const v = V(); if (!v) return;
    v.src = src; v.orig = null; v.cutDone = false; v.srcName = name || 'picture';
    App.saveStateSoon(); App.renderV3();
  };
  function fromCanvasBox() {
    const t = App.tabById(App.lastCanvasTab) || App.tabs.find(x => x.mode === 'canvas');
    if (!t) { App.toast('There is no Canvas tab.'); return; }
    const src = App.withTab(t.id, () => { const c = App.boxPicture(App.bbox); return c ? c.toDataURL('image/png') : null; });
    if (!src) { App.toast(`Nothing visible inside the box in "${t.name}".`); return; }
    App.v3SetSource(src, `${t.name} box`);
  }
  async function cutOut() {
    const v = V(), tabId = App.tabId;
    if (!v.src) return;
    const st = (App.models || {}).view3d || {};
    if (!st.bg_removal) { App.toast('Background removal needs BiRefNet: Manager › Models › 3D View (TripoSplat).', 6000); return; }
    $('#v3Cut').disabled = true; $('#v3Cut').textContent = 'Removing…';
    const restore = () => { $('#v3Cut').textContent = 'Remove background'; if (App.tabId === tabId) renderSrc(); };
    await App.startJob({ kind: 'view3d_cut', settings: App.settings, view3d: { image: v.src } }, {
      kind: 'view3d_cut', total: 1,
      onItem: async it => {
        const tv = App.docGet(tabId, 'v3'); if (!tv) return;
        tv.orig = tv.orig || tv.src; tv.src = await App.toDataUrl(it.src); tv.cutDone = true;
        App.saveStateSoon(); if (App.tabId === tabId) { renderSrc(); cueSoon(); }
      },
      onDone: restore,
    });
  }

  /* ---------- generate ---------- */
  App.buildV3Request = function () {
    const v = V();
    return { kind: 'view3d', settings: App.settings, view3d: {
      engine: engineOf(v), image: v.src, background: v.bg, description: v.desc, shape: v.shape, strength: +v.strength, seed: +v.seed, random_seed: v.random,
      steps: +v.steps, cfg: +v.cfg, gaussians: +v.gaussians, export: v.exportFmt === 'none' ? '' : v.exportFmt, live_preview: v.live } };
  };
  App.runV3 = async function () {
    const v = V(), tabId = App.tabId;
    if (!v.src) { App.showBox('#genError', 'Choose a picture first – drop it on the view, paste it, or take a Canvas tab\'s box.'); return; }
    const st0 = (App.models || {}).view3d, eng = engineOf(v), st = st0 && ((st0.engines || {})[eng] || st0);
    if (st && !st.ok) { App.showBox('#genError', `${eng === 'idol' ? 'Idol' : 'TripoSplat'} is not ready: ` + ((st0.missing_nodes || []).length ? 'update ComfyUI.' : 'missing ' + (st.missing || []).filter(m => m !== 'birefnet').map(m => st0.labels[m]).join(', ') + ' – Manager › Models › 3D View (TripoSplat / Idol)' + (eng === 'idol' ? ', or tools\\get_idol_models.bat.' : '.'))); return; }
    let meta = null;
    await App.startJob(App.buildV3Request(), {
      kind: 'view3d', total: 1,
      onUpdate: () => {
        const job = App.job;
        if (!job) return;
        if (job.last && job.last.splat) meta = job.last.splat;      // the finished run's file (in the last status)
        if (App.tabId !== tabId) return;
        const live = $('#v3LiveImg');
        if (job.previewImg && job.previewImg.src !== live.src) { live.src = job.previewImg.src; live.hidden = false; }
      },
      onDone: () => {
        const tv = App.docGet(tabId, 'v3');
        $('#v3LiveImg').hidden = true;
        if (tv && meta) {
          tv.splat = meta; tv.xf = XF0(); tv.pivot = null; tv.blend = null; tv.results.unshift({ file: meta.file, export_file: meta.export_file, seed: meta.seed, shape: meta.shape, engine: meta.engine, at: Date.now() });
          tv.results = tv.results.slice(0, 20);
          App.saveStateSoon();
          if (App.tabId === tabId) { const keep = !!tv.cam; ensureLoaded().then(() => { if (!keep) frame(tv); }); renderResults(); }
        }
      },
    });
  };

  function renderResults() {
    const v = V(), box = $('#v3Results'); box.textContent = '';
    $('#v3ResWrap').hidden = !v.results.length;
    v.results.forEach((r, i) => {
      const on = v.splat && v.splat.file === r.file;
      const b = App.el('button', { class: 'mini' + (on ? ' on' : ''), title: r.file + (r.shape ? '\nshape hint: ' + r.shape : '') }, `#${v.results.length - i} · ` + (r.shape === 'edited in Blender' ? 'Blender edit' : (r.engine === 'idol' ? 'Idol · ' : r.engine === 'triposplat' ? 'TripoSplat · ' : '') + `seed ${r.seed}`));
      b.addEventListener('click', () => { v.splat = { file: r.file, export_file: r.export_file, seed: r.seed, shape: r.shape }; v.pivot = r.pivot || null; v.blend = r.blend || null; if (r.xf) v.xf = JSON.parse(JSON.stringify(r.xf)); syncXf(); renderBlender(); App.saveStateSoon(); ensureLoaded(); renderResults(); showStage(); });
      box.append(b);
    });
  }

  /* ---------- orbit controls ---------- */
  function initControls() {
    const cv = $('#v3Canvas');
    let drag = null;
    cv.addEventListener('contextmenu', e => e.preventDefault());
    cv.addEventListener('pointerdown', e => {
      if (!view.n) return;
      cv.setPointerCapture(e.pointerId);
      const obj = V().objMode || e.ctrlKey;     // object mode (button / M), or Ctrl with the mouse: move the object itself
      drag = { x: e.clientX, y: e.clientY, btn: e.button === 0 && !e.shiftKey ? (obj ? 'turn' : 'orbit') : (obj ? 'move' : 'pan') };
    });
    cv.addEventListener('pointermove', e => {
      if (!drag) return;
      const v = V(), c = camOf(v), dx = e.clientX - drag.x, dy = e.clientY - drag.y;
      drag.x = e.clientX; drag.y = e.clientY;
      if (drag.btn === 'orbit') { c.yaw = ((c.yaw - dx * 0.4) % 360 + 540) % 360 - 180; c.pitch = App.clamp(c.pitch + dy * 0.4, -89, 89); }
      else if (drag.btn === 'turn') {         // turn the object: sideways about the up axis, up / down tilts it
        const x = xfOf(v);
        x.r[1] = wrap(x.r[1] + dx * 0.4); x.r[0] = wrap(x.r[0] + dy * 0.4); syncXfSoon();
      } else if (drag.btn === 'move') {       // move the object in the view's plane
        const x = xfOf(v), B = SplatView.basis(c), h = cv.getBoundingClientRect().height || 1;
        const k = 2 * c.dist * Math.tan(v.fov * Math.PI / 360) / h;
        for (let i = 0; i < 3; i++) x.t[i] += (B.right[i] * dx + B.down[i] * dy) * k;
        syncXfSoon();
      } else {
        const B = SplatView.basis(c), h = cv.getBoundingClientRect().height || 1;
        const k = 2 * c.dist * Math.tan(v.fov * Math.PI / 360) / h;
        for (let i = 0; i < 3; i++) c.target[i] -= (B.right[i] * dx + B.down[i] * dy) * k;
      }
      redraw();
    });
    const end = () => { if (drag) { drag = null; App.saveStateSoon(); } };
    cv.addEventListener('pointerup', end); cv.addEventListener('pointercancel', end);
    cv.addEventListener('wheel', e => {
      if (!view.n) return;
      e.preventDefault();
      const v = V();
      if (e.shiftKey || e.altKey) { setFov(App.clamp(v.fov + Math.sign(e.deltaY) * 2, 10, 110)); return; }
      if (v.objMode || e.ctrlKey) { const x = xfOf(v); x.s = App.clamp(x.s * Math.exp(-e.deltaY * 0.0012), 0.05, 20); syncXfSoon(); redraw(); App.saveStateSoon(); return; }
      const c = camOf(v); c.dist = App.clamp(c.dist * Math.exp(e.deltaY * 0.0012), 0.05, 100); redraw(); App.saveStateSoon();
    }, { passive: false });
    cv.addEventListener('dblclick', () => frame(V(), true));
    new ResizeObserver(redraw).observe(cv);
  }
  const wrap = a => ((a % 360) + 540) % 360 - 180;

  /* ---------- object transform panel (move / rotate / scale) ---------- */
  const XF_ROWS = [['t', 0, 'Move X'], ['t', 1, 'Move Y'], ['t', 2, 'Move Z'], ['r', 0, 'Tilt (X)'], ['r', 1, 'Turn (Y)'], ['r', 2, 'Roll (Z)'], ['s', null, 'Scale']];
  let xfTimer = 0;
  function syncXfSoon() { if (!xfTimer) xfTimer = setTimeout(() => { xfTimer = 0; syncXf(); }, 60); }
  function initXf() {
    const box = $('#v3XfBox');
    for (const [k, i, label] of XF_ROWS) {
      const val = App.el('span', { class: 'arval' }), r = App.el('input', { type: 'range' });
      const row = App.el('div', { class: 'v3slider', 'data-k': k, 'data-i': i == null ? '' : String(i) }, App.el('span', { class: 'arlab' }, label, val), r);
      r.addEventListener('input', () => {
        const x = xfOf(V());
        if (k === 's') x.s = +r.value; else x[k][i] = +r.value;
        syncXf(); redraw(); App.saveStateSoon();
      });
      r.addEventListener('dblclick', () => { const x = xfOf(V()); if (k === 's') x.s = 1; else x[k][i] = 0; syncXf(); redraw(); App.saveStateSoon(); });
      row._r = r; row._val = val;
      box.append(row);
    }
  }
  function syncXf() {
    const v = V(); if (!v || !$('#v3XfBox').children.length) return;
    const x = xfOf(v), R = view && view.radius ? view.radius : 1;
    for (const row of $('#v3XfBox').children) {
      const k = row.dataset.k, i = row.dataset.i === '' ? null : +row.dataset.i, r = row._r;
      const val = k === 's' ? x.s : x[k][i];
      if (k === 't') { r.min = -3 * R; r.max = 3 * R; r.step = R / 200; }
      else if (k === 'r') { r.min = -180; r.max = 180; r.step = 1; }
      else { r.min = 0.1; r.max = 4; r.step = 0.05; }
      if (document.activeElement !== r) r.value = val;
      row._val.textContent = k === 'r' ? Math.round(val) + '°' : k === 's' ? '×' + (+val).toFixed(2) : (val / R >= 0 ? '+' : '') + (val / R).toFixed(2);
    }
    $('#v3ObjMode').classList.toggle('on', !!v.objMode);
    $('#v3ObjModeBar').classList.toggle('on', !!v.objMode);
    $('#v3Canvas').classList.toggle('objmode', !!v.objMode);
    hud();
  }
  function setObjMode(on) { const v = V(); if (!v) return; v.objMode = on; App.saveStateSoon(); syncXf(); redraw(); }
  function turnBy(axis, deg) { const x = xfOf(V()); x.r[axis] = wrap(x.r[axis] + deg); syncXf(); redraw(); App.saveStateSoon(); }

  /* ---------- Blender: the splat as a plain .blend; saved in Blender -> read back here ---------- */
  let blInfo = null, blBusy = false;
  async function blenderInfo(force) {
    if (!blInfo || force) { try { blInfo = await App.api('/api/view3d/blender'); } catch (e) { blInfo = { path: '' }; } }
    return blInfo;
  }
  function renderBlender() {
    const v = V(); if (!v) return;
    const st = $('#v3BlStatus'), has = !!(v.splat && view && view.n);
    $('#v3BlSave').disabled = !has || blBusy;
    $('#v3BlOpen').disabled = !v.blend || blBusy;
    $('#v3BlImport').disabled = !v.blend || blBusy;
    $('#v3BlWatch').checked = v.blWatch !== false;
    const opt = $('#v3SnapSize option[value=blender]');
    opt.hidden = !v.blSize; if (v.blSize) opt.textContent = `Blender camera (${v.blSize[0]} × ${v.blSize[1]})`;
    blenderInfo().then(i => {
      $('#v3BlPath').placeholder = i.path || 'blender.exe – not found';
      if (document.activeElement !== $('#v3BlPath')) $('#v3BlPath').value = i.configured || '';
      $('#v3BlFound').textContent = i.path ? 'Blender: ' + i.path : 'Blender was not found – install it (blender.org) or set blender.exe below.';
      $('#v3BlFound').className = i.path ? 'muted v3blfound' : 'warn v3blfound';
    });
    if (blBusy) return;
    st.textContent = v.blend ? `Linked: ${v.blend.path.split(/[\\/]/).pop()}` + (v.blend.at ? ` · last read ${new Date(v.blend.at).toLocaleTimeString()}` : '')
      + (v.blWatch !== false ? ' · updates when you save it in Blender' : '') : 'Not linked to a Blender scene.';
  }
  function blStatus(t) { $('#v3BlStatus').textContent = t; }
  async function blExport() {
    const v = V(), tabId = App.tabId;
    if (!v.splat || !view || !view.n || blBusy) return;
    const pivot = (v.pivot || view.center).slice(), B = SplatView.basis(camOf(v));
    blBusy = true; renderBlender(); blStatus('Blender is writing the scene…');
    try {
      const r = await App.api('/api/view3d/blender/export', { splat: v.splat.file, flip: !!v.flip, center: pivot, xf: xfOf(v),
        cam: { eye: B.eye, right: B.right, down: B.down, fwd: B.fwd }, fov: v.fov, size: snapSize() });
      const tv = App.docGet(tabId, 'v3');
      tv.pivot = pivot; tv.blend = { path: r.blend, mtime: r.mtime, at: Date.now() };
      App.saveStateSoon();
      App.toast(`Saved ${r.blend.split(/[\\/]/).pop()} (${r.n} points) – opening Blender. Save there (Ctrl+S) and the 3D View follows.`, 6000);
      await App.api('/api/view3d/blender/open', { blend: r.blend });
    } catch (e) { App.toast(e.message, 8000); }
    blBusy = false; if (App.tabId === tabId) renderBlender();
  }
  async function blImport(tabId, quiet) {
    const v = App.docGet(tabId, 'v3');
    if (!v || !v.blend || blBusy) return;
    blBusy = true; if (App.tabId === tabId) { renderBlender(); blStatus('Reading the Blender scene…'); }
    try {
      const r = await App.api('/api/view3d/blender/import', { blend: v.blend.path, flip: !!v.flip, center: v.pivot });
      cache.delete(r.file); loadedKey = null;
      v.splat = Object.assign({}, v.splat || {}, { file: r.file, export_file: null, blender: true });
      v.pivot = r.center; v.xf = { t: r.xf.t, r: r.xf.r, s: r.xf.s };
      if (r.cam) {
        const C0 = r.center.map((x, i) => x + r.xf.t[i]), e = r.cam.eye, f = r.cam.fwd;
        const dist = Math.max(0.05, (C0[0] - e[0]) * f[0] + (C0[1] - e[1]) * f[1] + (C0[2] - e[2]) * f[2]);
        v.cam = { target: e.map((x, i) => x + f[i] * dist), yaw: r.cam.yaw, pitch: r.cam.pitch, dist, fov: r.fov };
        v.fov = r.fov;
      }
      if (r.size) v.blSize = r.size;
      v.blend.mtime = r.mtime; v.blend.at = Date.now();
      v.results.unshift({ file: r.file, seed: (v.splat && v.splat.seed) || '', shape: 'edited in Blender', pivot: r.center, xf: v.xf, blend: Object.assign({}, v.blend), at: Date.now() });
      v.results = v.results.slice(0, 20);
      App.saveStateSoon();
      if (App.tabId === tabId) { await ensureLoaded(); $('#v3Fov').value = v.fov; $('#v3FovVal').textContent = Math.round(v.fov) + '°'; syncXf(); renderResults(); redraw(); }
      if (!quiet || App.tabId !== tabId) App.toast(`Updated from Blender: ${r.n} points.`, 3000);
    } catch (e) { App.toast(e.message, 8000); }
    blBusy = false; if (App.tabId === tabId) renderBlender();
  }
  // saved in Blender -> read it back (every 3D View tab with a linked scene)
  setInterval(async () => {
    if (blBusy) return;
    for (const t of App.tabs.filter(t => t.mode === 'view3d')) {
      const v = App.docGet(t.id, 'v3');
      if (!v || !v.blend || v.blWatch === false) continue;
      try {
        const st = await App.api('/api/view3d/blender/stat?path=' + encodeURIComponent(v.blend.path));
        if (st.exists && st.mtime > (v.blend.mtime || 0) + 0.01) { await blImport(t.id, true); break; }
      } catch (e) { /* server busy */ }
    }
  }, 1500);

  function setFov(f) {
    const v = V(); if (!v) return;
    // keep what is framed about the same size: move the camera as the field of view changes
    const c = camOf(v), old = v.fov;
    c.dist *= Math.tan(old * Math.PI / 360) / Math.tan(f * Math.PI / 360);
    v.fov = f; c.fov = f;
    $('#v3Fov').value = f; $('#v3FovVal').textContent = Math.round(f) + '°';
    App.saveStateSoon(); redraw();
  }
  function viewAt(dy, pitch) {
    const v = V(); if (!view || !view.n) return;
    const c = camOf(v); c.yaw = ((v.front + dy) % 360 + 540) % 360 - 180; c.pitch = pitch; App.saveStateSoon(); redraw();
  }

  /* ---------- snapshots ---------- */
  function snapSize() {
    const v = V(), fixed = v.snapSize === 'blender' && v.blSize ? v.blSize : SNAP_SIZES[v.snapSize];
    if (fixed) return fixed;
    const r = $('#v3Canvas').getBoundingClientRect(), dpr = Math.min(2, window.devicePixelRatio || 1);
    return [Math.round(r.width * dpr), Math.round(r.height * dpr)];
  }
  function takeSnap() {
    const v = V(); if (!view || !view.n) return;
    const [w, h] = snapSize();
    view.pivot = v.pivot || null;
    const c = view.snapshot(camOf(v), w, h, bgOf(v), xfOf(v));
    redraw();
    const src = c.toDataURL('image/png');
    v.snaps.unshift({ src, w: c.width, h: c.height, cam: JSON.parse(JSON.stringify(v.cam)), xf: JSON.parse(JSON.stringify(xfOf(v))), fov: v.fov, at: Date.now() });
    v.snaps = v.snaps.slice(0, 16); v.selSnap = 0;
    App.saveStateSoon(); renderSnaps();
    copySnap(v.snaps[0], c, true);
    const f = $('#v3Stage'); f.classList.remove('flash'); void f.offsetWidth; f.classList.add('flash');
  }
  async function snapCanvas(s) { const im = await App.loadImage(s.src); const c = App.makeCanvas(im.naturalWidth, im.naturalHeight); c.getContext('2d').drawImage(im, 0, 0); return c; }
  async function copySnap(s, c, quiet) {
    c = c || await snapCanvas(s);
    App.clip = c;                          // Ctrl+V in a Canvas tab pastes it even if the system clipboard refuses
    let sys = false;
    try {
      const blob = await new Promise(r => c.toBlob(r, 'image/png'));
      await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
      sys = true;
    } catch (e) { /* not allowed here: the app's own clipboard still has it */ }
    App.toast(`Snapshot ${c.width} × ${c.height} ${quiet ? 'taken and ' : ''}copied – paste it (Ctrl+V) in a Canvas tab${sys ? ' or any other program' : ''}.`, 3500);
  }
  function snapMenu(s, x, y) {
    const go = where => async () => App.sendPicture(await snapCanvas(s), where, '3D snapshot');
    App.popMenu([
      { label: 'Copy to clipboard', run: () => copySnap(s) },
      { label: 'Add as layer to the Canvas tab', title: 'A new layer in the last Canvas tab you used', run: () => App.sendToCanvas(s.src, '3D snapshot', false, null) },
      { label: 'Add as reference to the Canvas tab', title: 'The References panel of the last Canvas tab you used', run: () => toRefs(s) },
      { label: 'Send To…', sub: [
        { label: 'New Canvas', run: go('canvas') },
        { label: 'New Edit Canvas (Qwen)', run: go('edit:qwen21') },
        { label: 'New Edit Canvas (Anima)', run: go('edit:anima') },
        { label: 'Upscale', run: go('upscale') },
        { label: 'Refine', run: go('restore') },
      ] },
      { label: 'Save to the outputs folder', run: () => saveSnap(s) },
      { label: 'Open full size', run: () => App.viewImage(s.src, `3D snapshot ${s.w} × ${s.h}`) },
      { label: 'Go back to this view', title: 'The camera and the object\'s pose of this snapshot', run: () => { const v = V(); v.cam = JSON.parse(JSON.stringify(s.cam)); if (s.xf) v.xf = JSON.parse(JSON.stringify(s.xf)); setFov(s.fov); syncXf(); redraw(); } },
      { label: 'Delete', run: () => { const v = V(); v.snaps.splice(v.snaps.indexOf(s), 1); App.saveStateSoon(); renderSnaps(); } },
    ], x, y);
  }
  function toRefs(s) {
    const t = App.tabById(App.lastCanvasTab) || App.tabs.find(x => x.mode === 'canvas');
    if (!t) { App.toast('There is no Canvas tab.'); return; }
    App.withTab(t.id, () => App.addRef(s.src));
    App.saveStateSoon();
    App.toast(`Added as a reference in "${t.name}".`, 2500);
  }
  async function saveSnap(s) {
    try { const r = await App.api('/api/save_layer', { image: s.src, name: '3D snapshot', meta: { tab: 'view3d', camera: s.cam, fov: s.fov, splat: (V().splat || {}).file } }); App.toast('Saved ' + r.file, 4000); }
    catch (e) { App.toast(e.message, 5000); }
  }
  function renderSnaps() {
    const v = V(), box = $('#v3Snaps'); box.textContent = '';
    box.hidden = !v.snaps.length;
    v.snaps.forEach((s, i) => {
      const t = App.el('div', { class: 'thumb v3snap checker' + (i === v.selSnap ? ' sel' : ''), title: `${s.w} × ${s.h} · click: copy · right-click: send / save · double-click: full size` });
      const im = App.el('img', { src: s.src, draggable: 'true' });
      t.append(im, App.el('span', { class: 'seed' }, `${s.w}×${s.h}`));
      t.addEventListener('click', () => { v.selSnap = i; renderSnaps(); copySnap(s); });
      t.addEventListener('dblclick', () => App.viewImage(s.src, `3D snapshot ${s.w} × ${s.h}`));
      t.addEventListener('contextmenu', e => { e.preventDefault(); v.selSnap = i; renderSnaps(); snapMenu(s, e.clientX, e.clientY); });
      box.append(t);
    });
  }

  /* ---------- init ---------- */
  App.initV3 = function () {
    loadShapes();
    initXf();
    $('#v3BlSave').addEventListener('click', blExport);
    $('#v3BlOpen').addEventListener('click', () => { const v = V(); if (v.blend) App.api('/api/view3d/blender/open', { blend: v.blend.path }).catch(e => App.toast(e.message, 6000)); });
    $('#v3BlImport').addEventListener('click', () => blImport(App.tabId));
    $('#v3BlWatch').addEventListener('change', e => { V().blWatch = e.target.checked; App.saveStateSoon(); renderBlender(); });
    $('#v3BlUnlink').addEventListener('click', () => { const v = V(); v.blend = null; App.saveStateSoon(); renderBlender(); });
    $('#v3BlSetPath').addEventListener('click', async () => {
      try { blInfo = Object.assign(await App.api('/api/view3d/blender/path', { path: $('#v3BlPath').value }), { configured: $('#v3BlPath').value }); renderBlender(); App.toast(blInfo.path ? 'Blender: ' + blInfo.path : 'Blender not found.', 3000); }
      catch (e) { App.toast(e.message, 5000); }
    });
    $('#v3ObjMode').addEventListener('click', () => setObjMode(!V().objMode));
    $('#v3ObjModeBar').addEventListener('click', () => setObjMode(!V().objMode));
    $('#v3XfReset').addEventListener('click', () => { const v = V(); v.xf = XF0(); syncXf(); redraw(); App.saveStateSoon(); });
    for (const b of $$('#v3XfTurns [data-ax]')) b.addEventListener('click', () => turnBy(+b.dataset.ax, +b.dataset.deg));
    const on = (id, ev, fn) => $(id).addEventListener(ev, fn);
    on('#v3Choose', 'click', () => $('#v3File').click());
    on('#v3SrcBox', 'click', () => $('#v3File').click());
    on('#v3File', 'change', async e => { const f = e.target.files[0]; e.target.value = ''; if (f) App.v3SetSource(await App.readFile(f), f.name.replace(/\.[^.]+$/, '')); });
    on('#v3FromBox', 'click', fromCanvasBox);
    on('#v3Cut', 'click', cutOut);
    on('#v3Uncut', 'click', () => { const v = V(); if (v.orig) { v.src = v.orig; v.orig = null; v.cutDone = false; App.saveStateSoon(); renderSrc(); cueSoon(); } });
    on('#v3Bg', 'change', e => S('bg', e.target.value));
    on('#v3Desc', 'input', e => { S('desc', e.target.value); cueSoon(); });
    on('#v3Shape', 'change', e => { S('shape', e.target.value); cueSoon(); });
    on('#v3Str', 'input', e => { S('strength', +e.target.value); $('#v3StrVal').textContent = (+e.target.value).toFixed(2); cueSoon(); });
    on('#v3Seed', 'input', e => S('seed', Math.max(0, Math.round(+e.target.value || 0))));
    on('#v3Random', 'change', e => { S('random', e.target.checked); $('#v3Seed').disabled = e.target.checked; });
    on('#v3Steps', 'input', e => S('steps', App.clamp(Math.round(+e.target.value || 20), 1, 100)));
    on('#v3Cfg', 'input', e => S('cfg', App.clamp(+e.target.value || 3, 1, 15)));
    on('#v3Gauss', 'change', e => S('gaussians', +e.target.value));
    on('#v3Engine', 'change', e => { S('engine', e.target.value); renderModels(); });
    on('#v3ExportFmt', 'change', e => S('exportFmt', e.target.value));
    on('#v3Live', 'change', e => S('live', e.target.checked));
    on('#v3Fov', 'input', e => setFov(+e.target.value));
    on('#v3Transp', 'change', e => { S('transparent', e.target.checked); $('#v3BgColor').disabled = e.target.checked; showStage(); redraw(); });
    on('#v3BgColor', 'input', e => { S('bgColor', e.target.value); showStage(); redraw(); });
    on('#v3Flip', 'change', e => { S('flip', e.target.checked); if (view && view.raw) { view.setFlip(e.target.checked); loadedKey = (V().splat || {}).file + '|' + (e.target.checked ? 1 : 0); frame(V(), true); } });
    on('#v3SnapSize', 'change', e => S('snapSize', e.target.value));
    on('#v3Snap', 'click', takeSnap);
    on('#v3Frame', 'click', () => frame(V(), true));
    on('#v3SetFront', 'click', () => { const v = V(); if (v.cam) { v.front = Math.round(v.cam.yaw); App.saveStateSoon(); App.toast(`Front = yaw ${v.front}°: the view buttons turn around it.`, 2500); } });
    for (const b of $$('#v3Views [data-yaw]')) b.addEventListener('click', () => viewAt(+b.dataset.yaw, +b.dataset.pitch));
    on('#v3Export', 'click', () => { const s = V().splat; if (s && s.export_file) App.api('/api/open_outputs', { select: s.export_file }).catch(e => App.toast(e.message)); });
    on('#v3Models', 'toggle', renderModels);
    on('#v3OpenMgr', 'click', () => App.openManager && App.openManager({ tab: 'models' }));
    // drop / paste a picture
    for (const el of [$('#v3View'), $('#v3Panel')]) {
      el.addEventListener('dragover', e => e.preventDefault());
      el.addEventListener('drop', async e => {
        const f = Array.from(e.dataTransfer.files).find(x => x.type.startsWith('image/'));
        if (!f) return;
        e.preventDefault(); e.stopPropagation();
        App.v3SetSource(await App.readFile(f), f.name.replace(/\.[^.]+$/, ''));
      });
    }
    window.addEventListener('paste', async e => {
      if (App.mode() !== 'view3d' || /^(INPUT|TEXTAREA)$/.test(document.activeElement.tagName)) return;
      const it = Array.from((e.clipboardData && e.clipboardData.items) || []).find(x => x.type.startsWith('image/'));
      if (it) { e.preventDefault(); App.v3SetSource(await App.readFile(it.getAsFile()), 'pasted'); }
      else if (App.clip) App.v3SetSource(App.clip.toDataURL('image/png'), 'copied');
    });
    window.addEventListener('keydown', e => {
      if (App.mode() !== 'view3d' || /^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement.tagName) || e.ctrlKey || e.altKey || e.metaKey) return;
      const k = e.key.toLowerCase();
      if (k === 'p' || k === 's') { e.preventDefault(); takeSnap(); }
      else if (k === 'f') { e.preventDefault(); frame(V(), true); }
      else if (k === 'm') setObjMode(!V().objMode);
      else if (k === '1') viewAt(0, 10); else if (k === '3') viewAt(90, 10); else if (k === '7') viewAt(0, 89);
    });
  };
})();
