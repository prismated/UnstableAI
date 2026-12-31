"""Manager: what UnstableAI needs in ComfyUI (models per family, ControlNets, references, node packs),
what is already there (also under other names, or a file you located yourself), and downloads from
Hugging Face, Civitai and GitHub with your API keys.

A *slot* is one thing a family needs ("Qwen-Image 2.1 text encoder"). It is satisfied by any file in the
right ComfyUI folder whose name matches the slot, or by a file you located for it. Its *options* are the
files that can be downloaded for it: the default (sized for most PCs, int8 / fp8) and, for 24 GB GPUs,
an advanced full-precision one.

Downloads run one after another in a background thread; each is resumable (.part file + HTTP Range)."""
import fnmatch
import json
import os
import re
import shutil
import struct
import threading
import time
import uuid
from pathlib import Path
from urllib.parse import parse_qs, quote, unquote, urlparse

import requests

from . import config

HF = os.environ.get("UAI_HF_BASE", "https://huggingface.co").rstrip("/")
CIVITAI = os.environ.get("UAI_CIVITAI_BASE", "https://civitai.com").rstrip("/")
UA = {"User-Agent": "UnstableAI/1.0"}

# ComfyUI folder kinds -> folder names that ComfyUI loads them from
KINDS = {
    "checkpoints": ["checkpoints"],
    "diffusion_models": ["diffusion_models", "unet"],
    "text_encoders": ["text_encoders", "clip"],
    "vae": ["vae"],
    "loras": ["loras"],
    "controlnet": ["controlnet"],
    "model_patches": ["model_patches"],
    "ipadapter": ["ipadapter"],
    "clip_vision": ["clip_vision"],
    "upscale_models": ["upscale_models"],
    "embeddings": ["embeddings"],
    "background_removal": ["background_removal"],
    "snapref_moss": ["snapref_moss", "loras"],
    "seedvr2": ["SEEDVR2", "seedvr2"],          # the folder on disk, and the name ComfyUI knows it by
    "wd_tagger": ["wd_tagger", "wd14_tagger"],
}
KIND_LABEL = {
    "checkpoints": "Checkpoint", "diffusion_models": "Diffusion model", "text_encoders": "Text encoder",
    "vae": "VAE", "loras": "LoRA", "controlnet": "ControlNet", "model_patches": "Model patch (LLLite)",
    "ipadapter": "IP-Adapter", "clip_vision": "Image encoder (CLIP Vision)", "upscale_models": "Upscale model",
    "embeddings": "Embedding", "background_removal": "Background removal model", "snapref_moss": "SnapRef Moss adapter",
    "seedvr2": "SeedVR2 model", "wd_tagger": "WD Tagger model",
}
MODEL_EXT = (".safetensors", ".sft", ".gguf", ".ckpt", ".pt", ".pth", ".bin")


def pack_folder_name(pack):
    """The folder a node pack gets in custom_nodes: its own "folder" (a pack inside a sub-folder of a repository),
    else the repository's name."""
    return pack.get("folder") or pack["repo"].split("/")[1]


def _hf(repo, file, size=None, save_as=None):
    return {"src": "hf", "repo": repo, "file": file, "size_gb": size, "save_as": save_as}


def _civ(model, size=None):
    return {"src": "civitai", "model": model, "size_gb": size}


def _url(url, size=None, save_as=None):
    return {"src": "url", "url": url, "size_gb": size, "save_as": save_as}


# checkpoints bring their own VAE; this one is for those with a bad or missing one, and stays stable in 16 bit
SDXL_VAE = dict(_hf("madebyollin/sdxl-vae-fp16-fix", "sdxl_vae.safetensors", 0.34, save_as="sdxl-vae-fp16-fix.safetensors"),
                label="SDXL VAE fp16-fix (MIT)")
LIC_ESRGAN = "Real-ESRGAN, Xintao Wang and others (project under BSD-3-Clause)"
LIC_PHIPS = "CC BY 4.0, Philip Hofmann (Phips)"
LIC_JOY = "fancyfeast (GGUF by concedo); built on Llama 3.1, so Meta's Llama 3.1 licence applies"
GFPGAN_TERMS = ("GFPGAN v1.4 (Tencent ARC) restores faces. Its publisher states no licence for the model file, and it was trained on FFHQ, "
                "a collection of photos for non-commercial use. Whether you may use it, above all for commercial work, is yours to check.\n\n"
                "It draws a plausible face, not always the real one: eye colour, freckles and wrinkles can change.\n\nDownload it?")

