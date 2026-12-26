"""Segment everything with SAM 3 / 3.1 (ComfyUI's built-in model): the picture is split into its subjects and parts.

ComfyUI's own SAM3 Detect node answers one prompt at a time and encodes the picture for each. Here the picture is
encoded once; a grid of points is then asked "what is here?" in batches. Every point gives three masks (part, thing,
whole). Weak, unstable and double ones are dropped, and the outlines of the rest are fitted to the picture's edges.

One number, the sensitivity (0..100), sets how much is kept. Higher: more points, weaker answers count, smaller things
count. From 40 on the picture is also looked at in enlarged, overlapping tiles (SAM sees every picture at 1008 px, so
small things need that), and areas nothing covers yet are asked again; what still stays empty becomes areas of its own.
UAI Segment Text finds what a text names and does the same inside those matches.

With a text (UAI Segment Text) the same is done inside the things the text names.

The masks come packed: 24 per picture, one per bit of R, G and B (bit 0 of R is mask 1), largest first."""
import torch
import torch.nn.functional as F

import comfy.model_management as mm
import comfy.utils
from comfy.ops import cast_to_input

SIZE = 1008


def features(sam, frame):
    """The tracker's features for its interactive (point) decoder: (high-res features, backbone feature)."""
    bb = sam.detector.backbone["vision_backbone"]
    if bb.multiplex:
        _, _, feats, _ = bb(frame, tracker_mode="interactive")
    else:
        _, _, feats, _ = bb(frame, need_tracker=True)
        if sam.detector.scalp > 0:
            feats = feats[:-sam.detector.scalp]
    back = feats[-1]
    no_mem = getattr(sam.tracker, "interactivity_no_mem_embed", None)
    if no_mem is None:
        no_mem = getattr(sam.tracker, "no_mem_embed", None)
    if no_mem is not None:
        b, c, h, w = back.shape
        flat = back.flatten(2).permute(0, 2, 1)
        back = (flat + cast_to_input(no_mem, flat)).view(b, h, w, c).permute(0, 3, 1, 2)
    return list(feats[:-1]), back


def decode_points(sam, high, back, pts):
    """pts (N, 2) in 1008 px space -> mask logits (N, 3, h, w), predicted quality (N, 3), "there is an object" (N, 3)."""
    t = sam.tracker
    enc = getattr(t, "interactive_sam_prompt_encoder", None) or t.sam_prompt_encoder
    dec = getattr(t, "interactive_sam_mask_decoder", None) or t.sam_mask_decoder
    labels = torch.ones(pts.shape[0], 1, dtype=torch.int32, device=pts.device)
    sparse, dense = enc(points=(pts[:, None, :], labels), boxes=None, masks=None)
    sparse, dense = cast_to_input(sparse, back), cast_to_input(dense, back)
    pe = cast_to_input(enc.get_dense_pe(), back)
    masks, iou, _, obj = dec(image_embeddings=back, image_pe=pe, sparse_prompt_embeddings=sparse, dense_prompt_embeddings=dense,
                             high_res_features=high, multimask_output=True, return_all=True)
    return masks.float(), iou.float(), (obj > 0).expand(-1, iou.shape[1])


def box_blur(x, r):
    k = 2 * r + 1
    return F.avg_pool2d(F.pad(x, (r, r, r, r), mode="replicate"), k, 1)


def fit_edges(prob, gray, stats, r, eps=1e-3):
    """Guided filter: the low-resolution outline follows the edges of the picture."""
    mean_i, var_i = stats
    mean_p = box_blur(prob, r)
    a = (box_blur(prob * gray, r) - mean_i * mean_p) / (var_i + eps)
    b = mean_p - a * mean_i
    return box_blur(a, r) * gray + box_blur(b, r)


def settings(sensitivity):
    s = max(0.0, min(1.0, sensitivity / 100))
    return {"grid": round(16 + 32 * s),                   # points per side
            "quality": 0.8 - 0.62 * s,                    # the model's own estimate of a mask
            "stable": 0.92 - 0.42 * s,                    # does the outline stay when the threshold moves?
            "min_area": 0.4 * 0.02 ** s,                  # % of the picture: 0.4 ... 0.008
            "doubt": s >= 0.3,                            # also where the model is not sure there is an object
            "tiles": 1 if s < 0.4 else 2 if s < 0.76 else 3,
            "gaps": s >= 0.4}


