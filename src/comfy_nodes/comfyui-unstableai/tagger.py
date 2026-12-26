"""WD Tagger (SmilingWolf's taggers, Apache-2.0): Danbooru tags for a picture, for UnstableAI's Prompt helper.

ViT and EVA02 taggers (.safetensors) run in plain PyTorch, so nothing has to be installed. Other networks (SwinV2,
ConvNeXt ...) need the timm package, .onnx files need onnxruntime; both are used when ComfyUI already has them.
Models: models/wd_tagger (or wd14_tagger), <name>.safetensors or .onnx with <name>.csv, or a folder per model with
model.safetensors and selected_tags.csv."""
import csv
import json
import math
import os
from pathlib import Path

import numpy as np
import torch
import torch.nn as nn
import torch.nn.functional as F
from PIL import Image

import comfy.model_management as mm
import comfy.model_patcher
import comfy.utils
import folder_paths

FOLDER = "wd_tagger"
EXT = {".safetensors", ".onnx"}
for _n in ("wd_tagger", "wd14_tagger"):
    folder_paths.add_model_folder_path(FOLDER, os.path.join(folder_paths.models_dir, _n))
folder_paths.folder_names_and_paths[FOLDER] = (folder_paths.folder_names_and_paths[FOLDER][0], EXT)
# faces made of signs: their underscores are part of the tag
KAOMOJI = {"0_0", "(o)_(o)", "+_+", "+_-", "._.", "<o>_<o>", "<|>_<|>", "=_=", ">_<", "3_3", "6_9", ">_o", "@_@", "^_^", "o_o", "u_u", "x_x", "|_|", "||_||"}


# ------------------------------------------------------------------------------------------------ networks (timm's names)
class _Attn(nn.Module):
    def __init__(self, dim, heads, eva):
        super().__init__()
        self.heads, self.eva = heads, eva
        if eva:
            self.q_proj, self.k_proj, self.v_proj = nn.Linear(dim, dim), nn.Linear(dim, dim, bias=False), nn.Linear(dim, dim)
        else:
            self.qkv = nn.Linear(dim, dim * 3)
        self.proj = nn.Linear(dim, dim)

    def forward(self, x, rope):
        b, n, c = x.shape
        q, k, v = (self.q_proj(x), self.k_proj(x), self.v_proj(x)) if self.eva else self.qkv(x).chunk(3, -1)
        q, k, v = (t.reshape(b, n, self.heads, -1).transpose(1, 2) for t in (q, k, v))
        if rope is not None:                                   # the class token has no place
            q, k = (torch.cat((t[:, :, :1], _turn(t[:, :, 1:], rope)), 2) for t in (q, k))
        return self.proj(F.scaled_dot_product_attention(q, k, v).transpose(1, 2).reshape(b, n, c))


def _turn(x, rope):
    sin, cos = rope
    return x * cos + torch.stack((-x[..., 1::2], x[..., ::2]), -1).reshape(x.shape) * sin


class _Mlp(nn.Module):
    def __init__(self, dim, hidden, eva):
        super().__init__()
        self.eva = eva
        if eva:
            self.fc1_g, self.fc1_x, self.norm = nn.Linear(dim, hidden), nn.Linear(dim, hidden), nn.LayerNorm(hidden, eps=1e-6)
        else:
            self.fc1 = nn.Linear(dim, hidden)
        self.fc2 = nn.Linear(hidden, dim)

    def forward(self, x):
        if self.eva:
            return self.fc2(self.norm(F.silu(self.fc1_g(x)) * self.fc1_x(x)))
        return self.fc2(F.gelu(self.fc1(x), approximate="tanh"))


class _Block(nn.Module):
    def __init__(self, dim, heads, hidden, eva):
        super().__init__()
        self.norm1, self.attn = nn.LayerNorm(dim, eps=1e-6), _Attn(dim, heads, eva)
        self.norm2, self.mlp = nn.LayerNorm(dim, eps=1e-6), _Mlp(dim, hidden, eva)

    def forward(self, x, rope):
        x = x + self.attn(self.norm1(x), rope)
        return x + self.mlp(self.norm2(x))


