"""Nodes for UnstableAI's "AI upscaler" (Upscale tab) and "Repair tools" (Restoration tab).

The methods for putting restored faces back, finding dust and taking only the colours of a drawing are adapted from
RePixel (https://github.com/juansebsol/re-pixel, crates/faces and crates/enhancement), Copyright (c) 2026 the RePixel
contributors, used under the Apache License 2.0; rewritten for PyTorch, NumPy and SciPy.

yunet_n.safetensors is the YuNet face detector by Shiqi Yu (https://github.com/ShiqiYu/libfacedetection.train),
BSD-3-Clause; see THIRD_PARTY.md beside this file. The models themselves (upscalers, GFPGAN, FLUX.2 Klein) are not
part of this pack.
"""
import collections
import copy
import math
import pickle
import types
from pathlib import Path

import numpy as np
import torch
import torch.nn as nn
import torch.nn.functional as F

import comfy.model_management as mm
import comfy.model_patcher
import comfy.utils
import folder_paths

CATEGORY = "UnstableAI/enhance"


# ------------------------------------------------------------------------------------------------ denoise strength
class UAIUpscaleModelMix:
    """One upscale model from two of the same network: a * amount + b * (1 - amount). Real-ESRGAN General v3 and its
    weak-denoise sibling mixed like this set how much noise is taken away (Real-ESRGAN's own "denoise strength")."""
    CATEGORY = CATEGORY
    RETURN_TYPES = ("UPSCALE_MODEL",)
    FUNCTION = "mix"

    @classmethod
    def INPUT_TYPES(cls):
        return {"required": {"model_a": ("UPSCALE_MODEL",), "model_b": ("UPSCALE_MODEL",),
                             "amount": ("FLOAT", {"default": 0.5, "min": 0.0, "max": 1.0, "step": 0.01, "tooltip": "1 = only model_a"})}}

    def mix(self, model_a, model_b, amount):
        a, b = model_a.model.state_dict(), model_b.model.state_dict()
        if a.keys() != b.keys() or any(a[k].shape != b[k].shape for k in a):
            raise ValueError("UAI Upscale Model Mix: the two models are not the same network.")
        out = copy.copy(model_a)
        net = copy.deepcopy(model_a.model).cpu()
        net.load_state_dict({k: torch.lerp(b[k].float().cpu(), a[k].float().cpu(), float(amount)).to(a[k].dtype)
                             if a[k].is_floating_point() else a[k] for k in a})
        out._model = net                                       # spandrel keeps the network here (model = read-only view)
        out.patcher = comfy.model_patcher.ModelPatcher(net, load_device=mm.get_torch_device(), offload_device=mm.unet_offload_device())
        return (out,)


# ------------------------------------------------------------------------------------------------ YuNet
class _DP(nn.Module):
    def __init__(self, i, o, act=True):
        super().__init__()
        self.conv1 = nn.Conv2d(i, o, 1)
        self.conv2 = nn.Conv2d(o, o, 3, 1, 1, groups=o)
        self.bn = nn.BatchNorm2d(o) if act else None

    def forward(self, x):
        x = self.conv2(self.conv1(x))
        return x if self.bn is None else F.relu(self.bn(x))


class _Head(nn.Module):
    def __init__(self):
        super().__init__()
        self.conv1, self.bn1, self.conv2 = nn.Conv2d(3, 16, 3, 2, 1), nn.BatchNorm2d(16), _DP(16, 16)

    def forward(self, x):
        return self.conv2(F.relu(self.bn1(self.conv1(x))))


class _Block(nn.Module):
    def __init__(self, i, o):
        super().__init__()
        self.conv1, self.conv2 = _DP(i, i), _DP(i, o)

    def forward(self, x):
        return self.conv2(self.conv1(x))


