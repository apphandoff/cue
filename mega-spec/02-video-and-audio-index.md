# 02 · video and audio index (`cue-index`)

The index is how a model sees a 60-second video in about 2,000 tokens, and asks for pixels only when it truly needs them. It's computed once per media file, in the background, the moment the file lands anywhere in cue.

## 1. indexing UX (exact behaviour)

- **Trigger:** any media that enters cue: dropped into chat, dropped into a space, pulled from the Resource DB, or produced by a render (renders are indexed for the critic only).
- **Visible:** one small pill in the bottom-right of the chat or space: `indexing clip_a · 43%`. Multiple files stack as one pill with a count. On success it becomes a **green tick** for 2 s, then fades. On failure: an amber dot with a one-line reason and a retry.
- **Hidden:** all index files live under `.cue/` and never appear in the chat or the space file view (Developer Mode can show them, see 10).
- **Model behaviour:** the `index` verb (05) returns immediately with a job id. The model gets an `index.progress` notification at each stage and `index.ready` at the end. It works on other things meanwhile (storyboard drafting from the transcript can start as soon as stage 2 finishes). Verbs that need a missing layer return `E_INDEX_PENDING(layer, eta_s)` rather than blocking.
- **Staged, usable early:** each stage writes its results as it finishes, so the transcript is ready in seconds even while matting is still running.

## 2. pipeline stages (all local except stage 7)

| # | stage | model / method | output | 60s 1080p budget (RTX 3060 laptop) |
|---|---|---|---|---|
| 1 | probe + proxy | FFmpeg | metadata, half-res intra proxy, audio wav 16k + 48k | 4 s |
| 2 | ASR | Whisper large-v3-turbo (ONNX/CTranslate2-class runtime) | words, punctuation, language | 6 s |
| 3 | forced alignment | wav2vec2-CTC phoneme aligner (ONNX) | phoneme + syllable boundaries at 10 ms | 3 s |
| 4 | prosody | DSP: pitch (YIN/pYIN), RMS energy, spectral flux, voiced/unvoiced, breath classifier (small CNN) | energy curve, pitch curve, breaths, pauses | 1 s |
| 5 | shots + motion | histogram + edge diff shot detection; optical flow at proxy res (RAFT-small class) summarised | shot boundaries, camera motion vectors, subject motion | 6 s |
| 6 | person + geometry | matte (robust video matting class, temporally stable), depth (Depth-Anything-v2-small class), face + hand + pose landmarks | per-frame matte (stored as compressed alpha video), depth, landmark tracks | 25 s |
| 7 | eyes layer | Gemini via the provider adapter (03) | per-beat visual notes | parallel, network-bound |
| 8 | beat build | cue-index | beat records + editability + free zones | 1 s |

If no GPU is present, stage 6 runs on CPU at ~4× the time, and the pill shows a longer ETA.

**Where it runs.** Every stage runs in `cue-indexd`, a separate process that shares the content-addressed store, so an ONNX crash or out-of-memory never takes the editor down. It takes the ONNX share of the GPU budget (01 §13) and yields between batches while a preview plays. A stage whose model isn't installed yet is `deferred`, not failed: the rest of the index proceeds and the stage runs when the download lands (00, local models and binaries).

### stage 6 in detail: a matte that doesn't flicker

Behind-the-person text is the signature move, so matte stability is engineered, not hoped for:
1. **Recurrent matting.** A recurrent video-matting model (RVM class) runs in shot order with its hidden state carried frame to frame, and reset at every shot boundary from stage 5. Inference is at half resolution; the compositor restores edges (01 §15).
2. **Flow-guided edge stabilisation.** In the edge band (alpha 0.02–0.98, dilated 6 px), the previous frame's alpha is warped by stage 5's optical flow and blended in: `α = mix(α_t, warp(α_{t−1}), w)`, with `w` ≤ 0.6 from flow confidence and photometric consistency. Interiors and backgrounds aren't touched, so fast motion never smears.
3. **Hysteresis** on the solid interior: a pixel needs two frames of evidence to flip between subject and background.
4. **Measured, not eyeballed.** The flicker score per frame is the mean |Δα| in the edge band between motion-compensated consecutive frames. Above 0.04 the frame is flagged `matte-unstable` (§10).
5. Stored as a lossless 8-bit alpha stream at half resolution (§9).

## 3. the beat

A beat is **one thought**, 1.2–3.0 s in reels, cut on the word grid and refined by breath:

1. Split the transcript at sentence and clause boundaries (punctuation + pause > 180 ms + pitch reset).
2. Merge fragments shorter than 1.2 s into their neighbour. Split spans longer than 3.0 s at the strongest internal pause.
3. Snap boundaries to the nearest word gap (20–30 ms padding, from the existing cut rule).
4. Assign ids `b01…bNN` in order. **Ids are stable across re-cuts:** a beat keeps its id if ≥ 60% of its words survive. New beats get `b07a`, `b07b`.

## 4. the beat record (what the model reads)

One compact record per beat. The whole video's records are what the model loads by default.

```kdl
beat "b07" t="12.40-14.95" shot="s03" {
  words "the PROBLEM is · ATTENTION" stress="PROBLEM:+7st ATTENTION:+11st" pause-before=420ms
  peak word="ATTENTION" at="14.21" strength=0.86     // emphasis
  energy "rise→hit"                                 // shape over the beat
  breath after=true dramatic=true                    // a beat worth keeping
  subject framing="MCU" face="0.34h" pos="center-left" moving="sway-left slow"
  free "top-right 38%" "right 30%"                   // usable empty zones in this beat
  busy bg="low" motion="low" contrast-at-free="high"
  headroom 0.78 reasons="clean wall right, static camera, large face"   // editability
  eyes "leans in, raises right index finger at ATTENTION; holds a coffee mug in left hand"
}
```

