"""Unstable-chan (EXPERIMENTAL): a map of UnstableAI's interface - every menu item, panel, control and dialog,
where it is and what it does - so she can answer "how do I ... / where is ..." with the right place.

It reads web/index.html (panels, sections, buttons, fields and their tooltips) and the menus the scripts build
(layer, canvas, tab and gallery right-click menus, Model Manager, Queue Manager). The map is rebuilt whenever
those files change and cached in mascot_llm/data/mascot_ui_index.txt.

Run on its own to see the map:   python -m app.mascot_uiscan
Part of the mascot: delete it together with app/mascot.py.
"""
import re
from html.parser import HTMLParser

from . import config

WEB = config.ROOT / "web"
CACHE = config.CFG_DIR / "mascot_llm" / "data" / "mascot_ui_index.txt"
MODE_NAMES = {"canvas": "Canvas tab", "generate": "Generate tab", "upscale": "Upscale tab", "restore": "Restoration tab",
              "workflow": "Workflow tab"}
# scripts whose menus are built in code: where those menus show up
JS_MENUS = {
    "layerops.js": "right-click a layer (layer list) or the canvas",
    "tabs.js": "right-click a tab",
    "gallery.js": "Generate tab › right-click an image in the gallery",
    "manager.js": "File › Model Manager",
    "queue.js": "File › Queue Manager",
    "files.js": "File / Edit menu",
    "canvas.js": "Canvas",
    "upscale.js": "Upscale / Restoration tab",
}
# how each dialog is opened (the map then says "File › Preferences… › ..." instead of "dialog Preferences")
DIALOG_OPEN = {"Preferences": "File › Preferences…", "Settings": "File › Settings…", "Queue Manager": "File › Queue Manager",
               "Open project": "File › Open project…", "Save project": "File › Save project as…",
               "Save model set": "left panel › Model › Save…", "Quit UnstableAI?": "closing the window"}
NOISE = {"panning", "edit", "file", "close", "cancel", "ok", "apply"}
VOID = {"input", "img", "br", "hr", "meta", "link", "source", "wbr", "col", "area", "base", "embed", "track"}


def _clean(t, n=160):
    t = re.sub(r"\s+", " ", (t or "")).strip(" ·:–-")
    return t if len(t) <= n else t[: n - 1].rstrip() + "…"


class _Scan(HTMLParser):
    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.stack = []          # [tag, attrs, context-name or None]
        self.out = []
        self.cap = None          # element whose text is being collected: [kind, attrs, parts, where, modes]
        self.skip = 0            # inside select / textarea / script / style: no text

    # where we are: dialog title, menu, panel (summary), sub-heading
    def _where(self):
        names = [c for _t, _a, c in self.stack if c]
        return " › ".join(names[-3:])

    def _modes(self):
        for _t, a, _c in reversed(self.stack):
            if a.get("data-modes"):
                return a["data-modes"]
        return ""

    def handle_starttag(self, tag, attrs):
        a = {k: (v or "") for k, v in attrs}
        ctx = None
        i = a.get("id", "")
        if i == "fileMenu":
            ctx = "File menu"
        elif i == "editMenu":
            ctx = "Edit menu"
        elif i == "toolbar":
            ctx = "Canvas toolbar (left of the canvas)"
        elif i == "left":
            ctx = "left panel"
        elif i == "right":
            ctx = "right panel"
        elif tag == "dialog":
            ctx = "dialog"
        if tag not in VOID:
            self.stack.append([tag, a, ctx])
        if tag in ("select", "textarea", "script", "style"):
            self.skip += 1
        if self.cap is None and tag in ("summary", "h3", "button", "label") or (
                self.cap is None and tag == "div" and "subhead" in a.get("class", "")):
            self.cap = [tag, a, [], self._where(), self._modes()]
        if self.cap is not None and tag in ("input", "select", "textarea") and a.get("title") and not self.cap[1].get("title"):
            self.cap[1]["title"] = a["title"]
        if tag in VOID and self.cap is not None and self.cap[0] == tag:
            self._finish()

    def handle_endtag(self, tag):
        if tag in ("select", "textarea", "script", "style"):
            self.skip = max(0, self.skip - 1)
        if self.cap is not None and self.cap[0] == tag:
            self._finish()
        while self.stack:
            t = self.stack.pop()
            if t[0] == tag:
                break

    def handle_data(self, data):
        if self.cap is not None and not self.skip:
            self.cap[2].append(data)

    def _finish(self):
        kind, a, parts, where, modes = self.cap
        self.cap = None
        text = _clean("".join(parts), 70)
        tip = _clean(a.get("title", ""))
        if kind in ("summary", "h3") or kind == "div":
            if text:
                # this heading names the section the following controls are in
                for e in reversed(self.stack):
                    if kind == "summary" and e[0] == "details" or kind == "h3" and e[0] == "dialog":
                        e[2] = ("panel " if kind == "summary" else "dialog ") + f"“{text}”"
                        break
            if kind == "div" and text:
                self.out.append((where, f"section “{text}”", tip, modes))
            return
        if not text and not tip:
            return
        name = text or tip.split(".")[0]
        if a.get("data-tool"):
            name = f"{name or a['data-tool']} tool"
        self.out.append((where, name, tip if tip != name else "", modes))


