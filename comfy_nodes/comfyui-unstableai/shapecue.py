"""Shape hint for TripoSplat (image -> 3D gaussian splat).

TripoSplat has no text encoder: it only sees the picture (DINOv3 features + a Flux2 VAE latent). To tell it what
kind of volume the thing in the picture is, the description is turned into a picture it can read: the object's own
silhouette rendered as grey clay with the shading of the chosen volume (a dome for round things, a cylinder across
the stroke for tubes and rings, flat faces for boxes ...). The DINOv3 features of that clay picture are blended into
the real picture's features by the hint strength; the colours still come from the real picture (its VAE latent is
left alone).

Plain numpy + Pillow (no torch), so UnstableAI uses the same code for the live preview of the hint."""
import re

import numpy as np
from PIL import Image

# key -> (label, description shown in the UI)
SHAPES = {
    "round": ("Round / spherical", "a dome over the whole silhouette – heads, balls, fruit, helmets"),
    "tube": ("Tubular", "a cylinder across every stroke – pipes, bottles, limbs, ropes, horns"),
    "ring": ("Ring – facing you (vertical)", "a torus seen through its hole – wheels, donuts, hoops, rings held up"),
    "ring_flat": ("Ring – lying / around (horizontal)", "a band around an upright axis: the front arc turns away at both ends, "
                  "the back arc is its inside – headbands, crowns, bracelets, collars, a hoop on the floor"),
    "box": ("Cubic / boxy", "flat faces and straight edges – boxes, crates, buildings, furniture"),
    "soft_box": ("Rounded box (vehicle)", "a box with soft edges – cars, trucks, sofas, phones"),
    "flat": ("Flat", "a thin slab – cards, leaves, coins, signs, plates"),
    # subjects: what it is, not only how round - bodies made of limbs and a torso, each round in section
    "person": ("Person / human", "a body: every limb a cylinder, the torso and head fuller – people, realistic figures"),
    "character": ("Character (stylized)", "a puffy figurine body – anime / cartoon / chibi characters, mascots, toys, dolls"),
    "animal": ("Animal", "a body on legs: strong limb and neck cylinders, a solid barrel body – cats, dogs, horses, birds"),
    "creature": ("Creature / monster", "between a character and an animal – dragons, monsters, dinosaurs, aliens"),
}
GROUPS = {k: ("Subject" if k in ("person", "character", "animal", "creature") else "Volume") for k in SHAPES}
SHAPE_KEYS = list(SHAPES)

