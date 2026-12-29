# Execution · Recover the useful machinery and draw the first real frame

## 1. Starting conditions and the first result

The checkout is an ESM TypeScript project with Node ≥20, TypeScript, tsx, Playwright, esbuild, Sharp, FFmpeg integration and packaged fonts. The current `build` and `typecheck` scripts both run `tsc --noEmit`. There is no test or Cue command yet. The editor was removed, but renderer and audio entry points still import deleted modules. The archive mentioned in the root foundation note is historical context. Do not restore old project or operation semantics.

Start by decoding a **short, real continuous interval of the desk speaker**. Choose a displayed source sample, overlay a transformed antialiased vector, mix its synchronous voice, draw a still and encode the same passage. Carry this through public Cue authoring as soon as the first execution call works. This work earns the exact boundary between evaluator and renderer. A second test-only path is disposable.

### Proposed in-memory boundary

```text
SampleRef   = {assetDigest, stream, displayID, pts, timeBase, uprightMap, cropUV}
Exposure    = {time, weight, views[], draws[], effects[], composites[]}
FramePlan   = {revision, frameIndex, designSize, outputSize, workingColor, exposures[]}
Draw        = {id, part?, parent, order, primitive, transform, basis, camera?,
               bounds, coverage, paint, opacity, source?, mesh?, evidence[]}
AudioSpan   = {occurrence, source, outStartSample, outEndSample, sourceKnots,
               gains, pan, fades, sidechain?, filterSupport}
OutputPlan  = {revision, range, fps, audioHz, profile, inputs, versionDigests}
```

These are transient evaluated records. Keep their minimum information, choosing compact numeric buffers in the hot path where useful. No token lookup, story logic or editor objects inside the GPU or DSP boundary. Keep driver values and evidence IDs available for diagnostics. Provide a single sequence a developer can follow from `execute` through evaluation to draw or mix without a registry of per-style operations.

## 2. Extraction map for this checkout

Paths below are relative to `src`. Inspect the actual implementation before retaining a helper. The presence of a file or shader is not evidence that it already satisfies the contract.

| Existing work | Keep or extract | Cut or replace |
|---|---|---|
| `file-identity.ts`, `color.ts`, `path.ts`, `math.ts` | File stamp for cheap invalidation, color conversions, path and curve primitives with known conventions. | Stamp alone is not media identity. Remove math's lane, shot, world, project, legacy easing and optics dependencies. Retain original curves for precision outlines. |
| `typography.ts`, `renderer/ink.ts` | Font plumbing, raster upload and useful segmentation. | `TypeDesign`, text templates, regex word splitting, collision moves and CSS measurements cannot be the authored glyph model. Use [picture.md](picture.md). |
| `media/ffprobe.ts`, `iso.ts`, `sampling.ts`, `decode.ts`, `hevc.ts` | Probe, packet tables, codec descriptions, source window cropping, seek and access-unit scheduling. | `rotationOf` drops sign. `sampleClock.nearest` uses floating ms and a midpoint. `decodeJobs` slices a URL and parses integer ms. Carry `SampleRef` directly. Never infer identity from string offsets. |
| `renderer/decoder.ts`, `browser.ts`, `page.ts` | DecodeBatch resource lifetime, isolated file transport, headless GL context and encoder transfer. | Remove `walkItems`, old store paths, project walkers, DOM inspection and old stage bootstrap. Expose a bounded headless draw/encode path. |
| `renderer/mat.ts`, `types.ts`, `direct.ts`, `pack.ts` | Column-major matrix arithmetic, projected plane kernels, command packing and batching. | `localMatrix` imports legacy Pose, `persp` carries a different Z convention, `inv3` substitutes for a singular determinant. Replace these assumptions. `FrameScene` and `NodeScene` do not define the new contract. |
| `renderer/gl.ts`, `shaders.ts`, `isolation-shaders.ts`, `material-shaders.ts` | RGBA16F target lifetime, linear source-over, texture reuse, filter kernels and export readback. | Remove mandatory HTMLElement maps from the render signature. Add true mesh rasterization, explicit coverage, optical Z and multiple surviving samples. A projected rectangle shader alone cannot film intersecting geometry. |
| `renderer/scene.ts`, `trajectory.ts`, `world.ts`, `splice.ts`, `measure.ts` | Salvage proven independent font resolution, crop, geometry or motion arithmetic. | Replace the scene builder, legacy unit timing, lens tracks, splices, auto-layout and lint-centric queries with evaluated plans. Exposure, measurement and render share one computation. |
| `media/audio.ts`, `varispeed.ts`, `sfx.ts` | DSP kernels, filter construction, loudness measurement, time stretch and FFmpeg process handling. | `collectAudio` and `mixAudio` consume deleted Project types. Replace collection with explicit sample spans. `duckExpr` based on span boundaries cannot substitute for sidechain RMS. Preserve sound source identity. |
| `media/trimap.ts`, `matte.ts`, `coverage.ts`, `renderer/packet.ts`, `isolate.ts` | Sparse edge representation, foreground residual, confidence, contact sampling, upload caches. | Replace implicit local model selection and old project video items. Prove edge-color reconstruction, signed range, PTS, validity and basis before reusing a packet layout. |
| `media/graph.ts`, `chunks.ts`, `frames.ts`, `slices.ts`, `export.ts`, `integrity.ts` | Content hashes, temporary publication, encoder transport, packet order, container and bitstream checks. | `graph.ts` reads removed `optics.ts` during module initialization. `exportVideo` calls `evaluateProject`. Replace both dependencies and legacy chunk planning. No generated empty imports or catch-and-continue shims. |

