"""Minimal, dependency-free PSD reader/writer (8/16-bit RGB or grayscale).

Writer: layered RGB PSD, one pixel layer per app layer, readable by Photoshop,
Krita, Clip Studio, Affinity, GIMP and psd-tools.
Reader: pixel layers with raw / RLE / ZIP channel data and blend modes, groups
flattened into their children (visibility and opacity inherited). Layer masks are
read and written as masks; group and vector masks, adjustment layers and layer
effects are ignored. The writer's merged preview
image is composited with normal blending.
"""
import struct
import zlib

import numpy as np
from PIL import Image, ImageChops


class PSDError(Exception):
    pass


BLEND_TO_PSD = {
    "normal": b"norm", "multiply": b"mul ", "screen": b"scrn", "overlay": b"over", "darken": b"dark",
    "lighten": b"lite", "color-dodge": b"div ", "color-burn": b"idiv", "hard-light": b"hLit",
    "soft-light": b"sLit", "difference": b"diff", "exclusion": b"smud", "hue": b"hue ",
    "saturation": b"sat ", "color": b"colr", "luminosity": b"lum ",
}
BLEND_FROM_PSD = {v: k for k, v in BLEND_TO_PSD.items()}


# ---------------------------------------------------------------- writing
def _pascal(name, pad=4):
    b = name.encode("ascii", "replace")[:255]
    data = bytes([len(b)]) + b
    while len(data) % pad:
        data += b"\0"
    return data


