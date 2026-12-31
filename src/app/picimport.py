"""Settings that other programs leave in their pictures: Stable Diffusion WebUI (AUTOMATIC1111), Forge, Forge Neo,
InvokeAI and ComfyUI, read into the same record UnstableAI writes itself.

  read(image, ctx) -> record | None        record["source"] = the program; names are matched with the files installed here

ctx: {"models", "unets", "clips", "vaes", "loras", "samplers", "schedulers": lists of names, "families": profiles,
      "kind": fn(checkpoint) -> "sd15" | "sdxl" | "vpred" | None (what the installed file is)}"""
import json
import re

EXT = re.compile(r"\.(safetensors|gguf|sft|ckpt|pt|pth|bin)$", re.I)


# ---- the text inside a picture -------------------------------------------------------------------------------------
def _comment(raw):
    """EXIF UserComment: 8 bytes that name the encoding, then the text."""
    if isinstance(raw, str):
        return raw
    if not isinstance(raw, (bytes, bytearray)):
        return ""
    head, body = bytes(raw[:8]), bytes(raw[8:])
    if head.startswith(b"UNICODE"):
        # UTF-16 without a mark: prompts are mostly Latin, so the zero bytes tell the byte order
        enc = "utf-16-be" if body[0::2].count(0) >= body[1::2].count(0) else "utf-16-le"
        if body[:2] in (b"\xff\xfe", b"\xfe\xff"):
            enc = "utf-16"
        return body.decode(enc, "replace")
    if head.startswith((b"ASCII", b"\0\0\0\0", b"JIS")):
        return body.decode("utf-8", "replace")
    return bytes(raw).decode("utf-8", "replace")


def texts(im):
    """Every text of a PNG / JPEG / WebP by the name a PNG would have it under."""
    out = {k: v for k, v in (getattr(im, "text", None) or {}).items() if isinstance(v, str)}
    try:
        ex = im.getexif()
        vals = list(ex.items()) + list(ex.get_ifd(0x8769).items())
    except Exception:  # noqa: BLE001
        vals = []
    for tag, v in vals:
        t = (_comment(v) if tag == 0x9286 else v.decode("utf-8", "replace") if isinstance(v, bytes) else v)
        if not isinstance(t, str) or len(t) < 8:
            continue
        t = t.strip("\0 \r\n")
        m = re.match(r"(prompt|workflow|parameters|invokeai_metadata)\s*:\s*(?=\{)", t, re.I)          # ComfyUI's WebP: "prompt:{...}"
        if m:
            out.setdefault(m.group(1).lower(), t[m.end():])
        elif tag == 0x9286 or "Negative prompt:" in t or re.search(r"\bSteps: \d+, ", t):
            out.setdefault("parameters", t)
    c = im.info.get("comment")
    if isinstance(c, bytes) and re.search(rb"\bSteps: \d+, ", c):
        out.setdefault("parameters", c.decode("utf-8", "replace"))
    return out


def _json(t):
    try:
        d = json.loads(t)
    except (TypeError, ValueError):
        try:
            d = json.loads(re.sub(r"\bNaN\b", "null", t))
        except (TypeError, ValueError):
            return None
    return d if isinstance(d, dict) else None


def read(im, ctx):
    t = texts(im)
    for key, fn in (("invokeai_metadata", _invoke), ("parameters", _webui), ("prompt", _comfy)):
        if not t.get(key):
            continue
        raw = t[key] if key == "parameters" else _json(t[key])
        try:
            rec = fn(raw, ctx) if raw else None
        except Exception:  # noqa: BLE001  (a half-written or unusual record: as if there were none)
            import traceback
            traceback.print_exc()
            rec = None
        if rec:
            return _finish(rec, ctx, im)
    return None


# ---- names -> what is installed here ---------------------------------------------------------------------------------
def base(n):
    return EXT.sub("", re.split(r"[\\/]", str(n or "").strip())[-1])


def match(name, have):
    """The installed file for a name from elsewhere (folder, ending, spaces and case do not count), or None."""
    if not name:
        return None
    if name in have:
        return name
    want = base(name).casefold()
    for h in have:
        if base(h).casefold() == want:
            return h
    flat = lambda s: re.sub(r"[^a-z0-9]+", "", base(s).casefold())  # noqa: E731
    want = flat(name)
    return next((h for h in have if want and flat(h) == want), None)


