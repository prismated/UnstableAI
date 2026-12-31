"""Builds ComfyUI API-format graphs for every supported model family.

Graphs are checked against the connected ComfyUI's /object_info while they are
built: unknown inputs are dropped, missing required widget inputs get the
node's own default, and a missing node class produces a readable error instead
of a failed queue. That keeps the app working across ComfyUI versions.
"""
import json
import math
import re
from pathlib import Path

from .comfy import Comfy


NO_SOFT_INPAINT = set()      # family labels where DifferentialDiffusion failed in this session
# families whose VAE (Qwen-Image / Wan 2.1 type, FLUX.2's for MOSS) can leave a faint 2 px pixel grid: their
# decoded pictures go through VAE DeGrid (lunaaispace-eng/ComfyUI-DeGrid) when it is installed
DEGRID_FAMILIES = {"anima", "krea2", "moss", "qwen21", "qwen"}


def degrid(g, comfy, image, fam_key, p):
    """VAE DeGrid right after VAE Decode - before any merge, resize or colour work, as its author asks. In 'auto'
    it measures each picture and passes one without a grid through bit-for-bit."""
    d = p.get("degrid") or {}
    if fam_key not in DEGRID_FAMILIES or d.get("on") is False or not comfy.has("VAEDeGrid"):
        return image
    mode = "manual" if d.get("mode") == "manual" else "auto"
    try:
        limit = max(0.0, min(0.10, float(d.get("limit") if d.get("limit") not in (None, "") else 0.02)))
    except (TypeError, ValueError):
        limit = 0.02
    return out(g.add("VAEDeGrid", image=image, enabled=True, mode=mode, limit=limit,
                     skip_when_clean=d.get("skip") is not False, grid_gain=10.0, grid_view="4x zoom"))
NO_PREFIX_CACHE_OK = False   # set True once ComfyUI's Qwen-Image 2.1 prefix cache is fixed (keeps it on for inpainting)


class BuildError(Exception):
    pass


LINK_TYPES_SKIP = {"INT", "FLOAT", "STRING", "BOOLEAN", "COMBO"}


DYNAMIC_PREFIXES = ("COMFY_AUTOGROW", "COMFY_DYNAMIC")


def _is_dynamic(spec):
    """V3 dynamic inputs (autogrow, dynamic combo): the API uses flat keys like 'images.image_1' for them."""
    return bool(spec) and isinstance(spec[0], str) and spec[0].startswith(DYNAMIC_PREFIXES)


class Graph:
    def __init__(self, comfy: Comfy):
        self.c = comfy
        self.nodes = {}
        self.warnings = []
        self._n = 0

    def warn(self, msg):
        if msg not in self.warnings:
            self.warnings.append(msg)

    def add(self, cls, **inputs):
        """Add a node, returning its id. Use out(id, n) to reference outputs."""
        if not self.c.has(cls):
            raise BuildError(f"ComfyUI has no node '{cls}'. Update ComfyUI or install the node pack that provides it.")
        spec = self.c.inputs(cls)
        clean = {}
        for k, v in inputs.items():
            if v is None:
                continue
            if k not in spec:
                base = k.split(".", 1)[0]
                if "." in k and base in spec and _is_dynamic(spec[base][1]):
                    clean[k] = v      # entry of an autogrow group, e.g. images.image_1
                continue  # otherwise: input does not exist in this ComfyUI version
            opts = Comfy.spec_options(spec[k][1])
            if opts and not isinstance(v, list) and v not in opts and cls != "LoadImage" \
                    and not (cls in ("SnapRefSimple", "SnapRefMoss") and k.startswith("reference")):  # uploads are not in the cached list
                v = self._match_option(cls, k, v, opts)
            clean[k] = v
        for k, (sect, s) in spec.items():
            if sect != "required" or k in clean or _is_dynamic(s):
                continue
            opts = Comfy.spec_options(s)
            meta = s[1] if len(s) > 1 and isinstance(s[1], dict) else {}
            if "default" in meta:
                clean[k] = meta["default"]
            elif opts:
                clean[k] = opts[0]
            elif s and s[0] in ("INT", "FLOAT"):
                clean[k] = meta.get("min", 0)
            elif s and s[0] == "STRING":
                clean[k] = ""
            elif s and s[0] == "BOOLEAN":
                clean[k] = False
            else:
                raise BuildError(f"Node '{cls}' needs an input '{k}' this app does not know how to provide.")
        self._n += 1
        nid = str(self._n)
        self.nodes[nid] = {"class_type": cls, "inputs": clean}
        return nid

    def _match_option(self, cls, key, value, opts):
        if isinstance(value, str):
            norm = value.replace("\\", "/").lower()
            for o in opts:
                if isinstance(o, str) and o.replace("\\", "/").lower() == norm:
                    return o
            base = norm.rsplit("/", 1)[-1]
            for o in opts:
                if isinstance(o, str) and o.replace("\\", "/").lower().rsplit("/", 1)[-1] == base:
                    return o
        self.warn(f"{cls}.{key}: '{value}' is not offered by ComfyUI")
        return value


def out(nid, n=0):
    return [nid, n]


def _load_image(g, name):
    return out(g.add("LoadImage", image=name))


def _img(g, v):
    """An image input: an uploaded file name, or an existing node output (e.g. the tile list)."""
    return v if _is_link(v) else _load_image(g, v)


def _load_mask(g, name):
    return out(g.add("ImageToMask", image=_load_image(g, name), channel="red"))


def _feather_mask(g, m, px):
    """Soft edges for a region mask (where two regions meet, their predictions blend over ~px pixels)."""
    if px <= 0:
        return m
    img = out(g.add("MaskToImage", mask=m))
    img = out(g.add("ImageBlur", image=img, blur_radius=min(31, max(1, px)), sigma=max(0.5, px / 2.5)))
    return out(g.add("ImageToMask", image=img, channel="red"))


UNET_FAMILIES = ("sdxl", "illustrious", "sdxl_vpred", "sd15")


# single-stream DiT families with regional attention from UnstableAI's own node pack (comfy_nodes/comfyui-unstableai)
DIT_REGION_FAMILIES = {"moss": "UAI_RegionalAttentionMOSS"}


LINEART = "LineArtPreprocessor"           # comfyui_controlnet_aux; white lines on black


def has_lineart(comfy):
    return comfy.has(LINEART) or LINEART in (comfy.options("AIO_Preprocessor", "preprocessor") or [])


def add_lineart(g, comfy, image, resolution):
    """-> the picture's line art, or None without the node pack"""
    if comfy.has(LINEART):
        return out(g.add(LINEART, image=image, coarse="disable", resolution=resolution))
    if has_lineart(comfy):
        return out(g.add("AIO_Preprocessor", image=image, preprocessor=LINEART, resolution=resolution))
    return None


# The preprocessors of the Control layers' main list: node and settings. Without the node: AIO_Preprocessor with the pack's defaults.
PRE_SET = {
    "DepthAnythingV2Preprocessor": ("DepthAnythingV2Preprocessor", {"ckpt_name": "depth_anything_v2_vits.pth"}),
    "DepthAnythingV2Preprocessor:large": ("DepthAnythingV2Preprocessor", {"ckpt_name": "depth_anything_v2_vitl.pth"}),
    LINEART: (LINEART, {"coarse": "disable"}),
    LINEART + ":coarse": (LINEART, {"coarse": "enable"}),
    "AnimeLineArtPreprocessor": ("AnimeLineArtPreprocessor", {}),
    "canny": ("CannyEdgePreprocessor", {"low_threshold": 100, "high_threshold": 200}),
    "HEDPreprocessor": ("HEDPreprocessor", {"safe": "disable"}),
    "PiDiNetPreprocessor": ("PiDiNetPreprocessor", {"safe": "disable"}),
    "FakeScribblePreprocessor": ("FakeScribblePreprocessor", {"safe": "disable"}),
    "Scribble_PiDiNet_Preprocessor": ("Scribble_PiDiNet_Preprocessor", {"safe": "disable"}),
    "M-LSDPreprocessor": ("M-LSDPreprocessor", {"score_threshold": 0.1, "dist_threshold": 20.0}),
    "DWPreprocessor": ("DWPreprocessor", {"detect_hand": "enable", "detect_body": "enable", "detect_face": "enable"}),
    "MediaPipe-FaceMeshPreprocessor": ("MediaPipe-FaceMeshPreprocessor", {"max_faces": 1, "min_confidence": 0.5}),
}


def redraw_start(denoise, scheduler=""):
    """Where a redraw with this denoise begins, as ComfyUI's ControlNet nodes count (0 = pure noise, 1 = finished)."""
    d = min(1.0, max(0.0, float(denoise)))
    if d >= 0.999:
        return 0.0
    if scheduler != "karras":
        return 1.0 - d
    ac, sig = 1.0, []                      # Karras steps are not even: the noise level it starts at, looked up in SDXL's (and SD 1.5's) table
    for i in range(1000):
        b = (0.00085 ** 0.5 + (0.012 ** 0.5 - 0.00085 ** 0.5) * i / 999) ** 2
        ac *= 1 - b
        sig.append(math.sqrt((1 - ac) / ac))
    hi, lo = sig[-1] ** (1 / 7), sig[0] ** (1 / 7)
    s0 = (hi + (1 - d) * (lo - hi)) ** 7
    return 1.0 - next(i for i, s in enumerate(sig) if s >= s0 - 1e-9) / 999


def preprocessors(comfy):
    """What the Preprocessor list offers in this ComfyUI."""
    aio = [x for x in comfy.options("AIO_Preprocessor", "preprocessor") if x != "none"]
    pre = [k for k, (node, _) in PRE_SET.items() if comfy.has(node) or (k == "canny" and comfy.has("Canny")) or k in aio]
    return ["none"] + pre + [x for x in aio if x not in pre and x != "CannyEdgePreprocessor"]


def drop_faint(g, comfy, image, width, height):
    """Almost black noise in a line map to pure black (as generate.clean_lines, but inside the workflow)"""
    if not all(comfy.has(n) for n in ("ImageToMask", "ThresholdMask", "EmptyImage", "ImageCompositeMasked")):
        return image
    keep = out(g.add("ThresholdMask", mask=out(g.add("ImageToMask", image=image, channel="red")), value=0.045))
    black = out(g.add("EmptyImage", width=width, height=height, batch_size=1, color=0))
    return out(g.add("ImageCompositeMasked", destination=black, source=image, x=0, y=0, resize_source=True, mask=keep))


def add_preprocessor(g, comfy, image, pre, resolution):
    """One preprocessor at the picture's own size (resolution = its short side) -> image, or None without the node pack"""
    node, kw = PRE_SET.get(pre, (None, {}))
    if node and comfy.has(node):
        return out(g.add(node, image=image, resolution=resolution, **kw))
    if pre == "canny":
        return out(g.add("Canny", image=image, low_threshold=0.4, high_threshold=0.8))
    if comfy.has("AIO_Preprocessor"):
        return out(g.add("AIO_Preprocessor", image=image, preprocessor=pre.split(":")[0], resolution=resolution))
    return None


def dit_region_attention(comfy, fam_key, want="auto"):
    node = DIT_REGION_FAMILIES.get(fam_key)
    return bool(node) and want != "mask" and comfy.has(node) and comfy.has("UAI_RegionalPrompt")


def region_method(comfy, fam_key, fam, want="auto"):
    """'attention' (Acly's comfyui-tooling-nodes, SDXL-type models), 'dit' (UnstableAI's regional attention for
    single-stream DiTs: MOSS-Image) or 'mask' (mask blending)."""
    if dit_region_attention(comfy, fam_key, want):
        return "dit"
    has = all(comfy.has(n) for n in ("ETN_AttentionMask", "ETN_DefineRegion", "ETN_BackgroundRegion"))
    unet = fam_key in UNET_FAMILIES or fam.get("arch") in ("sdxl", "sd15")
    if want == "mask" or not has or not unet:
        return "mask"
    return "attention"


MAX_ENCODER_IMAGES = 16      # TextEncodeQwenImage21 names its slots image_1 ... image_16


def _image_keys(g, spec, n):
    """Input names for n reference images on a family encoder node, in slot order."""
    dyn = next((k for k, (_sect, s) in spec.items() if _is_dynamic(s) and "image" in k), None)
    keys = []
    for i in range(1, n + 1):
        if f"image_{i}" in spec:
            keys.append(f"image_{i}")
        elif f"image{i}" in spec:
            keys.append(f"image{i}")
        elif dyn:
            keys.append(f"{dyn}.image_{i}")        # autogrow group (current ComfyUI)
        else:
            keys.append(f"image_{i}")              # older builds that grow inputs without listing them
    return keys


def _clip_text(g, clip, text):
    """CLIPTextEncode with A1111's BREAK: every part between BREAKs (the word in capitals) is encoded as its own
    75-token chunk and the chunks are joined (ConditioningConcat) - so one character's tags don't bleed into the
    next one's in SDXL / Illustrious prompts."""
    parts = [x.strip(" ,\n") for x in re.split(r"\s*\bBREAK\b\s*", text or "")]
    parts = [x for x in parts if x]
    if len(parts) < 2 or not g.c.has("ConditioningConcat"):
        return out(g.add("CLIPTextEncode", clip=clip, text=re.sub(r"\s*\bBREAK\b\s*", ", ", text or "").strip(" ,") if len(parts) >= 2 else text))
    cond = out(g.add("CLIPTextEncode", clip=clip, text=parts[0]))
    for x in parts[1:]:
        nxt = out(g.add("CLIPTextEncode", clip=clip, text=x))
        cond = out(g.add("ConditioningConcat", conditioning_to=cond, conditioning_from=nxt))
    return cond


MOSS_EDIT = "TextEncodeMOSSImageEdit"


def moss_edit_loras(comfy):
    """Edit LoRAs for MOSS-Image in models/loras, the one of the official workflow first."""
    files = [f for f in (comfy.options("LoraLoaderModelOnly", "lora_name") or []) if re.search(r"moss[_-]?image[_-]?edit", f, re.I)]
    return sorted(files, key=lambda f: ("edit_lora_rank_64" not in f.lower(), f.lower()))