# --------------------------------------------------------------------------------------------------
# what UnstableAI needs. groups: one per family, then shared extras. Each slot: id, label, kind,
# match (regex on file names that already satisfy it), options (default first; advanced = 24 GB+ GPUs)
CATALOG = [
    {"id": "sdxl", "label": "SDXL", "family": "sdxl", "slots": [
        {"id": "sdxl.model", "label": "Checkpoint", "kind": "checkpoints", "basic": True,
         "match": r"^(?!.*(noob|illustrious|wai|pony|vpred|v-pred|v_pred|manticore)).*(juggernaut|sdxl|sd_xl|realvis|xl_base)",
         "options": [dict(_hf("RunDiffusion/Juggernaut-XL-v9", "Juggernaut-XL_v9_RunDiffusionPhoto_v2.safetensors", 7.11),
                          label="Juggernaut XL v9 (photo-real)")]},
        {"id": "sdxl.vae", "label": "VAE (optional) – SDXL fp16-fix", "kind": "vae", "match": r"sdxl.*vae.*(fp16|fix)|(fp16|fix).*sdxl.*vae",
         "options": [dict(SDXL_VAE)]},
    ]},
    {"id": "illustrious", "label": "Illustrious / NoobAI", "family": "illustrious", "slots": [
        {"id": "illustrious.model", "label": "Checkpoint", "kind": "checkpoints", "basic": True,
         "match": r"^(?!.*(vpred|v-pred|v_pred|manticore)).*(noob|illustrious|wai[-_]|waiillu)",
         "options": [dict(_hf("Laxhar/noobai-XL-1.1", "*.safetensors", 7.1), label="NoobAI-XL 1.1 (eps)"),
                     dict(_civ(827184, 6.9), label="WAI-illustrious-SDXL (Civitai, latest version)")]},
        {"id": "illustrious.vae", "label": "VAE (optional) – SDXL fp16-fix", "kind": "vae", "match": r"sdxl.*vae.*(fp16|fix)|(fp16|fix).*sdxl.*vae",
         "options": [dict(SDXL_VAE)]},
    ]},
    {"id": "sdxl_vpred", "label": "Illustrious V-pred", "family": "sdxl_vpred", "slots": [
        {"id": "vpred.model", "label": "Checkpoint", "kind": "checkpoints", "basic": True,
         "match": r"vpred|v-pred|v_pred|manticore",
         "options": [dict(_hf("Laxhar/noobai-XL-Vpred-1.0", "NoobAI-XL-Vpred-v1.0.safetensors", 7.11), label="NoobAI-XL V-pred 1.0"),
                     dict(_civ(1208658, 6.9), label="Manticore V-pred Traditional (Civitai, latest version)")]},
        {"id": "vpred.vae", "label": "VAE (optional) – SDXL fp16-fix", "kind": "vae", "match": r"sdxl.*vae.*(fp16|fix)|(fp16|fix).*sdxl.*vae",
         "options": [dict(SDXL_VAE)]},
    ]},
    {"id": "anima", "label": "Anima 1.0", "family": "anima", "slots": [
        {"id": "anima.model", "label": "Diffusion model", "kind": "diffusion_models", "basic": True, "match": r"anima",
         "options": [dict(_hf("circlestone-labs/Anima", "split_files/diffusion_models/anima-base-v1.0.safetensors", 3.99), label="Anima base 1.0")]},
        {"id": "anima.clip", "label": "Text encoder (Qwen3 0.6B)", "kind": "text_encoders", "basic": True, "match": r"qwen_?3_?0\.?6b|qwen3[-_]0\.6b",
         "options": [dict(_hf("circlestone-labs/Anima", "split_files/text_encoders/qwen_3_06b_base.safetensors", 1.14), label="Qwen3 0.6B base")]},
        {"id": "anima.vae", "label": "VAE (Qwen-Image)", "kind": "vae", "basic": True, "match": r"^qwen_image_vae|qwen-image-vae",
         "options": [dict(_hf("circlestone-labs/Anima", "split_files/vae/qwen_image_vae.safetensors", 0.24), label="Qwen-Image VAE")]},
        {"id": "anima.snapref_v3", "label": "Reference – SnapRef v3 Stable (character, style, both, two characters)", "kind": "loras",
         "match": r"snapref[-_]?v3",
         "options": [dict(_hf("0ppxnhximxr/snapref-v3", "*snapref_v3.safetensors", 0.76), label="SnapRef v3 BF16"),
                     dict(_hf("0ppxnhximxr/snapref-v3", "*snapref_v3_fp8.safetensors", 0.39), label="SnapRef v3 FP8 (half the size; results can differ slightly)")]},
        {"id": "anima.snapref_v2s", "label": "SnapRef v2s PRE1 (older; only to repeat pictures made with it)",
         "kind": "loras", "match": r"snapref_v2s",
         "options": [dict(_hf("0ppxnhximxr/snapref-v2s", "*snapref_v2s_pre1.safetensors", 0.54), label="SnapRef v2s PRE1 BF16 (Hugging Face)"),
                     dict(_hf("0ppxnhximxr/snapref-v2s", "*snapref_v2s_pre1_fp8.safetensors", 0.28), label="SnapRef v2s PRE1 FP8 (half the size; Style results can differ slightly)")]},
        {"id": "anima.snapref", "label": "SnapRef v2a (older; only to repeat pictures made with it)", "kind": "loras", "match": r"snapref[-_]?v2a",
         "options": [dict(_hf("0ppxnhximxr/snapref-v2a", "*snapref_v2a.safetensors", 0.4), label="SnapRef v2a (Hugging Face)"),
                     dict(_civ(3028191, 0.4), label="SnapRef v2a (Civitai)")]},
        {"id": "anima.refadapter", "label": "Reference – Anima Ref Adapter v2", "kind": "loras", "match": r"anima_ref_adapter",
         "options": [dict(_hf("ElectronGirl/anima-ref-adapter", "anima_ref_adapter_v2_r64.safetensors", 0.18), label="Anima Ref Adapter v2 (r64)")]},
    ]},
    {"id": "qwen21", "label": "Qwen-Image 2.1", "family": "qwen21", "slots": [
        {"id": "qwen21.model", "label": "Diffusion model", "kind": "diffusion_models", "basic": True,
         "match": r"qwen[_-]?image[_-]?2\.?1(?!.*vae)|qwenimage21",
         "options": [dict(_hf("Comfy-Org/Qwen-Image-2.1", "diffusion_models/qwen_image_2.1_int8_convrot.safetensors", 7.3), label="Qwen-Image 2.1 int8 (lower memory)"),
                     dict(_hf("Comfy-Org/Qwen-Image-2.1", "diffusion_models/qwen_image_2.1_bf16.safetensors", 14.2), label="Qwen-Image 2.1 bf16 (full precision)", advanced=True)]},
        {"id": "qwen21.clip", "label": "Text encoder (Qwen3-VL 8B)", "kind": "text_encoders", "basic": True, "match": r"qwen_?3_?vl_?8b",
         "options": [dict(_hf("Comfy-Org/Qwen3-VL", "text_encoders/qwen3vl_8b_fp8_scaled.safetensors", 10.6), label="Qwen3-VL 8B fp8"),
                     dict(_hf("Comfy-Org/Qwen-Image-2.1", "text_encoders/qwen3vl_8b_bf16.safetensors", 17.5), label="Qwen3-VL 8B bf16", advanced=True)]},
        {"id": "qwen21.vae", "label": "VAE (Qwen-Image 2.1)", "kind": "vae", "basic": True, "match": r"qwen_image_2\.?1_vae|qwen-image-2\.1-vae",
         "options": [dict(_hf("Comfy-Org/Qwen-Image-2.1", "vae/qwen_image_2.1_vae_bf16.safetensors", 0.5), label="Qwen-Image 2.1 VAE")]},
        {"id": "qwen21.restore", "label": "Restore LoRA (Upscale / Restoration tabs)", "kind": "loras", "match": r"qwen-image-2\.1-restore",
         "options": [dict(_hf("ausboss/Qwen-Image-2.1-Restore-LoRA", "qwen-image-2.1-restore.safetensors", 0.15), label="Qwen-Image 2.1 Restore LoRA (step 1500)")]},
        {"id": "qwen21.turbo", "label": "Turbo LoRA (Upscale / Restoration tabs)", "kind": "loras", "match": r"viggle-turbo|qwen.*2\.1.*turbo",
         "options": [dict(_hf("Viggle/Qwen-Image-2.1-viggle-turbo", "Qwen-Image-2.1-viggle-turbo-v0.3-6step-lora-r128.safetensors", 0.68), label="Viggle Turbo v0.3 r128")]},
    ]},
    {"id": "krea2", "label": "Krea 2", "family": "krea2", "slots": [
        {"id": "krea2.model", "label": "Diffusion model", "kind": "diffusion_models", "basic": True, "match": r"krea[-_]?2",
         "options": [dict(_hf("Comfy-Org/Krea-2", "diffusion_models/krea2_turbo_fp8_scaled.safetensors", 12.0), label="Krea 2 Turbo fp8")]},
        {"id": "krea2.clip", "label": "Text encoder (Qwen3-VL 4B)", "kind": "text_encoders", "basic": True, "match": r"qwen_?3_?vl_?4b",
         "options": [dict(_hf("Comfy-Org/Qwen3-VL", "text_encoders/qwen3vl_4b_fp8_scaled.safetensors", 5.24), label="Qwen3-VL 4B fp8"),
                     dict(_hf("Comfy-Org/Qwen3-VL", "text_encoders/qwen3vl_4b_bf16.safetensors", 8.88), label="Qwen3-VL 4B bf16", advanced=True)]},
        {"id": "krea2.vae", "label": "VAE (Qwen-Image)", "kind": "vae", "basic": True, "match": r"^qwen_image_vae|qwen-image-vae",
         "options": [dict(_hf("circlestone-labs/Anima", "split_files/vae/qwen_image_vae.safetensors", 0.24), label="Qwen-Image VAE")]},
        # Raw: the undistilled base - only for edits that need real guidance (removals: CFG 3, ~20 steps); the fp8 /
        # int8 files are as large as Turbo fp8, so whatever runs Turbo fp8 runs these (each step twice at CFG > 1)
        {"id": "krea2.raw", "label": "Raw model (removals: CFG 3, ~20 steps)", "kind": "diffusion_models", "match": r"krea[-_]?2[-_]?raw",
         "options": [dict(_hf("Comfy-Org/Krea-2", "diffusion_models/krea2_raw_fp8_scaled.safetensors", 12.0), label="Krea 2 Raw fp8"),
                     dict(_hf("Comfy-Org/Krea-2", "diffusion_models/krea2_raw_int8_convrot.safetensors", 13.5), label="Krea 2 Raw int8 (RTX 30xx)")]},
        # control layers: Control LoRAs through facok's comfyui-krea2-controlnet (one per picture)
        {"id": "krea2.depth", "label": "Depth Control LoRA (control layers, depth preprocessor)", "kind": "loras",
         "match": r"depth[-_]control[-_]lora|krea[-_]?2.*depth.*control|krea[-_]?2.*control.*depth",
         "options": [dict(_hf("Patil/Krea-2-depth-controlnet", "depth-control-lora.safetensors", 0.86), label="Krea 2 Depth Control LoRA (Patil)")]},
        # references (References panel): ComfyUI-Krea2Edit + these LoRAs (conradlocke/krea2-identity-edit; free for
        # personal / non-commercial use). The r128 / r64 files are rank-reduced with near-identical quality.
        {"id": "krea2.identity", "label": "Identity Edit V2 LoRA (a person from a reference photo)", "kind": "loras",
         "match": r"krea2_identity_edit_v2",
         "options": [dict(_hf("conradlocke/krea2-identity-edit", "krea2_identity_edit_v2_r128.safetensors", 0.91), label="Identity Edit V2 r128"),
                     dict(_hf("conradlocke/krea2-identity-edit", "krea2_identity_edit_v2_r64.safetensors", 0.46), label="Identity Edit V2 r64 (smallest)"),
                     dict(_hf("conradlocke/krea2-identity-edit", "krea2_identity_edit_v2.safetensors", 1.83), label="Identity Edit V2 full", advanced=True)]},
        {"id": "krea2.general", "label": "General Edit V2 LoRA (edit a picture by instruction)", "kind": "loras",
         "match": r"krea2_general_edit_v2",
         "options": [dict(_hf("conradlocke/krea2-identity-edit", "krea2_general_edit_v2_r128.safetensors", 0.91), label="General Edit V2 r128"),
                     dict(_hf("conradlocke/krea2-identity-edit", "krea2_general_edit_v2_r64.safetensors", 0.46), label="General Edit V2 r64 (smallest)"),
                     dict(_hf("conradlocke/krea2-identity-edit", "krea2_general_edit_v2.safetensors", 1.83), label="General Edit V2 full", advanced=True)]},
    ]},
    {"id": "moss", "label": "MOSS-Image", "family": "moss", "slots": [
        # the official ComfyUI templates (Manager › Workflows) use these exact files: SFT int8, Qwen3.5 9B w4a8, FLUX.2 small VAE
        {"id": "moss.model", "label": "Diffusion model", "kind": "diffusion_models", "basic": True, "match": r"moss[_-]?image(?!.*(lora|edit|control))",
         "options": [dict(_hf("Comfy-Org/MOSS-Image", "*moss_image_sft_int8_convrot.safetensors", 5.04), label="MOSS-Image SFT int8"),
                     dict(_hf("Comfy-Org/MOSS-Image", "*moss_image_sft_bf16.safetensors", 10.2), label="MOSS-Image SFT bf16", advanced=True)]},
        # SnapRef Moss was trained and checked on Base (SFT and few-step versions: untested by its author)
        {"id": "moss.base", "label": "Base model (for SnapRef references)", "kind": "diffusion_models", "match": r"moss[_-]?image[_-]?base",
         "options": [dict(_hf("Comfy-Org/MOSS-Image", "*moss_image_base_bf16.safetensors", 10.2), label="MOSS-Image Base bf16")]},
        {"id": "moss.snapref", "label": "Reference – SnapRef Moss v4 Stable (character, style, both, 2–4 people)", "kind": "snapref_moss",
         "match": r"snapref[-_]?moss[-_]?v4",
         "options": [dict(_hf("0ppxnhximxr/SnapRef-Moss-v4", "*snapref_moss_v4.safetensors", 2.91), label="SnapRef Moss v4 FP32 (as in the author's workflow)"),
                     dict(_hf("0ppxnhximxr/SnapRef-Moss-v4", "*snapref_moss_v4_fp8.safetensors", 0.74), label="SnapRef Moss v4 FP8 (a quarter of the size; small details can change)")]},
        # not the Qwen-Image 2.1 prompt-enhancer build of Qwen3.5 9B (qwen3.5_9b_qwen_image_2.1_pe_...)
        {"id": "moss.clip", "label": "Text encoder (Qwen3.5 9B)", "kind": "text_encoders", "basic": True,
         "match": r"^(?!.*(qwen_?image|_pe[_.]|[-_]pe$)).*(qwen_?3\.?5_?9b|qwen35)",
         "options": [dict(_hf("Comfy-Org/MOSS-Image", "*qwen3.5_9b_w4a8_gptq.safetensors", 9.08), label="Qwen3.5 9B w4a8 (as in the official workflows)"),
                     dict(_hf("Comfy-Org/MOSS-Image", "*qwen3.5_9b_int8_convrot.safetensors", 9.8), label="Qwen3.5 9B int8"),
                     dict(_hf("Comfy-Org/MOSS-Image", "*qwen3.5_9b_bf16.safetensors", 17.9), label="Qwen3.5 9B bf16", advanced=True)]},
        {"id": "moss.vae", "label": "VAE (FLUX.2 small)", "kind": "vae", "basic": True,
         # BFL's FLUX.2 small decoder is the same VAE under its original name
         "match": r"flux2[-_]?vae|flux\.?2.*vae|moss-image-vae|full_encoder_small_decoder|flux\.?2.*small[-_]?decoder",
         "options": [dict(_hf("Comfy-Org/MOSS-Image", "vae/flux2-vae_small.safetensors", 0.25), label="FLUX.2 VAE small (as in the official workflows)"),
                     dict(_hf("Comfy-Org/MOSS-Image", "vae/flux2-vae.safetensors", 0.34), label="FLUX.2 VAE")]},
        {"id": "moss.edit", "label": "Image Edit LoRA (image to image by instruction)", "kind": "loras", "match": r"moss[_-]?image[_-]?edit",
         "options": [dict(_hf("Comfy-Org/MOSS-Image", "*moss_image_edit_lora_rank_64_bf16.safetensors", 0.3), label="MOSS-Image Edit LoRA rank 64")]},
    ]},
    # MiniMax H3 (ComfyUI 0.44+, core nodes). "store": downloaded into the big-model folder (Folders tab) and linked
    # into ComfyUI's models folders, when that folder is set
    {"id": "h3", "label": "MiniMax H3", "family": "h3", "store": True, "slots": [
        # the smallest files are the default (16 GB GPUs, with ComfyUI moving parts to RAM); "24 GB+ options" shows the rest
        {"id": "h3.model", "label": "Diffusion model (MiniMax-H3-Image)", "kind": "diffusion_models", "basic": True,
         "match": r"minimax_h3_image(?!.*vae)",
         "options": [dict(_hf("Comfy-Org/MiniMax-H3-Image", "diffusion_models/minimax_h3_image_pruned_w4a8.safetensors", 12.5),
                          label="MiniMax-H3-Image w4a8 (smallest)"),
                     dict(_hf("Comfy-Org/MiniMax-H3-Image", "diffusion_models/minimax_h3_image_pruned_int8_convrot.safetensors", 21.0),
                          label="MiniMax-H3-Image int8", advanced=True),
                     dict(_hf("Comfy-Org/MiniMax-H3-Image", "diffusion_models/minimax_h3_image_pruned_bf16.safetensors", 40.2),
                          label="MiniMax-H3-Image bf16", advanced=True)]},
        {"id": "h3.clip", "label": "Text encoder (Qwen3-VL 32B for H3)", "kind": "text_encoders", "basic": True,
         "match": r"qwen3vl_32b_minimax",
         "options": [dict(_hf("Comfy-Org/MiniMax-H3-Image", "text_encoders/qwen3vl_32b_minimax_h3_nvfp4_awq.safetensors", 15.7),
                          label="Qwen3-VL 32B for H3, NVFP4 (smallest)"),
                     dict(_hf("Comfy-Org/MiniMax-H3-Image", "text_encoders/qwen3vl_32b_minimax_h3_int8_convrot.safetensors", 27.1),
                          label="Qwen3-VL 32B for H3, int8", advanced=True)]},
        {"id": "h3.vae", "label": "VAE (MiniMax-H3-Image)", "kind": "vae", "basic": True, "match": r"minimax_h3_image_vae",
         "options": [dict(_hf("Comfy-Org/MiniMax-H3-Image", "vae/minimax_h3_image_vae_fp16.safetensors", 1.17), label="MiniMax-H3-Image VAE fp16")]},
        {"id": "h3.pe", "label": "Prompt enhancer (recommended)", "kind": "text_encoders",
         "match": r"qwen_?3\.?8_?27b.*minimax.*pe|^(?!.*(qwen_?image|_pe[_.]|[-_]pe$)).*qwen_?3\.?5_?9b",
         "options": [dict(_hf("Comfy-Org/MiniMax-H3-Image", "text_encoders/qwen3.5_9b_w4a8_gptq.safetensors", 7.34),
                          label="Qwen3.5 9B w4a8 (as in the official workflow; MOSS-Image uses the same file)"),
                     dict(_hf("Comfy-Org/MiniMax-H3-Image", "text_encoders/qwen3.8_27b_minimax_h3_image_pe_w4a8_gptq.safetensors", 17.3),
                          label="Qwen3.8 27B MiniMax H3 Image PE w4a8 (MiniMax's own enhancer)", advanced=True)]},
    ]},
    {"id": "h3_fast", "label": "MiniMax H3 (fast) – p-h3-image", "family": "h3_fast", "store": True, "slots": [
        # Pruna's p-h3-image as one file (no LoRA needed); or the MiniMax H3 fl2va model + the p-h3-image LoRA
        {"id": "h3f.model", "label": "Diffusion model (p-h3-image)", "kind": "diffusion_models", "basic": True,
         "match": r"p-?h3-?image(?!.*(lora|vae|text_encoder|upsampler))|minimax_h3_fl2va",
         "options": [dict(_hf("PrunaAI/p-h3-image-comfy", "diffusion_models/p-h3-image_w4a8.safetensors", 13.4),
                          label="p-h3-image w4a8 (smallest, no LoRA needed)"),
                     dict(_hf("Comfy-Org/MiniMax-H3", "diffusion_models/minimax_h3_fl2va_pruned_int8_convrot.safetensors", 19.53),
                          label="MiniMax H3 fl2va int8 + the p-h3-image LoRA (the official workflow)", advanced=True),
                     dict(_hf("PrunaAI/p-h3-image-comfy", "diffusion_models/p-h3-image_bf16.safetensors", 40.5),
                          label="p-h3-image bf16", advanced=True)]},
        {"id": "h3f.clip", "label": "Text encoder (p-h3-image)", "kind": "text_encoders", "basic": True,
         "match": r"p-?h3-?image_text_encoder",
         "options": [dict(_hf("PrunaAI/p-h3-image-comfy", "text_encoders/p-h3-image_text_encoder_w4a8.safetensors", 3.6),
                          label="p-h3-image text encoder w4a8 (smallest)"),
                     dict(_hf("PrunaAI/p-h3-image-comfy", "text_encoders/p-h3-image_text_encoder_int8_convrot.safetensors", 5.1),
                          label="p-h3-image text encoder int8", advanced=True),
                     dict(_hf("PrunaAI/p-h3-image-comfy", "text_encoders/p-h3-image_text_encoder_bf16.safetensors", 9.1),
                          label="p-h3-image text encoder bf16", advanced=True)]},
        {"id": "h3f.vae", "label": "VAE (p-h3-image)", "kind": "vae", "basic": True, "match": r"p-?h3-?image_vae",
         "options": [dict(_hf("PrunaAI/p-h3-image-comfy", "vae/p-h3-image_vae_int8_convrot.safetensors", 3.1), label="p-h3-image VAE int8"),
                     dict(_hf("PrunaAI/p-h3-image-comfy", "vae/p-h3-image_vae_bf16.safetensors", 5.6), label="p-h3-image VAE bf16", advanced=True)]},
        {"id": "h3f.pe", "label": "Prompt upsampler (recommended)", "kind": "text_encoders",
         "match": r"p-?h3-?image_prompt_upsampler",
         "options": [dict(_hf("PrunaAI/p-h3-image-comfy", "text_encoders/p-h3-image_prompt_upsampler_w4a8.safetensors", 6.7),
                          label="p-h3-image prompt upsampler w4a8"),
                     dict(_hf("PrunaAI/p-h3-image-comfy", "text_encoders/p-h3-image_prompt_upsampler_bf16.safetensors", 19.3),
                          label="p-h3-image prompt upsampler bf16", advanced=True)]},
        {"id": "h3f.lora", "label": "p-h3-image LoRA (only for the MiniMax H3 fl2va model)", "kind": "loras",
         "match": r"p-?h3-?image_lora",
         "options": [dict(_hf("PrunaAI/p-h3-image-comfy", "loras/p-h3-image_lora_bf16.safetensors", 2.0), label="p-h3-image LoRA bf16")]},
    ]},
    {"id": "flux2_klein", "label": "FLUX.2 Klein", "family": "flux2_klein", "slots": [
        {"id": "klein.model", "label": "Diffusion model", "kind": "diffusion_models", "basic": True, "match": r"klein",
         "options": [dict(_hf("black-forest-labs/FLUX.2-klein-4b-fp8", "flux-2-klein-4b-fp8.safetensors", 3.9), label="Klein 4B fp8 (4 steps)"),
                     dict(_hf("black-forest-labs/FLUX.2-klein-9b-fp8", "flux-2-klein-9b-fp8.safetensors", 9.0), label="Klein 9B fp8 (accept BFL's licence on Hugging Face first)", advanced=True)]},
        {"id": "klein.clip", "label": "Text encoder (Qwen3 4B / 8B)", "kind": "text_encoders", "basic": True, "match": r"qwen_?3_?[48]b(?!.*vl)",
         "options": [dict(_hf("Comfy-Org/flux2-klein-4B", "split_files/text_encoders/qwen_3_4b.safetensors", 8.0), label="Qwen3 4B (for Klein 4B)"),
                     dict(_hf("Comfy-Org/flux2-klein-9B", "split_files/text_encoders/qwen_3_8b_fp8mixed.safetensors", 8.7), label="Qwen3 8B fp8 (for Klein 9B)", advanced=True)]},
        {"id": "klein.vae", "label": "VAE (FLUX.2)", "kind": "vae", "basic": True, "match": r"flux2[-_]?vae|flux\.?2.*vae|full_encoder_small_decoder|flux\.?2.*small[-_]?decoder",
         "options": [dict(_hf("Comfy-Org/flux2-dev", "split_files/vae/flux2-vae.safetensors", 0.34), label="FLUX.2 VAE")]},
    ]},
    # "path": also found by the name of the folder the file is in
    {"id": "controlnet", "label": "ControlNets", "slots": [
        {"id": "cn.sdxl_union", "label": "SDXL – Union ProMax", "kind": "controlnet", "for": ["sdxl", "illustrious", "sdxl_vpred"], "basic": True, "path": True,
         "match": r"multi-guidance detection|xinsir.*union|union.*(sdxl|promax)|promax",
         "options": [dict(_hf("xinsir/controlnet-union-sdxl-1.0", "diffusion_pytorch_model_promax.safetensors", 2.51,
                              save_as="xinsir-controlnet-union-sdxl-1.0-promax.safetensors"), label="xinsir Union ProMax (canny, depth, line art, scribble, pose … in one)")]},
        {"id": "cn.canny", "label": "SDXL – Canny", "kind": "controlnet", "for": ["sdxl", "illustrious", "sdxl_vpred"], "path": True,
         "match": r"hard edge detection|xinsir.*canny",
         "options": [dict(_hf("xinsir/controlnet-canny-sdxl-1.0", "diffusion_pytorch_model.safetensors", 2.5, save_as="xinsir-controlnet-canny-sdxl-1.0.safetensors"), label="xinsir Canny")]},
        {"id": "cn.depth", "label": "SDXL – Depth", "kind": "controlnet", "for": ["sdxl", "illustrious", "sdxl_vpred"], "path": True,
         "match": r"depth map|(diffusers|controlnet)[-_]depth[-_]sdxl",
         "options": [dict(_hf("diffusers/controlnet-depth-sdxl-1.0", "diffusion_pytorch_model.fp16.safetensors", 2.5, save_as="diffusers-controlnet-depth-sdxl-1.0-fp16.safetensors"), label="diffusers Depth fp16")]},
        {"id": "cn.softedge", "label": "SDXL – Soft Edge", "kind": "controlnet", "for": ["sdxl", "illustrious", "sdxl_vpred"], "path": True,
         "match": r"soft edge detection|softedge-dexined",
         "options": [dict(_hf("SargeZT/controlnet-sd-xl-1.0-softedge-dexined", "controlnet-sd-xl-1.0-softedge-dexined.safetensors", 5.0, save_as="controlnet-sd-xl-1.0-softedge-dexined.safetensors"), label="SargeZT Softedge DexiNed")]},
        {"id": "cn.pose", "label": "SDXL – Pose", "kind": "controlnet", "for": ["sdxl", "illustrious", "sdxl_vpred"], "path": True,
         "match": r"pose detection|xinsir.*openpose",
         "options": [dict(_hf("xinsir/controlnet-openpose-sdxl-1.0", "diffusion_pytorch_model.safetensors", 2.5, save_as="xinsir-controlnet-openpose-sdxl-1.0.safetensors"), label="xinsir OpenPose")]},
        {"id": "cn.scribble", "label": "SDXL – Scribble and Lineart", "kind": "controlnet", "for": ["sdxl", "illustrious", "sdxl_vpred"], "path": True,
         "match": r"contour detection|xinsir.*scribble",
         "options": [dict(_hf("xinsir/controlnet-scribble-sdxl-1.0", "diffusion_pytorch_model.safetensors", 2.5, save_as="xinsir-controlnet-scribble-sdxl-1.0.safetensors"), label="xinsir Scribble")]},
        {"id": "cn.tile", "label": "SDXL – Tile", "kind": "controlnet", "for": ["sdxl", "illustrious", "sdxl_vpred"], "path": True,
         "match": r"(^|[\\/])tile(\.\d+)?[\\/]|xinsir.*tile",
         "options": [dict(_hf("xinsir/controlnet-tile-sdxl-1.0", "*.safetensors", 2.5, save_as="xinsir-controlnet-tile-sdxl-1.0.safetensors"), label="xinsir Tile")]},
        {"id": "cn.t2i_canny", "label": "SDXL – Canny (T2I-Adapter)", "kind": "controlnet", "for": ["sdxl", "illustrious", "sdxl_vpred"], "path": True,
         "match": r"t2i.*canny",
         "options": [dict(_hf("TencentARC/t2i-adapter-canny-sdxl-1.0", "*.safetensors", 0.16, save_as="t2i-adapter-canny-sdxl-1.0-fp16.safetensors"), label="Tencent ARC T2I-Adapter Canny (Apache 2.0)")]},
        {"id": "cn.t2i_sketch", "label": "SDXL – Sketch (T2I-Adapter)", "kind": "controlnet", "for": ["sdxl", "illustrious", "sdxl_vpred"], "path": True,
         "match": r"t2i.*sketch",
         "options": [dict(_hf("TencentARC/t2i-adapter-sketch-sdxl-1.0", "*.safetensors", 0.16, save_as="t2i-adapter-sketch-sdxl-1.0-fp16.safetensors"), label="Tencent ARC T2I-Adapter Sketch (Apache 2.0)")]},
        {"id": "cn.anima_vace_depth", "label": "Anima – VACE Depth", "kind": "controlnet", "for": ["anima"],
         "match": r"anima.*vace|vace.*anima",
         "options": [dict(_hf("TaihoC/Anima-ControlNet-VACE-Depth", "anima-vace-depth.safetensors", 0.6), label="VACE Depth (needs the Anima VACE node pack; non-commercial licence)")]},
        {"id": "cn.anima_any", "label": "Anima – AnyTest", "kind": "model_patches", "for": ["anima"], "basic": True,
         "match": r"anima-lllite-any",
         "options": [dict(_hf("Comfy-Org/Anima-LLLite", "model_patches/anima-lllite-any-test-like-v2.safetensors", 0.1), label="AnyTest v2 (line art, scribble, grey)")]},
        {"id": "cn.anima_lineart", "label": "Anima – Lineart", "kind": "model_patches", "for": ["anima"], "match": r"anima-lllite-lineart",
         "options": [dict(_hf("kohya-ss/Anima-LLLite", "*anima-lllite-lineart-1.safetensors", 0.1), label="Lineart (kohya)")]},
        {"id": "cn.anima_depth", "label": "Anima – Depth", "kind": "model_patches", "for": ["anima"], "match": r"anima-lllite-depth",
         "options": [dict(_hf("Comfy-Org/Anima-LLLite", "model_patches/anima-lllite-depth-1.safetensors", 0.1), label="Depth")]},
        {"id": "cn.anima_scribble", "label": "Anima – Scribble", "kind": "model_patches", "for": ["anima"], "match": r"anima-lllite-scribble",
         "options": [dict(_hf("kohya-ss/Anima-LLLite", "*anima-lllite-scribble-1.safetensors", 0.1), label="Scribble (kohya)")]},
    ]},
    {"id": "references", "label": "Image references (IP-Adapter)", "slots": [
        {"id": "ipa.sdxl", "label": "SDXL – IP-Adapter Plus (ViT-H)", "kind": "ipadapter", "for": ["sdxl"], "basic": True,
         "match": r"ip-adapter.*sdxl.*vit-h|ip-adapter-plus_sdxl",
         "options": [dict(_hf("h94/IP-Adapter", "sdxl_models/ip-adapter-plus_sdxl_vit-h.safetensors", 0.85), label="ip-adapter-plus_sdxl_vit-h")]},
        {"id": "ipa.vith", "label": "Image encoder ViT-H (for SDXL IP-Adapters)", "kind": "clip_vision", "for": ["sdxl"], "basic": True,
         "match": r"^(?!.*dino)(.*)(vit-h|clip_vision_h|vit_h)",
         "options": [dict(_hf("h94/IP-Adapter", "models/image_encoder/model.safetensors", 2.5,
                              save_as="CLIP-ViT-H-14-laion2B-s32B-b79K.safetensors"), label="CLIP ViT-H-14")]},
        {"id": "ipa.noob", "label": "NoobAI / Illustrious – NoobAI IPA Mark1 (ViT-bigG)", "kind": "ipadapter", "for": ["illustrious", "sdxl_vpred"], "basic": True,
         "match": r"noob.*ipa|ipa.*mark",
         "options": [dict(_hf("subby2006/noob-ipa", "*.safetensors", 1.4, save_as="noobIPAMARK1_mark1.safetensors"), label="NoobAI IPA Mark1")]},
        {"id": "ipa.vitg", "label": "Image encoder ViT-bigG (for NoobAI IP-Adapters)", "kind": "clip_vision", "for": ["illustrious", "sdxl_vpred"], "basic": True,
         "match": r"vit-?bigg|vit-g|clip_vision_g",
         "options": [dict(_hf("h94/IP-Adapter", "sdxl_models/image_encoder/model.safetensors", 3.7,
                              save_as="CLIP-ViT-bigG-14-laion2B-39B-b160k.safetensors"), label="CLIP ViT-bigG-14")]},
    ]},
    # 3D View tab: TripoSplat (one picture -> 3D gaussian splat; built into ComfyUI) + BiRefNet to cut the object out
    {"id": "triposplat", "label": "3D View (TripoSplat / Idol)", "slots": [
        {"id": "tsplat.model", "label": "TripoSplat model", "kind": "diffusion_models", "match": r"triposplat(?!.*vae)",
         "options": [dict(_hf("VAST-AI/TripoSplat", "diffusion_models/triposplat_fp16.safetensors", 0.71), label="TripoSplat fp16")]},
        # Idol: Comfy-Org's fine-tune of TripoSplat (same nodes; sharper on stylized characters and props)
        {"id": "tsplat.idol", "label": "Idol model (TripoSplat fine-tune)", "kind": "diffusion_models", "match": r"(^|[^a-z])idol(?!.*(vae|decoder))",
         "options": [dict(_hf("Comfy-Org/Idol", "diffusion_models/idol_fp16.safetensors", 0.71), label="Idol fp16")]},
        {"id": "tsplat.idolvae", "label": "Idol VAE decoder", "kind": "vae", "match": r"(^|[^a-z])idol.*(decoder|vae)",
         "options": [dict(_hf("Comfy-Org/Idol", "vae/idol_decoder_fp16.safetensors", 0.55), label="Idol decoder fp16")]},
        {"id": "tsplat.dino", "label": "Image encoder (DINOv3 ViT-H)", "kind": "clip_vision", "match": r"dino_?v3.*vit_?h",
         "options": [dict(_hf("VAST-AI/TripoSplat", "clip_vision/dino_v3_vit_h.safetensors", 1.57), label="DINOv3 ViT-H/16+")]},
        {"id": "tsplat.vae", "label": "TripoSplat VAE decoder", "kind": "vae", "match": r"triposplat.*vae|triposplat_vae",
         "options": [dict(_hf("VAST-AI/TripoSplat", "vae/triposplat_vae_decoder_fp16.safetensors", 0.55), label="TripoSplat VAE decoder fp16")]},
        {"id": "tsplat.flux2vae", "label": "VAE (FLUX.2, encodes the picture)", "kind": "vae",
         "match": r"^(?!.*small)(flux2[-_]?vae|flux\.?2.*vae)|full_encoder",
         "options": [dict(_hf("VAST-AI/TripoSplat", "vae/flux2-vae.safetensors", 0.32), label="FLUX.2 VAE")]},
        {"id": "tsplat.birefnet", "label": "Background removal (BiRefNet)", "kind": "background_removal", "match": r"birefnet|rmbg|ben2",
         "options": [dict(_hf("Comfy-Org/BiRefNet", "background_removal/birefnet.safetensors", 0.42), label="BiRefNet")]},
    ]},
    {"id": "upscale", "label": "AI upscalers (Upscale tab)", "slots": [
        {"id": "ai.general", "label": "Real-ESRGAN General v3 (most pictures)", "kind": "upscale_models", "basic": True, "match": r"^realesr-general-x4v3\.",
         "options": [dict(_url("https://github.com/xinntao/Real-ESRGAN/releases/download/v0.2.5.0/realesr-general-x4v3.pth", 0.005), label="Real-ESRGAN General v3", licence=LIC_ESRGAN)]},
        {"id": "ai.wdn", "label": "Real-ESRGAN General v3, weak-denoise half (for Denoise below 100 %)", "kind": "upscale_models", "match": r"^realesr-general-wdn-x4v3\.",
         "options": [dict(_url("https://github.com/xinntao/Real-ESRGAN/releases/download/v0.2.5.0/realesr-general-wdn-x4v3.pth", 0.005), label="Real-ESRGAN General v3 wdn", licence=LIC_ESRGAN)]},
        {"id": "ai.dat2", "label": "4xBHI DAT2 real (fur, foliage, noisy photos)", "kind": "upscale_models", "match": r"^4xbhi[_-]?dat2[_-]?real\.",
         "options": [dict(_url("https://github.com/Phhofm/models/releases/download/4xBHI_dat2_real/4xBHI_dat2_real.safetensors", 0.14), label="4xBHI DAT2 real", licence=LIC_PHIPS)]},
        {"id": "up.esrgan", "label": "RealESRGAN x4plus (classic, clean and soft)", "kind": "upscale_models", "match": r"^realesrgan[_-]x4plus\.",
         "options": [dict(_url("https://github.com/xinntao/Real-ESRGAN/releases/download/v0.1.0/RealESRGAN_x4plus.pth", 0.067), label="RealESRGAN x4plus", licence=LIC_ESRGAN)]},
        {"id": "ai.nomosweb", "label": "4xNomosWebPhoto RealPLKSR (photos from the web)", "kind": "upscale_models", "match": r"^4xnomoswebphoto[_-]realplksr\.",
         "options": [dict(_url("https://github.com/Phhofm/models/releases/download/4xNomosWebPhoto_RealPLKSR/4xNomosWebPhoto_RealPLKSR.safetensors", 0.03), label="4xNomosWebPhoto RealPLKSR", licence=LIC_PHIPS)]},
        {"id": "ai.anime", "label": "Real-ESRGAN Anime v3 (anime, cartoons)", "kind": "upscale_models", "match": r"^realesr-animevideov3\.",
         "options": [dict(_url("https://github.com/xinntao/Real-ESRGAN/releases/download/v0.2.5.0/realesr-animevideov3.pth", 0.003), label="Real-ESRGAN Anime v3", licence=LIC_ESRGAN)]},
        {"id": "ai.text2hd", "label": "2x Text2HD RealPLKSR (screenshots, documents)", "kind": "upscale_models", "match": r"^2x_text2hd.*realplksr\.",
         "options": [dict(_url("https://github.com/starinspace/StarinspaceUpscale/releases/download/Models/2x_Text2HD_v.1-RealPLKSR.pth", 0.03), label="2x Text2HD v1", licence="CC BY-SA 4.0, asterixcool (starinspace)")]},
        # both official files load in ComfyUI's own nodes (since December 2026); the second has a generic name there
        {"id": "ai.kandinsky", "label": "Kandinsky ImageSR 2.0 (draws new detail; needs a current ComfyUI)", "kind": "diffusion_models", "match": r"^(?!.*flash).*kandinsky.*image.?sr", "more": True,
         "options": [dict(_hf("kandinskylab/Kandinsky-ImageSR-2.0-INT8-ConvRot", "Kandinsky-ImageSR-2.0-INT8-ConvRot.safetensors", 3.7), label="INT8 ConvRot, smaller (8 to 12 GB VRAM)", licence="MIT, Kandinsky Lab"),
                     dict(_hf("kandinskylab/Kandinsky-ImageSR-2.0", "transformer/diffusion_pytorch_model.safetensors", 7.9, save_as="Kandinsky-ImageSR-2.0-BF16.safetensors"), label="BF16, full size (16 GB VRAM)", licence="MIT, Kandinsky Lab")]},
        {"id": "ai.ae", "label": "FLUX.1 VAE (for Kandinsky ImageSR)", "kind": "vae", "match": r"^ae\.(safetensors|sft)$",
         "options": [dict(_hf("Comfy-Org/z_image_turbo", "split_files/vae/ae.safetensors", 0.32), label="ae.safetensors", licence="Apache-2.0, Black Forest Labs")]},
    ]},
    {"id": "repair", "label": "Repair tools (Restoration tab)", "slots": [
        {"id": "rp.faces", "label": "Restore faces: GFPGAN v1.4", "kind": "upscale_models", "match": r"^gfpganv?1\.4\.",
         "options": [dict(_url("https://github.com/TencentARC/GFPGAN/releases/download/v1.3.4/GFPGANv1.4.pth", 0.35), label="GFPGAN v1.4", licence="no licence stated for the model file", accept=GFPGAN_TERMS)]},
        {"id": "rp.dejpg", "label": "Compression repair: 1xDeJPG RealPLKSR", "kind": "upscale_models", "match": r"^1xdejpg[_-]realplksr",
         "options": [dict(_url("https://github.com/Phhofm/models/releases/download/1xDeJPG_realplksr_otf/1xDeJPG_realplksr_otf.safetensors", 0.03), label="1xDeJPG RealPLKSR", licence=LIC_PHIPS)]},
        {"id": "rp.klein", "label": "Dust, scratches and colorizing: FLUX.2 Klein 4B (distilled, 2 steps)", "kind": "diffusion_models", "match": r"^(?!.*base).*klein.*4b.*\.safetensors$", "more": True,
         "options": [dict(_hf("black-forest-labs/FLUX.2-klein-4b-fp8", "flux-2-klein-4b-fp8.safetensors", 3.9), label="Klein 4B fp8, smaller (8 to 12 GB VRAM)", licence="Apache-2.0, Black Forest Labs"),
                     dict(_hf("black-forest-labs/FLUX.2-klein-4B", "flux-2-klein-4b.safetensors", 7.75), label="Klein 4B, full size (16 GB VRAM)", licence="Apache-2.0, Black Forest Labs")]},
    ]},
    # Select tool (Canvas): SAM 3.1 finds subjects by hovering or by a text; its nodes are built into ComfyUI
    {"id": "sam3", "label": "Select tool (Segment Anything)", "slots": [
        {"id": "sam3.model", "label": "SAM 3.1 (finds subjects, by click or text)", "kind": "checkpoints", "match": r"(^|[^a-z0-9])sam[-_. ]?3(?![a-z]*d[-_ .]?body)",
         "options": [dict(_hf("Comfy-Org/sam3.1", "checkpoints/sam3.1_multiplex_fp16.safetensors", 1.75), label="SAM 3.1 fp16")]},
    ]},
    {"id": "caption", "label": "Captioning (Prompt helper)", "slots": [
        {"id": "cap.joy", "label": "JoyCaption Beta One (descriptions and tags; runs in llama.cpp)", "kind": "text_encoders", "match": r"^(?!.*mmproj).*joy-?_?caption.*\.gguf$", "more": True,
         "options": [dict(_hf("concedo/llama-joycaption-beta-one-hf-llava-mmproj-gguf", "Llama-Joycaption-Beta-One-Hf-Llava-Q4_K.gguf", 4.92), label="Q4, smaller (8 GB VRAM)", licence=LIC_JOY),
                     dict(_hf("concedo/llama-joycaption-beta-one-hf-llava-mmproj-gguf", "Llama-Joycaption-Beta-One-Hf-Llava-Q8_0.gguf", 8.54), label="Q8, best quality (12 GB VRAM)", licence=LIC_JOY)]},
        {"id": "cap.joymm", "label": "JoyCaption's vision part (mmproj; always needed)", "kind": "text_encoders", "match": r"^(?=.*mmproj).*joy-?_?caption.*\.gguf$",
         "options": [dict(_hf("concedo/llama-joycaption-beta-one-hf-llava-mmproj-gguf", "llama-joycaption-beta-one-llava-mmproj-model-f16.gguf", 0.88), label="mmproj f16", licence=LIC_JOY)]},
        {"id": "cap.wd", "label": "WD Tagger v3 (Danbooru tags)", "kind": "wd_tagger", "match": r"\.(safetensors|onnx)$", "more": True,
         "options": [dict(_hf("SmilingWolf/wd-eva02-large-tagger-v3", "model.safetensors", 1.26, save_as="wd-eva02-large-tagger-v3.safetensors"), label="EVA02 Large (most accurate)", licence="Apache-2.0, SmilingWolf"),
                     dict(_hf("SmilingWolf/wd-vit-tagger-v3", "model.safetensors", 0.38, save_as="wd-vit-tagger-v3.safetensors"), label="ViT (small)", licence="Apache-2.0, SmilingWolf")]},
        {"id": "cap.wdtags", "label": "WD Tagger v3: list of tags (always needed)", "kind": "wd_tagger", "match": r"\.csv$",
         "options": [dict(_hf("SmilingWolf/wd-eva02-large-tagger-v3", "selected_tags.csv", 0.001), label="selected_tags.csv", licence="Apache-2.0, SmilingWolf")]},
    ]},
    # SeedVR2 (Upscale tab): models/SEEDVR2, read by its own node pack. The plain 7B fp8 file leaves artifacts, so the
    # "mixed" ones (last block fp16) are offered
    {"id": "seedvr2", "label": "SeedVR2 (Upscale tab)", "slots": [
        {"id": "seedvr2.dit", "label": "SeedVR2 model", "kind": "seedvr2", "match": r"^seedvr2_.*(3b|7b)",
         "options": [dict(_hf("AInVFX/SeedVR2_comfyUI", "seedvr2_ema_7b_fp8_e4m3fn_mixed_block35_fp16.safetensors", 8.47), label="7B fp8 (recommended)"),
                     dict(_hf("AInVFX/SeedVR2_comfyUI", "seedvr2_ema_7b_sharp_fp8_e4m3fn_mixed_block35_fp16.safetensors", 8.47), label="7B Sharp fp8 (crisper detail)"),
                     dict(_hf("numz/SeedVR2_comfyUI", "seedvr2_ema_3b_fp8_e4m3fn.safetensors", 3.39), label="3B fp8 (faster, less memory)"),
                     dict(_hf("AInVFX/SeedVR2_comfyUI", "seedvr2_ema_7b-Q4_K_M.gguf", 4.76), label="7B Q4 GGUF (8 GB GPUs)"),
                     dict(_hf("AInVFX/SeedVR2_comfyUI", "seedvr2_ema_3b-Q4_K_M.gguf", 1.91), label="3B Q4 GGUF (smallest)"),
                     dict(_hf("numz/SeedVR2_comfyUI", "seedvr2_ema_7b_fp16.safetensors", 16.5), label="7B fp16 (full precision)", advanced=True),
                     dict(_hf("numz/SeedVR2_comfyUI", "seedvr2_ema_7b_sharp_fp16.safetensors", 16.5), label="7B Sharp fp16 (full precision)", advanced=True)]},
        {"id": "seedvr2.vae", "label": "SeedVR2 VAE", "kind": "seedvr2", "match": r"^ema_vae_fp16\.safetensors$",
         "as": "ema_vae_fp16.safetensors",          # the node pack only knows it by this name
         "options": [dict(_hf("numz/SeedVR2_comfyUI", "ema_vae_fp16.safetensors", 0.5), label="SeedVR2 VAE fp16")]},
    ]},
]