def _family(rec, ctx):
    """The model family here, or None when it can't be told."""
    fams, name = ctx["families"], base(rec.get("model"))
    low = name.lower()
    hint = rec.pop("_base", None)
    if hint in ("sd15", "sd2", "sd3", "flux", "other"):
        return "" if hint not in fams else hint
    unet = rec.get("model") in ctx["unets"] or hint
    if hint and hint in fams and hint != "sdxl":
        if hint == "h3" and "h3_fast" in fams and re.search(r"p-h3|fast|fl2va", low):
            return "h3_fast"
        return hint
    if unet and hint != "sdxl":
        best = [(len(h), k) for k, f in fams.items() for h in (f.get("hints") or {}).get("model") or [] if h.lower() in low]
        if best:
            return max(best)[1]
        return None
    kind = ctx["kind"](rec["model"]) if rec.get("model") in ctx["models"] else None
    if kind == "sd15":
        return ""
    if kind == "vpred" or re.search(r"v[-_ ]?pred", low):
        return "sdxl_vpred" if "sdxl_vpred" in fams else "sdxl"
    if re.search(r"illustrious|noob|(^|[^a-z])il(xl|[^a-z]|$)|ilxl|waiani|wai-?nsfw|hassaku.*xl|obsession", low) and "illustrious" in fams:
        return "illustrious"
    if kind == "sdxl" or hint == "sdxl":
        return "sdxl"
    return None


def _finish(rec, ctx, im):
    rec = {k: v for k, v in rec.items() if v is not None}
    unknown = []
    if rec.get("model"):
        m = match(rec["model"], list(ctx["models"]) + list(ctx["unets"]))
        rec["model_found"] = bool(m)
        rec["model"] = m or base(rec["model"])
    for k, have in (("vae", ctx["vaes"]), ("clip", ctx["clips"])):
        if rec.get(k):
            m = match(rec[k], have)
            if m:
                rec[k] = m
            else:
                rec.pop(k)
    for x in rec.pop("_modules", []):               # Forge: text encoders and VAE without saying which is which
        c, v = match(x, ctx["clips"]), match(x, ctx["vaes"])
        if v and not rec.get("vae"):
            rec["vae"] = v
        elif c and not rec.get("clip"):
            rec["clip"] = c
    lo = []
    for x in rec.get("loras") or []:
        m = match(x["name"], ctx["loras"])
        lo.append({"name": m or base(x["name"]), "weight": round(float(x.get("weight", 1) or 0), 3), "found": bool(m)})
    rec["loras"] = lo
    fam = _family(rec, ctx)
    if fam:
        rec["family"], rec["family_label"] = fam, ctx["families"][fam]["label"]
    elif fam == "":
        rec["unsupported"] = True
    for k, have in (("sampler", ctx["samplers"]), ("scheduler", ctx["schedulers"])):
        v = rec.get(k)
        if v and have and v not in have:
            unknown.append(v)
            rec.pop(k)
    if unknown:
        rec["not_here"] = unknown
    if (rec.get("seed") or 0) > 2 ** 53:              # too long for the page to keep exactly: it would become another seed
        rec.pop("seed")
    if not rec.get("generation_size"):
        rec.pop("generation_size", None)
    rec["foreign"] = True
    rec.setdefault("picture_size", {"w": im.width, "h": im.height})
    ok = rec.get("positive") or rec.get("model") or rec.get("steps") or rec.get("seed") is not None
    return rec if ok else None


def _num(v, f=float):
    try:
        return f(float(v))
    except (TypeError, ValueError):
        return None


def _seed(v):
    try:
        return int(str(v))                  # (not through float: long seeds would change)
    except ValueError:
        return None


