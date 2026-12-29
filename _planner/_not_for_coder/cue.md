# Cue

**A talking-head video editor an agent can direct in a few calls.** This is the proposed authoring and engineering contract for version 1. The names, examples and thresholds below specify what to build. The unfamiliar interviews in §7 decide whether it works.

## 0. What has to work on any interview

1. **Get a finished thought on screen quickly.** Cut a bad take, time a graphic to one specific word, keep a moving face clear, place an illustration in the room and mix the sound. The agent supplies decisions in one request. A slow analysis job must never force the agent to build its own pipeline.
2. **Make the picture hold together in motion.** On an ordinary phone video the useful things are often a stable edge, a point on a moving person and a reliable comparison between two depths. Asking for any one should cost only the information it needs. Where geometry is estimated, the editor has to know how far to trust it.
3. **Keep every decision revisable.** After a recut, the emphasis follows the same spoken occurrence, an arrow still ends on the same moving object, and changing the art direction leaves those relationships intact. A completely new treatment can use those same facts.

The central design decision is to keep **source facts**, **editorial decisions** and **the picture evaluated at time t** separate. A sample of a wrist is a fact about a particular take. A label sitting 40 pixels left of it is a decision. The final pixel position also depends on the cut, the camera and the output crop. Storing that position as the edit destroys the other two meanings.

### An ordinary edit, start to finish

A speaker corrects herself, then says “margin” twice. Use the second instance, bring a number up beside her, let her pass in front of it and duck the bed under her voice. The input is a registered take with production audio, a bed and a font. The project has a little room at the end for a later trim. The design canvas is 1080 × 1920 at 30 fps.

```cue
talk = footage("interview", src=[12s,31s])
beat = word("margin", nth=2)
rest = pause(after=beat, min=220ms).start
label = compose.text("18%", font="display", width=420px, pos=[312px,680px],
                     at=beat - 2f, until=rest)
person = isolate_subject(talk, seed=[.61,.38], ref=beat)
cutout = behind(label, person)
entry = motion(label.scale, beat - 2f, [(0f,.74),(5f,1.06),(9f,1)])
bed = sound("bed", gain=-16, duck=talk, reduction=8)
```

A later request can be three lines.

```cue
change: talk.at = 12f
change: label.text = "21%"
change: entry.keys[1].value = 1.12
```

The take and word move twelve frames. The end of the graphic still comes from the pause. The unchanged source interval keeps its matte. The bed stays on the project clock and its ducking follows the moved voice. There is no reason to estimate a depth map, solve a room or track a skeleton for this shot.

| Read this to decide… | Section |
|---|---|
| What an agent actually writes and what survives an edit | 1–2 |
| Which spoken moment an edit belongs to, including after a recut | 3 |
| What can be drawn, addressed, animated and reused | 4 |
| How an ordinary RGB take gains stable depth, occlusion, light and focus | 5 |
| How the four reference shots are built from raw material | 6 |
| What evidence earns each capability its place | 7–8 |

## 1. Where the decisions live

The agent chooses the words, visual hierarchy, exact geometry, materials, timing, source identity and acceptable evidence. Cue measures and executes. Import reads media metadata. Analysis starts with a request and a source range. The harness can provide transcripts, assets and timing decisions. Story selection, subjective layout, frame selection and extracting motion curves from finished MP4s are outside this editor.

| Concept | What persists | Example |
|---|---|---|
| **Object** | One addressable occurrence with properties, a parent and a lifetime | A take, word of type, photo, path, group or camera |
| **Fundamental** | An ordinary editing decision that creates an object or relation | `footage`, `compose`, `motion`, `camera`, `effects`, `transition`, `sound` |
| **Superpower** | A typed request for evidence, a computation over it, or a mathematical relation | `track_person` produces data. `follow` uses it. `behind` can use a matte independently. |
| **Artifact** | Immutable observations in the source's clock and coordinates | A matte, aligned words, point samples, camera poses or depth tiles |
| **Collection** | Ordered slot IDs pointing at separately editable members | Six cards with a shared size and one replacement image |
| **Unbound group** | A transform and a camera binding shared by live children | Cards still make separate depth samples after nesting |
| **Custom tool** | A pinned definition, its inputs and ordinary generated nodes with local overrides | A new way to bend a row of captions using the speaker's motion |

A collection answers **which things**. A group answers **in which space**. A relation answers **what depends on what**. A tool answers **which decisions should be reusable**. These are independent. A title behind a subject requires neither a custom tool nor reconstructed room geometry.

## 2. One authoring language and one stored project

### 2.1 What the agent sends

One request contains a project revision and a block of Cue text. A normal edit is data. Each statement binds an ID, declares a group of motions, defines a tool or patches a named property. Examples in Cue fences use this surface throughout. Tables of signatures and equations describe its implementation.

```cue
talk = footage("interview")
hit = event(word("growth") - 2f, peak=7f, release=16f)
title = compose.text("Growth", font="display", width=660px,
                     pos=[540px,306px], fill="#AC0015", at=hit.start)
couple(hit) {
  pop = drive(title.scale, [(0f,.35),(on_peak,1.30),(on_release,1)])
  focus = drive(title.blur, [(0f,26px),(on_peak,6px),(on_release,0px)], offset=+60ms)
}
```

A later request against that project can say just this.

```cue
change: hit.peak = 8f
change: pop.keys[1].value = 1.24
change: title.char[0].fill = "#D50A18"
```

The peak moves for both channels. Only the scale channel gets a new peak value. The new color applies to the capital G. No title, channel or timing map needs to be resubmitted.

**Grammar.** Each binding is unique in its scope. Newlines terminate statements outside delimiters. The syntax in this block is grammar notation.

```text
statement  = name "=" expression | "change:" path "=" expression
           | "couple(" eventRef ")" "{" driveBinding* "}"
           | "add_tool" name "@" integer "(" parameters ")" "{" binding* "}"
driveBinding = name "=" "drive(" args ")"
binding    = name "=" expression
expression = literal | path | call | list | tuple | record | grouped | arithmetic
call       = name ("." name)* "(" args? ")" selector*
selector   = "." name | "[" index "]"
args       = positional arguments in signature order, then unique name=value arguments
path       = name followed by zero or more .name, [integer], [start:end] or ["slot"]
literal    = quoted UTF-8 string | true | false | signed decimal with optional unit
```

- Names match `[A-Za-z_][A-Za-z0-9_]*`. A top-level constructor binding is its permanent project ID. A local alias for an anchor, time or selector is a typed value binding. Paths begin at IDs. Tool and generated slot names are scoped beneath their owner. Dots never occur inside an ID segment.
- Lists use brackets, pairs use parentheses, named records use braces with `key: value`. Strings in asset or font slots resolve against a pinned input manifest. They never execute. `use(name@version, ...)` takes a tool reference. The signature tables in §§3–5 give argument order. Any argument may be named. The examples pass required arguments first or name them. Unlisted parameters fail.
- Indexes are zero-based. Slices exclude the end. Spoken occurrences use `nth=1` for the first matching word. A coordinate vector has a fixed dimension. Scalars support `+ - * /`, unary signs and parentheses with ordinary precedence. Time plus duration yields time. Subtracting two instants yields duration. Multiplying two instants is invalid.
- `px` means design pixels, `u` one unit of a specific relative scene or an authored stage, `m` metres in a calibrated scene, `deg` degrees, `s`, `ms` and `f` time. Normalized UV and ratios are unitless. Colors use sRGB hex, converted once to working linear RGB. A direction, position, depth and RGB triple have different types.
- An omitted `until` on a graphic remains a link to its parent boundary, so trimming the parent preserves the intent. A binding inside `couple` has the same address as a top-level binding. Constructor calls produce nodes. Value calls such as `word`, `box` and `at_depth` produce typed input expressions. There is no host scripting language, implicit object mutation, assignment to evaluated output or second syntax for tools.

### 2.2 What Cue stores

The **Project IR** is the single serializable authority after authoring. The source block is optional history. The manifest supplies a finite project range, size, rational frame rate, working color transform, input assets, default font and seed. A named take in a recipe means a registered raw input range. Unless specified, its first source frame is placed at the parent start. An implementation can index, cache or compile the graph without making those indexes another representation of intent.

```text
Project {
  schema: "cue/1", id: ID, rev: integer,
  format: {size: [int,int], fps: Rat, range: [Time,Time], audioHz: int,
           primaries: string, transfer: string, seed: uint32},
  assets: Map<AssetID,Asset>, nodes: Map<ID,Node>, parts: Map<PartID,Part>,
  tools: Map<VersionID,ToolDef>, artifacts: Map<Digest,Artifact>,
  bindings: Map<RequestID,Digest>, overrides: Map<Address,Value>
}
Asset {id, digest, kind, locator, stream, clock, orientation, extent, color, metadata}
Node  {kind, op, parent: ID|null, order: int, p: Map<Field,Value>, origin}
Part  {owner: ID, kind, logicalIDs: ID[], fontGlyph: Key|null, ordinal: int, p: Map<Field,Value>}
ToolDef {signature, bodyAST, digest, budget}
Artifact {kind, source, stream, domain, basis, grid, refPTS, method, dependencies,
          chunks, valid, uncertainty, status, reasons}
Address = (ownerID, partID|null, field, optional component or keyID and leaf)
origin  = {author: "agent"} | {author: "tool", instance, version, localID, slot|null}
Rat     = [signed numerator, positive denominator] in lowest terms
```

Maps are keyed by unique IDs, serialized in sorted UTF-8 key order. Scoped IDs use `/` internally. `order` is original sibling paint order, with ID as tie-break. Parent ownership is stored once. `p` contains only authored fields and input links, including `at` and `until` on timed nodes, with signature defaults expanded. Object and relation signatures below are the field schemas. Unknown tags, units, operations and fields fail. Source clock fields store PTS ticks and a rational time base. `format.range` and IR times use rational seconds. An optional field with no value is stored as `null`. A frame suffix like `2f` remains a frame-count literal until evaluated against `format.fps`.

| `kind` | `op` and payload in `p` |
|---|---|
| `object` | Object constructor, visual/audio fields, window and camera or source references. A footage node additionally owns its occurrence map. |
| `value` | Named expression in `value`, including reusable anchors and selections |
| `request` | Analysis kind, source occurrence, requested window, seed, options and prerequisite refs. `bindings` pins the resulting digest. |
| `collection` | `slots` is an ordered list of `{key,ref}` records. `shared` stores common authored defaults. A collection is never painted a second time. |
| `event` | `at` plus `peak` and `release` durations |
| `channel` | `target` address, `at`, `keys`, `offset`, `stagger`, `mode` and `ease`. Each key is `{id,dt,value}`. |
| `relation` | Operation and its typed ports, e.g. `target`, `track`, `scene`, `rx`. Effects and transitions are relations with ordered inputs. |
| `instance` | Pinned tool version, `args` and `outputs` mapping local names to node IDs |

**Wire values.** Strings, booleans and finite dimensionless numbers are JSON scalars. Lists and records recurse. Reserved forms are `{"q":[n,d],"unit":"px"}` for exact quantities, `{"ref":"id"}` for a node, `{"read":["id",null,"scale"]}` for a property address, and `{"op":"add","args":[...]}` for typed expressions. Read arrays follow Address order. A color string is parsed by its field type. A word query resolves to `{"anchor":["occurrence","segment","artifact","token","start"]}`. Keep its original query in the binding node as `p.query` for diagnosis. The IDs inside the anchor drive playback.