def _scan_html():
    p = _Scan()
    p.feed((WEB / "index.html").read_text(encoding="utf-8", errors="replace"))
    return p.out


_JS_ITEM = re.compile(r"""label:\s*(['"`])(.+?)\1(?:[^{}]{0,200}?title:\s*(['"`])(.+?)\3)?""")
_JS_ADD = re.compile(r"""\badd\(\s*(['"`])(.+?)\1""")
_JS_BTN = re.compile(r"""el\('button',\s*\{[^}]*?title:\s*(['"`])(.+?)\1[^}]*\}[^)]*?,\s*(['"`])(.+?)\3\)""")


def _scan_js():
    out = []
    for f, where in JS_MENUS.items():
        path = WEB / "js" / f
        if not path.is_file():
            continue
        src = path.read_text(encoding="utf-8", errors="replace")
        for m in _JS_ITEM.finditer(src):
            name = re.sub(r"\$\{[^}]*\}", "", m.group(2)).strip()
            if name and len(name) < 70:
                out.append((where, _clean(name, 70), _clean(m.group(4) or ""), ""))
        for m in _JS_ADD.finditer(src):
            out.append((where, _clean(m.group(2), 70), "", ""))
        for m in _JS_BTN.finditer(src):
            out.append((where, _clean(m.group(4), 70), _clean(m.group(2)), ""))
    return out


def build():
    seen, lines = set(), []
    for where, name, tip, modes in _scan_html() + _scan_js():
        name = re.sub(r"\s*[▾▸…]+\s*$", "", name).strip()
        if not name or name in ("×", "+", "−", "-", "?"):
            continue
        if name.lower() in NOISE:
            continue
        place = where or "top bar"
        for dn, how in DIALOG_OPEN.items():
            place = place.replace(f"dialog “{dn}”", f"{how} (dialog)")
        if modes:
            tabs = " / ".join(MODE_NAMES.get(m, m) for m in modes.split())
            place = f"{tabs} · {place}" if tabs else place
        key = (place, name.lower())
        if key in seen:
            continue
        seen.add(key)
        lines.append(f"{place} › {name}" + (f" — {tip}" if tip else ""))
    return lines


def index():
    """The map as a list of lines (cached; rebuilt when the interface files change)."""
    files = [WEB / "index.html"] + [WEB / "js" / f for f in JS_MENUS]
    stamp = str(max((f.stat().st_mtime for f in files if f.is_file()), default=0))
    try:
        if CACHE.is_file():
            head, _, body = CACHE.read_text(encoding="utf-8").partition("\n")
            if head == "#" + stamp:
                return body.splitlines()
    except OSError:
        pass
    lines = build()
    try:
        CACHE.parent.mkdir(parents=True, exist_ok=True)
        CACHE.write_text("#" + stamp + "\n" + "\n".join(lines), encoding="utf-8")
    except OSError:
        pass
    return lines


_STOP = set("a an the to do i you how can is it in on of for my me where what with and or this that be are does "
            "make get use set add want find there any some".split())


def _words(t):
    return {w.rstrip("s") for w in re.findall(r"[a-z0-9]{2,}", (t or "").lower()) if w not in _STOP}


def lookup(question, k=8):
    """The lines of the map that best match a question ("how do I upscale?", "where is the seed?")."""
    q = _words(question)
    if not q:
        return []
    scored = []
    for ln in index():
        w = _words(ln)
        hit = len(q & w)
        if hit:
            name = ln.split(" › ")[-1].split(" — ")[0]
            scored.append((hit * 2 + len(q & _words(name)) * 3 - len(ln) / 400, ln))
    scored.sort(key=lambda x: -x[0])
    return [ln for _s, ln in scored[:k]]


if __name__ == "__main__":
    import sys
    for ln in (lookup(" ".join(sys.argv[1:])) if len(sys.argv) > 1 else build()):
        print(ln)