def image_names(text):
    """image_2, image2, <image 2>, <Picture 2> -> "image 2", the wording edit LoRAs were trained on; and the numbers named."""
    text = re.sub(r"<\s*(?:[Ii]mage|[Ii]mg|[Pp]icture)[\s_#-]*(\d{1,2})\s*>|\b(?:[Ii]mage|[Ii]mg)[\s_#-]*(\d{1,2})\b|\bPicture[\s_#-]*(\d{1,2})\b",
                  lambda m: f"image {next(x for x in m.groups() if x)}", text or "")
    return text, [int(n) for n in re.findall(r"\bimage (\d{1,2})\b", text)]


def moss_edit(g, comfy, p, model, imgs, cfg_value):
    """MOSS-Image edited by instruction, as in ComfyUI's official workflow: the edit LoRA on the model, the pictures in
    order (image 1, image 2 ...) in the encoder node of every prompt, skip-layer guidance on block 22 when CFG is
    above 1. Returns (model, what _encode needs)."""
    o = p["moss_edit"]
    if not comfy.has(MOSS_EDIT):
        raise BuildError("MOSS Edit needs a newer ComfyUI (0.43 or later): it has no 'Text Encode MOSS-Image Edit' node.")
    if not any(re.search(r"moss[_-]?image[_-]?edit", l.get("name") or "", re.I) and l.get("enabled", True) for l in p.get("loras", [])):
        have = comfy.options("LoraLoaderModelOnly", "lora_name") or []
        lora = o.get("lora") if o.get("lora") in have else next(iter(moss_edit_loras(comfy)), None)
        if not lora:
            raise BuildError("MOSS Edit needs its LoRA in models/loras: File › Model Manager › MOSS-Image › Image Edit LoRA.")
        model = out(g.add("LoraLoaderModelOnly", model=model, lora_name=lora, strength_model=_unit(o.get("strength"))))
    if o.get("slg", True) is not False and cfg_value > 1.0 and comfy.has("SkipLayerGuidanceDiTSimple"):
        model = out(g.add("SkipLayerGuidanceDiTSimple", model=model, double_layers="", single_layers="22",
                          start_percent=0.0, end_percent=1.0))
    formats = comfy.options(MOSS_EDIT, "edit_format") or []
    fmt = o.get("format") if o.get("format") in formats else "Moss-Image-Edit"
    return model, {"images": imgs, "format": fmt}


def _encode(g, fam, clip, text, vae=None):
    """Text conditioning for one prompt (regional prompts), using the family's encoder node when it has one.
    MiniMax H3: every prompt is read together with the same pictures (g.enc_images) at the same size."""
    edit = getattr(g, "moss_edit", None)
    if edit:                 # every prompt (main, negative, regional) sees the same pictures
        spec = g.c.inputs(MOSS_EDIT)
        dyn = next((k for k, (_s, v) in spec.items() if _is_dynamic(v)), "images")
        return out(g.add(MOSS_EDIT, clip=clip, prompt=text, vae=vae, edit_format=edit["format"],
                         **{f"{dyn}.image_{i}": im for i, im in enumerate(edit["images"])}))
    enc = fam.get("encoder")
    if enc and g.c.has(enc):
        spec = g.c.inputs(enc)
        kw = {"clip": clip, ("prompt" if "prompt" in spec else "text"): text}
        if "vae" in spec and vae is not None:
            kw["vae"] = vae
        if fam.get("h3"):
            kw.update(getattr(g, "enc_extra", None) or {})
            imgs = getattr(g, "enc_images", None) or []
            for key, img in zip(_image_keys(g, spec, len(imgs)), imgs):
                kw[key] = img
        return out(g.add(enc, **kw))
    return _clip_text(g, clip, text)


def _encode_pair(g, fam, clip, pos_text, neg_text, vae=None, images=None, extra=None):
    """Positive + negative conditioning. Encoders that take both prompts and the reference images in one node
    (TextEncodeQwenImage21: outputs positive, negative, latent) are used as one node."""
    if getattr(g, "moss_edit", None):
        return _encode(g, fam, clip, pos_text, vae), _encode(g, fam, clip, neg_text, vae)
    enc = fam.get("encoder")
    if not (enc and g.c.has(enc)):
        return _clip_text(g, clip, pos_text), _clip_text(g, clip, neg_text)
    spec = g.c.inputs(enc)
    kw = {"clip": clip, ("prompt" if "prompt" in spec else "text"): pos_text}
    both = "negative_prompt" in spec
    if both:
        kw["negative_prompt"] = neg_text
    if "vae" in spec and vae is not None:
        kw["vae"] = vae
    for k, v in (extra or {}).items():
        if k in spec:
            kw[k] = v
    forced = {}
    if images:
        most = int(fam.get("max_images") or MAX_ENCODER_IMAGES)
        if len(images) > most:
            g.warn(f"{fam.get('label', enc)} takes up to {most} pictures; the rest are skipped.")
            images = images[:most]
        for key, img in zip(_image_keys(g, spec, len(images)), images):
            if key in spec or "." in key:
                kw[key] = img
            else:
                forced[key] = img
    node = g.add(enc, **kw)
    g.nodes[node]["inputs"].update(forced)
    pos = out(node, 0)
    neg = out(node, 1) if both else _encode(g, fam, clip, neg_text, vae)
    return pos, neg


IPA_ENCODERS = {            # UI key -> text to look for in the Unified Loader presets
    "vit_h": ["STANDARD"], "vit_h_plus": ["PLUS (high"], "vit_g": ["VIT-G"],
}
IPA_MODES = {               # UI key -> IPAdapterAdvanced weight_type candidates
    "full": ["linear"],
    "style_low": ["style transfer"],
    "style_strong": ["strong style transfer"],
    "style_comp": ["style and composition"],
    "style_only": ["style transfer precise", "style transfer"],
    "comp_only": ["composition"],
    "comp_precise": ["composition precise", "composition"],
}


class IPAdapters:
    """Chains IP-Adapter references onto the model (ComfyUI_IPAdapter_plus)."""

    def __init__(self, g):
        self.g, self.loaded = g, {}
        c = g.c
        self.ok = c.has("IPAdapterUnifiedLoader") and (c.has("IPAdapterAdvanced") or c.has("IPAdapter"))
        self.adv = c.has("IPAdapterAdvanced")

    def _load_file(self, ipa_file, clipv):
        """A chosen IP-Adapter file (models/ipadapter) + image encoder (models/clip_vision) - e.g. an
        Illustrious / NoobAI IP-Adapter that the presets do not know."""
        g, c = self.g, self.g.c
        opts = c.options("CLIPVisionLoader", "clip_name")
        if clipv in ("@vit-h", "@vit-g"):        # "ViT-H" / "ViT-G" in the menu: find the file
            want = clipv[-1]
            clipv = guess_clip_vision(ipa_file, opts, want)
            if not clipv:
                raise BuildError(f"No ViT-{'bigG' if want == 'g' else 'H'} image encoder in models/clip_vision "
                                 f"(e.g. {'CLIP-ViT-bigG-14-laion2B-39B-b160k' if want == 'g' else 'CLIP-ViT-H-14-laion2B-s32B-b79K'}"
                                 f".safetensors, or clip_vision_{want}.safetensors).")
        if not clipv:
            clipv = guess_clip_vision(ipa_file, opts)
            if clipv:
                g.warn(f"IP-Adapter '{ipa_file}': image encoder not chosen, using '{clipv}'.")
        if not clipv:
            raise BuildError(f"IP-Adapter '{ipa_file}' needs an image encoder (models/clip_vision) – pick one under the reference.")
        key = ("file", ipa_file, clipv)
        if key not in self.loaded:
            ipa = out(g.add("IPAdapterModelLoader", ipadapter_file=ipa_file))
            cv = out(g.add("CLIPVisionLoader", clip_name=clipv))
            self.loaded[key] = (ipa, cv)
        return self.loaded[key]

    def _style_comp(self, model, ipa, image, w_style, w_comp, start, end, mask, cv=None):
        """Style and composition with their own weights (IPAdapterStyleComposition, same picture for both)."""
        return out(self.g.add("IPAdapterStyleComposition", model=model, ipadapter=ipa, image_style=image, image_composition=image,
                              weight_style=float(w_style), weight_composition=float(w_comp), expand_style=False,
                              combine_embeds="average", start_at=float(start), end_at=float(end), embeds_scaling="V only",
                              attn_mask=mask, clip_vision=cv))

    def apply(self, model, image, enc, mode, weight, mask=None, ipa_file=None, clipv=None,
              w_style=None, w_comp=None, start=0.0, end=1.0):
        g, c = self.g, self.g.c
        start = max(0.0, min(1.0, float(start if start is not None else 0.0)))
        end = max(start, min(1.0, float(end if end is not None else 1.0)))
        # "Style and composition" with two weights: its own node when IPAdapter_plus has it
        split = mode == "style_comp" and (w_style is not None or w_comp is not None) and c.has("IPAdapterStyleComposition")
        ws = float(w_style if w_style is not None else weight)
        wc = float(w_comp if w_comp is not None else weight)
        if ipa_file:
            if not (self.adv and c.has("IPAdapterModelLoader") and c.has("CLIPVisionLoader")):
                g.warn("Choosing an IP-Adapter file needs IPAdapterAdvanced / IPAdapterModelLoader; using the preset instead.")
            else:
                ipa, cv = self._load_file(ipa_file, clipv)
                if split:
                    return self._style_comp(model, ipa, image, ws, wc, start, end, mask, cv)
                types = c.options("IPAdapterAdvanced", "weight_type")
                wt = next((t for t in IPA_MODES.get(mode, ["linear"]) if t in types), "linear")
                return out(g.add("IPAdapterAdvanced", model=model, ipadapter=ipa, clip_vision=cv, image=image,
                                 weight=float(weight), weight_type=wt, start_at=start, end_at=end, attn_mask=mask))
        enc = enc if enc in IPA_ENCODERS else "vit_h_plus"
        if enc not in self.loaded:
            presets = c.options("IPAdapterUnifiedLoader", "preset")
            preset = next((p for p in presets for k in IPA_ENCODERS[enc] if k.lower() in p.lower()), None)
            if preset is None:
                preset = presets[0] if presets else None
                g.warn(f"IP-Adapter preset for '{enc}' not found; using '{preset}'.")
            ld = g.add("IPAdapterUnifiedLoader", model=model, preset=preset)
            model, self.loaded[enc] = out(ld, 0), out(ld, 1)
        if split:
            return self._style_comp(model, self.loaded[enc], image, ws, wc, start, end, mask)
        if self.adv:
            types = c.options("IPAdapterAdvanced", "weight_type")
            wt = next((t for t in IPA_MODES.get(mode, ["linear"]) if t in types), None)
            if wt is None:
                wt = "linear"
                g.warn(f"IP-Adapter influence '{mode}' is not offered by this IPAdapter_plus version; using full image.")
            return out(g.add("IPAdapterAdvanced", model=model, ipadapter=self.loaded[enc], image=image,
                             weight=float(weight), weight_type=wt, start_at=start, end_at=end, attn_mask=mask))
        if mode not in (None, "full"):
            g.warn("IPAdapterAdvanced node not found; influence modes are ignored.")
        return out(g.add("IPAdapter", model=model, ipadapter=self.loaded[enc], image=image, weight=float(weight),
                         start_at=start, end_at=end, weight_type="standard", attn_mask=mask))


def guess_clip_vision(ipa_file, options, kind=None):
    """The image encoder file for an IP-Adapter: kind 'g' / 'h' when chosen as "ViT-G" / "ViT-H" in the UI,
    otherwise from the adapter's name (ViT-bigG for 'vit-g' / 'bigG' / NoobAI-style adapters, else ViT-H)."""
    n = (ipa_file or "").lower().replace("_", "-")
    want_g = kind == "g" if kind in ("g", "h") else any(k in n for k in ("vit-g", "vitg", "bigg", "big-g", "noob"))
    pats = ("bigg", "big-g", "vit-g", "g-14") if want_g else ("vit-h", "h-14", "vith")
    end = "vision-g" if want_g else "vision-h"            # ComfyUI's own names: clip_vision_g / clip_vision_h
    for o in options or []:
        on = o.lower().replace("_", "-").rsplit(".", 1)[0]
        if any(p in on for p in pats) or on.endswith(end):
            return o
    return None


def find_anima_ref(comfy):
    """The one-node 'Anima Ref Adapter' (MODEL + VAE + IMAGE -> MODEL) from ComfyUI-Anima-Ref-Adapter."""
    best = None
    for cls, d in comfy.object_info().items():
        label = f"{cls} {d.get('display_name', '')}".lower().replace(" ", "").replace("_", "")
        if "anima" not in label or "ref" not in label or "adapter" not in label:
            continue
        if any(w in label for w in ("loader", "latent", "guider", "lllite", "control", "experimental")):
            continue
        types = {}
        for sect in ("required", "optional"):
            for k, sp in (d.get("input", {}).get(sect) or {}).items():
                if sp and isinstance(sp[0], str):
                    types[k] = sp[0]
        have = set(types.values())
        if {"MODEL", "IMAGE"} <= have and "MODEL" in (d.get("output") or []):
            if best is None or len(cls) < len(best[0]):
                best = (cls, types)
    return best


def find_snapref(comfy):
    """SnapRef (Advanced) from ArcAnima/SnapRef: several references of one character, Fidelity, char-only mode."""
    d = comfy.object_info().get("SnapRef")
    if not d:
        return None
    inp = d.get("input", {})
    if "adapter" not in (inp.get("required") or {}):
        return None
    return "SnapRef"


def snapref_mix(comfy):
    """True when this SnapRef pack has Mix: every picture in its own mode (character from one, style from another)."""
    return comfy.has("SnapRefSimple") and "mix_roles" in comfy.inputs("SnapRefSimple")


def snapref_two(comfy):
    """True when SnapRef can read two different characters itself (v3 and later: node input + adapter file)."""
    return (find_snapref(comfy) is not None and "two_characters" in comfy.inputs("SnapRef")
            and bool(_snap_file(snapref_files(comfy), "two")))


def snapref_files(comfy):
    """SnapRef adapters for Anima, the one that is used first (MOSS adapters in models/loras are not for this node)."""
    files = [f for f in (comfy.options("SnapRef", "adapter") or []) if "snapref" in f.lower() or "anima_ref_kv" in f.lower()]
    return sorted((f for f in files if "moss" not in f.lower()), key=_snap_rank)


REF_ROLES = ("cs", "char", "style")


def ref_role(r, default="cs"):
    """What a SnapRef reference gives (Anima, MOSS-Image): cs = character + art style, char, style. Older projects have no choice per
    picture: they use the old setting for all of them."""
    k = (r or {}).get("keep")
    return k if k in REF_ROLES else default if default in REF_ROLES else "cs"