# custom node packs (everything else UnstableAI uses is built into ComfyUI)
NODE_PACKS = [
    {"id": "ipadapter", "label": "ComfyUI_IPAdapter_plus", "repo": "cubiq/ComfyUI_IPAdapter_plus", "nodes": ["IPAdapterAdvanced", "IPAdapterUnifiedLoader"],
     "why": "Image references for SDXL / Illustrious / V-pred", "basic": True},
    {"id": "cnaux", "label": "comfyui_controlnet_aux", "repo": "Fannovel16/comfyui_controlnet_aux", "nodes": ["AIO_Preprocessor"],
     "why": "ControlNet preprocessors (depth, lineart, scribble …; downloads its own detector models)", "basic": True},
    {"id": "tooling", "label": "comfyui-tooling-nodes", "repo": "Acly/comfyui-tooling-nodes", "nodes": ["ETN_AttentionMask"],
     "match": r"tooling", "why": "Regional prompts for SDXL / Illustrious / V-pred by attention masking (as in Krita AI Diffusion)", "basic": True},
    {"id": "degrid", "label": "ComfyUI-DeGrid", "repo": "lunaaispace-eng/ComfyUI-DeGrid", "nodes": ["VAEDeGrid"],
     "match": r"degrid", "why": "Removes the faint 2 px grid the Qwen-Image type VAEs leave (Krea 2, Qwen-Image, Anima, MOSS)"},
    {"id": "krea2control", "label": "comfyui-krea2-controlnet", "repo": "facok/comfyui-krea2-controlnet",
     "nodes": ["Krea2ControlLoRALoader", "Krea2ControlApply", "Krea2ControlImageEncode"], "match": r"krea2[-_]?control",
     "why": "Krea 2 control layers: Control LoRAs such as the depth one (Krea 2 has no regular ControlNets)"},
    {"id": "krea2edit", "label": "ComfyUI-Krea2Edit", "repo": "lbouaraba/comfyui-krea2edit",
     "nodes": ["Krea2EditModelPatch", "Krea2EditGroundedEncode"], "match": r"krea2[-_]?edit",
     "why": "Krea 2 references: a person from a photo in a new picture, into the box picture, or instruction edits (needs version 2.0 or later)"},
    # UnstableAI's own nodes: copied from comfy_nodes/ in the UnstableAI folder (no download), updated with UnstableAI
    {"id": "uainodes", "label": "UnstableAI nodes", "repo": "local/comfyui-unstableai", "local": "comfyui-unstableai",
     "nodes": ["UAI_RegionalAttentionMOSS", "UAI_RegionalPrompt", "UAI_TripoSplatShapeGuide", "UAI_RestoreFaces", "UAI_WDTagger", "UAI_ControlKeepLook", "UAI_ExactAttention"], "match": r"^comfyui-unstableai$",
     "why": "Regional prompts for MOSS-Image in one prediction (attention masking; overlapping regions read both prompts); "
            "the shape hint of the 3D View tab; finding all subjects in a picture for the Select tool; Repair tools and the AI upscaler's Denoise and Restore faces; WD Tagger; "
            "exact attention for SDXL and its ControlNets", "basic": True},
    {"id": "gguf", "label": "ComfyUI-GGUF", "repo": "city96/ComfyUI-GGUF", "nodes": ["UnetLoaderGGUF"],
     "why": "Only for .gguf model files"},
    {"id": "seedvr2", "label": "SeedVR2", "repo": "numz/ComfyUI-SeedVR2_VideoUpscaler",
     "nodes": ["SeedVR2VideoUpscaler", "SeedVR2LoadDiTModel", "SeedVR2LoadVAEModel"], "match": r"seedvr2",
     "why": "Upscale tab: SeedVR2, one-step restoration and upscaling without a prompt (its models: Models › SeedVR2)"},
    {"id": "snapref", "label": "SnapRef", "repo": "ArcAnima/SnapRef", "nodes": ["SnapRef"],
     "match": r"^snapref", "why": "Anima references: several pictures of one character, character-only and art-style modes, a role per picture, Fidelity (recommended)",
     # a loaded node without this input is out of date
     "needs": {"node": "SnapRefSimple", "input": "two_characters", "what": "SnapRef v3: two characters, one picture of each"}},
    # the MOSS-Image adapter lives in a sub-folder of the same repository: that folder alone is the node
    {"id": "snapref_moss", "label": "SnapRef Moss", "repo": "ArcAnima/SnapRef", "subdir": "comfyui_nodes/snapref_moss",
     "folder": "ComfyUI-SnapRef-Moss", "nodes": ["SnapRefMoss", "SnapRefMossAdvanced"], "match": r"snapref.?moss",
     "why": "MOSS-Image references: characters, a style or both, a role per picture; one person or two to four",
     "needs": {"node": "SnapRefMossAdvanced", "input": "character_strength", "what": "SnapRef Moss v4: a role per picture, separate characters"}},
    # Anima VACE ControlNets (depth …): TaihoC's fork of ComfyUI-Advanced-ControlNet, branch feat/anima-vace-controlnet.
    # It registers the same node names as Kosinkadink's ComfyUI-Advanced-ControlNet: install one or the other.
    {"id": "acn_anima", "label": "ComfyUI-Advanced-ControlNet (Anima VACE fork)", "repo": "TaihoC/ComfyUI-Advanced-ControlNet-Anima",
     "branch": "feat/anima-vace-controlnet", "nodes": ["ACN_ControlNetLoaderAdvanced", "ACN_AdvancedControlNetApply_v2"],
     "match": r"advanced.?controlnet.?anima",
     "why": "Anima VACE ControlNets on control layers (depth from Depth Anything V2 …). Replaces Kosinkadink's "
            "ComfyUI-Advanced-ControlNet if you have it (same nodes, plus Anima VACE)"},
    {"id": "animaref", "label": "ComfyUI-Anima-Ref-Adapter", "repo": "ArcAnima/ComfyUI-Anima-Ref-Adapter", "nodes": ["AnimaRefAdapter"],
     "match": r"anima.?ref", "why": "Anima references: one picture, character and style (also reads SnapRef weights)"},
    {"id": "animastyle", "label": "anima-single-lora-style-transfer", "repo": "lightlanguage1/anima-single-lora-style-transfer", "nodes": [],
     "match": r"style.?transfer", "why": "Anima: restyle the image in the box"},
]


