# UnstableAI – release notes

**[0.3**](#unstableai-03) · **[0.2**](#unstableai-02)

# UnstableAI 0.3

Changes since 0.2.

## In short

Faces come out sharp by themselves. Pictures from other programs bring their prompt and settings along. Small faults can be painted away without a model. ControlNets for SDXL-type models work the way they should, and menus, galleries and folders are tidier.


## New

### Face Detailer

Small faces come out smudged because the model has only a few pixels for them. The Face Detailer finds each face, redraws it larger and puts it back in its place.

1. Open **Face Detailer** in the left panel (Canvas and Generate).

2. Tick *Detail faces after generating*, or press *Detail faces now*.

3. Watch it work: the preview appears exactly where the face is.

- **Canvas:** every face becomes a layer of its own. Erase what you don't like, and the original face is back.

- **Generate:** the tick *Faces* on a picture shows or hides them. *Canvas* sends the picture with its faces as layers.

- **Batches:** *Refine after every … picture(s)*. 1 = a picture, its faces, the next picture. 5 = five pictures, their faces, the next five.

- **Your words:** *Prompt for faces* is added for the faces only. If a face lies in a regional prompt, that prompt counts too, so every character keeps their own look.

- **Settings:** Denoise 0.4 keeps the same face, higher makes a new one. 12 steps are enough. Under *Finding faces* you can look for something else, such as hands or eyes.

- **No extra node pack.** It uses SAM 3.1, the model the Select tool uses. SAM and your image model take turns on the graphics card. If there is no room for SAM, it runs on the CPU, which is slow.

### Settings from other UI outputs

- Drop a picture made with **Stable Diffusion WebUI (A1111), Forge, Forge Neo, InvokeAI or ComfyUI** on a Canvas or Generate tab. PNG, JPEG and WebP work.

- A window lists what is in it: prompts, model, every LoRA with its weight, sampling, seed, size, ADetailer settings. Everything is ticked; untick what you don't want.

- Take it into this tab, into a new canvas, or use only the picture.

- What isn't installed here is greyed out.

- In Generate the picture can wait under *Image references*, ready for *Prompt from a picture*.

### Retouch without AI

- **Patch brush** (`J`): paint over something you don't want, let go, and it is filled from its surroundings.

- **Clone brush** (`K`): `Alt`+click where to copy from, then paint.

- **Content-aware fill** for selections, and *Fill the hole* when you rip something out of a layer to move it.

- It all runs on your PC without a model, and can paint on an empty layer so the picture below stays untouched.

### Upscale tab

- **Tile upscale:** every tile is enlarged before it is redrawn and scaled back afterwards, so small details come out finer.

- **The tile grid** is shown on the picture while you set the tile size.

- **ControlNets** for the redraw: *Tile*, *Canny*, *Lineart*, or *Union Pro* for several at once.

- **MiniMax H3** keeps the original's colours better, here and in edits.

### ComfyUI start options without a command line

- *Settings › Launch arguments…*: checkboxes and sliders for attention (Comfy Kitchen, xformers, …), RAM, VRAM and precision.

- Options that can't work on your PC are locked, and the line is checked before it is saved.

### Nodes that keep up

- When UnstableAI is newer than its nodes in ComfyUI, a window lists only those nodes. *Update and restart* does the rest, and your tabs come back.

- The Model Manager has **one search** over models, node packs, workflows and your files. Word order, dots and dashes don't matter: "anytest" finds `any-test`.

### Small helpers

- **Tab preview:** point at a tab and see what is in it.

- **Aspect ratios** show their shape. In a Canvas, pointing at one shows the future bounding box in blue.

- **Clear gallery** in Generate, Upscale and Restoration. It asks first, and also whether the files should go.

- **Right-click a result:** *Copy*, *New Canvas (with settings)*, *Delete…*

- **Dim outside:** how dark the canvas is outside the bounding box, 0–50 % (*Preferences › Interface*). It is off by default.


## Changed

- **ControlNet (SDXL, Illustrious, V-pred):**

  - Pictures no longer turn dark, flat or grainy, V-pred models included.

  - A short list with clear names: *Union Pro*, *Union ProMax*, *Depth*, *Scribble*, *Lineart*; for Anima *VACE Depth*, *AnyTest*, *Lineart*, *Depth*, *Scribble*. All others appear after *File › Settings › Display other ControlNets*.

  - The preprocessors were replaced, and Strength 0.75 / End 75 % is the new starting point.

- **Regional prompts:** a small region inside a larger one is no longer swallowed by it.

- **Right-click menu:** grouped into submenus. *Layer to ›* turns a layer into a ControlNet layer, reference, inpaint mask or regional prompt; *Bbox to ›* does the same with what is inside the box.

- **Edit and File menus:** shorter, with *Copy…*, *Fit* and *New…* as submenus. *Paste* puts a layer back exactly where it was copied.

- **Results folder:** new pictures go to `outputs\<day>\<mode>`, for example `outputs\2026-12-31\Canvas`. Older pictures stay where they are and keep working.

- **Deleting a result deletes its files too**, after asking. On Windows they go to the Recycle Bin. In 0.2 the file stayed.

## Fixed

- The right panel no longer jumps when you switch between a picture layer and a ControlNet layer.

- A model downloaded from a link appears in the lists right away.


## Updating from 0.2

1. Close UnstableAI and replace `UnstableAI.exe` with the new one. Your data in `config\`, `outputs\` and `session\` stays.

2. Start it. A window lists the nodes that are too old: press *Update and restart*. If you start ComfyUI yourself, restart it afterwards.

3. For the Face Detailer, get **SAM 3.1** in *File › Model Manager › Models › Select tool*, if you don't have it yet.

Coming from 0.1? Do the [steps for 0.1](#updating-from-01) instead; they include the ComfyUI backup.

## Known limitations

- Windows only; the Linux version is still being tested.

- Taking over the settings of a picture replaces your current ones, and undo doesn't bring them back. *In a new canvas* leaves them alone.

- A PSD gets adjusted, smart and text layers as plain pixels. Save a project to keep them editable.

- Pictures from other programs come out similar here, not identical, even with the same seed. From a ComfyUI workflow only the main sampler is read.

- The Face Detailer on the CPU is slow: count on half a minute or more per picture on a weak processor.

- Restored faces and colorized pictures are plausible guesses, not the real thing.

- Separate characters and mixed roles in SnapRef can still blend into each other.


# UnstableAI 0.2

Changes since 0.1 hotfix 1.

## In short

Pick a word, and the object is selected: a vision model finds what is in your picture, SAM 3 cuts it out. Around that, the canvas has become a layer editor: selections, transforms, text, masks and adjustments, all without losing the original picture. The Upscale and Restoration tabs work without a prompt too, references give more control, and any part of the canvas can be copied or saved.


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

### Search in every list

- Every long list (models, LoRAs, VAEs, samplers) has a search. Type any part of the name.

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
| - | - | - |
| `P` | Prompt box | Pan |
| `O` | – | Prompt box |
| `H` | Pan | Hide / show the selected layers |
| `X` | Show / hide the layer | Swap the two brush colours |
| `S`, `T`, `Shift+T` | – | Select, Transform, Text |



## Updating from 0.1

1. Close UnstableAI and replace `UnstableAI.exe` with the new one. Your data in `config\`, `outputs\` and `session\` stays.

2. Back up and update ComfyUI: close it, drag your ComfyUI folder onto **[update\_comfyui.bat**](file:///G:/GameDev/AI_UI_Comfy/github/update_comfyui.bat) and press **1**. If something breaks, start it again and press **2** to get your old ComfyUI back.

3. Open **File › Model Manager › Node packs** and update **UnstableAI nodes** (needed for Select by subject and text, the repair tools and WD Tagger; 0.3 also offers this by itself). If you use references, update **SnapRef** and **SnapRef Moss** as well.

4. Restart ComfyUI when the Manager offers it.

You can skip step 2 if your ComfyUI is recent enough: MOSS Edit needs 0.43 or newer, Kandinsky ImageSR 0.50 or newer. The *Update ComfyUI* button in the Model Manager works too, but makes no backup.

The new models are optional. Each one can be downloaded when you first need it, from the panel or the Model Manager.

