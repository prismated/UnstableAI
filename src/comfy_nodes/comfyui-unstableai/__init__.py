"""UnstableAI's own ComfyUI nodes (installed by UnstableAI's Manager › Node packs; updated with UnstableAI).

Regional attention for MOSS-Image (single-stream DiT): instead of one full prediction per region blended by masks
(which stitches different scenes together at the region borders), the main prompt and every region's prompt run
in ONE prediction. Their texts are joined into one sequence and an attention mask decides who sees whom:

  - picture tokens see all picture tokens          -> one coherent scene (bodies, light, composition)
  - picture tokens in region i see region i's text -> where regions overlap, they see both (attention adds up)
  - picture tokens outside every region see the main prompt
  - each text segment sees only itself (also in the text refiner), and region i's text reads only region i's area

Every segment keeps the text positions (RoPE) it would have on its own: each one ends right before the picture.

Splitting a picture into its subjects with SAM 3 (the Select tool): see segment.py.

Shape hint for TripoSplat (image -> 3D gaussian splat): see shapecue.py and UAI_TripoSplatShapeGuide below."""
import math

import torch
import torch.nn.functional as F

import comfy.ldm.flux.math
import comfy.ldm.modules.attention as attn
import comfy.patcher_extension

NODE_VERSION = "1.10.0"
WRAPPER_KEY = "uai_regional_attention"
NEG = -1.0e4          # "never": far below any attention logit, finite so no row turns into NaN


def _weight_bias(w, dtype):
    """Attention bias for a 0..1 weight: log(w), and 'never' below 0.001."""
    w = w.float()
    return torch.where(w > 1e-3, torch.log(w.clamp(min=1e-3)), torch.full_like(w, NEG)).to(dtype)


class RegionalState:
    """What the wrapper and the attention override share (one per patched model)."""

    def __init__(self, lengths, masks, strengths, fingerprint):
        self.lengths = lengths            # [base, region 1, ...] token counts of the joined text
        self.total = sum(lengths)
        self.masks = masks                # region masks, float (1, h, w) each, at any size
        self.strengths = strengths
        self.fingerprint = fingerprint    # the joined text's first tokens: recognises our conditioning
        self._cache = {}

    def matches(self, context):
        """Per batch item: is this our joined conditioning?"""
        if context is None or context.ndim != 3 or context.shape[1] != self.total:
            return [False] * (0 if context is None else context.shape[0])
        fp = self.fingerprint.to(device=context.device, dtype=torch.float32)
        n, d = fp.shape
        out = []
        for b in range(context.shape[0]):
            c = context[b, :n, :d].float()
            out.append(bool(torch.allclose(c, fp, rtol=2e-2, atol=2e-2 * (fp.abs().mean().item() + 1e-6))))
        return out

    def masks_at(self, h, w, device):
        key = (h, w, str(device))
        if key not in self._cache:
            ms = []
            for m in self.masks:
                mm = m.to(device=device, dtype=torch.float32)
                if mm.ndim == 2:
                    mm = mm[None]
                mm = F.interpolate(mm[:1, None], size=(h, w), mode="area")[0, 0]
                ms.append(mm.clamp(0, 1).flatten())
            self._cache = {key: ms}
        return self._cache[key]

    def build(self, hw_h, hw_w, ours, device, dtype):
        """Additive masks for the joined sequence [picture (h*w) | base text | region texts]:
        main blocks (1 or B, 1, N, N) and the text refiner (…, 1, T, T)."""
        hw, T = hw_h * hw_w, self.total
        ms = self.masks_at(hw_h, hw_w, device)
        seg = []
        s = 0
        for n in self.lengths:
            seg.append((s, s + n))
            s += n
        # text refiner: each segment attends only to itself
        txt = torch.full((T, T), NEG, device=device, dtype=dtype)
        for a, b in seg:
            txt[a:b, a:b] = 0
        N = hw + T
        m = torch.zeros((N, N), device=device, dtype=dtype)
        m[hw:, hw:] = txt
        union = torch.zeros(hw, device=device)
        for mm in ms:
            union = torch.maximum(union, mm)
        # picture -> text: the main prompt where no region is, each region's prompt in its own (soft) area
        a, b = seg[0]
        m[:hw, hw + a:hw + b] = _weight_bias(1.0 - union, dtype)[:, None]
        for (a, b), mm, st in zip(seg[1:], ms, self.strengths):
            m[:hw, hw + a:hw + b] = _weight_bias((mm * st).clamp(max=1.0), dtype)[:, None] + (math.log(st) if st > 1 else 0.0)
            # region text reads only its own area of the picture
            m[hw + a:hw + b, :hw] = _weight_bias(mm, dtype)[None, :]
        if all(ours):
            return m[None, None], txt[None, None]
        # a batch that mixes our conditioning with another one (e.g. cond + uncond of the same length)
        B = len(ours)
        mb = torch.zeros((B, 1, N, N), device=device, dtype=dtype)
        tb = torch.zeros((B, 1, T, T), device=device, dtype=dtype)
        for i, o in enumerate(ours):
            if o:
                mb[i, 0], tb[i, 0] = m, txt
        return mb, tb