# ---- AUTOMATIC1111 / Forge / Forge Neo ---------------------------------------------------------------------------------
PARAM = re.compile(r'\s*(\w[\w \-/]+):\s*("(?:\\.|[^\\"])+"|[^,]*)(?:,|$)')
LORA = re.compile(r"<(?:lora|lyco):([^:<>]+)((?::[^:<>]*)*)>", re.I)
SAMPLERS = {
    "euler a": "euler_ancestral", "euler": "euler", "lms": "lms", "heun": "heun", "dpm2": "dpm_2", "dpm2 a": "dpm_2_ancestral",
    "dpm++ 2s a": "dpmpp_2s_ancestral", "dpm++ 2s a rf": "dpmpp_2s_ancestral", "flux realistic": "dpmpp_2s_ancestral", "dpm++ 2m": "dpmpp_2m",
    "dpm++ sde": "dpmpp_sde", "dpm++ 2m sde": "dpmpp_2m_sde", "dpm++ 2m sde heun": "dpmpp_2m_sde_heun", "dpm++ 3m sde": "dpmpp_3m_sde",
    "dpm fast": "dpm_fast", "dpm adaptive": "dpm_adaptive", "ddim": "ddim", "plms": "ipndm", "unipc": "uni_pc", "lcm": "lcm", "er sde": "er_sde",
    "res multistep": "res_multistep", "ddpm": "ddpm", "deis": "deis", "ipndm": "ipndm", "heunpp2": "heunpp2",
    "euler a cfg++": "euler_ancestral_cfg_pp", "euler cfg++": "euler_cfg_pp", "dpm++ 2m cfg++": "dpmpp_2m_cfg_pp", "dpm++ sde cfg++": "dpmpp_sde_cfg_pp",
    "sa solver": "sa_solver", "seeds 2": "seeds_2", "seeds 3": "seeds_3", "gradient estimation": "gradient_estimation"}
SCHEDULES = {"uniform": "normal", "karras": "karras", "exponential": "exponential", "polyexponential": "exponential", "sgm uniform": "sgm_uniform",
             "kl optimal": "kl_optimal", "simple": "simple", "normal": "normal", "ddim": "ddim_uniform", "ddim uniform": "ddim_uniform", "beta": "beta",
             "turbo": "sgm_uniform", "linear quadratic": "linear_quadratic", "bong tangent": "bong_tangent"}
OWN = {"dpm++ 2m": "karras", "dpm++ sde": "karras", "dpm2": "karras", "dpm2 a": "karras", "dpm++ 2s a": "karras", "dpm++ 2m sde": "exponential",
       "dpm++ 3m sde": "exponential", "ddim": "ddim_uniform"}           # "Automatic": what WebUI takes for these; "normal" for the rest


def webui_sampler(name, sched):
    """(sampler, scheduler) in ComfyUI's names. Older versions wrote both in one: "DPM++ 2M Karras"."""
    n, s = " ".join(str(name or "").split()).lower(), str(sched or "").strip().lower()
    if not s:
        m = re.search(r" (karras|exponential|polyexponential|sgm uniform|simple|beta|normal)$", n)
        if m:
            n, s = n[:m.start()], m.group(1)
    if not n:
        return None, None
    raw = n.replace("[forge] ", "")
    if re.fullmatch(r"[a-z0-9_]+", raw) and raw not in SAMPLERS:          # UnstableAI's own (and other ComfyUI fronts): names already right
        return raw, re.sub(r"\W+", "_", s) if s and s != "automatic" else None
    smp = SAMPLERS.get(raw) or re.sub(r"\W+", "_", raw.replace("++", "pp")).strip("_")
    if s in ("", "automatic", "none"):
        return smp, OWN.get(raw, "normal")
    return smp, SCHEDULES.get(s) or re.sub(r"\W+", "_", s)


def take_loras(text):
    """The prompt without its <lora:name:weight> tags, and those LoRAs (the first number is the picture model's weight)."""
    found = {}

    def one(m):
        w = 1.0
        for x in m.group(2).split(":")[1:]:
            x = x.split("=")[-1].split("@")[0]
            if _num(x) is not None:
                w = _num(x)
                break
        found[m.group(1).strip()] = w
        return ""
    out = LORA.sub(one, text or "")
    out = re.sub(r"[ \t]+,", ",", out)
    out = re.sub(r"(,\s*){2,}", ", ", out)
    out = re.sub(r"[ \t]+(?=\n|$)", "", re.sub(r"[ \t]{2,}", " ", out))
    return out.strip(" ,\t\r\n"), [{"name": k, "weight": v} for k, v in found.items()]


