# Cue backend audit

## Release judgment

Astra built a substantial media foundation. It has real source identity, rational clocks in the core, shaped outlines, a GPU compositor, audio mixing, immutable-looking project files, local speech and vision preparation, and a public backend surface. Those pieces are worth keeping.

The implementation is not an end-to-end agentic video editor yet. The largest problem is architectural. Several authoring relations are accepted, persisted, measured, and reported as ready, but they are absent from the evaluated picture plan. Other failures come from two competing representations of authored intent, dependency invalidation that stops at the node level, and evidence models that are weaker than the claims made by their names.

This review prioritizes code paths and contracts. It does not propose source changes and it does not treat the test count as product evidence.

## What is genuinely implemented

- `src/project.ts` records source digests, stream metadata, color interpretation, revision blobs and registered fonts. `src/media/decode.ts` carries source PTS into a native sample reference. `src/clock.ts` represents many operations as reduced integer rationals.
- `src/ink/layout.ts`, `src/ink/font.ts`, `src/ink/mesh.ts` provide real HarfBuzz shaping, clusters, counters, outlines, stroke geometry and glyph meshes. `src/picture.ts` can keep text parts addressable and can turn a glyph outline into a live shape.
- `src/evaluation.ts`, `src/kinematics/curve.ts` have a coherent direct evaluator for ordinary scalar, vector and color channels. The curve implementation includes linear, smooth, cubic, Hermite and spring evaluation.
- `src/render.ts` has a real decode to linear working pixels, GPU readback, audio mix, temporary output publication and MP4 mux path. `src/delivery/audit.ts` performs useful container and cadence checks.
- The vision preparation code contains real work. `src/vision/person.py` has a two-pass MediaPipe and Lucas-Kanade tracker with identity costs and smoothing. `src/vision/patch.py` has a normalized plane fit. `src/vision/deform.py` has an 8 by 8 ARAP-style mesh solve. `src/vision/depth.py` has a MoGe prior, camera solve, robust gauge fitting and dense surface records.
- `src/optics/index.ts`, `src/optics/focus.ts` and `src/optics/light.ts` are the strongest isolated subsystem. They contain actual GPU plane uploads, uncertainty-aware focus, aperture sampling, normals, visibility and lighting. They are not connected to the public picture renderer.

## P0. The public graph can claim an effect that never reaches pixels

### P0.1 Captured-world and depth relations stop before the renderer

The public catalog advertises `behind`, `depth_occlusion`, `world_light`, `depth_blur`, `pin`, `follow`, `camera_lock`, `track_surface` and `reconstruct` in `src/catalog.ts:70-91`.

The actual picture lowering in `src/picture.ts:166-180` produces ordinary `Draw`, `Stack` and `Transition` layers. `src/renderer/plan.ts:7-30` has no captured-world attachment payload, no matte, no depth plane, no normals, no validity plane, no optical light pass and no relation pass. `src/render.ts:155-160` rejects explicit diagnostic passes, but it does not reject a normal render containing these unsupported relations. The result is an accepted revision with a ready render and a picture that can be byte-identical to the baseline.

The standalone optics library is not a hidden implementation of this feature. Its APIs are called by optics tests and worktree scripts. No path in `src/picture.ts` or `src/render.ts` consumes `Optics.focus`, `Optics.light` or `Optics.split`.

`at_depth` is an unconditional `depth_required` failure in `src/geometry.ts:208-214`. The renderer has no way to consume a depth sample even when one is prepared.

This violates the most important backend invariant. If an authored relation is unsupported, the transaction must be pending or rejected before it can be called a successful visual edit. A diagnostic-pass guard alone does not protect ordinary exports.

### P0.2 Spatial rendering is not a valid translucent 3D compositor

`src/renderer/device.ts:127-134` clears the depth buffer before it restores the depth write mask. A prior draw can leave the mask disabled. A reused target then receives stale depth values. The following frame's fragments fail the strict `LESS` test in `src/renderer/device.ts:209-210`.

At `src/renderer/device.ts:282-289`, a spatial stack immediately paints children into the destination and returns. It bypasses the stack's opacity, filters and isolated compositing. This means an unbound group cannot faithfully apply its own blur, grade, glow or opacity.

