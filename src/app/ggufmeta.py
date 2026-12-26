"""What a GGUF text encoder is, and whether this ComfyUI can run it: ComfyUI loads GGUF text encoders only through
the ComfyUI-GGUF pack (its CLIPLoaderGGUF), and that pack supports a fixed list of text-model architectures - read
from the installed pack itself, so a newer version that adds one (e.g. gemma4) is picked up without changes here."""
import os
import re
import struct
from pathlib import Path

# ComfyUI-GGUF's TXT_ARCH_LIST at the time of writing (used when its loader.py can't be read)
DEFAULT_ARCHS = {"t5", "t5encoder", "llama", "qwen2vl", "qwen3", "qwen3vl", "gemma3"}
LLM_ARCHS = {"llama", "qwen2vl", "qwen3", "qwen3vl", "qwen35", "qwen3_5", "gemma2", "gemma3", "gemma4", "mistral", "phi3"}
_cache = {}


def header(path):
    """GGUF metadata (header only): general.architecture, general.type, general.name ..."""
    p = Path(path)
    key = (str(p), p.stat().st_mtime, p.stat().st_size)
    if key in _cache:
        return _cache[key]
    info = {}
    fmt = {0: "<B", 1: "<b", 2: "<H", 3: "<h", 4: "<I", 5: "<i", 6: "<f", 7: "<?", 10: "<Q", 11: "<q", 12: "<d"}
    with open(p, "rb") as f:
        if f.read(4) != b"GGUF":
            raise ValueError("not a GGUF file")
        ver = struct.unpack("<I", f.read(4))[0]
        _n_t, n_kv = struct.unpack("<QQ", f.read(16))

        def rstr():
            n = struct.unpack("<Q", f.read(8))[0]
            return f.read(n).decode("utf-8", errors="replace")

        def skip(t):
            if t == 8:
                f.seek(struct.unpack("<Q", f.read(8))[0], 1)
            elif t == 9:
                et, n = struct.unpack("<IQ", f.read(12))
                if et in fmt:
                    f.seek(struct.calcsize(fmt[et]) * n, 1)
                else:
                    for _ in range(n):
                        skip(et)
            elif t in fmt:
                f.seek(struct.calcsize(fmt[t]), 1)
            else:
                raise ValueError(f"unknown GGUF value type {t}")

        for _ in range(n_kv):
            k = rstr()
            t = struct.unpack("<I", f.read(4))[0]
            if t == 8 and k in ("general.architecture", "general.type", "general.name"):
                info[k] = rstr()
            else:
                skip(t)
            if all(x in info for x in ("general.architecture", "general.name")) and "general.type" in info:
                break
    info["gguf_version"] = ver
    _cache[key] = info
    return info


# molbal's maintained fork of ComfyUI-GGUF (github.com/molbal/ComfyUI-GGUF): adds Gemma 4 and Qwen3.5
FORK_REPO = "molbal/ComfyUI-GGUF"
FORK_ARCHS = DEFAULT_ARCHS | {"qwen35", "gemma4", "minimax_music3"}
FORK_VISION = {"qwen2vl", "qwen3vl", "qwen35"}


def _pack_dir(cfg):
    from . import manager
    root = manager.comfy_root(cfg)
    for d in (root / "custom_nodes").iterdir() if root and (root / "custom_nodes").is_dir() else []:
        if d.is_dir() and d.name.lower().replace("_", "-") == "comfyui-gguf":
            return d
    return None


def comfy_pack(cfg):
    """The installed ComfyUI-GGUF: {installed, archs (text models it loads), vision (archs it gives an mmproj), fork}."""
    d = None
    try:
        d = _pack_dir(cfg)
        txt = (d / "loader.py").read_text(encoding="utf-8", errors="replace") if d else ""
    except Exception:  # noqa: BLE001
        txt = ""
    m = re.search(r"TXT_ARCH_LIST\s*=\s*\{([^}]*)\}", txt)
    archs = set(re.findall(r"[\"']([\w.\-]+)[\"']", m.group(1))) if m else set(DEFAULT_ARCHS)
    vision = {"qwen2vl"}
    for a in ("qwen3vl", "qwen35", "gemma3", "gemma4"):
        # an arch's branch that calls the mmproj loader (the vision part next to the model)
        if re.search(rf'arch\s*==\s*"{a}"[^\n]*\n(?:[^\n]*\n){{0,3}}[^\n]*gguf_mmproj_loader', txt):
            vision.add(a)
    fork = "molbal" in txt.lower() or "gemma4" in archs
    return {"installed": bool(d), "archs": archs, "vision": vision, "fork": fork, "dir": str(d) if d else ""}


