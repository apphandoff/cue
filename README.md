# Cue

Cue is a headless, revisioned video editor. Write Cue text, inspect or change any part of the edit, then export PNG, MP4 or WAV. Talking-head edits request local observations automatically. Only explicitly authorized speech requests leave the machine.

## Setup

Use Node.js 20+, Python 3.11 and FFmpeg with ffprobe, libx264, AAC and the setts bitstream filter on PATH. Chromium needs WebGL2 and floating-point color buffers. Run these commands from the checkout root on Windows.

```powershell
npm ci
npx playwright install chromium
py -3.11 -m pip install -r src/vision/requirements.txt
py -3.11 src/vision/install.py face pose hand rvm depth --directml
npm run build
npm test
```

The installer checks pinned model digests. Omit `--directml` for CPU inference. RVM and Depth Anything use FP32. Tracking uses MediaPipe and OpenCV. Set `CUE_CHROMIUM_PATH` to an installed Chromium executable or `CUE_ANGLE_BACKEND` to select an available ANGLE backend.

## A complete local edit

Run once in a fresh project directory. The commands put text behind a speaker, inspect it, revise one field and export a still. Each invocation prints one JSON reply to stdout. Progress goes to stderr unless you pass `--quiet`.

```powershell
function Invoke-Cue { $input | node --import tsx src/cli.ts @args }
$p = "scratch/example/edit"
Invoke-Cue create $p --asset "portrait=_test/sample video to edit (3).mp4" --range "0s,2s"
@'
talk = footage("portrait",src=[0s,2s])
mark = compose.text("HH",size=690px,pos=[540px,600px],behind=talk.speaker)
'@ | Invoke-Cue apply $p --base 0
Invoke-Cue inspect $p talk
Invoke-Cue measure $p "box(mark,t).center" --at 1s
Invoke-Cue explain $p mark.pos.y --at 1s
'change: mark.char[0].fill = #FF0000' | Invoke-Cue apply $p --base 1
Invoke-Cue render $p scratch/example/frame.png --rev 2 --at 1s
```

Check `ok`, `state` and `diagnostics` after each operation. Use the returned `rev` for the next `--base` or `--rev`. A no-op can keep the current revision. Stale writes fail with `revision_conflict` and rejected edits leave HEAD untouched. `pending` means observations are needed. `partial` identifies gaps or unsupported consumers. Check task intervals before rendering. Cue errors include one-based source lines and columns when available.

## Talking-head edits

Each example is a complete Cue block for the registered `portrait` asset. In an existing edit reuse `talk` and omit its declaration.

Orbit three cards around the speaker. Card sizes and optional radii are in relative scene units.

```cue
talk = footage("portrait",src=[0s,2s])
cards = compose.shape("rect",size=[.09u,.06u],fill=each({a:#FFFFFF,b:#00FF00,c:#FF0000}))
ring = distribute_collection(cards,"orbit",center=talk.speaker)
spin = motion(ring.phase,keys=[(0s,0deg),(2s,180deg)])
```

Light the shot from the left. Use `"right"` or a direction vector to aim elsewhere.

```cue
talk = footage("portrait",src=[0s,2s])
lamp = world_light(talk,direction="left",color=#FFB97C,power=.35)
```

Rack focus between the speaker and the background. The speaker follows the face. Focus keys sample the specified depth at the key, using the last visible frame for an end key. Background depth uses the median measured outside the speaker at the scene reference.

```cue
talk = footage("portrait",src=[0s,2s])
lens = depth_blur(talk,focus=talk.speaker)
pull = motion(lens.focus,keys=[(0s,talk.speaker),(2s,talk.background)])
```

`apply` binds missing local evidence and publishes one revision. A title requests only `talk_matte`. Lighting and focus share `talk_scene`. Speaker tracking adds `talk_face`. Existing unambiguous subject selections are reused. Inspect the graph to see the actual IDs. `ring_stage` is an editable spatial parent. Try `change: ring.rx = .24u`, `change: cards.b.fill = #112233`, `change: ring_stage.depth_occlusion.band = .04u` or `change: pull.keys[1].value = 3u`. Query `measure` or `explain` on `lens.focus` at any instant. Explicit evidence declarations and `prepare` remain available for manual control.

## CLI and API

In the examples `Invoke-Cue` expands to `node --import tsx src/cli.ts`. Brackets in command signatures mean optional arguments. Use UTF-8. Paths resolve from the working directory.