def split_infotext(text):
    lines = text.strip().split("\n")
    last = lines.pop()
    if len(PARAM.findall(last)) < 3:
        # a parameter may hold a line break (an ADetailer or wildcard prompt): the line that begins with Steps counts
        lines.append(last)
        k = next((i for i in range(len(lines) - 1, -1, -1) if re.match(r"\s*Steps: \d+", lines[i])), None)
        last = " ".join(lines[k:]) if k is not None else ""
        lines = lines[:k] if k is not None else lines
    pos, neg, cur = [], [], None
    for ln in lines:
        ln = ln.strip()
        if ln.startswith("Negative prompt:"):
            cur, ln = neg, ln[16:].strip()
        (cur if cur is not None else pos).append(ln)
    par = {}
    for k, v in PARAM.findall(last):
        v = v.strip()
        if v[:1] == '"' and v[-1:] == '"' and len(v) > 1:
            try:
                v = str(json.loads(v))
            except ValueError:
                v = v[1:-1]
        par.setdefault(k.strip(), v)
    return "\n".join(pos).strip(), "\n".join(neg).strip(), par


def _webui(text, ctx):
    if text.lstrip().startswith("{"):
        return None
    pos, neg, p = split_infotext(text)
    if not p and not neg:
        return None
    pos, loras = take_loras(pos)
    neg, _more = take_loras(neg)
    ver = (p.get("Version") or "").lower()
    src = ("Forge Neo" if ver.startswith("neo") else "Forge" if re.match(r"f\d", ver) or "forge" in ver or any(k.startswith("Module ") for k in p)
           else "UnstableAI" if re.fullmatch(r"[a-z0-9_]+", p.get("Sampler") or "") and "Schedule type" in p else "Stable Diffusion WebUI")
    smp, sch = webui_sampler(p.get("Sampler"), p.get("Schedule type"))
    size = re.match(r"(\d+)\s*x\s*(\d+)", p.get("Size") or "")
    skip = _num(p.get("Clip skip"), int)
    rec = {"source": src, "positive": pos, "negative": neg, "loras": loras, "steps": _num(p.get("Steps"), int), "cfg": _num(p.get("CFG scale")),
           "sampler": smp, "scheduler": sch, "seed": _seed(p.get("Seed")), "model": p.get("Model") or None,
           "vae": p.get("VAE") if (p.get("VAE") or "").lower() not in ("", "none", "automatic") else None, "clip_skip": skip if skip and skip > 1 else None,
           "generation_size": {"w": int(size[1]), "h": int(size[2])} if size else None,
           "denoise": _num(p.get("Denoising strength")) if not any(k.startswith("Hires") for k in p) else None,
           "_modules": [v for k, v in p.items() if re.fullmatch(r"Module \d+", k)]}
    if p.get("ADetailer model"):
        fp = take_loras(p.get("ADetailer prompt") or "")[0]
        rec["face"] = {"prompt": "" if "[PROMPT]" in fp else fp, "denoise": _num(p.get("ADetailer denoising strength"))}
    if re.search(r"\bBREAK\b|\[[^\[\]]+:[^\[\]]*\]", pos):
        rec["prompt_note"] = "BREAK and [a:b:0.5] do nothing special in ComfyUI: they are read as plain words."
    return rec


# ---- InvokeAI ------------------------------------------------------------------------------------------------------------
INVOKE = {"ddim": "ddim", "ddpm": "ddpm", "deis": "deis", "lms": "lms", "pndm": "ipndm", "heun": "heun", "euler": "euler", "euler_a": "euler_ancestral",
          "kdpm_2": "dpm_2", "kdpm_2_a": "dpm_2_ancestral", "dpmpp_2s": "dpmpp_2s_ancestral", "dpmpp_2m": "dpmpp_2m", "dpmpp_2m_sde": "dpmpp_2m_sde",
          "dpmpp_3m": "dpmpp_3m_sde", "dpmpp_sde": "dpmpp_sde", "er_sde": "er_sde", "unipc": "uni_pc", "lcm": "lcm", "tcd": "lcm"}