# ComfyUI workflows (Manager › Workflows): official templates from Comfy-Org/workflow_templates, saved into ComfyUI's
# own Workflows list (user/default/workflows/...). A copy is bundled in app/data/workflows; the newest one from GitHub
# is used when GitHub can be reached. "models": the file name in the template -> the slot whose file replaces it
# (your own file when it has another name). Their nodes are all built into ComfyUI: no node pack is needed.
TEMPLATES_RAW = os.environ.get("UAI_TEMPLATES_RAW",
                               "https://raw.githubusercontent.com/Comfy-Org/workflow_templates/main/templates").rstrip("/")
WORKFLOWS = [
    {"id": "moss_t2i", "label": "MOSS-Image: Text to Image", "family": "moss", "template": "image_moss_image_t2i.json",
     "save": "MOSS-Image/MOSS-Image Text to Image.json", "min_comfy": "0.42.0",
     "why": "Text to image with layout boxes (text and objects placed where you draw them) and the built-in prompt enhancer",
     "page": "https://docs.comfy.org/tutorials/image/moss-image/moss-image",
     "models": {"moss_image_sft_int8_convrot.safetensors": "moss.model", "qwen3.5_9b_w4a8_gptq.safetensors": "moss.clip",
                "flux2-vae_small.safetensors": "moss.vae"}},
    {"id": "moss_edit", "label": "MOSS-Image: Image Edit (image to image)", "family": "moss", "template": "image_moss_image_edit.json",
     "save": "MOSS-Image/MOSS-Image Image Edit.json", "min_comfy": "0.43.0",
     "why": "Edits a photo by a short instruction (\"Change only the coat to red leather …\") with the Edit LoRA; the output keeps the source size",
     "page": "https://docs.comfy.org/tutorials/image/moss-image/moss-image",
     "models": {"moss_image_sft_int8_convrot.safetensors": "moss.model", "qwen3.5_9b_w4a8_gptq.safetensors": "moss.clip",
                "flux2-vae_small.safetensors": "moss.vae", "moss_image_edit_lora_rank_64_bf16.safetensors": "moss.edit"}},
]
WORKFLOWS += [
    {"id": "h3_edit", "label": "MiniMax H3 Image: Image Edit", "family": "h3", "template": "image_minimax_h3_image_edit.json",
     "save": "MiniMax H3/MiniMax H3 Image Edit.json", "min_comfy": "0.46.0", "minimal": True,
     "why": "Edits a picture by an instruction, with up to five more pictures as references and the Qwen3.5 prompt enhancer; "
            "works at 4 MP and above. Filled with the smallest files unless you have others",
     "page": "https://huggingface.co/Comfy-Org/MiniMax-H3-Image",
     "models": {"minimax_h3_image_pruned_int8_convrot.safetensors": "h3.model",
                "qwen3vl_32b_minimax_h3_int8_convrot.safetensors": "h3.clip",
                "minimax_h3_image_vae_fp16.safetensors": "h3.vae", "qwen3.5_9b_w4a8_gptq.safetensors": "h3.pe"}},
    {"id": "h3f_edit", "label": "MiniMax H3 (fast) – p-h3-image: Image Edit", "family": "h3_fast", "template": "image_p_h3_image_edit.json",
     "save": "MiniMax H3/p-h3-image Image Edit.json", "min_comfy": "0.46.0", "minimal": True,
     "why": "Pruna's 8-step p-h3-image: text to image or an edit of the loaded picture, with the prompt upsampler. "
            "Filled with the smallest files (the one-file p-h3-image, its LoRA node bypassed) unless you have others",
     "page": "https://docs.comfy.org/tutorials/image/pruna/p-h3-image",
     "models": {"minimax_h3_fl2va_pruned_int8_convrot.safetensors": "h3f.model",
                "p-h3-image_text_encoder_int8_convrot.safetensors": "h3f.clip",
                "p-h3-image_vae_int8_convrot.safetensors": "h3f.vae",
                "p-h3-image_prompt_upsampler_w4a8.safetensors": "h3f.pe", "p-h3-image_lora_bf16.safetensors": "h3f.lora"},
     # Pruna's one-file p-h3-image already has the LoRA in it: the template's LoRA node is bypassed then
     "bypass": [{"type": "LoraLoaderModelOnly", "slot": "h3f.model", "matches": r"p-?h3-?image"}],
     "optional_slots": ["h3f.lora"]},
]
WORKFLOWS.append(
    {"id": "triposplat_shape", "label": "TripoSplat: Image to 3D Gaussian Splat + shape hint", "family": None,
     "template": "3d_triposplat_shape_guided.json", "save": "3D/TripoSplat Image to Gaussian Splat (shape hint).json",
     "min_comfy": "0.0.0", "packs": ["uainodes"],
     "why": "One picture to a 3D gaussian splat (orbit video + .spz). The shape_description (\"headband\", \"toy car\", \"cubic\", "
            "\"tubular\" …) tells TripoSplat what volume the object is, with an adjustable strength",
     "page": "https://github.com/VAST-AI-Research/TripoSplat",
     "models": {"triposplat_fp16.safetensors": "tsplat.model", "dino_v3_vit_h.safetensors": "tsplat.dino",
                "triposplat_vae_decoder_fp16.safetensors": "tsplat.vae", "flux2-vae.safetensors": "tsplat.flux2vae",
                "birefnet.safetensors": "tsplat.birefnet"}})