class Tagger(nn.Module):
    """ViT (no class token) or EVA02 (class token, rotary positions, SwiGLU), its sizes read from the weights."""

    def __init__(self, sd):
        super().__init__()
        eva = "blocks.0.attn.q_proj.weight" in sd
        dim, _c, patch, _p = sd["patch_embed.proj.weight"].shape
        depth = 1 + max(int(k.split(".")[1]) for k in sd if k.startswith("blocks."))
        hidden = sd["blocks.0.mlp.fc1_g.weight" if eva else "blocks.0.mlp.fc1.weight"].shape[0]
        self.eva, self.grid = eva, math.isqrt(sd["pos_embed"].shape[1] - (1 if eva else 0))
        self.size, self.heads = self.grid * patch, dim // 64
        self.patch_embed = nn.Module()
        self.patch_embed.proj = nn.Conv2d(3, dim, patch, patch)
        self.pos_embed = nn.Parameter(torch.zeros(sd["pos_embed"].shape))
        if eva:
            self.cls_token = nn.Parameter(torch.zeros(1, 1, dim))
        self.blocks = nn.ModuleList(_Block(dim, self.heads, hidden, eva) for _ in range(depth))
        self.after = "fc_norm" if "fc_norm.weight" in sd else "norm"
        setattr(self, self.after, nn.LayerNorm(dim, eps=1e-6))
        self.head = nn.Linear(dim, sd["head.weight"].shape[0])

    def _rope(self, like):
        half = 64 // 4
        bands = 10000.0 ** -(torch.arange(half, device=like.device, dtype=torch.float32) / half)
        at = torch.arange(self.grid, device=like.device, dtype=torch.float32)[:, None] * bands
        y, x = at[:, None].expand(-1, self.grid, -1), at[None].expand(self.grid, -1, -1)
        a = torch.cat((y, x), -1).reshape(self.grid ** 2, -1).repeat_interleave(2, -1)
        return a.sin().to(like.dtype), a.cos().to(like.dtype)

    def forward(self, x):
        x = self.patch_embed.proj(x).flatten(2).transpose(1, 2)
        if self.eva:
            x = torch.cat((self.cls_token.expand(x.shape[0], -1, -1), x), 1)
        x = x + self.pos_embed
        rope = self._rope(x) if self.eva else None
        for b in self.blocks:
            x = b(x, rope)
        norm = getattr(self, self.after)
        x = norm(x[:, 1:].mean(1)) if self.after == "fc_norm" else norm(x)[:, 1 if self.eva else 0:].mean(1)
        return self.head(x)


def _build(sd, path):
    plain = "pos_embed" in sd and "head.weight" in sd and ("blocks.0.attn.qkv.weight" in sd and "cls_token" not in sd or "blocks.0.mlp.fc1_g.weight" in sd and "blocks.0.attn.q_proj.weight" in sd)
    if plain:
        net = Tagger(sd)
        net.load_state_dict(sd, strict=True)
        return net, net.size
    cfgf = Path(path).with_name("config.json")
    try:
        import timm
        cfg = json.loads(cfgf.read_text(encoding="utf-8"))
    except ImportError:
        raise RuntimeError(f"{Path(path).name} is neither a ViT nor an EVA02 tagger; this one needs the timm package, which ComfyUI doesn't have. "
                           "Use wd-vit-tagger-v3, wd-vit-large-tagger-v3 or wd-eva02-large-tagger-v3.") from None
    except OSError:
        raise RuntimeError(f"{Path(path).name} needs its config.json beside it (from the model's Hugging Face page).") from None
    net = timm.create_model(cfg["architecture"], num_classes=cfg["num_classes"], **(cfg.get("model_args") or {}))
    net.load_state_dict(sd, strict=True)
    return net, cfg["pretrained_cfg"]["input_size"][1]


# ------------------------------------------------------------------------------------------------ tags
def _tags(path, count):
    """[(name, category)] for a model with `count` outputs: its own .csv, else the one in its folder that fits."""
    p = Path(path)
    near = [p.with_suffix(".csv"), p.with_name("selected_tags.csv")] + sorted(p.parent.glob("*.csv"))
    seen = []
    for f in near:
        if f in seen or not f.is_file():
            continue
        seen.append(f)
        with open(f, encoding="utf-8", newline="") as h:
            rows = [(r.get("name") or "", str(r.get("category") or "0")) for r in csv.DictReader(h)]
        if len(rows) == count:
            return rows
    raise FileNotFoundError(f"{p.name} needs its tag list (selected_tags.csv, {count} tags) beside it" + (": the one there belongs to another model." if seen else "."))