# Likeness presets -> each engine's own controls. "close" = the adapters' trained defaults.
#   SnapRef:     weight (linear, per reference), fidelity (1 = every detail), ref guidance only for "exact"
#   Ref Adapter: ref_guidance (4.5 trained default; higher = closer), LoRA strength
LIKENESS = {
    "loose":    {"snap_w": 0.75, "fidelity": 0.55, "snap_guid": None, "rg": 3.0, "strength": 0.85},
    "balanced": {"snap_w": 1.0,  "fidelity": 0.8,  "snap_guid": None, "rg": 4.0, "strength": 1.0},
    "close":    {"snap_w": 1.0,  "fidelity": 1.0,  "snap_guid": None, "rg": 4.5, "strength": 1.0},
    "exact":    {"snap_w": 1.3,  "fidelity": 1.0,  "snap_guid": 6.0,  "rg": 6.0, "strength": 1.15},
}
# The fail-safe ranges (the panel's sliders use the same): outside them the adapters' own cards report
# over-saturation, the reference's pose / framing leaking in, or the prompt no longer being followed.
SAFE = {"weight": (0.0, 1.5), "weight_style": (0.0, 1.0), "fidelity": (0.4, 1.0), "guidance": (1.0, 6.0),
        "end": (0.4, 1.0), "mp": (0.5, 1.5)}


def _num(v, default):
    try:
        return default if v in (None, "") else float(v)
    except (TypeError, ValueError):
        return default


def _safe(key, v):
    lo, hi = SAFE[key]
    return None if v is None else max(lo, min(hi, float(v)))


def _snap_rank(f):
    """v3 stable first (every mode in one file), then its previews, v2s, v2a; BF16 before FP8 (details can differ)."""
    n = f.replace("\\", "/").rsplit("/", 1)[-1].lower()
    m = re.search(r"v(\d+)", n)
    v = int(m.group(1)) if m else 0
    return (-v, 1 if v > 2 and "pre" in n else 0, 0 if "v2s" in n else 1 if "pre" not in n else 2, 1 if "fp8" in n else 0, n)


def _snap_file(files, keep):
    """The SnapRef weights for a mode: Style needs v2s or v3, two characters v3; else the newest."""
    files = sorted(files, key=_snap_rank)
    if keep == "style":
        files = [f for f in files if re.search(r"v2s|v[3-9]", f.lower())]     # the files with a style branch
    elif keep == "two":
        files = [f for f in files if re.search(r"v[3-9]", f.lower())]         # ... with a two-character branch
    return files[0] if files else None


KREA2_LORAS = {"identity": "krea2_identity_edit_v2", "scene": "krea2_identity_edit_v2", "edit": "krea2_general_edit_v2"}
KREA2_POS = {"beside": "beside (right of target)", "aligned": "aligned (trained)"}


SNAPREF_MOSS = "SnapRefMossAdvanced"


def snapref_moss_files(comfy):
    """SnapRef Moss adapters ComfyUI offers (models/snapref_moss, or loras/ files named snapref + moss)."""
    if not comfy.has(SNAPREF_MOSS):
        return []
    return [f for f in (comfy.options(SNAPREF_MOSS, "adapter") or []) if not f.lower().startswith("put an adapter")]


def moss_v4_file(f):
    """SnapRef Moss v4 and later: character, style, and a branch for groups. PRE1 has the character only."""
    return bool(re.search(r"v([4-9]|\d\d)", f.replace("\\", "/").rsplit("/", 1)[-1].lower()))


def moss_v4_node(comfy):
    """The node (4.1.0+) with a role per picture, separate characters and independent strengths."""
    return comfy.has(SNAPREF_MOSS) and "character_strength" in comfy.inputs(SNAPREF_MOSS)


def _unit(v, default=1.0, hi=2.0):
    return max(0.0, min(hi, _num(v, default)))


def moss_snapref(g, comfy, p, model, vae, refs, cfg_value):
    """SnapRef Moss v4 (ArcAnima/SnapRef, comfyui_nodes/snapref_moss): up to eight pictures read into MOSS-Image (a
    MODEL patch). Every picture has its own role ("keep"): the character, the style, or both. The character pictures
    are views of one person, or (multi = separate) one picture each of two to four people.
    A character picture's background is left out: its transparency (Load Image's MASK), else BiRefNet when ComfyUI has
    it, else the node's own (isnetis with onnxruntime, or the whole picture). Style reads the whole picture.
    As evaluated: skip-layer guidance on block 22 for the negative pass when CFG is above 1.
    PRE1 files and older nodes still work, for one character."""
    o = p.get("moss_ref") or {}
    files = snapref_moss_files(comfy)
    if not comfy.has(SNAPREF_MOSS):
        g.warn("MOSS-Image references need the SnapRef Moss node pack (File › Model Manager › Node packs › SnapRef Moss, "
               "then restart ComfyUI); the references were not used.")
        return model
    if not files:
        g.warn("SnapRef Moss: no adapter file – File › Model Manager › MOSS-Image › 'SnapRef Moss v4' "
               "(models/snapref_moss); the references were not used.")
        return model
    node4 = moss_v4_node(comfy)
    files = sorted(files, key=lambda f: (not (node4 and moss_v4_file(f)), "fp8" in f.lower(), f.lower()))
    adapter = o.get("adapter") if o.get("adapter") in files else files[0]
    if not node4 and moss_v4_file(adapter):              # the old node can't read a v4 file
        old = [f for f in files if not moss_v4_file(f)]
        if not old:
            g.warn("SnapRef Moss v4 needs the current node pack: File › Model Manager › Node packs › SnapRef Moss › Update, "
                   "then restart ComfyUI. The references were not used.")
            return model
        adapter = old[0]
    v4 = node4 and moss_v4_file(adapter)
    refs = [dict(r, keep=ref_role(r, "char"), weight=_unit(r.get("weight"))) for r in refs]
    refs = [r for r in refs if r["weight"] > 0]
    if not v4:
        styles = [r for r in refs if r["keep"] == "style"]
        if styles or any(r["keep"] == "cs" for r in refs) or o.get("multi") == "separate":
            g.warn("SnapRef Moss PRE1 reads one character only. For Style, Character & Style and separate characters: "
                   + ("" if node4 else "update the SnapRef Moss node pack (Model Manager › Node packs), restart ComfyUI and ")
                   + "download 'SnapRef Moss v4' (Model Manager › MOSS-Image)."
                   + (" The style picture was not used." if styles else ""))
        refs = [dict(r, keep="char") for r in refs if r["keep"] != "style"]
    if not refs:
        return model
    separate = v4 and o.get("multi") == "separate"
    chars = [r for r in refs if r["keep"] != "style"]
    if separate and len(chars) > 4:
        g.warn(f"SnapRef Moss takes up to four separate characters; the first four of {len(chars)} are used.")
        refs = [r for r in refs if r["keep"] == "style" or any(r is c for c in chars[:4])]
        chars = chars[:4]
    limit = 8 if v4 else 4
    if len(refs) > limit:
        g.warn(f"SnapRef Moss reads up to {limit} pictures; the first {limit} of {len(refs)} are used.")
        refs = refs[:limit]
        chars = [r for r in refs if r["keep"] != "style"]
    strength, fidelity = _unit(o.get("strength")), _unit(o.get("fidelity"), hi=1.0)
    bg = "keep" if o.get("background") == "keep" else "auto"
    kw = dict(model=model, vae=vae, adapter=adapter, strength=strength, fidelity=fidelity)
    panel = len(refs) > 4 and all(not _is_link(r["image"]) for r in refs) and comfy.has("SnapRefMoss")
    if len(refs) > 4 and not panel:
        refs = refs[:4]
    if panel:
        # more than four: the node with its own picture slots. It reads the files (transparency included) and has no
        # inputs for masks, so other backgrounds are removed by its own matting
        roles = [r["keep"] for r in refs]
        for i, r in enumerate(refs, 1):
            kw[f"reference_{i}"], kw[f"weight_{i}"] = r["image"], r["weight"]
        if bg == "keep" or any(k != "style" and not r.get("alpha") for k, r in zip(roles, refs)):
            g.warn("With more than four pictures SnapRef Moss removes the backgrounds itself (that needs onnxruntime in "
                   "ComfyUI; without it whole pictures are read).")
    else:
        bm = None
        if bg == "auto" and comfy.has("RemoveBackground") and comfy.has("LoadBackgroundRemovalModel"):
            if any(r["keep"] != "style" and not (r.get("alpha") and not _is_link(r["image"])) for r in refs):
                names = comfy.options("LoadBackgroundRemovalModel", "bg_removal_name") or []
                name = next((n for n in names if "birefnet" in n.lower()), names[0] if names else None)
                if name:
                    bm = out(g.add("LoadBackgroundRemovalModel", bg_removal_name=name))
        free = 4 - len(refs)
        roles, slot = [], 0
        for r in refs:
            img, keep, mask = _img(g, r["image"]), r["keep"], None
            if keep != "style" and bg == "auto":
                if r.get("alpha") and not _is_link(r["image"]):      # Load Image's MASK: 1 = transparent, as the node wants it
                    mask = [img[0], 1]
                elif bm is not None and (keep == "char" or free > 0):
                    fg = out(g.add("RemoveBackground", bg_removal_model=bm, image=img))
                    mask = out(g.add("InvertMask", mask=fg))         # BiRefNet: the character; the node takes 1 = not read
            # Character & Style with a cut-out: the node paints what is masked white, for the style too. So the picture
            # goes in twice: cut out as the character, whole as the style
            split = keep == "cs" and mask is not None and not r.get("alpha")
            free -= split
            for k, m in ((("char", mask), ("style", None)) if split else ((keep, mask),)):
                slot += 1
                roles.append(k)
                kw[f"image_{slot}"], kw[f"weight_{slot}"] = img, r["weight"]
                if m is not None:
                    kw[f"mask_{slot}"] = m
        kw["background"] = bg
    if v4:
        kinds = set(roles)
        mode = {"char": "Character", "style": "Style", "cs": "Character & Style"}[roles[0]] if len(kinds) == 1 else "Mix"
        kw.update(mode=mode, mix_roles=",".join(roles), style_share=-1.0, multi_character=separate and len(chars) > 1,
                  character_strength=_unit(o.get("char")), style_strength=_unit(o.get("style")))
    model = out(g.add("SnapRefMoss" if panel else SNAPREF_MOSS, **kw))
    if o.get("slg", True) is not False and cfg_value > 1.0 and comfy.has("SkipLayerGuidanceDiTSimple"):
        model = out(g.add("SkipLayerGuidanceDiTSimple", model=model, double_layers="", single_layers="22",
                          start_percent=0.0, end_percent=1.0))
    name = str(p.get("model") or "").lower()
    if name and "base" not in name:
        g.warn("SnapRef Moss is made for MOSS-Image Base; with SFT / few-step models its author has not tested it. "
               "File › Model Manager › MOSS-Image › Base model.")
    return model


def krea2_reference(g, comfy, p, model, vae, ref_imgs, box_img):
    """Krea 2 references with ComfyUI-Krea2Edit (conradlocke's Identity / General Edit V2 LoRAs): each picture is
    fed as clean in-context VAE tokens (Krea2EditModelPatch) and to the Qwen3-VL encoder with the prompt
    (Krea2EditGroundedEncode). Uses (p["krea2_edit"]["use"]):
      identity - a new picture of the person in the first reference (a second one: a second person), from an
                 empty latent or the box; the person is placed "beside" the canvas so it can be restaged freely
      scene    - the person into the box picture: scene = the box (aligned), person = the first reference (beside)
      edit     - the box picture edited by the prompt as an instruction (General Edit); a reference, if any, is the
                 second picture (an object, an outfit …)
    Returns None (with a warning) when something is missing, else {"model", "a", "b", "patch", "grounding"}."""
    o = p.get("krea2_edit") or {}
    use = o.get("use") if o.get("use") in KREA2_LORAS else "identity"
    if not (comfy.has("Krea2EditModelPatch") and comfy.has("Krea2EditGroundedEncode")):
        g.warn("Krea 2 references need the ComfyUI-Krea2Edit node pack (File › Model Manager › Node packs); references skipped.")
        return None
    if use in ("scene", "edit") and box_img is None:
        g.warn("Krea 2: \"" + ("Person into the box picture" if use == "scene" else "Edit the box picture")
               + "\" needs a picture in the box (Canvas); a new picture of the reference is made instead.")
        use = "identity"
    if use in ("identity", "scene") and not ref_imgs:
        g.warn("Krea 2: add the person's photo under References.")
        return None
    # the LoRA for this use, unless it is already in the LoRA slots
    want = KREA2_LORAS[use]
    names = [str(l.get("name") or "") for l in (p.get("loras") or []) if l.get("name")]
    have = [n for n in names if "krea2_identity_edit" in n.lower() or "krea2_general_edit" in n.lower()]
    if len(have) > 1:
        g.warn("Krea 2: both edit LoRAs at full strength turn the picture into noise – use one, or about 0.6 each.")
    if o.get("lora", True) and not any(want in n.lower() for n in have):
        avail = comfy.options("LoraLoaderModelOnly", "lora_name") or []
        hits = sorted((n for n in avail if want in n.replace("\\", "/").lower()), key=lambda n: (len(n), n))
        if hits:
            model = out(g.add("LoraLoaderModelOnly", model=model, lora_name=hits[0], strength_model=1.0))
        else:
            g.warn(f"Krea 2: {want}*.safetensors is not in models/loras – File › Model Manager › Krea 2 downloads it.")
    boost = o.get("boost")
    try:
        boost = float(boost) if boost not in (None, "") else None
    except (TypeError, ValueError):
        boost = None
    pos = KREA2_POS.get(o.get("position"), KREA2_POS["beside"])
    if use == "identity":
        a = ref_imgs[0]
        b = ref_imgs[1] if len(ref_imgs) > 1 else None
        kw = {"ref_boost": boost or 2.0, "ref_boost_a": boost or 2.0, "ref_position": pos, "ref_position_a": pos}
        if len(ref_imgs) > 2:
            g.warn("Krea 2: up to two reference pictures are used (two people); the rest were skipped.")
    elif use == "scene":
        a, b = box_img, ref_imgs[0]
        kw = {"ref_boost": boost or 2.5, "ref_boost_a": 1.0, "ref_position": pos, "ref_position_a": KREA2_POS["aligned"]}
    else:
        a = box_img
        b = ref_imgs[0] if ref_imgs else None
        kw = {"ref_boost": boost or 4.0, "ref_boost_a": boost or 4.0,
              "ref_position": KREA2_POS["aligned"] if b is None else pos, "ref_position_a": KREA2_POS["aligned"]}
    small = out(g.add("ImageScaleToTotalPixels", image=a, upscale_method="area", megapixels=0.25))
    src_lat = out(g.add("VAEEncode", pixels=small, vae=vae))      # replaced by the exact pixel path (vae + source_image)
    patch = g.add("Krea2EditModelPatch", model=model, source_latent=src_lat, vae=vae, source_image=a,
                  source_image_b=b, fit_mode="fit", **kw)
    if b is not None:
        g.nodes[patch]["inputs"]["source_latent_b"] = out(g.add("VAEEncode", pixels=out(g.add(
            "ImageScaleToTotalPixels", image=b, upscale_method="area", megapixels=0.25)), vae=vae))
    try:
        ground = int(o.get("grounding") or 768)
    except (TypeError, ValueError):
        ground = 768
    return {"model": out(patch), "a": a, "b": b, "patch": patch, "grounding": max(256, min(2048, ground)), "use": use}