WORKFLOWS.append(
    {"id": "idol_shape", "label": "Idol: Image to 3D Gaussian Splat + shape hint", "family": None,
     "template": "3d_idol_shape_guided.json", "save": "3D/Idol Image to Gaussian Splat (shape hint).json",
     "min_comfy": "0.0.0", "packs": ["uainodes"],
     "why": "Comfy-Org's fine-tune of TripoSplat (sharper on stylized characters and props): orbit video, .spz splat and "
            ".glb mesh, with the shape hint (shape_description / shape_strength)",
     "page": "https://huggingface.co/speridlabs/idol",
     "models": {"idol_fp16.safetensors": "tsplat.idol", "dino_v3_vit_h_bf16.safetensors": "tsplat.dino",
                "idol_decoder_fp16.safetensors": "tsplat.idolvae", "flux2-vae.safetensors": "tsplat.flux2vae",
                "birefnet.safetensors": "tsplat.birefnet"}})
WORKFLOW_DIR = Path(__file__).resolve().parent / "data" / "workflows"
UI_ONLY_NODES = {"MarkdownNote", "Note", "Reroute", "PrimitiveNode", "GroupNode"}
WORKFLOWS.append(
    {"id": "seedvr2_upscale", "label": "SeedVR2: Image Upscale", "family": None,
     "template": "seedvr2_image_upscale.json", "save": "Upscale/SeedVR2 Image Upscale.json",
     "min_comfy": "0.0.0", "packs": ["seedvr2"], "minimal": True,
     "why": "The Upscale tab's SeedVR2 method as a ComfyUI workflow: 2x the size (change the number in the math node), "
            "with block swap and VAE tiling. Besides SeedVR2 it uses only ComfyUI's own nodes",
     "page": "https://github.com/numz/ComfyUI-SeedVR2_VideoUpscaler",
     "models": {"seedvr2_ema_7b_fp8_e4m3fn_mixed_block35_fp16.safetensors": "seedvr2.dit", "ema_vae_fp16.safetensors": "seedvr2.vae"}})


def workflow_nodes(wf):
    """The backend node classes a UI-format workflow uses (subgraphs included; notes and subgraph wrappers left out)."""
    sub_ids = {s.get("id") for s in (wf.get("definitions") or {}).get("subgraphs") or []}
    out = set()

    def walk(nodes):
        for n in nodes or []:
            t = n.get("type")
            if t and t not in UI_ONLY_NODES and t not in sub_ids:
                out.add(t)
    walk(wf.get("nodes"))
    for sg in (wf.get("definitions") or {}).get("subgraphs") or []:
        walk(sg.get("nodes"))
    return out


def bundled_workflow(w):
    return json.loads((WORKFLOW_DIR / w["template"]).read_text(encoding="utf-8"))


def _ver(v):
    try:
        return tuple(int(x) for x in re.findall(r"\d+", str(v))[:3])
    except ValueError:
        return ()


def comfy_version(cfg):
    try:
        st = requests.get(cfg["comfy_url"].rstrip("/") + "/system_stats", timeout=3).json() or {}
        return (st.get("system") or {}).get("comfyui_version") or ""
    except Exception:  # noqa: BLE001
        return None          # ComfyUI not reachable


def comfy_updatable(cfg):
    """"git", "portable" or "" (a plain copy of the folder, or ComfyUI Desktop: UnstableAI can't update those)."""
    root = comfy_root(cfg)
    if root and (root / ".git").exists():
        return "git"
    return "portable" if root and (root.parent / "update" / "update.py").is_file() else ""


def workflows_dir(cfg):
    root = comfy_root(cfg)
    return root / "user" / "default" / "workflows" if root else None


def workflows_status(cfg, st=None):
    """Every workflow: saved in ComfyUI?, the nodes this ComfyUI lacks, its models (have / missing)."""
    info = None
    try:
        info = requests.get(cfg["comfy_url"].rstrip("/") + "/object_info", timeout=4).json() or {}
    except Exception:  # noqa: BLE001
        pass
    ver = comfy_version(cfg)
    st = st or status(cfg)
    slots = {s["id"]: s for g in st["groups"] for s in g["slots"]}
    wd = workflows_dir(cfg)
    root = comfy_root(cfg)
    out = []
    for w in WORKFLOWS:
        nodes = sorted(workflow_nodes(bundled_workflow(w)))
        lacking = [n for n in nodes if info is not None and n not in info]
        # nodes of a node pack (UnstableAI's own) are installed with the pack, not with a newer ComfyUI
        by_pack = {n: p for p in NODE_PACKS for n in p.get("nodes") or []}
        missing = [n for n in lacking if n not in by_pack]
        missing_packs = sorted({by_pack[n]["label"] for n in lacking if n in by_pack})
        old = bool(ver) and _ver(ver) < _ver(w["min_comfy"])
        models = []
        for tf, sid in w["models"].items():
            s = slots.get(sid) or {}
            models.append({"slot": sid, "optional": sid in (w.get("optional_slots") or []),
                           "label": s.get("label", sid), "kind_label": s.get("kind_label", ""), "template_file": tf,
                           "have": (s.get("have") or {}).get("name"), "options": s.get("options") or []})
        out.append({"id": w["id"], "label": w["label"], "family": w["family"], "why": w["why"], "page": w["page"],
                    "save": w["save"], "installed": bool(wd and (wd / w["save"]).is_file()) or (info is not None and _in_comfy(cfg, w["save"])),
                    "nodes": nodes, "missing_nodes": missing, "missing_packs": missing_packs, "comfy_reachable": info is not None,
                    "min_comfy": w["min_comfy"], "comfy_version": ver, "comfy_old": old, "models": models})
    how = comfy_updatable(cfg)
    return {"workflows": out, "comfy_version": ver, "root": str(root or ""), "updatable": bool(how), "update_how": how}


def _in_comfy(cfg, save):
    """Is the workflow in the running ComfyUI's user folder (wherever --user-directory puts it)?"""
    try:
        r = requests.get(cfg["comfy_url"].rstrip("/") + "/api/userdata/" + quote("workflows/" + save, safe=""), timeout=2)
        return r.status_code == 200
    except Exception:  # noqa: BLE001
        return False


def _model_name(have_name):
    """A file name as ComfyUI lists it on this PC (sub folders with the system's separator)."""
    return have_name.replace("/", os.sep) if have_name else have_name


def default_file(slot_id):
    """(file name, download URL) of a slot's first option - the smallest file for the MiniMax H3 groups."""
    _g, s = slot_by_id(slot_id)
    if not s or not s.get("options"):
        return None, None
    o = s["options"][0]
    if o.get("src") != "hf" or "*" in (o.get("file") or ""):
        return None, None
    name = o.get("save_as") or o["file"].rsplit("/", 1)[-1]
    return name, f"https://huggingface.co/{o['repo']}/resolve/main/{o['file']}"


def fill_links(wf, links):
    """The download links ComfyUI shows for missing models (node properties.models) for swapped file names."""
    def walk(nodes):
        for nd in nodes or []:
            for m in (nd.get("properties") or {}).get("models") or []:
                if isinstance(m, dict) and m.get("name") in links:
                    m["name"], m["url"] = links[m["name"]]
    walk(wf.get("nodes"))
    for sg in (wf.get("definitions") or {}).get("subgraphs") or []:
        walk(sg.get("nodes"))


def bypass_nodes(wf, rules, files):
    """Bypass (mode 4) nodes of a type when the file used for a slot matches - e.g. the LoRA node of the p-h3-image
    template with the one-file p-h3-image model. Returns how many."""
    n = 0
    for r in rules or []:
        f = files.get(r["slot"]) or ""
        if not re.search(r["matches"], f, re.I):
            continue
        for nd in wf.get("nodes") or []:
            if nd.get("type") == r["type"] and nd.get("mode") != 4:
                nd["mode"] = 4
                n += 1
    return n


def fill_models(wf, mapping):
    """Swap the template's model file names for yours in every widget value (subgraphs and the values promoted onto
    the subgraph node included). Returns the number of values changed."""
    n = 0

    def fix(v):
        nonlocal n
        if isinstance(v, str) and v in mapping and mapping[v] != v:
            n += 1
            return mapping[v]
        if isinstance(v, list):
            return [fix(x) for x in v]
        if isinstance(v, dict):
            return {k: fix(x) for k, x in v.items()}
        return v

    def walk(nodes):
        for nd in nodes or []:
            for key in ("widgets_values", "widgets_values_named"):
                if key in nd:
                    nd[key] = fix(nd[key])
    walk(wf.get("nodes"))
    for sg in (wf.get("definitions") or {}).get("subgraphs") or []:
        walk(sg.get("nodes"))
    return n


def slots_all():
    for g in CATALOG:
        for s in g["slots"]:
            yield g, s


def slot_by_id(sid):
    for g, s in slots_all():
        if s["id"] == sid:
            return g, s
    return None, None


# --------------------------------------------------------------------------------------------------
# where ComfyUI keeps its models
def comfy_root(cfg):
    from . import comfysetup
    r = comfysetup.find_root(config.comfy_path(cfg))
    return r


def folders(cfg, url=None):
    """{kind: [absolute folders]} – from the running ComfyUI (extra_model_paths included), else models/."""
    out = {k: [] for k in KINDS}
    url = url or cfg.get("comfy_url")
    try:
        fp = requests.get(url.rstrip("/") + "/internal/folder_paths", timeout=2.5).json() or {}
    except Exception:  # noqa: BLE001
        fp = {}
    for kind, names in KINDS.items():
        for n in names:
            v = fp.get(n)
            paths = v[0] if isinstance(v, (list, tuple)) and v and isinstance(v[0], (list, tuple)) else v
            for p in paths or []:
                if isinstance(p, str) and p not in out[kind]:
                    out[kind].append(p)
    root = comfy_root(cfg)
    if root:
        for kind, names in KINDS.items():
            for n in names:
                p = str(root / "models" / n)
                known = {os.path.normcase(os.path.normpath(x)) for x in out[kind]}
                if os.path.normcase(os.path.normpath(p)) not in known and (Path(p).is_dir() or n == names[0]):
                    out[kind].append(p)
    norm = lambda p: os.path.normcase(os.path.normpath(p))  # noqa: E731
    for kind, ds in extra_folders(cfg).items():          # also before ComfyUI restarts with them
        have = {norm(x) for x in out[kind]}
        out[kind] += [d for d in ds if norm(d) not in have]
    return out


# --------------------------------------------------------------------------------------------------
# more model folders: another ComfyUI's models/, and your own folders per type. ComfyUI is started with
# --extra-model-paths-config <this file>; the Manager scans them itself too (also before ComfyUI restarts).
def extra_yaml_path():
    return config.CFG_DIR / "unstableai_model_paths.yaml"


def _models_dir(root):
    from . import comfysetup
    r = comfysetup.find_root(root)
    if r and (r / "models").is_dir():
        return r / "models"
    p = Path(os.path.expandvars(os.path.expanduser(str(root).strip().strip('"'))))
    if p.name.lower() == "models" and p.is_dir():
        return p
    return None


