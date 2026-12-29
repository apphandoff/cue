# Tracking, surfaces and clean foregrounds

Start with the weakest evidence that fully answers the edit. A label beside a wrist needs a 2D point. A graphic always behind someone needs their alpha and the two colors at mixed edges. Neither needs a reconstructed room. A depth crossing adds a separate relation.

## 1. Source observations

```cue
talk = footage("desk")
who = isolate_subject(talk, seed=[.47,.39], ref=talk.start + 3s)
head = track_person(talk, part="head", subject=who)
line = compose.text("Closer", width=640px, pos=[540px,520px])
ride = follow(line, head, ref=talk.start + 3s)
hide = behind(line, who)
```

This is one possible placement. Confirm seeds on the actual sampled frame. `subject` names an identity, `part` selects an anatomical observation, `follow` derives placement and `behind` controls coverage. Removing one relation leaves the others unchanged. Source evidence is keyed by the resolved source timestamp, not the editorial time string. A head track can use a seed directly without a matte.

- Reuse the oriented display sample IDs from [time.md](time.md). Store UV before editorial crop. Top left is [0,0], bottom right [1,1], pixel centers use half-pixel offsets. Keep both the lens map and preprocessing transform including padding. Invert all model resizes before registering evidence. Convert a project seed to source space once.
- Key artifacts by immutable source and stream, actual PTS, method and preprocessing versions, identity hints, calibration and dependency digests. Chunks document context, valid inner samples, sample IDs, support map and failures. Do not let a proxy, output fps, title or trim change a source result. Requests for existing chunks cost no inference.
- Run MediaPipe and OpenCV tracking locally on CPU. Keep heavy model inference behind one replaceable remote job boundary, `submit(manifest) → handle`, `status(handle)`, `fetch(handle,version)` and `cancel(handle)`. Start with the configured private GPU runner. Use the same payload for another serverless worker. Send only permitted source windows and required handles with original PTS, prompts and model digests. Fetch the exact submitted version, validate digest, sample count, geometry and units before binding. Never launch heavy local inference or a duplicate job as a hidden fallback.
- A request can be partial. Use per-sample visibility and uncertainty. Do not average a stable wall and a failing hand into one pass score. Confidence thresholds below are starting engineering gates at 1080 px short side. Scale to the analysis grid and record changes justified by footage.

## 2. Tracks

