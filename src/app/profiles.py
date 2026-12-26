"""Model family profiles: how each family is loaded and sampled in ComfyUI.

Everything here can be overridden without touching code: create
model_profiles.json in the project folder with the same structure
(only the keys you want to change), e.g.
    {"anima": {"clip_types": ["stable_diffusion"], "defaults": {"steps": 24}}}

Lists such as clip_types / latent are *candidates*: the first one the
connected ComfyUI actually offers is used.
"""
import json

from .config import CFG_DIR, _merge

SDXL_BASE = {
    "loader": "checkpoint",          # CheckpointLoaderSimple (model + clip + vae in one file)
    "native": 1024, "multiple": 8,
    "sampler_mode": "ksampler",
    "features": {"negative": True, "controlnet": True, "reference": "ipadapter", "clip_skip": True},
    "hints": {},
}

FLOW_BASE = {
    "loader": "unet",                # UNETLoader + CLIPLoader + VAELoader
    "native": 1024, "multiple": 16,
    "sampler_mode": "ksampler",
    "shift_nodes": ["ModelSamplingAuraFlow", "ModelSamplingSD3"],
    "features": {"negative": True, "controlnet": True, "reference": None, "clip_skip": False},
}

FAMILIES = {
    "sdxl": _merge(SDXL_BASE, {
        "label": "SDXL",
        "defaults": {"steps": 28, "cfg": 6.0, "sampler": "dpmpp_2m", "scheduler": "karras", "clip_skip": 1},
    }),
    "illustrious": _merge(SDXL_BASE, {
        "label": "Illustrious",
        "defaults": {"steps": 28, "cfg": 5.5, "sampler": "euler_ancestral", "scheduler": "normal", "clip_skip": 2},
    }),
    "sdxl_vpred": _merge(SDXL_BASE, {
        "label": "SDXL / Illustrious V-pred",
        "vpred": True, "zsnr": True,
        "defaults": {"steps": 28, "cfg": 4.5, "sampler": "euler", "scheduler": "normal", "clip_skip": 2,
                     "rescale_cfg": 0.7},
    }),
    "anima": _merge(FLOW_BASE, {
        "label": "Anima 1.0",
        "multiple": 8,
        "clip_types": ["anima", "stable_diffusion", "qwen_image"],
        "latent": ["EmptySD3LatentImage", "EmptyLatentImage"],
        "features": {"reference": "anima_ref"},   # ComfyUI-Anima-Ref-Adapter node pack
        "hints": {"model": ["anima"], "clip": ["qwen_3_06b"], "vae": ["qwen_image_vae"]},
        "encoder_size": [0.6],                 # Qwen3 0.6B
        "defaults": {"steps": 30, "cfg": 4.0, "sampler": "er_sde", "scheduler": "simple"},
    }),
    "krea2": _merge(FLOW_BASE, {
        "label": "Krea 2",
        "clip_types": ["krea2"],
        "latent": ["EmptyLatentImage"],
        "zero_negative_at_cfg1": True,
        "hints": {"model": ["krea2", "krea-2", "krea_2"], "clip": ["qwen3vl_4b"], "vae": ["qwen_image_vae"]},
        "encoder_size": [4],                   # Qwen3-VL 4B
        "features": {"layout_boxes": True,          # prompt boxes go into Krea 2's JSON layout caption
                     "reference": "krea2_edit",   # ComfyUI-Krea2Edit node pack + the Identity / General Edit LoRAs
                     "controlnet": "krea2_control"},  # comfyui-krea2-controlnet: Control LoRAs (depth …) on control layers
        "defaults": {"steps": 8, "cfg": 1.0, "sampler": "euler", "scheduler": "simple"},
    }),
    "moss": _merge(FLOW_BASE, {
        "label": "MOSS-Image",
        "clip_types": ["moss_image"],
        "latent": ["EmptyFlux2LatentImage", "EmptySD3LatentImage", "EmptyLatentImage"],
        "encoder_size": [9],                   # Qwen3.5 9B
        "hints": {"model": ["moss_image", "moss-image"], "clip": ["qwen3.5_9b", "qwen35"],
                  "vae": ["flux2-vae", "flux2_vae", "moss-image-vae", "full_encoder_small_decoder"]},
        "defaults": {"steps": 25, "cfg": 2.5, "sampler": "er_sde", "scheduler": "simple"},
        "features": {"reference": "snapref_moss"},      # SnapRef Moss: characters and / or a style, a role per picture
    }),
    "qwen21": _merge(FLOW_BASE, {
        "label": "Qwen-Image 2.1",
        "native": 2048,
        "multiple": 32,
        "clip_types": ["qwen_image"],
        "latent": ["EmptyLatentImage"],
        "encoder": "TextEncodeQwenImage21",   # also carries the reference images
        "features": {"reference": "qwen_encode"},
        "encoder_size": [8],                   # Qwen3-VL 8B (2560-wide 4B features crash the model)
        "hints": {"model": ["qwen_image_2.1", "qwen-image-2.1"], "clip": ["qwen3vl_8b"],
                  "vae": ["qwen_image_2.1_vae"]},
        "defaults": {"steps": 25, "cfg": 1.0, "sampler": "euler", "scheduler": "simple"},
    }),
    # MiniMax H3 image models (ComfyUI 0.44+, core nodes). One conditioning node reads the prompt and up to nine
    # pictures (<Picture 1> = the picture to edit, the references follow) and makes the latent; no negative prompt.
    "h3": _merge(FLOW_BASE, {
        "label": "MiniMax H3",
        "native": 4096, "multiple": 32, "min_mp": 4.19,         # Native size button: 4096 x 4096; weak below about 4 MP
        "clip_types": ["minimax"],
        "encoder": "MiniMaxH3ImageConditioning",
        "h3": "full",
        "max_images": 16,
        "shift_nodes": [],
        "no_soft_inpaint": True,
        "zero_negative_at_cfg1": True,
        "features": {"negative": False, "reference": "h3_encode", "controlnet": False},
        "hints": {"model": ["minimax_h3_image_pruned_w4a8", "minimax_h3_image_pruned_int8", "minimax_h3_image"],
                  "clip": ["qwen3vl_32b_minimax_h3_nvfp4", "qwen3vl_32b_minimax"], "vae": ["minimax_h3_image_vae"]},
        "defaults": {"steps": 6, "cfg": 1.0, "sampler": "euler", "scheduler": "simple"},
    }),
    "h3_fast": _merge(FLOW_BASE, {
        "label": "MiniMax H3 (fast)",
        "native": 2912, "multiple": 32, "min_mp": 4.19,         # p-h3-image: 8 MP by default, at least 4 MP for edits
        "clip_types": ["minimax"],
        "encoder": "PH3ImageConditioning",
        "h3": "fast",
        "max_images": 9,                      # PH3ImageConditioning: image_1 ... image_9
        "sampler_mode": "ph3",               # ModelSamplingMiniMaxH3 1/1 + the 8 fixed sigmas + BasicGuider
        # Pruna's one-file p-h3-image, or the MiniMax H3 fl2va model + the p-h3-image LoRA (added by itself)
        "shift_nodes": [],
        "no_soft_inpaint": True,
        "zero_negative_at_cfg1": True,
        "features": {"negative": False, "reference": "h3_encode", "controlnet": False},
        "hints": {"model": ["p-h3-image_w4a8", "p-h3-image", "fl2va"],
                  "clip": ["p-h3-image_text_encoder_w4a8", "p-h3-image_text_encoder"], "vae": ["p-h3-image_vae"]},
        "defaults": {"steps": 8, "cfg": 1.0, "sampler": "er_sde", "scheduler": "simple"},
    }),
    "flux2_klein": _merge(FLOW_BASE, {
        "label": "FLUX.2 Klein",
        "clip_types": ["flux2"],
        "latent": ["EmptyFlux2LatentImage", "EmptySD3LatentImage"],
        "sampler_mode": "flux2",              # Flux2Scheduler + CFGGuider + SamplerCustomAdvanced
        "shift_nodes": [],
        "zero_negative_at_cfg1": True,
        "features": {"reference": "reference_latent"},
        "hints": {"model": ["klein"], "clip": ["qwen_3_8b", "qwen_3_4b"], "vae": ["flux2-vae", "flux2_vae", "full_encoder_small_decoder"]},
        "encoder_size_by_model": {"4": [4], "9": [8]},   # Klein 4B -> Qwen3 4B, Klein 9B -> Qwen3 8B
        "defaults": {"steps": 4, "cfg": 1.0, "sampler": "euler", "scheduler": "simple"},
    }),
}


def load():
    fams = FAMILIES
    p = CFG_DIR / "model_profiles.json"
    if p.exists():
        try:
            fams = _merge(FAMILIES, json.loads(p.read_text(encoding="utf-8")))
        except Exception as e:  # noqa: BLE001
            print(f"[profiles] model_profiles.json ignored: {e}")
    return fams