class YuNet(nn.Module):
    """yunet_n: boxes and five points (eyes, nose tip, mouth corners) for each face, on strides 8, 16 and 32."""

    def __init__(self):
        super().__init__()
        self.backbone = nn.Module()
        self.backbone.model0 = _Head()
        for i, (a, b) in enumerate(((16, 64), (64, 64), (64, 64), (64, 64), (64, 64)), 1):
            setattr(self.backbone, f"model{i}", _Block(a, b))
        self.neck = nn.Module()
        self.neck.lateral_convs = nn.ModuleList(_DP(64, 64) for _ in range(3))
        h = self.bbox_head = nn.Module()
        h.multi_level_share_convs = nn.ModuleList(nn.Sequential(_DP(64, 64)) for _ in range(3))
        for name, n in (("cls", 1), ("bbox", 4), ("obj", 1), ("kps", 10)):
            setattr(h, f"multi_level_{name}", nn.ModuleList(_DP(64, n, False) for _ in range(3)))

    def forward(self, x):
        """x: BGR, 0 to 255, sides multiples of 32 -> (scores [N], boxes [N, 4], points [N, 5, 2])."""
        feats = []
        for i in range(6):
            x = getattr(self.backbone, f"model{i}")(x)
            if i >= 3:
                feats.append(x)
            if i in (0, 2, 3, 4):
                x = F.max_pool2d(x, 2)
        for i in (2, 1):
            feats[i] = self.neck.lateral_convs[i](feats[i])
            feats[i - 1] = feats[i - 1] + F.interpolate(feats[i], scale_factor=2.0, mode="nearest")
        feats[0] = self.neck.lateral_convs[0](feats[0])
        S, B, K = [], [], []
        h = self.bbox_head
        for i, stride in enumerate((8, 16, 32)):
            f = h.multi_level_share_convs[i](feats[i])
            flat = lambda m, n: m[i](f)[0].permute(1, 2, 0).reshape(-1, n)  # noqa: B023,E731
            gy, gx = torch.meshgrid(torch.arange(f.shape[2], device=f.device), torch.arange(f.shape[3], device=f.device), indexing="ij")
            at = torch.stack((gx, gy), -1).reshape(-1, 2).float() * stride
            box, pts = flat(h.multi_level_bbox, 4).float(), flat(h.multi_level_kps, 10).float()
            c, wh = box[:, :2] * stride + at, box[:, 2:].exp() * stride
            S.append(flat(h.multi_level_cls, 1).sigmoid()[:, 0] * flat(h.multi_level_obj, 1).sigmoid()[:, 0])
            B.append(torch.cat((c - wh / 2, c + wh / 2), 1))
            K.append(pts.reshape(-1, 5, 2) * stride + at[:, None])
        return torch.cat(S), torch.cat(B), torch.cat(K)


_yunet = None
MIN_SCORE, MIN_EYES, MAX_FACES = 0.6, 5.0, 100


def find_faces(img):
    """img [H, W, 3] 0..1 -> [(score, box, points)], largest first. Searched at several sizes: the detector knows faces
    of about 10 to 300 pixels. Faces with their eyes under 5 pixels apart hold too little to restore."""
    global _yunet
    if _yunet is None:
        net = YuNet()
        net.load_state_dict(comfy.utils.load_torch_file(str(Path(__file__).with_name("yunet_n.safetensors"))), strict=True)
        _yunet = net.eval()
    x = img[..., :3].float().cpu().movedim(-1, 0)[None].flip(1) * 255.0
    h, w = x.shape[2:]
    S, B, K = [], [], []
    for side in (320, 640, 1280, 2560):
        k = min(1.0, side / max(h, w))
        y = F.interpolate(x, size=(max(1, round(h * k)), max(1, round(w * k))), mode="area") if k < 1 else x
        kx, ky = y.shape[3] / w, y.shape[2] / h
        y = F.pad(y, (0, -y.shape[3] % 32, 0, -y.shape[2] % 32))
        with torch.no_grad():
            s, b, p = _yunet(y)
        keep = s >= MIN_SCORE
        S.append(s[keep]); B.append(b[keep] / torch.tensor([kx, ky, kx, ky])); K.append(p[keep] / torch.tensor([kx, ky]))  # noqa: E702
        if k >= 1:
            break
    s, b, p = torch.cat(S), torch.cat(B), torch.cat(K)
    faces, order = [], s.argsort(descending=True).tolist()
    while order and len(faces) < MAX_FACES:
        i = order.pop(0)
        faces.append((float(s[i]), b[i].tolist(), p[i].tolist()))
        if order:
            o = b[order]
            lt, rb = torch.maximum(o[:, :2], b[i, :2]), torch.minimum(o[:, 2:], b[i, 2:])
            inter = (rb - lt).clamp(min=0).prod(1)
            area = lambda q: (q[..., 2:] - q[..., :2]).prod(-1)  # noqa: E731
            over = inter / torch.minimum(area(o), area(b[i])).clamp(min=1e-6)
            order = [n for n, v in zip(order, over.tolist()) if v < 0.5]
    faces = [f for f in faces if math.dist(f[2][0], f[2][1]) >= MIN_EYES]
    return sorted(faces, key=lambda f: -(f[1][2] - f[1][0]) * (f[1][3] - f[1][1]))