The complete `nodes.pop` record for §2.1 shows the distinction between a target, a start time, a linked duration and a literal value. The event remains editable.

```json
{
  "kind":"channel","op":"motion","parent":null,"order":3,
  "origin":{"author":"agent"},
  "p":{
    "target":{"read":["title",null,"scale"]},
    "at":{"read":["hit",null,"start"]},
    "keys":[
      {"id":"k0","dt":{"q":[0,1],"unit":"f"},"value":0.35},
      {"id":"k1","dt":{"read":["hit",null,"peak"]},"value":1.30},
      {"id":"k2","dt":{"read":["hit",null,"release"]},"value":1}
    ],
    "offset":{"q":[0,1],"unit":"f"},"stagger":{"q":[0,1],"unit":"f"},
    "mode":"replace","ease":"smooth"
  }
}
```

Here `hit.peak` is a duration and `on_peak` in a key refers to it. The instant `hit.start + hit.peak` is distinct. A client sending the second patch above against revision 12 produces this canonical edit.

```json
{"base":12,"set":[{"address":["pop",null,"keys","k1","value"],"value":1.24}]}
```

### 2.3 What changes, exactly

1. Resolve every path in the same base revision. `title.fill` maps to `nodes.title.p.fill`. `title.char[0].fill` maps to the selected `parts[partID].p.fill`. `cards.left` dereferences a slot key. `keys[1]` resolves to its immutable key ID. `toolInstance.amount` maps to its argument. A call result accepts the same selectors as a named binding. An ambiguous name, deleted key, stale revision or duplicate write aborts the entire block.
2. Type-check the proposed values, re-resolve only changed selectors, shape any changed text and validate time ranges, parent ownership, cycles and required capabilities. A changed source may require new analysis. A pending request can be saved. It cannot be presented as a finished frame.
3. Write the new values in one revision. Direct edits to generated nodes live in `overrides` keyed by their actual address. Instance arguments update linked inputs underneath these overrides. A direct edit to an animated base leaves its driver intact. The receipt names any channel that masks the base and gives its patch path.
4. Derive dependencies by walking refs, reads, parent links and typed expressions. Invalidate the forward dependency closure over the affected interval plus the declared filter or shutter support. Return `{rev, changed, affected, pending, warnings}`. A new line break may change glyph geometry, an attached mask and the landing point. The voice track survives. A trim can expose a new analysis interval. Cached source samples survive.

**Removing work.** Every node has a structural address at its ID. `change: halo = remove()` deletes just that channel. `remove()` is a patch directive, never a value in the IR. The canonical batch carries deleted IDs in `remove` alongside `set`. Reject dangling references and list their owners. To revert a member or tool override use `change: tags.b.fill = inherit()`, which removes only that override via `unset`. Directly authored objects have no inherited value unless a shared default exists.

**How a small request stays small.** The same edit interface supports three reads. `inspect(id)` returns the named inputs, exposed paths, drivers, dependents and active artifacts. `measure(expression, at)` evaluates one typed value or geometry query against a pinned revision. `explain(path, at)` returns the base, each driver contribution, the coordinate transform and the final value with evidence. These are read-only requests outside a Cue block. The agent can address the driver of a movement without fetching the entire project or rebuilding a shot.

**Order at a sample.** Resolve occurrence clocks and events, read pinned evidence, evaluate authored values and drivers in dependency order, shape and measure, apply local motion, distribution and attachments, project, resolve visibility and optical effects, then composite and mix. A measurement that depends on its own result is a cycle. Read the unanimated layout via `box` when that is what the design means. GPU passes, evaluated matrices, frame buffers and decoded audio are derived state.

## 3. Speech is part of the clock

### 3.1 A cut changes how a take is used

Every placement has its own occurrence ID, even when two occurrences read the same asset. An occurrence has one or more named segments. A linear segment maps project time `t` in `[t0,t1)` to source time `s = s0 + r(t−t0)`. A speed ramp is a list of strictly increasing project knots with piecewise linear source interpolation. Negative slopes play backwards. Zero is a freeze. A discontinuity starts a new segment.

- `footage("take", src=[12s,31s], at=1s, rate=2)` maps source 18 s to project 4 s. At 30 fps, `word("margin") - 2f` at that onset resolves to 3 + 14/15 seconds. Changing the rate to 1 moves the onset to 7 s. The two-frame anticipation remains two output frames.
- Inverse lookup first resolves the source timestamp on the bound occurrence and segment, then adds project offsets. Source frame PTS decides which image plays, including variable frame rate. A frame literal is never a count of source samples. Project sample `n` is at `range.start + n/fps`. Round only at the output boundary. Audio uses its own sample grid.
- A split gives the descendants a common lineage and nonoverlapping source ranges. An anchor transfers only to the unique descendant containing it. A cut word, deleted token or duplicated branch with multiple valid destinations returns `anchor_cut`, `anchor_removed` or `anchor_ambiguous` with candidate IDs. Never pick the next matching spelling.
- A held frame has no unique inverse. Use a named segment boundary, e.g. `take.start`. A point landmark such as a transient can map on a reverse segment. A speech interval on reverse audio requires an explicit project event. Directional words and pauses otherwise become misleading.
- Resolve before clipping to the output range. Changing an in point cannot silently squeeze an entrance into fewer frames. Return the truncated interval. Reject a reversed window. Subframe motion and audio retain fractional times.

**Remove a sentence after styling the take.** An occurrence map stores ordered records `{id,lineage,knots}`. Each knot is a pair of occurrence-local duration and absolute source time. A single continuous range has two knots. The named record syntax below supplies multiple segments in play order. Adjacent project endpoints coincide, while source times can jump. At a seam the next segment owns the sample.

```cue
change: talk.map = {intro:[(0s,12s),(4s,16s)], answer:[(4s,19s),(16s,31s)]}
```

In §0 this removes source seconds 16–19. Suppose the first “margin” was at 17 s and the originally selected second one at 23 s. It moves from local 11 s to local 8 s. It is now the only occurrence. Looking up `nth=2` again would lose it. The saved token ID and unique source overlap bind it to `answer`. If the deleted sentence contained the selected token, the whole recut needs an explicit replacement such as `change: beat = word(in=talk, token="w34")` in the same transaction. Material outside the join reuses its original frames, mattes and voice alignment.

An explicit map replaces the simple `src/rate` form. Editing `src` on a multi-segment map requires replacing the map. `talk.at` moves it as a unit. Downstream starts linked to `talk.end` follow its new duration. Absolute project starts stay put.

### 3.2 What a word names

| Expression | Result |
|---|---|
| `word("scripts")` | Unique spoken token in the one dialogue occurrence, coerced to its onset in a time slot |
| `word("no", in=take, speaker="host", nth=2)` | Second match in the selected play range when first bound |
| `word("price").end`, `word("price").mid`, `word("price").peak` | End, interval midpoint, strongest voiced energy within the token |
| `pause(after=word("price"), min=180ms)` | First contiguous speech-free gap of sufficient source duration in that occurrence. Exposes `start` and `end`. |
| `transient(in=sting, nth=1) + 60ms` | Project time of a specific source onset plus a project delay |
| `cue.start`, `cue.start + cue.peak`, `cue.start + cue.release` | Explicit event phases in project time |

A word binding includes the clip, segment, speech revision, speaker and token ID. Indexing occurs once on creation, after Unicode normalization, case folding and punctuation separation. No fuzzy substitution. With multiple dialogue occurrences, specify `in`. Ambiguous repeats need `nth` or an explicit token. Multiple dialogue speakers need a supplied speaker assignment if the query depends on one. A transcript correction preserves proven token identities by monotonic text and span matching. An ambiguous match leaves the existing binding pinned until explicitly changed. A query used inline has its own internal value node. Binding an explicit `word(in=take, token="w34")` bypasses text search.

**Source evidence.** Accept supplied timed tokens first. Otherwise `speech_align(take, transcript="copy", language="en")` requests the following path. A word or pause query requests the same artifact lazily.

