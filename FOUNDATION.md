# Cue Execution Foundation

## Status

The pre-reset editor and Space UI are archived at `archive/v0.3-pre-reset`.
The editor layer has been removed from the working tree. The low-level renderer and media runtime still require decoupling before this foundation can build independently.

## Intended boundary

- `src/renderer/` contains the headless Chromium/WebGL compositor, shaders, frame renderer, isolation passes, typography rasterization, and export-facing frame assembly.
- `src/media/` contains FFmpeg/ffprobe integration, decoding, sampling, audio DSP, integrity checks, and export.
- Root-level shared code must be reduced to pure color, math, path, typography, identity, and a minimal render/export contract.

## Current migration blocker

The renderer and media graph still import editor-level modules including `schema.ts`, `store.ts`, `tokens.ts`, `optics.ts`, `world.ts`, `lanes.ts`, `effects.ts`, `graphics.ts`, and `materials.ts`. These imports must be replaced by the minimal contract and pure kernels before `npm run typecheck` can pass.

## Verification target

After decoupling, add foundation-only tests for media probe/decode, WebGL still rendering, 48 kHz audio mixing, and BT.709/PTS-verified MP4 export. Run `npm install`, `npm run typecheck`, and `npm test`.