# ------------------------------------------------------------------------------------------------ faces
SIDE = 512                                   # GFPGAN's square
FADE = (0.75, 0.95)                          # where a face put back starts to fade, and where it is gone (centre to edge)
ENLARGE_ABOVE = 1.25                         # shown larger than this x 512: enlarged by the upscaler before it is put back


def face_square(points):
    """The upright square FFHQ's crop rule gives: centre and the vectors to the middle of its right and bottom edges."""
    e0, e1, _nose, m0, m1 = (np.asarray(p, np.float64) for p in points)
    eyes, across_eyes = (e0 + e1) / 2, e1 - e0
    down = (m0 + m1) / 2 - eyes
    x = across_eyes - np.array([-down[1], down[0]])
    length, half = np.hypot(*x), max(2.0 * np.hypot(*across_eyes), 1.8 * np.hypot(*down))
    if not (np.isfinite(length) and length > 1e-6 and half > 0.5):
        return None
    x = x / length * half
    return eyes + 0.1 * down, x, np.array([-x[1], x[0]])


def _sample(img, px, py):
    """img [1, C, H, W] at pixel positions (pixel centres at + 0.5), repeating its edge."""
    h, w = img.shape[2:]
    grid = torch.stack((px / w * 2 - 1, py / h * 2 - 1), -1)[None].to(img.dtype)
    return F.grid_sample(img, grid, mode="bilinear", padding_mode="border", align_corners=False)


class _TensorsOnly(pickle.Unpickler):
    """Reads tensors and nothing else, so a file can't run code. GFPGANv1.4.pth is in the format from before PyTorch 1.6,
    which torch.load(weights_only=True) no longer opens."""

    def find_class(self, module, name):
        if (module, name) == ("collections", "OrderedDict"):
            return collections.OrderedDict
        if (module, name) in (("torch._utils", "_rebuild_tensor_v2"), ("torch._utils", "_rebuild_parameter")):
            return getattr(torch._utils, name)
        if module == "torch" and name.endswith("Storage") and name.isidentifier() and isinstance(getattr(torch, name, None), type):
            return getattr(torch, name)
        raise pickle.UnpicklingError(f"this file holds more than weights ({module}.{name}); it was not loaded")


_SAFE = types.SimpleNamespace(Unpickler=_TensorsOnly, load=lambda f, **kw: _TensorsOnly(f, **kw).load(), __name__="uai_tensors_only")


class UAIFaceModelLoader:
    """A face restoration model (GFPGAN v1.4) from models/upscale_models."""
    CATEGORY = CATEGORY
    RETURN_TYPES = ("UPSCALE_MODEL",)
    FUNCTION = "load"

    @classmethod
    def INPUT_TYPES(cls):
        return {"required": {"model_name": (folder_paths.get_filename_list("upscale_models"),)}}

    def load(self, model_name):
        from spandrel import ImageModelDescriptor, ModelLoader
        path = folder_paths.get_full_path("upscale_models", model_name)
        if not path:
            raise FileNotFoundError(f"UAI Face Model Loader: {model_name} is not in models/upscale_models.")
        try:
            sd = comfy.utils.load_torch_file(path, safe_load=True)
        except pickle.UnpicklingError:
            sd = torch.load(path, map_location="cpu", pickle_module=_SAFE, weights_only=False)
        if isinstance(sd.get("params_ema"), dict):
            sd = sd["params_ema"]
        m = ModelLoader().load_from_state_dict(sd).eval()
        if not isinstance(m, ImageModelDescriptor) or m.scale != 1:
            raise ValueError(f"UAI Face Model Loader: {model_name} is not a face restoration model.")
        m.patcher = comfy.model_patcher.ModelPatcher(m.model, load_device=mm.get_torch_device(), offload_device=mm.unet_offload_device())
        return (m,)


def _sub(span):
    return max(1, min(4, math.ceil(span)))


