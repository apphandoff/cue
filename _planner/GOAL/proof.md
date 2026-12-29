# Acceptance on actual footage

Owns the A–L gates in [plan.md](plan.md). Run from `C:\Users\hp\Music\Cue` through [backend.md](backend.md). Preserve all six originals. Each run goes under `_test/runs/<gate>-<name>/`. Keep the replayable requests, project revision, evidence manifest, selected full-resolution PNGs, PCM and MP4 where applicable, and a concise finding with exact times. Record problems and corrections, not a gallery of easy frames.

## Fixture key

Names below replace the suffix in `_test/sample video to edit <suffix>`. Use distinct aliases. Two MOVs share stems with unrelated MP4s.

| Alias · suffix | Observed material | Why it matters |
|---|---|---|
| `desk` · `(3).mp4` | 1080×1920, 30 fps, 33.53 s, stereo voice. Glasses, fingers, microphone, dark shirt, quiet wall. | Principal speech edit. Sample near 3.35, 10.06, 16.77 and 23.47 s for gesture and occluder changes. |
| `kitchen` · `(2).MOV` | 3840×2160 stored, −90° display matrix, 6.61 s, time base 1/600. Moving speaker, hallway, cabinetry, ceiling lights. | Orientation, uneven PTS, room motion, partial occlusion and reframing. |
| `park` · `(4).mp4` | 2160×3840, 30000/1001, 199 pictures, 6.64 s. Speaker approaches beneath foliage. | Held-out treatment, fine boundaries and subject scale against static surroundings. |
| `studio` · `(1).mov` | 3840×2160 HEVC 10-bit 4:2:2, 24 fps, BT.2020 primaries, unknown transfer. Actor pivots by a cabinet. | Color provenance, decoded precision and body rotation. Audio starts about 500 samples after picture at 48 kHz and is extremely quiet. |
| `roof` · `(1).mp4` | 3840×2160, 50 fps, 22.72 s, overhead house. AAC stream effectively silent. | Fast sampling, perspective on a roof facet, silent-stream distinction. |
| `aerial` · `(2).mp4` | 3840×2160, 30000/1001, about 31.20 s, advancing over houses. No audio stream. | Cutaway, source motion and parallax, absent-stream distinction. |

Review intervals against decoded media before selecting actual seeds. Use genuine words reported for each take, never assume example copy is spoken. Use frames from the aerial sources as image inputs and registered local fonts. For a reproducible transient, put a short generated impulse in a **separate diagnostic** WAV. Keep production audio in the main edits. Never modify originals to suit an assertion.

## Phase 1

### A · Decode through delivery

Export desk [3,8) at 30 fps with a transformed vector and synchronous production sound. Expect 150 presented frames and 240,000 PCM samples per channel. Compare first, last, rapid hand motion and a direct seek to the corresponding rendered PNG. Examine kitchen upright. At source 2760/600 s use PTS 2740, at 2761/600 use 2761. Check the later 2781→2800→2821 sequence. Reconcile 206 declared frames versus 198 nondiscarded packet timestamps using the actual presentation list. Test 10-bit studio decode with an explicit documented transfer interpretation and a separate refusal when unknown.

### B · Editing is real

Create the same passage using only public requests. Pin one render. In a second caller submit a block changing text, one driver and one invalid selector. Require all edits rejected, original HEAD and output unchanged. Fix the selector and publish once. Reject a competing stale write. Reopen from disk, inspect the changed address, measure its ink and explain its driver. Restore the old snapshot as a fresh revision.

### C · Time and sound

Use desk dialogue and kitchen as a second occurrence. Choose a repeated real token. If necessary use two consecutive mapped uses of the same passage to create a controlled repetition. Remove the earlier occurrence and retime the surviving one. Verify its unchanged source identity and exact new sample instant, including a two-frame lead. Remove the chosen token itself and require a targeted error. Inspect the kitchen gap near 5.07–5.35 s as a pause candidate. Check actual voice activity. A room-noise gap alone is insufficient.

Run a synced transient, fades, pan automation and a ducked secondary track. Compare full versus range PCM across the join and the middle of ducking. Check that production voice is never doubled. Distinguish roof's quiet stream from aerial's missing one. Confirm no fabricated words. Compare rendered and decoded marker positions after accounting for encoder delay.

### D · Typography that can become geometry

Use independent copy and pinned fonts. Include a combining character, an actual supported ligature, mixed styles, counters and descenders. Inspect shaped advances and visible ink. Carry a real outline into a live transition between two overlapping takes. Change destination width. The landing must move with it, without an edge flash, stale mask, missing hole or double-painted glyph. Query an indivisible cluster and verify the precise correction.