def extra_folders(cfg):
    """{kind: [folders]} from extra_model_roots and extra_model_dirs (only existing folders)."""
    out = {k: [] for k in KINDS}
    for root in cfg.get("extra_model_roots") or []:
        m = _models_dir(root)
        if not m:
            continue
        for kind, names in KINDS.items():
            for n in names:
                if (m / n).is_dir():
                    out[kind].append(str(m / n))
    for kind, dirs in (cfg.get("extra_model_dirs") or {}).items():
        if kind in out:
            for d in dirs or []:
                if Path(d).is_dir() and d not in out[kind]:
                    out[kind].append(d)
    return out


def _yq(p):
    return str(p).replace("\\", "/")


def write_extra_yaml(cfg):
    """ComfyUI's extra_model_paths format. Another ComfyUI: every folder in its models/ (custom-node folders
    too). Your folders: absolute paths per type. Returns the file, or None when there is nothing to add."""
    blocks = []
    for i, root in enumerate(cfg.get("extra_model_roots") or []):
        m = _models_dir(root)
        if not m:
            continue
        subs = sorted(d.name for d in m.iterdir() if d.is_dir() and not d.name.startswith("."))
        if not subs:
            continue
        q = lambda t: "'" + _yq(t).replace("'", "''") + "'"  # noqa: E731
        lines = [f"unstableai_comfyui_{i + 1}:", f"    base_path: {q(m)}"]
        for n in subs:
            lines.append(f"    {n}: {q(n)}")
        blocks.append("\n".join(lines))
    mine = {k: [d for d in v or [] if Path(d).is_dir()] for k, v in (cfg.get("extra_model_dirs") or {}).items()}
    mine = {k: v for k, v in mine.items() if v and k in KINDS}
    if mine:
        lines = ["unstableai_folders:"]
        for kind, dirs in mine.items():
            lines.append(f"    {kind}: |")
            lines += [f"        {_yq(d)}" for d in dirs]
        blocks.append("\n".join(lines))
    f = extra_yaml_path()
    if not blocks:
        if f.exists():
            f.unlink()
        return None
    f.parent.mkdir(parents=True, exist_ok=True)
    f.write_text("# written by UnstableAI (File > Manager > Folders) - ComfyUI reads it at start\n"
                 + "\n\n".join(blocks) + "\n", encoding="utf-8")
    return f


def _comfy_paths(cfg):
    try:
        fp = requests.get(cfg.get("comfy_url", "").rstrip("/") + "/internal/folder_paths", timeout=2.5).json() or {}
    except Exception:  # noqa: BLE001
        return None
    seen = set()
    for v in fp.values():
        paths = v[0] if isinstance(v, (list, tuple)) and v and isinstance(v[0], (list, tuple)) else v
        for p in paths or []:
            if isinstance(p, str):
                seen.add(os.path.normcase(os.path.normpath(p)))
    return seen


def _count_models(d, limit=20000):
    n = 0
    for _dp, _dn, fn in os.walk(d, followlinks=True):
        n += sum(1 for f in fn if f.lower().endswith(MODEL_EXT))
        if n >= limit:
            break
    return n


def paths_status(cfg):
    """The Folders tab: other ComfyUI folders and your folders, with what ComfyUI already reads."""
    live = _comfy_paths(cfg)
    norm = lambda p: os.path.normcase(os.path.normpath(p))  # noqa: E731
    roots = []
    for r in cfg.get("extra_model_roots") or []:
        m = _models_dir(r)
        kinds = {}
        if m:
            for kind, names in KINDS.items():
                c = sum(_count_models(m / n) for n in names if (m / n).is_dir())
                if c:
                    kinds[KIND_LABEL[kind]] = c
        roots.append({"path": r, "ok": bool(m), "models": str(m or ""), "counts": kinds,
                      "active": None if live is None or not m else any(norm(str(m / n)) in live for ns in KINDS.values() for n in ns)})
    dirs = []
    for kind, ds in (cfg.get("extra_model_dirs") or {}).items():
        for d in ds or []:
            ok = Path(d).is_dir()
            dirs.append({"kind": kind, "kind_label": KIND_LABEL.get(kind, kind), "path": d, "ok": ok,
                         "count": _count_models(d) if ok else 0, "active": None if live is None else norm(d) in live})
    return {"roots": roots, "dirs": dirs, "store": cfg.get("model_store") or "",
            "store_groups": [g["label"] for g in CATALOG if g.get("store")],
            "yaml": str(extra_yaml_path()) if extra_yaml_path().exists() else "",
            "kinds": [[k, KIND_LABEL[k]] for k in KINDS]}


def change_paths(cfg, body):
    roots = list(cfg.get("extra_model_roots") or [])
    dirs = {k: list(v or []) for k, v in (cfg.get("extra_model_dirs") or {}).items()}
    if body.get("add_root"):
        r = str(body["add_root"]).strip().strip('"')
        if not _models_dir(r):
            raise ValueError("No ComfyUI there (a folder with main.py and models/, the portable folder, or a models folder).")
        own = comfy_root(cfg)
        if own and _models_dir(r) and os.path.normcase(str(_models_dir(r))) == os.path.normcase(str(own / "models")):
            raise ValueError("That is the ComfyUI UnstableAI already uses.")
        if r.lower() not in [x.lower() for x in roots]:
            roots.append(r)
    if body.get("remove_root"):
        roots = [x for x in roots if x != body["remove_root"]]
    if "set_store" in body:
        st = str(body.get("set_store") or "").strip().strip('"')
        if st:
            Path(st).mkdir(parents=True, exist_ok=True)
        c = config.load()
        c["model_store"] = cfg["model_store"] = st
        config.save(c)
        return paths_status(cfg)
    if body.get("add_dir"):
        k, d = body["add_dir"].get("kind"), str(body["add_dir"].get("path") or "").strip().strip('"')
        if k not in KINDS:
            raise ValueError("Pick what kind of models the folder holds.")
        if not Path(d).is_dir():
            raise ValueError("That folder does not exist.")
        lst = dirs.setdefault(k, [])
        if d.lower() not in [x.lower() for x in lst]:
            lst.append(d)
    if body.get("remove_dir"):
        k, d = body["remove_dir"].get("kind"), body["remove_dir"].get("path")
        dirs[k] = [x for x in dirs.get(k, []) if x != d]
        if not dirs[k]:
            dirs.pop(k)
    c = config.load()
    c["extra_model_roots"], c["extra_model_dirs"] = roots, dirs
    config.save(c)
    cfg["extra_model_roots"], cfg["extra_model_dirs"] = roots, dirs
    write_extra_yaml(cfg)
    return paths_status(cfg)


# --------------------------------------------------------------------------------------------------
# files you add by hand: what are they? (safetensors header, GGUF architecture, else the name)
LLM_ARCH = ("llama", "qwen", "t5", "gemma", "mistral", "phi", "clip", "bert", "umt5", "glm", "internlm", "deepseek")


def gguf_arch(path):
    """general.architecture of a GGUF file (reads only its first metadata entries)."""
    with open(path, "rb") as fh:
        if fh.read(4) != b"GGUF":
            return None
        ver = struct.unpack("<I", fh.read(4))[0]
        if ver < 2:
            return None
        _nt, nkv = struct.unpack("<QQ", fh.read(16))

        def rstr():
            n = struct.unpack("<Q", fh.read(8))[0]
            return fh.read(min(n, 1 << 16)).decode("utf-8", "replace")
        sizes = {0: 1, 1: 1, 2: 2, 3: 2, 4: 4, 5: 4, 6: 4, 7: 1, 10: 8, 11: 8, 12: 8}

        def skip(t):
            if t == 8:
                rstr()
            elif t == 9:
                at, n = struct.unpack("<IQ", fh.read(12))
                for _ in range(min(n, 1 << 20)):
                    skip(at)
            else:
                fh.read(sizes.get(t, 0))
        for _ in range(min(nkv, 64)):
            key = rstr()
            t = struct.unpack("<I", fh.read(4))[0]
            if key == "general.architecture" and t == 8:
                return rstr()
            skip(t)
    return None


def classify_file(path):
    p = Path(path)
    out = {"path": str(p), "name": p.name, "size": p.stat().st_size if p.is_file() else 0}
    low = p.name.lower()
    if not p.is_file():
        return dict(out, error="file not found")
    if not low.endswith(MODEL_EXT):
        return dict(out, error="not a model file (.safetensors, .gguf, .ckpt, .pt, .pth, .bin, .sft)")
    try:
        if low.endswith((".safetensors", ".sft")):
            kind, note = classify(header_local(p), p.name)
            return dict(out, kind=kind, note=note + " – read from the file")
        if low.endswith(".gguf"):
            arch = (gguf_arch(p) or "").lower()
            if arch and any(arch.startswith(a) for a in LLM_ARCH):
                return dict(out, kind="text_encoders", note=f"Text encoder (GGUF, {arch}) – needs ComfyUI-GGUF")
            if arch:
                return dict(out, kind="diffusion_models", note=f"Diffusion model (GGUF, {arch}) – needs ComfyUI-GGUF")
    except Exception as e:  # noqa: BLE001
        kind, note = guess_by_name(p.name)
        return dict(out, kind=kind, note=f"{note} – the file could not be read ({e.__class__.__name__})")
    kind, note = guess_by_name(p.name)
    return dict(out, kind=kind, note=note)


def add_file(cfg, path, kind):
    """Make a file you have visible to ComfyUI as `kind` (linked into the folder, or used where it is)."""
    p = Path(path)
    if kind not in KINDS:
        raise ValueError("Pick the model type.")
    if not p.is_file():
        raise FileNotFoundError(f"{p} does not exist.")
    if any(_is_under(p, Path(d)) for d in folders(cfg).get(kind, [])):
        return {"path": str(p), "note": "already in a folder ComfyUI reads for that type"}
    dest = target_folder(cfg, kind) / p.name
    dest.parent.mkdir(parents=True, exist_ok=True)
    if dest.exists():
        return {"path": str(dest), "note": f"a file named {p.name} is already in {dest.parent}"}
    try:
        os.link(p, dest)
        note = f"hard-linked into {dest.parent}"
    except OSError:
        try:
            os.symlink(p, dest)
            note = f"linked into {dest.parent}"
        except OSError:
            shutil.copy2(p, dest)
            note = f"copied into {dest.parent}"
    return {"path": str(dest), "note": note}


def target_folder(cfg, kind):
    fs = folders(cfg).get(kind) or []
    if not fs:
        root = comfy_root(cfg)
        if not root:
            raise RuntimeError("Set the ComfyUI folder first (Preferences › ComfyUI).")
        fs = [str(root / "models" / KINDS[kind][0])]
    # the main models/ folder first, so ComfyUI certainly sees it
    root = comfy_root(cfg)
    if root:
        main = str(root / "models" / KINDS[kind][0])
        if main in fs:
            return Path(main)
    return Path(fs[0])


def scan(cfg):
    """{kind: [{name, path, size}]} of the model files in ComfyUI's folders."""
    out = {}
    for kind, dirs in folders(cfg).items():
        seen, files = set(), []
        for d in dirs:
            base = Path(d)
            if not base.is_dir():
                continue
            for dirpath, _dn, fn in os.walk(base, followlinks=True):
                for f in fn:
                    if not f.lower().endswith(MODEL_EXT + ((".csv", ".onnx") if kind == "wd_tagger" else ())):
                        continue
                    p = Path(dirpath) / f
                    rel = str(p.relative_to(base)).replace("\\", "/")
                    if rel.lower() in seen:
                        continue
                    seen.add(rel.lower())
                    try:
                        size = p.stat().st_size
                    except OSError:
                        size = 0
                    files.append({"name": rel, "path": str(p), "size": size})
        out[kind] = files
    return out


_CN_SEEN = {}


def checkpoint_kind(cfg, name):
    """What an installed checkpoint is, from its header: "sd15" | "sdxl" | "vpred" | None (not readable)."""
    p = next((q for q in (Path(d) / name.replace("\\", "/") for d in folders(cfg).get("checkpoints") or []) if q.is_file()), None)
    if p is None or p.suffix.lower() not in (".safetensors", ".sft"):
        return None
    try:
        kind, note = classify(header_local(p), p.name)
    except Exception:  # noqa: BLE001
        return None
    return None if kind != "checkpoints" else "vpred" if "V-prediction" in note else "sdxl" if "SDXL-type" in note else "sd15" if "(Stable Diffusion" in note else None


def cn_facts(cfg, names):
    """What ControlNet files really are, whatever they are called: {"not_sdxl": [...], "not_union": [...]} (names as ComfyUI gives them)."""
    out = {"not_sdxl": [], "not_union": []}
    dirs = [Path(d) for d in folders(cfg).get("controlnet") or []]
    for n in names:
        try:
            p = next((q for q in (d / n.replace("\\", "/") for d in dirs) if q.is_file()), None)
            if p is None:
                continue
            st = p.stat()
            key = (str(p), st.st_size, st.st_mtime)
            if key not in _CN_SEEN:
                sdxl = union = None
                if p.suffix.lower() in (".safetensors", ".sft"):
                    h = header_local(p)
                    ctx = {v["shape"][-1] for k, v in h.items() if k.endswith("attn2.to_k.weight")}
                    if ctx:
                        sdxl = 2048 in ctx
                        union = any("control_add_embedding" in k or "task_embedding" in k for k in h)
                elif 700e6 < st.st_size < 745e6 or 1400e6 < st.st_size < 1480e6:
                    sdxl = False            # the sizes of an SD 1.5 ControlNet
                _CN_SEEN[key] = (sdxl, union)
            sdxl, union = _CN_SEEN[key]
            if sdxl is False:
                out["not_sdxl"].append(n)
            if union is False:
                out["not_union"].append(n)
        except Exception:  # noqa: BLE001 - an unreadable file: its name decides
            continue
    return out


def _located(cfg):
    return dict(cfg.get("manager_located") or {})


def status(cfg):
    """Every slot with what satisfies it now, plus the node packs and the folders."""
    files = scan(cfg)
    loc = _located(cfg)
    extra = [Path(d) for ds in extra_folders(cfg).values() for d in ds]
    groups = []
    for g in CATALOG:
        slots = []
        for s in g["slots"]:
            have = None
            lp = loc.get(s["id"])
            if lp and Path(lp).exists():
                have = {"name": Path(lp).name, "path": lp, "located": True}
            if not have:
                rx = re.compile(s["match"], re.I)
                for f in files.get(s["kind"], []):
                    if rx.search(f["name"] if s.get("path") else Path(f["name"]).name):
                        have = {"name": f["name"], "path": f["path"], "located": False,
                                "extra": any(_is_under(Path(f["path"]), d) for d in extra)}
                        break
            slots.append({"id": s["id"], "label": s["label"], "kind": s["kind"], "kind_label": KIND_LABEL[s["kind"]],
                          "basic": bool(s.get("basic")), "for": s.get("for"), "have": have,
                          "more": bool(s.get("more")),
                          "options": [{"i": i, "licence": o.get("licence"), "accept": o.get("accept"), "label": o.get("label"), "file": option_file(o), "src": o["src"], "size_gb": o.get("size_gb"),
                                       "advanced": bool(o.get("advanced")), "page": source_page(o)}
                                      for i, o in enumerate(s["options"])]})
        groups.append({"id": g["id"], "label": g["label"], "family": g.get("family"), "slots": slots})
    return {"groups": groups, "packs": packs_status(cfg), "root": str(comfy_root(cfg) or ""),
            "skipped": cfg.get("manager_skip_families") or [], "keys": {"hf": bool(cfg.get("hf_token")), "civitai": bool(cfg.get("civitai_key"))}}


