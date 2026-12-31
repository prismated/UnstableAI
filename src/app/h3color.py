"""Colours of MiniMax H3 edits (References > Keep the original's colours).

The model gives the picture back with a shift. Measured on edits of one picture (Lab units): the fast model makes shadows
1.5 to 4.5 darker, middle tones about 0.8, and skin and hair about 2 degrees yellower and 6 % more colourful; the full model
only darkens the deepest shadows a little and makes skin slightly paler.
  before(): the opposite of that is done to the picture the model gets.
  after():  what is still different is measured where the edit changed nothing (the wall behind a turned person), and on the
            skin-like colours of the whole picture, and taken out of the result. Deliberate changes stay: they are not
            measured, and colours whose amount or hue changed a lot are left alone.
  keep():   (part of after) averages do not bring back what is local: the texture of a wall, the tint of a soft shadow, the
            vignette. H3 redraws those a little differently even where nothing was asked for. Such parts lie exactly where they
            were, so the original's own pixels go back there; around them the leftover difference is evened out softly."""
import numpy as np
from PIL import Image, ImageFilter

# lightness of the shift by lightness (0-100), hue of skin (degrees), its chroma (times); a, b: cast
PROFILE = {
    "fast": {"at": (0, 5, 15, 25, 35, 45, 55, 65, 80, 100), "dl": (-0.8, -1.5, -2.4, -1.9, -1.1, -0.8, -0.7, -0.3, 0, 0), "hue": 2.1, "chroma": 1.058},
    "full": {"at": (0, 5, 15, 25, 100), "dl": (-0.5, -0.8, -0.9, 0, 0), "hue": 0.0, "chroma": 0.97},      # (one edit measured: kept small)
}


def _lab(img):
    from .generate import _srgb_to_lab
    return _srgb_to_lab(np.asarray(img.convert("RGB"), np.float32) / 255.0).astype(np.float32)


def _img(lab):
    from .generate import _lab_to_srgb
    return Image.fromarray((np.clip(_lab_to_srgb(lab), 0, 1) * 255.0 + 0.5).astype(np.uint8), "RGB")


def _skin(lab):
    """How much a pixel is a skin / hair colour, 0..1: orange hues, neither grey nor very dark or white."""
    c, h = np.hypot(lab[..., 1], lab[..., 2]), np.degrees(np.arctan2(lab[..., 2], lab[..., 1]))
    ramp = lambda v, a, b: np.clip((v - a) / (b - a), 0, 1)  # noqa: E731
    return ramp(c, 16, 24) * ramp(h, 15, 28) * ramp(-h, -80, -68) * ramp(lab[..., 0], 12, 25)


def _turn(lab, w, hue, chroma):
    """Rotate the hue (degrees) and scale the chroma where w is."""
    t, k = np.radians(hue * w), 1 + (chroma - 1) * w
    a, b = lab[..., 1].copy(), lab[..., 2].copy()
    lab[..., 1], lab[..., 2] = (a * np.cos(t) - b * np.sin(t)) * k, (a * np.sin(t) + b * np.cos(t)) * k


def before(img, kind, amount=1.0):
    p = PROFILE.get(kind) or PROFILE["fast"]
    lab = _lab(img)
    w = _skin(lab)
    _turn(lab, w, -p["hue"] * amount, 1 + (1 / p["chroma"] - 1) * amount)
    lab[..., 0] = np.clip(lab[..., 0] - np.interp(lab[..., 0], p["at"], p["dl"]) * amount, 0, 100)
    return _img(lab)


def _blur(img, r):
    return img.convert("RGB").filter(ImageFilter.GaussianBlur(r))


def _f(a, r):
    """Box blur of a float picture, twice (Pillow blurs 8-bit pictures only)."""
    for axis in (0, 1, 0, 1):
        p = np.pad(a, [(r + 1, r) if i == axis else (0, 0) for i in (0, 1)], mode="edge").cumsum(axis, dtype=np.float64)
        n = a.shape[axis]
        a = ((p.take(range(2 * r + 1, 2 * r + 1 + n), axis) - p.take(range(n), axis)) / (2 * r + 1)).astype(np.float32)
    return a


def _grow(a, r, f=np.maximum):
    """The largest (np.minimum: smallest) value within r pixels."""
    for ax in (0, 1):
        got, out = 0, a
        while got < r:                                      # doubling steps: a few passes whatever the radius
            n = min(r - got, max(1, got))
            p = np.pad(out, [(n, n) if i == ax else (0, 0) for i in (0, 1)], mode="edge")
            lo, hi = [(slice(None),) * ax + (q,) for q in (slice(0, -2 * n), slice(2 * n, None))]
            out, got = f(out, f(p[lo], p[hi])), got + n
        a = out
    return a