The draw model in `src/renderer/plan.ts:12-29` exposes only a boolean depth flag. `src/renderer/device.ts:197-215` enables one depth test and writes one depth value while alpha blending. There is no transparent fragment sorting, depth peeling, weighted order-independent resolve or per-pixel layer list. Overlapping translucent cards therefore depend on author order and stale depth state. The execution plan explicitly called for surviving translucent fragments, yet the active plan cannot represent them.

The 3D camera proof checks four stills and a positive measurement. It does not exercise the movie path, depth reset, transparency or group compositing.

### P0.3 Deforming surface evidence is thrown away

`src/geometry.ts:265-282` detects a prepared surface mesh, then returns `sourceMatrix(e,clip)`. It never uploads or evaluates the mesh vertices. `src/picture.ts:121-126` tessellates authored outlines only. `FramePlan` has no surface mesh or validity field. The expensive deform solver can produce a good mesh and the final draw still treats the target as a source-aligned rectangle.

### P0.4 Geometry queries and units disagree with the contract

`src/geometry.ts:364-379` returns `box(x)` in base ink coordinates and `box(x,t)` in output coordinates, which is useful. The query response in `tests/E-camera6` labels `box(front)` as `px` even though the value is in the unbound stage. The unit logic in `src/queries.ts:38-55` uses a shallow field lookup and does not carry the full basis through matrix projection.

`src/addresses.ts:23-45` accepts `.z` on any vector-shaped address. `src/validate.ts:83-111` validates that component independently. `src/evaluation.ts:273-282` only discovers the 2D versus 3D dimension later. A 2D shape can commit `pos.z=5px`, then fail on measure or render. This is a typed language failure published as a runtime failure.

## P0. Revision, dependency and patch integrity

### P0.5 There are two stores for author intent

Generated tool instances are expanded into `nodes` and `parts`, while explicit overrides live in `Project.overrides` `src/project.ts:38-43`. `src/compile.ts:347-355` deletes a dirty generated subtree, expands it from the template, then reapplies overrides. This ordering can restore an inspectable override while the newly expanded child still uses the old generated value. `inherit()` can clear the override without rebuilding the correct dependency.

Generated value bindings take another path. `src/compile.ts:285-298` rewrites an edit to a value node, and `:321-326` replaces that node before the normal override recorder runs. A later instance argument edit can reconstruct the original value and silently lose the change.

This is not an edge case. An agent will routinely change a tool argument after changing a local title, radius, fill or timing override. The contract needs one authoritative authored graph with explicit instance inputs and override nodes. The current representation has two mutation paths with different persistence rules.

### P0.6 Key and part identity is positional

`src/compile.ts:109-115` and `:218-228` mint key IDs from array position when a whole key list is replaced. `src/evaluation.ts:196-201` reads a key by that ID. Inserting a key before an existing key can make a saved `pop.keys[1]` edit refer to a different key without an orphan diagnostic.