def _picture(img, size):
    """[H, W, 3] 0..1 -> BGR 0..255 [size, size, 3], on a white square, as the taggers were trained."""
    im = Image.fromarray((img[..., :3].cpu().float().clamp(0, 1).numpy() * 255 + 0.5).astype(np.uint8))
    side = max(im.size)
    sq = Image.new("RGB", (side, side), (255, 255, 255))
    sq.paste(im, ((side - im.width) // 2, (side - im.height) // 2))
    return np.asarray(sq.resize((size, size), Image.BICUBIC), np.float32)[..., ::-1].copy()


_loaded = {}


def _torch(path):
    key = (path, os.path.getmtime(path))
    if key not in _loaded:
        _loaded.clear()
        net, size = _build(comfy.utils.load_torch_file(path, safe_load=True), path)
        net = net.eval().requires_grad_(False)
        _loaded[key] = (comfy.model_patcher.ModelPatcher(net, load_device=mm.get_torch_device(), offload_device=mm.unet_offload_device()), size)
    return _loaded[key]


def _scores(path, img):
    if path.lower().endswith(".onnx"):
        try:
            import onnxruntime as ort
        except ImportError:
            raise RuntimeError("An .onnx tagger needs onnxruntime, which ComfyUI doesn't have. Use the model's .safetensors file instead.") from None
        s = ort.InferenceSession(path, providers=["CPUExecutionProvider"])
        i = s.get_inputs()[0]
        first = i.shape[1] == 3                                # colours first?
        side = i.shape[2] if isinstance(i.shape[2], int) else 448
        x = _picture(img, side)[None]
        y = s.run(None, {i.name: ((x / 127.5 - 1).transpose(0, 3, 1, 2) if first else x).astype(np.float32)})[0][0]
        return y if 0 <= y.min() and y.max() <= 1 else 1 / (1 + np.exp(-y))
    patcher, size = _torch(path)
    x = torch.from_numpy(_picture(img, size)).permute(2, 0, 1)[None] / 127.5 - 1
    mm.load_models_gpu([patcher], force_full_load=True)
    with torch.no_grad():
        return patcher.model(x.to(patcher.load_device)).float().sigmoid()[0].cpu().numpy()


class UAIWDTagger:
    CATEGORY = "UnstableAI/text"
    RETURN_TYPES = ("STRING",)
    RETURN_NAMES = ("tags",)
    FUNCTION = "tag"
    DESCRIPTION = "Danbooru tags for a picture (SmilingWolf's WD taggers). Models go into models/wd_tagger."

    @classmethod
    def INPUT_TYPES(cls):
        return {"required": {"image": ("IMAGE",), "model_name": (folder_paths.get_filename_list(FOLDER),),
                             "threshold": ("FLOAT", {"default": 0.35, "min": 0.05, "max": 1.0, "step": 0.01, "tooltip": "How sure the tagger must be of a general tag"}),
                             "character_threshold": ("FLOAT", {"default": 0.85, "min": 0.05, "max": 1.0, "step": 0.01, "tooltip": "The same for character names"})}}

    def tag(self, image, model_name, threshold, character_threshold):
        path = folder_paths.get_full_path(FOLDER, model_name)
        if not path:
            raise FileNotFoundError(f"UAI WD Tagger: {model_name} is not in models/{FOLDER}.")
        scores = _scores(path, image[0])
        # category 0 = general, 4 = character, 9 = rating; characters first, each group by certainty
        found = sorted(((c == "4", float(s), n) for s, (n, c) in zip(scores, _tags(path, len(scores)))
                        if (c == "4" and s >= character_threshold) or (c == "0" and s >= threshold)), reverse=True)
        names = [n if n in KAOMOJI else n.replace("_", " ") for _c, _s, n in found]
        # a bracket in a prompt means weight: the ones in names (saber (fate)) are escaped
        return (", ".join(n.replace("(", "\\(").replace(")", "\\)") for n in names),)


NODES = {"UAI_WDTagger": (UAIWDTagger, "UAI WD Tagger")}