def _snapref_mixed(g, model, clip, vae, refs, adapter, lk, ar, fid, two=False):
    """SnapRef's Mix: every picture in its own mode. The node reads the uploaded files itself, and has a role and
    a Strength per picture, plus Fidelity; Ref guidance, Appearance and Reference MP do not exist there."""
    if len(refs) > 8:
        g.warn(f"SnapRef takes up to eight pictures; the first eight of {len(refs)} are used.")
        refs = refs[:8]
    kw, held = {}, False
    for i, r in enumerate(refs, start=1):
        style = r["keep"] == "style"
        v = float(r.get("weight", 1.0) or 0) * (1.0 if style else lk["snap_w"])
        sv = _safe("weight_style" if style else "weight", v)
        held = held or abs(sv - v) > 1e-6
        kw["reference" if i == 1 else f"reference_{i}"] = r["image"]
        kw["strength" if i == 1 else f"strength_{i}"] = round(sv, 3)
    if held:
        g.warn("A reference Strength was held at its limit (1 for a style picture, 1.5 for a character picture).")
    off = []
    if (_num(ar.get("guidance"), None) or 0) > 0 or lk["snap_guid"] is not None:
        off.append("Ref guidance")
    if (ar.get("caption") or "").strip():
        off.append("Appearance tags")
    if abs(_num(ar.get("mp"), 1.0) - 1.0) > 1e-6:
        off.append("Reference MP")
    if off:
        g.warn("Not used while the pictures have different roles (SnapRef's Mix has no such setting): " + ", ".join(off) + ".")
    node = g.add("SnapRefSimple", model=model, clip=clip, vae=vae, adapter=adapter, mode="Mix",
                 mix_roles=",".join(r["keep"] for r in refs), two_characters=two,
                 fidelity=fid if fid is not None else lk["fidelity"], **kw)
    return out(node), f"SnapRef Mix ({adapter}, {' + '.join(r['keep'] for r in refs)}{', two characters' if two else ''})"


def anima_reference(g, comfy, model, clip, vae, refs, load, ar, cfg_value=4.5):
    """Patch the Anima model with the reference(s). refs: {"image", "weight" (Strength, 1 = as trained), "keep"
    (cs / char / style: what THIS picture gives)}; load(name) -> image node output. Pictures of one character, by
    one artist, or one stitched image of two characters. ar: the panel's options. Every value is held inside its
    safe range. Returns (model, description)."""
    snap, adapter = find_snapref(comfy), find_anima_ref(comfy)
    engine = ar.get("engine") or "auto"
    snap_files = snapref_files(comfy) if snap else []
    ad_cls = adapter[0] if adapter else None
    ad_files = comfy.options(ad_cls, "lora_name") if ad_cls else []
    ad_snap = [f for f in ad_files if "snapref" in f.lower()]
    lk = LIKENESS.get(ar.get("likeness") or "close", LIKENESS["close"])
    refs = [dict(r, keep=ref_role(r, ar.get("keep"))) for r in refs]
    mp = _safe("mp", _num(ar.get("mp"), 1.0))
    rg = _num(ar.get("guidance"), None)
    rg = None if rg is not None and rg <= 0 else _safe("guidance", rg)        # 0 / blank = off (SnapRef) / auto
    fid = _safe("fidelity", _num(ar.get("fidelity"), None))
    rend = _safe("end", _num(ar.get("end"), 1.0))
    caption = (ar.get("caption") or "").strip()
    use_snap = snap and snap_files and engine in ("auto", "snapref")
    if engine == "snapref" and not use_snap:
        g.warn("SnapRef: " + ("the SnapRef node pack is not installed" if not snap else "no snapref_*.safetensors in models/loras")
               + " – using the Anima Ref Adapter instead.")
    # two different characters (SnapRef v3 reads one picture of each; older ones get a stitched picture from generate.py)
    chars = [r for r in refs if r["keep"] != "style"]
    two = bool(ar.get("two")) and bool(chars) and bool(use_snap) and snapref_two(comfy)
    if two:
        if len(chars) > 2:
            g.warn(f"Two characters: one picture of each; the first two of {len(chars)} character pictures are used.")
            refs = [r for r in refs if r["keep"] == "style" or any(r is c for c in chars[:2])]
        if caption:
            g.warn("Appearance tags are left out with two characters (they would describe both).")
            caption = ""
    if len({r["keep"] for r in refs}) > 1:         # the pictures have different roles: SnapRef's Mix
        has_style = any(r["keep"] == "style" for r in refs)
        f = _snap_file(snap_files, "two" if two else "style" if has_style else "cs") if use_snap else None
        if f and snapref_mix(comfy):
            return _snapref_mixed(g, model, clip, vae, refs, f, lk, dict(ar, caption=caption), fid, two)
        why = ("a different role per picture needs the SnapRef engine" if not use_snap else
               "Style needs SnapRef v3 (File › Model Manager › Anima)" if not f else
               "a different role per picture needs a newer SnapRef node pack (File › Model Manager › Node packs › SnapRef "
               "› Update, then restart ComfyUI)")
        refs = [r for r in refs if r["keep"] != "style"]      # never read a style picture as a character
        same = len({r["keep"] for r in refs}) == 1
        g.warn("Anima references: " + why + ". " + " ".join(
            (["The style picture was not used."] if has_style else []) +
            ([] if same else ["All character pictures were read like the first one."])))
    keep = refs[0]["keep"]
    images, weights = [load(r["image"]) for r in refs], [float(r.get("weight", 1.0) or 0) for r in refs]
    if keep == "style":
        f = _snap_file(snap_files, "style") if use_snap else None
        if not f:
            # never fall back to a character mode: it would copy the reference's character
            g.warn("Style needs the SnapRef engine (Fine-tune › Engine: Auto or SnapRef) – the reference was not used."
                   if engine == "adapter" and _snap_file(snap_files, "style") else
                   "Style needs the SnapRef node pack – the reference was not used." if not snap else
                   "Style needs SnapRef v3 – File › Model Manager: download 'SnapRef v3' (Anima) and, "
                   "under Node packs, Update SnapRef; then restart ComfyUI. The reference was not used.")
            return model, None
    if use_snap:
        f = _snap_file(snap_files, "two" if two else keep)
        wcap = "weight_style" if keep == "style" else "weight"
        kw = dict(model=model, clip=clip, vae=vae, image=images[0], adapter=f, mode=keep,
                  ref_in_uncond=False, ref_megapixels=mp, multi_layout="separate", two_characters=two,
                  fidelity=fid if fid is not None else lk["fidelity"])
        if keep == "style":
            kw.update(ref_caption="", strength=0.0)           # the card: global strength 0, no caption in Style
            if caption:
                g.warn("Appearance tags are left out in Style mode (SnapRef's card: leave ref_caption empty).")
        else:
            kw["ref_caption"] = caption
        for i, im in enumerate(images[1:3], start=2):
            kw[f"image_{i}"] = im
        clipped = False
        for i, w in enumerate(weights[:3], start=1):
            v = float(w) * (1.0 if keep == "style" else lk["snap_w"])
            sv = _safe(wcap, v)
            clipped = clipped or abs(sv - v) > 1e-6
            kw[f"weight_{i}"] = sv
        if clipped:
            g.warn("A reference Strength was held at " + ("1 – above it Style brings in the picture's character."
                   if keep == "style" else "1.5 – above it the reference's pose and framing take over."))
        guid = rg if rg is not None else (None if keep == "style" else lk["snap_guid"])
        if guid is not None:
            kw.update(ref_guidance_on=True, ref_guidance=guid, correction="apg", ref_end=rend)
            if fid is not None and fid < 1:
                g.warn("SnapRef ignores Fidelity while Ref guidance is on.")
        if len(images) > 3:
            g.warn("SnapRef takes up to three pictures here; the first three are used.")
        what = {"cs": "character & style", "char": "character", "style": "art style"}[keep]
        return out(g.add("SnapRef", **kw)), f"SnapRef ({f}, {what}{', two characters' if two else ''})"
    if not adapter:
        g.warn("Anima references need the ComfyUI-Anima-Ref-Adapter (or SnapRef) node pack; skipped.")
        return model, None
    cls, types = adapter
    if len(images) > 1:
        g.warn("The Anima Ref Adapter takes one reference picture: the first is used. For several pictures of one "
               "character install SnapRef; for two characters choose 'Two characters side by side'.")
    v2 = [f for f in ad_files if "v2" in f.lower() and "anima_ref" in f.lower()]
    lora = (ad_snap[0] if (engine == "snapref" and ad_snap) else None) or (v2 or [f for f in ad_files if "anima_ref" in f.lower()] or ad_files or [None])[0]
    kw = {}
    for k, t in types.items():
        if t == "MODEL":
            kw[k] = model
        elif t == "VAE":
            kw[k] = vae
        elif t == "IMAGE":
            kw[k] = images[0]
        elif t == "CLIP" and lora and "snapref" in lora.lower():
            kw[k] = clip
    if lora:
        kw["lora_name"] = lora
    w0 = float(weights[0]) if weights else 1.0
    if lora and "snapref" in lora.lower():        # SnapRef weights through this node: its own inputs
        kw.update(snapref_mode=keep, ref_weight=_safe("weight", w0 * lk["snap_w"]), ref_caption=caption)
        guid = rg if rg is not None else lk["snap_guid"]
        if guid is not None:
            kw.update(snapref_guidance=True, ref_guidance=guid, correction="apg", ref_end=rend)
    else:
        if keep == "char":
            g.warn("Anima Ref Adapter v2 always takes the character and its drawing style; 'Character' without the style needs SnapRef.")
        guid = rg if rg is not None else lk["rg"]
        if rg is None and cfg_value <= 1.5:
            guid = 1.0        # its card: with a Turbo LoRA at CFG 1, ref_guidance 1 (no extra model call)
        kw.update(ref_guidance=guid, correction="apg", strength=_safe("weight", w0 * lk["strength"]),
                  ref_end=rend, ref_megapixels=mp)
    # inputs this version of the node does not have are left out by g.add
    return out(g.add(cls, **kw)), f"Anima Ref Adapter ({lora or 'default adapter'})"


def _find_patch_apply(g, family_key):
    """Locate the node that applies a MODEL_PATCH (LLLite / DiffSynth style control)."""
    info = g.c.object_info()
    cands = []
    for cls, d in info.items():
        types = {}
        for sect in ("required", "optional"):
            for k, s in (d.get("input", {}).get(sect) or {}).items():
                if s and isinstance(s[0], str):
                    types[k] = (s[0], sect)
        if any(t == "MODEL_PATCH" for t, _ in types.values()) and "MODEL" in (d.get("output") or []) \
                and any(t == "IMAGE" for t, _ in types.values()):
            cands.append((cls, types))
    if not cands:
        return None
    if family_key == "anima":
        for c in cands:
            if c[0] == "AnimaLLLiteApply":
                return c
    key = family_key.lower()
    words = {"anima": ["anima", "lllite"], "qwen21": ["qwen"], "flux2_klein": ["flux2", "flux"],
             "krea2": ["krea"], "moss": ["moss"]}.get(key, [key])
    cands.sort(key=lambda c: 0 if any(w in c[0].lower() for w in words) else 1)
    return cands[0]


_SIZE_RE = re.compile(r"(?:^|[_\-.\s])(\d+(?:\.\d+)?)b(?=$|[_\-.\s])")


def size_token(filename):
    """Parameter count in billions read from a file name ("qwen3vl_8b_bf16" -> 8, "qwen_3_06b" -> 0.6),
    or None when the name does not say."""
    m = _SIZE_RE.search((filename or "").lower().rsplit("/", 1)[-1].rsplit("\\", 1)[-1])
    if not m:
        return None
    t = m.group(1)
    return float("0." + t[1:]) if len(t) > 1 and t[0] == "0" and "." not in t else float(t)


def encoder_mismatch(fam, model, clip):
    """A message when the text encoder's size (from its file name) cannot work with this family /
    model - e.g. a Qwen3-VL 4B encoder with Qwen-Image 2.1, which needs the 8B one. None if fine or
    if the names do not tell."""
    need = fam.get("encoder_size")
    by_model = fam.get("encoder_size_by_model")
    if by_model:
        ms = size_token(model)
        need = by_model.get(f"{ms:g}") if ms is not None else None
    have = size_token(clip)
    if not need or have is None or any(abs(have - n) < 1e-6 for n in need):
        return None
    want = " or ".join(f"{n:g}B" for n in need)
    return (f"Text encoder \"{clip}\" looks like a {have:g}B model, but {fam['label']} needs the {want} "
            f"one (its features have a different width, so ComfyUI would fail with a "
            f"'normalized_shape' error). Pick the matching file under Model > Text encoder.")