def unchanged(A, B):
    """Where B shows the same as A (Lab, same size), 0..1: big, calm areas only, with soft edges."""
    d = np.stack([_f(A[..., i] - B[..., i], 1) for i in range(3)], -1)
    ramp = lambda v, a, b: np.clip((b - v) / (b - a), 0, 1)  # noqa: E731   1 below a, 0 above b
    w = ramp(np.abs(d[..., 0]), 2.5, 5.5) * ramp(np.hypot(d[..., 1], d[..., 2]), 2.5, 5.5)
    # single pixels over the limit (an edge half a pixel off) do not count, what is wider does
    w = np.asarray(Image.fromarray((w * 255).astype(np.uint8)).filter(ImageFilter.MedianFilter(5)), np.float32) / 255
    w = _grow(w, 16, np.minimum)                                      # 16 px away from what changed; small islands go
    big = _grow(_grow(w, 16, np.minimum), 20)
    return np.clip(_f(np.minimum(w, big), 5), 0, 1)


def keep(full, orig, amount=1.0):
    """full: corrected result (Lab, changed in place); orig: Lab of the original in the same size. -> share of it put back"""
    w = unchanged(orig, full)
    if w.mean() < 0.02:
        return 0.0
    # the leftover difference, spread softly from the unchanged parts to their surroundings (vignette next to the figure)
    r = max(8, round(max(w.shape) / 40))
    ws = _f(w, r)
    near = np.clip(ws * 3, 0, 1) * amount
    for i, lim in enumerate((3, 2, 2)):
        d = np.clip(_f((orig[..., i] - full[..., i]) * w, r) / np.maximum(ws, 1e-3), -lim, lim)
        full[..., i] += d * near
    full += (orig - full) * (w * amount)[..., None]
    return float(w.mean())


def _hc(lab):
    return np.degrees(np.arctan2(lab[..., 2], lab[..., 1])), np.hypot(lab[..., 1], lab[..., 2])


def _not_background(lab, still, free):
    """0 for colours that belong to the unchanged part, 1 for colours of the changed one."""
    if still.sum() < 500:
        return np.ones(lab.shape[:2], np.float32)
    key = lambda i, step, n: np.clip((lab[..., i] / step + (0 if i == 0 else n / 2)).astype(np.int32), 0, n - 1)  # noqa: E731
    k = (key(0, 5, 20) * 40 + key(1, 2.5, 40)) * 40 + key(2, 2.5, 40)
    def share(m):
        h = np.bincount(k[m], minlength=32000).reshape(20, 40, 40).astype(np.float32) / m.sum()
        for ax in (0, 1, 2):
            h = h + np.roll(h, 1, ax) + np.roll(h, -1, ax)
        return h.ravel()
    bg, fg = share(still), share(free)
    return np.clip(1.5 - 2 * bg / np.maximum(bg + fg, 1e-9), 0, 1)[k].astype(np.float32)


def _warm(A, B, full, fa, fb, where):
    """Skin and hair, the pale parts too: colourfulness, lightness and hue follow the original's from weak to strong."""
    ramp = lambda v, a, b: np.clip((v - a) / (b - a), 0, 1)  # noqa: E731

    def weight(lab):
        h, c = _hc(lab)
        return ramp(c, 5, 10) * ramp(h, 12, 28) * ramp(-h, -88, -76) * ramp(lab[..., 0], 14, 28)
    qa, qb = fa & (weight(A) > 0.6), fb & (weight(B) > 0.6)
    na, nb = qa.mean(), qb.mean()
    if min(na, nb) < 0.01 or not 0.6 < nb / na < 1.67:
        return []
    (ha, ca), (hb, cb) = [(h[q], c[q]) for (h, c), q in ((_hc(A), qa), (_hc(B), qb))]
    if abs(np.median(ha) - np.median(hb)) > 8 or not 0.75 < np.median(cb) / np.median(ca) < 1.33:
        return []                                           # another skin or hair colour: asked for
    at = (5, 15, 30, 50, 70, 85, 95)
    pa, pb = np.percentile(ca, at), np.percentile(cb, at)
    gain = np.clip(pa / pb, 0.87, 1.15)
    # hue: the same share of the pixels, from weak to strong colours
    ea, eb = np.percentile(ca, (0, 25, 50, 75, 100)), np.percentile(cb, (0, 25, 50, 75, 100))
    turn = [np.clip(np.median(ha[(ca >= ea[i]) & (ca <= ea[i + 1])]) - np.median(hb[(cb >= eb[i]) & (cb <= eb[i + 1])]), -3, 3) for i in range(4)]
    mid = [(eb[i] + eb[i + 1]) / 2 for i in range(4)]
    # lightness: another pose is lit differently, so only part of the difference
    la, lb = np.percentile(A[..., 0][qa], at), np.percentile(B[..., 0][qb], at)
    lift = np.clip(la - lb, -3, 3) * 0.5
    w = weight(full) * where
    _, c = _hc(full)
    k, t, dl = np.interp(c, pb, gain), np.interp(c, mid, turn), np.interp(full[..., 0], lb, lift)
    _turn(full, w, t, k)
    full[..., 0] += dl * w
    return [f"skin hue {max(map(abs, turn)):.1f}, colour {np.abs(gain - 1).max() * 100:.0f} %, lightness {np.abs(lift).max():.1f}"]