| Command | Contract |
| --- | --- |
| `create DIR [--asset name=path] [--range start,end] [--size WxH] [--fps N/D]` | Repeat `--asset` to register inputs. Default 1080×1920, 30 fps, 0–10 s, black, bundled Space Grotesk. `--fps 30` and `--fps 30000/1001` both work. Use JSON for custom fonts, stream selection, color metadata, seed or asset root. |
| `apply DIR [file.cue] --base N` | Reads Cue from stdin if the file is omitted or `-`. Publish all declarations and edits atomically. |
| `prepare DIR TARGET... --base N --range start,end [--language en] [--allow-speech]` | Targets are track, matte, reconstruction or consumer IDs, `transient:clip` or `speech:clip`. Ranges are in project time. `--language` is for speech. |
| `inspect DIR [ID_OR_PATH] [--rev N] [--at T]` | Omit the ID for the graph. Inspect a clip for source and output ranges, anchors, words, pauses and observations. Inspect a node for `writable`, `animatable` and `drivers`. |
| `measure DIR "EXPRESSION" [--at T] [--rev N]` | Returns `result.value`. Defaults to project start. |
| `explain DIR PATH --at T [--rev N]` | Returns base, drivers, relationships, transform, final value and pinned evidence. `order` joins contributions across both lists. |
| `render DIR OUT --rev N [--at T] [--range start,end] [--size WxH] [--cache use/off/refresh] [--lossless] [--verify]` | Extension selects the format. PNG requires `--at`. MP4 and WAV accept range and cache mode. PNG and MP4 accept a proportional size. Put outputs outside DIR. |

Queries default to HEAD. For new word timing, set `GROQ_API_KEY` in the process environment and explicitly authorize upload with `prepare DIR speech:talk --language en --base N --range 0s,2s --allow-speech`. Speech uses Groq `whisper-large-v3` only. Without that flag, speech lookup requires cached receipts. Inspect `talk` and reuse the returned token and timing anchors. Other preparation stays local.

The original JSON protocol accepts a file or stdin. A `.cue` file or raw Cue stdin with `--base` also works.

```powershell
Invoke-Cue --project $p --request edit.cue --base 3
Invoke-Cue --project $p --request request.json
'{"op":"inspect","id":"talk"}' | Invoke-Cue --project $p --request -
```

TypeScript callers use `await execute(dir, request, {signal, onProgress})` from `src/backend.ts`. Options are optional. The CLI and API use the same `Request` and `Reply`. Send `{op:"apply",base,source}` or a direct mutation with `add`, `set:[{path,value}]`, `unset` and `remove`. A null set value clears an optional field. JSON preparation uses `targets`, `range` and optional `allowRemote:["speech"]`. For structured measurements use `what` with `id` or `path` for `box`, `outline`, `coverage`, `value`, `source`, `words`, `pauses`, `transients`, `track`, `projection`, `context` or `legibility`. `at_depth` needs `id`, `scene` and `at`. `time` and `plan` use `at` alone. JSON exports require `kind`, `out` and `rev`. The renderer reuses Chromium between API calls and closes it when idle. For immediate cleanup after a batch, call `await Gpu.shutdown()` from `src/renderer/browser.ts`.

## Cue quick reference

Write one `name = expression` or `change: path = expression` per line. Names start with a letter or underscore and contain letters, digits or underscores. Bind names before reading them. Graph IDs and named attachments survive revisions. Value aliases are local to the source block. Use positional arguments before `key=value` arguments. In the tables `?` marks an optional argument. Omit the question mark in source and use named arguments to skip intervening parameters.

- Values include `"strings"` with JSON escapes, `true`, `false`, `#RRGGBB`, numbers, lists `[x,y]`, pairs `(t,v)` and records `{key:value}`. Colors are sRGB. Blending and filters use linear premultiplied color.
- Use `px` for design pixels, `u` for relative scene or stage distances, `deg` for angles, and unitless ratios or source UVs. Use a common unit across vector components. `m` denotes metres and requires unavailable metric calibration for scene distances. A ratio such as `2m/1m` is unitless.
- Use `s`, `ms` or `f` for time. Frames use project fps. JSON also accepts `"240sample"` and exact seconds `[numerator,denominator]`. Intervals include the start and exclude the end. Add and subtract like units, multiply or divide by a scalar, or divide like dimensions. Shift an instant by a duration. Subtract two instants for a duration.
- Flat positions start at the top left with positive Y down. Ink defaults to its center pivot. A stage camera at the origin projects X and Y about the frame center with scale `focal/Z`. Positive optical Z is ahead of the camera.
- Use `title.word[1]`, `title.char[0]`, `title.glyph[2]`, `title.char[0:3]`, `title.words`, `cards.left` or `cards["left"]`. Text and key indices are zero-based, slice ends exclusive. A character is a logical grapheme. A ligature can span several. Use a complete cluster or `features={liga:false}`.