INVOKE_BASE = {"sd-1": "sd15", "sd-2": "sd2", "sd-3": "sd3", "sdxl": "sdxl", "sdxl-refiner": "sdxl", "flux": "flux", "flux2": "flux2_klein", "anima": "anima",
               "qwen-image-2-1": "qwen21", "krea-2": "krea2", "minimax-h3-image": "h3", "moss-image": "moss"}


def _name(m):
    if isinstance(m, dict):
        return m.get("name") or m.get("model_name") or (_name(m["model"]) if isinstance(m.get("model"), (dict, str)) else None)
    return m if isinstance(m, str) else None


def _invoke(d, ctx):
    if isinstance(d.get("image"), dict) and "prompt" in d["image"]:        # InvokeAI 2: another record
        return None
    pos, neg = d.get("positive_prompt") or "", d.get("negative_prompt") or ""
    for a in ("positive", "negative"):          # SDXL's style prompt, when it says something of its own
        st, main = (d.get(f"{a}_style_prompt") or "").strip(), pos if a == "positive" else neg
        if st and st != main.strip():
            both = f"{main}, {st}".strip(", ")
            pos, neg = (both, neg) if a == "positive" else (pos, both)
    sch = str(d.get("scheduler") or "")
    k = re.sub(r"_k$", "", sch)
    m = d.get("model") if isinstance(d.get("model"), dict) else {}
    b = m.get("base") or m.get("base_model")
    flow = b not in (None, "sd-1", "sd-2", "sdxl", "sdxl-refiner")
    cfg = d.get("cfg_scale")
    cfg = next((x for x in cfg if x), None) if isinstance(cfg, list) else cfg
    w, h = _num(d.get("width"), int), _num(d.get("height"), int)
    enc = next((_name(d[x]) for x in ("qwen3_encoder", "qwen3_vl_encoder", "minimax_h3_text_encoder_model", "mistral_encoder") if d.get(x)), None)
    skip = _num(d.get("clip_skip"), int)
    ver = str(d.get("app_version") or "")
    return {"source": "InvokeAI" + (f" {ver.split('.')[0]}" if ver[:1].isdigit() else ""), "positive": pos, "negative": neg,
            "loras": [{"name": _name(x.get("model") or x.get("lora") or x), "weight": x.get("weight", 1)} for x in d.get("loras") or [] if isinstance(x, dict) and _name(x.get("model") or x.get("lora") or x)],
            "steps": _num(d.get("steps"), int), "cfg": _num(cfg), "sampler": INVOKE.get(k, k) or None,
            "scheduler": None if not sch else "karras" if sch.endswith("_k") else "simple" if flow else "ddim_uniform" if k == "ddim" else "normal",
            "seed": _seed(d.get("seed")), "model": _name(d.get("minimax_h3_transformer_model")) or _name(d.get("model")), "vae": _name(d.get("vae")), "clip": enc,
            "clip_skip": skip + 1 if skip else None, "generation_size": {"w": w, "h": h} if w and h else None, "denoise": _num(d.get("strength")),
            "_base": INVOKE_BASE.get(b, "other") if b else None}


