# Pillar 2 flat-crossing slice

This is the next depth slice. It is deliberately narrower than a general unbound
scene so the ownership law can be proven on pixels before collections or camera
solves are added.

## Required behavior

Prepare one authenticated `reconstruct` observation over a bounded source
interval using the existing `src/vision/depth.py` provider. Each visible sample
must carry source-native `z`, `sigma`, `validity`, `K`, `basisID`, units, PTS and
display identity. A missing or changed manifest or plane must reject before GPU
allocation.

The graph may contain one camera, one video, one depth observation, one unbound
group, and one flat shape child. The shape's authored optical depth is an
explicit value in the packet's declared relative or metric basis. Do not use
focal length as a depth scale. Do not infer a metric scale from pixels.

The frame plan carries a depth attachment only for the depth-aware shape. The
renderer uploads the three scalar planes and the shape's synthetic optical Z.
The vertex path computes camera-space Z from the projection-stripped authored
transform. The fragment path samples native depth in the exact source UV used by
the video.

For each artwork fragment, use this ownership law.

* Outside the artwork alpha, do nothing.
* Where native validity is present, compare positive synthetic and native Z.
* Let `band = max(2*sigma, .02*nativeZ)`.
* The nearer surface owns the pixel outside the band. Ownership changes
  continuously across the band. The final premultiplied color is multiplied by
  the ownership factor exactly once.
* Invalid depth outside the measured subject overlap leaves ordinary artwork
  visible. Invalid depth inside the requested crossing footprint rejects the
  request with `depth_ambiguous` before GPU allocation.

Do not attach depth to the whole scene, discard all artwork on an invalid depth
pixel, sort whole cards, or hide a failed solve with a default Z.

## Proof gate

Use a fresh project on `_test/sample video to edit (3).mp4`, interval 10.0–11.0s.
Prepare the subject/depth evidence, render PNGs at 10.5s and 10.533s, and inspect
an enlarged crop where a translucent rectangle crosses the speaker. The speaker
must be visible in front of the rectangle in one region and behind it in another
within the same frame, with a soft continuous crossing. Remove or corrupt one
depth plane and prove a typed pre-GPU `depth_missing`, `depth_stale`, or
`depth_ambiguous` rejection. If the crop is absent or the path is a 2D mask,
revert the entire slice.
