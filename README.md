# Cue

Cue edits a revisioned graph through a headless TypeScript API or CLI. Both accept Cue source and JSON graph mutations. It renders PNG, WAV and MP4 locally. Only explicitly authorized speech requests leave the machine.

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
| `apply` | Explicit `base` with a Cue `source` string or a mutation using `add`, `set`, `unset` and `remove`. Validates the candidate and publishes atomically. A `null` value clears an authored optional field. |
| `prepare` | Explicit `base`, named `targets` and a project `range`. Binds only the required source observations. Check both the reply state and each task's valid intervals. |
| `inspect` | Optional `rev`, `id` or `path`, and `at`. With no target, returns the graph. A named query returns authored and effective values, drivers, evidence, gaps and paths. |
| `explain` | A property `path`, `at` and optional `rev`. Returns the base, motion and relationship contributions in evaluation order, transform, final value and pinned evidence. |
| `measure` | Optional `rev`, a Cue `expression` or a target and `what`. Request `box`, `outline`, `coverage`, `value`, `source`, `words`, `pauses`, `transients`, `track`, `at_depth` or `projection`. Use `time` or `plan` with `at` alone. |
| `render` | Required `rev`, `kind`, `out`. PNG needs `at`. MP4 and WAV accept a `range` and default to the project interval. Outputs are checked before publication. |

Carry the returned `rev` forward as the next mutation's `base`. A stale base fails with `revision_conflict`. A rejected transaction keeps the previous HEAD. `pending` means more evidence is needed. `partial` means some intervals or dependent uses remain unsupported. Check `diagnostics` before proceeding. An inactive or unsupported sample cannot silently hold an earlier track position.

### Author in Cue

For a project at revision 0, save this block as `edit.cue` and run
`node --import tsx src/cli.ts --project $p --request edit.cue --base 0`.
The equivalent API request is `{op:"apply", base:0, source}` with the file contents as a string.

```cue
hit = event(3f, peak=6f, release=14f)
title = compose.text("Test", size=52px, at=hit.start)
couple(hit) {
  pop = drive(title.scale, [(0f,.5),(on_peak,1.3),(on_release,1)])
  sharp = drive(title.blur, [(0f,8px),(on_peak,2px),(on_release,0px)])
}
```

Each line below is a separate JSON request. Read queries leave the revision unchanged.

```jsonl
{"op":"apply","base":1,"source":"change: hit.peak = 8f\nchange: title.char[0].fill = #D50A18"}
{"op":"explain","path":"title.scale","at":"11f"}
{"op":"measure","expression":"box(title.char[0],t).center","at":"11f"}
```

Use `box(x)` for authored parent-space ink and `box(x,t)` for projected ink at the requested instant. Other geometry queries include `length`, `point`, `tangent`, `project`, `unproject`, `distance` and `overlap`. Expression results are in `result.value`. In an explanation, `order` gives the relative position of each contribution across both arrays.

Constructor IDs survive revisions. Value aliases are local to a block. Cue reports masked base edits in `result.masked` with the driver and key path. Use `change: pop = remove()` to release the channel or `change: tags.b.fill = inherit()` to restore an inherited value. Diagnostics include one-based lines and columns. See [the one-second Cue smoke test](tests/slice5.ts) for speech anchors, named attachments, typed tools, ordered slots and spatial effects. Run it with `node --env-file=.env --import tsx tests/slice5.ts` to submit one second of audio to Groq and check the delivered revisions.

### Inspect and revise a clip

A single `{"op":"inspect","id":"talk"}` returns `result.clip` with source and output ranges, start and end references, named tracks, mattes and reconstructed scenes, plus prepared words and pauses. Each full word has a reusable `anchor`, source range, output range and peak time. For per-frame UV and projected positions use `measure` with `what:"track"`, the track ID and an instant.

This request authorizes sending one second of the example's audio to Groq. Set `GROQ_API_KEY` in the backend environment. Omitting `allowRemote` restricts speech lookup to previously saved receipts.

```json
{"op":"prepare","base":1,"targets":["speech:talk","speaker"],"range":["0s","1s"],"language":"en","allowRemote":["speech"]}
```

The JSON equivalent of `change: title.fill = "#00ff00"` on an existing title is `{"op":"apply","base":2,"set":[{"path":"title.fill","value":"#00ff00"}]}`. Supply the current revision. An unchanged frame reuses its cached pixels.

Run `node --env-file=.env --import tsx tests/slice1.ts` for a one-second mechanical test using the supplied portrait clip. This explicitly submits that second of audio to Groq. The regular test suite runs offline. Run `node --import tsx tests/slice3.ts` for the local portrait and roof checks. Each clip lasts one second. Run `node --import tsx tests/slice4.ts` for one-second optics, extrusion and retiming checks.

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

## Linked edits

Send these objects in an `apply` request's `add` array. The example takes an existing hand track and a flat collection. The field reads each member's pre-driver center in the same canvas as the hand.