def missing_basics(cfg, st=None):
    """Basic slots that nothing satisfies, in families you have not marked 'not needed'."""
    st = st or status(cfg)
    skip = set(cfg.get("manager_skip_families") or [])
    out = []
    for g in st["groups"]:
        if g.get("family") in skip:
            continue
        for s in g["slots"]:
            if s["basic"] and not s["have"]:
                if s.get("for") and all(f in skip for f in s["for"]):
                    continue
                out.append(s["id"])
    for p in st["packs"]:
        if p["basic"] and not p["installed"]:
            out.append("pack." + p["id"])
    return out


def option_file(o):
    """The file name a download option saves (for showing it before the download; Civitai: decided by Civitai)."""
    if o.get("save_as"):
        return o["save_as"]
    f = o.get("file") or ""
    if o["src"] == "url":
        f = unquote(urlparse(o.get("url") or "").path)
    f = f.rsplit("/", 1)[-1]
    if f.startswith("*"):                       # "*name.safetensors": that file in any folder; "*.safetensors": unknown
        f = f[1:]
        if f.startswith("."):
            return None
    return f if f and "*" not in f and "?" not in f else None


def source_page(o):
    if o["src"] == "hf":
        return f"https://huggingface.co/{o['repo']}"
    if o["src"] == "civitai":
        return f"https://civitai.com/models/{o['model']}"
    return o.get("url")


# --------------------------------------------------------------------------------------------------
# node packs
LOCAL_NODES = Path(__file__).resolve().parent.parent / "comfy_nodes"


def local_pack_version(folder):
    """NODE_VERSION in a pack's __init__.py ('' when it has none)."""
    try:
        m = re.search(r'^NODE_VERSION\s*=\s*["\']([^"\']+)', (Path(folder) / "__init__.py").read_text(encoding="utf-8"), re.M)
        return m.group(1) if m else ""
    except OSError:
        return ""


def _ver(v):
    return tuple(int(x) for x in re.findall(r"\d+", v or "")) or (0,)


def old_packs(cfg):
    """Installed packs older than what this UnstableAI comes with or needs. A pack that was updated for the same reason before
    (config "nodes_updated") isn't named again: it may only wait for ComfyUI to start anew, or have no newer version yet."""
    done = cfg.get("nodes_updated") or {}
    return [{"id": p["id"], "label": p["label"], "outdated": p["outdated"], "local": p["local"], "have": p["have"], "ship": p["ship"]}
            for p in packs_status(cfg) if p["installed"] and p["outdated"] and (p["local"] or done.get(p["id"]) != p["outdated"])]


def packs_status(cfg):
    root = comfy_root(cfg)
    cn = root / "custom_nodes" if root else None
    names = []
    if cn and cn.is_dir():
        try:
            names = [p.name for p in cn.iterdir() if p.is_dir()]
        except OSError:
            names = []
    info = {}
    try:
        info = requests.get(cfg["comfy_url"].rstrip("/") + "/object_info", timeout=4).json() or {}
    except Exception:  # noqa: BLE001
        pass
    out = []
    for p in NODE_PACKS:
        folder = pack_folder_name(p).lower()
        rx = re.compile(p.get("match") or re.escape(folder), re.I)
        on_disk = next((n for n in names if n.lower() == folder or rx.search(n)), None)
        loaded = bool(p["nodes"]) and all(n in info for n in p["nodes"])
        outdated = have = ship = ""
        nd = p.get("needs")
        if nd and loaded:
            spec = ((info.get(nd["node"]) or {}).get("input") or {})
            sp = (spec.get("required") or {}).get(nd["input"]) or (spec.get("optional") or {}).get(nd["input"])
            opts = sp[0] if sp and isinstance(sp[0], list) else (sp[1] or {}).get("options", []) if sp and len(sp) > 1 and isinstance(sp[1], dict) else []
            if (not sp) if "option" not in nd else (opts and nd["option"] not in opts):
                outdated = f"this version has no {nd['what']} – update it"
        git = bool(on_disk) and cn is not None and (cn / on_disk / ".git").exists()
        if p.get("local") and on_disk and cn is not None:
            have, ship = local_pack_version(cn / on_disk), local_pack_version(LOCAL_NODES / p["local"])
            if ship and _ver(have) < _ver(ship):
                outdated = f"version {have or '?'} installed, UnstableAI has {ship} – update it"
        out.append({"id": p["id"], "label": p["label"], "repo": p["repo"] + ("/" + p["subdir"] if p.get("subdir") else ""),
                    "why": p["why"], "basic": bool(p.get("basic")),
                    "installed": bool(on_disk) or loaded, "folder": on_disk, "loaded": loaded if info else None,
                    "outdated": outdated, "have": have, "ship": ship, "git": git, "local": bool(p.get("local")),
                    "page": None if p.get("local") else f"https://github.com/{p['repo']}" + (f"/tree/HEAD/{p['subdir']}" if p.get("subdir") else "")})
    return out


# --------------------------------------------------------------------------------------------------
# sources: Hugging Face, Civitai, plain URLs
def _hf_headers(cfg):
    h = dict(UA)
    if cfg.get("hf_token"):
        h["Authorization"] = f"Bearer {cfg['hf_token'].strip()}"
    return h


def _civ_headers(cfg):
    h = dict(UA)
    if cfg.get("civitai_key"):
        h["Authorization"] = f"Bearer {cfg['civitai_key'].strip()}"
    return h


def hf_tree(cfg, repo, rev="main"):
    """All files of a Hugging Face repo: [{path, size}]."""
    out, url = [], f"{HF}/api/models/{repo}/tree/{rev}?recursive=true&expand=false"
    for _ in range(50):
        r = requests.get(url, headers=_hf_headers(cfg), timeout=30)
        if r.status_code in (401, 403):
            raise PermissionError(_gated_msg("hf", repo, cfg))
        if r.status_code == 404:
            raise FileNotFoundError(f"Hugging Face repo {repo} not found (or private: set your token).")
        r.raise_for_status()
        for e in r.json():
            if e.get("type") == "file":
                out.append({"path": e["path"], "size": e.get("size") or (e.get("lfs") or {}).get("size") or 0})
        nxt = r.links.get("next", {}).get("url")
        if not nxt:
            break
        url = nxt
    return out


def _gated_msg(src, ref, cfg):
    if src == "hf":
        return (f"Hugging Face refused the download from {ref}. Open https://huggingface.co/{ref} while logged in, accept "
                f"its licence / agreement, and " + ("check your Hugging Face token (Manager › API keys)." if cfg.get("hf_token")
                                                   else "put your Hugging Face token in Manager › API keys."))
    return ("Civitai refused the download. " + ("Check your Civitai API key (Manager › API keys)." if cfg.get("civitai_key")
            else "This file needs a Civitai API key (civitai.com › Account settings › API keys): put it in Manager › API keys."))


def resolve_hf(cfg, repo, pattern, rev="main"):
    """Exact path, or a glob ('*.safetensors', '*name.safetensors') matched against the repo's files.
    Diffusers sub-folders (unet/, text_encoder/ …) are skipped for globs; the largest match wins."""
    if "*" not in pattern and "?" not in pattern:
        return {"path": pattern, "size": None, "url": f"{HF}/{repo}/resolve/{rev}/{quote(pattern)}"}
    files = hf_tree(cfg, repo, rev)
    cands = [f for f in files if fnmatch.fnmatch(f["path"].lower(), pattern.lower())
             or fnmatch.fnmatch(f["path"].split("/")[-1].lower(), pattern.lower())]
    diffusers = ("unet/", "text_encoder", "vae/", "tokenizer", "scheduler/", "transformer/")
    cands = [f for f in cands if not f["path"].lower().startswith(diffusers)] or cands
    if not cands:
        raise FileNotFoundError(f"No file like {pattern} in {repo}.")
    fp16 = [f for f in cands if "fp16" in f["path"].lower()]
    best = max(fp16 or cands, key=lambda f: f["size"] or 0) if pattern.startswith("*.") else cands[0]
    return {"path": best["path"], "size": best["size"], "url": f"{HF}/{repo}/resolve/{rev}/{quote(best['path'])}"}


def civitai_version(cfg, model=None, version=None):
    """(model json or None, version json) – the latest version when only the model id is known."""
    if version:
        r = requests.get(f"{CIVITAI}/api/v1/model-versions/{version}", headers=_civ_headers(cfg), timeout=30)
        r.raise_for_status()
        v = r.json()
        return None, v
    r = requests.get(f"{CIVITAI}/api/v1/models/{model}", headers=_civ_headers(cfg), timeout=30)
    if r.status_code in (401, 403):
        raise PermissionError(_gated_msg("civitai", model, cfg))
    r.raise_for_status()
    m = r.json()
    vs = m.get("modelVersions") or []
    if not vs:
        raise FileNotFoundError("That Civitai model has no downloadable version.")
    return m, vs[0]


def _civ_primary(v):
    files = [f for f in v.get("files") or [] if (f.get("name") or "").lower().endswith(MODEL_EXT)] or v.get("files") or []
    if not files:
        raise FileNotFoundError("That Civitai version has no files.")
    prim = next((f for f in files if f.get("primary")), None)
    return prim or files[0]


CIV_TYPE = {"checkpoint": "checkpoints", "lora": "loras", "locon": "loras", "dora": "loras", "lycoris": "loras",
            "vae": "vae", "controlnet": "controlnet", "upscaler": "upscale_models", "textualinversion": "embeddings"}


def resolve_option(cfg, o):
    """-> {url, name, size, headers_for, kind_hint}"""
    if o["src"] == "hf":
        r = resolve_hf(cfg, o["repo"], o["file"])
        name = o.get("save_as") or r["path"].split("/")[-1]
        return {"url": r["url"], "name": name, "size": r["size"], "auth": "hf", "ref": o["repo"]}
    if o["src"] == "civitai":
        _m, v = civitai_version(cfg, model=o["model"], version=o.get("version"))
        f = _civ_primary(v)
        return {"url": f.get("downloadUrl") or f"{CIVITAI}/api/download/models/{v['id']}", "name": f["name"],
                "size": int((f.get("sizeKB") or 0) * 1024) or None, "auth": "civitai", "ref": o["model"]}
    name = o.get("save_as") or unquote(urlparse(o["url"]).path.split("/")[-1])
    return {"url": o["url"], "name": name, "size": None, "auth": None, "ref": o["url"]}


# --------------------------------------------------------------------------------------------------
# what kind of model is a file? (Civitai's type, else the safetensors header, else the name)
def _header_from_bytes(read):
    n = struct.unpack("<Q", read(0, 8))[0]
    if n <= 0 or n > 100_000_000:
        raise ValueError("not a safetensors file")
    return json.loads(read(8, n).decode("utf-8", "replace"))


def header_local(path):
    with open(path, "rb") as fh:
        def read(off, n):
            fh.seek(off)
            return fh.read(n)
        return _header_from_bytes(read)


def header_remote(cfg, url, auth):
    hdr = _hf_headers(cfg) if auth == "hf" else _civ_headers(cfg) if auth == "civitai" else dict(UA)

    def read(off, n):
        h = dict(hdr, Range=f"bytes={off}-{off + n - 1}")
        r = requests.get(url, headers=h, timeout=60, allow_redirects=True, stream=True)
        if r.status_code in (401, 403):
            m = re.search(r"/([^/]+/[^/]+)/resolve/", url)
            raise PermissionError(_gated_msg("hf" if auth == "hf" else "civitai", m.group(1) if m else url, cfg))
        r.raise_for_status()
        data = r.raw.read(n) if r.status_code == 206 else r.raw.read(off + n)[off:]
        r.close()
        return data
    return _header_from_bytes(read)


# the files SeedVR2's node pack reads (Comfy-Org's seedvr2_7b_... files are for ComfyUI's own SeedVR2 nodes instead)
SEEDVR2_FILE = re.compile(r"^seedvr2_ema_(3b|7b)|^ema_vae_fp16\.", re.I)


def classify(header, name=""):
    """-> (kind, note) from safetensors tensor names (and the file name as a hint)."""
    if SEEDVR2_FILE.search(Path(name).name):
        return "seedvr2", "SeedVR2 model"
    keys = [k for k in header if k != "__metadata__"]
    meta = header.get("__metadata__") or {}
    low = name.lower()
    ks = " ".join(keys[:4000]).lower()
    n = len(keys)
    if "detector.backbone.vision_backbone" in ks:
        return "checkpoints", "SAM 3 (Select tool)"

    def any_(*subs):
        return any(s in ks for s in subs)
    if any_("lora_up", "lora_down", "lora_a.", "lora_b.", ".lora_a", ".lora_b", "lora_unet_", "lora_te", ".hada_", ".lokr_", "lora.up", "lora.down"):
        return "loras", "LoRA"
    if "lllite" in ks or "lllite" in low or any(str(v).lower().find("lllite") >= 0 for v in meta.values()):
        return "model_patches", "ControlNet-LLLite patch"
    if any_("input_hint_block", "controlnet_cond_embedding", "control_add_embedding", "controlnet_blocks", "controlnet_x_embedder"):
        return "controlnet", "ControlNet"
    if any_("ip_adapter", "image_proj.") and n < 3000:
        return "ipadapter", "IP-Adapter"
    if any_("model.diffusion_model.") and any_("conditioner.embedders", "cond_stage_model", "first_stage_model"):
        fam = "SDXL-type" if "conditioner.embedders.1" in ks else "Stable Diffusion"
        if "v_pred" in ks or "vpred" in low or "v-pred" in low or str(meta.get("modelspec.prediction_type", "")).startswith("v"):
            fam += ", V-prediction"
        return "checkpoints", f"Checkpoint ({fam}: model + text encoder + VAE in one file)"
    if any_("vision_model.", "visual.transformer", "vision_tower") and not any_("model.layers.", "text_model.encoder") and n < 2500:
        return "clip_vision", "Image encoder (CLIP Vision)"
    if (any_("encoder.down", "decoder.up", "decoder.conv_in", "encoder.conv_in", "decoder.mid", "post_quant_conv")
            and not any_("model.diffusion_model", "transformer_blocks", "double_blocks") and n < 900):
        return "vae", "VAE"
    if any_("model.layers.", "text_model.encoder", "encoder.block.", "language_model.", "shared.weight", "embed_tokens"):
        return "text_encoders", "Text encoder"
    if any_("double_blocks", "single_blocks", "transformer_blocks", "joint_blocks", "net.blocks", "blocks.0.", "layers.0.",
            "model.diffusion_model.", "img_in", "x_embedder", "time_embed", "adaln"):
        return "diffusion_models", "Diffusion model"
    return guess_by_name(name)


