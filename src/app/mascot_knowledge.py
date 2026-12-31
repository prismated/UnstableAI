"""Unstable-chan (EXPERIMENTAL): what she knows about HOW things work - image generation in general and in
UnstableAI in particular. Her "Help:" answers use it to explain (regional prompting, denoise, IP-Adapter ...), and
the interface map (mascot_uiscan) to say where things are. Delete this file with app/mascot.py to remove her.

Each entry: title, keys (words that point to it; a question matching more of them ranks it higher) and text (plain
facts, checked against this app - her answer may only use what is written here)."""
import re

KB = [
    {"title": "Denoise (strength)", "keys": "denoise denoising strength img2img image-to-image change how much keep",
     "text": "Denoise says how much of the existing image may change. The picture is noised up to that level and the "
             "model redraws it from there: 0 = nothing changes, 1 = a completely new picture that only keeps the "
             "size. In UnstableAI it applies to image-to-image and inpainting; text-to-image and empty areas of the "
             "bounding box always use 1. Rough guide: 0.2-0.35 touches up details, 0.4-0.6 changes shapes and "
             "colours but keeps the layout, 0.7+ redraws mostly freely. In the Upscale tab 0.3-0.45 per tile adds "
             "detail and keeps the picture; higher needs a ControlNet so the tiles don't invent new things."},
    {"title": "CFG (guidance)", "keys": "cfg guidance scale prompt follow negative strength burn burnt burned fried oversaturated contrast washed",
     "text": "CFG is how hard the model is pushed toward your prompt and away from the negative prompt. Each step it "
             "predicts twice - with and without the prompt - and exaggerates the difference by the CFG value. Too "
             "low: vague and washed out; too high: burnt colours, harsh contrast, artifacts. The app's defaults: "
             "SDXL 6, Illustrious 5.5, V-pred 4.5, Anima 4, MOSS-Image 2.5. Distilled models (Krea 2, Qwen-Image 2.1, "
             "FLUX.2 Klein) run at CFG 1 - there the negative prompt does nothing, and the run is twice as fast."},
    {"title": "Steps, samplers and schedulers", "keys": "steps sampler scheduler euler dpmpp karras simple er_sde ancestral speed quality",
     "text": "The model removes noise in steps. More steps = more refinement, up to a point (about 25-30 for SDXL "
             "models; beyond that little changes). The sampler is the maths of each step: euler is simple and "
             "steady, dpmpp_2m sharp and efficient, *_ancestral samplers add fresh noise every step - more variety, "
             "but the picture keeps changing with the step count. The scheduler spaces the noise levels (karras "
             "spends more steps on fine detail, simple / normal are even). The app's family presets: SDXL 28 "
             "steps dpmpp_2m karras, Illustrious 28 euler_ancestral normal, Anima 30 er_sde simple, Qwen-Image 25 "
             "euler simple. Few-step models or turbo LoRAs: 4-8 steps (FLUX.2 Klein 4, Krea 2 8)."},
    {"title": "Seed and batch", "keys": "seed random batch count same picture reproduce variation",
     "text": "The seed fixes the starting noise: same seed + same settings = the same picture again, so you can "
             "change one thing and compare. A batch of N makes N separate runs with seed, seed+1, seed+2 ... "
             "Rerun in the queue repeats a request with a new random seed; each history entry can load its prompt, "
             "model, LoRAs, sampler and seed back into the panel."},
    {"title": "Inpainting", "keys": "inpaint inpainting mask fix redraw part area face hand soft differential",
     "text": "Inpainting redraws only the painted area. In the Canvas, paint an inpaint mask layer, keep the area "
             "inside the bounding box, and press Generate: the model sees everything inside the box (so the new "
             "part fits the rest), but only the masked part changes. Denoise sets how much the masked part may "
             "change - about 0.5-0.75 to fix a hand or a face, 1 to replace something completely. Soft inpainting "
             "(Differential Diffusion) blends soft mask edges gradually instead of a hard seam; it is off for "
             "models that can't use it (Qwen-Image 2.1). The arrows on a mask make a copy as a regional prompt, larger or smaller if you like."},
    {"title": "Outpainting", "keys": "outpaint outpainting extend expand border edge bigger canvas beyond",
     "text": "Outpainting extends a picture: move or enlarge the bounding box past the image's edge in the Canvas. "
             "The empty part is generated at full strength (denoise 1), and the model sees everything already "
             "inside the box, so it continues the scene. The blend setting says how far (in pixels) the new part "
             "is blended into the existing image, so no hard line shows."},
    {"title": "Bounding box (Canvas)", "keys": "bounding box bbox canvas area size native resolution generate region box",
     "text": "In the Canvas, the bounding box is what gets generated: its size is the picture size the model works "
             "at, and its content (the visible layers) is the image for image-to-image, inpainting and outpainting. "
             "Models work best near their native size - about 1 megapixel for SDXL-type models; the native-size "
             "button sets the box to it. A box far off that size gives doubled bodies or mush."},
    {"title": "Prompt boxes", "keys": "prompt box boxes layout placement where position krea bbox json image_1 image_2 outline",
     "text": "Prompt boxes are coloured outlines on the canvas that say what goes where - a placement hint, looser than "
             "painted regional prompts. Draw them with the Prompt box tool (O) or the + in the Prompt boxes panel, "
             "drag to move, handles to resize, Delete removes one. Write in each box what belongs there, e.g. 'the "
             "woman from Image_1, red coat' and 'the man from Image_2'. Krea 2 gets them as its JSON layout caption "
             "(a bbox per element; Background field; Box order y x or x y if they land wrong); other models get them "
             "as text after the prompt. Only the part inside the bounding box counts."},
    {"title": "Regional prompting", "keys": "region regional prompt prompting area two characters different left right attention masking blending couple",
     "text": "Regional prompting gives parts of the picture their own prompts - e.g. one character on the left, "
             "another on the right, without their looks mixing. In the Canvas, add region layers, paint each "
             "region and give it a prompt (and optionally its own negative prompt or a reference image). By "
             "default each region's prompt is combined with the main prompt, so every region knows the whole "
             "scene (style, lighting) - as in Krita AI Diffusion. Two methods: Attention masking makes one "
             "prediction for the whole image and lets each region's prompt reach only its area (seamless; SDXL / "
             "Illustrious / V-pred, needs Acly's comfyui-tooling-nodes). Mask blending works with every model: "
             "the main prompt covers what no region claims, and regions blend at their feathered edges (the "
             "feather setting, in pixels). Tip: describe the shared scene in the main prompt, only the differences "
             "in the regions."},
    {"title": "ControlNet pictures dark, flat or noisy", "keys": "controlnet dark washed flat grainy noisy colors contrast lost extra arms limbs style vpred",
     "text": "Dark, flat or grainy pictures with a ControlNet: check that the layer has a preprocessor - with 'none' its picture is sent as it is, "
             "which is right only for a finished map. Use Strength 0.75 and End 75 percent, less if the picture still looks forced, and a "
             "ControlNet from the first group of the Control model list."},
    {"title": "ControlNet", "keys": "controlnet control net pose depth canny lineart edges guide structure preprocessor lllite openpose scribble",
     "text": "A ControlNet makes the picture follow a guide image's structure - a pose skeleton, a depth map, edge "
             "or line art - while the prompt decides the look. In the Canvas, select a raster layer and "
             "press 'To ControlNet': a copy becomes the ControlNet layer (the cogwheel in its row opens the settings), pick a control model made for your model family and a preprocessor: "
             "the preprocessor turns a normal picture into the map the model needs (e.g. depth or lineart from a "
             "photo); 'none' uses the layer as it is, for a map you already have. Strength (0-2) says how strictly "
             "it is followed; around 0.5-0.8 leaves the model some freedom. The layer keeps the original picture, so you "
             "can switch preprocessors any time. Copy to raster layer makes a picture of the map. Anima has no regular ControlNets - it uses ControlNet-LLLite patches (from "
             "models/model_patches) instead."},
    {"title": "IP-Adapter (image references for SDXL models)", "keys": "ip-adapter ipadapter ip adapter reference image style composition character face likeness clip vision vit",
     "text": "An IP-Adapter lets a picture work like a prompt: an image encoder (CLIP Vision) reads the reference, "
             "and the adapter feeds what it saw into the model next to your text. In UnstableAI it is how image "
             "references work for SDXL, Illustrious and V-pred models (needs the ComfyUI_IPAdapter_plus node "
             "pack). Pick an IP-Adapter file made for your checkpoint type (e.g. a NoobAI / Illustrious one for "
             "Illustrious) and the image encoder it was trained with (ViT-H or ViT-G), or a preset. Weight says how "
             "strongly the reference counts. Influence modes choose what it takes: everything, style transfer "
             "(look and colours, not the content), composition (the layout), or style and composition. A region "
             "layer can have its own reference: it then acts only inside that painted area."},
    {"title": "MOSS-Image references (SnapRef Moss)", "keys": "moss moss-image snapref moss reference character fidelity strength base",
     "text": "MOSS-Image takes references through SnapRef Moss v4, up to eight pictures in the References slots. The menu "
             "under each picture says what it gives: Character, Character & Style, or Style - so one picture can be the "
             "character and another the style. Several pictures: views of the same character, or separate characters (one "
             "picture for each of two to four people). Prompt only the scene for character pictures; with style pictures "
             "alone describe the characters too. For groups write the number of people first and give each one a place or "
             "action. Lower Fidelity to 0.5-0.75 to change the outfit; Style strength about 0.6 for a lighter style. "
             "Backgrounds of character pictures are left out. It is made for MOSS-Image Base at 28 steps, CFG 4, euler / simple "
             "with skip-layer guidance on block 22 - 'Use the trained settings' sets that. Needs the SnapRef Moss node pack "
             "and the v4 adapter from the Model Manager; the older PRE1 file reads one character only."},
    {"title": "MOSS-Image editing (MOSS Edit)", "keys": "moss edit lora instruction change picture image 1 image 2 references module",
     "text": "With the MOSS-Image family the References section has two modules: SnapRef (characters, style) and MOSS Edit. Only one "
             "runs at a time; both can be off. MOSS Edit adds the MOSS-Image Edit LoRA by itself. The picture in the bounding "
             "box is image 1 and the references are image 2, image 3 (four at most) - name them in the prompt: 'Dress the "
             "person in image 1 in the outfit from image 2.' Say what to change and what to keep. 'Use the recommended settings' "
             "sets 30 steps, CFG 4, euler / normal, Denoise 1. An inpaint mask limits where the edit goes."},
    {"title": "MiniMax H3 (and the fast p-h3-image)", "keys": "minimax h3 p-h3 p-h3-image pruna fast edit instruction picture prompt enhancer upsampler",
     "text": "MiniMax H3 and MiniMax H3 (fast) edit by instruction. The picture inside the box is <Picture 1> and the "
             "References slots follow as <Picture 2>, <Picture 3> and so on - name them in the prompt. Untick 'Box picture "
             "as <Picture 1>' in References and the first reference is <Picture 1> instead. An empty box is "
             "text to image. An inpaint mask limits where the edit goes back. The prompt enhancer (Sampling panel, with Max tokens and Think first) "
             "rewrites short instructions into the long brief the models expect. Both work at 4 MP and up, so small "
             "boxes are generated larger. MiniMax H3 has regional prompts and honours Strength below 1; the fast one "
             "always redraws the picture in 8 steps. No negative prompt, CFG 1. Keep the original's colours (References, on by default) evens out the darker "
             "shadows and yellower skin H3 gives; switch it off for edits of light, such as night or sunset. The Upscale tab has an experimental MiniMax H3 Image method: one pass at up to "
             "20 MP with the picture as <Picture 1> (LCM sampler, 6 steps). Models: Model Manager (the "
             "smallest files by default; 24 GB+ options for larger ones)."},
    {"title": "Image references for other models", "keys": "reference references snapref anima ref adapter likeness character style art qwen image_1 image_2 flux klein reference latent",
     "text": "Add reference pictures by dropping them on the right panel, by pasting with Ctrl+V while "
             "pointing at the references, or with + to choose files. If the result is more colourful than the reference (strong blues, reds, pink skin), tick Weaken reference colours in References (on by default for Anima) and raise its percentage. Each model family takes references its own way. Anima: the Anima Ref Adapter or SnapRef - the menu under "
             "each picture says what that picture gives, so one can be the character and another the style: "
             "the result takes the character and its drawing style, only the character (the style then "
             "comes from your prompt, model and LoRAs), or only the art style (Style, SnapRef v3: the "
             "line weight, colour palette, lighting and shading of one to three pictures by the same artist, none of "
             "their characters - you prompt the character and scene; picture Strength at most 1). Likeness says how "
             "closely it follows; the fine-tune sliders (Ref guidance, Fidelity, Guidance until, Reference MP) stay "
             "inside safe ranges, and ↺ puts one back to auto. The Ref Adapter v2 keeps identity much better than "
             "style; its trained setting is Ref guidance 4.5 with APG (1 at CFG 1 with a Turbo LoRA). Optional "
             "appearance tags help SnapRef keep small details. Qwen-Image 2.1: references are numbered images you name in the prompt "
             "- 'Change the jacket in image_1 to the one in image_2'; with Auto-ref the bounding box content is "
             "image_1 automatically. FLUX.2 Klein: references are passed to the model directly (reference "
             "latents). SDXL-type models use IP-Adapter."},
    {"title": "Dream Machine", "keys": "dream machine dream tab llm writes prompt idea random input pictures request exceptions creativity break",
     "text": "The Dream Machine tab lets a language model write the prompt: drop input pictures into its grid (optional - "
             "they are described once and reused), write a Request (style, subject, theme; empty = a surprise) and "
             "Exceptions (what must not appear), pick the prompt style (SDXL tags, Anima, natural language for Krea 2 / "
             "MOSS) and press Dream. Your words are locked; the LLM writes a creative brief (one concept, then mood, light, "
             "setting, outfit, pose, framing, style) and code renders it in the model's own syntax. Creativity sets how "
             "bold the brief is and whether it gets a twist; the brief is shown under the prompt. Quality and artist tags you type "
             "(masterpiece, score_9, artist:name, by name, @name for Anima) go first in every prompt; for several "
             "characters in SDXL each gets its own block separated by BREAK. Every picture is saved to the outputs folder; "
             "LoRAs, size, CFG and the image count work as in Generate."},
    {"title": "Qwen-Image editing and Auto-ref", "keys": "qwen edit editing auto-ref autoref image_1 instruction change head swap",
     "text": "Qwen-Image 2.1 edits by instruction: you describe the change in plain sentences ('make her hair red', "
             "'put a hat on him') instead of describing the whole picture. In the Canvas the references (with "
             "Auto-ref and Head swap) are in the Layers panel, in the References group. With no reference switched "
             "on, what is inside the bounding box is sent as image_1 automatically. With references on, the box is "
             "image_1 only when 'Bbox as primary image' (Auto-ref) is ticked, and your references follow as image_2, image_3 ...; with Auto-ref "
             "off they start at image_1 - refer to them by those names. Head swap uses image_1 = the picture in the "
             "box and image_2 = the head; an inpaint mask limits where the result is blended in."},
    {"title": "LoRA", "keys": "lora loras weight style character concept turbo fast slot",
     "text": "A LoRA is a small add-on trained on top of a model for one character, style or concept. Add one in a "
             "LoRA slot and set its weight: 1 is full effect, 0.5-0.8 is often cleaner, too high distorts. Many "
             "need their trigger words in the prompt. A LoRA must match the model family (an SDXL LoRA won't work "
             "on Anima or Qwen). Turbo / few-step LoRAs (e.g. for Qwen-Image) cut the steps to about 8 - about 3x "
             "faster."},
    {"title": "Clip skip", "keys": "clip skip clipskip layer",
     "text": "Clip skip uses the text encoder's output a layer or more before its last. Anime models trained that "
             "way (Illustrious, NoobAI) follow tags better at clip skip 2 - the app's Illustrious and V-pred "
             "presets use 2, SDXL 1. Only SDXL-type models have it."},
    {"title": "V-prediction, Rescale CFG and Shift", "keys": "vpred v-pred v-prediction zsnr rescale shift noobai dark contrast",
     "text": "V-prediction models (some NoobAI / Illustrious versions) predict differently from normal SDXL: they "
             "get deep blacks and real contrast, but must be loaded as V-pred - otherwise everything turns grey "
             "or fried. The app's 'SDXL / Illustrious V-pred' family does that and adds Rescale CFG (0.7), which "
             "tames the burnt look that V-pred gets at normal CFG. Shift (for flow models like Qwen-Image or "
             "FLUX) moves the work toward the noisier steps: more shift = more effort on composition and big "
             "shapes."},
    {"title": "Prompting: tags or sentences", "keys": "prompt prompting tags danbooru natural language sentences write how anima sdxl illustrious quality",
     "text": "SDXL anime models (Illustrious, NoobAI, Pony) were trained on Danbooru tags: write comma-separated "
             "tags (1girl, red hair, smile, outdoors). Quality filler like 'masterpiece, best quality, 8k' "
             "rarely helps much. Models with a large language model as text encoder - Anima, Qwen-Image, FLUX.2, "
             "Krea, MOSS - understand natural sentences, and plain descriptions of who does what, where, work "
             "better than tag soup. Put the important things first; be specific (colours, poses, relations)."},
    {"title": "Negative prompt", "keys": "negative prompt avoid unwanted remove",
     "text": "The negative prompt is what the model is steered away from, through CFG. It only works when CFG is "
             "above 1 - distilled models at CFG 1 (Krea 2, Qwen-Image 2.1, FLUX.2 Klein) ignore it. Keep it short "
             "and specific to what keeps going wrong; a huge list of generic words mostly dulls the picture. "
             "Regions can have their own negative prompt."},
    {"title": "Layer names, IDs and groups", "keys": "rename name layer id number brackets group folder hide disable exception psd photoshop",
     "text": "Double-click a layer's name (or press F2) to rename it. The 4-digit ID in brackets, like [4711], stays: a PSD "
             "layer finds its seed and regional prompt by it, so keep it when renaming in Photoshop. Ctrl+G groups the selected "
             "raster, inpaint or region layers. A group can be folded, hidden or disabled as a whole; a layer switched on inside "
             "a hidden or disabled group stays on as an exception."},
    {"title": "Select part of a picture", "keys": "select selection box rectangle marquee lasso smart brush magic wand subject segment segmentation sam cut out rip duplicate feather mask text prompt f6",
     "text": "Press S in a Canvas. The bar at the bottom offers Box, Lasso, Smart brush (follows edges and similar colours), Subjects (point "
             "and click, SAM 3.1) and By text (write what to select). Shift adds, Alt takes away. Then drag it with the Move tool, use "
             "Transform, or turn it into an inpaint mask or a regional prompt. Rip out takes the pixels from the layer, Duplicate copies "
             "them. While something is selected, brush, eraser, fill and the other tools only change that part of the current layer; Esc deselects. Subjects and By text need the SAM 3.1 model from the Model Manager. If Subjects misses parts, raise Sensitivity; By text has Detail for that. List subjects in By text lets a vision model list what is in the picture; click the ones to select. Show map (or F6) colours everything it found."},
    {"title": "Remove or copy things without AI: patch brush, clone brush, content-aware fill", "keys": "remove erase object clone stamp patch heal healing brush content-aware content aware fill retouch hole rip out",
     "text": "Patch brush (J): paint over what should go and let go; it is filled from its surroundings, without AI. Clone brush (K): Alt+click where to copy from, then paint. "
             "With a selection: Content-aware fill in the Select window (Shift+F5), and Fill the hole when you rip something out to move it. To leave the picture untouched, "
             "paint on a new empty layer with From set to all visible."},
    {"title": "ComfyUI launch arguments: attention, RAM, VRAM", "keys": "launch arguments flags command line comfyui start attention comfy kitchen xformers sage ram vram memory cache reserve lowvram fp8",
     "text": "Settings > Launch arguments: checkboxes for how ComfyUI starts. Attention (Comfy Kitchen is recommended), RAM limit and caches, VRAM mode and GB to reserve, precision. "
             "They are used after ComfyUI restarts; Save and restart ComfyUI does that."},
    {"title": "Smart layers and resetting transforms", "keys": "smart layer original quality reset scale rotation perspective grid mesh puppet lossless convert rasterize non-destructive",
     "text": "A transformed raster layer keeps its original picture (an S in the Layers list), so scaling down and up again loses no "
             "quality. Layer settings lists every change with an x to take it back on its own; right-click > Transform > Reset everything does the same. "
             "Right-click > Layer > Convert to smart layer protects it from brushes; Rasterize makes it normal pixels. 'Keep the original' in the Transform bar switches this off."},
    {"title": "Layer masks (erase without losing anything)", "keys": "layer mask hide erase non-destructive reveal black white feather invert link apply",
     "text": "Select a raster layer, then Layer settings > Add mask. Its picture appears beside the layer in the list: click it to work on the mask (black "
             "hides, white shows, X switches, the eraser hides), click the layer's own picture to work on the layer. The curves button in the row then opens "
             "Mask adjustments with contrast, curve and Feather. Shift+click switches the mask off."},
    {"title": "Layer adjustments (colours, brightness, curves)", "keys": "adjustments adjust hue saturation brightness contrast gamma curves sharpness vibrance colour color correction original revert",
     "text": "Click the curves button at the right of a raster layer's row: a window opens at the bottom of the canvas with sliders and curves. "
             "The original pixels are kept, so you can change or reset the settings any time, even after reopening the project. Hold Before to compare. "
             "With a selection they act only inside it. Make permanent writes them into the pixels."},
    {"title": "Text on the canvas", "keys": "text tool write letters font caption title speech bubble outline typography edit rasterize",
     "text": "Press Shift+T in a Canvas, click and write. The bar has font, size, bold, italic, alignment, colour, spacing and outline. Text stays "
             "editable and sharp after any transform (T). Double-click it with the Move tool to edit; right-click > Layer > Rasterize text turns it into "
             "pixels. A PSD gets pixels, the project keeps the text."},
    {"title": "Transform a layer", "keys": "transform rotate flip mirror perspective warp grid mesh puppet pins bend layer turn",
     "text": "Press T in a Canvas (or right-click a layer > Transform): rotate and resize freely, perspective, a smooth 2x2 or "
             "3x3 grid, a mesh along the outline, or puppet pins that bend a figure. Set two or more pins and drag one. Apply "
             "keeps it, Cancel leaves the layer as it was. The buttons of the Move tool flip and turn by 90 degrees."},
    {"title": "Prompt from a picture (captioning)", "keys": "caption captioning describe image picture prompt helper joycaption wd tagger tags danbooru vision model interrogate",
     "text": "'Prompt from a picture...' under the positive prompt (Canvas and Generate tabs) opens the Prompt helper on Describe image. "
             "It describes the bounding box, a picture you drop, paste or choose, a reference, or the picture shown in the Generate tab. "
             "Models: any vision model in ComfyUI's text_encoders folder, JoyCaption Beta One (descriptions and tags, uncensored, runs in "
             "llama.cpp) and the WD Tagger (Danbooru tags in about a second). Missing ones have a Download button in the helper."},
    {"title": "AI upscaler (ESRGAN and similar)", "keys": "esrgan ai upscaler real-esrgan dat2 plksr kandinsky imagesr anime text2hd upscale enlarge no prompt real detail",
     "text": "The Upscale tab's AI upscaler method enlarges a picture without a prompt or seed. Real-ESRGAN General v3 suits most "
             "pictures, 4xBHI DAT2 fur and foliage, Anime v3 anime, Text2HD screenshots and documents, Kandinsky ImageSR 2.0 draws "
             "new detail (slow, 8 to 16 GB VRAM, New detail 0 faithful to 8 inventive, needs a current ComfyUI). Missing models have a "
             "Download button in the panel. Real detail on Auto shrinks a blurry picture first so it comes out sharp."},
    {"title": "Repair tools", "keys": "repair tools restore faces gfpgan dust scratches colorize black white jpeg compression denoise sharpen old photo",
     "text": "Restoration tab > Method > Repair tools: remove dust and scratches, colorize black and white, compression repair, "
             "denoise, restore faces and sharpen, in one run and without a prompt. Dust and colours use FLUX.2 Klein 4B, faces "
             "GFPGAN v1.4, which can change eye colour and freckles: lower Face strength then, or leave it off when the face is clear."},
    {"title": "SeedVR2 upscaling", "keys": "seedvr2 seedvr upscale restore sharp blurry one step",
     "text": "The Upscale tab's SeedVR2 method restores and enlarges a picture in one step, without a prompt: it adds "
             "fine detail and keeps the picture as it is. It needs the SeedVR2 node pack and its models, both in File > "
             "Model Manager. Out of memory: more Block swap, a smaller VAE tile, or the 3B or GGUF model."},
    {"title": "Tile upscale (Upscale tab)", "keys": "tile upscale multiplier enlarge tiles before redraw finer small details supersample",
     "text": "Tile upscale (Upscale tab, all tiled methods, 1 to 2): every tile is enlarged by this much, redrawn at that size and scaled back, "
             "so small details come out finer. Result size and number of tiles stay the same; 1 = off. Time and graphics memory grow with the "
             "area: 1.5 is 2.25 times the pixels, 2 is 4 times. If things appear twice, lower it or the denoise, or use a ControlNet."},
    {"title": "Upscaling (tiled redraw)", "keys": "upscale upscaling tiles tile overlap tiled detail enlarge resolution esrgan megapixel mp",
     "text": "The Upscale tab enlarges a picture and then redraws it in tiles to add real detail. The picture is "
             "first enlarged (with an upscale model such as ESRGAN if you choose one, then lanczos to the exact "
             "size), cut into overlapping tiles of about 'Tile MP' megapixels, and every tile is redrawn by the "
             "model at a low denoise; the overlap is blended so no seams show. Denoise 0.3-0.45 adds detail and "
             "keeps the picture; higher redraws more - use a ControlNet then. A vision model can describe each "
             "tile first, and that description is added to your prompt, so each tile knows what it shows (a "
             "tile with only a hand doesn't grow a face). Colour match pulls each tile back to its source colours."},
    {"title": "Restoration", "keys": "restore restoration repair old photo blurry jpeg damage restore lora",
     "text": "The Restoration tab repairs pictures (blur, noise, JPEG damage, old photos) with Qwen-Image 2.1 and "
             "a Restore LoRA. LoRA strength 1 is the default, about 0.5 for blurry photos (out of focus, shaky, "
             "video frames). Reference strength 1 treats the picture only as a reference - a full, clean redraw; "
             "lower starts from the picture itself and keeps more of it (including its noise). Turbo uses a "
             "Turbo LoRA and 8 steps (about 3x faster). Big pictures can be done in tiles, each with its own "
             "description, and colour match pulls the result back to the source colours."},
    {"title": "Transparency (RGBA)", "keys": "transparent transparency alpha rgba background png cutout",
     "text": "Qwen-Image 2.1 can write a real alpha channel: the app adds the model card's trigger sentences "
             "around your prompt and the result is an RGBA picture with a transparent background. In Upscale "
             "and Restoration it keeps the source's transparency; transparent areas are filled with nearby "
             "colours for the model so no dark fringes show."},
    {"title": "Model families", "keys": "model family families checkpoint sdxl illustrious anima qwen flux klein krea moss which model",
     "text": "UnstableAI groups models into families, each with its own loaders and defaults: SDXL, Illustrious, "
             "SDXL / Illustrious V-pred (all checkpoints, tag prompts, CFG 4.5-6, IP-Adapter references, "
             "ControlNet), Anima 1.0 (natural language, own reference adapter, LLLite control), Krea 2, MOSS-Image, "
             "Qwen-Image 2.1 (instruction editing, numbered references, transparency) and FLUX.2 Klein (4 steps). "
             "Saved model sets keep a family, model, text encoder, VAE and sampling defaults together."},
    {"title": "VRAM, RAM and keeping models loaded", "keys": "vram ram memory out of memory oom slow unload keep loaded switch models",
     "text": "Models live in VRAM while they run; switching models means loading another file. UnstableAI can keep "
             "previously used models in RAM (moved off the GPU when VRAM is needed), so switching back skips the "
             "disk - each costs its size in RAM (an SDXL checkpoint about 7 GB, Qwen-Image or FLUX much more). "
             "Unload models frees the VRAM completely. Out of memory: use smaller sizes, fewer kept models, or "
             "tiles in the Upscale tab."},
    {"title": "Save or copy a picture from the Canvas", "keys": "save picture export png jpeg webp copy clipboard area crop floppy file without metadata",
     "text": "Click the floppy disk in the header of a Canvas tab. Click a layer or draw a box to choose the area (it can snap to layer edges and "
             "corners), then Copy to clipboard or Save to file. Include prompt and settings decides whether a PNG carries them; off, the file is just the picture."},
    {"title": "Drop a generated picture on the Canvas", "keys": "drop paste import picture metadata settings lora load new canvas layer ask",
     "text": "If the picture carries settings from UnstableAI, Stable Diffusion WebUI, Forge, InvokeAI or ComfyUI, a window lists them all ticked: picture, "
             "prompts, model, each LoRA, sampling, seed, size. Untick what you don't want, then: Use what is ticked, In a new canvas, or Only the picture."},
    {"title": "Face Detailer", "keys": "face faces detailer adetailer eyes blurry small fix detail redraw sharpen hands",
     "text": "The Face Detailer section in the left panel (Canvas and Generate) finds faces with SAM 3.1 and redraws each one larger. Tick Detail faces after "
             "generating, or press Detail faces now. Denoise 0.3-0.45 keeps the same face. In a Canvas every face becomes its own layer, so parts can be erased; "
             "in Generate, the tick Faces under a picture or on its thumbnail shows or hides them. Refine after every: 1 = after each picture, 5 = after "
             "every five. SAM waits in RAM while the image model works; with too little VRAM it runs on the processor (slow)."},
    {"title": "Settings stored in pictures", "keys": "metadata png settings read load info drop parameters",
     "text": "Pictures made by UnstableAI store their settings (prompt, model, LoRAs, sampler, seed ...). Reading "
             "them - or dropping such a PNG on the panel - loads them back, so you can continue from any old "
             "picture."},
]

