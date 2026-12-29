# Cue first-version completion specification

## Mission

Finish the current backend until it is a dependable talking-head editing engine that an agent can direct through a few public JSON calls.

The product proof is a watched, decoded MP4. Internal elegance, test count, model names and green mocks have no value unless the edit is visible, temporally correct and revisable.

The current implementation already has the right spine:

- direct JSON graph authoring
- immutable revisions and atomic mutations
- source-PTS and rational project clocks
- Groq word timing on mapped intervals
- on-demand vision evidence
- face, hand, point and plane tracking
- RVM and prompted EdgeSAM to MatAnyone-E matting
- authored 2.5D composition, camera lock and follow
- measured foreground/background separation for supported behind-person insertion
- PNG, WAV and MP4 delivery with decoded audits

Preserve this direction. Strengthen it through real footage. Do not replace it with a DSL, compiler, VM, database system, generic NLE or research renderer.

## The three outcomes that matter

1. An agent can author a visually convincing talking-head edit through the public calls without knowing internal implementation details.
2. The same contract works across materially different shots, with tracks and mattes that remain temporally believable.
3. A revision changes only the requested decision and preserves unrelated picture, sound, evidence and graph state.

Everything else is subordinate.

## Active scope

Complete and harden these capabilities:

- create a project from a real local MP4
- prepare Groq whisper-large-v3 speech only for explicit editorial intervals
- expose words, pauses and transients through the existing measure surface
- author text, shapes, images, nested video, authored depth and camera motion
- address text parts and glyphs without flattening or identity loss
- attach graphics to face, hand, point and plane evidence
- lock a crop to a face or point while refusing exposed borders
- insert artwork behind one principal person where native background support exists
- render a real original and revised MP4 with matching WAV semantics
- inspect effective values and evidence coverage through the public calls
- reject missing, stale, ambiguous or unsupported evidence with typed diagnostics

## Definition of a usable edit

Every proof film must contain:

- a real speaking source
- a title tied to a spoken word
- deliberate typography with at least one glyph-level paint or motion change
- one face or hand-following graphic
- one camera lock or authored camera move
- one authored-depth card, text layer or plate move
- one supported behind-person graphic
- one revision changing copy, timing, color and placement together
- a reopened revision rendered from a fresh process

The edit must look intentional when watched at normal speed. A layer that jitters, pops, leaks through hair or renders outside its interval is a failure.

## Generalization gate

Use at least three real clips from C:\Users\hp\Music\Cue\_test. Desk is the known proof. Kitchen is mandatory. The third clip must differ in framing, motion, lighting or background enough to expose overfitting. Do not modify footage to make the system pass.

Use the same public operation family on every clip:

1. create
2. apply the base occurrence and edit graph
3. prepare only required speech and vision intervals
4. inspect and measure resolved anchors and tracks
5. render original
6. apply a revision against the pinned original revision
7. render revision
8. reopen both revisions from fresh processes
9. watch outputs and inspect diagnostics

Do not add shot-specific branches, hidden coordinates, hand-authored matte packets or test-only providers.

## Visual and temporal acceptance

For each clip:

- requested layers appear at requested times
- word timing is visibly aligned to the spoken word
- follow motion is stable and never silently holds a stale point
- camera lock preserves its anchor without exposing borders
- behind-person ordering is correct around supported hair, glasses, hands and microphone edges
- unsupported mixed edges reject before delivery
- no unrelated frame changes after a revision
- audio samples, duration and sync remain unchanged for a visual-only revision
- unchanged revisions render identical pixels after fresh-process reopening
- MP4 is watched at normal speed

Record requests, replies, revision numbers, changed paths, evidence intervals, decoded frame and audio audits, changed-frame windows, preserved-frame count, playback artifacts, concise visual notes, and prepare/render wall time.

## Failure contract

Use typed diagnostics for speech missing or ambiguous, track gaps or identity loss, stale evidence, matte gaps or prompt disagreement, multiple-subject ambiguity, unsupported background residual, crop border exposure, source/color incompatibility, invalid mutations and stale revisions.

Never return ready without valid required evidence, hold a stale track point, replace an unavailable matte with a rectangle, fabricate a background, silently switch provider, hide an exception, or claim completion from isolated tests.

## Repair order

1. wrong pixels, layer order, timing or source basis
2. unstable tracking, matte edges, stale evidence or unsupported leakage
3. revision invalidation and preservation
4. agent friction
5. performance and caching

Fix the smallest shared root cause. Do not add framework around one shot.

## Frozen scope

Do not build during this pass: UI, custom language/compiler/VM/add_tool, world depth reconstruction, relighting, depth blur, ray-marched optics, generic NLE features, distributed vision queues, local speech alignment, model zoo, enterprise journaling, or speculative documentary/product systems.

The current local CPU vision path is the reference until real measurements prove it is the bottleneck.

## Completion bar

Complete only when the three-clip gate produces watched, decoded original and revised films, keeps the public contract unchanged, shows explicit unsupported failures, survives reopening, and has no known silent no-op on the demonstrated path. If a capability cannot meet the bar, mark the interval unsupported and show the exact diagnostic.