### Pictures, sound and timing

| Constructor | Inputs and behavior |
| --- | --- |
| `footage(asset,src?,at?,rate?,map?,audio?,show?,fit?)` | Quote the registered asset name. `src=[in,out]` selects absolute source time. `show=false` hides direct paint while retaining audio and evidence. `cutout` takes a matte. |
| `sound(asset,at?,src?,sync?,gain?,pan?,duck?,reduction?,fade?)` | `sync` aligns a source time or `transient(in="asset",nth=1)` to `at`. Also accepts `until`, `rate`, `map` and `audio`. |
| `compose.video(clip,width?,size?,fit?,radius?)` | Picture-only view of a live occurrence. Audio stays on `clip`. |
| `compose.image(asset,width?,size?,fit?,radius?)` | Image and video accept width or `size=[W,H]` with `fit="cover"` or `"contain"`. |
| `compose.text(text,font?,size?,width?,tracking?,leading?,align?,features?,extrusion?,spans?)` | Quote font aliases. Choose em size or fitted ink width. Tracking is in em, leading a multiplier. Align left, center or right. Use `spans=[{range:[0,2],font:"body",fill:#FF0000}]`. |
| `compose.shape(geometry,size?,width?,trim?,radius?)` | Use `"rect"`, `"ellipse"`, `path("M0 0 L10 0 L10 10 Z")` or `title.char[0].outline`. Paths accept absolute M, L, Q, C and Z. `trim=[start,end]` selects stroke arc fractions. |
| `group(mode?,parent?,camera?,pos?,size?,at?,until?,width?,over?)` | `"canvas"` groups children, `"plate"` projects a live pixel canvas of `size` at stage `width`, `"unbound"` keeps 3D children independent. Assign `parent` on children. `over` names a reconstructed camera's source. |
| `camera(focal?,pos?,scene?,shutter?)` | Author focal pixels, 3D position, turn, tilt, yaw and shutter degrees, or use `camera(scene=room)` alone as the reconstructed view. |
| `effects(target,kind,...)` | `"grade"` takes exposure, contrast and saturation. `"grain"` takes rms and optional seed. `"mask"` takes a coverage source and optional invert. `"shadow"` takes offset, blur and color. Bind the effect to edit it later. |
| `transition(a,b,at,until,keep?,expand?,tint?,mix?)` | Dissolve two sibling pictures covering the whole interval. Use `keep=title.word[0].coverage` for a mask. Expansion in pixels needs vector coverage. Audio is independent. |

All pictures accept `at`, `until`, `parent`, `camera`, `pos`, `pivot`, `scale`, `turn`, `opacity`, `blur`, `glow` and `spread`. Spatial pictures also accept `z`, `yaw` and `tilt`. `pos=[x,y,z]` includes depth. Text and shapes accept `fill`, `stroke`, `weight` and spatial `extrusion` along local +Z. Paint with a color, a local vertical `gradient(a,b)` or `picture(clip)` sampled in output coordinates.

Footage and sound accept gain in dB, pan −1 to 1, `fade=[inDuration,outDuration]`, `duck=dialogueClip` and `reduction` in dB. Set a positive `rate` with optional `src`, or use `map=[(0s,0s),(1s,2s),(2s,3s)]`. Knots map local time to absolute source time. Named segments must meet in local time and may jump in source time. Reverse and freeze require `audio=false` on the occurrence or explicit muted segments, for example `map={run:[(0s,0s),(1s,2s)],hold:{knots:[(1s,2s),(2s,2s)],audio:false}}`. Positive rates preserve pitch.

### Motion, collections and tools