# ---- MiniMax H3 / p-h3-image ------------------------------------------------------------------------------------
# prompt enhancers (core TextGenerateV2): MiniMax H3 uses Qwen3.5 9B with the template's task prompt and answers with
# JSON (expanded_caption); p-h3-image has its own upsampler that turns "Aspect ratio: …\nRequest: …" into the brief
H3_PE_PATTERNS = {
    "full": [r"qwen_?3\.?8_?27b.*minimax.*pe", r"qwen_?3\.?5_?9b.*w4a8", r"^(?!.*(qwen_?image|_pe[_.]|[-_]pe$)).*qwen_?3\.?5_?9b"],
    "fast": [r"p-?h3-?image_prompt_upsampler", r"p-?h3.*upsampler"],
}
PH3_SIGMAS = "1.0, 0.984753, 0.967905, 0.951688, 0.925372, 0.881923, 0.810083, 0.528718, 0.0"
_DATA = Path(__file__).resolve().parent / "data"


def h3_pe_file(comfy, kind):
    """The prompt-enhancer model for 'full' (MiniMax H3) or 'fast' (p-h3-image), or None."""
    try:
        names = comfy.options("CLIPLoader", "clip_name") or []
    except Exception:  # noqa: BLE001
        return None
    for pat in H3_PE_PATTERNS.get(kind, []):
        hit = next((n for n in names if re.search(pat, n.replace("\\", "/").rsplit("/", 1)[-1], re.I)), None)
        if hit:
            return hit
    return None


def h3_fast_lora(comfy):
    try:
        names = comfy.options("LoraLoaderModelOnly", "lora_name") or []
    except Exception:  # noqa: BLE001
        return None
    return next((n for n in names if re.search(r"p-?h3-?image_lora", n, re.I)), None)


def _ratio(w, h):
    """'4:3' for 2368 x 1760: the nearest common ratio when it is within 2 %, else a small fraction."""
    r = int(w) / max(1, int(h))
    common = [(1, 1), (4, 3), (3, 4), (3, 2), (2, 3), (16, 9), (9, 16), (21, 9), (9, 21), (5, 4), (4, 5), (2, 1), (1, 2)]
    a, b = min(common, key=lambda c: abs(math.log(r * c[1] / c[0])))
    if abs(math.log(r * b / a)) < 0.02:
        return f"{a}:{b}"
    from fractions import Fraction
    f = Fraction(r).limit_denominator(32)
    return f"{f.numerator}:{f.denominator}"


def h3_enhance(g, kind, text, images, width, height, seed, tokens=None, think=True, variant=None):
    """Prompt-enhancer nodes in front of the H3 conditioning. Returns a STRING link (or the plain text when the
    enhancer can't be used). The enhanced prompt falls back to your own text when the model's answer is empty."""
    c = g.c
    tg = "TextGenerateV2" if c.has("TextGenerateV2") else "TextGenerate" if c.has("TextGenerate") else None
    pe = h3_pe_file(c, kind)
    if not tg or not pe:
        g.warn("Prompt enhancer skipped: " + ("this ComfyUI has no TextGenerate node." if not tg else
               ("no Qwen3.5 9B in models/text_encoders (Model Manager › MiniMax H3 › Prompt enhancer)." if kind == "full"
                else "no p-h3-image prompt upsampler in models/text_encoders (Model Manager › MiniMax H3 (fast))."))
               + " Your prompt is used as written.")
        return text
    clip = out(g.add("CLIPLoader", clip_name=pe, type="minimax", device="default"))
    kw = {"clip": clip, "use_default_template": True, "thinking": bool(think)}
    try:
        tokens = max(64, min(32768, int(tokens))) if tokens not in (None, "", 0, "0") else None
    except (TypeError, ValueError):
        tokens = None
    spec = c.inputs(tg)
    if "images" in spec:
        for i, img in enumerate(images[:50], 1):
            kw[f"images.image{i}"] = img
    elif images:
        kw["image"] = images[0]
    if kind == "full":
        if images:      # edit: the template's edit expander, with the instruction and the canvas ratio
            task = (_DATA / "h3_pe_task.txt").read_text(encoding="utf-8")
            ask = ("User Editing Instruction: " + json.dumps(text or "", ensure_ascii=False)
                   + f"\nUser Aspect Ratio Selection: {_ratio(width, height)}")
            prompt = task.replace("{input text}", ask)
        else:           # text to image: the community 20 MP workflow's caption expander
            task = (_DATA / "h3_pe_t2i.txt").read_text(encoding="utf-8")
            prompt = task.replace("input_text: {}", "input_text: " + (text or "")
                                  + f"\nFinal canvas: {_ratio(width, height)} ({int(width)} x {int(height)} pixels)")
        kw.update(prompt=prompt, max_length=tokens or 8196, sampling_mode="on",
                  **{"sampling_mode.temperature": 1.0, "sampling_mode.top_k": 20, "sampling_mode.top_p": 0.95,
                     "sampling_mode.min_p": 0.0, "sampling_mode.repetition_penalty": 1.0,
                     "sampling_mode.presence_penalty": 0.0, "sampling_mode.seed": int(seed) % (2 ** 63)})
        if "system_prompt" in spec:      # variant "x": the 20 MP workflow's (reasoning effort xhigh, no thinking section)
            kw["system_prompt"] = (_DATA / ("h3_pe_system_x.txt" if variant == "x" else "h3_pe_system.txt")).read_text(encoding="utf-8")
        answer = out(g.add(tg, **kw))
        if not c.has("JsonExtractString"):
            g.warn("Prompt enhancer skipped: this ComfyUI has no 'Extract Text from JSON' node – update ComfyUI.")
            return text
        result = out(g.add("JsonExtractString", json_string=answer, key="expanded_caption"))
    else:
        kw.update(prompt=f"Aspect ratio: {_ratio(width, height)}\nRequest: {text or ''}", max_length=tokens or 1536,
                  sampling_mode="off")
        result = out(g.add(tg, **kw))
    if c.has("UAI_TextFallback"):                # an empty answer -> your own prompt
        result = out(g.add("UAI_TextFallback", text=result, fallback=text or ""))
    return result


SDXL_KEYS = ("sdxl", "sdxl_vpred", "illustrious")