def cut_face(img, sq):
    c, x, y = sq
    k = _sub(2 * np.hypot(*x) / SIDE)
    n = SIDE * k
    a = (torch.arange(n, device=img.device, dtype=torch.float32) + 0.5) / n * 2 - 1
    b, a = torch.meshgrid(a, a, indexing="ij")
    return F.avg_pool2d(_sample(img, c[0] + a * x[0] + b * y[0], c[1] + a * x[1] + b * y[1]), k)


def paste_face(img, face, sq, strength):
    """Puts the square `face` back into img (changed in place), fading out towards the square's edge."""
    c, x, y = sq
    h, w = img.shape[2:]
    corners = np.array([c + s * x + t * y for s in (-1, 1) for t in (-1, 1)])
    x0, y0 = np.floor(np.clip(corners.min(0), 0, [w, h])).astype(int)
    x1, y1 = np.ceil(np.clip(corners.max(0), 0, [w, h])).astype(int)
    if x1 <= x0 or y1 <= y0:
        return
    side = face.shape[-1]
    k = _sub(side / (2 * np.hypot(*x)))
    at = lambda lo, hi: lo + (torch.arange((hi - lo) * k, device=img.device, dtype=torch.float32) + 0.5) / k  # noqa: E731
    py, px = torch.meshgrid(at(y0, y1), at(x0, x1), indexing="ij")
    det = x[0] * y[1] - y[0] * x[1]
    dx, dy = px - c[0], py - c[1]
    a, b = (dx * y[1] - dy * y[0]) / det, (x[0] * dy - x[1] * dx) / det
    t = ((FADE[1] - torch.maximum(a.abs(), b.abs())) / (FADE[1] - FADE[0])).clamp(0, 1)
    cover = (t * t * (3 - 2 * t))[None, None]
    col = _sample(face, (a + 1) / 2 * side, (b + 1) / 2 * side)
    weight = F.avg_pool2d(cover, k)
    col = F.avg_pool2d(col * cover, k) / weight.clamp(min=1e-6)
    part = img[:, :, y0:y1, x0:x1]
    part.lerp_(col.to(part.dtype), (weight * strength).to(part.dtype).expand_as(part))


def _run(model, x):
    """An upscale model on a small picture [1, 3, H, W], on the graphics card."""
    dev = mm.get_torch_device()
    patcher = getattr(model, "patcher", None)
    if patcher is not None:
        mm.load_models_gpu([patcher], memory_required=2 * 1024 ** 3, force_full_load=True)
        dev = patcher.load_device
    else:                                                      # ComfyUI from before upscale models had a patcher
        model.to(dev)
    y = comfy.utils.tiled_scale(x.to(dev), lambda t: model(t.float()), tile_x=512, tile_y=512, overlap=32,
                                upscale_amount=model.scale, output_device="cpu")
    if patcher is None:
        model.to("cpu")
    return y.clamp(0, 1).float()


class UAIRestoreFaces:
    """Finds the faces of `source`, restores each one with a face model (GFPGAN) and puts it into `image`, the same
    picture, usually enlarged. Faces are cut from the source: it holds everything the enlargement knows about them."""
    CATEGORY = CATEGORY
    RETURN_TYPES = ("IMAGE", "INT")
    RETURN_NAMES = ("image", "faces")
    FUNCTION = "restore"

    @classmethod
    def INPUT_TYPES(cls):
        return {"required": {"source": ("IMAGE",), "image": ("IMAGE",), "face_model": ("UPSCALE_MODEL", {"tooltip": "GFPGAN v1.4"}),
                             "strength": ("FLOAT", {"default": 0.8, "min": 0.0, "max": 1.0, "step": 0.01})},
                "optional": {"upscale_model": ("UPSCALE_MODEL", {"tooltip": "Enlarges a restored face that is shown larger than 512 pixels"})}}

    def restore(self, source, image, face_model, strength, upscale_model=None):
        out, total = image[..., :3].movedim(-1, 1).float().cpu().contiguous().clone(), 0
        for i in range(out.shape[0]):
            src = source[min(i, source.shape[0] - 1), ..., :3].float().cpu()
            pic, target = src.movedim(-1, 0)[None], out[i:i + 1]
            k = np.array([target.shape[3] / pic.shape[3], target.shape[2] / pic.shape[2]])
            faces = find_faces(src)
            bar = comfy.utils.ProgressBar(max(1, len(faces)))
            for _score, _box, points in faces:
                mm.throw_exception_if_processing_interrupted()
                sq = face_square(points)
                if sq is not None:
                    face = _run(face_model, cut_face(pic, sq))
                    big = tuple(v * k for v in sq)
                    if upscale_model is not None and upscale_model.scale > 1 and 2 * np.hypot(*big[1]) > ENLARGE_ABOVE * SIDE:
                        face = _run(upscale_model, face)
                    paste_face(target, face, big, float(strength))
                    total += 1
                bar.update(1)
            print(f"[UnstableAI] Restore faces: {len(faces)} found")
        return (out.clamp(0, 1).movedim(1, -1).to(mm.intermediate_device()), total)