1. Map decoded audio samples back to original source PTS including edit lists, channel selection and encoder delay. Resample a mono analysis copy to 16 kHz. A supplied untimed transcript skips transcription. Otherwise segment speech using Silero VAD and transcribe the requested spans with Whisper large-v3. Keep overlap context and remove duplicates using timestamps.
2. Use the [WhisperX forced alignment approach](https://github.com/m-bain/whisperX) with the English wav2vec2 ASR base 960h CTC model for English, and a pinned language-specific model for any other supported language. Align transcript symbols plus blanks by maximum log-probability monotone path. Merge aligned symbols through the retained normalization map. Preserve unmapped words as unresolved. Never assign a number or proper noun an invented equal slice of a sentence.
3. Store `tokenID, original, normalized, speaker, firstSample, endSample, peakSample?, alignmentScore, provenance`. Use geometric mean nonblank posterior as an alignment score. Flag values below .6 for explicit correction. A peak is the earliest maximum of 25 ms RMS windows spaced 5 ms apart inside voiced support. A missing peak is an error only for a peak query. Pause intervals are the complement of the union of speech activity and aligned spans, bounded by actual observed audio. Closing a pause with a cut invalidates its use as a pause.
4. Audio transients have their own artifact. At 48 kHz take 1024-sample Hann windows every 240 samples. Sum positive changes of log magnitude per bin, retain local maxima above the rolling 400 ms median plus three median absolute deviations and suppress weaker peaks within 50 ms. Store center sample, strength and channel. A transient is acoustic evidence. The agent decides whether it is the right beat.

Manual source markers carry provenance and can supersede one token without replacing the transcript. The returned timing receipt includes the chosen text, source samples, occurrence, output instant, score and neighboring tokens. This makes a bad beat correctable with one edit.

### 3.3 One event can move an entire composition

`event(at, peak=0f, release=0f)` defines one origin and two durations measured from it, with `0 ≤ peak ≤ release`. A point event is valid. §2.1 is the short form of writing several channels against the same event. The agent can choose a word, a pause, a sound, a cut or a previously authored event as the origin.

`motion(path, at, keys, ease="smooth", mode="replace", offset=0f, stagger=0f)` creates one channel. `drive(path, keys, ...)` inside `couple(e)` lowers to that same node with `at=e.start`. Phase terms `on_peak` and `on_release` are the linked durations of that event. A key at `on_peak + 60ms` references the declared peak even when a spring overshoots elsewhere. For member rank `i` and key `k`,

```text
keyTime(i,k) = resolve(at) + offset + i × stagger + resolve(keys[k].dt)
```

Keys have strictly increasing resolved times. A patch that reverses the keys names both offending key IDs. No automatic resort. Values hold at either end of the channel within the target lifetime. Before a delayed entrance the first value therefore needs to be zero if the object should be invisible. A collection path fans out in the explicit slot order. For words, characters and slots, only the selected children are driven. A slice uses its own zero-based rank.

| Motion choice | Exact behavior |
|---|---|
| `"linear"`, `"smooth"`, `"out"`, `"step"` | For local fraction x, use x, 3x²−2x³, 1−(1−x)³, or hold until the next key. Interpolate vectors componentwise and colors in linear light. Authored degrees remain unwrapped. |
| `bezier(x1,y1,x2,y2)` | Require 0 ≤ x1 ≤ x2 ≤ 1. Solve the cubic's time coordinate on [0,1] by bisection, then evaluate y. |
| `hermite(v0,v1)` | Cubic Hermite between endpoints. Multiply endpoint velocities by segment seconds. `velocity(path, t)` reads the derivative of another independent channel for an exact handoff. |
| `spring(frequency, damping, velocity)` | Per segment solve `y'' + 2ζωy' + ω²(y−goal)=0` with ω = 2π × frequency in Hz, ζ = damping, starting value and supplied velocity. Evaluate the matrix exponential at local elapsed time. To meet a hard endpoint, add a Hermite correction with zero start value and slope, terminal value `goal−y(T)` and slope `−y'(T)`. Reject T ≤ 0. Use explicit keys for a prescribed peak. |

Per property evaluate base, at most one replacement, additive deltas and then multipliers. Stable node ID fixes reduction order. Incompatible units, two replacements, or an overlapping full-vector and component replacement fail. Opacity clamps once after composition. Rotation and scale can overshoot. Each shutter sample reevaluates the same function. A seek never advances a hidden spring simulation.

### 3.4 Dialogue is also an edit

```cue
a = footage("take_A", src=[3s,8s])
b = footage("take_B", src=[9s,15s], at=a.end)
quote = compose.text("What changes?", pos=[540px,420px], width=720px,
                     at=word("why", in=a) - 2f, until=word("second", in=b))
sting = sound("accent", sync=transient(in="accent", nth=1), at=b.start)
```

The string form of `transient(in="accent")` selects the asset's source marker before placement. The occurrence form `transient(in=sting)` selects its mapped time afterwards. This distinction prevents a sound from deriving its own start from itself.

## 4. The authoring surface

### 4.1 Seven decisions cover ordinary work

The first column is the public call. Signatures list required arguments first. Common fields below are available wherever their types apply. The language deliberately has a small set of constructors with rich values. `event`, `group`, `collection` and `change:` organize those decisions.

| Call | Contract |
|---|---|
| `footage(asset, src, at, rate, map, audio, show, fit)` | One source occurrence. Defaults to the full source at project start, rate 1, picture and production audio on, center cover. `src=[in,out]` is source time. A knot list `map=[(duration,sourceTime),…]` or a named segment map (§3.1) replaces the simple range and rate. `end` follows the map. `show=false` keeps the occurrence available for sampling. |
| `compose.text(text, font, size, width, tracking, leading, align, features, extrusion, spans)` | Shape live type. Default manifest font, 64 px em on a canvas, tracking 0 em, leading 1.15 em, centered lines, normal shaping, extrusion 0. Specify size **or** fitted ink width. A 3D child requires an explicit dimension in its parent's units. |
| `compose.image(asset, width, size, fit, radius)`, `compose.video(clip, width, size, fit, radius)` | An image or a live picture-only view of an occurrence. Width preserves aspect. A 2-vector size specifies the box. `fit` is `cover` or `contain`. Radius rounds the corners. No duplicated audio. |
| `compose.shape(geometry, size, width, trim, radius)` | `"rect"` or `"ellipse"` with size, a Bézier path from `path("M …")` using absolute M/L/Q/C/Z commands, or a vector outline. Size or width fits the ink. `trim=[0,1]` is visible arc-length fraction of a stroke. Rectangles may have rounded corners. |
| `motion(path, at, keys, …)` | A scoped change over time as defined in §3. A property can instead read a field or another property through §5.9. |
| `camera(focal, pos, scene, shutter)` | Pinhole camera with focal length in design pixels and principal point at the canvas center, or a camera bound to a prepared scene. A bound camera gets K and pose from that scene. A stage camera defaults to the origin looking along +Z. A setter on a bound source pose is invalid. Its scene owns the solve. Shutter defaults to 0deg. |
| `effects(target, kind, …)` | Ordered image operation with its own ID. `"grade"` takes exposure in stops, contrast about linear .18 and saturation about luma. `"grain"` takes linear RMS and seed. `"mask"` multiplies premultiplied color and alpha by `source` coverage, optionally inverted. `"shadow"` takes offset, blur and color. |
| `transition(a,b,at,until,keep,expand,tint,mix)` | Owns the two sibling pictures during a cut. Before the interval show a, afterwards b. Within it, keep a under a coverage input and show b elsewhere. Omit coverage for a linear dissolve. Details below. |
| `sound(asset, at, src, sync, gain, pan, duck, reduction, fade)` | Place a sound once, align an optional source marker to `at`, mix at given dB with equal-power pan in [−1,1]. Defaults are full source, 0 dB, center, no duck or fade. |

**Windows and drawing.** `x.start` reads a node’s resolved `at`, `x.end` its resolved `until` or computed media end. A member inherits the collection constructor’s window. Each sibling draws over the preceding sibling in declaration order unless a depth, matte or transition relation specifies visibility. Unpainted canvas pixels resolve over the project background, opaque black by default. All occurrences of `show=false` skip direct picture paint only. If exactly one live view of that occurrence exists in a target’s parent, its source-to-parent matrix registers matte and track samples there. With multiple views, `behind(target,subject,view=...)` and `follow(...,view=...)` require the chosen view. A hidden source still has evidence and a clock.

**Visual fields.** `parent` defaults to the root canvas. `at` and `until` inherit its half-open range unless the media ends sooner. Child times are project times. `pos` is the visible ink center, default canvas center or local origin, `pivot` defaults to center, `scale=1` is uniform, `turn=0deg` rotates clockwise in the image, `tilt=0deg` rotates around local X. `opacity=1`. `fill="#FFFFFF"`, `stroke="#000000"`, `weight=0px` describe paint. `"none"` means transparent. `picture(clip)` as fill samples the live frame at output UV through the object's coverage. A texture moves with a card. A picture fill stays registered to the frame. Absolute paths use their own drawing coordinates, centered on the measured ink box before applying `pos`. A path with no size retains its coordinate extent. `gradient(a,b)` interpolates vertically in local ink bounds.

`blur=0px` is Gaussian sigma, `glow=0` adds a tinted halo from visible coverage at `spread=24px` sigma. Both are independent channels. Gaussian kernels truncate at 3σ and normalize. Include transparent padding. A shadow uses the same kernel on offset alpha behind the source. Grain uses a fixed zero-mean, unit-variance noise table indexed by pixel, frame and seed. All blends use linear premultiplied color. Clip only at an explicit plate or output boundary. Do occlusion before a camera glow so hidden shapes cannot shine through a person. Depth of field has a separate model in §5.8.

**Media edits.** Trimming is a `src` patch. A cut is two occurrences sharing an asset, with the second starting at the first's end. A slip changes the source region while keeping its duration. To separate sound and picture, set `audio=false` and place `sound` against the desired source interval. Video knots with changing speed must also define a continuous audio mapping or explicitly detach sound. For positive rates, use pitch-preserving time stretch at the target knot durations with overlap-add, honoring every knot at its rounded output sample. Mute freezes and reverse ranges only by explicit choice. A video overlap never doubles a voice implicitly. Two active production streams really mix.

Mix at 48 kHz float. `fade=[in,out]` gives half-sine ramps. With `duck=talk`, read that occurrence's pre-fader 20 ms RMS. Map −42 to −24 dBFS linearly onto 0 to the requested reduction in dB. Smooth with 12 ms attack and 180 ms release using `a=exp(−1/(sampleRate × τ))`. Restore filter state from source-independent project checkpoints or replay from the last silence. A seek must produce the same gain. Encode after the mix, compensate codec priming and preserve first picture PTS. Report overload before clipping.

### 4.2 Text and geometry are addressable

Use a pinned font file, face, variation axes, script, language, direction and feature set. `\n` breaks a line. `align` sets left, center or right alignment inside the measured text box. Optional `spans=[{range:[i,j],font:face,fill:color}]` applies style to logical graphemes before shaping, with later spans overriding earlier fields. A glyph geometry query uses the resulting outline. Segment words and extended graphemes using [Unicode text segmentation](https://www.unicode.org/reports/tr29/). Shape runs with [HarfBuzz cluster mapping](https://harfbuzz.github.io/working-with-harfbuzz-clusters.html). Keep the many-to-many map between logical characters and shaped glyph instances. Reordering, marks and ligatures make a simple tree inaccurate.

| Selector or measurement | Meaning |
|---|---|
| `title.word[1]` | Second visual text token in logical order. Independent of spoken `word("…")`. |
| `title.char[3]` | Fourth extended grapheme, including spaces in the count. Never a UTF-16 code unit. |
| `title.glyph[5]` | Sixth shaped glyph instance in draw order, including empty advances. |
| `title.word[0:3]` | An ordered selection. `title.words` selects all words. |
| `title.glyph[5].outline` | Read-only Bézier contours, holes, winding and advance in local coordinates. |
| `title.glyph[5].coverage` | Read-only antialiased ink after local and parent transforms, before paint opacity, glow, clipping by a person or any effect consuming that coverage. |
| `box(x)`, `box(x,t)` | Base layout in parent space, or evaluated projected ink at t, excluding post effects. Returns `center, width, height, left, right, top, bottom, baseline` where meaningful. |
| `length(path)`, `point(path,fraction)`, `tangent(path,fraction)` | Adaptive arc-length table with projected chord error ≤ .1 px. Reject a zero-length tangent. |
| `project(cam,P,t)`, `unproject(cam,xy,Z,t)` | Projection or inverse on an explicit optical-depth plane. A pixel alone identifies a ray. |
| `overlap(a,b)`, `distance(a,b)` | Box intersection area or Euclidean point distance in a common basis. |

Word, character and glyph instances own paint, offset `pos`, scale, turn, opacity and blur overrides. Apply character and glyph offsets inside the word transform, then the text transform. A distribution can replace word centers while retaining in-word shaping. A request to move half a ligature fails with `shared_cluster` and the actual cluster range. The agent can address the whole glyph or explicitly reshape with `features={liga:false}` where permitted. Never detach a combining mark by guessing. Bitmap-only glyphs have coverage and no vector outline.

Persist logical IDs across unambiguous edits using the unchanged runs of a monotone grapheme diff. Preserve glyph ID only when the contributing logical IDs, font face, glyph index and in-cluster ordinal survive. A different glyph or ambiguous repeat invalidates a bound outline. Return the orphaned references and require a replacement binding in the same edit. Measuring a new width updates dependents. It never reassigns a hand-authored accent to the next letter.

Rasterize after projection at target resolution. Subdivide curves to ≤ .2 px projected error and use signed winding coverage for holes. For positive `extrusion` triangulate front and back with holes, build side quads along contours, orient normals by winding and write actual fragment Z. The same outline supplies paint, clipping, mesh and geometry queries.

### 4.3 Repetition and groups

`group(mode, parent, camera, pos, size, at, until, width, over)` has three modes.

- `"canvas"` shares the parent pixel plane. Its pivot is the center of its declared size, default parent size. Child coordinates run from the top left. A punch-in on this group transforms everything inside once.
- `"plate"` composites a declared local canvas at `size` in pixels. In a 3D parent, supply `width` in stage units for its textured plane. Filmed contents keep running. The boundary has exactly the plane's depth. Keep internal IDs for editing.
- `"unbound"` inherits or names a camera. Children remain spatially independent through the last projection. A root bound to a captured camera can also name `over=clip` so the group and captured picture share the same lens and crop.

`collection({key:object,…})` stores existing refs. `each({key:value,…})` in a constructor expands one ordinary member per slot under the binding ID. Multiple `each` arguments zip on exactly matching keys. Scalar arguments are shared inputs. Order is declaration order, preserved as a slot list before map serialization. This is the only repetition form. It is bounded at construction time.

```cue
notes = compose.image(each({left:"draft", right:"result"}), width=260px,
                      pos=each({left:[250px,780px], right:[830px,780px]}))
arrive = motion(notes.opacity, word("example"), [(0f,0),(5f,1)], stagger=2f)
```

Changing `notes.right.asset` replaces image content. Changing `notes.width` affects both members unless a member overrides it. Reading a collection property as a scalar requires a slot. A channel targeting a collection is expanded over its members with independent channel keys. No specialized constructor for debris, captions, carousels or social posts is needed.

### 4.4 Coverage, transitions and camera sampling

For a vector mask let `d` be projected signed distance, positive inside. `keep=x.coverage` gives coverage `M` from subpixel samples of `d + expand ≥ 0`. `expand` defaults to 0 px. Raster mattes support zero expansion or an explicit distance transform. Use `C = M × lerp(A,tint,mix) + (1−M) × B` on premultiplied RGBA. `mix` defaults to 0 and `tint` defaults to opaque white. A mask can have zero paint opacity. The transition consumes the two base pictures once and leaves dialogue routing untouched. Require overlapping source handles throughout. Return `missing_handle` with the deficient range.

For an authored perspective stage, X points right, Y down, Z away. A camera moving toward larger Z approaches a visible object. At focal length f a centered plane of width W at depth Z projects to `fW/Z` pixels. The agent can therefore match a cut or choose an exact opening crop without an aesthetic solver. A physical source camera is read-only. A new viewpoint of a captured room requires actual reprojectable data and disocclusion coverage. A common framing crop or a designed stage with a filmed plane is always available by name.

For a nonzero shutter use eight evenly centered time samples over `(angle/360)/fps` around the frame timestamp. Intersect support with the current cut and renormalize. Project motion, mattes and visibility together before linear accumulation. Use the same source image, matte and geometry timestamp for each sample. Repeated samples of an existing camera exposure do not undo its original blur.

## 5. Superpowers and their engineering

### 5.0 Start with the information the edit needs

The expensive mistake is to make every interaction with a person depend on a successful reconstruction of the room. A second mistake is to calculate three different depths for the same face. **Request the weakest sufficient evidence. Share one geometric interpretation wherever depth really matters.**

| Desired result | Minimum evidence | Independent of |
|---|---|---|
| Place text at the jaw, follow an object, or reframe around the eyes | A 2D track | Matte, lens, room |
| Always hide a label where the person covers it | Foreground alpha and edge colors | Distance, camera translation |
| Stick a diagram on a monitor | Four-corner plane and stable interior features | Room scale |
| Let one graphic travel from behind a sleeve to in front of the shirt | Alpha, local surface Z and graphic Z in the same view | Absolute metres |
| Light the face from the side | Reliable local normals and a light direction in the chosen basis | Room dimensions |
| Position a lamp near the desk or pull focus through real and synthetic subjects | Shared scene scale, rays and depth over the affected footprints | LiDAR if relative units suffice |
| Keep a lamp fixed in a moving room shot | Above plus a supported camera pose over the interval | Body motion |
| Request a 30 cm standoff or a physical f-stop | Calibrated geometry plus the specific optical measurements the operation uses | Learned size guesses |

**Artifact contract.** The key contains source digest, stream, native PTS grid, analysis kind, model and preprocessing digests, source-space prompts, calibration revision and input artifact digests. Keep a shot basis ID fixed across chunks. Window limits select chunks within that basis. Cache both raw evidence and the accepted solution. Clip IDs, project time, crop, title content, light settings and proxy size do not key source analysis.

- The first reader requests the union of its visible source intervals plus context. Decode using original PTS, orientation, pixel aspect, range, transfer and chroma siting. Map all analyses back to the same upright, undistorted source grid. Pixel centers are `(i+.5,j+.5)`. Store normalized UV before editorial crop. Retain the distortion and resampling maps. Run learned models on the RGB encoding they expect. Use float linear RGB for compositing.
- Split at declared cuts and at an observed discontinuity with both a histogram jump and failed correspondence. Never align across a cut. Use overlapping source chunks with frozen overlap constraints on extension. If an extension cannot agree, return `basis_conflict`. An explicit re-solve issues a new revision with a transform or a required rebind. A later request never renormalizes accepted shots behind the agent's back.
- Each chunk records actual sample PTS, precision, valid intervals, uncertainty maps, causes and the immutable method version. A request is `pending`, `ready`, `partial` or `failed`. Consumers intersect required pixels **and times** with support. A reliable wall cannot excuse a bad hand. A hole outside the requested effect footprint does not stop it.
- Pin artifacts at render submission. Decode, tracking and reconstruction do not advance from the last preview frame. Source samples look up the same PTS as the plate. Project interpolation of continuous parameters can be subframe. No interpolating a matte over an unrelated RGB frame.

The algorithms below are the initial build decisions. Pixel gates are at a 1080 px short side and scale with the analysis grid. The numbers are proposed starting limits for rejecting unsupported observations. They are not measured accuracy claims.

**How an agent requests only what it needs.** With a raw take and no pre-analysis, a graphic following a pen tip takes three more bindings.

```cue
take = footage("demonstration")
tip = track_point(take, seed=[.42,.57], ref=take.start)
note = compose.text("Pressure", width=260px, pos=[540px,620px])
attach = follow(note, tip, ref=take.start, offset=[0px,-72px])
```

The explicit offset places the label 72 px above the pen. Omit it to preserve the agent's placed position at the reference frame. Both versions read one point track. Neither implies a request for a person, a mask or a room.

### 5.1 A person, an arbitrary point and a surface

**`track_person(clip, part, seed, ref, subject)`.** Supply a positive source UV inside the intended subject at project instant `ref` or reuse a subject selection. One unambiguous person needs no seed. Omit `ref` to use the existing subject reference or the first source sample in the occurrence. `right_wrist` and `left_wrist` use the speaker’s anatomical sides. Use [MediaPipe Pose Landmarker](https://ai.google.dev/edge/mediapipe/solutions/vision/pose_landmarker) for shoulders, hips, wrists and elbows and [Face Landmarker](https://ai.google.dev/edge/mediapipe/solutions/vision/face_landmarker) for eyes and head. A head anchor is the midpoint of the outer eye corners. Chest is the shoulder midpoint. Waist is the hip midpoint. A hidden hip does not become a shoulder.

Resolve the seed to one detection. Associate subsequent detections to predicted visible landmarks using median residual in units of shoulder span plus `1−IoU` with the tracked box. Require a unique match with residual < .2 spans and a .15 cost margin over the runner-up. Reject crop-truncated or low-visibility landmarks. Refine positions on local feature tracks, fit weighted 2D similarity by centered least squares to the reliable rigid subset, and retain raw anatomical points separately. Filter `[x,y,vx,vy]` with constant-velocity prediction using PTS deltas, observation covariance from feature residuals, and a backward smoothing pass confined to observed spans. A missing detection may be supported by validated features. A prediction alone cannot certify a sample.

Persist UV, local axes, span, angle, velocity, covariance, supporting landmark IDs and gaps. GPU inference and optical flow feed small CPU fits. Return `which_subject` or `part_lost` on ambiguity. A subject selection is reusable independently of its mask.

**`track_point(clip, seed, ref)`.** Find up to 48 Shi–Tomasi corners in a 64 px patch. Track both directions with [pyramidal Lucas–Kanade](https://docs.opencv.org/4.x/dc/d6b/group__video__track.html), 21 px window, four levels. Reject round-trip error > 1 px. RANSAC-fit a local similarity, require six inliers spanning both axes and median error ≤ 1.5 px, then apply the transform to the exact requested point. Re-register against the reference patch when visible to arrest drift. Keep fit covariance, source UV, reference and support hull. A uniform patch, occlusion or incompatible motion returns `point_lost`. A new point seed can be bound after the gap. Retain the unsupported interval.

**`track_surface(clip, corners, ref, mode="plane")` and `pin(target,surface)`.** Four cyclic UV corners define the unit square. Track multiple independent interior features as above, use normalized DLT in RANSAC followed by Huber refinement on symmetric transfer error. Require at least twelve inliers covering three quadrants, positive oriented area, no horizon crossing inside the quad and ≤ 2 px median symmetric error. Store a per-PTS homography and error map. Sample the attached artwork with inverse H and derivative-aware texture filtering. Occlusion remains separate.

For `mode="mesh"` start from an 8 × 8 grid triangulated along a consistent diagonal. Fit vertex positions to validated dense correspondences with barycentric interpolation, a penalty on changes in neighboring edge vectors from the best local rotation and a temporal second-difference penalty. Alternate local rotation fits with a sparse linear solve. Reject flipped, unsupported or collapsed triangles. Upload UV and vertices per source frame and interpolate perspective-correctly when calibrated depth is available. A 2D warp makes no claims about normals or distance.

### 5.2 Isolation and clean edges

`isolate_subject(clip, seed, ref)` returns a subject handle with shared identity and an on-demand alpha request. `behind(target, subject)` means always behind that subject wherever it covers the target. `follow` is independent. Neither relation implies a depth crossing.

1. Run [SAM 2.1 Hiera Large video propagation](https://github.com/facebookresearch/sam2) from the selected point or tracked box forward and backward. For multiple people use negative points on the other detections. Re-prompt on verified landmarks when propagation disagrees with the tracked identity. Refuse an identity swap. A segmentation logit identifies a region, not hair transparency.
2. Threshold the mask at zero logit. Erode and dilate by 6 px to make sure foreground, unknown and sure background regions. Extend the unknown band to include disagreement with the previous warped contour and up to 16 px along high-motion edges. Feed original RGB and this trimap to [ViTMatte-B](https://github.com/hustvl/ViTMatte) at native edge resolution in overlapping 512 px tiles with 64 px halos. Blend overlapping unknown predictions with a cosine window. Lock sure pixels only where the independent observations agree.
3. Use [RAFT](https://github.com/princeton-vl/RAFT) with the Things checkpoint in both directions between adjacent decoded frames. Reject out-of-bounds landings, round-trip errors > 1.5 px, source cuts and luma differences > .1 on a 0–1 guide after exposure compensation. Refine alpha using current prediction weight 2 and up to two accepted neighbors with weight 1 each. Clamp to the current 3 × 3 alpha range. Newly revealed pixels use the current observation. Persist temporal disagreement separately.
4. Preserve **two edge colors**. On mixed pixels estimate foreground and background guides `F₀,B₀` from same-side interior samples and supported neighboring frames. Solve a two-variable least-squares system per linear color component minimizing `‖I−αF−(1−α)B‖² + λF‖F−F₀‖² + λB‖B−B₀‖²` with positive guide weights. Project the residual back onto the measured mixture along `[α,1−α]`. Store premultiplied foreground and background contributions whose sum reproduces the input. When either guide is unsupported, mark edge uncertainty.
5. Store tiled R16F alpha, confidence and validity, RGBA16F edge contributions only in the mixed band, and flow links at source PTS. A new graphic behind the person yields `αF + (1−α) × over(graphic,B)`. Simply reducing a graphic's alpha over the already mixed pixel would count the original background or edge twice. Reject unreliable affected contours with `matte_uncertain` and return the smallest interval and seed location needed for repair.

### 5.3 Follow, camera lock and camera solve are different operations

- `follow(target, track, ref, offset, scene, axes="translate")` places the target at the observed anchor plus a fixed offset in its parent basis. Omit `offset` to capture the authored difference at `ref`. In 2D, with anchor a, this is `p(t) = p(ref) + a(t)−a(ref)`. An `axes="similarity"` attachment uses `A(t)A(ref)⁻¹` instead of the translation delta. In 3D use §5.5's evaluated anchor on the **same** camera ray and convert into parent coordinates. A local motion channel then adds its independently authored displacement.
- `camera_lock(clip, track, anchor, strength=1, zoom=1)` is a framing transform. In uncropped design pixels let c be frame center, `B(x)=c+zoom×(x−c)` and a the observed point. Apply `L(x)=B(x)+strength×(anchor−B(a))` exactly once to the combined plate and all its attached content. At strength 1 the point lands exactly at the requested position. A screen caption can deliberately remain outside. Require the inverse crop to fit source bounds. Report the required overscan if it cannot. A lock never invents missing borders.
- `solve_camera(clip, motion="auto")` estimates source pose independently of reframing or body tracking. Its data is reusable for the next request. Fitting a face does not stabilize a desk. Solving the background does not cause the lens to chase a face.

A useful invariant for a projected label is `L(a+offset)−L(a) = zoom×offset`. If it swims when the speaker shifts, someone has applied the lock or follow twice. Evaluate masks, depth tests and the original plate in one undistorted view. Redistort together if required, then apply the common crop. A tracker gap returns `track_gap`. A separately authored hold with a specified end can cover a gap in a graphic's motion. It cannot supply missing geometry.

### 5.4 Give a normal RGB take a shared 3D basis

`reconstruct(clip, ref, subject, mode="relative", motion="auto", constraints=[])` returns a **scene**. The default is useful on a tripod, a handheld phone and a speaker walking toward a fixed lens. These cases need different evidence. The same per-pixel Z buffer and uncertainty feed cards, shadows and focus. No consumer rescales depth to its own frame minimum and maximum.

| What we can establish | Units and support | Permitted comparisons |
|---|---|---|
| Order only | A ranking within one observed frame | Explicit front/behind choices. No comparison to synthetic Z, inverse-square light or lens equation. |
| Relative view | Positive Z and rays with a shot-wide scale prior, no trusted room pose | Person-relative geometry, focus and camera-relative lights within supported regions |
| Relative world | Same, plus a supported fixed, rotating or translating camera in that basis | World-fixed graphics or lights over the solved interval |
| Metric world | Geometry with independently measured scale and calibrated rays | Measured offsets. Physical lens blur also requires sensor and lens data. |

Report `basisID, mode, poseSupport, scaleSource, intrinsicsSource, referencePTS, validRegions, limitations`. `mode="relative"` asks for common view geometry. `motion="fixed"` is an explicit tripod constraint. `motion="world"` requires a supported world pose. `mode="metric"` requires external calibration. Every position has a basis ID. Two relative scenes both using `u` cannot exchange values without a registered transform.

#### A. Establish rays and a motion class

1. Use calibrated K and distortion when provided. Otherwise run [MoGe-2 ViT-L with normals](https://huggingface.co/microsoft/moge-2-vitl-normal) on the requested source frames. Use its positive camera-Z, valid mask, normals and estimated intrinsics, mapped through the inverse preprocessing transform. The model supplies a [learned geometry and scale estimate](https://arxiv.org/abs/2507.02546). Treat it as a prior. Use one robust median horizontal focal estimate for a constant lens, square pixels and the known crop center. Retain focal spread. Re-evaluate using the fixed horizontal field of view. A measured zoom needs per-frame K. Split unexplained focal jumps. A static wall cannot independently calibrate a lens.
2. Mask the speaker and other independently moving features for the static solve. Use propagated segmentation only on demand. Track background corners between frames and mutual SIFT matches to nonadjacent keyframes. Select a new keyframe at 12 px median displacement or 12 elapsed frames. Require distributed support across at least four of nine image cells. Reject moving clusters by residual. A featureless background gives **unknown** motion unless the take has an explicit fixed-camera constraint.
3. Fit in increasing order of evidence. Prefer a fixed pose for sustained ≤ 1 px median static displacement. Fit a rotation on unit rays and accept when rotation reprojection explains the tracks within 1.5 px. A single planar homography is not sufficient evidence of rotation. If translation remains ambiguous, keep a view solution or a plane track. With at least 40 static inliers and median triangulation angle > 1.5°, use calibrated five-point RANSAC, cheirality, triangulation, robust PnP and bundle adjustment over all supported keyframes. See the [camera geometry operations](https://docs.opencv.org/4.x/d9/d0c/group__calib3d.html). Reject negative depths, < 1° ray pairs and > 2 px reprojection residuals. Fit intermediate poses to observed tracks and refine. Do not fill a long gap by interpolating endpoints.
4. Store `T_i = [R_i|t_i]` mapping world to camera at each valid PTS, `K_i`, distortion, inliers, uncertainty and sparse landmarks. Fix `T_ref=I`. A fixed pose is identity. A pure rotation has zero translation. A translated reconstruction still needs a common scale. Rolling shutter with systematic row-dependent residuals above the gate blocks an unqualified room lock.

For an undistorted pixel x in homogeneous coordinates define `r_i(x)=K_i⁻¹x` normalized to z=1. Optical depth multiplies this ray. Euclidean range along a unit ray, clip-space hardware depth and optical Z cannot be swapped.

#### B. Fix the scale once

Let `Ẑ_i(x)` be positive raw model optical depth. At the selected reference PTS take `D₀` as the median over the eroded, visible upper torso. Without a subject, use the declared reference region or the central valid half of the view. Publish the region and value. Define `q̂_i=D₀/Ẑ_i`. In the prior-only case the representative reference surface is now at 1u. A hand nearer the camera can have Z below 1u.

If translated sparse geometry exists, set its global scale by the robust median of `(Ẑ_ref/D₀)/Z_sparse,ref` over static inliers. Multiply **all** landmarks and translations by that same factor. Keep the similarity gauge fixed during refinement. With external metric support use registered RGB-D, calibrated stereo, or known distances between triangulated points with verified lens and pose. Fit one scale and propagate uncertainty. A lone guessed human height cannot determine an unknown depth shift or establish room dimensions.

**Explicit corrections.** An entry in `constraints` has the form `{at:beat, uv:[.47,.61], z:.82u, sigma:.025u}`. Convert the address to source PTS once, store its basis, and add a weighted observation on that surface only. A supplied value in relative units is an authored constraint. It cannot upgrade the result to metric. Two conflicting observations produce `constraint_conflict` with both addresses. Measured camera, depth and distance inputs belong to the capture manifest with their own calibration IDs. In a metric solution use inverse metres for q and metres for Z by dividing normalized inverse depth by the calibrated metres per unit. Scale all positions, distances and covariance consistently. A normalized reference of 1u alone conveys no metric information.

#### C. Correct scale and shift without erasing performance

A fresh monocular estimate may change even if the room has not. Fit a low-dimensional correction in inverse depth for each source frame, plus a residual uncertainty field. This is an error model. A positive affine transform cannot fix swapped limbs or a hallucinated wall.

```text
q_i(x) = exp(g_i) × q̂_i(x) + b_i                    require q_i > 0
Z_i(x) = 1 / q_i(x)
P_i(x) = inverse(T_i) × [Z_i(x) r_i(x), 1]
q_pred(i→j,x) = 1 / z(T_j P_i(x))
```

Build the following constraint sets wherever supported. `P_i` and `q_pred` are defined only for valid poses. With unknown pose omit static reprojection and sparse-world terms. Keep current-view face observations, same-frame user constraints and temporal priors. The current-view branch never guesses the camera was fixed.

- **Static room.** For each valid static correspondence x→y, constrain `q_j(y)` to `q_pred(i→j,x)`. Also reject points whose projected position misses the matched feature by > 2 px or is occluded by a nearer sample. With a fixed lens and pose this is equality of depths. With translation or rotation, equal depth at matching pixels is generally wrong. A fixed view can reuse unoccluded background pixels at identical coordinates even on a textureless wall.
- **Sparse geometry.** Where triangulated point X is visible, constrain `q_i(x)` to `1/z(T_i X)`. Use inverse propagated variance. Hold out every fifth independent track for estimating residuals. A view of a single plane does not constrain both affine coefficients.
- **A moving person.** Exclude all person pixels from stationary constraints. When the background is weak, fit a rigid face reference from stable eye corners, nose bridge and cheek landmarks at the reference depth. Back-project the accepted landmarks once into a head-local template. Fit that fixed template to each frame with robust PnP, rejecting expressive or occluded points. Require six distributed inliers, positive depth, nondegenerate 3D support and ≤ 2 px median reprojection. The fitted camera-Z of each accepted landmark is a **moving** depth observation. Changes in apparent face size can now anchor approach and retreat. Never renormalize the current head or shoulders to a constant size. If the face fit fails, remove its constraints.

For residuals above, divide by predicted uncertainty with a floor of .02 times the reference inverse depth. Use Huber loss with cutoff 1.5. Weights combine valid visibility, forward/backward flow and fit quality. Balance by spatial tile so a wall cannot outvote every foreground observation by pixel count. Solve all frames in a connected shot by sparse Gauss–Newton with iteratively reweighted least squares. Add squared priors on `g/.15` and `b/.08`, and first differences of the **correction coefficients** divided by .04 and .02 respectively per 1/30 s, scaled by the square root of elapsed frame equivalents. Do not smooth the whole person's Z toward a fixed number.

- Pin `g_ref=b_ref=0` for a prior-only reference. When externally anchored, fix the geometry gauge instead and allow a measured correction at the reference. Match adjacent frames, nonadjacent reobservations and the reference where visible. A chain of pairwise fits alone accumulates drift.
- Examine the data-only two-column fit before priors. If the smaller singular value is < .02 of the larger, freeze the shift at the last supported shot value, initially zero, and solve only gain. With no independent anchor, priors do not count as data. Keep a local view estimate only where independent surface or temporal support exists. Reject nonpositive corrected pixels, disconnected spans and high residuals. Report which constraint was missing.
- Refit after removing outliers. Retain covariance of the supported solve, held-out residuals, per-pixel temporal dispersion and validity. Mark single-anchor regions as such. A stable wrong prediction is still possible. Monocular reconstruction supplies an estimate with bounded uses.

**A worked drift example.** At the reference frame the desk and wall have inverse depths 1 and .5. Later they read 1.30 and .70. The fitted correction is `q=(q̂−.10)/1.20`. The speaker now reads 1.60. Her corrected inverse depth is 1.25, hence Z=.80u. The desk stays at 1u. A card at .90u now crosses **behind** her. A per-frame normalization to the speaker would have thrown away exactly the motion needed to make that decision.

#### D. Stabilize surfaces, preserve new information

1. With known poses, reproject static samples from two frames on either side into the current view, z-buffering nearest support. Without poses, use the flow-based local trend below on supported tracks and omit the world projection. For moving face regions use their fitted rigid transform. For other moving regions warp along validated flow and estimate a local linear trend in log Z versus source PTS. Evaluate the robust fit at the current instant. Do not apply a rigid wall transform to a moving hand.
2. Reject flow round-trip failures, incompatible identities, different matte sides, depth discontinuities and disocclusions. Keep the current observation on new support. Blend a weighted median of consistent samples with the current measurement by inverse variance. Use a 5 × 5 joint bilateral pass on inverse depth with spatial σ=2 px, luma σ=.08 and a hard stop at a 6% depth jump. Upsample foreground and background independently. Extend foreground depth to fractional hair alpha only from its own connected interior.
3. Store tiled R32F Z, R16F depth uncertainty, validity bits, boundary class and optional packed normals. Retain `K,T,g,b` in full precision. Propagate inverse-depth error as `σZ ≈ σq/q²` and include pose and calibration uncertainty. A direct normal and a fitted tangent normal that disagree remain a warning. Raw flow and depth are reused for new work. Changing a lamp cannot start a depth job.
4. Report quality per operation. A crossing asks whether depth order can be separated. A light asks whether local surface orientation and the shadow ray are supported. Blur asks whether Z error could change the radius visibly. Return a time span, screen region, residual and repair option, rather than a single global “confidence 92%.”

**The common difficult take.** Locked phone, moving speaker, plain wall. A declared fixed camera gives identity poses. A wall patch supplies one stationary anchor. A rigid face fit can supply a second moving anchor. If only the wall survives, hold shift and estimate gain with larger uncertainty. A face-local fill can remain usable even if the desk is unknown. If neither constraint exists, a title can still follow the speaker and disappear behind hair. A card at ambiguous depth must report that specific crossing. Nothing requires manufacturing parallax.

### 5.5 Put captured and invented geometry in the same view

`at_depth(track, scene)` samples a tracked anchor. Use the weighted median of valid interior Z in a 9 × 9 patch on the correct surface. Reject mixed modes at a depth discontinuity. Lift the **original** UV ray using that Z. `Xview=Z K_i⁻¹x` gives a point in the current camera. Only a supported pose permits `Xworld=T_i⁻¹ Xview`. The result carries position, basis and uncertainty. A person-relative group can follow this point. A world-fixed light can pin its value once at the reference PTS. Projecting the lifted point back must recover the original UV before the output crop.

**When the camera pose is unknown**, attach the group origin to the current lifted point, express local offsets in that view's axes and use `Xc=Xview+Rlocal × offset`. All distances still use the common shot scale. There is no world transform for this branch. A world pin or world-fixed light fails with `pose_required`. The view-space orbit and focus remain defined.

For a world child vertex v, the consuming camera sees `Xc=T_i G_parent G_child v`. Keep `Z=Xc.z`, project with K, clip before division, and interpolate depth perspective-correctly. An unbound group allocates no intermediate plate. Keep fragment ID, premultiplied linear RGBA and positive optical Z for every contributing surface. A plate supplies only its plane's Z. A scene mismatch, missing camera or unsupported world transform fails before drawing.

For a camera-facing collection use camera-aligned axes at its evaluated center. A world-facing collection keeps its parent axes. Facing the camera rotates the artwork about its own center after distributing the centers. The orbit's depth excursion survives. A stage camera and a captured one are interchangeable only after explicit alignment.

### 5.6 `depth_occlusion(target, subject, scene, band)`

Use this when the art can cross the person. For a simple title permanently behind someone, §5.2 already solves the problem. Bind the target and subject to the same occurrence, K, pose, depth basis, sample time and distortion map. Reject an ordinal map, unrelated capture or flattened multi-depth target.

**At one pixel**, larger Z is farther away. For each graphic fragment i,

```text
d_i   = Zgraphic_i − Zperson
sigma = sqrt(varGraphic + varPerson − 2 × covariance)    in the same basis
w_i   = smoothstep(−band, +band, d_i)
```

Here w is the fraction of the intended soft crossing on the far side. Use the relative variance from the joint solution when the card follows the same person. Without known covariance use the conservative sum of standard deviations. At `band=0` use the hard sign, tie broken toward the person. Require either `|d_i| > band + 2σ` or a deliberately soft transition with `2σ ≤ band`. Otherwise report `order_uncertain`. Aiming for a softer crossing is an explicit creative edit, never a way to hide arbitrary tracking errors.

**Composite a person once.** In the opaque case normal front-to-back transmittance is enough. At antialiased edges and with overlapping translucent cards a single nearest-depth texture loses information. Use a tiled depth-sorted fragment list or repeat depth peeling until empty. Discard zero coverage. Process front to back with object ID for exact ties. If memory fills, process additional depth ranges. Never discard the rest.

1. On the background branch composite all cards in depth order over B, giving `Cbg`. On the foreground branch composite only fragments in front of F, giving `Cfg`. Combine `C=αCfg+(1−α)Cbg`. Within fractional hair use the edge colors in §5.2. Outside α, no person-depth read is needed.
2. For a soft band use a shared coverage threshold per subpixel. Insert the person before fragment i when `w_i` crosses that threshold in sorted order. Integrate the intervals between successive w values, or use a fixed stratified subpixel pattern. This preserves one person surface and correctly handles a transparent near card in front of a far card.
3. Blur and shutter sampling must see the individual surfaces. When a lens pass is active, defer the final resolve and do the same visibility comparison for each lens sample. Never blur a finished hard cutout across the foreground.

At person Z=.80u and band=.02u, a card at .62u covers the shirt and a card at 1.10u is hidden there. Both remain visible over the room. A tilted card can cross the threshold within **one triangle**. A single center depth per card cannot satisfy that.

### 5.7 `world_light(scene, target, space, pos, direction, color, power, reach, softness, shadows)`

Supply exactly one of a point position or a direction toward a distant emitter. `space` is `"view"`, `"subject"` with a lifted anchor, or `"world"`. Point positions use the selected basis. `reach` is the reference distance at which power is defined, `softness` is emitter radius for a point or angular radius for a directional light. `shadows` is `"off"`, `"visible"` or `"required"`. The last requires supported ray paths. The call returns an editable light relation.

```cue
take = footage("desk")
face = isolate_subject(take, seed=[.46,.32], ref=take.start)
room = reconstruct(take, ref=take.start, subject=face, motion="fixed")
lamp = world_light(room, target=take, space="world", pos=[-.38u,-.20u,.65u],
                   color="#FFD09D", power=.7, reach=.5u, softness=.06u, shadows="visible")
lens = depth_blur(take, scene=room, focus=1u, gain=22px, limit=18px)
```

**Pass 1 · Surface.** Unproject the stabilized Z grid. Compute tangents from the smaller depth jump on each axis at radii 1 and 3 px. Cross, normalize and flip toward the camera. Blend only agreeing scales. On walls or a desk fit bounded planes by RANSAC and weighted least squares. Substitute the plane normal only inside its observed support, within two depth standard deviations and 15° of the local normal. On the face use the model normal as a second estimate after transforming to the same axes. Flag > 25° disagreement or a degenerate tangent. Restrict smoothing to the same surface. RGB texture alone must not emboss a shirt pattern into geometry.

**Pass 2 · Irradiance.** Transform the lamp into the current view once. For a position L and point P, set `l=normalize(L−P)`, `r=|L−P|`. Use `E = power × linearColor × max(0,N·l) × (reach²+s²)/(r²+s²) × V` where s is emitter radius with a positive near clamp. Directional sources omit distance falloff. Doubling every length in a relative scene leaves the appearance unchanged. A metre-based lamp uses registered distances. Absolute lux still needs radiometric calibration.

**Pass 3 · Contact and visibility.** For each of eight fixed disk samples of an area source, march 24 steps from a normal-biased receiver to the emitter. Project each candidate back into the source depth pyramid. Mark a blocker only on an observed depth crossing within a thickness of `max(2σZ,.005Z)`. Refine a crossing with four bisections. Rays leaving the frame, entering missing data or passing an unobserved back face become unknown. In visible-only mode use observed blockers, treat unknown paths as unblocked and report their fraction. Required mode refuses them. Estimate contact occlusion from eight screen directions at three radii on the same reconstructed surface, weighting positive horizon elevation and distance. Apply contact attenuation to added ambient fill only. Filter visibility with a normal- and depth-weighted 5 × 5 kernel. Reproject accepted neighbor estimates only when both geometry and light state agree.

**Pass 4 · Composite.** A camera image already contains lighting. Treat this as additive relighting of visible surfaces. Use a bounded reflectance proxy `ρ=clamp(I/max(.08, guidedLuma(I)),0,2)` for linear I, with same-surface luma guide. Apply `I' = I + ρ × E/π` to the selected receiver, keeping measured highlights in float until output tone mapping. With zero power the original pixels are identical. Multiple lights add before tone mapping. Reconstruct mixed edges by material side before recombining. Preserve the original grain residual at full resolution.

A single shot cannot reveal true albedo, remove baked shadows, recover clipped highlights or expose off-camera blockers. Exact replacement lighting and full-room hidden cast shadows require additional observations. A gradient painted on a face cannot satisfy this call. Missing normals block the affected target. A missing room pose blocks a world-fixed light while leaving a separately requested view light available.

### 5.8 `depth_blur(target, scene, camera, focus, gain, limit)`

Bind a captured `scene` or an authored stage `camera`. A captured camera uses its scene implicitly. The target is a clip plus its registered spatial children, or a spatial group. Supply focus as positive optical Z, a lifted track or an object's center in the selected view. A point on the subject uses the robust interior patch in §5.5. An authored focus pull is a normal channel. A missing focus sample is explicit.

For an ordinary MP4 choose `gain` and `limit` in design pixels. Let F be focus Z. The signed circle-of-confusion **radius** is

```text
r(Z) = clamp(gain × (1 − F/Z), −limit, +limit)
```

Near is negative. A global scale change cancels. Focus at 1u with 24 px gain gives −6 px at .8u, zero at 1u and +12 px at 2u. This works on the same estimated depth used by graphics. A synthetic object and a real cheek at equal Z have the same radius.

A calibrated thin-lens request replaces gain with `lens={focal, fNumber, sensorWidth}` in consistent metric lengths. For F > f use `gain = Wpx × f² / (2 × sensorWidth × fNumber × (F−f))`. No assumed sensor size or f-stop for a phone clip. Estimate radius error from `gain × (F σZ/Z² + σF/Z)` before saturation. Above 1 px uncertainty on a requested sharp boundary, flag `focus_uncertain`. Smooth accepted track measurements in inverse depth. Keep deliberate rack-focus keys unsmoothed.

**Resolve on GPU.** Separate visible foreground, background and synthetic fragments. For each of 24 fixed low-discrepancy unit-disk lens offsets v, project each sample to `xy + v × r(Z)`. Splat adjacent same-surface samples as small connected quads, break connectivity across depth jumps, z-sort and composite with fractional coverage at the shifted positions. Average linear premultiplied results. A zero-radius pixel stays sharp. This is an aperture integration over observed surfaces. Blurring a flat image with a varying kernel makes near silhouettes leak into the background.

Newly exposed background takes supported samples from registered neighboring frames with nearer occluders excluded. Never smear hair into that space. Store missing coverage per pixel. An uncovered aperture sample with no observed background is `missing_background`. Return the supported smaller radius or request a clean plate. Do not silently shrink the requested blur. Existing defocus in the filmed image remains. This operation adds optical softness, it cannot recover missing focus.

### 5.9 Distribution, fields and relationships

**`distribute_collection(items, rule, …)`** takes an ordered collection or text selection and emits a transform relation. The relation owns the placement parameters. It never bakes a transform into a member. With rank i, count n and angle θ = phase + i × sweep / n for a closed curve, the following rules are sufficient.

| Rule | Center in parent units |
|---|---|
| `"line"` | `start + i × step` |
| `"grid"` | `start + [i mod columns, floor(i/columns)] × cell` componentwise |
| `"path"` | `point(path,i/(n−1))` for open paths, with a singleton at 0. Optional tangent orientation. |
| `"ellipse"` | `center + [rx cos θ, ry sin θ, 0]`, then rotate the offset about X by `tilt`. In 2D omit Z and tilt. |
| `"orbit"` | `center + [rx cos θ, −ry sin θ, rz sin θ]` in camera-aligned axes. Positive sine places a member higher and farther. |

Centers default to the group origin. Default phase is 0deg, sweep 360deg. `facing="camera"` gives camera-parallel faces. `"tangent"` aligns local X to the curve derivative and retains the declared plane normal. `"fixed"` preserves member axes. A member's local offset, rotation and scale apply after the rule. For words, distribute measured ink centers in text-local coordinates around the text origin. Apply the text object’s own pose afterwards. Reject empty sets, mixed bases and degenerate tangents. The GPU receives per-instance transforms and stable IDs. A radius patch changes only matrices and downstream visibility.

**`field(items, expression)`** samples a typed expression for each member using `i`, `n`, pre-effect position `p`, project time `t` and stable slot key. **`property_relationship(path, expression, mode)`** connects that result or another animated value to a property. A field result joins by slot ID. Scalar values broadcast only to identical types. If a relation reads its own output, even at another time, reject the dependency cycle with its full path. A base layout read uses the pre-driver value explicitly.

Math includes arithmetic, vector construction, dot and cross products, normalize, length, distance, clamp, lerp, smoothstep, sin and cos of angles, `sample(path,t)`, `velocity(path,t)` and §4 geometry. `random(seed,key)` hashes the serialized project seed, expression seed and stable key with a fixed 32-bit PCG output permutation, mapped to [0,1). Reordering affects rank-dependent delay while leaving a member's random value alone. Evaluate time-varying properties at the requested instant. No writes or previous-frame state. A non-finite result, invalid normalization or missing sample identifies the exact node, time and member.

### 5.10 `add_tool` gives the agent new behavior

A tool can describe a relationship the editor's authors never anticipated. Consider a row of annotations. As the speaker moves, the annotation closest to her hand rises and the others settle. The agent sets the anchors and response. The editor only measures distance and carries out the movement.

```cue
add_tool lift@1(hand:Track, labels:Collection, reach:Px, amount:Px) {
  influence = field(labels, 1 - smoothstep(0px, reach, distance(p, hand.xy)))
  liftY = property_relationship(labels.pos.y, -amount * influence, mode="add")
}
```

```cue
take = footage("explainer")
wrist = track_person(take, part="right_wrist", seed=[.52,.40], ref=take.start)
tags = compose.text(each({a:"Cost", b:"Time", c:"Risk"}), width=180px,
                    pos=each({a:[220px,910px], b:[540px,910px], c:[860px,910px]}))
wave = use(lift@1, hand=wrist, labels=tags, reach=330px, amount=64px)
```

```cue
change: wave.amount = 96px
change: tags.b.fill = "#FCB833"
```

`hand.xy` is the track's mapped position in the same uncropped canvas as p. The field reads base positions, so the lift cannot feed back into its own distance. Incompatible canvases need an explicit projection. A missing wrist produces an interval error for this relation. The tool has invented a spatial motion rule without adding a new renderer operation. A tool can also create text, geometry, collections, events, artifact requests and nested tool instances using the very same bindings. Channels inside a tool use `motion`. No special emit step.

**Compilation.** Resolve typed parameters, parse expressions into an immutable tree, instantiate references and expand `each` only over bounded keyed inputs. Tools may call pinned earlier definitions in an acyclic graph. Store every local binding under `instance/localID/slot` where applicable. All named parameters are exposed. Store links to arguments instead of copied literals. A structural change reconciles children by local ID and slot. Removing a referenced or overridden member requires resolving the orphan. Updating a definition creates a new version. Existing instances retain their digest and expanded decisions until explicitly migrated.

**Bounded Cue.** Each expression allows 256 nodes, nesting depth 24, 16 property samples and 2,048 scalar operations per member per sample. A tool allows 128 slots per expansion, depth 8 and 2,048 generated nodes including children. Reject excess before expansion using the product of declared cardinalities. Reject recursive calls, cycles, mutable state, unbounded iteration, arbitrary shaders, network, system time, host evaluation and undeclared asset access. Return a source span and the calculated limit. A custom tool can combine available mathematics, geometry and evidence. It cannot create a missing CV capability by naming one.

## 6. Four examples, one vocabulary

These are applications of §§2–5. The editor's vocabulary should survive replacing every clip here. Names in quotes identify hypothetical raw takes, pinned fonts, stills and artwork in the input manifest. Each example is independent. The finished reference videos are never inputs to a recipe. Timing values, media names and creative choices are proposed starting points. The visible beats come from the supplied references. Word anchors assume aligned dialogue in the raw takes.

### 6.1 Ref-14 · Independent responses to one hit

On a 1080 × 1920, 30 fps canvas the chair recedes, “Make” and “better” drop separately, a small red stroke leads into the blurred red title, block accents scatter and sharpness returns. Outlined marks hang beside the word. The supporting line and a descending stack of pictures arrive later.

```cue
frame = group("canvas")
host = footage("seated", parent=frame)
pull = motion(frame.scale, host.start, [(0f,1.38),(10f,1)], ease="out")
lead = compose.text(each({a:"Make",b:"better"}), font="sans", size=76px, fill="#191417",
                    pos=each({a:[300px,184px],b:[750px,184px]}))
drop = motion(lead.pos.y, host.start, [(0f,-58px),(7f,184px)], stagger=3f, ease="out")
hit = event(word("scripts") - 2f, peak=7f, release=17f)
tick = compose.shape("rect", size=[5px,260px], pos=[540px,536px], fill="#AD0016",
                     at=hit.start - 4f, until=hit.start)
wordmark = compose.text("Scripts", font="display", width=656px, fill="#AB0014",
                        pos=[540px,312px], at=hit.start, spread=68px)
blocks = compose.shape("rect", size=[54px,54px], fill="#AB0014", at=hit.start,
          pos=each({a:[296px,188px],b:[880px,182px],c:[380px,565px],
                    d:[434px,565px],e:[774px,565px],f:[774px,619px],g:[828px,565px]}))
marks = compose.shape("rect", size=[42px,42px], radius=8px, fill="none", weight=3px,
                      pos=each({l:[118px,310px],r:[962px,310px]}), at=hit.start)
couple(hit) {
  pop = drive(wordmark.scale, [(0f,.36),(on_peak,1.30),(13f,.94),(on_release,1)])
  sharp = drive(wordmark.blur, [(0f,32px),(on_peak,7px),(14f,0px)], offset=+60ms)
  halo = drive(wordmark.glow, [(0f,0),(on_peak,.78),(on_release,0)])
  settle = drive(wordmark.pos.y, [(0f,348px),(on_peak,294px),(15f,316px),(19f,312px)])
  flash = drive(blocks.opacity, [(0f,0),(2f,1),(on_peak,1),(13f,0)], stagger=1f)
  fly = drive(blocks.pos.y, [(0f,0px),(on_peak,-20px),(16f,-84px)], mode="add")
  spin = drive(marks.turn, [(0f,-24deg),(on_release,36deg),(40f,104deg)])
}
line = compose.text("with this formula", font="sans", width=442px, pos=[552px,465px], fill="#161416")
say = motion(line.words.opacity, word("with") - 1f, [(0f,0),(3f,1)], stagger=4f)
snaps = compose.image(each({a:"red_room",b:"window",c:"car"}), radius=22px,
          width=each({a:142px,b:192px,c:266px}), turn=each({a:7deg,b:3deg,c:-5deg}),
          pos=each({a:[216px,520px],b:[154px,692px],c:[230px,902px]}))
show = motion(snaps.opacity, word("with") - 3f, [(0f,0),(5f,1)], stagger=5f)
clear = motion(snaps.blur, word("with") - 3f, [(0f,25px),(8f,0px)], stagger=5f)
```

`change: sharp.offset = 30ms` adjusts the softness without retiming the peak. The blocks are simple independent shapes. Splitting seven glyphs into an arbitrary number of “fragments” would describe a different picture.

### 6.2 Ref-10 · Follow a moving subject, keep crossings real

The useful part is a short shot of a walking person with a revolving band of photographs. Here the take is a three-second ordinary phone clip. Six visible slots are independent of the media library. The agent chooses the anchor, radius and phase.

```cue
walk = footage("walk")
p = isolate_subject(walk, seed=[.51,.44], ref=walk.start)
body = track_person(walk, part="chest", subject=p)
eyes = track_person(walk, part="head", subject=p)
room = reconstruct(walk, ref=walk.start, subject=p)
view = camera(scene=room)
lock = camera_lock(walk, eyes, anchor=[540px,582px], strength=.65, zoom=1.22)
rig = group("unbound", camera=view, over=walk)
attach = follow(rig, body, ref=walk.start, scene=room, offset=[0u,.16u,0u])
cards = compose.image(each({left:"fabric",a:"palms",b:"lamp",c:"hands",d:"stone",e:"profile"}),
                      parent=rig, size=[.16u,.115u], radius=.008u)
ring = distribute_collection(cards, "orbit", rx=.29u, ry=.055u, rz=.23u, facing="camera")
turn = motion(ring.phase, walk.start, [(0s,180deg),(walk.end - walk.start,540deg)], ease="linear")
arrive = motion(cards.scale, walk.start, [(0f,.01),(8f,1)], stagger=2f, ease="out")
leave = motion(cards.opacity, walk.end - 9f, [(0f,1),(9f,0)])
cross = depth_occlusion(rig, p, room, band=.035u)
```

`change: cards.left.asset = "portrait"` preserves the slot. `change: ring.rx = .36u` widens the path. `change: lock.strength = .4` changes framing alone. The orbit rotates in depth even if lock strength is zero. A prerequisite for this particular crop is sufficient source margin.

### 6.3 Ref-02 · Film live text in depth, then film the finished picture

The opening question travels around the seated speaker at different distances. A closer take interrupts the ring, with oversized words behind the speaker. Later the same moving picture and typography shrink into a post. The camera rushes to a bookmark that fills in. These are two different uses of nesting. Use a 720 × 540, 30 fps project.

```cue
q = footage("question", show=false)
cam = camera(focal=720px, shutter=144deg)
stage = group("unbound", camera=cam, until=q.end)
back = compose.video(q, parent=stage, width=5u, pos=[0u,0u,3.6u])
ask = compose.text("how do you do that 3D text effect", font="sans_bold", size=.102u,
                   parent=stage, pos=[0u,0u,1.65u], at=word("how", in=q))
wheel = distribute_collection(ask.words, "ellipse", rx=.48u, ry=.39u, tilt=43deg,
                              phase=-90deg, facing="tangent")
arc = motion(wheel.phase, ask.start, [(0f,-90deg),(q.end - ask.start,80deg)], ease="linear")
pull = motion(cam.pos.z, ask.start, [(0f,.34u),(18f,-.48u)], ease="out")
dof = depth_blur(stage, camera=cam, focus=1.9u, gain=28px, limit=20px)
reply = footage("reply", at=q.end)
person = isolate_subject(reply, seed=[.51,.4], ref=reply.start)
big = compose.text("Well", font="sans_bold", width=678px, pos=[360px,198px],
                   at=word("well", in=reply), until=word("no", in=reply))
hide = behind(big, person)
no = compose.text("NO", font="sans_bold", width=612px, pos=[360px,202px],
                  at=word("no", in=reply), until=word("just", in=reply))
hide_no = behind(no, person)
fees = compose.text("fees", font="italic", width=228px, pos=[360px,430px],
                    at=word("fees", in=reply), until=word("courses", in=reply))
```

For the pull into the post, use a 1080 × 1200 local canvas. Its 1080 × 810 live opening is centered. The only UI asset is stationary chrome with an empty opening and no bookmark. The bookmark is a vector. The take has enough tail after “possible” for the camera move.

```cue
last = footage("close", at=reply.end, show=false)
eye = camera(focal=720px, shutter=144deg)
desk = group("unbound", camera=eye, at=last.start)
post = group("plate", parent=desk, size=[1080px,1200px], width=3u, pos=[0u,0u,3u])
live = compose.video(last, parent=post, size=[1080px,810px], pos=[540px,600px])
face = isolate_subject(last, seed=[.63,.4], ref=last.start)
copy = compose.text("as\nsimple\nas\npossible", parent=post, font="sans_bold",
                    width=370px, pos=[388px,607px], align="left")
occlude = behind(copy, face)
appear = motion(copy.words.opacity, word("simple", in=last) - 4f, [(0f,0),(3f,1)], stagger=4f)
ui = compose.image("chrome", parent=post, width=1080px)
save = compose.shape(path("M0 0 L42 0 L42 54 L21 40 L0 54 Z"), parent=post,
                     pos=[985px,1060px], fill="#161616", stroke="#FFFFFF", weight=3px)
beat = event(word("possible", in=last), peak=10f, release=29f)
couple(beat) {
  film = drive(eye.pos, [(0f,[0u,0u,0u]),(on_peak,[0u,0u,-2u]),
                         (21f,[0u,0u,-2u]),(on_release,[1.236u,1.278u,2.55u])])
  fill = drive(save.fill, [(on_release,"#161616"),(on_release + 2f,"#FFFFFF")])
}
```

At Z=3 the live opening projects to exactly 720 × 540. The icon center in stage units is `[(985−540)/360,(1060−600)/360]`. Moving the eye there centers the icon. The inner picture keeps playing. The ring needed independent depth. The post deliberately has one surface.

### 6.4 Ref-03 · Reuse a glyph across a cut

Two overlapping takes on a 720 × 1280, 30 fps canvas. The indoor line slides away. The garden appears around a huge S carrying the indoor footage. The S becomes white and lands as the first letter of the outdoor line. Use the same pinned display face in both words. This example assumes one glyph per Latin letter.

```cue
a = footage("inside")
b = footage("garden", at=a.end - 1s)
land = word("second", in=b)
exit = land - 27f
top = compose.text("SIMILAR", font="display", width=364px, pos=[360px,654px],
                   at=word("similar", in=a), until=exit)
p = compose.text("PROPERTIES", font="display", width=694px, pos=[360px,746px],
                 fill=gradient("#A4CA42","#365511"), at=word("properties", in=a), until=exit)
out = motion(p.pos.x, exit - 10f, [(0f,360px),(10f,-380px)])
away = motion(top.pos.x, exit - 10f, [(0f,360px),(10f,1050px)])
next = compose.text("SECOND", font="display", width=418px, pos=[410px,386px], at=land)
dock = box(next.glyph[0])
s = compose.shape(p.glyph[9].outline, at=exit, until=land, opacity=0)
sweep = motion(s.pos, exit, [(0f,[-48px,742px]),(13f,[465px,650px]),(27f,dock.center)])
size = motion(s.width, exit, [(0f,64px),(9f,1480px),(18f,1040px),(27f,dock.width)])
cut = transition(a,b,at=exit,until=land,keep=s.coverage,tint="#FFFFFF")
open = motion(cut.expand, exit, [(0f,1800px),(8f,0px)])
white = motion(cut.mix, land - 6f, [(0f,0),(5f,1)])
tail = motion(next.char[1:6].opacity, land, [(0f,0),(2f,1)], stagger=1f)
```

The source is glyph **9**, the last S. The incoming ink box supplies both landing coordinates and width. The invisible shape emits coverage only. The expanded starting mask covers the first frame, the shrinking mask keeps the old shot **inside**, and the half-open handoff paints the letter just once. The original sources must cover the overlap. An incompatible glyph binding stops the edit.

## 7. Build vertical slices that generalize

The unit of progress is an editable passage on real footage. Each slice ends with the authored block, its targeted revision, a real-time playback and the full-resolution frames where the behavior is hardest to judge. Use a different take and different visual treatment for the second pass. If the same idea only works on one reference, the slice is still open.

| Slice | Smallest complete editor to ship | What must survive a change | When to stop and repair |
|---|---|---|---|
| **1 · Cut and emphasize a sentence** | Place two raw takes, retain dialogue, bind a repeated word and a pause, shape type, couple a hit to independent channels and render with mixed audio. Use the title timing in §6.1 as one exercise. | Remove a false start, retime one occurrence and change one value on the hit. The intended token, subframes, onset, blur lag and sound stay coherent. Move the design to a new typeface and a different speaker. | Wrong word after trimming, missing glyph edges, shared blur/scale timing, double audio or a revision requiring reconstruction of the edit. |
| **2A · Put something beside and behind a person** | On an ordinary phone take produce tracked labels, exact point attachment, clean alpha, independent follow and framing. Complete §0. | Switch follow, lock and behind one at a time. A stationary caption stays put, the attachment retains its offset and neither hair nor a crossing hand gets a dark fringe. | A depth job is required for an always-behind label, a track switches people, or a lock moves an overlay twice. |
| **2B · Share depth with a moving speaker** | Start with a fixed RGB take and a lean toward the lens. Establish one basis, render a single sloping translucent graphic through the hand and torso, then a live group like §6.2. Add supported translating shots with static landmarks. | Move the graphic continuously through the person. At one instant, near and far fragments survive on the correct sides. Change one asset and reframe. A wall stays fixed while the face approaches. | Whole-card popping, drift, unexplained changes of scale, hair halos, hidden clipping, or a reference that only works with measured depth. |
| **3 · Invent a behavior during an edit** | Expose the typed relationships already needed by the first shots. Add §5.10's bounded tool definition, slot expansion, fields and overrides. | Author a previously unseen response, reuse it with a different number of items, reorder them, change one input and keep one member override. | The treatment needs renderer code, a new engine operation named after a style, or discarded manual decisions. |
| **4A · Attach and refocus** | Track a moving monitor, attach live artwork, then rack focus between the person and attached or authored surfaces. Include a designed perspective stage and an explicit live plate. | Change copy, move the focus plane and retime the take. Perspective remains attached, the moving monitor stays live, and foreground edges never borrow wall color. | A billboard slides on perspective change, a plate is flattened by accident, or unobserved background gets painted in as fact. |
| **4B · Light a real speaker** | Move a relative lamp in a normal desk shot. Reuse the existing depth, normals and receiver masks. Then verify calibrated offsets on a separately measured take. | Reverse the light direction and move it toward the surface. Nose, face, wall and contact response must respond to their orientation and distance. Zero power returns the original. | Shading follows the screen, breathes with depth normalization, destroys measured highlights or claims hidden geometry. |
| **5 · Deliver an unfamiliar interview** | Edit a continuous multi-take passage with cuts, pauses, a graphic system, spatial interactions, transitions and sound. Include an unrelated interview that shares no reference composition. | Cut a sentence, replace a graphic, change the camera treatment, update a tool, then export. Direct seek, playback and export should agree at the edit boundaries and under motion. | The agent has to reauthor unaffected work, request a full analysis on import or debug internal GPU passes to get an ordinary revision through. |

The first engineering risk to retire after the basic speech edit is **whether a real RGB take supports an honest depth crossing**. Use the simplest sloping graphic that exposes a bad answer. A polished orbit can hide a bad depth estimate. A single hand passing across that graphic cannot. Build only the geometry required by that slice, then reuse it for the next one.

## 8. Failure is part of the interface

Return a diagnostic to the consumer that asked for the unsupported result. Include the operation, affected node, exact source PTS range, corresponding project span, region, evidence, requested tolerance and the smallest useful correction. Here is a sample receipt for a local crossing.

```json
{
  "status":"partial",
  "node":"cross",
  "reason":"order_uncertain",
  "source":{"asset":"walk","timeBase":[1,90000],"pts":[94500,103500]},
  "projectSeconds":[[21,20],[23,20]],
  "uvBox":[0.38,0.48,0.55,0.64],
  "evidence":{"basis":"walk_ref","gapU":0.012,"twoSigmaU":0.046,"bandU":0.035},
  "repairs":["supply a depth constraint for the hand","move the path beyond the uncertain interval"]
}
```

- **Keep the valid work.** A bad wrist track can block a dependent caption for four frames. It cannot invalidate the interview's audio, all other tracks or unrelated graphics.
- **Require explicit alternatives.** An always-behind matte, a lens-aware crossing, a uniform blur, a depth blur, a designed 3D stage and a measured camera solve each have distinct meanings. Never substitute one for another. A missing capability, asset, model, font or backend names itself.
- **Protect the picture.** Preview may display an explicitly marked diagnostic region. Export refuses unresolved dependencies intersecting the requested output. It never writes a missing layer, guessed camera, bounding-box matte or stale frame as success.
- **Protect authorship.** Keep the last valid revision. A rejected patch names the conflicting paths and leaves it untouched. A source reanalysis can be prepared separately and bound deliberately. New models cannot silently change an existing film.

Cue earns its ambition when an agent can make a surprising edit on an unfamiliar speaker, explain what drives every part of it and revise one decision in a single request. The new interview is the deciding case.
