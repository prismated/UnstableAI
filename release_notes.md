# UnstableAI 0.2 – release notes

Changes since 0.1 hotfix 1.

## In short

Pick a word, and the object is selected: a vision model finds what is in your picture, SAM 3 cuts it out. Around that, the canvas has become a layer editor: selections, transforms, text, masks and adjustments, all without losing the original picture. The Upscale and Restoration tabs work without a prompt too, references give more control, and any part of the canvas can be copied or saved.

---

## New

### Select things by name

No tracing outlines and no guessing what to type. Two AI models share the work: one **sees**, the other **cuts**.

1. **The vision model looks.** Press *List subjects*, and it goes through the picture in the bounding box and names what it finds, colours included: *woman, black gloves, red car, wooden bench…*
2. **You pick.** Each find is a button. Click one or several to put them into the selection prompt, then press *Select*. Or double-click one to select it at once.
3. **SAM 3 selects.** It takes those words, finds the matching objects and selects them along their edges.

Only want the gloves? Double-click *black gloves*, and they are ready to move, recolour, or turn into an inpaint mask and generate again.

- You can also type your own words, such as "red car, the hat", or use both together.
- If a colour leads it astray, switch *Use colours* off: "black gloves" becomes "gloves".
- Want it finer? *Detail* splits what was found into smaller parts.
- It uses a vision model you already have in ComfyUI, for example Qwen3-VL. SAM 3 is in the Model Manager.

Find it under **Select** (`S`) › *By text*.

### Select tool (`S`)

- More ways to select: **Box**, **Lasso**, **Smart brush** (follows edges and similar colours) and **Subjects** (point at something and click; also with SAM 3).
- Grow and feather the selection, move or transform what is selected, or turn it into a layer, an inpaint mask or a regional prompt.
- With something selected, brush, eraser, fill and shapes work only inside it.

### Transform tool (`T`)

- Rotate, resize, flip, perspective, 2 × 2 and 3 × 3 grids, a mesh, and puppet pins that bend a figure.
- Perspective corners can move mirrored, and several grid points can be moved, turned and scaled together.
- Several layers can be transformed at once.

### Smart layers, layer masks and adjustments

- **Smart layers** keep the original picture. Making a layer small and large again loses nothing, and every change can be reset on its own.
- **Layer masks** hide parts of a layer instead of erasing them. Black hides, white shows. Right-click a raster layer › *Add layer mask*.
- **Adjustments** (the curves button in the layer's row) keep the original pixels. Change or reset them any time, also after reopening the project. With a selection they act only there.
- **ControlNet settings** (the cogwheel) keep the original picture, so you can switch the preprocessor or go back to none.

### Text tool (`Shift+T`)

- Every font on your computer, with size, bold, italic, alignment, colour, spacing and outline.
- Text stays editable, and stays sharp when it is scaled, turned or bent.

### Save picture

- The floppy disk in the header opens a window with your canvas. Click a layer or draw a box, with optional snapping to layer edges and corners.
- Copy it to the clipboard or save it as PNG, JPEG or WebP. You decide whether a PNG carries your prompt and settings; paths and names of your files never go in.

### Pictures with UnstableAI settings

- Drop, paste or import one into a canvas, and UnstableAI asks: add it as a layer, open a new canvas with its settings, or load the settings (LoRAs included) into this canvas.

### Upscale and Restoration without a prompt

- **SeedVR2:** restores and enlarges in one step.
- **AI upscalers:** Real-ESRGAN, 4xBHI DAT2, 4xNomosWebPhoto, Text2HD, your own files, and **Kandinsky ImageSR 2.0**, which draws new detail.
- **Repair tools** in the Restoration tab: remove dust and scratches, colorize black and white, repair compression, remove noise, restore faces, sharpen. Combine as many as you like.

### References

- **Anima:** SnapRef v3. Each picture has its own role: Character, Character & Style, or Style. Two different characters are possible.
- **MOSS-Image:** SnapRef Moss v4 with up to eight pictures, roles for each, and two to four separate characters.
- **MOSS Edit:** change a picture by instruction, for example "Dress the person in image 1 in the outfit from image 2."
- **Weaken reference colours:** evens out the too strong blues, reds and skin tones that SnapRef can give.
- Drop or paste pictures straight into the references.

### Prompt helper

- Uses the vision models you already have in ComfyUI, and can also use **JoyCaption Beta One** and **WD Tagger v3**.
- Describes what is inside the bounding box, or a picture you drop or paste.

### Layers

- **Groups** for raster, inpaint and regional layers.
- Every layer has a permanent ID, so renamed layers still find their settings when a PSD is reloaded.
- Several selected layers move together, with the arrow keys too. `Ctrl+C` / `Ctrl+V` copies layers as layers, also between canvases.

---

## Changed

- **ControlNet layers are copies.** *To ControlNet* no longer uses up the raster layer. *+* on Control layers makes one from the selected raster layer.
- **Inpaint ⇄ regional prompt** makes a copy as well, and you can set how much larger or smaller it is.
- **Adjustments and ControlNet settings** moved from the sidebar into floating windows. Those, Select, Transform and Text can be placed anywhere in the app; the × closes them.
- **Adjustments work at once.** Generation and export use the layer as you see it; there is no Apply step any more (layer masks still have one).
- **Generate tab:** results open in a view you can zoom and pan. *Canvas* opens a new canvas with the same settings instead of adding to the last one.
- **Paste goes where the pointer is:** references, prompt helper or canvas.
- **PSD:** layer masks are saved and read as real layer masks.
- **Model Manager:** new entries for SeedVR2, upscalers, repair and captioning models; a model's other size can be downloaded as well.
- **New splash screen.** The first one can still be chosen in Settings.

### Changed keys

| Key | 0.1 | 0.2 |
| --- | --- | --- |
| `P` | Prompt box | Pan |
| `O` | – | Prompt box |
| `H` | Pan | Hide / show the selected layers |
| `X` | Show / hide the layer | Swap the two brush colours |
| `S`, `T`, `Shift+T` | – | Select, Transform, Text |

---

## Updating from 0.1

1. Close UnstableAI and replace `UnstableAI.exe` with the new one. Your data in `config\`, `outputs\` and `session\` stays.
2. Back up and update ComfyUI: close it, drag your ComfyUI folder onto **[update_comfyui.bat](update_comfyui.bat)** and press **1**. If something breaks, start it again and press **2** to get your old ComfyUI back.
3. Open **File › Model Manager › Node packs** and update **UnstableAI nodes** (needed for Select by subject and text, the repair tools and WD Tagger). If you use references, update **SnapRef** and **SnapRef Moss** as well.
4. Restart ComfyUI when the Manager offers it.

You can skip step 2 if your ComfyUI is recent enough: MOSS Edit needs 0.43 or newer, Kandinsky ImageSR 0.50 or newer. The *Update ComfyUI* button in the Model Manager works too, but makes no backup.

The new models are optional. Each one can be downloaded when you first need it, from the panel or the Model Manager.

## Known limitations

- Windows only; the Linux version is still being tested.
- *Load the settings into this canvas* replaces your current prompt and settings, and undo doesn't bring them back.
- A PSD gets adjusted, smart and text layers as plain pixels. Save a project to keep them editable.
- Restored faces and colorized pictures are plausible guesses, not the real thing.
- Separate characters and mixed roles in SnapRef can still blend into each other.
