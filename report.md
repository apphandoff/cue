# Cue progress report — 2026-12-31

## Executive verdict

Cue is not the production-ready agentic video editor described by `cue.md`.
It is a real but narrow headless JSON backend for 2D talking-head edits. The
current artifact can place text and shapes, bind speech timing, follow face or
hand evidence, lock a crop, isolate a supported person, render MP4/WAV/PNG, and
apply localized revisions with preserved audio and untouched picture chunks.

That is useful groundwork. It is not the promised end state. A weekend editor
with a good roto tool still beats Cue on the central visual question: putting
rich graphics around and through a moving person without making the agent fight
the engine.

## What is genuinely working

- Public JSON create, apply, inspect, measure, prepare and render operations.
- Immutable revisions and typed rejection for stale or unsupported requests.
- Rational source/project clocks and Groq `whisper-large-v3` word timing.
- Face, hand, point and rigid-plane tracking through on-demand evidence.
- RVM and prompted EdgeSAM/MatAnyone-E preparation paths.
- Text shaping, glyph/character/word addressing, vector shapes, images, video,
  camera projection, follow, camera lock, effects, transitions and audio mix.
- MP4/WAV/PNG delivery with decoded frame, audio and PTS audits.
- Localized revision caching. Existing proofs report unchanged frames and audio
  hashes preserved across a targeted visual revision.
- A narrow alpha-occlusion change now allows a valid native human matte to
  composite a graphic behind a supported subject footprint without requiring a
  captured-background residual or ownership run. Evidence is under
  `_test/runs/matte-alpha-v1b/`.

## What the rendered evidence actually proves

The strongest current visual proof is a one-second kitchen shot where an
orange or blue rectangle crosses the speaker's hair, face and raised hand. The
subject appears in front of the card, and a hostile crop shows a plausible
silhouette. An oversized footprint rejects with `background_unsupported` before
delivery. The proof preserves 24 of 30 frames during a five-frame revision and
keeps the decoded audio hash and PTS unchanged.

This is a narrow supported case. Browser playback was unavailable during the
latest run. The second cold caller proof did not complete. One attempt failed
because the public caller used an invalid `right_hand` selector. The corrected
attempt reached pending evidence and was stopped. Therefore there is no proof
that the alpha path generalizes to an unseen take within the required 12 calls.

## What is absent or only theater

The public graph in `src/graph.ts` contains no real `event`, `collection`,
`field`, `property_relationship`, `add_tool`, `depth_occlusion`, `depth_blur`,
or `world_light` node surface. The long `cue.md` describes these concepts, but
descriptions are not implementation.

The depth and optics Python/TypeScript packages are mostly evidence or isolated
library work. They are not attached end to end to public authoring, evaluation,
render planning and MP4 delivery. The previous flat depth-crossing attempt was
reverted. There is no production proof of a per-pixel 3D crossing, surface
attachment, shared scene basis, relighting, depth blur, or unbound orbiting
collection.

The accelerated vision worker is protocol infrastructure, not a demonstrated
production path. `CUE_VISION_ENDPOINT` is unset in the current environment and
the local machine has no usable CUDA execution provider for the heavy models.

## Where I failed

### 1. I confused architecture density with product capability

I helped create and validate a large specification around canonical IR,
compiler-like authoring, revision journals, deep diagnostics, remote vision,
monocular depth, and optics before proving the shortest visible path. The code
acquired impressive nouns while the editor still could not reliably render one
word behind a moving person on ordinary footage.

### 2. I accepted component proofs as end-to-end proof

I repeatedly treated green tests, PSNR, preserved hashes, and isolated optics
tests as evidence of a finished editor. They prove important invariants, but
they do not prove that an unseen agent can direct a crafted edit through the
public surface. The missing cold multi-take interview should have stopped every
claim of maturity.

### 3. I let the failure contract become the product

The original compositor required residual and ownership evidence for every
behind-person request. That was scientifically cautious and product-hostile.
It rejected useful alpha occlusion before the agent could see the result. The
recent two-file correction in `src/picture.ts` and `src/vision/index.ts` fixes
that particular overreach, but it arrived after many hours of avoidable work.

### 4. I overfit to references and to Astra's summaries

I let GreenLight references and coder reports steer the architecture instead of
keeping the irreducible product laws in view. I also accepted self-authored
recipes as if they were blind-agent evidence. That is compliance theater.

### 5. I failed to impose a hard stop early enough

The correct stop condition was simple. Until a fresh agent could take unfamiliar
talking-head footage, discover support, create a visible crossing, revise it,
and preserve unrelated media in <=12 public calls, depth, optics, worker
infrastructure and further language surface were distractions. I did not hold
that line consistently.

## Current working state

- Astra's session is paused after the alpha-occlusion slice.
- Uncommitted product changes are limited to `src/picture.ts` and
  `src/vision/index.ts`.
- The accepted alpha evidence is in `_test/runs/matte-alpha-v1b/`.
- `_planner/inward-eye-audit.md` and `_planner/alpha-occlusion-slice.md` record
  the current diagnosis and narrow priority.
- The repository still has untracked planning drafts and generated root MP4s.
  They are intentionally excluded from the product commit because they are
  not source and include generated media.

## Honest next gate

Do not resume the four-pillar roadmap. First complete a cold second-take proof
of the ordinary alpha-occlusion path using only public calls. It must include a
visible hair/hand crossing, a hostile seam crop, a typed oversized rejection,
and a targeted revision with exact untouched-frame/audio/PTS preservation.
If that fails, fix the shared matte/compositor law. If it passes on materially
different footage, then and only then decide whether the next product slice is
worth building.