Trace imports through auxiliary modules including old review, filmstrip, graphics, GLSL, materials and studio helpers. Extract genuinely used leaf kernels. Retire obsolete code from the active tree. Do not hide dead imports with compiler exclusions, ambient empty types or fake project adapters. Keep strict compilation for all active sources.

## 3. Decode, execute, publish

**Decode.** A displayed sample is selected once in [time.md](time.md). Decode the preceding keyframe and required dependencies in DTS order. Associate decoder outputs with original PTS and display ID. Observe rotation, pixel aspect, crop, bit depth and all color tags. Honor a decoder's applied orientation once. FFmpeg and accelerated paths must agree on a marked asymmetric frame. Treat an unsupported hardware codec as a capability decision. Select the explicit precision-preserving FFmpeg path for unsupported HEVC 4:2:2. Never force 10-bit color through an 8-bit browser image before conversion.

**Color.** Preserve source range, matrix, primaries and transfer separately. Expand limited range using the correct bit depth, undo Y′CbCr matrix and transfer, transform primaries into the project working space and premultiply once. Render in extended linear RGB with BT.709 primaries by default. Preserve negative and bright values until the declared display mapping. Unpremultiply only where the operation needs it, guarded near zero. sRGB assets and authored swatches use the sRGB EOTF. Output SDR MP4 uses the explicit BT.709 transform, range, matrix, 4:2:0 subsampling and dither. Do not mistake primaries for transfer. For unknown transfer report `transfer_unknown`. A caller may register an explicit `color.transfer` interpretation with provenance. Label the result as assumed. Avoid claims about an unidentified camera log curve.

**Execute.** Resolve all visible media, edge and depth dependencies for the sample window. Draw the same plan for still and movie. Use headless WebGL2 with float render targets where supported. Test required precision, extensions and framebuffer completeness. Keep explicit resource ownership. A decoded frame lives through its last referencing subpass then closes. Recycle attachments after the last reader, include filter halos on tiles, bound queues by bytes and backpressure. A lost device aborts unfinished publication. Resume from the last verified range in a fresh context.

```text
evaluate t → acquire decoded samples → source correction and prepared scene attributes
           → local ink / meshes / object effects → per-view visibility and lens resolve
           → explicit group composites / transitions → output-space effects
           → exposure sum → output mapping → PNG or encoder
mix [i,j)  → decode spans plus context → retime → filters / gains / sidechains → PCM
video + PCM → encode and mux with exact rational timing → inspect decoded output → publish
```

**Visibility.** For premultiplied sources A over B, `C=A+(1−A.a)B` for all four components. Ordinary canvas siblings paint in declared order. For spatial content preserve near and far translucent fragments until resolve. Depth peeling per tile is a practical first implementation. Resolve per subpixel with shared lens and shutter transforms. A full-frame plane at one depth cannot replace an unbound group. The additional captured-surface rules live in [optics.md](optics.md).

**Export.** Deliver PNG, 48 kHz PCM WAV and H.264/AAC MP4. Validate even output dimensions for 4:2:0. Keep original frame-rate rational through mux. Never let encoder defaults change cadence or inject soundtrack on a silent job. Decode the result and inspect frame times, range, color tags, audio sample origin and end, actual nonempty frames and expected streams. Verify the bitstream when a container tag could conceal mismatched encoding. Rename the temporary output only after success. Preserve the last valid output on cancellation, unsupported input, disk failure or failed validation. Return reproducible command inputs and exact output metadata.

**Reuse.** Cache decoded frames by source identity, sample and decode interpretation. Cache shape by font and shaping inputs. Cache frame ranges by effective values, media and artifact digests, camera, shutter schedule, filter context, color path and engine revision. Cache sound separately by actual span dependencies. Persistent cache keys must survive a process restart. Unrelated edits preserve valid results. Compare a warm partial render to an independent cold render before relying on reuse.