def _fit(mask, q_len, k_len):
    """Pad a (…, N, N) mask with zeros for extra query / key tokens (references ride along after the text)."""
    n_q, n_k = mask.shape[-2], mask.shape[-1]
    if n_q == q_len and n_k == k_len:
        return mask
    return F.pad(mask, (0, max(0, k_len - n_k), 0, max(0, q_len - n_q)))[..., :q_len, :k_len]


def make_override(state):
    def override(func, q, k, v, heads, mask=None, **kwargs):
        to = kwargs.get("transformer_options") or {}
        r = to.get("uai_regional")
        if r is None:
            return func(q, k, v, heads, mask=mask, **kwargs)
        q_len, k_len = q.shape[1], k.shape[1]
        if q_len == state.total and k_len == state.total:
            extra = r["text"]                                     # text refiner
        elif q_len >= r["n"]:
            extra = _fit(r["main"], q_len, k_len)                 # picture + text (+ references)
        else:
            return func(q, k, v, heads, mask=mask, **kwargs)
        extra = extra.to(q.dtype)
        mask = extra if mask is None else mask.to(q.dtype) + extra
        # a backend that takes full (B, heads, Lq, Lk) masks: PyTorch's scaled dot product attention
        return attn.attention_pytorch(q, k, v, heads, mask=mask, **kwargs)
    return override


def make_wrapper(state):
    def wrapper(executor, x, timestep, context, transformer_options, **kwargs):
        model = executor.class_obj
        ours = state.matches(context)
        if not any(ours) or x.ndim != 4:
            return executor(x, timestep, context, transformer_options, **kwargs)
        H, W = x.shape[-2], x.shape[-1]
        main, txt = state.build(H, W, ours, x.device, x.dtype)
        transformer_options = dict(transformer_options)
        transformer_options["uai_regional"] = {"main": main, "text": txt, "n": H * W + state.total}
        orig_rope = model.rope
        if all(ours):
            # every segment ends right before the picture, as it would on its own
            pos = torch.cat([torch.arange(state.total - n, state.total, dtype=torch.float32) for n in state.lengths])

            def rope(h, w, text_len, device, to={}, ref_shapes=(), f_offset=0):
                pe = orig_rope(h, w, text_len, device, to, ref_shapes, f_offset)
                if h * w == 0 or text_len != state.total:
                    return pe
                ids = torch.zeros(1, text_len, 4, device=device, dtype=torch.float32)
                ids[0, :, 1] = pos.to(device) + f_offset
                tpe = torch.cat([comfy.ldm.flux.math.rope(ids[..., i], d, 10000) for i, d in enumerate(model.rope_axes_dim)], dim=-3)
                tpe = tpe.unsqueeze(1).transpose(1, 2).to(pe.dtype)
                pe = pe.clone()
                pe[:, h * w:h * w + text_len] = tpe
                return pe
            model.rope = rope
        try:
            return executor(x, timestep, context, transformer_options, **kwargs)
        finally:
            if "rope" in model.__dict__:
                del model.rope
    return wrapper