Typical size: **25–45 tokens per beat**. A 60 s reel ≈ 25 beats ≈ 1.1k tokens, plus a 200-token header (duration, speaker count, music presence, global framing).

### fields

| field | source | used by |
|---|---|---|
| `words` + `stress` | ASR + alignment + pitch | storyboard key-word picks |
| `peak` | emphasis model: stress + pitch jump + loudness delta + pre-pause, normalised per speaker | hit timing, key-word size |
| `energy` | RMS + flux shape classified into `flat`, `rise`, `hit`, `release`, `rise→hit`, `hit→release` | archetype choice, pacing |
| `breath` | breath classifier + pause length + following energy reset | the cut: `dramatic=true` keeps up to 300 ms |
| `subject` | landmarks + matte | anchors, layout |
| `free` | free-zone solver (section 6) | placing text and cards |
| `busy` | edge density, flow magnitude, background entropy | editability |
| `headroom` | editability (section 5) | "can this beat take an effect?" |
| `eyes` | Gemini (section 7) | gestures, props, expressions as triggers and anchors |

## 5. editability: actionable, never one opaque score

`headroom` is a 0–1 number **always shipped with its reasons**, and the reasons are what the model reads. Composition:

- `+` large clean free zones, static or slow camera, large face (MCU/CU), high contrast available in free zones, a dramatic pause
- `−` busy background, fast subject motion, small face (wide), hands crossing the free zones, an already-dense previous beat (if a document exists)

`look{beat, detail:"zones"}` (05) returns the full breakdown with zone rectangles when the model needs more than the reasons line.

## 6. tracks and the free-zone solver

**Tracks** (stored per frame, queried by anchor name): `subject.head`, `subject.face`, `subject.eyes`, `subject.chest`, `subject.torso`, `subject.hand.l`, `subject.hand.r`, `subject.shoulder.l/r`, `subject.silhouette` (matte contour), `frame.center`, plus any `eyes` prop as `prop.<name>` (a box tracked by template-matching from the frame Gemini named).

All tracks are smoothed with a one-euro filter (jitter-free while still responsive) and stored with confidence. An anchor below 0.5 confidence over 20% of a beat is reported as `unstable` and isn't offered to the model.

**Free-zone solver**, per frame then per beat:
1. Occupancy mask = matte ∪ dilated hands (+8% frame height) ∪ face safe box (face +25%) ∪ the platform UI safe area (reels: top 12%, bottom 20%, right 12% for the action rail).
2. Largest empty rectangles via maximal-rectangle search on a 32×56 grid.
3. Intersect across the beat's frames → stable zones. Report up to 3, named by position, with the % of frame area and the mean background contrast for light and dark text.

## 7. eyes layer (Gemini, native vision)

- **What gets sent:** per shot, the proxy clip (480p) sampled at **2 fps** by default (`media_resolution` low), with the beat timings as text, so the answer comes back keyed by beat.
- **What gets asked** (one structured call per shot, JSON schema enforced):
  - gestures (point, count on fingers, lean in, open palms, shrug), with beat + word
  - props held or shown, with a box on one named frame
  - expressions that change meaning (smirk, disbelief)
  - on-screen text in the source
  - a scene description (≤ 12 words)
- **Merge:** results go into each beat's `eyes` field and into the `prop.*` tracks. The eyes layer is **one field among many**, so nothing else depends on it.
- **Cache:** keyed by `hash(media, model_id, prompt_version)`. Never re-asked unless the prompt version changes.
- **Graceful local fallback** (Gemini unavailable, out of quota or signed out):
  - `eyes` becomes `eyes local="…"` from local detectors: hand-pose gesture classification (point, count, open palm) from landmarks, lean from depth change of the face, held object = a hand-adjacent salient blob.
  - The main model can always request a **contact sheet** (`look` verb, 05): 9 frames tiled with beat and word labels burned in, readable by any vision-capable main model (Claude, GPT, Gemini).
  - When Gemini returns, the fallback beats are re-queried in the background and silently upgraded.

## 8. render indexing (for the critic)

Rendered drafts go through a reduced pipeline: no ASR (the document already knows the words), with stage 5 motion plus a pixel-level text-legibility check. The critic gets the analytic results directly from the document (09), so render indexing exists mainly to confirm that what the document claims is actually on screen.

## 9. storage

`index.sqlite` per media hash, shared across spaces (indexing the same file twice is free):
- tables: `meta`, `words`, `phonemes`, `prosody` (10 ms frames), `shots`, `beats`, `tracks` (frame, anchor, x, y, w, h, conf), `zones`, `eyes`, `jobs`
- matte: `matte.av1` (lossless 8-bit alpha, half resolution), depth: `depth.av1` (16-bit packed, half resolution)
- everything is content-addressed, so a re-cut never re-indexes the source

## 10. failure modes

| failure | behaviour |
|---|---|
| no speech | beats come from shots + music onsets instead of words; `words` is empty |
| music under voice | source separation (Demucs-class, ONNX) before ASR when the music level is above −20 dB relative to voice |
| multiple speakers | diarisation; beats carry `speaker`; anchors become `subject[1].head` |
| subject leaves frame | anchors report `absent` spans; the free-zone solver treats the frame as fully free |
| matte flicker | the stage 6 stabilisation; frames still above the 0.04 flicker score are flagged `matte-unstable` and `side="behind"` is refused for them (`E_MATTE_UNSTABLE`, 01 §15) |
| a required model is missing (offline first run) | its stage is `deferred`; the pill says `offline · stage 6 queued`; it runs when the model lands |
| `cue-indexd` crashes | the job restarts from its last finished stage (each stage writes atomically); after 2 crashes on the same file the pill shows the stage and the error |
