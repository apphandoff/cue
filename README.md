# Cue

Cue edits a revisioned graph through a headless TypeScript API or JSON CLI. It renders PNG, WAV and MP4 locally. Only explicitly authorized speech requests leave the machine.

## Install in a new checkout

Use Node.js 20 or later, FFmpeg and ffprobe on PATH with libx264, AAC and the setts bitstream filter. Rendering requires Chromium with WebGL2 and floating point color buffers. Vision uses Python 3.11 with CPU inference or optional DirectML for depth. Run the following from the checkout root on Windows.

```powershell
npm ci
npx playwright install chromium
py -3.11 -m pip install -r src/vision/requirements.txt
py -3.11 src/vision/install.py face pose hand rvm
npm run build
npm test
```

For local depth on Windows, run `py -3.11 src/vision/install.py depth --directml`. Omit `--directml` for CPU inference in a new checkout. Run `node --import tsx tests/slice2.ts` to check a one-second spatial edit on the supplied portrait clip.

The installer checks the pinned model digests. Only the installer downloads checkpoints. An installed Chromium executable can be selected with `CUE_CHROMIUM_PATH`. The tested Windows renderer uses ANGLE D3D11. Use `CUE_ANGLE_BACKEND` to select another available ANGLE backend.

## Send requests

```powershell
$p = "scratch/example/edit"
node --import tsx src/cli.ts --project $p --request examples/create.json
node --import tsx src/cli.ts --project $p --request examples/take.json
'{"op":"inspect","id":"talk"}' | node --import tsx src/cli.ts --project $p --request -
```

The CLI writes one JSON reply to stdout and progress to stderr. With TypeScript, import `execute` from `src/backend.ts` and call `await execute(projectDirectory, request)`. The optional third argument accepts `signal` and `onProgress`.

| Operation | Input and result |
| --- | --- |
| `create` | A format, named assets and fonts. Paths are relative to the working directory or the request's `root`. Returns revision 0. |
| `apply` | Explicit `base` with `add`, `set` or `remove`. Validates the candidate and publishes atomically. A `null` value clears an authored optional field. |
| `prepare` | Explicit `base`, named `targets` and a project `range`. Binds only the required source observations. Check both the reply state and each task's valid intervals. |
| `inspect` | Optional `rev`, `id` or `path`, and `at`. With no target, returns the graph. A named query returns authored and effective values, drivers, evidence, gaps and paths. |
| `measure` | Optional `rev`, a target and `what`. Request `box`, `outline`, `coverage`, `value`, `source`, `words`, `pauses`, `transients`, `track`, `at_depth` or `projection`. Use `time` or `plan` with `at` alone. |
| `render` | Required `rev`, `kind`, `out`. PNG needs `at`. MP4 and WAV accept a `range` and default to the project interval. Outputs are checked before publication. |

Carry the returned `rev` forward as the next mutation's `base`. A stale base fails with `revision_conflict`. A rejected transaction keeps the previous HEAD. `pending` means more evidence is needed. `partial` means some intervals or dependent uses remain unsupported. Check `diagnostics` before proceeding. An inactive or unsupported sample cannot silently hold an earlier track position.

### Inspect and revise a clip

A single `{"op":"inspect","id":"talk"}` returns `result.clip` with source and output ranges, start and end references, named tracks, mattes and reconstructed scenes, plus prepared words and pauses. Each full word has a reusable `anchor`, source range, output range and peak time. For per-frame UV and projected positions use `measure` with `what:"track"`, the track ID and an instant.

This request authorizes sending one second of the example's audio to Groq. Set `GROQ_API_KEY` in the backend environment. Omitting `allowRemote` restricts speech lookup to previously saved receipts.

```json
{"op":"prepare","base":1,"targets":["speech:talk","speaker"],"range":["0s","1s"],"language":"en","allowRemote":["speech"]}
```

The JSON equivalent of `change: title.fill = "#00ff00"` on an existing title is `{"op":"apply","base":2,"set":[{"path":"title.fill","value":"#00ff00"}]}`. Supply the current revision. An unchanged frame reuses its cached pixels.

Run `node --env-file=.env --import tsx tests/slice1.ts` for a one-second mechanical test using the supplied portrait clip. This explicitly submits that second of audio to Groq. The regular test suite runs offline.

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
- Use a `matte` on the video and set a sibling graphic's `behind` to the matte ID. Use the video's `cutout` for isolation. See [local vision](docs/vision.md).
- For sidechain ducking, set `duck` to the speaking occurrence's ID on the quieter track. Optional `reduction` sets the maximum attenuation in dB and defaults to 8. See [sound](docs/sound.md).
- PNG defaults to sRGB and can request BT.709. Movies use BT.709 SDR H.264 with interframe prediction and 48 kHz AAC when sound is present. WAV is stereo float PCM at 48 kHz. Preview sizes must preserve the design aspect ratio. MP4 dimensions must be even. `cache` on MP4 and WAV accepts `use`, `refresh` or `off`. The cache holds independent YUV420p frames at 1.5 bytes per pixel. Exports use lossless H.264 compression of those frames.

## Events and collections

An event's `peak` and `release` are durations from `at` with `0 <= peak <= release`. Event-linked channels use relative times or `on_peak` and `on_release` with optional signed offsets. The channel adds `offset` and the zero-based slot rank times `stagger`. A single `set` on `hit.peak` retimes all linked channels. Invalid key order rejects the transaction.

The following objects can be added together in a flat project.

```json
[
  {"type":"event","id":"hit","at":"1f","peak":"4f","release":"12f"},
  {"type":"shape","id":"dots","geometry":"rect","size":[10,10],"fill":"#ffffff","rotation":{"each":{"a":0,"b":45}}},
  {"type":"distribute_collection","id":"row","items":"dots","rule":"line","start":[50,50],"step":[20,0]},
  {"type":"motion","id":"fade","target":"dots.opacity","event":"hit","stagger":"1f","keys":[{"at":"0f","value":0},{"at":"on_peak","value":1},{"at":"on_release","value":0}]}
]
```

`each` creates ordered slots with stable member IDs. Existing objects can instead share a `collection` with `slots: [{key,ref}, ...]` and `defaults`. Setting `dots.a.fill` overrides the shared `dots.fill` even if their values initially match. Reordering slots changes the stagger and layout while retaining the member references.

Distribution adds to each member's position. Use `line` with `start, step`, `grid` with `start, columns, cell`, `path` with an SVG path sampled by arc length, `ellipse` with `rx, ry` and optional tilt, or a camera-aligned `orbit` with `rx, ry, rz`. The last two accept `center`, `phase` and `sweep` in degrees for the angles. Choose `facing` from `fixed` (default), `camera` or `tangent`. A distribution remains editable by ID.