class Pool:
    """The masks found so far, without doubles. shape: on a common GRID x GRID raster of the whole picture; logits + rect:
    the mask itself and the part of the picture (x0, y0, x1, y1 in 0..1) it was made for."""
    GRID = 288

    def __init__(self, dev, overlap=0.8, limit=600):
        self.dev, self.overlap, self.limit = dev, overlap, limit
        self.shape = torch.zeros(0, self.GRID ** 2, device=dev)
        self.score = torch.zeros(0, device=dev)
        self.items = []

    def add(self, logits, score, rect):
        if not logits.shape[0]:
            return
        g = self.GRID
        if rect == (0.0, 0.0, 1.0, 1.0):
            on = F.interpolate(logits[:, None], size=(g, g), mode="bilinear", align_corners=False)[:, 0] > 0
        else:
            x0, y0, x1, y1 = (round(v * g) for v in rect)
            x0, y0 = min(x0, g - 1), min(y0, g - 1)
            x1, y1 = max(x1, x0 + 1), max(y1, y0 + 1)
            on = torch.zeros(logits.shape[0], g, g, dtype=torch.bool, device=self.dev)
            on[:, y0:y1, x0:x1] = F.interpolate(logits[:, None], size=(y1 - y0, x1 - x0), mode="bilinear", align_corners=False)[:, 0] > 0
        shape = torch.cat([self.shape, on.flatten(1).float()])
        score = torch.cat([self.score, score.float()])
        low = logits.half().cpu()
        items = self.items + [(low[i], rect) for i in range(low.shape[0])]
        area = shape.sum(1)
        inter = shape @ shape.T
        iou = inter / (area[:, None] + area[None] - inter).clamp(min=1)
        left, keep = torch.where(area > 0, score, torch.full_like(score, -1e9)), []
        while len(keep) < self.limit:                     # best first; whatever is nearly the same goes
            i = int(left.argmax())
            if left[i] <= -1e9:
                break
            keep.append(i)
            left[iou[i] >= self.overlap] = -1e9
            left[i] = -1e9
        self.shape, self.score, self.items = shape[keep], score[keep], [items[i] for i in keep]

    def largest_first(self, most):
        order = self.shape.sum(1).argsort(descending=True).tolist()
        if len(order) > most:                             # too many: the best ones stay
            best = set(self.score.argsort(descending=True)[:most].tolist())
            order = [i for i in order if i in best]
        return order

    def covered(self):
        g = self.GRID
        return self.shape.any(0).view(g, g) if len(self.items) else torch.zeros(g, g, dtype=torch.bool, device=self.dev)


def cut_off(m, rect):
    """Masks that reach the edge of their tile inside the picture: the whole picture or the next tile has them whole."""
    bad = torch.zeros(m.shape[0], dtype=torch.bool, device=m.device)
    for side, edge in ((m[:, :, :2], rect[0] > 0), (m[:, :2, :], rect[1] > 0), (m[:, :, -2:], rect[2] < 1), (m[:, -2:, :], rect[3] < 1)):
        if edge:
            bad |= (side > 0).flatten(1).any(1)
    return bad


class Sharpener:
    """Low-resolution logits of a part of the picture -> the full-size mask, fitted to the picture's edges."""
    def __init__(self, img, dev):
        self.gray = (img.to(dev).float() * torch.tensor([0.299, 0.587, 0.114], device=dev)).sum(-1)[:, None]
        self.H, self.W, self.dev, self.stats = img.shape[1], img.shape[2], dev, {}

    def full(self, low, rect):
        H, W = self.H, self.W
        x0, y0, x1, y1 = round(rect[0] * W), round(rect[1] * H), round(rect[2] * W), round(rect[3] * H)
        g, r = self.gray[:, :, y0:y1, x0:x1], max(1, round(max(y1 - y0, x1 - x0) / low.shape[-1] * 1.5))
        if (rect, r) not in self.stats:
            mean = box_blur(g, r)
            self.stats[rect, r] = (mean, box_blur(g * g, r) - mean * mean)
        soft = torch.sigmoid(F.interpolate(low[None, None].to(self.dev).float(), size=(y1 - y0, x1 - x0), mode="bilinear", align_corners=False))
        m = torch.zeros(H, W, dtype=torch.bool, device=self.dev)
        fitted = fit_edges(soft, g, self.stats[rect, r], r)[0, 0] > 0.5
        m[y0:y1, x0:x1] = fitted if fitted.sum() * 2 > (soft > 0.5).sum() else soft[0, 0] > 0.5      # very thin things: keep the model's outline
        return m