Text parts have the same structural weakness. `Project.Part` in `src/project.ts:29` stores only `owner`, `kind`, `index) and paint fields. `src/addresses.ts:46-55` finds an existing part by the current index. `reconcileParts` remaps a layout but does not store a durable logical grapheme or glyph identity. A later reshape can cause historical selections to alias a new part.

The canonical patch is not always replayable. A fresh copy of the same base that receives a patch containing a newly created `head/p0` part can return `part_orphaned` because the patch has the setter but no part definition. The JSON surface therefore cannot be the durable edit protocol it claims to be.

### P0.7 Dependency analysis stops at the wrong boundary

`src/compile.ts:236-249` scans `node.p` and node slots. It does not treat every generated part field and override as a first-class dependency edge. `affectedBy` is built from this node-level scan at `:251-265`. `src/queries.ts:56-60` uses the same dependency model for dependents and diagnostics. A visible glyph paint change can return an empty affected range.

Dynamic dependencies are also validated at the base time. `src/validate.ts:16-54` and `:207-227` check motion units and relations during the base session. A property relationship can be accepted with an invalid unit or an expression that becomes cyclic only after playback crosses its active interval. The evaluator then throws at a later time.

### P0.8 Collection expansion is a snapshot, not a stable keyed graph

`src/compile.ts:388-395` lowers collection paths to static `many` address arrays. `src/evaluation.ts:379-400` uses the frozen member order and rank. Reordering or adding a collection slot does not reconcile existing drivers by key. The stale driver can target the old members while the new member receives a default or an unrelated rank.

The bounded tool budget is not enforced over the evaluation graph. `src/compile.ts:43-58` and `:84-104` charge syntax and generated bindings independently. Nested `field`, relationships and instances can exceed the declared 2,048 scalar operations per member because nested evaluations are not charged cumulatively in `src/evaluation.ts:377-400`.

### P0.9 Tool versions are not reproducible

`src/compile.ts:71-106` hashes the tool's declared ID, parameters and body. The digest excludes constructor signatures, dependency tool digests, compiler version and schema version. `src/compile.ts:146-182` re-expands instances from the current catalog and tool body on reopen. An instance stores a version name, not a pinned definition digest or emitted schema. Changing the implementation under the same tool version can alter an old project without an explicit migration. `change: wave.version` is field mutation, not schema-aware migration.

## P1. Speech, clocks and audio do not share one dependency contract

### P1.1 Speech selector identity is not invalidated transitively

`src/anchors.ts:78-90` binds a word or pause using evaluated selector values and stores `query=hash(n.p)`. `src/anchors.ts:119-130` reuses the old anchor when the raw syntax hash, source fingerprint and occurrence match. A selector through a value alias can change its resolved word while its parent anchor is retained. A changed word can move while a dependent pause remains attached to its previous artifact identity.

`src/compile.ts:336-339` clears only directly edited speech nodes. The dependency graph does not invalidate downstream anchor consumers from a changed selector or parent token. Preserve token identity through harmless recuts, then re-resolve all consumers whose resolved query or parent identity changed.

### P1.2 Speech preparation ignores the requested editorial window

`src/jobs.ts:111-116` passes `range` only into `visionTask`. `src/anchors.ts:50-54` and `src/editorial.ts:59-62` collapse a mapped occurrence to its outer bounds. `src/sound/remote.ts:20-46` then builds provider windows from that broad voice span. A one-second preparation request can schedule source audio outside the selected mapped interval. This violates the privacy and cost contract for remote speech.

### P1.3 The speech alignment implementation has a hard global scaling wall

`src/sound/evidence.py:157-189,225-240,297-301` constructs one CTC Viterbi table across the entire concatenated transcript. It refuses when the frame by symbol cell count exceeds 40 million. Ordinary long talking-head takes can reach this with a few thousand transcript symbols. `src/sound/remote.ts:215-237` reunifies remote windows before CTC, so the remote path can pay for a successful transcription and still fail alignment. The repair instruction says to split the range, while the job planner does not provide those bounded alignment windows.

### P1.4 Exact time is lost when a rational becomes a named value

`src/values.ts:66-68,100-131` preserves exact scalar arithmetic only for inline AST literals. `src/evaluation.ts:191,345` converts a referenced rate through JavaScript Number and recreates a decimal. `src/clock.ts:36-49` then ceilings sample and frame counts. The same rational written inline and through a named binding can land on different sample or frame boundaries. A named `.1+.2` can become 0.30000000000000004 and change the half-open range.

### P1.5 Source edit metadata is stored but not applied

`src/media/index.ts:149-150` stores `movieEdits`, but the stream index and `sampleAt` path use raw packet PTS and the asset origin. Nontrivial MP4/MOV edit lists, priming and empty lead edits are not normalized into the presentation clock. This can select hidden lead frames or shift sound while the project reports valid PTS.

### P1.6 The audio render cache omits incoming property writers

`src/render.ts:66-76,94-105` creates a sound cache key from audio spans and dependencies of the span fields. It does not include motion or relationship writers that drive those fields. A visual change can alter a linked sound gain while the cached WAV remains byte-identical. `src/evaluation.ts:445-464` also compiles a control from direct writers and freezes fields without a direct writer at the project start, so an indirect relationship can measure as animated while the emitted PCM remains fixed.

### P1.7 Decode and delivery audits prove timing more strongly than content

`src/media/index.ts:68-85,117-131` treats nondiscard packets as frames and resolves equal PTS by packet order. `src/media/decode.ts:34-42,58-70` starts decode at a PTS and validates emitted PTS, while `displayIndex` infers holes from DTS. Ambiguous same-PTS frames can alias between direct seek and sequential decode.

`src/delivery/audit.ts:91-104,135-161` checks packet count, PTS and decoded ordinal. It does not compare decoded frame content to the expected rendered frame fingerprints. A duplicated or wrong source frame with correct cadence can pass. The audio audit's aggregate correlation does not establish a maximum lag or prove each transient is present.

## P1. Vision and optics are prepared artifacts, not attached picture behavior

### P1.8 The stated backend choice is not pluggable heavy vision

`src/vision/inference.py:15-18` hardcodes `CPUExecutionProvider`. `src/vision/index.ts:179-187` launches local Python. `src/jobs.ts:89-90,153-168` allows `allowRemote) only for speech in the actual provider call. The planned serverless heavy-vision backend does not exist as an execution boundary.