def _accents(A, B, full, free, where):
    """Eyes, ribbons ...: a colour there is about as much of in both gets the original's hue and colourfulness."""
    (ha, ca), (hb, cb), (hf, cf) = _hc(A), _hc(B), _hc(full)
    said = []
    for name, lo, hi in (("pink / red", -35, 14), ("green", 92, 150), ("cyan / blue", 150, 290), ("violet", 290, 325)):
        inside = lambda h, c, lab, m: ((h - lo) % 360 < hi - lo) & (c > m) & (lab[..., 0] > 18)  # noqa: E731,B023
        qa, qb = free & inside(ha, ca, A, 9), free & inside(hb, cb, B, 9)
        na, nb = qa.sum(), qb.sum()
        if min(na, nb) < 40 or not 0.33 < nb / na < 3:
            continue
        dh, k = np.median((ha[qa] - lo) % 360) - np.median((hb[qb] - lo) % 360), np.median(ca[qa]) / np.median(cb[qb])
        if abs(dh) > 32 or not 0.65 < k < 1.55:
            continue
        x = (hf - lo) % 360
        w = np.clip(np.minimum(x, hi - lo - x) / 6, 0, 1) * (x < hi - lo) * np.clip((cf - 6) / 6, 0, 1)
        _turn(full, (w * where).astype(np.float32), dh, k)
        said.append(f"{name} {(k - 1) * 100:+.0f} %")
    return said


def after(img, orig, amount=1.0, back=True):
    """-> (corrected picture, what was done) or (img, None) when there is nothing to measure against."""
    size = img.size
    k = min(1.0, 1024 / max(size))
    small = (max(8, round(size[0] * k)), max(8, round(size[1] * k)))
    o, r = orig.convert("RGB").resize(small, Image.LANCZOS), img.convert("RGB").resize(small, Image.LANCZOS)
    A, B, full, said = _lab(_blur(o, 4)), _lab(_blur(r, 4)), _lab(img), []
    # 1. tone and cast, by lightness, where nothing changed
    d = A - B
    same = (np.abs(d[..., 0]) < 9) & (np.hypot(d[..., 1], d[..., 2]) < 6)
    m = Image.fromarray((same * 255).astype(np.uint8)).filter(ImageFilter.MinFilter(9))       # away from the edges of what changed
    same = (np.asarray(m) > 0) & (_skin(A) < 0.3) & (_skin(B) < 0.3)
    if same.mean() >= 0.08:
        at, val, lb = [], [], B[..., 0][same]
        for lo in range(0, 100, 8):
            q = (lb >= lo) & (lb < lo + 8)
            if q.sum() >= max(300, same.size * 0.012):
                at.append(float(lb[q].mean()))
                val.append(np.median(d[same][q], axis=0))
        if at:
            val = np.clip(np.array(val), (-8, -4, -4), (8, 4, 4))
            fix = lambda L: np.stack([np.interp(L, at, val[:, i]) for i in range(3)], -1).astype(np.float32) * amount  # noqa: E731
            B, full = B + fix(B[..., 0]), full + fix(full[..., 0])
            said.append(f"tone {np.abs(val[:, 0]).max():.1f}")
    # 2. colours of what did change (a turned person): skin from pale to strong, then the other colours one by one
    if said:
        A, B = _lab(_blur(o, 1.5)), _lab(_blur(r, 1.5))
        B += fix(B[..., 0])
        still = unchanged(A, B)
        free = still < 0.05
        if free.mean() > 0.01:
            # the wall behind is beige too: its colours, and the places where it stayed, are not skin
            own = _not_background(B, still > 0.95, free)
            fa, fb = free & (_not_background(A, still > 0.95, free) > 0.5), free & (own > 0.5)
            where = _f(np.minimum(own, 1 - still), 2)
            if small != size:
                where = np.asarray(Image.fromarray((np.clip(where, 0, 1) * 255).astype(np.uint8)).resize(size, Image.BILINEAR), np.float32) / 255
            where = where * amount
            said += _warm(A, B, full, fa, fb, where) + _accents(A, B, full, free, where)
    if not said:
        return img, None
    if back:
        o = orig.convert("RGB")
        got = keep(full, _lab(o if o.size == size else o.resize(size, Image.LANCZOS)), amount)
        if got:
            said.append(f"{got * 100:.0f} % put back from the original")
    full[..., 0] = np.clip(full[..., 0], 0, 100)
    out = _img(full)
    if img.mode == "RGBA":
        out.putalpha(img.getchannel("A"))
    return out, "corrected: " + ", ".join(said) + " (Lab units)"