_STOP = set("how does do what is are the a an to in of for and or it this that with use using work works working "
            "can i my me you why when should which difference between explain mean means about image images picture pictures "
            "get got does doing make makes made keep thing things".split())


def _toks(text):
    return [w for w in re.findall(r"[a-z0-9_]+(?:-[a-z0-9]+)?", (text or "").lower()) if w not in _STOP]


def lookup(question, k=3):
    """The k entries that fit the question best: [(title, text)]."""
    q = _toks(question)
    if not q:
        return []
    qs = set(q)
    scored = []
    for e in KB:
        keys = set(e["keys"].split())
        title = set(_toks(e["title"]))
        s = 3 * len(qs & title) + 2 * len(qs & keys)
        s += sum(1 for w in qs if len(w) > 4 and any(kk.startswith(w[:5]) for kk in keys))   # denoising ~ denoise
        if s:
            scored.append((s, e))
    scored.sort(key=lambda x: -x[0])
    top = scored[0][0] if scored else 0
    return [(e["title"], e["text"]) for s, e in scored[:k] if s >= max(2, top // 2)]


_HOW = re.compile(r"\b(how (does|do|is|are)\b(?!.*\b(find|get to|open)\b)|what('s| is| are| does)|why|explain|difference|"
                  r"mean|meaning|works?|for what|purpose|when should|which (is|one)|vs\.?|versus|better|tips?|"
                  r"best (settings?|value)|too (much|high|low))", re.I)
_WHERE = re.compile(r"\b(where|which (menu|tab|panel|button)|find|open|located|how (do|can) i (get|open|find))\b", re.I)


def kind(question):
    """'where' (only where something is), 'how' (how it works) or 'both'."""
    how, where = bool(_HOW.search(question)), bool(_WHERE.search(question))
    if where and not how:
        return "where"
    if how and not where:
        return "how"
    return "both"