class UAIRegionalPrompt:
    @classmethod
    def INPUT_TYPES(cls):
        return {"required": {"conditioning": ("CONDITIONING",), "mask": ("MASK",),
                             "strength": ("FLOAT", {"default": 1.0, "min": 0.0, "max": 10.0, "step": 0.05})},
                "optional": {"regions": ("UAI_REGIONS",)}}
    RETURN_TYPES = ("UAI_REGIONS",)
    FUNCTION = "add"
    CATEGORY = "UnstableAI"
    DESCRIPTION = "One region for UAI Regional Attention: its prompt, its painted mask (overlaps with other regions are fine) and its strength."

    def add(self, conditioning, mask, strength, regions=None):
        return ((list(regions or []) + [{"cond": conditioning, "mask": mask, "strength": float(strength)}]),)


class UAIRegionalAttentionMOSS:
    @classmethod
    def INPUT_TYPES(cls):
        return {"required": {"model": ("MODEL",), "conditioning": ("CONDITIONING",), "regions": ("UAI_REGIONS",)}}
    RETURN_TYPES = ("MODEL", "CONDITIONING")
    FUNCTION = "apply"
    CATEGORY = "UnstableAI"
    DESCRIPTION = ("Regional prompts for MOSS-Image in one prediction: the main prompt and the regions' prompts are joined, "
                   "and attention masking keeps each prompt in its area (overlaps get both). Use its CONDITIONING as the positive.")

    def apply(self, model, conditioning, regions):
        dm = getattr(model.model, "diffusion_model", None)
        if dm is None or not hasattr(dm, "rope") or not hasattr(dm, "text_embedder") or not hasattr(dm, "rope_axes_dim"):
            raise ValueError("UAI Regional Attention: this is not a MOSS-Image model.")
        if not regions:
            return (model, conditioning)
        base_t, base_d = conditioning[0][0], dict(conditioning[0][1])
        parts, lengths, biases = [base_t], [base_t.shape[1]], [base_d.get("context_attention_bias")]
        masks, strengths = [], []
        for r in regions:
            t, d = r["cond"][0][0], r["cond"][0][1]
            if t.shape[-1] != base_t.shape[-1]:
                raise ValueError("UAI Regional Attention: a region's conditioning comes from another text encoder.")
            if t.shape[0] != base_t.shape[0]:
                t = t[:1].expand(base_t.shape[0], -1, -1)
            parts.append(t.to(base_t.dtype))
            lengths.append(t.shape[1])
            biases.append(d.get("context_attention_bias"))
            masks.append(r["mask"].detach().float().cpu())
            strengths.append(max(0.0, float(r["strength"])))
        joined = torch.cat(parts, dim=1)
        if any(b is not None for b in biases):
            base_d["context_attention_bias"] = torch.cat([b if b is not None else torch.zeros(joined.shape[0], n)
                                                          for b, n in zip(biases, lengths)], dim=1)
        fp = joined[0, :min(4, joined.shape[1]), :min(32, joined.shape[2])].detach().float().cpu().clone()
        state = RegionalState(lengths, masks, strengths, fp)
        m = model.clone()
        m.add_wrapper_with_key(comfy.patcher_extension.WrappersMP.DIFFUSION_MODEL, WRAPPER_KEY, make_wrapper(state))
        to = m.model_options.setdefault("transformer_options", {})
        to["optimized_attention_override"] = make_override(state)
        return (m, [[joined, base_d]] + [list(c) for c in conditioning[1:]])


# ---------------------------------------------------------------------------------------------------------------
# TripoSplat shape hint
from . import shapecue  # noqa: E402

SHAPE_CHOICES = ["auto (from the description)"] + [f"{k} – {v[0]}" for k, v in shapecue.SHAPES.items()]


