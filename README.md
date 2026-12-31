# UnstableAI

**UnstableAI** is a canvas front end for a ComfyUI running on your own PC. You paint, place and mask on layers. A movable bounding box says what to generate, and the result lands back on the canvas as a new layer. ComfyUI does the generating in the background; you don't need to touch its node graph.

## 📢 Version 0.3 is out

Sharper faces, settings from other programs' pictures, and tools that fix a picture without AI:

- **Face Detailer:** finds the faces in a picture and details them automatically. It runs after every picture or when you press the button, and every face is a layer of its own. [How it works](file:///G:/GameDev/AI_UI_Comfy/github/release_notes.md#face-detailer)

- **Bring your pictures along:** drop one made with Stable Diffusion WebUI, Forge, Forge Neo, InvokeAI or ComfyUI, and tick what you want from it: prompt, model, LoRAs with their weights, sampling, seed, size.

- **Non-generative retouch:** a patch brush, a clone brush and content-aware fill.

- **Reworked ControlNets:** SDXL-type pictures no longer turn dark or grainy, and a short list of recommended ControlNets replaces the long one.

- **Finer upscaling:** *Tile upscale* gives each tile more room for small details.

- **ComfyUI start options** as checkboxes and sliders, and a window that updates outdated nodes for you.

- **Tidier:** simplified and organized menus, outputs sorted by day and mode, gallery thumbnail management improvements and previews of each tab – no more guessing what’s inside.

- **Other UI improvements: e.g. clear representation of aspect ratio**

**[Full changelog here**](file:///G:/GameDev/AI_UI_Comfy/github/release_notes.md)

### ⚠️ v0.1 users - update ComfyUI first – and back it up

If you are updating from v0.1, some features need a recent ComfyUI (0.50 or newer for all of them). If yours is that new already, skip this step. A ComfyUI update can break a node pack you rely on, so make a backup before you start.

**[`update_comfyui.bat`**](file:///G:/GameDev/AI_UI_Comfy/github/update_comfyui.bat) does both:

1. Close UnstableAI and ComfyUI.

2. Download the file (open the link, then *Download raw file*) and drag your ComfyUI folder onto it.

3. Press **1**. It saves a backup next to your ComfyUI folder, then updates ComfyUI and its Python packages.

4. Something doesn't work any more? Start it again and press **2**: your old ComfyUI is back.

It works with a ComfyUI that has its own venv and with the portable build, and needs [Git](https://git-scm.com/download/win). Models and pictures are not part of the backup; they stay where they are. ComfyUI Desktop updates itself.

> The *Update ComfyUI* button in **File › Model Manager › Workflows** is quicker, but it makes **no backup**.

**[Full changelog: release notes**](file:///G:/GameDev/AI_UI_Comfy/github/release_notes.md) · **[Download from Releases**](file:///G:/GameDev/releases)

> **Windows only for now.** A Linux version is in the works and builds already, but it hasn't been checked enough to release.

## v0.2 release

The canvas is now a real layer editor, and there are new ways to upscale, repair and edit pictures:

- **Select things by name:** a vision model looks at your picture and lists what is in it: *woman, black gloves, red car…* Double-click a word, and that object is selected on the canvas. No outlines to trace, no prompt to think up. [How it works](file:///G:/GameDev/AI_UI_Comfy/github/release_notes.md#select-things-by-name)

- **More ways to select, and to transform:** box, lasso, smart brush, or point at a subject and click. Then rotate, bend with a grid or mesh, or pose with puppet pins.

- **Nothing gets lost:** smart layers, layer masks and adjustments keep the original picture, so you can change or undo them later.

- **Text on the canvas** that stays editable and sharp.

- **Upscale without a prompt:** SeedVR2, Real-ESRGAN and similar models, and Kandinsky ImageSR 2.0.

- **Repair tools:** dust and scratches, colorizing, compression, noise, faces.

- **References:** SnapRef v3 for Anima and v4 for MOSS-Image, with a role for each picture, and edits by instruction with MOSS Edit.

- **Save picture:** copy or save any part of the canvas, with or without your prompt and settings inside.

## Download

| File | What it is |
| - | - |
| `UnstableAI_0.3_win64.zip` | The ready-to-run Windows program, `UnstableAI.exe`, with Python and every package inside. Unzip it anywhere and start it. |
| Source code | For reading and checking what the program does. The interface's HTML and CSS files, its pictures and the build scripts are not included, so it does not run by itself. |


**You need:**

- Windows 10 or 11 (the Edge WebView2 runtime it uses is already part of them)

- [ComfyUI](https://github.com/comfyanonymous/ComfyUI), installed or portable. UnstableAI finds it and starts it for you, or installs a separate one.

- An NVIDIA GPU is recommended. How much VRAM you need depends on the model family; the Model Manager offers smaller files for 16 GB cards and bigger ones for 24 GB and more.

**Updating:** close UnstableAI and replace `UnstableAI.exe`. Your settings, pictures and session in `config\`, `outputs\` and `session\` stay. On the first start a window offers to update the nodes that are too old. [From 0.2](file:///G:/GameDev/AI_UI_Comfy/github/release_notes.md#updating-from-02) · [from 0.1](file:///G:/GameDev/AI_UI_Comfy/github/release_notes.md#updating-from-01)

## Getting started

1. Unzip the file and start **UnstableAI.exe**.

2. On the first start a small window asks where ComfyUI is. It looks for installs on its own: a running ComfyUI, common folders, ComfyUI Desktop.

3. A splash screen shows while ComfyUI starts, then the interface opens.

4. **File › Model Manager** shows which models and node packs are missing for each model family, and downloads and installs them.

Next to the exe, UnstableAI creates only your own data.

## Highlights

### Canvas

- Raster, inpaint, regional-prompt and ControlNet layers, in groups, with brushes, eraser, fill, shapes, text and a colour picker

- A movable bounding box with handles, an aspect-ratio lock and a W/H swap. It is the area that gets generated.

- Selections, transforms, smart layers, layer masks and adjustments with curves

- Patch brush, clone brush and content-aware fill, without AI

- **Face Detailer** (also in Generate): redraws faces larger, each one as its own layer

- **Prompt boxes:** coloured outlines that say where things go ("the woman from Image\_1" in one box, "the man from Image\_2" in another). Krea 2 reads them as its own layout boxes; other models get them as placement hints.

- Image references in the sidebar, used per model family (IP-Adapter, Anima and MOSS-Image SnapRef, Krea 2 Identity, MiniMax H3 references)

- Undo / redo, unlimited canvas, PSD import and export with layer masks

- Projects, tabs and automatic session saving

### Tabs

- **Generate:** text-to-image straight to the outputs folder, with a live preview in a view you can zoom and pan

- **Upscale:** tiled redraw (SDXL / Illustrious / Anima), Qwen-Image 2.1, MiniMax H3, SeedVR2, and upscalers without a prompt

- **Restoration:** Qwen-Image 2.1 redraws a picture clean; the Repair tools each fix one thing and leave the rest alone

- **3D View:** one picture becomes a 3D gaussian splat (TripoSplat or Idol); snapshots go back to the other tabs

- **Workflow:** the ComfyUI nodes behind a generation

- **Queue:** jobs line up while you keep working

### Model families

- SDXL, Illustrious and SDXL / Illustrious V-pred

- Anima 1.0 (character and style references, VACE depth)

- Krea 2 (control LoRAs, Identity Edit, instruction edits, layout boxes)

- MOSS-Image (characters and styles from pictures, edits by instruction)

- Qwen-Image 2.1 (head swap, restoration, upscaling)

- MiniMax H3 and MiniMax H3 (fast): edits by instruction with reference pictures, an optional prompt enhancer

- FLUX.2 Klein

### Prompt helper

- Describes a picture as tags or sentences, with the vision models you have in ComfyUI, JoyCaption or WD Tagger

- Edits a prompt on request and writes dynamic prompts such as `{bob cut | wolf cut}`

### Model Manager

- Each family's model, text encoder and VAE, plus ControlNets, IP-Adapters, upscalers and LoRAs, in one place

- Smallest files by default; bigger ones under "24 GB+ options"

- Installs the node packs that families need, and ready-made ComfyUI workflows

- A separate download folder for big models (linked into ComfyUI), for when the ComfyUI drive is short on space

- Recognises files you already have under other names

### Window and comfort

- Its own frameless window with a splash screen while ComfyUI starts

- ComfyUI starts and stops with UnstableAI and runs without a console window (output in `logs\comfyui.log`)

- Generated PNGs carry the ComfyUI workflow and UnstableAI's settings, without file paths or the names of your files. Drag one into ComfyUI, or back into UnstableAI, which also reads pictures from WebUI, Forge, InvokeAI and ComfyUI.

## Good to know

- **Node packs:** some features need ComfyUI node packs (Krea 2 Identity Edit, SnapRef, SeedVR2, MiniMax H3, IP-Adapter …). The Model Manager installs them into your ComfyUI.

- **Models stay in ComfyUI.** UnstableAI doesn't bundle any image models. The Model Manager downloads them into ComfyUI's models folders, or into the download folder you choose. Each model has its own licence.

## Known limitations

- Windows only; the Linux version is still being tested.

- Placement from prompt boxes is approximate: the model treats the boxes as hints, not exact positions.

- What a model family can do depends on the files and node packs installed. The Model Manager shows what is missing.