**`track_person(clip, part, seed?, ref?, subject?)`** uses [Pose Landmarker](https://ai.google.dev/edge/mediapipe/solutions/vision/pose_landmarker), [Face Landmarker](https://ai.google.dev/edge/mediapipe/solutions/vision/face_landmarker) and hand landmarks when the selected part requires them. Default ref is the existing subject seed or first presented frame. Select by a positive point inside the intended detection, or require exactly one unambiguous person. Record the source orientation and never silently assume selfie mirroring.

| Requested anchor | Definition |
|---|---|
| head | Midpoint of the outer eye corners, orientation from the eye line |
| chest, waist | Midpoint of both shoulders or both hips respectively. Require both. |
| left_wrist, right_wrist | Subject's anatomical wrist, reconciling hand and pose by position and side |
| left_index, right_index | Index fingertip on the associated hand. A wrist cannot substitute. |
| named landmark | Expose the underlying landmark identifier and visibility in `inspect`. |

Detect at the seed, track in both directions over the requested span. Associate detection candidates by median visible-landmark residual divided by shoulder span plus one minus box IoU. Use visible face width as the recorded scale for face-only input. Require normalized residual below .2 and a .15 cost margin over the next identity. Reject ambiguous assignment at a crossing. Reacquisition needs a consistent match or a new prompt. Preserve gaps instead of blending identities.

Refine reliable points with local features. Estimate a weighted 2D similarity on the accepted rigid subset by centered least squares. Keep articulation separate. Store `{pts,rawUV,uv,axes,scale,velocity,covariance,support,visible,reason}`. Smooth within contiguous observed spans with a forward constant-velocity filter and backward pass. Use true PTS deltas and residual-derived covariance. Reject innovations inconsistent with support. Prediction alone is never a valid observation. No smoothing across cuts or identity gaps.

**`track_point(clip,seed,ref)`** seeds the exact requested location. Gather up to 48 distributed Shi–Tomasi corners in a 64 px patch. Track bidirectionally with four-level, 21 px [pyramidal Lucas–Kanade](https://docs.opencv.org/4.x/dc/d6b/group__video__track.html). Reject round trips above 1 px. Fit a similarity by RANSAC, require six noncollinear inliers spanning both axes and median error ≤1.5 px. Apply the fitted motion to the original point, not the nearest corner. Re-register to the reference template when visible. Record confidence hull and residual. Reject textureless, occluded and inconsistent spans as `point_lost`.

**`follow(target,track,ref,offset?,scene?,axes="translate",view?)`** maps the track to the target parent before applying any final camera lock. Without an offset use `p(t)=p(ref)+a(t)−a(ref)`. With explicit offset use `a(t)+offset`. Similarity mode transports the reference offset by the 2×2 linear part of `A(t)A(ref)⁻¹`. Add local animated displacement once. For a spatial target require [depth.md](depth.md) to lift a supported point. Missing track support gives `track_gap` with the first and last bad sample.

**`camera_lock(clip,track,anchor,strength=1,zoom=1)`** reframes a common captured view. Let c be output center and B(x)=c+zoom(x−c). Apply `L(x)=B(x)+strength(anchor−B(a))` exactly once after registering the clip and every attached element. For a full lock `L(a)=anchor`. For a translation follower `L(a+d)−L(a)=zoom d`. Screen captions outside the captured group remain fixed. Check inverse crop corners over the interval. If unsupported, report required overscan or limited strength. Never synthesize borders. This operation cannot grant world-pose authority.

## 3. Surface attachment

`track_surface(clip, corners, ref, mode="plane")` takes four cyclic, noncollinear source UV corners of one surface. `pin(target,surface)` maps the target’s local content rectangle onto that unit-square domain. Keep the original artwork and its clock live. Attach before applying output crop. A warp says nothing about what passes in front of the surface.

- **Rigid plane.** Track distributed interior features. Normalize points, estimate a homography by DLT inside RANSAC, then minimize symmetric transfer error with Huber loss. Re-anchor against the reference when possible. Require 12 inliers over three quadrants, ≤2 px median symmetric error, no horizon crossing or flipped quad. Store H per PTS with inliers and covariance. Render using inverse mapping with derivative-aware texture filtering. A whole pitched roof is several planes. Use one facet.
- **Deforming surface.** Start with an 8×8 UV grid with consistent triangle winding. Map validated local correspondences to barycentric coordinates. Minimize robust data residuals plus local edge-vector error under best-fit per-cell rotations and a PTS-corrected temporal acceleration penalty. Alternate rotation fits with a sparse vertex solve. Reject folds, collapsed triangles, unsupported cells and excessive held-out error. Store a UV mesh, vertex confidence and invalid cells per PTS. Rasterize the actual triangles. A single homography is insufficient evidence of deformation.

## 4. Isolation, partial coverage and two colors

**`isolate_subject(clip,seed,ref)`** keeps identity and opacity distinct. A handle may share the seed with a tracker. Request the matte only for a reader that needs it.

1. Propagate a prompted [SAM 2.1 Hiera Large](https://github.com/facebookresearch/sam2) object forward and backward. Add negative prompts for nearby detections and conflicting objects. Re-prompt using verified observations when contours disagree. A track ID switch invalidates the span.
2. Convert thresholded logits to a trimap. Erode/dilate by 6 px and widen the unknown band to include disagreement and up to 16 px of motion boundary. Refine with [ViTMatte-B](https://github.com/hustvl/ViTMatte) on native-resolution edge tiles, 512 px interiors, 64 px halos and cosine blending. Keep background visible in finger gaps. Do not fill spectacles or absorb an adjacent microphone by dilating the person.
3. Use forward and backward [RAFT Things](https://github.com/princeton-vl/RAFT) flow on adjacent presentations. Reject out-of-bounds landings, round trips >1.5 px, cuts, inconsistent surfaces and exposure-corrected guide-luma differences >.1. Blend current alpha with weight 2 and up to two consistent neighbors with weight 1 each, clamped to the current 3×3 support. Newly revealed samples use the current estimate. Record disagreement and visibility independently.
4. Work in linear light. At mixed alpha a, gather foreground and background guides F₀ and B₀ from accepted same-side interiors and aligned neighbors. Use direction-aware local color medians. For each component with b=1−a, solve
```text
[ a²+λF    ab   ] [ F ]   [ aI + λF F₀ ]
[   ab    b²+λB ] [ B ] = [ bI + λB B₀ ]
R = I − aF − bB
(F,B) ← (F,B) + (a,b) R / (a²+b²)
```
   Use positive guide weights derived from support. Preserve out-of-range intermediate values. Use exact interiors at a=0 or 1. Missing guides or implausible residuals mark the edge uncertain. Do not divide near-zero alpha into noise.
5. Store tiled half-float alpha, two premultiplied contributions aF and bB on mixed edges, confidence, valid support and source PTS. A sparse signed residual is equivalent only if both contributions reconstruct within error. For `behind(target,subject,view?)` over the background, evaluate `aF + b × (G.rgb + (1−G.a)B)` for premultiplied art G. With G absent the result is the original image. With a fully opaque white card, only the covered background changes. Multiplying G's alpha by b over the already mixed plate leaves a colored fringe.

Resolve multiple views explicitly with `view`. Occlusion is evaluated in the matched projection after the proper source transform. Handle an independent foreground object by an explicit additional selection or depth evidence, never silently merge it with the person. If the requested region cannot be separated, return `matte_uncertain` and a candidate correction region. See gates G–H in [proof.md](proof.md).
