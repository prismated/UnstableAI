"""What is in a picture, as a list to pick from (Select tool › By text › List subjects): a vision model names every
subject with its colour, as JSON; the names picked are what SAM 3 is asked to find.

{"subjects": [{"name": "gloves", "color": "black", "of": "woman", "group": "clothing"}, ...]}"""
import json
import re

GROUPS = ["people", "body", "clothing", "accessories", "objects", "background"]
MOST = 48
TOKENS = 1800
SYSTEM = "You list what is visible in a picture so that each thing can be selected by its name. You answer with one JSON object and nothing else."
ASK = f"""List every separate thing you can see in this picture that somebody could want to select.

Go through these groups in order and leave out what is not there:
- people: persons and animals, each kind once
- body: hair, face, eyes, lips, hands, skin, tail, wings and so on
- clothing: every single piece of apparel, also shoes, gloves, socks, hats
- accessories: jewellery, glasses, bags, belts, ribbons, weapons, anything carried
- objects: vehicles, furniture, plants, food, signs, tools, anything else in front
- background: sky, wall, floor, ground, trees, buildings, water and so on

Rules:
- "name": the plain everyday word for it, one to three words, without its colour.
- "color": its main colour as it looks in the picture, one or two plain words. Empty if it has no clear colour.
- "of": whose or what it belongs to, or empty.
- "group": one of {", ".join(GROUPS)}.
- Only what is really visible. Do not guess, do not explain, no thing twice, at most 40 things.

Format: {{"subjects": [{{"name": "...", "color": "...", "of": "...", "group": "..."}}]}}"""
_text = {"type": "string"}
SCHEMA = {"type": "object", "required": ["subjects"], "properties": {"subjects": {"type": "array", "maxItems": MOST, "items": {
    "type": "object", "required": ["name", "color", "of", "group"],
    "properties": {"name": _text, "color": _text, "of": _text, "group": {"type": "string", "enum": GROUPS}}}}}}
_NO_COLOR = re.compile(r"^(none|no|n/?a|unknown|unclear|various|mixed|multi-?colou?red|colou?rful|transparent|clear|natural|not visible|-+|\.+)$", re.I)
_ENTRY = re.compile(r"\{[^{}]*\}")


def _plain(v, most):
    """A word or a few: lower case, without the signs that mean something in SAM 3's text (commas, colons, brackets)."""
    v = re.sub(r"[\s_]+", " ", re.sub(r"[^\w\s'&/-]", " ", str(v or ""))).strip(" -/&'").lower()
    return " ".join(v.split()[:most])


def parse(text):
    """The entries of the model's answer. Read one by one, so an answer that was cut off or has one bad entry still counts."""
    out, seen = [], set()
    for m in _ENTRY.finditer(text or ""):
        try:
            e = json.loads(m.group(0))
        except ValueError:
            try:
                e = json.loads(re.sub(r",\s*}", "}", m.group(0).replace("'", '"')))
            except ValueError:
                continue
        name = _plain(e.get("name"), 4)
        if not name or name in ("...", "none", "unknown"):
            continue
        color = "" if _NO_COLOR.match(str(e.get("color") or "").strip()) else _plain(e.get("color"), 3)
        if color and re.search(rf"\b{re.escape(color)}\b", name):
            name = _plain(re.sub(rf"\b{re.escape(color)}\b", " ", name), 4) or name
            color = "" if color == name else color
        key = f"{color} {name}".strip()
        if key in seen:
            continue
        seen.add(key)
        group = str(e.get("group") or "").lower()
        out.append({"name": name, "color": color, "of": _plain(e.get("of"), 3), "group": group if group in GROUPS else "objects"})
        if len(out) >= MOST:
            break
    return sorted(out, key=lambda e: GROUPS.index(e["group"]))


def complete(text):
    """True once the answer can end: the object is closed, or the model goes round in circles."""
    from .dream_brief import json_done
    if json_done(text):
        return True
    names = [re.sub(r"\s+", "", m.group(0)).lower() for m in _ENTRY.finditer(text or "")]
    return len(names) >= MOST or (len(names) > 6 and len(names) - len(set(names)) >= 5)