def _luni(name):
    payload = struct.pack(">I", len(name.encode("utf-16-be")) // 2) + name.encode("utf-16-be")
    while len(payload) % 4:
        payload += b"\0"
    return b"8BIM" + b"luni" + struct.pack(">I", len(payload)) + payload


def _section_record(name, kind):
    """Group header (kind 1, open folder, pass-through) or the group's bottom marker (kind 3)."""
    body = struct.pack(">I", kind) + (b"8BIMpass" if kind in (1, 2) else b"")
    extra = struct.pack(">I", 0) + struct.pack(">I", 0) + _pascal(name) + _luni(name)
    extra += b"8BIMlsct" + struct.pack(">I", len(body)) + body
    rec = struct.pack(">iiii", 0, 0, 0, 0) + struct.pack(">H", 4)
    for cid in (-1, 0, 1, 2):
        rec += struct.pack(">hI", cid, 2)
    rec += b"8BIMnorm" + bytes([255, 0, 0x08, 0])
    rec += struct.pack(">I", len(extra)) + extra
    return rec, b"\0\0" * 4


def _blend_over(flat, tmp, mode):
    """Merged preview: normal, screen and multiply; other modes fall back to normal."""
    if mode not in ("screen", "multiply"):
        return Image.alpha_composite(flat, tmp)
    b = np.asarray(flat, np.float32) / 255.0
    t = np.asarray(tmp, np.float32) / 255.0
    a = t[..., 3:4]
    mixed = 1 - (1 - b[..., :3]) * (1 - t[..., :3]) if mode == "screen" else b[..., :3] * t[..., :3]
    out = b.copy()
    out[..., :3] = b[..., :3] * (1 - a) + mixed * a
    return Image.fromarray((out * 255 + 0.5).clip(0, 255).astype(np.uint8), "RGBA")


def write_psd(fp, width, height, layers):
    """layers: bottom -> top, dicts with name, image (RGBA PIL, document sized or
    with left/top offsets), visible, opacity (0..1), blend, and optional "group": a group name, or a list of
    names from the outside in (nested groups), and optional "mask": {"image": grey PIL picture (white = visible),
    "left", "top", "outside": 0 or 255, "off", "unlinked"}. Consecutive layers with the same group are put into one group."""
    records, channel_data = [], []
    flat = Image.new("RGBA", (width, height), (255, 255, 255, 255))
    cur_group = []

    def switch_group(new):
        nonlocal cur_group
        new = [str(x) for x in ([new] if isinstance(new, str) else new or []) if x]
        k = 0
        while k < min(len(new), len(cur_group)) and new[k] == cur_group[k]:
            k += 1
        for name in reversed(cur_group[k:]):       # close: the header sits above its children
            r, d = _section_record(name, 1)
            records.append(r); channel_data.append(d)
        for _ in new[k:]:                          # open: the bottom marker sits below them
            r, d = _section_record("</Layer group>", 3)
            records.append(r); channel_data.append(d)
        cur_group = new

    for L in layers:
        switch_group(L.get("group") or None)
        img = L["image"].convert("RGBA")
        ox, oy = int(L.get("left", 0)), int(L.get("top", 0))
        box = img.getchannel("A").getbbox()
        if box:
            crop = img.crop(box)
            left, top = ox + box[0], oy + box[1]
            arr = np.asarray(crop)
            h, w = arr.shape[:2]
            chans = [(-1, arr[..., 3]), (0, arr[..., 0]), (1, arr[..., 1]), (2, arr[..., 2])]
            datas = [b"\0\0" + np.ascontiguousarray(c).tobytes() for _, c in chans]
        else:
            left = top = w = h = 0
            chans = [(-1, None), (0, None), (1, None), (2, None)]
            datas = [b"\0\0"] * 4
        opacity = max(0, min(255, int(round(float(L.get("opacity", 1.0)) * 255))))
        visible = bool(L.get("visible", True))
        mask, mask_data = L.get("mask"), struct.pack(">I", 0)
        if mask:
            g = np.ascontiguousarray(np.asarray(mask["image"].convert("L")))
            mt, ml, mh, mw = int(mask.get("top", 0)), int(mask.get("left", 0)), g.shape[0], g.shape[1]
            outside = 255 if int(mask.get("outside", 255)) >= 128 else 0
            flags = (1 if mask.get("unlinked") else 0) | (2 if mask.get("off") else 0)
            mask_data = struct.pack(">Iiiii", 20, mt, ml, mt + mh, ml + mw) + bytes([outside, flags, 0, 0])
            chans.append((-2, g))
            datas.append(b"\0\0" + g.tobytes())
        if visible and box:
            tmp = Image.new("RGBA", (width, height), (0, 0, 0, 0))
            tmp.paste(crop, (left, top))
            if mask and not mask.get("off"):
                seen = Image.new("L", (width, height), outside)
                seen.paste(Image.fromarray(g, "L"), (ml, mt))
                tmp.putalpha(ImageChops.multiply(tmp.getchannel("A"), seen))
            if opacity < 255:
                tmp.putalpha(tmp.getchannel("A").point(lambda v: v * opacity // 255))
            flat = _blend_over(flat, tmp, L.get("blend") or "normal")
        name = str(L.get("name", "Layer"))
        extra = mask_data + struct.pack(">I", 0) + _pascal(name) + _luni(name)
        rec = struct.pack(">iiii", top, left, top + h, left + w) + struct.pack(">H", len(chans))
        for (cid, _), d in zip(chans, datas):
            rec += struct.pack(">hI", cid, len(d))
        rec += b"8BIM" + BLEND_TO_PSD.get(L.get("blend") or "normal", b"norm") + bytes([opacity, 0, 0 if visible else 2, 0])
        rec += struct.pack(">I", len(extra)) + extra
        records.append(rec)
        channel_data.append(b"".join(datas))
    switch_group(None)
    layer_info = struct.pack(">h", len(records)) + b"".join(records) + b"".join(channel_data)
    if len(layer_info) % 2:
        layer_info += b"\0"
    lmi = struct.pack(">I", len(layer_info)) + layer_info + struct.pack(">I", 0)
    comp = np.asarray(flat.convert("RGB"))
    fp.write(b"8BPS" + struct.pack(">H", 1) + b"\0" * 6 + struct.pack(">HIIHH", 3, height, width, 8, 3))
    fp.write(struct.pack(">I", 0))            # colour mode data
    fp.write(struct.pack(">I", 0))            # image resources
    fp.write(struct.pack(">I", len(lmi)) + lmi)
    fp.write(struct.pack(">H", 0))            # merged image, raw
    for c in range(3):
        fp.write(np.ascontiguousarray(comp[..., c]).tobytes())


# ---------------------------------------------------------------- reading
class _R:
    def __init__(self, data):
        self.d, self.o = data, 0

    def read(self, n):
        b = self.d[self.o:self.o + n]
        if len(b) < n:
            raise PSDError("Unexpected end of PSD file")
        self.o += n
        return b

    def skip_block(self):
        n = struct.unpack(">I", self.read(4))[0]
        self.o += n

    def u(self, fmt):
        return struct.unpack(">" + fmt, self.read(struct.calcsize(">" + fmt)))


def _unpackbits(data, expected):
    out, i, n = bytearray(), 0, len(data)
    while i < n and len(out) < expected:
        h = data[i]
        i += 1
        if h < 128:
            out += data[i:i + h + 1]
            i += h + 1
        elif h > 128:
            out += data[i:i + 1] * (257 - h)
            i += 1
    if len(out) < expected:
        out += b"\0" * (expected - len(out))
    return bytes(out[:expected])


def _decode(comp, data, w, h, depth):
    """Channel bytes -> uint8 HxW array."""
    if w == 0 or h == 0:
        return np.zeros((h, w), np.uint8)
    bps = depth // 8
    n = w * h * bps
    if comp == 0:
        raw = data[:n]
    elif comp == 1:
        raw = _unpackbits(data[h * 2:], n)
    elif comp in (2, 3):
        raw = zlib.decompress(data)
    else:
        raise PSDError(f"Unsupported PSD compression {comp}")
    if len(raw) < n:
        raw = raw + b"\0" * (n - len(raw))
    if depth == 8:
        a = np.frombuffer(raw, np.uint8, n).reshape(h, w)
        if comp == 3:
            a = np.cumsum(a, axis=1, dtype=np.uint8)
        return a
    if depth == 16:
        a = np.frombuffer(raw, ">u2", w * h).reshape(h, w)
        if comp == 3:
            a = np.cumsum(a, axis=1, dtype=np.uint16)
        return (a >> 8).astype(np.uint8)
    raise PSDError("32-bit PSD files are not supported; convert to 8 or 16 bit.")


def _parse_layer_info(r, end, depth, mode):
    count = abs(r.u("h")[0])
    recs = []
    for _ in range(count):
        top, left, bottom, right = r.u("iiii")
        nch = r.u("H")[0]
        chans = [r.u("hI") for _ in range(nch)]
        if r.read(4) not in (b"8BIM", b"8B64"):
            raise PSDError("Corrupt layer record")
        blend = BLEND_FROM_PSD.get(r.read(4), "normal")
        opacity, _clip, flags, _ = r.u("BBBB")
        extra_len = r.u("I")[0]
        extra_end = r.o + extra_len
        mlen = r.u("I")[0]          # layer mask data
        mbody = r.read(mlen)
        mask = None
        if mlen >= 18:
            mt, ml, mb, mr, outside, mflags = struct.unpack(">iiiiBB", mbody[:18])
            mask = {"rect": (mt, ml, mb, mr), "outside": outside, "off": bool(mflags & 2), "unlinked": bool(mflags & 1)}
        r.skip_block()              # blending ranges
        nlen = r.u("B")[0]
        name = r.read(nlen).decode("latin-1", "replace")
        r.o += (4 - (nlen + 1) % 4) % 4
        section = 0
        while r.o + 12 <= extra_end:
            sig = r.read(4)
            if sig not in (b"8BIM", b"8B64"):
                break
            key = r.read(4)
            ln = r.u("I")[0]
            body = r.d[r.o:r.o + ln]
            r.o += ln + (ln % 2)
            if key == b"luni" and len(body) >= 4:
                n = struct.unpack(">I", body[:4])[0]
                name = body[4:4 + n * 2].decode("utf-16-be", "replace").rstrip("\0")
            elif key in (b"lsct", b"lsdk") and len(body) >= 4:
                section = struct.unpack(">I", body[:4])[0]
        r.o = extra_end
        recs.append({"rect": (top, left, bottom, right), "chans": chans, "name": name, "section": section,
                     "opacity": opacity / 255.0, "visible": not (flags & 2), "blend": blend, "mask": mask})
    for rec in recs:
        top, left, bottom, right = rec["rect"]
        w, h = max(0, right - left), max(0, bottom - top)
        planes = {}
        for cid, ln in rec["chans"]:
            blob = r.read(ln)
            m = rec["mask"]
            if cid == -2 and m and ln >= 2 and not rec["section"]:
                mh, mw = max(0, m["rect"][2] - m["rect"][0]), max(0, m["rect"][3] - m["rect"][1])
                if mh and mw:
                    m["image"] = Image.fromarray(np.ascontiguousarray(_decode(struct.unpack(">H", blob[:2])[0], blob[2:], mw, mh, depth)), "L")
                continue
            if cid < -1 or ln < 2 or rec["section"]:
                continue        # user masks / group markers
            planes[cid] = _decode(struct.unpack(">H", blob[:2])[0], blob[2:], w, h, depth)
        m = rec["mask"]
        if m and "image" not in m:             # an empty mask: all visible or all hidden
            rec["mask"] = None if m["outside"] >= 128 else dict(m, image=Image.new("L", (1, 1), m["outside"]))
        rec["image"] = None
        if w and h and planes:
            if mode == 3 and all(k in planes for k in (0, 1, 2)):
                rgb = [planes[0], planes[1], planes[2]]
            elif 0 in planes:
                rgb = [planes[0]] * 3
            else:
                continue
            a = planes.get(-1)
            if a is None:
                a = np.full((h, w), 255, np.uint8)
            rec["image"] = Image.fromarray(np.dstack(rgb + [a]), "RGBA")
    return recs


def _flatten_groups(recs):
    stack, cur = [], []
    for rec in recs:                       # stored bottom -> top
        if rec["section"] == 3:            # bottom marker of a group
            stack.append(cur)
            cur = []
        elif rec["section"] in (1, 2):     # the group header closes it
            for child in cur:
                child.setdefault("own_visible", child["visible"])        # its own eye, whatever its groups say
                child.setdefault("group_visible", []).insert(0, rec["visible"])
                child["visible"] = child["visible"] and rec["visible"]
                child["opacity"] *= rec["opacity"]
                child["name"] = f"{rec['name']}/{child['name']}"
                child.setdefault("groups", []).insert(0, rec["name"])
            cur = (stack.pop() if stack else []) + cur
        elif rec.get("image") is not None:
            cur.append(rec)
    while stack:
        cur = stack.pop() + cur
    return cur


def read_psd(data):
    """-> {width, height, layers:[{name, visible, opacity, left, top, image}]} bottom -> top."""
    r = _R(data)
    if r.read(4) != b"8BPS":
        raise PSDError("Not a PSD file")
    version = r.u("H")[0]
    if version != 1:
        raise PSDError("PSB (large document) files are not supported; save as PSD.")
    r.read(6)
    channels, height, width, depth, mode = r.u("HIIHH")
    if mode not in (1, 3):
        raise PSDError("Only RGB and grayscale PSD files are supported.")
    if depth not in (8, 16):
        raise PSDError("Only 8 and 16 bit PSD files are supported.")
    r.skip_block()              # colour mode data
    r.skip_block()              # image resources
    lmi_len = r.u("I")[0]
    lmi_end = r.o + lmi_len
    recs = []
    if lmi_len:
        li_len = r.u("I")[0]
        li_end = r.o + li_len
        if li_len:
            recs = _parse_layer_info(r, li_end, depth, mode)
        r.o = li_end
        if r.o + 4 <= lmi_end:
            r.skip_block()              # global layer mask info
            while not recs and r.o + 12 <= lmi_end:     # 16-bit files keep layers in Lr16
                sig = r.read(4)
                if sig not in (b"8BIM", b"8B64"):
                    break
                key = r.read(4)
                ln = r.u("I")[0]
                start = r.o
                if key in (b"Lr16", b"Lr32", b"Layr"):
                    recs = _parse_layer_info(r, start + ln, depth, mode)
                r.o = start + ln + ((4 - ln % 4) % 4)
    r.o = lmi_end
    layers = [{"name": x["name"], "visible": x["visible"], "opacity": x["opacity"], "blend": x.get("blend", "normal"), "left": x["rect"][1],
               "top": x["rect"][0], "image": x["image"], "mask": x.get("mask"), "groups": x.get("groups", []),
               "group_visible": x.get("group_visible", []), "own_visible": x.get("own_visible", x["visible"])} for x in _flatten_groups(recs)]
    if not layers:              # flattened document: use the merged image
        comp = r.u("H")[0]
        rest = r.d[r.o:]
        bps = depth // 8
        planes = []
        if comp == 1:
            counts = np.frombuffer(rest[:channels * height * 2], ">u2")
            off = channels * height * 2
            for c in range(min(channels, 3)):
                ln = int(counts[c * height:(c + 1) * height].sum())
                planes.append(_decode(0, _unpackbits(rest[off:off + ln], width * height * bps), width, height, depth))
                off += ln
        else:
            n = width * height * bps
            for c in range(min(channels, 3)):
                planes.append(_decode(0, rest[c * n:(c + 1) * n], width, height, depth))
        rgb = planes[:3] if (mode == 3 and len(planes) >= 3) else [planes[0]] * 3
        img = Image.fromarray(np.dstack(rgb + [np.full((height, width), 255, np.uint8)]), "RGBA")
        layers = [{"name": "Background", "visible": True, "opacity": 1.0, "blend": "normal", "left": 0, "top": 0, "image": img}]
    return {"width": width, "height": height, "layers": layers}
