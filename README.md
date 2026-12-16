<p align="center">
  <img src="readme/splash.png" alt="UnstableAI" width="720">
</p>
  




# UnstableAI — first release

**UnstableAI** is a canvas front end for a ComfyUI running on your own PC. You paint, place and mask on layers. A movable bounding box says what to generate, and the result lands back on the canvas as a new layer. ComfyUI does the generating in the background; you don't need to touch its node graph.

> **Windows only for now.** A Linux version is in the works and builds already, but it hasn't been checked enough to release. It isn't part of this release.


## Download

| File | What it is |
| - | - |
| UnstableAI.zip | The ready-to-run Windows program, UnstableAI.exe, with Python and every package inside. Unzip it anywhere and start it. |
| Source code (zip / tar.gz) | The project's source, for running with run.bat or building the exe yourself. |


**You need:**

- Windows 10 or 11 (the Edge WebView2 runtime it uses is already part of them)

- [ComfyUI](https://github.com/comfyanonymous/ComfyUI), installed or portable. UnstableAI finds it and starts it for you.

- An NVIDIA GPU is recommended. How much VRAM you need depends on the model family; the Manager offers smaller model files for 16 GB cards and bigger ones for 24 GB and more.

## Getting started

1. Unzip UnstableAI.zip and start **UnstableAI.exe**.

2. On the first start a small window asks where ComfyUI is. It looks for installs on its own: a running ComfyUI, common folders, ComfyUI Desktop.

3. A splash screen shows while ComfyUI starts, then the interface opens.

4. **File › Model Manager** shows which models and node packs are missing for each model family, and downloads and installs them.

Next to the exe, UnstableAI creates only your own data: config\\, outputs\\ and session\\.


## Highlights

### Canvas

- Raster, inpaint, regional-prompt and ControlNet layers, with brushes, eraser, fill, shapes and a colour picker

- A movable bounding box with handles, an aspect-ratio lock and a W/H swap. It is the area that gets generated.

- **Prompt boxes:** coloured outlines that say where things go ("the woman from Image\_1" in one box, "the man from Image\_2" in another). Krea 2 reads them as its own layout boxes; other models get them as placement hints.

- Image references in the sidebar, used per model family (IP-Adapter, Anima references, Krea 2 Identity, MiniMax H3 references, MOSS-Image)

- Undo / redo, unlimited canvas, PSD import and export (export is cut to the visible content)

- Projects, tabs and automatic session saving

### Tabs

- **Generate:** text-to-image straight to the outputs folder, with a live preview and a thumbnail strip

- **Upscale:** tiled redraw (SDXL / Illustrious / Anima), Qwen-Image 2.1 2K and tiled, and MiniMax H3 one-pass and tiled upscaling with optional prompt enhancement, tile descriptions and colour transfer

- **Restoration:** Qwen-Image 2.1 cleans up noise, blur, scratches and compression artifacts

- **3D View:** one picture becomes a 3D gaussian splat (TripoSplat or Idol); snapshots go back to the other tabs

- **Workflow:** the ComfyUI nodes behind a generation

- **Queue:** jobs line up while you keep working

### Model families

- SDXL, Illustrious and SDXL / Illustrious V-pred

- Anima 1.0 (with character references and VACE depth)

- Krea 2 (control LoRAs, Identity Edit, instruction edits, layout boxes)

- MOSS-Image (a character from one to four pictures)

- Qwen-Image 2.1 (head swap, restoration, upscaling)

- MiniMax H3 and MiniMax H3 (fast): edits by instruction with reference pictures, an optional prompt enhancer

- FLUX.2 Klein

### Model Manager

- Each family's model, text encoder and VAE, plus ControlNets, IP-Adapters, upscalers and LoRAs, in one place

- Smallest files by default; bigger ones under "24 GB+ options"

- Installs the node packs that families need, and ready-made ComfyUI workflows

- A separate download folder for big models (linked into ComfyUI), for when the ComfyUI drive is short on space

- Recognises files you already have under other names

### Window and comfort

- Its own frameless window with a splash screen while ComfyUI starts

- ComfyUI starts and stops with UnstableAI and runs without a console window (output in logs\\comfyui.log)

- Preferences for ComfyUI's start flags, with suggestions read from your ComfyUI version

- Generated PNGs carry the ComfyUI workflow and UnstableAI's settings. Drag one into ComfyUI, or load its settings back into UnstableAI.


## Good to know

- **Node packs:** some families need ComfyUI node packs (Krea 2 Identity Edit, Anima references, MiniMax H3, IP-Adapter …). The Manager installs them into your ComfyUI.

- **Models stay in ComfyUI.** UnstableAI doesn't bundle any models. The Manager downloads them into ComfyUI's models folders, or into the download folder you choose.

- **Running from source:** run.bat sets up its own venv (and a private Python if none is installed) on the first start. exec\\build\_exe.bat builds UnstableAI.exe.

- **More:** the full documentation is in [README.md](file:///G:/AI_3/comfyui/diffusion_models/README.md).

## Known limitations

- Windows only; the Linux version is still being tested (see above).

- Placement from prompt boxes is approximate: the model treats the boxes as hints, not exact positions.

- What a model family can do depends on the files and node packs installed. The Manager shows what is missing.