# words in the description -> shape. Three tiers: words about the shape itself ("cubic", "tubular") decide first,
# then object nouns ("car", "headband"), then vague words ("toy", "character") only when nothing else matched.
GEOMETRY = {
    "ring": ["ring-shaped", "ring shaped", "circular", "torus", "toroidal", "annular", "loop"],
    "tube": ["tubular", "tube", "cylinder", "cylindrical", "elongated", "rod-shaped", "long and thin"],
    "box": ["cubic", "cube", "boxy", "box-shaped", "cuboid", "rectangular", "square", "angular", "blocky", "prism"],
    "soft_box": ["rounded box", "rounded cube", "rounded rectangular", "pill-shaped"],
    "round": ["round", "spherical", "sphere", "ball-shaped", "rounded", "globular", "domed", "bulbous", "chubby", "puffy"],
    "flat": ["flat", "thin", "planar", "two-dimensional", "2d"],
}
KEYWORDS = {
    "ring_flat": ["headband", "head band", "hairband", "hair band", "bandana", "sweatband", "band", "bracelet", "bangle",
                  "crown", "tiara", "circlet", "wreath", "halo", "collar", "necklace", "choker", "belt", "armband",
                  "wristband", "anklet", "hat brim", "brim"],
    "ring": ["ring", "rings", "circle", "donut", "doughnut", "tyre", "tire", "wheel", "lifebuoy", "earring", "o-ring",
             "hoop", "wreath on a door"],
    "tube": ["pipe", "rod", "pole", "stick", "staff", "wand", "bottle", "can", "cup", "mug", "glass", "vase", "candle",
             "pillar", "column", "tower", "trunk", "log", "branch", "arm", "leg", "tail", "rope", "cable", "wire", "hose",
             "snake", "worm", "tentacle", "horn", "antler", "sword", "blade", "spear", "pen", "pencil", "brush",
             "finger", "bone", "sausage", "carrot", "banana", "lipstick", "flashlight", "torch", "rocket", "missile"],
    "soft_box": ["car", "cars", "vehicle", "truck", "van", "bus", "jeep", "suv", "taxi", "tank", "train", "tram",
                 "locomotive", "boat", "ship", "submarine", "sofa", "couch", "armchair", "bed", "pillow", "cushion",
                 "phone", "smartphone", "remote", "mouse", "toaster", "suitcase", "bag", "backpack", "handbag", "purse",
                 "shoe", "boot", "sneaker", "bread", "loaf", "camera", "speaker", "radio", "controller", "gamepad"],
    "box": ["box", "crate", "block", "brick", "building", "house", "skyscraper", "chest", "cabinet", "wardrobe",
            "drawer", "table", "desk", "fridge", "computer", "monitor", "tv", "television", "console", "book", "dice",
            "die", "container", "safe", "furniture", "robot", "cardboard", "package", "parcel", "gift"],
    "round": ["ball", "globe", "orb", "head", "face", "skull", "bust", "helmet", "apple", "orange", "peach", "fruit",
              "melon", "pumpkin", "tomato", "egg", "planet", "moon", "bubble", "blob", "dome", "bulb", "lamp",
              "balloon", "bowl", "pot", "slime", "jellyfish", "mushroom", "cake", "bun", "dumpling", "hat", "cap"],
    "person": ["person", "human", "humanoid", "people", "man", "woman", "men", "women", "girl", "boy", "guy", "lady",
               "gentleman", "child", "kid", "baby", "teen", "teenager", "adult", "soldier", "knight", "warrior",
               "wizard", "witch", "mage", "ninja", "samurai", "princess", "prince", "king", "queen", "nurse", "doctor",
               "athlete", "dancer", "astronaut", "pirate", "cowboy", "businessman", "businesswoman", "student",
               "police", "firefighter", "bride", "groom", "maid", "butler", "monk", "nun", "old man", "old woman",
               "full body", "full-body", "portrait figure", "realistic figure"],
    "character": ["character", "anime", "manga", "chibi", "cartoon", "mascot", "vtuber", "oc", "hero", "heroine",
                  "villain", "game character", "stylized", "stylised", "funko", "nendoroid", "figurine", "action figure",
                  "plush", "plushie", "stuffed", "teddy", "teddy bear", "doll", "puppet", "elf", "fairy", "angel",
                  "superhero", "magical girl", "catgirl", "cat girl", "furry"],
    "animal": ["animal", "cat", "kitten", "dog", "puppy", "horse", "pony", "cow", "bull", "deer", "fox", "wolf", "lion",
               "tiger", "leopard", "cheetah", "bear", "panda", "elephant", "giraffe", "zebra", "pig", "sheep", "goat",
               "rabbit", "bunny", "hamster", "squirrel", "rat", "bird", "eagle", "owl", "parrot", "chicken", "chick",
               "duck", "penguin", "swan", "fish", "dolphin", "shark", "whale", "lizard", "turtle", "crocodile",
               "frog", "insect", "spider", "bee", "butterfly", "pet", "camel", "kangaroo", "monkey", "gorilla", "otter"],
    "creature": ["creature", "monster", "dragon", "dinosaur", "t-rex", "alien", "demon", "beast", "golem", "kaiju",
                 "goblin", "orc", "troll", "werewolf", "griffin", "unicorn", "phoenix", "hydra", "zombie", "mutant"],
    "flat": ["card", "sheet", "paper", "leaf", "petal", "plate", "coin", "medal", "shield", "sign", "poster", "badge",
             "flag", "ticket", "photo", "painting", "panel", "tile", "board", "plank", "feather", "wing", "fan",
             "blanket", "towel", "page", "letter", "envelope", "sticker", "logo", "emblem", "disc", "disk", "cookie"],
}
VAGUE = {"character": ["figure", "toy", "statue", "sculpture", "model"], "person": ["body", "someone", "somebody"]}
# a person / animal / creature drawn stylized fills out like a figurine
_STYLIZED = (r"\b(anime|manga|chibi|cartoon|cartoony|toon|stylized|stylised|plush|plushie|stuffed|toy|figurine|"
             r"action figure|funko|nendoroid|mascot|doll|kawaii|vtuber|3d character|game character|clay)\b")
