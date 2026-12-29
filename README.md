# Cue

Cue is a headless, revisioned editor for SDR talking-head footage. Send one JSON object per call. The same evaluator resolves word timing, tracking, artwork, camera projection and shutter samples for measurements, PNGs and movies.

Start with [the nine-line direction](examples/direct.json) and [the four-field revision](examples/revise.json). The shorter example doubles the headline length. The red R stays on RACE even though it moves from glyph 6 to glyph 17. [The longer edit](tests/desk.ts) times a hand accent, a background insert, a moving score ticket and a comparison to the desk recording.

[The gesture example](examples/gesture/README.md) puts CODE behind the presenter and ties a moving `</>` to his fingertip. Inspect the accent, then shift its entrance and offset together without rewriting either motion channel.

## Run the supplied take

Use the repository root as the working directory. This checkout has the supplied footage under `_test`. Choose a fresh run name for each new project.

```powershell
node --import tsx tests/caller.ts my-cut
node --import tsx tests/desk.ts my-film all
node --import tsx tests/desk-compare.ts my-film
```

The first command launches a fresh CLI process for every operation. It can reuse verified source observations from `_test/runs/desk`. Add `--recompute` to calculate vision again. The full film builds its own vision artifacts. Both runners can reuse the saved Groq receipts in `_test/runs/first-speech`. A cache miss requires the environment variable `GROQ_API_KEY` and the explicit runner flag `--allow-groq`. Never put a key in a project or request.

The film directory contains `original.mp4`, `revised.mp4`, `mix.wav`, `revised.wav`, stills, the full inputs and replies in `requests`, and the editable project in `edit`. The comparison runs muted playback in Chromium at normal speed and uses FFmpeg to decode every presentation, check hashes and measure sync against the original recording. It writes `change.png`, `comparison.json` and playback reports.

### Three-clip Stage A proof

The completion-gate runner exercises the same public JSON calls on desk, kitchen and park. Use a fresh run name and reuse only verified local provider receipts. Groq is opt-in on a cache miss.

```powershell
node --import tsx tests/completion-gate.ts kitchen my-kitchen --reuse stage-a-kitchen-native
node --import tsx tests/gate-compare.ts my-kitchen
node --import tsx tests/gate-visual.ts my-kitchen
```

The reviewed proof is under `_test/runs/stage-a-desk-proof`, `_test/runs/stage-a-kitchen-cut` and `_test/runs/stage-a-park-final`. `comparison.json`, `notes.md` and `requests` are the inspection surface. `--allow-groq` is required only when a verified receipt is unavailable. Do not place `GROQ_API_KEY` in a project or request.

To export saved pins again, run `node --import tsx tests/desk.ts my-film rerender` followed by the comparison command. No new speech or vision request is needed.

## Install in a new checkout

Use Node.js 20 or later, FFmpeg and ffprobe on PATH with libx264, AAC and the setts bitstream filter. Rendering requires Chromium with WebGL2 and floating point color buffers. Vision uses Python 3.11 on CPU. Run the following from the checkout root on Windows.

```powershell
npm ci
npx playwright install chromium
py -3.11 src/vision/install.py face pose hand matting --runtime --dir .models/vision
npm run build
npm test
```

The installer checks the pinned model digests and creates a Python environment in `.models/vision/.matting-runtime`. Only the installer downloads checkpoints. An installed Chromium executable can be selected with `CUE_CHROMIUM_PATH`. The tested Windows renderer uses ANGLE D3D11. Use `CUE_ANGLE_BACKEND` to select another available ANGLE backend.

## Send requests

```powershell
$p = "_test/runs/example/edit"
node --import tsx src/cli.ts --project $p --request examples/create.json
node --import tsx src/cli.ts --project $p --request examples/take.json
'{"op":"inspect","id":"speaker"}' | node --import tsx src/cli.ts --project $p --request -
```

The CLI writes one JSON reply to stdout and progress to stderr. With TypeScript, import `execute` from `src/backend.ts` and call `await execute(projectDirectory, request)`. The optional third argument accepts `signal` and `onProgress`.

| Operation | Input and result |
| --- | --- |
| `create` | A format, named assets and fonts. Paths are relative to the working directory or the request's `root`. Returns revision 0. |
| `apply` | Explicit `base` with `add`, `set` or `remove`. Validates the candidate and publishes atomically. A `null` value clears an authored optional field. |
| `prepare` | Explicit `base`, named `targets` and a project `range`. Binds only the required source observations. Check both the reply state and each task's valid intervals. |
| `inspect` | Optional `rev`, `id` or `path`, and `at`. With no target, returns the graph. A named query returns authored and effective values, drivers, evidence, gaps and paths. |
| `measure` | Optional `rev`, a target and `what`. Request `box`, `outline`, `coverage`, `value`, `source`, `words`, `pauses`, `transients`, `track` or `projection`. Use `time` or `plan` with `at` alone. |
| `render` | Required `rev`, `kind`, `out`. PNG needs `at`. MP4 and WAV accept a `range` and default to the project interval. Outputs are checked before publication. |

Carry the returned `rev` forward as the next mutation's `base`. A stale base fails with `revision_conflict`. A rejected transaction keeps the previous HEAD. `pending` means more evidence is needed. `partial` means some intervals or dependent uses remain unsupported. Check `diagnostics` before proceeding. An inactive or unsupported sample cannot silently hold an earlier track position.

### Prepare the example

After [creation](examples/create.json) and [the take](examples/take.json), the following are four separate requests. The first authorizes sending the mapped 12 seconds of audio to Groq whisper-large-v3. Omit `allowRemote` for a local receipt-only lookup. Transcription never runs during import.