def comfy_archs(cfg):
    return comfy_pack(cfg)["archs"]


def strip_quant(name):
    """ComfyUI-GGUF's strip_quant_suffix: 'gemma-4-e4b-it-q8_0' -> 'gemma-4-e4b-it'."""
    m = re.search(r"[-_]?(?:ud-)?i?q[0-9]_[a-z0-9_\-]{1,8}$", name, re.I)
    return name[:m.start()] if m else name


def _words(stem):
    return set(re.findall(r"[a-z]+\d*|\d+[a-z]*", stem.lower())) - {"mmproj", "gguf", "f16", "bf16", "f32", "q8", "q4", "q5", "q6",
                                                                       "0", "k", "m", "s", "l", "it"}


GENERIC = {"vl", "instruct", "chat", "base", "text", "abliterated", "uncensored", "heretic", "ultra", "it", "model", "hf", "gguf"}


def _sizes(stem):
    """Model sizes named in a file name: 8b, 0.6b, e4b ..."""
    return {m.lower() for m in re.findall(r"(?<![a-z0-9.])(e?\d+(?:\.\d+)?b)(?![a-z0-9])", stem.lower())}


def pair_llama(model, mms):
    """llama.cpp: the mmproj of the same model - same family words (qwen3 / gemma 4 ...) and, where both names say
    it, the same size (8b, e4b ...). A vision part of another model would not load."""
    if not mms:
        return None
    mw, ms = _words(model.stem) - GENERIC, _sizes(model.stem)

    def score(m):
        w, sz = _words(m.stem) - GENERIC, _sizes(m.stem)
        if sz and ms and not (sz & ms):
            return 0
        return len(w & mw)
    best = max(mms, key=score)
    return best if score(best) >= 2 else None


def describe(cfg, names=None, extra=()):
    """{name: {...}} for every language-model GGUF in ComfyUI's text_encoders folders (name relative to its folder,
    as ComfyUI lists it):
      arch, path, size, llm             what it is
      comfy_ok, comfy_vision, why       through ComfyUI-GGUF (the installed version)
      fork_ok                           through molbal's fork (Gemma 4, Qwen3.5)
      mmproj                            the vision part llama.cpp uses (path or '')"""
    from . import manager
    try:
        dirs = manager.folders(cfg).get("text_encoders") or []
    except Exception:  # noqa: BLE001
        dirs = []
    pack = comfy_pack(cfg)
    out = {}
    # extra: folders ComfyUI does not list as text encoders (models/LLM); only llama.cpp can use what is there
    for d in [*dirs, *extra]:
        base = Path(d)
        if not base.is_dir():
            continue
        for root, _dn, files in os.walk(base, followlinks=True):
            ggufs = [Path(root) / f for f in files if f.lower().endswith(".gguf")]
            mms = [p for p in ggufs if "mmproj" in p.name.lower()]
            for p in ggufs:
                if p in mms:
                    continue
                name = str(p.relative_to(base)).replace("\\", "/")
                if name in out:
                    continue
                try:
                    h = header(p)
                    size = p.stat().st_size
                except Exception as e:  # noqa: BLE001
                    out[name] = {"arch": "", "path": str(p), "size": 0, "llm": False, "comfy_ok": False, "comfy_vision": False,
                                 "fork_ok": False, "mmproj": "", "why": f"unreadable ({e})"}
                    continue
                arch = str(h.get("general.architecture") or "")
                comfy_ok = pack["installed"] and arch in pack["archs"]
                tenc = strip_quant(p.stem.lower())
                comfy_mm = any(tenc in m.name.lower() for m in mms)
                lm = pair_llama(p, mms)
                why = ("" if comfy_ok else "ComfyUI-GGUF isn't installed" if not pack["installed"]
                       else f"your ComfyUI-GGUF can't load {arch}" + (" – molbal's fork can" if arch in FORK_ARCHS else ""))
                out[name] = {"arch": arch, "path": str(p), "size": size, "llm": arch in LLM_ARCHS,
                             "comfy_ok": comfy_ok, "comfy_vision": comfy_ok and arch in pack["vision"] and comfy_mm,
                             "comfy_vision_arch": arch in pack["vision"], "fork_ok": arch in FORK_ARCHS,
                             "mmproj": str(lm or ""), "why": why, "listed": d not in extra}
    return out