def build(comfy: Comfy, fam_key, fam, p):
    """p: generation parameters prepared by generate.py. Returns (graph, output_node_id, warnings)."""
    g = Graph(comfy)
    feats = fam.get("features", {})
    width, height = int(p["width"]), int(p["height"])

    # ---- loaders ------------------------------------------------------
    if not p.get("model"):
        raise BuildError("No checkpoint / diffusion model selected.")
    if fam["loader"] == "checkpoint":
        ck = g.add("CheckpointLoaderSimple", ckpt_name=p["model"])
        model, clip, vae = out(ck, 0), out(ck, 1), out(ck, 2)
        if p.get("vae"):
            vae = out(g.add("VAELoader", vae_name=p["vae"]))
    else:
        if p["model"].lower().endswith(".gguf") and comfy.has("UnetLoaderGGUF"):
            model = out(g.add("UnetLoaderGGUF", unet_name=p["model"]))
        else:
            model = out(g.add("UNETLoader", unet_name=p["model"], weight_dtype=p.get("weight_dtype") or "default"))
        if not p.get("clip"):
            raise BuildError("No text encoder selected for this model family.")
        if not p.get("vae"):
            raise BuildError("No VAE selected for this model family.")
        bad = encoder_mismatch(fam, p["model"], p["clip"])
        if bad:
            raise BuildError(bad)
        ctype = p.get("clip_type")
        if not ctype:
            offered = comfy.options("CLIPLoader", "type")
            ctype = next((t for t in fam.get("clip_types", []) if t in offered), None)
            if not ctype:
                raise BuildError(
                    f"This ComfyUI does not offer a text-encoder type for {fam['label']} "
                    f"(looked for: {', '.join(fam.get('clip_types', []))}). Update ComfyUI, "
                    f"or pick a type manually under Model > Encoder type.")
        if p["clip"].lower().endswith(".gguf") and comfy.has("CLIPLoaderGGUF"):
            clip = out(g.add("CLIPLoaderGGUF", clip_name=p["clip"], type=ctype, device="default"))
        else:
            clip = out(g.add("CLIPLoader", clip_name=p["clip"], type=ctype, device="default"))
        vae = out(g.add("VAELoader", vae_name=p["vae"]))

    # ---- LoRA slots ---------------------------------------------------
    for l in p.get("loras", []):
        if not l.get("enabled", True) or not l.get("name"):
            continue
        w = float(l.get("weight", 1.0))
        if fam["loader"] == "checkpoint":
            n = g.add("LoraLoader", model=model, clip=clip, lora_name=l["name"], strength_model=w, strength_clip=w)
            model, clip = out(n, 0), out(n, 1)
        else:
            model = out(g.add("LoraLoaderModelOnly", model=model, lora_name=l["name"], strength_model=w))

    # ---- MiniMax H3 (fast) = p-h3-image: the MiniMax H3 base + Pruna's LoRA, flow shifts held at 1 / 1 ------
    if fam.get("h3") == "fast":
        if p.get("tiled"):
            raise BuildError("MiniMax H3 (fast) can't redraw in tiles; use MiniMax H3 or another model for the Upscale tab.")
        # Pruna's one-file p-h3-image has the LoRA built in; the MiniMax H3 fl2va model needs it added
        one_file = re.search(r"p-?h3-?image", p.get("model") or "", re.I)
        if not one_file and not any(re.search(r"p-?h3-?image_lora", l.get("name") or "", re.I) and l.get("enabled", True)
                                    for l in p.get("loras", [])):
            lora = h3_fast_lora(comfy)
            if not lora:
                raise BuildError("The MiniMax H3 fl2va model needs Pruna's p-h3-image LoRA (p-h3-image_lora_bf16.safetensors in "
                                 "models/loras), or use the one-file p-h3-image model: File › Model Manager › MiniMax H3 (fast).")
            model = out(g.add("LoraLoaderModelOnly", model=model, lora_name=lora, strength_model=1.0))
        model = out(g.add("MiniMaxH3SigmaShift", model=model, shift_video=1.0, shift_audio=1.0))

    # ---- model patches --------------------------------------------------
    # SDXL ControlNets know the noise levels of ordinary SDXL: V-pred models start there too (no zero terminal SNR,
    # which begins at a noise level hundreds of times higher), without CFG rescale
    guided = bool(p.get("cn_sampling") and p.get("controls")) and fam_key in SDXL_KEYS
    if fam.get("vpred"):
        model = out(g.add("ModelSamplingDiscrete", model=model, sampling="v_prediction", zsnr=bool(fam.get("zsnr")) and not guided))
        rescale = 0.0 if guided else float(p.get("rescale_cfg") or 0)
        if rescale > 0:
            model = out(g.add("RescaleCFG", model=model, multiplier=rescale))
    shift = float(p.get("shift") or 0)
    if shift > 0:
        sn = comfy.first(fam.get("shift_nodes"))
        if sn:
            model = out(g.add(sn, model=model, shift=shift))
        else:
            g.warn("Shift override is not available for this family; ignored.")
    # soft inpaint edges (DifferentialDiffusion) - not for models whose sampling it cannot handle
    # (Qwen-Image 2.1: "Boolean value of Tensor with more than one value is ambiguous" in KSampler)
    if p.get("mask") and p.get("diffdiff") and comfy.has("DifferentialDiffusion") \
            and not fam.get("no_soft_inpaint") and fam.get("label") not in NO_SOFT_INPAINT:
        model = out(g.add("DifferentialDiffusion", model=model))
    skip = int(p.get("clip_skip") or 0)
    if feats.get("clip_skip") and skip >= 2:
        clip = out(g.add("CLIPSetLastLayer", clip=clip, stop_at_clip_layer=-skip))

    # ---- tiled redraw (Upscale tab) ----------------------------------------------
    # The source is enlarged to the redraw size and cut into a LIST of overlapping tiles. Every node after
    # that runs once per tile (ComfyUI list processing), and ImageMergeTileList blends them back together.
    tiled = p.get("tiled")
    tiles = None
    if tiled:
        for need in ("SplitImageToTileList", "ImageMergeTileList", "ImageScale"):
            if not comfy.has(need):
                raise BuildError(f"Tiled upscaling needs the core node '{need}' - update ComfyUI.")
        src = _load_image(g, tiled["source"])
        if tiled.get("upscale_model") and comfy.has("UpscaleModelLoader"):
            um = out(g.add("UpscaleModelLoader", model_name=tiled["upscale_model"]))
            src = out(g.add("ImageUpscaleWithModel", upscale_model=um, image=src))
        src = out(g.add("ImageScale", image=src, upscale_method="lanczos", width=int(tiled["w"]),
                        height=int(tiled["h"]), crop="disabled"))
        tiles = out(g.add("SplitImageToTileList", image=src, tile_width=int(tiled["tile_w"]),
                          tile_height=int(tiled["tile_h"]), overlap=int(tiled["overlap"])))
        width, height = int(tiled["tile_w"]), int(tiled["tile_h"])
        if tiled.get("cache") and comfy.has("QwenImage21Cache"):
            model = out(g.add("QwenImage21Cache", model=model, device="auto", dtype="default"))
    if p.get("model_cache") and not tiled and comfy.has("QwenImage21Cache"):
        model = out(g.add("QwenImage21Cache", model=model, device="auto", dtype="default"))
    elif p.get("mask") and fam.get("encoder") == "TextEncodeQwenImage21" and comfy.has("QwenImage21Cache") \
            and "off" in (comfy.options("QwenImage21Cache", "device") or []) and not NO_PREFIX_CACHE_OK:
        # ComfyUI bug: with an inpaint mask the Qwen-Image 2.1 prefix cache can end up with two slots and its
        # select() then fails ("Boolean value of Tensor with more than one value is ambiguous" in KSampler,
        # comfy/ldm/wan/model_animate2.py: self.slots.remove). "off" recomputes the prefix every step instead.
        model = out(g.add("QwenImage21Cache", model=model, device="off", dtype="default"))

    def tile_or_image(v):
        if v == "@tiles":
            if tiles is None:
                raise BuildError("Internal: tile list requested outside a tiled run.")
            return tiles
        return _img(g, v)

    # ---- reference images ----------------------------------------------
    regions = [r for r in p.get("regions", []) if r.get("mask") and ((r.get("prompt") or "").strip()
                                                                      or (r.get("negative") or "").strip() or r.get("ref"))]
    region_masks = [_load_mask(g, r["mask"]) for r in regions]
    refs = [r for r in p.get("refs", []) if r.get("image")]
    region_refs = [(r, m) for r, m in zip(regions, region_masks) if r.get("ref")]
    ref_mode = feats.get("reference")
    ref_imgs = []
    if refs and not ref_mode:
        g.warn(f"{fam['label']}: image references are not supported for this family; skipped.")
        refs = []
    if ref_mode == "ipadapter" and (refs or region_refs):
        ipa = IPAdapters(g)
        if ipa.ok:
            for r in refs:
                model = ipa.apply(model, tile_or_image(r["image"]), r.get("enc"), r.get("mode") or "full",
                                  r.get("weight", 0.8), ipa_file=r.get("ipa"), clipv=r.get("clipv"),
                                  w_style=r.get("w_style"), w_comp=r.get("w_comp"), start=r.get("start"), end=r.get("end"))
            for r, m in region_refs:      # reference limited to the painted region
                model = ipa.apply(model, _load_image(g, r["ref"]), r.get("ref_enc"), r.get("ref_mode") or "full",
                                  r.get("ref_weight", 0.8), mask=m, ipa_file=r.get("ref_ipa"), clipv=r.get("ref_clipv"),
                                  w_style=r.get("ref_w_style"), w_comp=r.get("ref_w_comp"),
                                  start=r.get("ref_start"), end=r.get("ref_end"))
        else:
            g.warn("Image references for SDXL need the ComfyUI_IPAdapter_plus node pack; skipped.")
        refs = []
    elif region_refs:
        g.warn(f"{fam['label']}: per-region reference images need an SDXL-type model (IP-Adapter); skipped.")
    if refs and ref_mode == "anima_ref":
        model, used = anima_reference(g, comfy, model, clip, vae, refs, tile_or_image, p.get("anima_ref") or {},
                                      cfg_value=float(p.get("cfg", 4.5) or 0))
        refs = []
    if ref_mode == "snapref_moss" and p.get("moss_edit") and not tiled:
        # image 1 = the picture in the box (when it has one), the references follow
        box = (p.get("init") or p.get("edit_source")) if p["moss_edit"].get("box", True) else None
        imgs = [_load_image(g, box)] if box else []
        for r in refs:       # read at the size they come in: about 1 MP, sides multiples of 16
            imgs.append(out(g.add("ImageScaleToTotalPixels", image=_img(g, r["image"]), upscale_method="lanczos",
                                  megapixels=1.0, resolution_steps=16)))
        if len(imgs) > 4:
            g.warn("MOSS Edit takes up to four pictures" + (" (the box picture counts as one)" if box else "") + "; the rest were skipped.")
            imgs = imgs[:4]
        if imgs:
            model, g.moss_edit = moss_edit(g, comfy, p, model, imgs, float(p.get("cfg", 4.0) or 0))
            text, named = image_names(p.get("positive", ""))
            p = dict(p, positive=text)
            for r in regions:
                r["prompt"], more = image_names(r.get("prompt") or "")
                named += more
            if named and max(named) > len(imgs):
                g.warn(f"The prompt names image {max(named)}, but {len(imgs)} picture{'s were' if len(imgs) > 1 else ' was'} sent."
                       + ("" if box or not p["moss_edit"].get("box", True) else " The box is empty, so the first reference is image 1."))
            if p.get("init") and float(p.get("denoise", 1.0)) < 0.999:
                g.warn("MOSS Edit is made for Denoise 1: below it the box picture is kept more and the edit can stay weak.")
        else:
            g.warn("MOSS Edit is on, but got no picture to edit (no box picture and no reference): "
                   "a new picture was made from the prompt.")
        refs = []
    if refs and ref_mode == "snapref_moss":
        model = moss_snapref(g, comfy, p, model, vae, refs, float(p.get("cfg", 4.0) or 0))
        refs = []
    k2 = None
    if ref_mode == "krea2_edit" and not tiled and (refs or (p.get("krea2_edit") or {}).get("use") == "edit"):
        box_img = _load_image(g, p["init"]) if p.get("init") else None
        k2 = krea2_reference(g, comfy, p, model, vae, [tile_or_image(r["image"]) for r in refs], box_img)
        if k2:
            model = k2["model"]
        refs = []
    if refs:
        ref_imgs = [tile_or_image(r["image"]) for r in refs]

    # ---- conditioning -----------------------------------------------------
    h3 = fam.get("h3")
    h3_imgs = None
    if h3:
        # <Picture 1> = the picture in the box (when it has one), the references follow; every prompt (main and
        # regional) is read with the same pictures, and the node makes the latent at the output size
        # (Box picture as <Picture 1> off: the box is only where the result goes - the first reference leads)
        src = (p.get("init") or p.get("edit_source")) if p.get("h3_box", True) else None
        h3_imgs = ([_load_image(g, src)] if src and not tiled else []) + (ref_imgs if ref_mode == "h3_encode" else [])
        most = int(fam.get("max_images") or MAX_ENCODER_IMAGES)
        if len(h3_imgs) > most:
            g.warn(f"{fam['label']} takes up to {most} pictures (the box picture counts as one); the rest are skipped.")
            h3_imgs = h3_imgs[:most]
        g.enc_images, g.enc_extra = h3_imgs, {"width": width, "height": height}
        if p.get("h3_pe"):
            p = dict(p, positive=h3_enhance(g, h3, p.get("positive", ""), h3_imgs, width, height, p.get("seed", 0),
                                            p.get("h3_pe_tokens"), p.get("h3_pe_think", True), p.get("h3_pe_variant")))
    qwen_refs = ref_imgs if ref_mode == "qwen_encode" else None
    if qwen_refs and not (fam.get("encoder") and comfy.has(fam["encoder"])):
        g.warn(f"Node {fam.get('encoder')} not found; references skipped.")
        qwen_refs = None
    neg_text = p.get("negative", "") if feats.get("negative", True) else ""
    if h3:
        pos, neg = _encode_pair(g, fam, clip, p.get("positive", ""), neg_text, vae, h3_imgs, g.enc_extra)
    else:
        pos, neg = _encode_pair(g, fam, clip, p.get("positive", ""), neg_text, vae, qwen_refs, p.get("encoder_extra"))
    encoder_node = pos[0] if (qwen_refs or h3) else None
    cfg = float(p.get("cfg", 1.0))
    if k2:
        # the text encoder sees the picture(s) while it reads the prompt, as the LoRAs were trained;
        # at CFG > 1 the negative is the trained unconditional: an empty prompt with the same pictures
        gi = {"image": k2["a"], "image_b": k2["b"], "grounding_px": k2["grounding"]}
        pos = out(g.add("Krea2EditGroundedEncode", clip=clip, prompt=p.get("positive", ""), **gi))
        neg = out(g.add("Krea2EditGroundedEncode", clip=clip, prompt="", **gi)) if cfg > 1.0 else None
    if fam.get("zero_negative_at_cfg1") and cfg <= 1.0:
        neg = out(g.add("ConditioningZeroOut", conditioning=pos))

    if ref_mode == "reference_latent" and ref_imgs:
        for img in ref_imgs:
            scaled = out(g.add("ImageScaleToTotalPixels", image=img, upscale_method="lanczos", megapixels=1.0))
            lat = out(g.add("VAEEncode", pixels=scaled, vae=vae))
            pos = out(g.add("ReferenceLatent", conditioning=pos, latent=lat))
            neg = out(g.add("ReferenceLatent", conditioning=neg, latent=lat))

    # regional prompts (as in Krita AI Diffusion):
    #  - the main prompt is combined with every region's text, so each region knows the whole scene;
    #  - SDXL-type models with Acly's tooling nodes: attention masking - one prediction, each region's text
    #    only reaches its area through cross-attention, the main prompt covers what no region claims;
    #  - otherwise: mask blending without averaging - the main prompt is limited to what no region covers,
    #    each region's prompt to its own (feathered) area, so no pixel mixes two full predictions.
    neg_ok = feats.get("negative", True) and not (fam.get("zero_negative_at_cfg1") and cfg <= 1.0) and cfg > 1.0
    for r, m in zip(regions, region_masks):
        # regional negative: limited to the region, added to the negative conditioning
        ntext = (r.get("negative") or "").strip()
        if not ntext:
            continue
        if neg_ok:
            nc = _encode(g, fam, clip, ntext, vae)
            nc = out(g.add("ConditioningSetMask", conditioning=nc, mask=m,
                           strength=float(r.get("strength", 1.0)), set_cond_area="default"))
            neg = out(g.add("ConditioningCombine", conditioning_1=neg, conditioning_2=nc))
        else:
            g.warn(f"Region \"{r.get('name') or 'region'}\": negative prompts only work with CFG above 1 "
                   f"(and on models that use a negative prompt); its negative prompt was skipped.")
    pos_regions = [(r, m) for r, m in zip(regions, region_masks) if (r.get("prompt") or "").strip()]
    if pos_regions and h3 == "fast":
        g.warn("MiniMax H3 (fast) has no regional prompts (it samples a packed latent the region masks can't reach); "
               "regions were skipped – use MiniMax H3, or say in the prompt where things go.")
        pos_regions = []
    if pos_regions:
        base_text = (p.get("positive") or "").strip()
        combine = p.get("region_root", True)
        texts = [(r["prompt"].strip() + (", " + base_text if combine and base_text else "")) for r, _m in pos_regions]
        method = region_method(comfy, fam_key, fam, p.get("region_method") or "auto")
        if method == "attention":
            regs = out(g.add("ETN_BackgroundRegion", conditioning=pos))       # the main prompt: where no region is
            for (r, m), t in zip(pos_regions, texts):
                rc = _encode(g, fam, clip, t, vae)
                regs = out(g.add("ETN_DefineRegion", regions=regs, mask=m, conditioning=rc))
            model = out(g.add("ETN_AttentionMask", model=model, regions=regs))
            if any(abs(float(r.get("strength", 1.0)) - 1.0) > 1e-3 for r, _m in pos_regions):
                g.warn("Region strength is not used with attention masking (it applies to mask blending).")
        elif method == "dit":
            # one prediction: the main prompt and the regions' prompts joined, attention masked by the painted
            # masks (overlaps read both prompts); the model is patched, the joined text is the positive
            regs = None
            for (r, m), t in zip(pos_regions, texts):
                rc = _encode(g, fam, clip, t, vae)
                am = _load_mask(g, r["attn_mask"]) if r.get("attn_mask") else m
                regs = out(g.add("UAI_RegionalPrompt", conditioning=rc, mask=am, strength=float(r.get("strength", 1.0)),
                                 **({"regions": regs} if regs else {})))
            node = g.add(DIT_REGION_FAMILIES[fam_key], model=model, conditioning=pos, regions=regs)
            model, pos = out(node, 0), out(node, 1)
        else:
            if p.get("region_bg") and all(r.get("soft_mask") for r, _m in pos_regions):
                # soft masks made on the server: feathered only into free area, never into another region,
                # and regions + background add up to exactly 1 (see generate.soft_exclusive_masks)
                soft = [_load_mask(g, r["soft_mask"]) for r, _m in pos_regions]
                bg = _load_mask(g, p["region_bg"])
            else:
                feather = max(0, min(64, int(p.get("region_feather", 16) or 0)))
                soft = [_feather_mask(g, m, feather) for _r, m in pos_regions]
                union = soft[0]
                for sm in soft[1:]:
                    union = out(g.add("MaskComposite", destination=union, source=sm, x=0, y=0, operation="add"))
                bg = out(g.add("InvertMask", mask=union))
            combined = out(g.add("ConditioningSetMask", conditioning=pos, mask=bg, strength=1.0, set_cond_area="default"))
            for (r, _m), sm, t in zip(pos_regions, soft, texts):
                rc = _encode(g, fam, clip, t, vae)
                rc = out(g.add("ConditioningSetMask", conditioning=rc, mask=sm,
                               strength=float(r.get("strength", 1.0)), set_cond_area="default"))
                combined = out(g.add("ConditioningCombine", conditioning_1=combined, conditioning_2=rc))
            pos = combined
    regions = [r for r in regions if (r.get("prompt") or "").strip() or (r.get("negative") or "").strip()]

    # control layers
    patch_names = set(comfy.options("ModelPatchLoader", "name")) if comfy.has("ModelPatchLoader") else set()
    krea2_ctrl_done = False
    classic_cn = False
    part = redraw_start(p.get("denoise", 1.0), (p.get("scheduler") or "") if fam_key in UNET_FAMILIES else "") if p.get("cn_sampling") else 0.0
    for cn in p.get("controls", []):
        if not cn.get("image") or not cn.get("model"):
            continue
        if part:        # Start / End are shares of the steps that are really made, not of a full run
            cn = dict(cn, **{k: v if v <= 0 or v >= 1 else round(part + (1 - part) * v, 4)
                             for k, v in (("start", float(cn.get("start", 0.0))), ("end", float(cn.get("end", 1.0))))})
        if h3:
            g.warn(f"{fam['label']} has no ControlNets; control layers were skipped (a reference picture or the box "
                   "picture plus an instruction can carry a pose or layout).")
            break
        img = tile_or_image(cn["image"])
        pre = cn.get("preprocessor") or "none"
        if pre != "none" and p.get("cn_sampling"):          # Upscale tiles; Canvas: a map that was not ready yet
            made = add_preprocessor(g, comfy, img, pre, max(64, min(width, height)))
            if made is None:
                g.warn(f"Preprocessor '{pre}' needs comfyui_controlnet_aux; the layer is used as-is.")
            elif re.search(r"line_?art", pre, re.I):
                made = drop_faint(g, comfy, made, width, height)
            img = made or img
        elif pre == "canny":
            img = out(g.add("Canny", image=img, low_threshold=0.4, high_threshold=0.8))
        elif pre == LINEART:
            lines = add_lineart(g, comfy, img, max(64, int(round(min(width, height) / 64)) * 64))
            if lines is None:
                g.warn("Line art needs comfyui_controlnet_aux (File › Model Manager › Node packs); that guidance is skipped.")
                continue
            img = lines
        elif pre != "none":
            if comfy.has("AIO_Preprocessor"):
                img = out(g.add("AIO_Preprocessor", image=img, preprocessor=pre, resolution=min(width, height)))
            else:
                g.warn(f"Preprocessor '{pre}' needs comfyui_controlnet_aux; the layer is used as-is.")
        strength = float(cn.get("strength", 1.0))
        if cn["model"] in patch_names:
            found = _find_patch_apply(g, fam_key)
            if not found:
                g.warn(f"No node found to apply control patch '{cn['model']}'; skipped.")
                continue
            cls, types = found
            patch = out(g.add("ModelPatchLoader", name=cn["model"]))
            kw = {}
            for k, (t, sect) in types.items():
                if t == "MODEL":
                    kw[k] = model
                elif t == "MODEL_PATCH":
                    kw[k] = patch
                elif t == "VAE":
                    kw[k] = vae
                elif t == "IMAGE":
                    kw[k] = img
                elif t == "FLOAT" and "strength" in k:
                    kw[k] = strength
                elif t == "FLOAT" and k.startswith("start"):
                    kw[k] = float(cn.get("start", 0.0))
                elif t == "FLOAT" and k.startswith("end"):
                    kw[k] = float(cn.get("end", 1.0))
            model = out(g.add(cls, **kw))
            continue
        if fam_key == "krea2":
            # Krea 2 has no ControlNets: Control LoRAs (models/loras, e.g. Patil's depth-control-lora) through
            # facok's comfyui-krea2-controlnet - the control picture is VAE-encoded at the output size and fed
            # beside the image tokens. One per generation; no start / end, no area limit.
            if not all(comfy.has(n) for n in ("Krea2ControlLoRALoader", "Krea2ControlApply", "Krea2ControlImageEncode")):
                g.warn("Krea 2 control layers need the comfyui-krea2-controlnet node pack (File › Model Manager › Node packs); skipped.")
                continue
            if krea2_ctrl_done:
                g.warn(f"Krea 2 takes one control layer per picture; \"{cn.get('name') or cn['model']}\" was skipped.")
                continue
            if cn["model"] not in (comfy.options("Krea2ControlLoRALoader", "lora_name") or []):
                g.warn(f"'{cn['model']}' is not a LoRA file in models/loras – Krea 2 control layers use Control LoRAs; skipped.")
                continue
            depth = "depth" in (pre + " " + cn["model"]).lower()
            sized = out(g.add("ImageScale", image=img, upscale_method="lanczos", width=width, height=height, crop="center"))
            enc = out(g.add("Krea2ControlImageEncode", control_image=sized, vae=vae, resize="keep_control_image_size",
                            channel_mode="grayscale" if depth else "rgb", normalize="per_image_minmax" if depth else "none",
                            invert=bool(cn.get("invert")), batch_mode="independent_images"))
            model = out(g.add("Krea2ControlLoRALoader", model=model, lora_name=cn["model"], strength=strength))
            model = out(g.add("Krea2ControlApply", model=model, control_latent=enc))
            krea2_ctrl_done = True
            if float(cn.get("start", 0.0)) > 0.001 or float(cn.get("end", 1.0)) < 0.999:
                g.warn("Krea 2 Control LoRAs act on every step: Start / End are not used.")
            continue
        if fam_key == "anima":
            # Anima is a DiT: classic ControlNets do not load on it. VACE ControlNets (TaihoC's Anima VACE Depth …) go
            # through the Anima VACE fork of ComfyUI-Advanced-ControlNet: its loader recognises the VACE weights, its
            # Apply node VAE-encodes the control picture (the branch works on latents) and adds the hints to the DiT.
            vace = re.search(r"vace", cn["model"], re.I)
            if vace:
                acn_ok = comfy.has("ACN_ControlNetLoaderAdvanced") and comfy.has("ACN_AdvancedControlNetApply_v2")
                if not acn_ok:
                    g.warn("Anima VACE ControlNets need the Anima VACE fork of ComfyUI-Advanced-ControlNet "
                           "(File › Model Manager › Node packs); skipped.")
                    continue
                if cn["model"] not in (comfy.options("ACN_ControlNetLoaderAdvanced", "cnet") or []):
                    g.warn(f"'{cn['model']}' is not in models/controlnet; skipped.")
                    continue
                net = out(g.add("ACN_ControlNetLoaderAdvanced", cnet=cn["model"]))
                sized = out(g.add("ImageScale", image=img, upscale_method="lanczos", width=width, height=height, crop="center")) \
                    if not tiled else img
                ap = g.add("ACN_AdvancedControlNetApply_v2", positive=pos, negative=neg, control_net=net, image=sized,
                           strength=strength, start_percent=float(cn.get("start", 0.0)),
                           end_percent=float(cn.get("end", 1.0)), vae_optional=vae)
                pos, neg = out(ap, 0), out(ap, 1)
                continue
            alt = "AnimaLLLiteApply_sdscripts"
            if comfy.has(alt) and cn["model"] in comfy.options(alt, "lllite_name"):
                model = out(g.add(alt, model=model, lllite_name=cn["model"], image=img, strength=strength,
                                  start_percent=float(cn.get("start", 0.0)), end_percent=float(cn.get("end", 1.0))))
            else:
                g.warn(f"'{cn['model']}' cannot be used with Anima. Put Anima LLLite weights in "
                       "models/model_patches (core 'Apply Anima LLLite' node) and pick them under "
                       "'Model patches' in the control layer; skipped.")
            continue
        if not comfy.has("ControlNetLoader"):
            raise BuildError("ComfyUI has no ControlNetLoader node.")
        net = out(g.add("ControlNetLoader", control_net_name=cn["model"]))
        ut = cn.get("union_type")
        if ut and ut != "auto" and comfy.has("SetUnionControlNetType"):
            net = out(g.add("SetUnionControlNetType", control_net=net, type=ut))
        kw = dict(positive=pos, negative=neg, control_net=net, image=img, strength=strength,
                  start_percent=float(cn.get("start", 0.0)), end_percent=float(cn.get("end", 1.0)), vae=vae)
        classic_cn = True
        ap = g.add("ControlNetApplyAdvanced", **kw)
        pos, neg = out(ap, 0), out(ap, 1)
    # SDXL-type models and their ControlNets with exact attention, not the 8 bit one (Comfy Kitchen, Sage)
    if classic_cn or fam_key in SDXL_KEYS:
        if comfy.has("UAI_ExactAttention"):
            model = out(g.add("UAI_ExactAttention", model=model))
        elif classic_cn:
            g.warn("SDXL ControlNets run with 8 bit attention without the current UnstableAI nodes: update them (File › Model Manager › "
                   "Node packs › UnstableAI nodes), then restart ComfyUI.")

    # ---- latent -------------------------------------------------------------
    batch = max(1, int(p.get("batch", 1)))
    denoise = float(p.get("denoise", 1.0))
    if tiled:
        if tiled.get("encoder_latent") and encoder_node is not None:
            latent = out(encoder_node, 2)        # TextEncodeQwenImage21: latent at the reference (tile) size
        else:
            latent = out(g.add("VAEEncode", pixels=tiles, vae=vae))
    elif h3 and (h3 == "fast" or not p.get("init")):
        # the conditioning node's latent at the output size (p-h3-image: a packed still-image latent that VAE Encode
        # can't make, so it always redraws the whole picture - an inpaint mask still decides what is blended back)
        latent = out(encoder_node, 1)
        if h3 == "fast" and p.get("init") and denoise < 0.999:
            g.warn("MiniMax H3 (fast) always redraws the whole picture from the box picture: Strength isn't used. "
                   "Name what must stay the same in the prompt; an inpaint mask limits where the result goes back.")
        denoise = 1.0
    elif p.get("init"):
        latent = out(g.add("VAEEncode", pixels=_load_image(g, p["init"]), vae=vae))
        if p.get("mask"):
            latent = out(g.add("SetLatentNoiseMask", samples=latent, mask=_load_mask(g, p["mask"])))
        if batch > 1:
            latent = out(g.add("RepeatLatentBatch", samples=latent, amount=batch))
    else:
        denoise = 1.0
        ln = comfy.first(fam.get("latent")) or "EmptyLatentImage"
        latent = out(g.add(ln, width=width, height=height, batch_size=batch))

    if k2:     # the output size, so the patch node encodes its pictures now and not mid-sampling (VRAM)
        g.nodes[k2["patch"]]["inputs"]["target_latent"] = latent

    # ---- sampling -------------------------------------------------------------
    seed = int(p.get("seed", 0))
    sampler, scheduler = p.get("sampler") or "euler", p.get("scheduler") or "normal"
    steps = max(1, int(p.get("steps", 20)))
    if h3 == "full" and p.get("h3_lcm"):
        # the community "MiniMax H3 Image 20 MP" workflow: LCM with per-step noise 1.1 -> 0.9, simple schedule
        lcm = p["h3_lcm"] if isinstance(p["h3_lcm"], dict) else {}
        noise = out(g.add("RandomNoise", noise_seed=seed))
        if comfy.has("SamplerLCM"):
            sel = out(g.add("SamplerLCM", s_noise=float(lcm.get("s_noise", 1.1)), s_noise_end=float(lcm.get("s_noise_end", 0.9)),
                            noise_clip_std=float(lcm.get("noise_clip_std", 0.0))))
        else:
            g.warn("This ComfyUI has no SamplerLCM node (per-step noise) – plain lcm is used; update ComfyUI.")
            sel = out(g.add("KSamplerSelect", sampler_name="lcm"))
        sigmas = out(g.add("BasicScheduler", model=model, scheduler="simple", steps=steps, denoise=denoise))
        if cfg > 1.0:
            guider = out(g.add("CFGGuider", model=model, positive=pos, negative=neg, cfg=cfg))
        else:
            guider = out(g.add("BasicGuider", model=model, conditioning=pos))
        samples = out(g.add("SamplerCustomAdvanced", noise=noise, guider=guider, sampler=sel, sigmas=sigmas, latent_image=latent))
    elif fam.get("sampler_mode") == "ph3":
        # p-h3-image: the 8 sigmas of Pruna's template; another step count gets as many points of the same curve
        sig = PH3_SIGMAS
        if steps != 8:
            pts = [float(x) for x in PH3_SIGMAS.split(",")]
            sig = ", ".join(f"{pts[min(8, round(i * 8 / steps))]:.6f}" for i in range(steps + 1)) if steps < 8 else PH3_SIGMAS
            g.warn(f"MiniMax H3 (fast) is tuned for 8 steps" + (f"; {steps} steps use part of its schedule." if steps < 8
                   else f"; more than 8 steps aren't used (8 were run)."))
        noise = out(g.add("RandomNoise", noise_seed=seed))
        sel = out(g.add("KSamplerSelect", sampler_name=sampler))
        sigmas = out(g.add("ManualSigmas", sigmas=sig))
        if cfg > 1.0:
            guider = out(g.add("CFGGuider", model=model, positive=pos, negative=neg, cfg=cfg))
        else:
            guider = out(g.add("BasicGuider", model=model, conditioning=pos))
        samples = out(g.add("SamplerCustomAdvanced", noise=noise, guider=guider, sampler=sel, sigmas=sigmas, latent_image=latent))
    elif fam.get("sampler_mode") == "flux2" and comfy.has("Flux2Scheduler") and comfy.has("SamplerCustomAdvanced"):
        noise = out(g.add("RandomNoise", noise_seed=seed))
        sel = out(g.add("KSamplerSelect", sampler_name=sampler))
        sig = out(g.add("Flux2Scheduler", steps=steps, width=width, height=height))
        if denoise < 0.999:
            sig = out(g.add("SplitSigmasDenoise", sigmas=sig, denoise=denoise), 1)
        guider = out(g.add("CFGGuider", model=model, positive=pos, negative=neg, cfg=cfg))
        samples = out(g.add("SamplerCustomAdvanced", noise=noise, guider=guider, sampler=sel, sigmas=sig, latent_image=latent))
    else:
        if guided and scheduler != "karras":
            scheduler = "ddim_uniform"          # even steps over the noise levels, starting just below the highest one
        samples = out(g.add("KSampler", model=model, seed=seed, steps=steps, cfg=cfg, sampler_name=sampler,
                            scheduler=scheduler, positive=pos, negative=neg, latent_image=latent, denoise=denoise))
    image = out(g.add("VAEDecode", samples=samples, vae=vae))
    image = degrid(g, comfy, image, fam_key, p)       # (tiles: each one, before they are merged)
    if tiled:
        keep = float(tiled.get("keep_colors") or 0)
        if keep > 0:
            if comfy.has("ColorTransfer"):     # each redrawn tile takes the colours of its own source tile
                image = out(g.add("ColorTransfer", image_target=image, image_ref=tiles, method="reinhard_lab",
                                  source_stats="per_frame", strength=keep))
            else:
                g.warn("Keep colours needs the core ColorTransfer node (newer ComfyUI); skipped.")
        image = out(g.add("ImageMergeTileList", image_list=image, final_width=int(tiled["w"]),
                          final_height=int(tiled["h"]), overlap=int(tiled["overlap"])))
        fw, fh = int(tiled.get("final_w") or tiled["w"]), int(tiled.get("final_h") or tiled["h"])
        if (fw, fh) != (int(tiled["w"]), int(tiled["h"])):
            image = out(g.add("ImageScale", image=image, upscale_method="lanczos", width=fw, height=fh,
                              crop="disabled"))
    out_node = g.add("PreviewImage", images=image)
    return g.nodes, out_node, g.warnings