# ------------------------------------------------------------------------------------------------ dust and scratches
STRONG, WEAK = 25.0, 15.0                    # grey levels a place must differ by to be damage; to belong to damage it touches
MIN_STRONG, MADE_UP = 4, 2.0
TONE_SHRINK, TONE_WINDOW, TONE_SIGMA = 8, 15, 3.0
DISC = np.array([[0, 1, 1, 1, 0], [1, 1, 1, 1, 1], [1, 1, 1, 1, 1], [1, 1, 1, 1, 1], [0, 1, 1, 1, 0]], bool)


def _resize(plane, w, h, mode):
    t = torch.from_numpy(plane)[None, None]
    kw = {} if mode == "area" else {"align_corners": False}
    return F.interpolate(t, size=(h, w), mode=mode, **kw)[0, 0].numpy()


def keep_damage(before, drawn):
    """before, drawn: [H, W, 3] float32 0..255, the picture and a model's drawing of it without dust. Only the places
    where the drawing shows damage are taken from it, joined to what is around them without an edge."""
    from scipy import ndimage as nd
    from scipy.sparse import coo_matrix
    from scipy.sparse.linalg import splu
    h, w = before.shape[:2]
    # 1. the drawing brought to the picture's tones: their difference without anything as small as dust, added back
    after = np.empty_like(before)
    diff = np.zeros((h, w), np.float32)
    sw, sh = max(1, math.ceil(w / TONE_SHRINK)), max(1, math.ceil(h / TONE_SHRINK))
    for c in range(3):
        small = nd.median_filter(_resize(before[..., c] - drawn[..., c], sw, sh, "area"), size=TONE_WINDOW, mode="nearest")
        after[..., c] = np.clip(drawn[..., c] + _resize(nd.gaussian_filter(small, TONE_SIGMA, mode="nearest"), w, h, "bicubic"), 0, 255)
        blur = lambda p: nd.gaussian_filter(p, 0.7, mode="nearest")  # noqa: E731
        np.maximum(diff, np.abs(blur(before[..., c]) - blur(after[..., c])), out=diff)
    # 2. pieces that differ, with enough of them differing strongly
    pieces, n = nd.label(diff > WEAK, structure=np.ones((3, 3), bool))
    if not n:
        return before, 0
    real = np.bincount(pieces.ravel(), weights=(diff > STRONG).ravel(), minlength=n + 1) >= MIN_STRONG
    real[0] = False
    # 3. not the marks the model made up: where its drawing stands out from what is around far more than the picture did
    ys, xs = np.nonzero(real[pieces])
    if not len(ys):
        return before, 0
    wide = nd.binary_dilation(real[pieces], DISC)
    near = nd.distance_transform_edt(wide, return_distances=False, return_indices=True)
    outside = before[near[0][ys, xs], near[1][ys, xs]]
    ids = pieces[ys, xs]
    was = np.bincount(ids, weights=np.abs(before[ys, xs] - outside).sum(1), minlength=n + 1)
    now = np.bincount(ids, weights=np.abs(after[ys, xs] - outside).sum(1), minlength=n + 1)
    damaged = nd.binary_dilation((real & (now <= MADE_UP * was))[pieces], DISC)
    ys, xs = np.nonzero(damaged)
    if not len(ys) or len(ys) == h * w:
        return before, 0
    # 4. what the two differ by along a place's border, spread evenly over it (Poisson image editing, 2003)
    count = len(ys)
    index = np.full((h, w), -1, np.int64)
    index[ys, xs] = np.arange(count)
    offset, degree, rhs, rows, cols = before - after, np.zeros(count), np.zeros((count, 3)), [], []
    for dy, dx in ((-1, 0), (1, 0), (0, -1), (0, 1)):
        y, x = ys + dy, xs + dx
        ok = (y >= 0) & (y < h) & (x >= 0) & (x < w)
        me, y, x = np.nonzero(ok)[0], y[ok], x[ok]
        degree[me] += 1
        other = index[y, x]
        inner = other >= 0
        rows.append(me[inner]); cols.append(other[inner])  # noqa: E702
        np.add.at(rhs, me[~inner], offset[y[~inner], x[~inner]])
    rows, cols = np.concatenate(rows), np.concatenate(cols)
    m = coo_matrix((np.concatenate((degree, -np.ones(len(rows)))), (np.concatenate((np.arange(count), rows)),
                                                                   np.concatenate((np.arange(count), cols)))), shape=(count, count)).tocsc()
    res = before.copy()
    res[ys, xs] = np.clip(after[ys, xs] + splu(m).solve(rhs), 0, 255)
    return res, count