### E · Movement under pressure

Animate title scale, lagged blur, glow, subordinate offset and separate accents from one spoken event. Shift its peak. Check linked versus independent values. Film a moving inset, foreground extruded word and overlapping translucent shapes through one camera. Compare plate and unbound results. Drive the camera hard enough to reveal aliasing, clipping and uneven motion. Inspect zero and integrated shutter versions, including the frame adjacent to a cut.

### F · Phase 1 release

Deliver an original 15–30 s designed passage using desk dialogue, a live insert from another take, a speech cut, legible typography, one geometric transition, a spatial move, authored sound and a real export. Then change timing, replace copy, change one curve and move one camera in a single public request. Reopen, render again and verify unaffected work. Deliver a new treatment on kitchen or park. Reject any solution requiring source changes, hand-adjusted render output or a script tailored to one example.

## Phase 2

### G · Attachment and surface

Follow the desk speaker's eyes and one fingertip separately. Track an arbitrary detail on the microphone. On kitchen toggle follow and lock independently, then together. Plot anchor, projected target and offset on selected frames. Remove observations and require a gap. Pin live art to one roof facet. Inspect held-out corners and long-term drift. Exercise deformation on a moving shirt patch with actual detectable support. If texture is insufficient, record that refusal and add a suitably textured deforming capture to prove the positive case.

### H · Material edges

Place contrasting bright and dark moving art behind the desk and park speakers. Inspect hair, earbud, glasses, spaces between fingers and the microphone at native resolution through motion. Show the source, fractional alpha, foreground contribution, background contribution and final output. With the graphic removed, recombination must recover the source within working precision. No box, stale ghost, edge spill or swallowed prop.

### I · Geometric crossing

Use park for approach, kitchen for camera motion, desk for weak parallax and aerial for static-feature reconstruction. Plot corrected face and background Z and hold-out residuals in one basis. Compare against raw depth. A sloping translucent surface must cross the person within a triangle. Add near and far overlapping cards. Check both orders in one frame, soft crossings and uncertain edges. Remove pose support deliberately. View-relative work may survive, a world pin must report why it cannot.

### J · New behavior

Use only the public language to author the proximity example and a different event-driven spatial treatment. Reuse on another take. Reorder inputs, patch one slot, migrate a version and reopen. Compare generated nodes and renders. Provoke a cycle, missing input and excess expansion. Reject atomically. No new renderer branches for either design.

### K · Lens and light

Light desk from opposing directions, move a lamp past a surface, compare zero power, and inspect normal, visibility and final passes. Reframe without moving the lamp in a supported world. Rack focus through real and generated edges. Check the same radius for matched Z and inspect disocclusion. Remove background support, reject an impossible blur. Verify normalized and calibrated equations on known constructed geometry. None of the six files alone proves measured room dimensions or physical lens calibration. Require an independently calibrated capture for those claims. Mark unsupported evidence blocked, never quietly pass it.

### L · Client-level delivery

Reopen the Phase 1 film unchanged. Extend it with a tracked object, shared depth, custom behavior, surface or lighting effect and synchronized sound. Render a substantially different film using the held-out speaker. Run from a fresh client with prepared evidence and remote access disabled. Changing color, camera or covered geometry must not repeat inference within valid support. Interrupt a job, resume it, reject stale evidence and preserve the last good deliverable. Exercise each original in the suite. Compare random seek, warm partial output and clean full export. No hidden manual orchestration or dependency on a graphical application.

## Evidence and rejection

- Watch the entire result at native timing, then isolate the worst onset, crossing, cut and release. Compare lossless frames for deterministic evaluation. Do not demand byte equality between lossy encodes. Inspect temporal jitter, halos, text legibility, focus, unwanted jumps and visual cohesion.
- Analyze audio strictly through FFmpeg/ffprobe text metrics. Use stream and packet timing, `astats`, `ebur128`, `silencedetect` and windowed correlation or transient positions. Never return raw audio payloads. Require exact PCM sample boundaries and no accumulating A/V offset. Investigate any decoded onset discrepancy beyond the measurement resolution. Check for clipping, unexplained silence, duplicated voice and cut discontinuities.
- For each gate record exact inputs, commands, revision, affected times, observed result, negative control, rendered evidence and outstanding issues. A failed gate remains open. Missing permissions, hardware, calibration or appropriate observations must remain explicit while independent work continues.
