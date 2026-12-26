"""Prompt boxes: "this goes here" hints drawn on the canvas.

Each box arrives as {"text": ..., "box": [x0, y0, x1, y1]} in 0..1 of the generated picture (the canvas already
cropped it to the bounding box). Krea 2 reads them as its JSON layout caption (Ideogram-style: a high-level
description, a background and elements with a bbox on a 0-1000 grid), which its Qwen3-VL text encoder understands
zero-shot - placement is approximate. Other models get one plain sentence per box appended to the prompt.
"""
import json

LAYOUT_TAIL = ("\n\nThe JSON above is a layout description of one photograph or illustration: draw the scene it "
               "describes, with each element inside its bbox. Do not draw the JSON, its brackets, keys or numbers "
               "as text.")


def clean(boxes):
    """Valid boxes only, clamped to 0..1, at most 16."""
    out = []
    for b in boxes or []:
        try:
            text = str(b.get("text") or "").strip()
            x0, y0, x1, y1 = (min(1.0, max(0.0, float(v))) for v in b.get("box"))
        except (TypeError, ValueError, AttributeError):
            continue
        if text and x1 - x0 > 0.003 and y1 - y0 > 0.003:
            out.append({"text": text, "box": [round(x0, 4), round(y0, 4), round(x1, 4), round(y1, 4)]})
    return out[:16]


def position_words(box):
    """'in the top left of the image, occupying a small area'"""
    x0, y0, x1, y1 = box
    cx, cy, area = (x0 + x1) / 2, (y0 + y1) / 2, (x1 - x0) * (y1 - y0)
    col = "left" if cx < 1 / 3 else "right" if cx >= 2 / 3 else ""
    row = "top" if cy < 1 / 3 else "bottom" if cy >= 2 / 3 else ""
    if row and col:
        where = f"in the {row} {col} of the image"
    elif row or col:
        where = f"in the {row or col} part of the image" if row else f"on the {col} side of the image"
    else:
        where = "in the centre of the image"
    size = "a small area" if area < 0.1 else "a medium area" if area < 0.35 else "a large area" if area < 0.75 else "most of the image"
    return f"{where}, occupying {size}"


def krea2_prompt(prompt, boxes, background="", order="yx"):
    """Krea 2's JSON layout caption: the prompt is the high-level description, each box an element."""
    prompt = (prompt or "").strip()
    elements = []
    for b in boxes:
        x0, y0, x1, y1 = (int(round(v * 1000)) for v in b["box"])
        bbox = [x0, y0, x1, y1] if order == "xy" else [y0, x0, y1, x1]
        desc = b["text"].rstrip(" .")
        elements.append({"type": "obj", "bbox": bbox, "desc": f"{desc}, {position_words(b['box'])}."})
    caption = {
        "high_level_description": prompt or "; ".join(b["text"] for b in boxes),
        "compositional_deconstruction": {
            "background": (background or "").strip() or prompt or "a fitting background for the scene",
            "elements": elements,
        },
    }
    return json.dumps(caption, ensure_ascii=False) + LAYOUT_TAIL


def sentence_prompt(prompt, boxes):
    """Other models: 'prompt. Placement: in the top left of the image: a woman ...; ...'"""
    parts = [f"{position_words(b['box']).split(',')[0]}: {b['text'].rstrip(' .')}" for b in boxes]
    prompt = (prompt or "").strip().rstrip(",")
    return (prompt + (". " if prompt and not prompt.endswith(".") else " " if prompt else "")
            + "Placement – " + "; ".join(parts) + ".")


def apply(fam, prompt, boxes, settings):
    """The prompt with the boxes in it (unchanged when there are none)."""
    if not boxes:
        return prompt
    if (fam.get("features") or {}).get("layout_boxes"):
        order = "xy" if settings.get("krea2_box_order") == "xy" else "yx"
        return krea2_prompt(prompt, boxes, settings.get("krea2_layout_bg") or "", order)
    return sentence_prompt(prompt, boxes)