class UAIKeepDamage:
    """Dust and scratches: takes from `drawn` (the picture drawn again without them) only the places that were damaged.
    Every other pixel of `image` stays exactly as it was."""
    CATEGORY = CATEGORY
    RETURN_TYPES = ("IMAGE",)
    FUNCTION = "keep"

    @classmethod
    def INPUT_TYPES(cls):
        return {"required": {"image": ("IMAGE",), "drawn": ("IMAGE",)}}

    def keep(self, image, drawn):
        if image.shape[1:3] != drawn.shape[1:3]:
            raise ValueError("UAI Keep Damage: the picture and its drawing have different sizes.")
        out = image[..., :3].clone()
        for i in range(image.shape[0]):
            a, b = (np.ascontiguousarray(t[i, ..., :3].float().cpu().numpy()) * 255.0 for t in (image, drawn))
            res, n = keep_damage(a, b)
            print(f"[UnstableAI] Dust and scratches: {n} pixels cleaned")
            if n:
                changed = torch.from_numpy((res != a).any(-1))
                out[i][changed] = torch.from_numpy(res / 255.0)[changed].to(out)
        return (out,)


# ------------------------------------------------------------------------------------------------ colours
TO_XYZ = torch.tensor([[0.4124564, 0.3575761, 0.1804375], [0.2126729, 0.7151522, 0.072175], [0.0193339, 0.119192, 0.9503041]])
FROM_XYZ = torch.linalg.inv(TO_XYZ)
WHITE = torch.tensor([0.95047, 1.0, 1.08883])
KNEE = 6.0 / 29.0


def _linear(x):
    return torch.where(x <= 0.04045, x / 12.92, ((x.clamp(min=0) + 0.055) / 1.055) ** 2.4)


def _srgb(x):
    x = x.clamp(0, 1)
    return torch.where(x <= 0.0031308, x * 12.92, 1.055 * x.clamp(min=1e-9) ** (1 / 2.4) - 0.055)


def _root(t):
    return torch.where(t > KNEE ** 3, t.clamp(min=1e-9) ** (1 / 3), t / (3 * KNEE * KNEE) + 4 / 29)


def _cube(t):
    return torch.where(t > KNEE, t ** 3, 3 * KNEE * KNEE * (t - 4 / 29))


def _light(rgb):
    return (_linear(rgb) * TO_XYZ[1]).sum(-1)


class UAIGray:
    """The picture in gray (its luminance), so a brown print or a colour cast does not lead the model that colours it."""
    CATEGORY = CATEGORY
    RETURN_TYPES = ("IMAGE",)
    FUNCTION = "gray"

    @classmethod
    def INPUT_TYPES(cls):
        return {"required": {"image": ("IMAGE",)}}

    def gray(self, image):
        return (_srgb(_light(image[..., :3].float().cpu()))[..., None].expand(-1, -1, -1, 3).contiguous(),)