```json
[
  {"type":"add_tool","id":"lift","version":1,"params":{"hand":"track","labels":"collection","amount":"number"},"body":[
    {"type":"field","id":"weight","items":"$labels","expression":"1 - smoothstep(0, 330, distance(p, $hand.xy))"},
    {"type":"property_relationship","id":"rise","target":"$labels.position.y","expression":"-$amount * @weight","mode":"add"}
  ]},
  {"type":"use","id":"wave","tool":"lift@1","args":{"hand":"wrist","labels":"tags","amount":64}}
]
```

- `$name` reads a typed parameter. `@local` names an output in this instance. Inspect `wave` for its outputs and `wave__rise` for its origin. The version is pinned by digest. Declare a new version to change a definition.
- Use `set:[{path:"wave.amount",value:96}]` to change the argument. Edits to generated properties survive argument changes. Use `unset:["wave__rise.expression"]` to revert an override, or `remove:["wave"]` to delete an instance with its outputs. References left behind are reported with their owners.
- A motion or numeric relationship can use `mode` of `replace`, `add` or `multiply`. At most one replacement sets the base. Layered motions run in declaration order, followed by layered relationships. Hermite accepts `ease:{"hermite":[v0,v1]}` in units per second or `"hermite"` for zero slopes.
- Expressions support arithmetic, vectors, `dot`, `cross`, `normalize`, `length`, `distance`, `clamp`, `lerp`, `smoothstep`, `sin` and `cos` in radians, `random(seed,key)`, `sample(path,t)` and `velocity(path,t)`. Time is in seconds. Velocity uses a centered difference with one-sided endpoints. Fields expose `p`, `i`, `n`, `t` and the stable slot `key`. Use a field ID in a relationship to join matching keys. Use plain identifier names in expressions.
- Each expression permits 256 syntax nodes, depth 24, 16 explicit sample or velocity calls and 2,048 scalar operations. A tool permits 128 slots per constructor, 8 levels and 2,048 generated nodes, including nested pinned tools.

## Drawing and transitions

- A local vertical fill uses `{"gradient":["#ff0000","#0000ff"]}`. A live screen-registered fill uses `{"picture":"host"}`. Stroke `trim:[start,end]` uses arc-length fractions. Text `spans:[{range:[0,2],font:"body",fill:"#ff0000"}]` address logical graphemes, with an exclusive end. Distribute `title.words` or `title.chars` in the text's local coordinates.
- Keep a video occurrence available with `show:false`. Place its picture with `{type:"compose.video",id:"screen",clip:"host",parent:"panel"}`. Audio stays on the original occurrence. A plate's `size` is its live local canvas in pixels. Set `width` in stage units inside an unbound group.
- Transition nodes take sibling IDs `a` and `b`, `at` and `until`. Only A paints before the interval, only B afterwards. The default dissolve interpolates linear premultiplied color. For a mask use `keep:"title.word[0].coverage"`, optional pixel `expand` (negative erodes), `tint` and `mix`. Expansion requires vector coverage. Both pictures must cover the interval. Audio remains independent of the cut.

## Lenses, lighting and solid geometry

Add these nodes to a shot with a prepared reconstruction `room` of `talk` and a face track `head`.

```json
[
  {"id":"lens","type":"depth_blur","target":"talk","scene":"room","focus":{"track":"head"},"gain":24,"limit":16},
  {"id":"key","type":"world_light","target":"talk","scene":"room","space":"view","pos":[-0.3,-0.15,0.5],"color":"#ffffff","power":0.4,"reach":0.5,"softness":0.02,"shadows":"visible"}
]
```

- A source lens covers the source and graphics registered to that scene. For a stage, set `target` to a spatial group or object and supply `camera` instead of `scene`. Focus accepts positive optical Z, a lifted track, or `{"object":"card"}` for a center in the same view. Animate `lens.focus` with numeric keys. Gain and radius limit use design pixels.
- Specify one `pos` or a nonzero `direction` toward a distant source. Point `reach` and `softness` use scene units. Directional softness is in radians. Use `space:"subject"` and `anchor:"head"` for a point relative to a lifted track. World coordinates use the stage camera pose. On captured video they require an explicit `motion:"fixed"` declaration on the reconstruction.
- Captured illumination adds in linear light. `shadows:"visible"` uses observed depth crossings. Offscreen and unknown paths remain unblocked. Contact occlusion affects the optional `ambient` fraction only. Default `shadows:"none"` skips visibility. A zero-power light and a zero-gain lens bypass their passes.
- On spatial text and shapes, positive `extrusion` extends the contour along local +Z. Walls and faces participate in focus, direct lighting and depth tests. A flat canvas requires a camera for extrusion.

## Retiming

A video or audio `map` pairs occurrence-local time with absolute source time. It replaces `src` and `rate`. Set it in one edit.

```json
{"op":"apply","base":2,"set":[{"path":"talk.map","value":{"ramp":[["0s","0s"],["0.5s","0.25s"],["0.75s","0.75s"]],"hold":{"knots":[["0.75s","0.75s"],["1s","0.75s"]],"audio":false}}}]}
```

A continuous map can use just the knot array. Named segments must meet at local endpoints and can jump in source time. The incoming segment owns the seam. Positive speeds preserve pitch at the mapped 48 kHz sample boundaries. Reverse or held sections require `audio:false` on that segment or on the whole occurrence.