```json
{"op":"prepare","base":1,"targets":["speech:talk"],"range":["0s","12s"],"language":"en","allowRemote":["speech"]}
```
```json
{"op":"prepare","base":2,"targets":["face"],"range":["0f","93f"]}
```
```json
{"op":"prepare","base":3,"targets":["finger"],"range":["18f","52f"]}
```
```json
{"op":"prepare","base":4,"targets":["speaker"],"range":["13f","89f"]}
```

Send [direct.json](examples/direct.json), inspect the result and export revision 6. Then send [revise.json](examples/revise.json) and export revision 7. The original remains available. The example deliberately trims to the first 93 frames, so export that interval.

```json
{"op":"render","kind":"mp4","rev":6,"range":["0f","93f"],"out":"_test/runs/example/original.mp4"}
```
```json
{"op":"inspect","rev":7,"path":"title.part[p1]","at":"42f"}
```
```json
{"op":"render","kind":"mp4","rev":7,"range":["0f","93f"],"out":"_test/runs/example/revised.mp4"}
```

## Authoring conventions

- Time intervals include the start and exclude the end. Use `"12f"`, `"2.9s"`, `"4ms"`, `"240sample"` or exact seconds as `[numerator,denominator]`. Frame units use project fps. `src` addresses the source timeline. The decoder selects actual presentation PTS, respecting display rotation and stream origin. MP4 starts must be frame aligned. Its last frame may be shorter.
- A video occurrence uses a registered `asset`, optional `src`, `at`, `until`, positive `rate` and `audio`. Gain is in dB, pan is −1 through 1, and `fade` is a pair of durations. A nested video contributes production audio only during its parents' live interval. Separate audio objects use the same clock.
- Use `"word:best.start-1f"`, `"title.end"` or `{"clip":"talk","word":"head","nth":2,"offset":"-6f"}`. For several speaking clips, name the clip. Word ordinals, pauses and transients start at 1. A token from `measure` can be used instead of a word. Pauses use speech evidence. Prepare `transient:talk` for measured audio transients. Missing or disputed words return diagnostics.
- Flat position is in design pixels from the top left, with positive Y down. Rotation is in degrees. Text and shapes default to their ink center. Use one of text `width` (fit visible ink) or `size` (em pixels), tracking in em, leading as a multiplier, and `weight` for stroke width. Font face weight belongs to registration. Shapes accept `rect`, `ellipse` or absolute paths starting with `M`, followed by `L`, `Q`, `C` and optional `Z`. Images and videos accept `cover` or `contain`.
- Inspect a node at a word or frame before changing it. `writable` lists direct edit paths, `animatable` lists available channel targets and `drivers` shows existing channels with authored and resolved keys. Anchoring keys to the node's start lets one timing edit move several channels together.
- `word[i]`, `char[i]` and `glyph[i]` are zero-based text selections. The graph binds authored selections to stable part IDs. Query `title.glyph[4].outline` or `title.glyph[4].coverage`. A mask reads live coverage. An ambiguous or deleted selected glyph requires an explicit repair.
- A channel has its own ID, a target and at least two ordered keys. Available eases are `linear`, `smooth`, `out`, `step`, `{"bezier":[x1,y1,x2,y2]}` and `{"spring":[frequencyHz,dampingRatio,velocity]}`. Change the channel keys to revise a driven property. Colors use sRGB inputs. Blending, blur, glow, grade, grain, shadow and opacity operate in linear premultiplied color.
- Camera position and authored depth use scene units. A camera at the origin projects X and Y around the frame center with scale `focal / Z`. Angles and shutter are in degrees. Use a `plate` group with an explicit pixel size for a live nested surface, or an `unbound` camera group for independently ordered depths. Separate cameras and flat overlays delimit ordering groups.
- Seeds, corners and prompt points are normalized upright source UVs. A track without a pinned `ref` starts a new witness at each prepared interval. Prepare separate intervals across cuts. A `plane` track returns a homography from the unit square to source UV. Follow and lock take positional tracks. Follow offsets and lock anchors use output pixels. Lock rejects exposed borders.
- `rvm` is a zero-click preview. Prompted separation uses `edgesam-matanyone-e` with a seed and optional positive and negative points. The default flow is `neuflow-v2`. Explicitly request `"flow":"dis"` for OpenCV DIS. Set a video's `cutout` to a matte ID for isolation. Set a sibling graphic's `behind` to that ID for insertion into a flat video of one principal person.
- An insertion uses native soft alpha, signed foreground and complementary background residuals, confidence and validity. Fully opaque pixels need no hidden wall color. Unsupported mixed pixels under projected ink return `background_unsupported`. Change the location, interval or prompts. A ready matte alone cannot guarantee support for all artwork.
- PNG defaults to sRGB and can request BT.709. Movies use BT.709 SDR H.264 with independent frames and 48 kHz AAC when sound is present. WAV is stereo float PCM at 48 kHz. Preview sizes must preserve the design aspect ratio. MP4 dimensions must be even. `cache` on MP4 and WAV accepts `use`, `refresh` or `off`. Independent pictures trade larger files for exact reuse across revisions.

For a second source, see [the rotated kitchen run](tests/kitchen.ts). [Native separation](tests/desk-separation.ts) checks the real residual equation and unsupported edges. [Fractional delivery](tests/delivery-roundtrip.ts) checks masks, filters, noninteger rates and cache behavior. [The plate proof](tests/plates.ts) exercises rigid tracking, image registration, nested live video and separate audio.
