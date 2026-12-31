# Inward-eye audit — 2026-12-31

## Naked artifact

Cue is a usable JSON backend for a narrow 2D talking-head slice. It can create
text and shapes, follow a face or hand, use Groq word anchors, render a local
behind-person card when the prepared matte has suitable evidence, and revise a
small frame interval while preserving untouched frames and audio.

The local behind proof in `_test/runs/matte-local-v1e/behind-hair.mp4` is real.
The tracking proof in `_test/runs/tracking-v1-kitchen-v2/` is real. Neither
proves the full editor imagined in `cue.md`.

## The exact lie we have been operating under

We treated a complete scientific evidence contract as a prerequisite for every
useful behind-person edit. That made the renderer reject ordinary edits that a
practical talking-head tool can perform with a good alpha matte and a careful
edge policy. In parallel we spent effort on accelerated-worker protocol,
monocular depth, optics, and deep diagnostics before the product had a broad,
reliable local editing path.

The result is competence theater. The code has real engineering, yet the
visible capability surface is still small.

## What is actually present

- JSON graph, atomic revisions, typed failures, source-time clocks.
- Groq `whisper-large-v3` word timing and legibility receipts.
- RVM and prompted EdgeSAM/MatAnyone-E preparation.
- MediaPipe/LK face, hand, point and plane tracking.
- Text, shape, image/video composition, follow, camera/lock fields,
  transitions, effects, audio mix, MP4/WAV/PNG delivery.
- Local behind-person compositing for supported matte evidence.
- Localized revision caching with real frame/audio/PTS preservation.

## What is absent or unproven

- No production depth renderer. The flat-crossing attempt was reverted.
- No proven `depth_occlusion`, `depth_blur`, or `world_light` path.
- No proven camera solve, surface attachment, unbound 3D collection,
  distribution/field/relationship, or bounded `add_tool` path.
- No coupled event primitive in the public graph.
- No unseen multi-take interview passing the final cue.md gate.
- The 12-call legibility run is valid for supported foreground edits, but it
  explicitly rejects behind-person on partial RVM support.

## New priority law

Freeze depth, optics, cloud-worker infrastructure, and speculative language
surface until the ordinary talking-head path is broad and dependable.

The next product slice is a real alpha-occlusion editor. It must let an agent
prepare one speaker, place a graphic, follow a moving anchor, put the graphic
behind the supported subject footprint, and revise it in a few calls. It may
use a declared edge-quality tier. It must never invent missing evidence or
silently fill a gap. A local behind edit should not require captured-background
reconstruction when the requested footprint is covered by a valid foreground
matte and the resulting seam passes a hostile visual crop.

Do not add another abstraction unless it closes a visible failure in that
slice. Every future prompt must begin from the rendered artifact, not from the
test count or the elegance of the internal mechanism.