class UAITripoSplatShapeGuide:
    """TripoSplat reads only the picture. This node tells it what volume the object is: the description (or the shape
    chosen) becomes the object's silhouette rendered as grey clay with that volume's shading (dome, cylinder, flat
    faces ...); its DINOv3 features are blended into the picture's by `strength`. Colours still come from the picture."""

    @classmethod
    def INPUT_TYPES(cls):
        return {"required": {
            "positive": ("CONDITIONING", {"tooltip": "positive from TripoSplat Conditioning"}),
            "clip_vision": ("CLIP_VISION", {"tooltip": "the same DINOv3 encoder TripoSplat Conditioning uses"}),
            "image": ("IMAGE", {"tooltip": "the original picture (before TripoSplat Preprocess Image)"}),
            "mask": ("MASK", {"tooltip": "the object mask TripoSplat Preprocess Image gets (1 = object)"}),
            "description": ("STRING", {"multiline": True, "default": "",
                                       "tooltip": "What the object is or how it is shaped: 'a headband', 'toy car', 'round head', "
                                                  "'cubic', 'tubular', 'ring' ... Words about the shape itself decide first."}),
            "shape": (SHAPE_CHOICES, {"tooltip": "auto = from the description; or choose the volume directly"}),
            "strength": ("FLOAT", {"default": 0.3, "min": 0.0, "max": 1.0, "step": 0.05,
                                   "tooltip": "How much the shape hint counts: 0 = off, 0.2-0.4 = a nudge, 1 = only the hint's volume"}),
            "erode_radius": ("INT", {"default": 1, "min": 0, "max": 16, "tooltip": "as in TripoSplat Preprocess Image"}),
            "size": ("INT", {"default": 1024, "min": 256, "max": 4096, "step": 16, "tooltip": "as in TripoSplat Preprocess Image"}),
        }}

    RETURN_TYPES = ("CONDITIONING", "IMAGE", "STRING")
    RETURN_NAMES = ("positive", "hint", "shape")
    FUNCTION = "apply"
    CATEGORY = "UnstableAI"
    DESCRIPTION = ("Shape hint for TripoSplat: turns a description ('headband', 'toy car', 'cubic', 'tubular' ...) into the "
                   "silhouette shaded as that volume and blends its image features into the conditioning by strength.")

    def apply(self, positive, clip_vision, image, mask, description, shape, strength, erode_radius, size):
        try:
            from comfy_extras import nodes_triposplat as T
        except ImportError as e:
            raise ValueError("UAI TripoSplat Shape Guide: this ComfyUI has no TripoSplat – update ComfyUI.") from e
        import comfy.model_management as mm
        import comfy.utils

        key, word = shapecue.resolve(description, shape)
        used = key or "none"
        if word:
            used += f" (from '{word}')"
        size = max(16, (int(size) // 16) * 16)
        B = image.shape[0]
        if mask.dim() == 2:
            mask = mask[None]
        if mask.shape[0] != B:
            mask = comfy.utils.repeat_to_batch_size(mask, B)
        if tuple(mask.shape[1:]) != tuple(image.shape[1:3]):
            mask = F.interpolate(mask[:, None].float(), size=tuple(image.shape[1:3]), mode="bilinear", align_corners=False)[:, 0]
        if key is None or strength <= 0:
            return (positive, torch.zeros((B, size, size, 3)), used if key else "none (no shape word found)")

        hints, prepared = [], []
        for i in range(B):
            a = mask[i].detach().float().cpu().numpy()
            c = torch.from_numpy(shapecue.cue(a, key)).to(image.dtype)
            prepared.append(T._preprocess(c, mask[i].cpu(), int(erode_radius), size))
        prepared = torch.cat(prepared, 0)

        # DINOv3 features of the clay picture, encoded exactly as TripoSplat Conditioning encodes the real one
        mm.load_model_gpu(clip_vision.patcher)
        dev = clip_vision.load_device
        x = prepared.movedim(-1, 1).to(dev)
        mean = torch.tensor(getattr(T, "_DINOV3_MEAN", [0.485, 0.456, 0.406]), device=dev).view(1, 3, 1, 1)
        std = torch.tensor(getattr(T, "_DINOV3_STD", [0.229, 0.224, 0.225]), device=dev).view(1, 3, 1, 1)
        seq = clip_vision.model(pixel_values=((x - mean) / std).float())[0]
        feat = F.layer_norm(seq.float(), seq.shape[-1:]).to(mm.intermediate_device())

        s = float(strength)
        out = []
        for t, d in positive:
            f = feat
            if f.shape[0] != t.shape[0]:
                f = f[:1].expand(t.shape[0], -1, -1)
            if tuple(f.shape[1:]) != tuple(t.shape[1:]):
                raise ValueError("UAI TripoSplat Shape Guide: size differs from the picture's TripoSplat Preprocess Image "
                                 f"({tuple(t.shape)} vs {tuple(f.shape)}) – use the same size and erode radius.")
            out.append([t * (1 - s) + f.to(t.device, t.dtype) * s, dict(d)])
        hints.append(prepared)
        return (out, prepared, used)


class UAITextFallback:
    """The text, or the fallback when the text is empty (a prompt enhancer that answered nothing usable)."""
    CATEGORY = "UnstableAI"
    RETURN_TYPES = ("STRING",)
    FUNCTION = "pick"

    @classmethod
    def INPUT_TYPES(cls):
        return {"required": {"text": ("STRING", {"forceInput": True}),
                             "fallback": ("STRING", {"multiline": True, "default": ""})}}

    def pick(self, text, fallback):
        t = (text or "").strip()
        if not t:
            print("[UnstableAI] the prompt enhancer gave no text; using the prompt as written")
        return (t or fallback,)


NODE_CLASS_MAPPINGS = {"UAI_RegionalPrompt": UAIRegionalPrompt, "UAI_RegionalAttentionMOSS": UAIRegionalAttentionMOSS,
                       "UAI_TripoSplatShapeGuide": UAITripoSplatShapeGuide, "UAI_TextFallback": UAITextFallback}
NODE_DISPLAY_NAME_MAPPINGS = {"UAI_RegionalPrompt": "UAI Regional Prompt",
                              "UAI_RegionalAttentionMOSS": "UAI Regional Attention (MOSS-Image)",
                              "UAI_TripoSplatShapeGuide": "UAI TripoSplat Shape Guide",
                              "UAI_TextFallback": "UAI Text Fallback"}
try:                                    # needs a ComfyUI with SAM 3; an older one still gets the other nodes
    from .segment import UAISegmentSubjects, UAISegmentText
    NODE_CLASS_MAPPINGS["UAI_SegmentText"] = UAISegmentText
    NODE_DISPLAY_NAME_MAPPINGS["UAI_SegmentText"] = "UAI Segment Text (SAM 3)"
    NODE_CLASS_MAPPINGS["UAI_SegmentSubjects"] = UAISegmentSubjects
    NODE_DISPLAY_NAME_MAPPINGS["UAI_SegmentSubjects"] = "UAI Segment Subjects (SAM 3)"
except ImportError as e:
    print(f"[UnstableAI] Segment Subjects is not available in this ComfyUI ({e})")
try:                                    # upscaling and repair helpers (faces, dust, colours, denoise strength)
    from .enhance import NODES as _ENHANCE
    NODE_CLASS_MAPPINGS.update({k: v[0] for k, v in _ENHANCE.items()})
    NODE_DISPLAY_NAME_MAPPINGS.update({k: v[1] for k, v in _ENHANCE.items()})
except ImportError as e:
    print(f"[UnstableAI] The upscaling helpers are not available in this ComfyUI ({e})")
try:                                    # WD Tagger: Danbooru tags for the Prompt helper
    from .tagger import NODES as _TAGGER
    NODE_CLASS_MAPPINGS.update({k: v[0] for k, v in _TAGGER.items()})
    NODE_DISPLAY_NAME_MAPPINGS.update({k: v[1] for k, v in _TAGGER.items()})
except ImportError as e:
    print(f"[UnstableAI] The WD Tagger is not available in this ComfyUI ({e})")