### P1.9 Matte confidence can become falsely perfect

`src/vision/matte.py:131-159` uses a portrait matting pass plus a semantic re-anchor roughly every eight frames. `src/vision/transport.py:49-58` reports warped values even when forward/backward validation fails. `src/vision/matte.py:178-197` skips invalid neighbors during stabilization. If no usable neighbor remains, the initialized weight still produces a confidence of one. The disagreement gate catches some catastrophic changes but cannot prove hair, glasses, fingers, microphone gaps or an independent foreground prop.

The local implementation is a Hiera-style single-image prompt pass with zero video memory, re-anchored at a stride. It is not SAM 2.1 temporal segmentation. Edge recombination verifies an algebraic reconstruction identity, which is true for arbitrary alpha and residual storage. It does not validate that the selected alpha belongs to the same moving person.

### P1.10 Depth calibration is conservative in some places and ambiguous in others

`src/vision/depth.py:100-203` creates a relative reference gauge, fits camera support and stores dense Z, sigma and validity. It correctly refuses metric mode without external calibration. This is useful evidence preparation.

The world guarantee remains weak. `src/vision/camera.py:273-288` excludes held-out reprojection failures before taking medians. Translation uses a sparse initial structure and a limited keyframe set. `src/vision/gauge.py:280-287` treats any present entry as anchored, including held-out or locked entries. `src/vision/surface.py:193-236` treats positive Z as valid. A frame can therefore receive a strong-looking relative surface from fragile support. `depth.py` can downgrade a sequence to view scope while returning dense depth and mixed per-frame pose support. A consumer that assumes one world basis would be wrong.

The public TypeScript side does not expose the nested plane fields through normal observation reads. `src/geometry.ts:208-214` reads `sample[field]`, while Z and basis live in nested plane and artifact records. Even correct evidence cannot be addressed cleanly by the authored language.

### P1.11 Surface and optics are disconnected

`src/vision/deform.py` computes an ARAP-like mesh, but invalid cells and per-cell confidence do not become render inputs. `src/geometry.ts:275-282` ignores the mesh. `src/optics/focus.ts:162-178` and `src/optics/light.ts:72-153` have useful refusal logic, yet no public render path invokes them. This is a valuable library slice with no product behavior.

## P1. Agent surface and diagnostics are misleading

- `src/queries.ts:124-135` reports every driver as if it were a motion channel and suggests writable `.at` and `.keys` addresses. A `property_relationship` has different editable fields. The agent can follow an explain response into guaranteed `unknown_address` failures.
- `src/queries.ts:44-49` returns assets or fonts before nodes. `src/project.ts:70-101` and `src/compile.ts:275-285` do not enforce one namespace across aliases, nodes, fonts and assets. The same ID can resolve differently in inspect and expression evaluation.
- Quoted collection keys are accepted by the language parser, but `src/addresses.ts:107-121` emits a dotted writable path. A key such as `cards["top-left"]` becomes an invalid diagnostic or patch address.
- `src/validate.ts:124-143` does not fully enforce tool argument values. Invalid strings can pass for typed boolean and duration parameters, then remain literal values in the project.
- A 2D component, an indirect unit, a generated part or a pending evidence consumer can all make it through a ready revision and fail later. The system has typed errors, but its validation boundary is too shallow to make those errors useful to an agent.

## P1. Persistence and job lifecycle risks

`src/project.ts:183-190` writes a revision pointer before replacing `HEAD`. A crash between those writes leaves an orphan pointer. The next revision number comes from HEAD and can reuse the orphan's path, so a previously observed revision ID is not permanently immutable after recovery.