```cue
hit = event(3f,peak=6f,release=14f)
tags = compose.text(each({a:"A",b:"B"}),size=36px,pos=[540px,960px])
couple(hit) {
  pop = drive(tags.scale,[(0f,.5),(on_peak,1.3),(on_release,1)],stagger=2f)
}
add_tool lift@1(labels:Collection,amount:Px) {
  weight = field(labels,i+1)
  rise = property_relationship(labels.pos.y,-amount*weight,mode="add")
}
wave = use(lift@1,labels=tags,amount=10px)
```

- `event(at,peak?,release?)` links durations with `0 <= peak <= release`. `motion(path,at?,keys,ease?,mode?,offset?,stagger?)` takes two or more increasing `(time,value)` pairs. Use `keys=...` when omitting `at`. `couple(hit)` contains named `drive(path,keys,ease?,mode?,offset?,stagger?)` channels. Use `on_peak` and `on_release` with optional signed offsets. Each slot adds `offset + i * stagger`.
- Easing supports `"linear"`, `"smooth"`, `"out"`, `"step"`, `"hermite"`, `hermite(start,end)` in units per second, `bezier(x1,y1,x2,y2)` and `spring(frequencyHz,dampingRatio,velocity)`. One `"replace"` sets the base. Layer `"add"` or `"multiply"` motions in declaration order, then relationships.
- `collection({left:a,right:b},defaults?)` orders existing pictures. `each({left:value,right:value})` expands a constructor once per slot, matching every other `each` by identical keys. Other arguments are shared defaults.
- `distribute_collection(items,rule,...)` adds placement to a collection or `title.words` or `title.chars`. Use `"line"` with step, `"grid"` with columns and cell, `"path"` with path, `"ellipse"` with rx, ry and optional tilt, or `"orbit"` with rx, ry and rz. Line and grid accept start. Ellipse and orbit accept center, phase and sweep. Facing is `"fixed"`, `"camera"` or `"tangent"`.
- `field(items,expression)` and `property_relationship(path,expression,mode?)` use `p`, `i`, `n`, `key`, `t` in seconds, `pi`, track `.xy` and property reads. Functions include `dot`, `cross`, `normalize`, `length`, `distance`, `clamp`, `lerp`, `smoothstep`, `sin` and `cos` in radians, `random(seed,key)`, `sample(path,t)` and `velocity(path,t)`. Expressions are bounded to 256 syntax nodes, depth 24, 16 sampling calls and 2,048 scalar operations.
- `add_tool name@version(params) { bindings }` pins a definition. `use(name@version,param=value,...)` creates editable members. Types are Number or Scalar, Px, U, Deg, Time, Boolean, String, Vec2, Vec3, Color, Track, Collection, Video, Matte, Node, Asset and Font. M needs metric calibration. Pass assets and fonts through parameters. Tools permit 128 slots per constructor, 8 levels and 2,048 generated nodes.
- Patch with `change: hit.peak = 8f`, `change: pop.keys[1].value = 1.5`, `change: wave.amount = 12px` or `change: tags.b.fill = #00FF00`. `change: tags.b.fill = inherit()` reverts an inherited override. `change: pop = remove()` removes a channel. Unresolved owners block deletion. Check `result.masked` for base edits hidden by replacement channels.

### Observations, placement and optics

