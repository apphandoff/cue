# Depth sandwich hero

This three-second Cue blueprint places a condensed headline behind the speaker and an italic word and drawn marks in front. It targets a 1080 × 1920 stage at 30 fps. The framing assumes a 16:9 medium shot with the face just left of center. Use short words and check the crop after replacing the footage.

## Use it with your own footage

Put a clip at least three seconds long at `my-edit/assets/speaker.mp4` in an initialized Cue project. From the checkout, run the following in PowerShell 7.3 or newer.

```powershell
New-Item -ItemType Directory -Path my-edit/blueprints -Force
Copy-Item blueprints/depth_sandwich_hero.json my-edit/blueprints/
$mask = node bin/cue.js extract_matte --project my-edit --file assets/speaker.mp4 --end-ms 3000 | ConvertFrom-Json
$slots = @{
  footage = "assets/speaker.mp4"
  matte = $mask.matte_src
  headline = "IDEAS"
  accent_text = "stay"
  accent_color = "#6ee5b9"
} | ConvertTo-Json -Compress
node bin/cue.js apply_blueprint --project my-edit --slug depth_sandwich_hero --slots $slots
```

The two footage slots must refer to matching video and luma assets. Replacement footage starts at source frame zero. The saved defaults refer to the proof project's trimmed source and its generated matte. Replacing only the text or color there preserves the edit.

## Build a sandwich from primitives

1. Add a background video with `add_video`. Finish its silence cuts, speed changes and holds first.
2. Run `node bin/cue.js extract_matte --project my-edit --item-id speaker`. Supply either `item_id` or `file`. An item follows its visible edit. Explicit `start_ms` or `end_ms` select a continuous range in source time.
3. Place artwork above the background, then a muted copy of the edited speaker above the artwork. Add a muted video using the returned `matte_src`, starting at source time zero. Match its position, size, crop, timeline start and duration to the speaker.
4. Call `set_layer_matte` with the speaker copy as `item_id`, the matte video as `source_id` and `mode` set to `luma`. Cue hides the matte source automatically. Add captions and gesture marks in front.

The grayscale MP4 lives in `.cue/cache/mattes/` under the project. Its key includes the source content, timing, model revision, frame rate and all edge settings. The defaults are 0.75 source pixels of erosion, 1.25 pixels of feather and 0.35 temporal smoothing. Each cut resets the smoothing history. Increase `erode_px` for light spill or reduce `temporal_smooth` for very fast movement. See `node bin/cue.js help extract_matte` for the same schema exposed by Cue MCP.

## Rebuild and inspect the proof

Use Node 20 or newer, FFmpeg with libx264, ffprobe and Playwright Chromium. Run `npm ci` and `npx playwright install chromium` on a fresh checkout. Run `npx tsc --noEmit` followed by `npm test` for the sequential suite, or `npm run test:e2e` for the proof alone. The proof rebuilds `out/proof-project` and saves the blueprint through `save_blueprint`. It writes the MP4, nine-frame filmstrip, four full-resolution stills and measurements to `out/v0.2-proof*`. Inspect the pixels as well as the measurements. The JSON reports matte preparation, rendering speed and overall export speed separately.

Both `auto` and `local` for `extract_matte` run a CPU SegFormer B0 human parser with edge-aware matting. The pinned quantized ONNX model is 4,384,537 bytes. No API matte backend is configured. The proof explicitly selects `media_hear --provider compact-en`, a local English Whisper Tiny CPU decoder with a 24-second context and 24,874,571 bytes of Q4 weights. It uses the optional native binding for the current platform. Models download on first use and reuse the Transformers file cache. A portable project may supply the checked English weights at `.cue/cache/models/whisper-tiny.en-q4_0-24s.bin`. No footage or audio leaves the computer with these providers. The default automatic speech provider can use Groq when configured.

Chromium uses D3D11 on Windows, Metal on macOS and automatic backend selection elsewhere, with SwiftShader fallback. Set `CUE_ANGLE_BACKEND` to override that choice.