# which way a ring lies, when the description says so
_FLAT = r"\b(horizontal|horizontally|lying|laid|flat on|on the (floor|ground|table)|around|wrapped|worn|wearing|on (her|his|the|a) head|top view|from above)\b"
_UPRIGHT = r"\b(vertical|vertically|upright|standing|facing|front view|held up|hanging|on a wall|on the wall|on a door)\b"
ALIASES = {"auto": None, "sphere": "round", "spherical": "round", "cylinder": "tube", "tubular": "tube",
           "circular": "ring", "torus": "ring", "ring_flat": "ring_flat", "horizontal": "ring_flat", "cube": "box", "cubic": "box", "car": "soft_box", "vehicle": "soft_box",
           "rounded_box": "soft_box", "card": "flat"}
# the head noun comes before these ("a toy car with a big spoiler", "girl holding a ball")
_CUT = r"\b(with|holding|wearing|on|in|under|over|behind|beside|near|next to|and|carrying|riding|inside)\b"


def _find(text, table):
    """(position, phrase, key) of every phrase of the table found in the text."""
    out = []
    for key, words in table.items():
        for w in words:
            for m in re.finditer(r"(?<![a-z0-9])" + re.escape(w) + r"(?![a-z0-9])", text):
                out.append((m.start(), w, key))
    return out


def resolve(description="", shape="auto"):
    """The shape to use: an explicit shape, else the description's words (see GEOMETRY / KEYWORDS / VAGUE).
    Returns (key or None, the word that decided it or '')."""
    s = (shape or "auto").strip().lower().split(" ")[0]
    s = ALIASES.get(s, s)
    if s in SHAPES:
        return s, ""
    text = " " + re.sub(r"[^a-z0-9\-]+", " ", (description or "").lower()) + " "
    m = re.search(_CUT, text)
    head = text[:m.start()] if m and m.start() > 2 else text
    for part in (head, text):                          # the head phrase first, the rest only when it says nothing
        for table in (GEOMETRY, KEYWORDS, VAGUE):
            hits = _find(part, table)
            if hits:
                # geometry words: the first one; nouns: the last one of the head phrase ("toy car" -> car)
                pos, w, key = min(hits) if table is GEOMETRY else max(hits, key=lambda h: (h[0], len(h[1])))
                if key in ("person", "animal", "creature") and re.search(_STYLIZED, head):
                    key = "character"                     # "anime girl", "chibi knight", "plush bear"
                if key in ("ring", "ring_flat"):          # the description may say which way it lies
                    if re.search(_UPRIGHT, text):
                        key = "ring"
                    elif re.search(_FLAT, text):
                        key = "ring_flat"
                return key, w
    return None, ""