| Constructor | Inputs and behavior |
| --- | --- |
| `word("text",in=clip,nth=1)` | Specify a clip if ambiguous or use `word(token="id",in=clip)`. Word ordinals start at 1. Use `.start`, `.mid`, `.peak` or `.end` when supported. |
| `pause(nth?,in?,after?,min?)`, `transient(nth?,in?)` | Both default to ordinal 1. `after` accepts a word selector. Pauses use speech evidence and transients use local audio analysis. |
| `isolate_subject(clip,seed?,ref?)` | Soft RVM subject matte. Seed and track points use upright source UV in [0,1]. `ref` pins a project instant. |
| `track_person(clip,part,seed?,ref?,subject?)` | Accepts `mirrored`. Use `"face"`, `"head"`, `"person"`, `"chest"`, `"waist"`, `"left_hand"`, `"right_hand"`, pose landmarks, `face.0`–`face.477`, `pose.0`–`pose.32` or either hand's 0–20 landmarks. [Full vocabulary](src/vision/parts.ts). |
| `track_point(clip,seed,ref?)`, `track_surface(clip,corners,ref?,mode?)` | A point needs a seed. A surface needs four cyclic UV corners. Only `"plane"` is supported. |
| `behind(target,subject,view?)`, `pin(target,surface,view?)` | Place artwork behind a matte or on a tracked plane. Name the live view when ambiguous. |
| `follow(target,track,ref?,offset?,scene?,axes?,view?)` | Choose `"translate"` or `"similarity"`. Use pixel offsets for a view or 3D offsets in a scene. |
| `camera_lock(clip,track,anchor,strength?,zoom?)` | Supply an output pixel anchor and strength in [0,1]. Keep the crop within the source. |
| `reconstruct(clip,ref?,subject?,mode?,motion?)` | Relative optical Z. Optional `focal` in pixels and `region=[x,y,w,h]` in UV. Supply the matte to distinguish subject and static background. |
| `at_depth(track,scene)`, `depth_occlusion(target,subject,scene,band,view?)` | Use `pos=at_depth(head,room)` to lift a track. Use a camera in the same scene and a soft band in scene units for per-pixel crossings. |
| `world_light(scene,target,space?,pos?,direction?,color?,power,reach?,softness?,shadows?)` | Supply a point or direction toward a distant light. Space defaults to `"view"`. `"subject"` needs a track `anchor`. Point reach and softness use scene units, directional softness radians. `shadows="visible"` uses observed blockers, `"none"` skips shadows. Optional `ambient` controls fill. |
| `depth_blur(target,scene?,camera?,focus,gain?,limit?)` | Focus is positive optical Z, a track or spatial object in the same view, or `clip.speaker` / `clip.background`. Gain and radius limit default to 1/40 and 1/60 of the design long edge, in pixels. Animate focus with numeric or captured depth keys. |

**Capture boundary.** `reconstruct` returns `mode="relative"` with view depth. It does not solve a moving camera's world pose or calibrate metres. For handheld footage use view space or a tracked subject. `motion="world"` and unregistered world lighting return `pose_missing`. `mode="metric"` returns `calibration_missing`. Declare `motion="fixed"` only for a stationary capture. For an authored stage, pass `camera=cam` in place of `scene` on either optic and target a spatial object or group.

### Measurements and delivery

Use `box(object)` for authored parent-space ink and `box(object,t)` for projected ink. Query `.center`, `.left`, `.right`, `.top`, `.bottom`, `.width`, `.height` or an available text `.baseline`. Other measurements include `length(path)`, `point(path,fraction)`, `tangent(path,fraction)`, `project(cam,P,t?)`, `unproject(cam,xy,Z,t?)`, `distance(a,b)` and `overlap(a,b)`. In a measurement, `t` is the requested instant. Compare objects in the same space.

MP4 starts must be frame aligned. Use even dimensions. The default is H.264 CRF 18, BT.709 SDR, YUV420p and optional 48 kHz AAC. Cue reuses closed, roughly half-second encoded segments and unchanged AAC. `result.reused` counts pictures copied from encoded segments. A change inside a segment can change its neighboring compressed pictures. The CLI keeps a local renderer for up to one minute of idle time.

For MP4, `--lossless` (JSON `lossless: true`) preserves the delivered YUV frames individually. `--verify` (JSON `verify: true`) checks the encoded packets and decodes the movie for a full audiovisual audit before publishing. Either flag can be used independently. Use both for strict revision comparisons. Without verification, the response omits `audit`.

 PNG defaults to sRGB with optional BT.709 through JSON. WAV is stereo float PCM at 48 kHz.

See [vision](docs/vision.md), [sound](docs/sound.md) and the [Cue smoke test](tests/slice5.ts). `npm test` runs offline. Run `node --import tsx tests/slice2.ts` and likewise slices 3 and 4 for local checks. Slices 1 and 5 use `node --env-file=.env --import tsx tests/slice1.ts` or `tests/slice5.ts` and explicitly submit one second of audio to Groq.


Run `node --import tsx tests/talking-head.ts` for the four local authoring examples. The full hardware audit runs with `node --env-file=.env --import tsx tests/baseline-hardening.ts`. It requires the local camera originals in `_test/`, the Windows DirectML setup above and a Groq key. It submits ten seconds of audio to Groq. The audit records timings, verifies the revision and decoded pixels, and saves five two-second portrait stress renders, `.mp4.playback.jpg` contact sheets and `results.json` under `scratch/baseline_audit/`. Its timing thresholds assume an otherwise idle GTX 1050 Ti machine.