class Packed:
    """24 masks per picture, one per colour bit."""
    def __init__(self, H, W, dev):
        self.H, self.W, self.dev, self.pics, self.count = H, W, dev, [], 0

    def put(self, m):
        if not m.any():
            return
        if self.count % 24 == 0:
            self.pics.append(torch.zeros(self.H, self.W, 3, dtype=torch.uint8, device=self.dev))
        self.pics[-1][:, :, (self.count % 24) // 8] |= m.to(torch.uint8) << (self.count % 8)
        self.count += 1

    def batch(self):
        out = torch.stack([p.cpu() for p in self.pics]) if self.pics else torch.zeros(1, self.H, self.W, 3, dtype=torch.uint8)
        return ((out.float() + 0.5) / 255.0).clamp(0, 1)             # +0.5: Save / Preview Image cuts the decimals off


def points_inside(mask, n, dev, dtype):
    """About n evenly spread points inside a mask, in the 1008 px space of its picture."""
    share = max(1e-4, mask.float().mean().item())
    side = max(4, min(120, round((n / share) ** 0.5)))
    at = F.interpolate(mask[None, None].float(), size=(side, side), mode="area")[0, 0] > 0.4
    pts = grid_points(side, dev, dtype)[at.flatten()]
    if not pts.shape[0]:
        y, x = mask.nonzero().float().mean(0).tolist()
        pts = torch.tensor([[x / mask.shape[1] * SIZE, y / mask.shape[0] * SIZE]], device=dev, dtype=dtype)
    return pts


def ask(sam, feats, pts, rect, pool, opt, min_area):
    """Ask at these points (1008 px space of the part `rect`) and put the good answers into the pool."""
    high, back = feats
    part = (rect[2] - rect[0]) * (rect[3] - rect[1])
    for p in pts.split(48):
        mm.throw_exception_if_processing_interrupted()
        m, q, seen = decode_points(sam, high, back, p)
        m, q, seen = m.flatten(0, 1), q.flatten(), seen.flatten()
        on = (m > 0).flatten(1).sum(1).float()
        stable = (m > 1).flatten(1).sum(1) / (m > -1).flatten(1).sum(1).clamp(min=1)
        share = on / m[0].numel()
        ok = (q >= opt["quality"]) & (stable >= opt["stable"]) & (share * part * 100 >= min_area) & (share < 0.98)
        if not opt["doubt"]:
            ok &= seen
        if part < 1:
            ok &= ~cut_off(m, rect)
        pool.add(m[ok], (q + stable + seen.float() * 0.2)[ok], rect)


def grid_points(n, dev, dtype):
    ax = (torch.arange(n, device=dev, dtype=torch.float32) + 0.5) * SIZE / n
    yy, xx = torch.meshgrid(ax, ax, indexing="ij")
    return torch.stack([xx.flatten(), yy.flatten()], 1).to(dtype)


def tile_rects(n):
    if n < 2:
        return []
    size = 1 / (n - (n - 1) * 0.25)                       # a quarter overlap
    at = [i * size * 0.75 for i in range(n)]
    return [(x, y, 1.0 if i == n - 1 else x + size, 1.0 if j == n - 1 else y + size) for j, y in enumerate(at) for i, x in enumerate(at)]


def leftovers(cover, min_px, limit):
    """What no mask covers, as separate areas (thin seams between masks are left out)."""
    import numpy as np
    free = ~cover
    r = max(1, round(max(cover.shape) / 400))
    core = -F.max_pool2d(-free[None, None].float(), 2 * r + 1, 1, r) > 0.5
    core = core[0, 0].cpu().numpy()
    try:
        import cv2
        n, lab = cv2.connectedComponents(core.astype(np.uint8), connectivity=4)
        n -= 1
    except ImportError:
        from scipy import ndimage
        lab, n = ndimage.label(core)
    size = np.bincount(lab.ravel(), minlength=n + 1)
    size[0] = 0
    out = []
    for i in np.argsort(-size)[:limit]:
        if size[i] < min_px:
            break
        m = torch.from_numpy(lab == i).to(cover.device)
        out.append((F.max_pool2d(m[None, None].float(), 2 * r + 1, 1, r)[0, 0] > 0.5) & free)
    return out


class UAISegmentSubjects:
    CATEGORY = "UnstableAI"
    RETURN_TYPES = ("IMAGE",)
    RETURN_NAMES = ("packed_masks",)
    FUNCTION = "run"
    DESCRIPTION = ("Splits a picture into its subjects and parts with SAM 3 / 3.1. UnstableAI's Select tool uses it. "
                   "24 masks are packed into each picture, one per colour bit, largest first.")

    @classmethod
    def INPUT_TYPES(cls):
        return {"required": {
            "model": ("MODEL",), "image": ("IMAGE",),
            "sensitivity": ("INT", {"default": 65, "min": 0, "max": 100, "tooltip": "Higher finds more and smaller things and takes longer."}),
            "max_masks": ("INT", {"default": 240, "min": 1, "max": 240})}}

    @torch.no_grad()
    def run(self, model, image, sensitivity, max_masks):
        sam = getattr(model.model, "diffusion_model", None)
        if not hasattr(sam, "forward_segment"):
            raise ValueError("UAI Segment Subjects needs a SAM 3 / 3.1 checkpoint (Load Checkpoint: sam3.1_multiplex_fp16.safetensors).")
        mm.load_model_gpu(model)
        dev, dtype = mm.get_torch_device(), model.model.get_dtype()
        opt, img = settings(sensitivity), image[:1, ..., :3]
        _, H, W, _ = img.shape
        rects = tile_rects(opt["tiles"])
        bar = comfy.utils.ProgressBar(3 + len(rects))
        whole, pool = (0.0, 0.0, 1.0, 1.0), Pool(dev)

        def look(rect):
            x0, y0, x1, y1 = round(rect[0] * W), round(rect[1] * H), round(rect[2] * W), round(rect[3] * H)
            part = img[:, y0:y1, x0:x1].movedim(-1, 1)
            return features(sam, comfy.utils.common_upscale(part, SIZE, SIZE, "bilinear", crop="disabled").to(dev, dtype))

        main = look(whole)
        ask(sam, main, grid_points(opt["grid"], dev, dtype), whole, pool, opt, opt["min_area"])
        bar.update(1)
        for r in rects:
            ask(sam, look(r), grid_points(max(12, round(opt["grid"] * 0.7)), dev, dtype), r, pool, opt, opt["min_area"])
            bar.update(1)
        if opt["gaps"]:                                   # ask again, less strict, where nothing was found
            free = F.interpolate((~pool.covered())[None, None].float(), size=(56, 56), mode="area")[0, 0] > 0.6
            pts = grid_points(56, dev, dtype)[free.flatten()]
            if pts.shape[0]:
                pts = pts[torch.linspace(0, pts.shape[0] - 1, min(480, pts.shape[0]), device=dev).round().long()]
                ask(sam, main, pts, whole, pool, dict(opt, quality=opt["quality"] * 0.4, stable=opt["stable"] * 0.7), opt["min_area"])
        bar.update(1)
        # the final masks at full size, one after the other straight into the packed pictures
        view = Sharpener(img, dev)
        out, cover = Packed(H, W, dev), torch.zeros(H, W, dtype=torch.bool, device=dev)
        for i in pool.largest_first(max_masks):
            m = view.full(*pool.items[i])
            cover |= m
            out.put(m)
        found = out.count
        if opt["gaps"] and found < max_masks:
            for m in leftovers(cover, max(24, opt["min_area"] * 2 / 100 * H * W), min(60, max_masks - found)):
                out.put(m)
        bar.update(1)
        print(f"[UnstableAI] SAM 3: {found} subjects and parts, {out.count - found} remaining areas (sensitivity {sensitivity}, "
              f"{opt['grid']} x {opt['grid']} points, {len(rects)} tiles)")
        return (out.batch(),)


def close_up(mask):
    """The part of the picture round a mask: (rect in 0..1, the same in pixels)."""
    H, W = mask.shape
    ys, xs = mask.any(1).nonzero().flatten(), mask.any(0).nonzero().flatten()
    x0, x1, y0, y1 = xs[0].item(), xs[-1].item() + 1, ys[0].item(), ys[-1].item() + 1
    px, py = max(4, round((x1 - x0) * 0.08)), max(4, round((y1 - y0) * 0.08))
    x0, y0, x1, y1 = max(0, x0 - px), max(0, y0 - py), min(W, x1 + px), min(H, y1 + py)
    return (x0 / W, y0 / H, x1 / W, y1 / H), (x0, y0, x1, y1)


def redraw(sam, feats, mask, rounds=2):
    """The mask drawn again by SAM's decoder on a close-up (logits)."""
    high, back = feats
    m = F.interpolate(mask[None, None].float() * 16 - 8, size=(SIZE, SIZE), mode="bilinear", align_corners=False).to(back.dtype)
    for _ in range(rounds):
        low, m, _, _ = sam.tracker._forward_sam_heads(backbone_features=back, mask_inputs=m, high_res_features=high, multimask_output=False)
    return low[0, 0].float()


def text_prompts(conditioning, dev, dtype):
    """[(embedding, attention mask, most matches wanted)], one per comma-separated description."""
    meta = conditioning[0][1]
    multi = meta.get("sam3_multi_cond") or [{"cond": conditioning[0][0], "attention_mask": meta.get("attention_mask"), "max_detections": 64}]
    out = []
    for e in multi:
        emb, mask = e["cond"].to(dev, dtype), e["attention_mask"]
        mask = torch.ones(emb.shape[:2], dtype=torch.int64, device=dev) if mask is None else mask.to(dev)
        out.append((emb, mask, int(e.get("max_detections", 1))))
    return out


class UAISegmentText:
    """What a text names - also the small ones - and the parts each match is made of."""
    CATEGORY = "UnstableAI"
    RETURN_TYPES = ("IMAGE", "IMAGE")
    RETURN_NAMES = ("packed_matches", "packed_parts")
    FUNCTION = "run"
    DESCRIPTION = ("Finds what a text names with SAM 3 / 3.1, looking at the whole picture and at enlarged tiles, and splits every "
                   "match into its parts. Masks are packed as in UAI Segment Subjects.")

    @classmethod
    def INPUT_TYPES(cls):
        return {"required": {
            "model": ("MODEL",), "image": ("IMAGE",), "conditioning": ("CONDITIONING", {"tooltip": "The text, from CLIP Text Encode with the checkpoint's CLIP"}),
            "threshold": ("FLOAT", {"default": 0.5, "min": 0.0, "max": 1.0, "step": 0.01, "tooltip": "How sure the model has to be that something is what the text says"}),
            "detail": ("INT", {"default": 65, "min": 0, "max": 100, "tooltip": "0: the matches only. Higher: smaller matches, and more and finer parts"}),
            "max_masks": ("INT", {"default": 240, "min": 24, "max": 240})}}

    @torch.no_grad()
    def run(self, model, image, conditioning, threshold, detail, max_masks):
        sam = getattr(model.model, "diffusion_model", None)
        if not hasattr(sam, "forward_segment"):
            raise ValueError("UAI Segment Text needs a SAM 3 / 3.1 checkpoint (Load Checkpoint: sam3.1_multiplex_fp16.safetensors).")
        mm.load_model_gpu(model)
        dev, dtype = mm.get_torch_device(), model.model.get_dtype()
        opt, img = settings(detail), image[:1, ..., :3]
        _, H, W, _ = img.shape
        whole = (0.0, 0.0, 1.0, 1.0)
        rects, tops = [whole] + tile_rects(opt["tiles"]), 6 + round(6 * detail / 100)
        bar = comfy.utils.ProgressBar(len(rects) + tops + 2)

        def frame(rect):
            x0, y0, x1, y1 = round(rect[0] * W), round(rect[1] * H), round(rect[2] * W), round(rect[3] * H)
            return comfy.utils.common_upscale(img[:, y0:y1, x0:x1].movedim(-1, 1), SIZE, SIZE, "bilinear", crop="disabled").to(dev, dtype)

        # 1. what the text names. One pool per description, so "2 cars" counts cars only
        prompts = text_prompts(conditioning, dev, dtype)
        pools = [Pool(dev, overlap=0.6, limit=100) for _ in prompts]
        for rect in rects:
            fr, part = frame(rect), (rect[2] - rect[0]) * (rect[3] - rect[1])
            for (emb, mask, _), pool in zip(prompts, pools):
                mm.throw_exception_if_processing_interrupted()
                res = sam(fr, text_embeddings=emb, text_mask=mask, boxes=None, threshold=threshold)
                p, m = res["scores"][0].float().sigmoid().flatten(), res["masks"][0].float()
                m = m.reshape(-1, *m.shape[-2:])
                share = (m > 0).flatten(1).float().mean(1)
                ok = (p > threshold) & (share > 0)
                if part < 1:
                    ok &= ~cut_off(m, rect) & (share < 0.9)
                pool.add(m[ok], p[ok], rect)
            bar.update(1)
        found = Pool(dev, overlap=0.9, limit=100)          # the same thing named twice counts once
        for (_, _, most), pool in zip(prompts, pools):
            keep = pool.score.argsort(descending=True)[:most].tolist()
            for i in keep:
                found.add(pool.items[i][0][None].to(dev).float(), pool.score[i:i + 1], pool.items[i][1])
        view = Sharpener(img, dev)
        matches, parts = Packed(H, W, dev), Packed(H, W, dev)

        # 2. every large match in a close-up: first its outline is redrawn there, then its parts are looked for
        areas = [m for m in (view.full(*found.items[i]) for i in found.largest_first(100)) if m.any()]
        pool, target = Pool(dev), 160 + 9 * detail         # target: points inside a match
        for k in range(tops):
            if k < len(areas):
                rect, (x0, y0, x1, y1) = close_up(areas[k])
                if min(x1 - x0, y1 - y0) >= 24:
                    near = features(sam, frame(rect))
                    better = view.full(redraw(sam, near, areas[k][y0:y1, x0:x1]), rect)
                    if (better & areas[k]).sum() > 0.7 * (better | areas[k]).sum():          # else it drew something else
                        areas[k] = better
                    if detail > 0:
                        pts = points_inside(areas[k][y0:y1, x0:x1], target, dev, dtype)
                        ask(sam, near, pts, rect, pool, opt, min(opt["min_area"], (x1 - x0) * (y1 - y0) / (H * W) * 0.2))
            bar.update(1)
        for m in areas:
            matches.put(m)
        if areas and detail > 0:
            union = torch.stack(areas).any(0)
            if len(areas) > tops:
                rest = torch.stack(areas[tops:]).any(0)
                ask(sam, features(sam, frame(whole)), points_inside(rest, target, dev, dtype), whole, pool, opt, opt["min_area"] * 0.3)
            small = F.interpolate(torch.stack(areas)[:, None].float(), size=(Pool.GRID, Pool.GRID), mode="area")[:, 0].flatten(1)
            for i in pool.largest_first(max_masks):
                g = pool.shape[i]
                n = g.sum()
                same = torch.minimum(small, g[None]).sum(1) / torch.maximum(small, g[None]).sum(1).clamp(min=1e-6)
                if (g * (small.max(0).values > 0.3)).sum() < 0.8 * n or same.max() > 0.85:       # outside the matches, or a match itself
                    continue
                m = view.full(*pool.items[i]) & union
                if parts.count < max_masks and m.any():
                    parts.put(m)
        bar.update(1)
        print(f"[UnstableAI] SAM 3: {matches.count} matches, {parts.count} parts (detail {detail}, {len(rects) - 1} tiles)")
        return (matches.batch(), parts.batch())