# ---------------------------------------------------------------------------------------------------------------
def _distance_inside(fg):
    """Euclidean distance (px) from every foreground pixel to the nearest background pixel; the frame counts as
    background. Brute force against the boundary pixels only (fine at the working size)."""
    H, W = fg.shape
    pad = np.zeros((H + 2, W + 2), bool)
    pad[1:-1, 1:-1] = fg
    bg = ~pad
    # background pixels that touch the foreground (4-neighbourhood)
    near = np.zeros_like(bg)
    near[1:-1, 1:-1] = pad[:-2, 1:-1] | pad[2:, 1:-1] | pad[1:-1, :-2] | pad[1:-1, 2:]
    by, bx = np.nonzero(bg & near)
    d = np.zeros((H, W), np.float32)
    fy, fx = np.nonzero(fg)
    if not len(fy) or not len(by):
        return d
    by = by.astype(np.float32) - 1
    bx = bx.astype(np.float32) - 1
    out = np.empty(len(fy), np.float32)
    step = max(256, 4_000_000 // max(1, len(by)))
    for i in range(0, len(fy), step):
        y = fy[i:i + step, None].astype(np.float32)
        x = fx[i:i + step, None].astype(np.float32)
        out[i:i + step] = np.sqrt(((y - by[None]) ** 2 + (x - bx[None]) ** 2).min(axis=1))
    d[fy, fx] = out - 0.5
    return np.maximum(d, 0.5) * fg


def _max_filter(a, r):
    """Square max filter of radius r (window 2r+1)."""
    if r <= 0:
        return a
    from numpy.lib.stride_tricks import sliding_window_view as sw
    p = np.pad(a, r, mode="constant", constant_values=0)
    p = sw(p, 2 * r + 1, axis=0).max(axis=-1)
    return sw(p, 2 * r + 1, axis=1).max(axis=-1)


def _local_thickness(d):
    """Half-width of the stroke each pixel belongs to: the largest inscribed disc that covers it (approximately)."""
    D = float(d.max())
    L = d.copy()
    r = 1
    while r <= max(2.0, D):
        M = _max_filter(d, r)
        ok = M >= 1.42 * r                     # the disc of the window's deepest pixel reaches this one
        L = np.where(ok & (M > L), M, L)
        r *= 2
    return np.maximum(L, 1e-3)


def _blur(a, n=1):
    for _ in range(n):
        p = np.pad(a, 1, mode="edge")
        a = (p[:-2, 1:-1] + p[2:, 1:-1] + p[1:-1, :-2] + p[1:-1, 2:] + 2 * p[1:-1, 1:-1]) / 6.0
    return a


def _inflate(d, fg, L=None, iters=200):
    """sqrt(2u) with laplace(u) = -1 inside, u = 0 outside: across a strip of half-width a this is exactly a cylinder
    (sqrt(a^2 - x^2)); on a disc it is a dome. So limbs come out round and thin, a torso or head full - without
    finding the parts first. Started from the strip solution with each pixel's local half-width L."""
    if L is None:
        L = _local_thickness(d)
    u = d * np.maximum(2 * L - d, 0) / 2.0
    f = fg.astype(np.float32)
    for _ in range(iters):
        p = np.pad(u, 1)
        u = (p[:-2, 1:-1] + p[2:, 1:-1] + p[1:-1, :-2] + p[1:-1, 2:] + 1.0) * 0.25 * f
    return np.sqrt(np.maximum(2 * u, 0)) * fg


# subjects: (inflation share, tube share, depth): how a body of that kind fills out
SUBJECTS = {"person": (0.75, 0.25, 1.0), "character": (1.0, 0.0, 1.25), "animal": (0.6, 0.4, 1.0), "creature": (0.85, 0.15, 1.1)}


def height(fg, shape):
    d = _blur(_distance_inside(fg), 3) * fg       # smoother than the raw distance (no streaks along the medial axis)
    D = max(1.0, float(d.max()))
    if shape in SUBJECTS:
        a, b, depth = SUBJECTS[shape]
        L = _local_thickness(d)
        t = np.clip(d / L, 0, 1)
        h = depth * (a * _inflate(d, fg, L) + b * L * np.sqrt(1 - (1 - t) ** 2))
    elif shape == "round":
        # Poisson dome: solve laplace(u) = -1 inside, u = 0 outside; on a disc sqrt(u) is exactly a hemisphere, and
        # unlike the distance field it has no creases along the middle of the shape
        u = d * np.maximum(2 * D - d, 0) / 4.0           # a close first guess, then Jacobi sweeps
        f = fg.astype(np.float32)
        for _ in range(160):
            p = np.pad(u, 1)
            u = (p[:-2, 1:-1] + p[2:, 1:-1] + p[1:-1, :-2] + p[1:-1, 2:] + 1.0) * 0.25 * f
        h = D * np.sqrt(np.clip(u / max(1e-6, float(u.max())), 0, 1))
    elif shape in ("tube", "ring"):
        L = _local_thickness(d)
        t = np.clip(d / L, 0, 1)
        h = L * np.sqrt(1 - (1 - t) ** 2)
    elif shape == "box":
        h = np.minimum(d, 0.35 * D)
    elif shape == "soft_box":
        e = 0.45 * D
        t = np.clip(d / e, 0, 1)
        h = e * (1 - (1 - t) ** 4) ** 0.25
    else:  # flat
        h = np.minimum(d, 0.05 * D + 1.5)
    return _blur(h * fg, 2) * fg


def _band_normals(fg):
    """A ring lying / wrapped around an upright axis, seen from the front (a little from above): every column of the
    silhouette is one angle around the axis. The lowest run of pixels in a column is the front arc (outside of the
    band, facing out); runs above it are the back arc, where the inside of the band shows (facing the other way).
    Returns (normals, darkening)."""
    H, W = fg.shape
    xs = np.nonzero(fg.any(axis=0))[0]
    n = np.zeros((H, W, 3), np.float32)
    dim = np.ones((H, W), np.float32)
    if not len(xs):
        return n, dim
    cx, rx = (xs.min() + xs.max()) / 2.0, max(1.0, (xs.max() - xs.min()) / 2.0)
    d = _blur(_distance_inside(fg), 2) * fg
    # columns that cross the hole (two runs or more): the far arc fades in toward the middle of the hole, so there is
    # no seam where the hole ends
    runs = (np.diff(fg.astype(np.int8), axis=0) == 1).sum(axis=0) + fg[0].astype(int)
    hx = np.nonzero(runs >= 2)[0]
    hcx, hr = ((hx.min() + hx.max()) / 2.0, max(1.0, (hx.max() - hx.min()) / 2.0)) if len(hx) else (cx, 1.0)
    for x in xs:
        col = fg[:, x]
        ys = np.nonzero(col)[0]
        u = float(np.clip((x - cx) / rx, -0.999, 0.999))
        nz = np.sqrt(1 - u * u)
        # runs of the column, bottom one = front
        brk = np.nonzero(np.diff(ys) > 1)[0]
        starts, ends = np.r_[ys[0], ys[brk + 1]], np.r_[ys[brk], ys[-1]]
        for k, (a, b) in enumerate(zip(starts, ends)):
            front = k == len(starts) - 1
            sl = slice(a, b + 1)
            # across the band's own height: a little rounding at its top and bottom edges
            t = np.clip(d[sl, x] / max(1.0, float(d[sl, x].max())), 0, 1)
            ny = np.where(np.arange(a, b + 1) < (a + b) / 2, -1.0, 1.0) * (1 - t) * 0.6
            g = 0.0 if front else float(np.clip((hr - abs(x - hcx)) / (0.35 * hr), 0, 1)) ** 2
            vx = u * (1 - g) + (-u * 0.8) * g
            v = np.stack([np.full_like(ny, vx), ny, np.full_like(ny, nz)], -1)
            n[sl, x] = v / np.linalg.norm(v, axis=-1, keepdims=True)
            dim[sl, x] = 1 - 0.28 * g                   # the inside of the far side is in shade
    # soften the seams where the far arc meets the near one (at both ends)
    f = fg.astype(np.float32)
    k = max(2, int(rx / 12))
    for _ in range(k):
        for c in range(3):
            n[..., c] = _blur(n[..., c], 1) * f
        dim = _blur(dim * f + (1 - f), 1)
    n /= np.maximum(np.linalg.norm(n, axis=-1, keepdims=True), 1e-6)
    return n, dim


def shade(h, fg, normals=None, dim=None):
    """Grey clay shading of a height field (light from the upper left, front)."""
    if normals is not None:
        n = normals
    else:
        gy, gx = np.gradient(h)
        n = np.stack([-gx, -gy, np.ones_like(h)], -1)
        n /= np.linalg.norm(n, axis=-1, keepdims=True)
    light = np.array([-0.45, -0.55, 0.70], np.float32)
    light /= np.linalg.norm(light)
    half = light + np.array([0, 0, 1], np.float32)
    half /= np.linalg.norm(half)
    diff = np.clip(n @ light, 0, 1)
    spec = np.clip(n @ half, 0, 1) ** 28
    v = 0.14 + 0.72 * diff + 0.22 * spec
    if dim is not None:
        v = v * dim
    return np.clip(v, 0, 1) * fg


def cue(alpha, shape, work=224):
    """alpha: (H, W) float 0..1 (the object's mask). Returns (H, W, 3) float 0..1: the silhouette as grey clay."""
    alpha = np.clip(np.asarray(alpha, np.float32), 0, 1)
    H, W = alpha.shape
    if shape not in SHAPES or alpha.max() < 0.5:
        return np.zeros((H, W, 3), np.float32)
    ys, xs = np.nonzero(alpha >= 0.5)
    y0, y1, x0, x1 = ys.min(), ys.max() + 1, xs.min(), xs.max() + 1
    m = 2
    y0, x0 = max(0, y0 - m), max(0, x0 - m)
    y1, x1 = min(H, y1 + m), min(W, x1 + m)
    crop = alpha[y0:y1, x0:x1]
    ch, cw = crop.shape
    k = min(1.0, work / max(ch, cw))
    sw_, sh_ = max(4, round(cw * k)), max(4, round(ch * k))
    small = np.asarray(Image.fromarray((crop * 255).astype(np.uint8)).resize((sw_, sh_), Image.BILINEAR), np.float32) / 255
    fg = small >= 0.5
    if shape == "ring_flat":
        nrm, dim = _band_normals(fg)
        v = shade(None, fg, nrm, dim)
    else:
        v = shade(height(fg, shape), fg)
    big = np.asarray(Image.fromarray((v * 255).astype(np.uint8)).resize((cw, ch), Image.BICUBIC), np.float32) / 255
    out = np.zeros((H, W), np.float32)
    out[y0:y1, x0:x1] = big
    out *= alpha
    # a faintly warm grey, like modelling clay
    return np.stack([out * 1.0, out * 0.97, out * 0.93], -1)