# ---- ComfyUI ---------------------------------------------------------------------------------------------------------------
def _comfy(g, ctx):
    g = {str(k): v for k, v in g.items() if isinstance(v, dict) and isinstance(v.get("inputs"), dict)}
    link = lambda v: isinstance(v, list) and len(v) == 2 and str(v[0]) in g  # noqa: E731
    cls = lambda n: str(g[n].get("class_type") or "")  # noqa: E731
    ins = lambda n: g[n]["inputs"]  # noqa: E731

    def value(v, want=(int, float, str), seen=()):
        """A plain value, or the one a linked node holds (a primitive, a seed node, joined texts)."""
        if not link(v):
            return v if isinstance(v, want) and not isinstance(v, bool) else None
        n = str(v[0])
        if n in seen or len(seen) > 30:
            return None
        i, seen = ins(n), seen + (n,)
        if want == (str,):
            parts = [value(i[k], want, seen) for k in i if re.match(r"(text|string|prompt|value)s?[_ ]?([a-z]|\d+)?$", k, re.I)]
            parts = [p for p in parts if isinstance(p, str) and p.strip()]
            sep = i.get("delimiter", i.get("separator")) if isinstance(i.get("delimiter", i.get("separator")), str) else ", "
            if parts:
                return sep.replace("\\n", "\n").join(dict.fromkeys(parts))
        for k in ("value", "seed", "noise_seed", "int", "float", "number", "text", "string", "sampler_name", "scheduler", "steps", "cfg"):
            if k in i:
                r = value(i[k], want, seen)
                if r is not None:
                    return r
        for x in i.values():
            if link(x):
                r = value(x, want, seen)
                if r is not None:
                    return r
        return None

    def cond(v, side, seen=()):
        """(text, node it stands in) behind a conditioning input; side: which of a node's two sides is followed."""
        if not link(v):
            return (v, None) if isinstance(v, str) else ("", None)
        n = str(v[0])
        if n in seen:
            return "", None
        i, seen = ins(n), seen + (n,)
        if "ZeroOut" in cls(n):
            return "", None
        if "positive" in i or "negative" in i:              # ControlNet, reference and loader nodes carry both
            side = ("positive", "negative")[v[1]] if v[1] in (0, 1) and link(i.get("positive")) else side
            if i.get(side) is not None:
                r = i[side]
                return (r, n) if isinstance(r, str) else cond(r, side, seen)
        for ks in (("text",), ("text_g", "text_l"), ("prompt",), ("t5xxl", "clip_l"), ("llama", "clip_l"), ("caption",)):
            got = [value(i[k], (str,)) for k in ks if k in i]
            got = [x for x in got if x is not None]
            if got:
                return ", ".join(dict.fromkeys(x for x in got if x.strip())) if ks[0] == "text_g" else got[0], n
        texts_, node = [], None
        for k, x in i.items():
            if link(x) and re.search(r"cond|regions?$", k, re.I):
                t, m = cond(x, side, seen)
                if t and t not in texts_:
                    texts_.append(t)
                node = node or m
        return ", ".join(texts_), node

    def chain(v, keys):
        """The nodes along one kind of link (model, clip, latent), nearest first."""
        out, todo = [], [v]
        while todo and len(out) < 200:
            x = todo.pop(0)
            if not link(x) or str(x[0]) in out:
                continue
            n = str(x[0])
            out.append(n)
            todo += [ins(n)[k] for k in ins(n) if link(ins(n)[k]) and re.search(keys, k, re.I)]
        return out

    # the sampler that made the picture: the one that starts from nothing, not a detail pass after it
    cands = []
    for n in g:
        i = ins(n)
        if "sampler" not in cls(n).lower() or not (("positive" in i and ("steps" in i or "sigmas" in i)) or "guider" in i):
            continue
        lat = chain(i.get("latent_image", i.get("latent", i.get("samples"))), r"latent|samples|pixels|image")
        empty = any(re.search(r"empty.*latent|emptyimage|latent.*empty", cls(x), re.I) for x in lat[:3])
        den = value(i.get("denoise", 1.0), (int, float))
        cands.append((-(den if den is not None else 1.0), not empty, len(lat), n))
    if not cands:
        # packs with a node of their own: whatever has a prompt and steps
        n = next((n for n in g if "steps" in ins(n) and ("positive" in ins(n) or "prompt" in ins(n))), None)
        if n is None:
            return None
        cands = [(0, False, 0, n)]
    n = min(cands)[3]
    i = dict(ins(n))
    guider, sig = i.get("guider"), i.get("sigmas")
    if link(guider):
        gi = ins(str(guider[0]))
        i.setdefault("positive", gi.get("positive", gi.get("conditioning", gi.get("cond1"))))
        for k in ("negative", "model", "cfg"):
            if k in gi:
                i[k] = gi[k]
        i.setdefault("cfg", gi.get("cfg_conds", 1.0))
    if link(sig):
        for x in chain(sig, r"sigmas"):
            for k in ("steps", "scheduler", "denoise"):
                if k in ins(x):
                    i.setdefault(k, ins(x)[k])
            if "scheduler" not in ins(x) and "steps" in ins(x):
                i.setdefault("scheduler", {"KarrasScheduler": "karras", "ExponentialScheduler": "exponential", "BetaSamplingScheduler": "beta"}.get(cls(x)))
    if link(i.get("noise")):
        i.setdefault("seed", ins(str(i["noise"][0])).get("noise_seed"))
    if link(i.get("sampler")):
        i.setdefault("sampler_name", ins(str(i["sampler"][0])).get("sampler_name"))
    i.setdefault("seed", i.get("noise_seed"))
    if "pipe" in i or "basic_pipe" in i:
        up = i.get("pipe", i.get("basic_pipe"))
        if link(up):
            for k, v in ins(str(up[0])).items():
                i.setdefault(k, v)
    pos, pn = cond(i["positive"] if i.get("positive") is not None else i.get("prompt"), "positive")
    neg, _nn = cond(i.get("negative"), "negative")

    loras, model, skip, clip, shift = [], None, None, None, None
    for x in chain(i.get("model") if link(i.get("model")) else guider, r"^(model|unet)|lora_stack|_pipe$|^pipe$"):
        xi = ins(x)
        if isinstance(xi.get("lora_name"), str) and xi["lora_name"] not in ("None", ""):
            loras.append((xi["lora_name"], value(xi.get("strength_model", xi.get("lora_model_strength", xi.get("strength", 1.0))), (int, float))))
        for k, v in xi.items():
            if isinstance(v, dict) and v.get("lora") and v.get("on", True):                      # Power Lora Loader
                loras.append((v["lora"], v.get("strength", 1.0)))
            m = re.fullmatch(r"lora_name_(\d+)|lora_(\d+)", k)
            if m and isinstance(v, str) and v not in ("None", "") and str(xi.get(f"switch_{m[1] or m[2]}", "On")) != "Off":
                j = m[1] or m[2]
                loras.append((v, next((xi[y] for y in (f"model_str_{j}", f"model_weight_{j}", f"strength_{j}", f"lora_wt_{j}") if isinstance(xi.get(y), (int, float))), 1.0)))
        if "shift" in xi and isinstance(xi["shift"], (int, float)) and "ModelSampling" in cls(x):
            shift = shift or xi["shift"]
        for k in ("ckpt_name", "unet_name", "model_name", "gguf_name"):
            if not model and k in xi:
                model = value(xi[k], (str,))
    if pn and "clip" in ins(pn):
        for x in chain(ins(pn)["clip"], r"clip"):
            xi = ins(x)
            if isinstance(xi.get("stop_at_clip_layer"), int):
                skip = -xi["stop_at_clip_layer"]
            for k in ("clip_name", "clip_name1"):
                if not clip and isinstance(xi.get(k), str):
                    clip = xi[k]
    vae = None
    for x in g:
        if "vaedecode" in cls(x).lower() and link(ins(x).get("vae")):
            v = ins(str(ins(x)["vae"][0]))
            vae = v.get("vae_name") if isinstance(v.get("vae_name"), str) else vae
    size = None
    for x in chain(i.get("latent_image", i.get("latent")), r"latent|samples"):
        w, h = (value(ins(x).get(k), (int,)) for k in ("width", "height"))
        if w and h:
            size = {"w": w, "h": h}
            break
    if not size:
        w, h = (value(i.get(k), (int,)) for k in ("width", "height"))
        size = {"w": w, "h": h} if w and h else None
    pos, tagged = take_loras(pos or "")
    neg = take_loras(neg or "")[0]
    seen, lo = set(), []
    for name, w in loras[::-1]:
        if name not in seen:
            seen.add(name)
            lo.append({"name": name, "weight": 1 if w is None else w})
    return {"source": "ComfyUI", "positive": pos, "negative": neg, "loras": lo + [x for x in tagged if x["name"] not in seen], "steps": value(i.get("steps"), (int,)),
            "cfg": value(i.get("cfg"), (int, float)), "sampler": value(i.get("sampler_name"), (str,)), "scheduler": value(i.get("scheduler"), (str,)),
            "seed": _seed(value(i.get("seed"), (int,))), "model": model, "vae": vae, "clip": clip, "clip_skip": skip if skip and skip > 1 else None, "shift": shift,
            "generation_size": size, "denoise": None}