def guess_by_name(name):
    low = name.lower()
    if SEEDVR2_FILE.search(low.split("/")[-1]):
        return "seedvr2", "SeedVR2 model (by name)"
    rules = [(r"(^|[^a-z0-9])sam[-_. ]?3(?![a-z]*d[-_ .]?body)", "checkpoints", "SAM 3 (Select tool, by name)"), (r"lora|locon|lyco", "loras", "LoRA (by name)"), (r"vae", "vae", "VAE (by name)"),
             (r"controlnet|control_|cn[-_]", "controlnet", "ControlNet (by name)"), (r"lllite", "model_patches", "LLLite patch (by name)"),
             (r"ip-?adapter|ipa", "ipadapter", "IP-Adapter (by name)"), (r"clip_vision|vit-h|vit-g|image_encoder", "clip_vision", "Image encoder (by name)"),
             (r"kandinsky", "diffusion_models", "Kandinsky model (by name)"), (r"^gfpgan|^realesr|^1x", "upscale_models", "Upscale / repair model (by name)"),
             (r"esrgan|ultrasharp|[24]x|x[24]|swinir|omnisr|upscal", "upscale_models", "Upscale model (by name)"),
             (r"t5|qwen|llama|clip_[lg]|umt5|gemma|text_?enc", "text_encoders", "Text encoder (by name)"),
             (r"xl|sd15|checkpoint|pony|illustrious|noob", "checkpoints", "Checkpoint (by name)")]
    for rx, kind, note in rules:
        if re.search(rx, low):
            return kind, note
    if low.endswith((".pth", ".pt")):
        return "upscale_models", "Upscale model (by file type)"
    return "diffusion_models", "Diffusion model (best guess)"


def detect_link(cfg, link):
    """A Hugging Face or Civitai link (repo, file or model page) -> {source, files: [{label, url, name, size, kind, note}]}."""
    link = link.strip()
    u = urlparse(link if "://" in link else "https://" + link)
    host = u.netloc.lower()
    parts = [p for p in u.path.split("/") if p]
    if "civitai" in host:
        q = parse_qs(u.query)
        ver = (q.get("modelVersionId") or [None])[0]
        model = None
        if "models" in parts:
            i = parts.index("models")
            if i + 1 < len(parts) and parts[i + 1].isdigit():
                model = int(parts[i + 1])
        if "api" in parts and "download" in parts:          # api/download/models/<version>
            ver = parts[-1]
        if not (model or ver):
            raise ValueError("Not a Civitai model link (expected civitai.com/models/<number>…).")
        m, v = civitai_version(cfg, model=model, version=ver)
        mtype = ((m or {}).get("type") or (v.get("model") or {}).get("type") or "").lower()
        base = v.get("baseModel") or ""
        files = []
        for f in v.get("files") or []:
            if not (f.get("name") or "").lower().endswith(MODEL_EXT):
                continue
            kind = CIV_TYPE.get(mtype) or guess_by_name(f["name"])[0]
            note = f"{(m or {}).get('type') or 'Model'} on Civitai" + (f" · {base}" if base else "")
            if kind == "checkpoints" and not re.search(r"sd ?1|sdxl|pony|illustrious|noob|sd 2", base, re.I):
                kind, note = "diffusion_models", note + " (diffusion-model checkpoint)"
            files.append({"label": f.get("name"), "url": f.get("downloadUrl") or f"{CIVITAI}/api/download/models/{v['id']}",
                          "name": f["name"], "size": int((f.get("sizeKB") or 0) * 1024) or None, "kind": kind, "note": note,
                          "auth": "civitai", "primary": bool(f.get("primary")), "sniff": kind in ("checkpoints", "diffusion_models")})
        title = f"{(m or v.get('model') or {}).get('name', 'Civitai model')} – {v.get('name', '')}"
        return {"source": "civitai", "title": title, "page": f"https://civitai.com/models/{(m or {}).get('id') or v.get('modelId')}",
                "files": files}
    if "huggingface" in host or "hf.co" in host:
        if len(parts) < 2:
            raise ValueError("Not a Hugging Face model link (expected huggingface.co/<owner>/<repo>…).")
        repo, rev, path = f"{parts[0]}/{parts[1]}", "main", None
        if len(parts) >= 4 and parts[2] in ("blob", "resolve", "tree"):
            rev = parts[3]
            path = "/".join(parts[4:]) or None
            if parts[2] == "tree":
                path = (path + "/") if path else None
        if path and not path.endswith("/"):
            names = [{"path": unquote(path), "size": None}]
        else:
            names = [f for f in hf_tree(cfg, repo, rev) if f["path"].lower().endswith(MODEL_EXT)
                     and (not path or f["path"].startswith(path))]
            diffusers = ("unet/", "text_encoder", "vae/", "tokenizer", "scheduler/", "transformer/")
            names = [f for f in names if not f["path"].lower().startswith(diffusers)] or names
        files = []
        for f in names[:60]:
            url = f"{HF}/{repo}/resolve/{rev}/{quote(f['path'])}"
            kind, note = guess_by_name(f["path"])
            folder = f["path"].split("/")[-2].lower() if "/" in f["path"] else ""
            for k, ns in KINDS.items():           # Comfy-Org layout: split_files/<folder>/<file>
                if folder in ns:
                    kind, note = k, f"{KIND_LABEL[k]} (from the repo folder)"
            files.append({"label": f["path"], "url": url, "name": f["path"].split("/")[-1], "size": f["size"],
                          "kind": kind, "note": note, "auth": "hf", "sniff": f["path"].lower().endswith((".safetensors", ".sft"))})
        return {"source": "hf", "title": repo, "page": f"https://huggingface.co/{repo}", "files": files}
    if link.lower().startswith(("http://", "https://")):
        name = unquote(u.path.split("/")[-1]) or "model.safetensors"
        kind, note = guess_by_name(name)
        return {"source": "url", "title": name, "page": link,
                "files": [{"label": name, "url": link, "name": name, "size": None, "kind": kind, "note": note, "auth": None,
                           "sniff": name.lower().endswith(".safetensors")}]}
    raise ValueError("Paste a Hugging Face or Civitai link.")


def sniff_remote(cfg, f):
    """Read just the safetensors header over HTTP to tell what the file really is."""
    try:
        kind, note = classify(header_remote(cfg, f["url"], f.get("auth")), f.get("name", ""))
        return {"kind": kind, "note": note + " – read from the file"}
    except PermissionError as e:
        return {"error": str(e)}
    except Exception as e:  # noqa: BLE001
        return {"error": f"Could not read the file header ({e}); kept the guess."}


# --------------------------------------------------------------------------------------------------
# downloads (one at a time, resumable)
class Downloads:
    def __init__(self):
        self.items = []           # dicts, newest last
        self.lock = threading.Lock()
        self.wake = threading.Event()
        self.thread = None

    def add(self, cfg, *, name, url, kind, auth=None, size=None, label=None, slot=None, ref=None, store=False):
        folder = target_folder(cfg, kind)
        link_to = None
        if store and (cfg.get("model_store") or "").strip():
            # big models: downloaded into the store folder, then linked into ComfyUI's folder
            link_to, folder = folder, Path(cfg["model_store"].strip().strip('"')) / KINDS[kind][0]
        it = {"id": uuid.uuid4().hex[:10], "name": name, "url": url, "kind": kind, "auth": auth, "size": size,
              "label": label or name, "slot": slot, "ref": ref, "folder": str(folder), "state": "queued",
              "link_to": str(link_to) if link_to else None,
              "done": 0, "rate": 0, "error": None, "added": time.time()}
        with self.lock:
            dup = next((x for x in self.items if x["state"] in ("queued", "running") and x["folder"] == it["folder"]
                        and x["name"].lower() == name.lower()), None)
            if dup:
                return dup
            self.items.append(it)
        self._run()
        return it

    def cancel(self, did):
        with self.lock:
            for x in self.items:
                if x["id"] == did and x["state"] in ("queued", "running"):
                    x["state"] = "cancelled" if x["state"] == "queued" else "cancelling"
        return True

    def clear(self):
        with self.lock:
            self.items = [x for x in self.items if x["state"] in ("queued", "running", "cancelling")]

    def list(self):
        with self.lock:
            return [dict(x) for x in self.items]

    def _run(self):
        if self.thread and self.thread.is_alive():
            self.wake.set()
            return
        self.thread = threading.Thread(target=self._loop, daemon=True)
        self.thread.start()

    def _loop(self):
        while True:
            with self.lock:
                it = next((x for x in self.items if x["state"] == "queued"), None)
                if it:
                    it["state"] = "running"
            if not it:
                return
            try:
                try:
                    self._fetch(it)
                except (requests.exceptions.ChunkedEncodingError, requests.exceptions.ConnectionError):
                    raise RuntimeError("The connection was lost – press Retry to continue the download.") from None
            except Exception as e:  # noqa: BLE001
                with self.lock:
                    if it["state"] == "cancelling":
                        it["state"] = "cancelled"
                    else:
                        it["state"], it["error"] = "failed", str(e)

    def _fetch(self, it):
        cfg = config.load()
        folder = Path(it["folder"])
        folder.mkdir(parents=True, exist_ok=True)
        dest = folder / it["name"]
        part = dest.with_name(dest.name + ".part")
        if dest.exists():
            it["state"], it["done"] = "done", dest.stat().st_size
            it["note"] = "already there"
            self._link(it, dest)
            return
        hdr = _hf_headers(cfg) if it["auth"] == "hf" else _civ_headers(cfg) if it["auth"] == "civitai" else dict(UA)
        hdr["Accept-Encoding"] = "identity"       # the file as it is: a compressed answer has no usable length
        have = part.stat().st_size if part.exists() else 0
        full = None                               # the file's size as the server says it (the catalog's is an estimate)
        if have:
            hdr["Range"] = f"bytes={have}-"
        r = requests.get(it["url"], headers=hdr, stream=True, timeout=60, allow_redirects=True)
        if r.status_code in (401, 403):
            raise PermissionError(_gated_msg("hf" if it["auth"] == "hf" else "civitai", it.get("ref") or it["url"], cfg))
        if r.status_code == 416:          # .part already complete
            r.close()
            m = re.search(r"/(\d+)\s*$", r.headers.get("Content-Range") or "")
            if m and int(m.group(1)) != have:
                part.unlink()             # not this file's beginning: Retry starts over
                raise RuntimeError("The unfinished download did not fit the file any more – press Retry to start it again.")
        else:
            r.raise_for_status()
            if have and r.status_code != 206:
                have = 0                  # server ignored Range: start over
            total = r.headers.get("Content-Length") if not r.headers.get("Content-Encoding") else None
            full = int(total) + have if total else None
            it["size"] = (int(total) + have) if total else it.get("size")
            ctype = r.headers.get("Content-Type", "")
            if "text/html" in ctype:
                raise RuntimeError(_gated_msg("hf" if it["auth"] == "hf" else "civitai", it.get("ref") or it["url"], cfg)
                                   if it["auth"] else "The link returned a web page, not a file.")
            t0, done0 = time.time(), have
            with open(part, "ab" if have else "wb") as fh:
                it["done"] = have
                for chunk in r.iter_content(chunk_size=1 << 20):
                    if it["state"] == "cancelling":
                        r.close()
                        raise RuntimeError("cancelled")
                    if chunk:
                        fh.write(chunk)
                        it["done"] += len(chunk)
                        dt = time.time() - t0
                        if dt > 0.5:
                            it["rate"] = (it["done"] - done0) / dt
        if full and part.stat().st_size < full:
            raise RuntimeError("The download stopped early – press Retry to continue it.")
        os.replace(part, dest)
        it["size"] = it["done"] = dest.stat().st_size
        it["state"] = "done"
        self._link(it, dest)

    @staticmethod
    def _link(it, dest):
        """A file downloaded into the store folder: a symbolic link to it in ComfyUI's models folder."""
        if not it.get("link_to"):
            return
        link = Path(it["link_to"]) / dest.name
        try:
            if link.exists() or link.is_symlink():
                it["note"] = (it.get("note") + "; " if it.get("note") else "") + f"{link.name} is already in {link.parent}"
                return
            link.parent.mkdir(parents=True, exist_ok=True)
            os.symlink(dest, link)
            it["note"] = f"saved in {dest.parent}, linked into {link.parent}"
        except OSError as e:
            it["note"] = (f"saved in {dest.parent}, but Windows refused the link into {link.parent} ({e.strerror or e}). "
                          "Turn on Developer Mode (Settings › System › For developers) or run UnstableAI as administrator, "
                          "then press Download again – the file is already there, only the link is made.")


DOWNLOADS = Downloads()


def queue_slot(cfg, slot_id, option=0, accepted=False):
    g, s = slot_by_id(slot_id)
    if not s:
        raise KeyError(slot_id)
    o = s["options"][min(int(option or 0), len(s["options"]) - 1)]
    if o.get("accept") and not accepted:
        raise PermissionError("its terms were not accepted")
    r = resolve_option(cfg, o)
    return DOWNLOADS.add(cfg, name=r["name"], url=r["url"], kind=s["kind"], auth=r["auth"], size=r["size"] or
                         (int(o["size_gb"] * 1e9) if o.get("size_gb") else None), label=f"{s['label']} – {o.get('label')}",
                         slot=slot_id, ref=r["ref"], store=bool(g and g.get("store")))


def locate(cfg, slot_id, path, mode="auto"):
    """Use a file you already have for a slot. Inside a folder ComfyUI reads for that kind: used as it is.
    Elsewhere: linked into the right folder (hard link on the same drive, else a symbolic link, else copied)."""
    _g, s = slot_by_id(slot_id)
    p = Path(path)
    if not s or not p.is_file():
        raise FileNotFoundError("Pick an existing model file.")
    if s["kind"] == "seedvr2" and re.match(r"seedvr2_[37]b", p.name, re.I):
        raise ValueError(f"{p.name} is made for ComfyUI's own SeedVR2 nodes; the SeedVR2 node pack can't read it. "
                         "Download one of the files offered here.")
    name = s.get("as") or p.name
    inside = p.name == name and any(_is_under(p, Path(d)) for d in folders(cfg).get(s["kind"], []))
    note = "used where it is"
    final = p
    if not inside:
        dest = target_folder(cfg, s["kind"]) / name
        dest.parent.mkdir(parents=True, exist_ok=True)
        if not dest.exists():
            try:
                os.link(p, dest)
                note = f"hard-linked into {dest.parent}"
            except OSError:
                try:
                    os.symlink(p, dest)
                    note = f"linked into {dest.parent}"
                except OSError:
                    shutil.copy2(p, dest)
                    note = f"copied into {dest.parent}"
        final = dest
    loc = _located(cfg)
    loc[slot_id] = str(final)
    cfg["manager_located"] = loc
    config.save(cfg)
    return {"path": str(final), "note": note}


def _is_under(p, d):
    try:
        p.resolve().relative_to(d.resolve())
        return True
    except (ValueError, OSError):
        return False


def unlocate(cfg, slot_id):
    loc = _located(cfg)
    loc.pop(slot_id, None)
    cfg["manager_located"] = loc
    config.save(cfg)