def find_anima_restyle(comfy):
    """Node of the 'Anima Single-LoRA Style Transfer' pack: content image B + style image A -> IMAGE."""
    for cls, d in comfy.object_info().items():
        names = set()
        for sect in ("required", "optional"):
            names |= set((d.get("input", {}).get(sect) or {}).keys())
        if {"content_B", "style_A"} <= names:
            return cls
    return None


def build_anima_restyle(comfy, content, style, paths, seed, steps):
    """Restyle an existing image with the look of a reference image (no prompt; the node runs its own sampler)."""
    cls = find_anima_restyle(comfy)
    if not cls:
        raise BuildError("Restyling needs the 'Anima Single-LoRA Style Transfer' node pack "
                         "(github.com/lightlanguage1/anima-single-lora-style-transfer) in ComfyUI.")
    missing = [k for k in ("base_model", "vae_model", "text_encoder", "lora_file") if not (paths.get(k) or "").strip()]
    if missing:
        raise BuildError("Restyle: fill in the file paths under Image references (" + ", ".join(missing) + ").")
    g = Graph(comfy)
    n = g.add(cls, content_B=_load_image(g, content), style_A=_load_image(g, style),
              base_model=paths["base_model"].strip(), vae_model=paths["vae_model"].strip(),
              text_encoder=paths["text_encoder"].strip(), lora_file=paths["lora_file"].strip(),
              aspect_ratio="pad", seed=int(seed) % (2 ** 31), steps=int(steps))
    out_node = g.add("PreviewImage", images=out(n, 0))
    return g.nodes, out_node, g.warnings