class UAITakeColors:
    """Colorizing: gives `image` only the colours of `drawn` (a* and b* of CIE L*a*b*), at any size. The picture keeps
    its own lightness and detail; a colour sRGB can't show at that lightness is made weaker."""
    CATEGORY = CATEGORY
    RETURN_TYPES = ("IMAGE",)
    FUNCTION = "take"

    @classmethod
    def INPUT_TYPES(cls):
        return {"required": {"image": ("IMAGE",), "drawn": ("IMAGE",),
                             "strength": ("FLOAT", {"default": 0.75, "min": 0.0, "max": 1.0, "step": 0.01})}}

    def take(self, image, drawn, strength):
        out = []
        for i in range(image.shape[0]):
            f = _root(_linear(drawn[min(i, drawn.shape[0] - 1), ..., :3].float().cpu()) @ TO_XYZ.T / WHITE)
            ab = torch.stack((500 * (f[..., 0] - f[..., 1]), 200 * (f[..., 1] - f[..., 2])))
            # single pixels of another colour would be large specks in a big picture: the middle one of nine
            ab = F.unfold(F.pad(ab[:, None], (1, 1, 1, 1), mode="replicate"), 3).median(1).values.reshape(ab.shape)
            h, w = image.shape[1:3]
            ab = F.interpolate(ab[None], size=(h, w), mode="bilinear", align_corners=False)[0] * float(strength)
            y = _light(image[i, ..., :3].float().cpu())
            fy = _root(y)

            def rgb(share):
                return torch.stack((WHITE[0] * _cube(fy + share * ab[0] / 500), y, WHITE[2] * _cube(fy - share * ab[1] / 200)), -1) @ FROM_XYZ.T  # noqa: B023

            fits = lambda v: ((v >= -1e-4) & (v <= 1 + 1e-4)).all(-1)  # noqa: E731
            share = torch.where(fits(rgb(torch.ones_like(y))), 1.0, 0.0)
            over = share == 0
            for k in range(1, 7):
                more = share + 0.5 ** k
                share = torch.where(over & fits(rgb(more)), more, share)
            out.append(_srgb(rgb(share)))
        return (torch.stack(out),)


# ------------------------------------------------------------------------------------------------ tiles
class UAIMergeTilesHann:
    """Merges the tiles of Split Image into List of Tiles with Hann windows, as Kandinsky ImageSR's own pipeline does:
    each tile fades out gently towards its neighbours and stays whole at the picture's own border."""
    CATEGORY = CATEGORY
    RETURN_TYPES = ("IMAGE",)
    FUNCTION = "merge"
    INPUT_IS_LIST = True

    @classmethod
    def INPUT_TYPES(cls):
        return {"required": {"image_list": ("IMAGE",), "final_width": ("INT", {"default": 1024, "min": 64, "max": 32768}),
                             "final_height": ("INT", {"default": 1024, "min": 64, "max": 32768}),
                             "overlap": ("INT", {"default": 256, "min": 0, "max": 4096})}}

    @staticmethod
    def window(n, first, last):
        w = 0.5 - 0.5 * torch.cos(2 * math.pi * torch.arange(n, dtype=torch.float32) / n)
        if first:
            w[:n // 2] = 1.0
        if last:
            w[n // 2:] = 1.0
        return w.clamp(min=1e-6)

    def merge(self, image_list, final_width, final_height, overlap):
        from comfy_extras.nodes_images import SplitImageToTileList
        w, h, first = final_width[0], final_height[0], image_list[0]
        th, tw = first.shape[1:3]
        coords = SplitImageToTileList.get_grid_coords(w, h, tw, th, overlap[0])
        if len(coords) != len(image_list):
            raise ValueError(f"UAI Merge Tiles: {len(image_list)} tiles, but this size and overlap need {len(coords)}.")
        out = torch.zeros((first.shape[0], h, w, first.shape[3]))
        total = torch.zeros((1, h, w, 1))
        for tile, (x0, y0, x1, y1) in zip(image_list, coords):
            m = (self.window(th, y0 == 0, y1 >= h)[:, None] * self.window(tw, x0 == 0, x1 >= w)[None])[None, ..., None]
            out[:, y0:y1, x0:x1] += tile.float().cpu() * m
            total[:, y0:y1, x0:x1] += m
        return ((out / total).to(mm.intermediate_device()),)


NODES = {"UAI_MergeTilesHann": (UAIMergeTilesHann, "UAI Merge Tiles (Hann)"),
         "UAI_FaceModelLoader": (UAIFaceModelLoader, "UAI Face Model Loader"),
         "UAI_UpscaleModelMix": (UAIUpscaleModelMix, "UAI Upscale Model Mix"), "UAI_RestoreFaces": (UAIRestoreFaces, "UAI Restore Faces"),
         "UAI_KeepDamage": (UAIKeepDamage, "UAI Keep Damage (dust and scratches)"), "UAI_Gray": (UAIGray, "UAI Gray"),
         "UAI_TakeColors": (UAITakeColors, "UAI Take Colors")}