The job runner in `src/jobs.ts:52-84` is a useful local cancellation mechanism, but the actual heavy vision path has no remote cancellation, checkpointed provider artifact protocol or interval union. Preparing a second interval replaces the one binding with a new artifact and can make the first interval unavailable. A resumable evidence model needs per-source interval chunks and a binding that can cover a set of valid ranges.

## Verification status and why the current green report is insufficient

The build and unit suite are real checks. They do not close the product contract.

- The default suite reports 58 passes and one skipped opt-in acoustic test. The skipped test is not a Groq integration proof.
- The longest non-cache MP4 in `_test/runs` is five seconds. `_planner/GOAL/proof.md:44-48` requires a designed 15–30 second multi-take release with speech recut, live insert, geometry transition, spatial move, authored sound and a public revision.
- `tests/public-proof.ts:16-55` exports the desk vector movie before adding the title. Its title revision is queried as PNG. `tests/heldout-proof.ts:5-24` is a four-second kitchen shot with one headline and one ellipse. These are valid component proofs, not phase exit films.
- `tests/camera-proof.ts` exports four stills and checks a positive geometry width. It does not prove movie consistency.
- `_test/runs/K-optics/run.ts` imports the optics library from a worktree and feeds raw planes directly. That is evidence for an isolated package. It is not evidence that public `execute(render)` can light, focus or occlude a photographed subject.
- The delivery audit checks cadence and aggregate audio statistics. It does not prove each decoded picture equals the evaluated frame or that audio events remain sample-aligned after a revision.

### P1.12 Audio source origin and export replacement are incomplete

`src/media/index.ts:168-175` records AAC `skip` and `discardPadding`, but `audio.origin` is computed from stream PTS and does not include priming. `src/sound/io.ts:138-141` resets timestamps and invokes `aresample=async=1:first_pts=0` without applying skip samples, discard padding, or edit-list boundaries. A word or transient can therefore be labeled at source sample zero while the decoded production voice begins later. The project stores the evidence needed to fix this but the decode path discards it.

`src/delivery/process.ts:74-94` hashes and audits a temporary file, then renames it directly over the destination. On Windows, an existing destination can make the second revision export fail. Revision workflows naturally reuse output names. This needs an explicit replace-and-rollback protocol or a typed existing-output refusal.

### P1.13 The implementation stores source edit metadata without using it

The import path stores `movieEdits` at `src/media/index.ts:149-150`. The packet index and sample selection continue from raw packet PTS. A nontrivial empty edit, priming edit or presentation offset is therefore metadata without clock semantics. The same source can be described as valid while the selected picture or sound begins at the wrong presentation instant.

## Priority order

1. Make the evaluated graph truthful. Every accepted relation must either lower into a renderable plan with its evidence and passes or return typed pending and never claim a ready picture.
2. Replace the dual mutable stores with one canonical graph for generated nodes, instance inputs, overrides and stable part identities. Make canonical patches self-contained and replayable.
3. Build dependency invalidation at property, part, evidence interval and incoming-writer granularity. Use the same graph for `affected`, cache keys, explain, prepare and render.
4. Make the picture compositor actually represent spatial visibility, translucent layers, captured plates, alpha, Z, normals and optical effects. Keep still, seek and movie on one plan.
5. Repair speech and audio clocks before adding more models. Preserve exact rationals through named values, bind word selectors transitively, restrict provider windows to mapped intervals, and make audio cache keys depend on effective control graphs.
6. Turn vision and optics into a single evidence-to-render contract. Preserve per-sample pose scope, plane channels, confidence and mesh data. Keep honest refusal when a shot cannot support world attachment.
7. Only then expand tool ergonomics and advertise phase completion. The agent surface must describe the actual writable fields and actual capability state.

## Bottom line

Astra's strongest work is the source and shaping foundation, the rational media plumbing, the low-level audio kernels, the real tracker and the standalone optics package. The central failure is that the public graph has outrun the execution path. It can say "ready" for effects that are not in the picture plan and it can preserve revisions whose visible behavior is stale or whose dependencies fail after playback begins. Until the evaluator, evidence model, cache graph and renderer share one truthful canonical representation, this is a promising backend foundation with a dangerous agent-facing contract, not the engine Cue's UI can safely plug into.
 