# SeedVR2 (numz/ComfyUI-SeedVR2_VideoUpscaler): one-step restoration / upscaling with its own model loaders
SEEDVR2_NODES = ("SeedVR2VideoUpscaler", "SeedVR2LoadDiTModel", "SeedVR2LoadVAEModel")
SEEDVR2_VAE = "ema_vae_fp16.safetensors"
SEEDVR2_DEFAULT = "seedvr2_ema_7b_fp8_e4m3fn_mixed_block35_fp16.safetensors"
SEEDVR2_COLORS = ("lab", "wavelet", "wavelet_adaptive", "hsv", "adain", "none")


def seedvr2_status(comfy):
    """{"nodes", "dit": [files on disk], "vae": bool, "attention": [...]}. The node's own list also names files that
    are not there (it would download them by itself): only what is in models/SEEDVR2 counts here."""
    nodes = all(comfy.has(n) for n in SEEDVR2_NODES)
    files = [f for f in comfy.list_folder("seedvr2") if f.lower().endswith((".safetensors", ".gguf")) and "/" not in f and "\\" not in f] if nodes else []
    vae = SEEDVR2_VAE in files
    dit = sorted((f for f in files if "vae" not in f.lower()), key=lambda f: (f != SEEDVR2_DEFAULT, f.lower()))
    return {"nodes": nodes, "dit": dit, "vae": vae,
            "attention": comfy.options("SeedVR2LoadDiTModel", "attention_mode") if nodes else []}


def build_seedvr2(comfy, p):
    """image (-> soft blur) (+ alpha) -> SeedVR2. p: image, alpha, blur, dit, swap, attention, compile, tile, overlap,
    resolution (shortest side), seed, color, input_noise, latent_noise."""
    g = Graph(comfy)
    # the GPU to run on: the node's first device; models and work data wait in RAM ("cpu") where that exists
    offload = lambda cls: "cpu" if "cpu" in comfy.options(cls, "offload_device") else "none"  # noqa: E731
    dev = lambda cls: (comfy.options(cls, "device") or ["cuda:0"])[0]  # noqa: E731
    img = _load_image(g, p["image"])
    src = img
    if p.get("blur"):
        src = out(g.add("ImageBlur", image=img, blur_radius=2, sigma=1.0))
    if p.get("alpha"):
        src = out(g.add("JoinImageWithAlpha", image=src, alpha=[img[0], 1]))
    comp = None
    if p.get("compile") and comfy.has("SeedVR2TorchCompileSettings"):
        comp = out(g.add("SeedVR2TorchCompileSettings", backend="inductor", mode="default", fullgraph=False, dynamic=False,
                         dynamo_cache_size_limit=64, dynamo_recompile_limit=128))
    d_off = offload("SeedVR2LoadDiTModel")
    swap = max(0, min(32 if "3b" in p["dit"].lower() else 36, int(p.get("swap", 36)))) if d_off != "none" else 0
    dit = out(g.add("SeedVR2LoadDiTModel", model=p["dit"], device=dev("SeedVR2LoadDiTModel"), blocks_to_swap=swap,
                    swap_io_components=False, offload_device=d_off, cache_model=False,
                    attention_mode=p.get("attention") or "sdpa", torch_compile_args=comp))
    tile, ov = int(p.get("tile", 1024)), int(p.get("overlap", 256))
    vae = out(g.add("SeedVR2LoadVAEModel", model=SEEDVR2_VAE, device=dev("SeedVR2LoadVAEModel"), encode_tiled=True,
                    encode_tile_size=tile, encode_tile_overlap=ov, decode_tiled=True, decode_tile_size=tile,
                    decode_tile_overlap=ov, tile_debug="false", offload_device=offload("SeedVR2LoadVAEModel"),
                    cache_model=False, torch_compile_args=comp))
    up = g.add("SeedVR2VideoUpscaler", image=src, dit=dit, vae=vae, seed=int(p["seed"]) % (2 ** 32),
               resolution=int(p["resolution"]), max_resolution=0, batch_size=1, uniform_batch_size=False,
               temporal_overlap=0, prepend_frames=0, color_correction=p.get("color") or "lab",
               input_noise_scale=float(p.get("input_noise", 0)), latent_noise_scale=float(p.get("latent_noise", 0)),
               offload_device=offload("SeedVR2VideoUpscaler"), enable_debug=False)
    return g.nodes, g.add("PreviewImage", images=out(up)), g.warnings


WIDGET_TYPES = {"INT", "FLOAT", "STRING", "BOOLEAN", "COMBO"}


def _is_link(v):
    return isinstance(v, list) and len(v) == 2 and isinstance(v[0], str) and isinstance(v[1], int)


def _ordered_inputs(d):
    inp = d.get("input", {}) or {}
    order = d.get("input_order") or {}
    out = []
    for sect in ("required", "optional"):
        specs = inp.get(sect) or {}
        names = order.get(sect) or list(specs.keys())
        for n in names:
            if n in specs:
                out.append((n, specs[n]))
    return out


def _widget_default(spec):
    opts = Comfy.spec_options(spec)
    meta = spec[1] if len(spec) > 1 and isinstance(spec[1], dict) else {}
    if "default" in meta:
        return meta["default"]
    if opts:
        return opts[0]
    t = spec[0] if isinstance(spec[0], str) else "COMBO"
    return {"INT": meta.get("min", 0), "FLOAT": meta.get("min", 0.0), "STRING": "", "BOOLEAN": False}.get(t, None)


def to_ui(graph, comfy, layout=None):
    """Convert an API-format graph into a ComfyUI (litegraph) workflow that the ComfyUI page can open,
    laid out left to right by dependency depth - or where the Workflow tab put the nodes
    (layout: {node id: {"pos": [x, y], "w": width, "title": ...}})."""
    layout = layout or {}
    info = comfy.object_info()
    depth = {}

    def dep(nid, stack=()):
        if nid in depth:
            return depth[nid]
        d = 0
        for v in graph[nid]["inputs"].values():
            if _is_link(v) and v[0] in graph and v[0] not in stack:
                d = max(d, dep(v[0], stack + (nid,)) + 1)
        depth[nid] = d
        return d

    for nid in graph:
        dep(nid)
    nodes = {}
    for nid, n in graph.items():
        cls = n["class_type"]
        d = info.get(cls, {})
        inputs, widgets, known = [], [], set()
        for name, spec in _ordered_inputs(d):
            known.add(name)
            if _is_dynamic(spec):
                continue           # its entries (images.image_1, ...) become slots below
            typ = spec[0] if isinstance(spec[0], str) else "COMBO"
            meta = spec[1] if len(spec) > 1 and isinstance(spec[1], dict) else {}
            val = n["inputs"].get(name)
            if typ in WIDGET_TYPES or not isinstance(spec[0], str):
                if _is_link(val):
                    inputs.append({"name": name, "type": typ, "link": None, "widget": {"name": name}, "_src": val})
                    val = None
                widgets.append(_widget_default(spec) if val is None else val)
                if typ == "INT" and (meta.get("control_after_generate") or name in ("seed", "noise_seed")):
                    widgets.append("fixed")
                if meta.get("image_upload"):
                    widgets.append("image")
            else:
                inputs.append({"name": name, "type": typ, "link": None, "_src": val if _is_link(val) else None})
        for name, val in n["inputs"].items():          # inputs the node grows on demand (image_1, ...)
            if name not in known and _is_link(val) and val[0] in graph:
                souts = info.get(graph[val[0]]["class_type"], {}).get("output") or ["*"]
                inputs.append({"name": name, "type": souts[val[1]] if val[1] < len(souts) else "*",
                               "link": None, "_src": val})
        outs = d.get("output") or []
        onames = d.get("output_name") or outs
        nodes[nid] = {
            "id": int(nid), "type": cls, "pos": [0, 0], "size": [320, 100], "flags": {}, "order": 0, "mode": 0,
            "inputs": inputs,
            "outputs": [{"name": onames[i] if i < len(onames) else t, "type": t, "links": [], "slot_index": i}
                        for i, t in enumerate(outs)],
            "properties": {"Node name for S&R": cls},
            "widgets_values": widgets,
        }
    links, lid = [], 0
    for nid, node in nodes.items():
        for slot, inp in enumerate(node["inputs"]):
            src = inp.pop("_src", None)
            if not src or src[0] not in nodes:
                continue
            lid += 1
            o = nodes[src[0]]
            t = o["outputs"][src[1]]["type"] if src[1] < len(o["outputs"]) else inp["type"]
            links.append([lid, int(src[0]), src[1], int(nid), slot, t])
            inp["link"] = lid
            if src[1] < len(o["outputs"]):
                o["outputs"][src[1]]["links"].append(lid)
    cols = {}
    for nid in sorted(graph, key=lambda k: int(k)):
        cols.setdefault(depth[nid], []).append(nid)
    order = 0
    for c in sorted(cols):
        y = 0
        for nid in cols[c]:
            node = nodes[nid]
            h = 46 + 26 * len(node["widgets_values"]) + 22 * max(len(node["inputs"]), len(node["outputs"]), 1)
            node["pos"], node["size"], node["order"] = [c * 400, y], [340, h], order
            lay = layout.get(nid) or layout.get(str(nid)) or {}
            if lay.get("pos"):
                node["pos"] = [round(float(lay["pos"][0])), round(float(lay["pos"][1]))]
            if lay.get("w"):
                node["size"] = [round(float(lay["w"])), h]
            if lay.get("title"):
                node["title"] = lay["title"]
            order += 1
            y += h + 60
    return {"last_node_id": max((int(k) for k in graph), default=0), "last_link_id": lid,
            "nodes": [nodes[k] for k in sorted(nodes, key=lambda k: nodes[k]["order"])], "links": links,
            "groups": [], "config": {}, "extra": {"ds": {"scale": 0.65, "offset": [60, 60]}}, "version": 0.4}


def ui_to_api(wf, comfy):
    """A ComfyUI workflow file (the UI / litegraph format) -> (API graph, layout, warnings), for the
    Workflow tab. Reroute nodes are followed, Primitive nodes become plain values; notes, groups and
    nodes this ComfyUI does not know are left out (with a warning)."""
    info = comfy.object_info()
    warns = []
    if isinstance(wf, dict) and wf and all(isinstance(v, dict) and "class_type" in v for v in wf.values()):
        return {str(k): {"class_type": v["class_type"], "inputs": dict(v.get("inputs") or {})} for k, v in wf.items()}, {}, warns
    if (wf.get("definitions") or {}).get("subgraphs"):
        warns.append("This workflow has subgraphs; they are not shown here – open it in ComfyUI.")
    nodes = {n["id"]: n for n in wf.get("nodes") or []}
    links = {}
    for ln in wf.get("links") or []:
        if isinstance(ln, list) and len(ln) >= 5:
            links[ln[0]] = (ln[1], ln[2], ln[3], ln[4])
        elif isinstance(ln, dict):
            links[ln.get("id")] = (ln.get("origin_id"), ln.get("origin_slot"), ln.get("target_id"), ln.get("target_slot"))

    def source(link_id, seen=()):
        """-> ("link", [id, slot]) / ("value", v) / None for what feeds a link."""
        if link_id not in links or link_id in seen:
            return None
        oid, oslot, _t, _s = links[link_id]
        o = nodes.get(oid)
        if not o:
            return None
        if o.get("type") == "Reroute":
            ins = o.get("inputs") or []
            return source(ins[0].get("link"), seen + (link_id,)) if ins else None
        if o.get("type") == "PrimitiveNode" or o.get("type", "").startswith("Primitive"):
            vals = o.get("widgets_values") or []
            if o.get("type") == "PrimitiveNode" or o.get("type") not in info:
                return ("value", vals[0]) if vals else None
        if o.get("mode") in (2, 4):          # muted / bypassed
            return None
        return ("link", [str(oid), int(oslot)])

    graph, layout, skipped = {}, {}, set()
    for nid, n in nodes.items():
        cls = n.get("type")
        if cls in ("Reroute", "PrimitiveNode", "Note", "MarkdownNote") or n.get("mode") in (2, 4):
            continue
        d = info.get(cls)
        if not d:
            skipped.add(cls)
            continue
        vals = n.get("widgets_values")
        inputs = {}
        linked = {}
        for inp in n.get("inputs") or []:
            if inp.get("link") is not None:
                linked[inp.get("name")] = inp.get("link")
        vi = 0
        for name, spec in _ordered_inputs(d):
            if _is_dynamic(spec):
                continue
            typ = spec[0] if isinstance(spec[0], str) else "COMBO"
            meta = spec[1] if len(spec) > 1 and isinstance(spec[1], dict) else {}
            is_widget = typ in WIDGET_TYPES or not isinstance(spec[0], str)
            val = None
            if is_widget:
                if isinstance(vals, dict):
                    val = vals.get(name)
                elif isinstance(vals, list) and vi < len(vals):
                    val = vals[vi]
                vi += 1
                if typ == "INT" and (meta.get("control_after_generate") or name in ("seed", "noise_seed")) \
                        and isinstance(vals, list) and vi < len(vals) and isinstance(vals[vi], str) \
                        and vals[vi] in ("fixed", "increment", "decrement", "randomize"):
                    vi += 1
                if meta.get("image_upload") and isinstance(vals, list) and vi < len(vals) and vals[vi] in ("image", "video", "audio"):
                    vi += 1
            if name in linked:
                src = source(linked[name])
                if src:
                    val = src[1]
            if val is not None:
                inputs[name] = val
        for name, lid in linked.items():           # inputs the node grows (images.image_1 …)
            if name not in inputs:
                src = source(lid)
                if src:
                    inputs[name] = src[1]
        graph[str(nid)] = {"class_type": cls, "inputs": inputs}
        lay = {"pos": list(n.get("pos") or [0, 0])[:2]}
        if isinstance(n.get("pos"), dict):
            lay["pos"] = [n["pos"].get("0", 0), n["pos"].get("1", 0)]
        size = n.get("size")
        if isinstance(size, list) and size:
            lay["w"] = size[0]
        if n.get("title"):
            lay["title"] = n["title"]
        layout[str(nid)] = lay
    for nid, node in graph.items():               # links to nodes that were left out
        for k, v in list(node["inputs"].items()):
            if _is_link(v) and v[0] not in graph:
                del node["inputs"][k]
    if skipped:
        warns.append("Not known to this ComfyUI (left out): " + ", ".join(sorted(skipped)))
    return graph, layout, warns
