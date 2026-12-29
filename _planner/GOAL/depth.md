# Relative depth · One shot, one geometry, many consumers

The hardest failure looks plausible in a still. A speaker advances, the wall stays put, and a new depth estimate quietly rescales the room around the face. Cards slide, a fixed lamp changes power and focus pulses. Correct scale and shift using independent evidence. Preserve the actual motion of the person.

## 1. What the editor may claim

`solve_camera(clip,motion="auto")` requests only the source lens and camera evidence. `reconstruct(clip,ref,subject?,mode="relative",motion="auto",constraints=[])` additionally prepares a shared scene. `at_depth(track,scene)` lifts a supported track using this exact solution. Requests with the same source evidence and basis share chunks. A different focal prior, calibration, reference or geometric correction creates a new basis revision.

| Available support | What is legal |
|---|---|
| Ranking only | Inspect order. Use a separate explicit always-behind matte. No comparisons to authored Z. |
| Relative view | A common scale estimate over time, positive Z and rays in each camera. Supports view-relative cards, local normals, view lights and normalized focus over supported pixels. |
| Relative world | Above plus verified poses or a declared fixed camera. Supports a world-fixed position across frames. |
| Calibrated world | Independent physical scale and lens calibration. Supports measured offsets. A physical lens request additionally needs focal length and active sensor width. |

Persist `basisID, source, PTS, referencePTS, grid, K, distortion, pose?, scaleSource, units, poseSupport, method, fitResiduals, uncertainty, validity, limitations`. Relative units are `u` scoped to a basis. Two different 1u values cannot be compared without an explicit registration. `motion="world"` requires pose support. `motion="fixed"` declares a tripod assumption, which conflicting observations must reject. `mode="metric"` requires external calibration.

## 2. Rays and camera motion

1. Obtain the oriented, uncropped source samples from [time.md](time.md). Preserve original lens distortion maps and all resize/crop transforms. Either use supplied calibrated intrinsics or request [MoGe-2 ViT-L with normals](https://huggingface.co/microsoft/moge-2-vitl-normal) on the needed frames. Retain its valid mask, camera-Z, normals and estimated rays. Convert normalized intrinsics to actual pixel units once. A [monocular metric prediction](https://arxiv.org/abs/2507.02546) remains a learned prior. Record uncertainty and provenance.
2. For a constant lens, estimate a robust common horizontal focal length, principal point from the known uncropped center where uncalibrated and square pixels unless metadata says otherwise. Re-evaluate with the fixed field of view. A zoom requires a supported K per frame. Split unexplained jumps. A stationary flat wall alone cannot calibrate focal length.
3. Reject features on the moving subject and inconsistent motion clusters. Use validated local feature tracks, mutual SIFT matches for distant reobservations and tile-balanced sampling. Select keyframes after 12 px median displacement or 12 frames. Require distributed support in at least four cells of a 3×3 grid. Thresholds refer to a 1080 px short side. Respect actual PTS.
4. Compare fixed, rotation-only and translating solutions on independent background tracks. Fixed requires sustained ≤1 px displacement against a reference and no coherent residual trend. A rotation-only fit uses unit rays and ≤1.5 px reprojection. A lone planar homography without other evidence cannot establish rotation. Label textureless or ambiguous intervals view-only unless a supported fixed constraint exists.
5. For translation bootstrap with [five-point essential matrix RANSAC, triangulation and PnP](https://docs.opencv.org/4.x/d9/d0c/group__calib3d.html). Start at 40 distributed inliers, 1.5 px geometric residual and >1.5° median triangulation angle. Select by cheirality, reject ray pairs <1° and errors >2 px. Grow poses with robust PnP and refine points, poses and supported lens parameters by bundle adjustment with a robust reprojection loss. Reobserve keyframes to close drift. Fit intermediate poses to measured tracks. Reject systematic row residuals from unresolved rolling shutter.
6. Use world-to-camera rigid transforms Tᵢ with reference identity. A known static camera uses identity throughout. Rotation-only has zero translation. Scale translation and structure together. Reject impossible geometry instead of inventing camera translation. Keep unknown poses absent.

## 3. Fix a gauge exactly once

Select the reference interior in the eroded upper torso, a declared region or the central valid half of the image when no subject exists. Store the actual selected support. Let D₀ be its median raw positive camera-Z. Define raw normalized inverse depth `q̂ᵢ = D₀ / Ẑᵢ`. The representative reference surface is at approximately 1u. No later frame gets its own shoulder-width or face-size normalization.

With sparse structure use the robust median of `(Ẑref/D₀)/Zsparse,ref` on **static** matched points to give the reconstruction this same scale. Apply one factor to all points and camera translations. A measured distance between reliably triangulated points, registered RGB-D or calibrated stereo can establish metres. Fit scale using measured observations, retain variance and transform all positions, translation, radii and uncertainties consistently. With k metres per unit use `Zm=kZu` and `qm=qu/k`. A guessed height cannot recover an unknown inverse-depth shift.

## 4. Estimate drift without absorbing the performance

Use a positive-gain affine correction of inverse depth per source presentation. Fit only what the evidence supports.

```text
qᵢ(x) = exp(gᵢ) q̂ᵢ(x) + bᵢ       Zᵢ = 1/qᵢ, require qᵢ > 0
rᵢ(x) = inverse(Kᵢ) [x,y,1]        normalize r.z = 1
Xview = Zᵢ rᵢ                     P = inverse(Tᵢ) [Xview,1]
qpred(i→j,x) = 1 / z(Tⱼ P)
```

The final P and qpred terms only exist with supported poses. Construct the data rows below in a common unit system.

- **Background.** For each static x→y, minimize `qⱼ(y)−qpred(i→j,x)`. Reject projections missing the measured y by >2 px, occluded landings, near-zero denominators, flow failures and dynamic pixels. For a fixed view this becomes equality of inverse depth. Under translation, equal Z for every correspondence is wrong. A verified fixed wall patch can also compare repeated identical coordinates.
- **Triangulated landmarks.** Match observed inverse Z to `1/z(Tᵢ X)`, weighted by propagated triangulation precision. Hold out every fifth independent track to estimate reprojection and scale error. Use nonadjacent reobservations as well as adjacent pairs. Pairwise chaining alone drifts.
- **Moving face.** Exclude the whole person from the stationary fit. Build a rigid reference from accepted 3D eye corners, nose bridge and cheek landmarks at the reference instant. Fit this same template by robust PnP to the current 2D observations. Require at least six distributed, nondegenerate inliers, positive depth and ≤2 px median error. Use current fitted camera depths of these points as moving constraints. Drop expressive landmarks and rejected poses. A change in face scale can now represent a real approach. Treat the template as correlated prior evidence, never an independent metre measurement.
- **Corrections.** Accept `{at:beat,uv:[.46,.42],z:.85u,sigma:.025u}` entries in `constraints`. Bind to original PTS and a specified surface. Convert σZ to inverse-depth error at that Z. A correction applies only to its supported geometry. Reject incompatible units or contradictory measured pins with `constraint_conflict`. No independent unit upgrade.

Solve the connected shot together with sparse Gauss–Newton and Huber IRLS. Normalize residuals by their uncertainty with a floor of .02 reference inverse depth. Start with Huber cutoff 1.5. Limit aggregate weight per tile and per correlated track. Penalize `g/.15` and `b/.08` and temporal coefficient changes `Δg/.04`, `Δb/.02` divided by √(elapsed time in 1/30 s units). These are starting regularizers on **corrections**, never a penalty pulling a moving surface back to its previous distance.

Pin g=b=0 at an uncalibrated prior-only reference. When external observations anchor the gauge, allow a measured correction there. Inspect the data Jacobian before adding priors. With smaller/larger singular value ratio <.02, hold shift at the nearest supported shot value or zero initially and fit only gain. With no independent anchor, keep uncertainty explicit and do not promote unsupported temporal geometry. A blank room may support a face-local view. No pose means omitting all world rows. Robustly refit after rejection and check held-out residuals. Nonpositive, disconnected or swapped surfaces become invalid instead of being clamped into believable Z.

**Numerical case.** Desk/wall true relative inverse depths are 1 and .5. A later estimate reads 1.30 and .70. The correction is `(q̂−.10)/1.20`. A face reading 1.60 becomes 1.25 or .80u in Z. A card at .90u now passes behind the face. The desk remains at 1u. Require this behavior on a controlled observation set and an actual moving take.

## 5. Temporal and spatial resolve

**Static samples.** Reproject up to two frames each side into the current view and z-buffer nearest support. **Moving samples.** Transport a reliable face with its rigid fit. Else use validated forward/backward flow on the same connected surface, fit a robust linear trend of log Z against actual source PTS and evaluate it at the current instant. A moving hand must not inherit wall motion. Without known poses use only valid view-local evidence.

Reject disocclusions, different matte sides, jumps and flow conflicts. Keep current observations on newly revealed pixels. Blend agreeing neighbors by inverse variance and weighted median. Refine inverse depth with a 5×5 joint bilateral filter, spatial σ=2 px and guide-luma σ=.08. Stop at a 6% jump or class boundary. Upsample foreground and background separately. Extend a foreground Z to mixed hair only from connected same-side interior. Never interpolate person depth into the room.

Store tiled R32F optical Z, R16F uncertainty, validity and boundary masks, raw fit coefficients and full-precision K and T. Estimate uncertainty from data covariance, held-out residuals and temporal dispersion, including scale and pose. Propagate `σZ≈σq/q²` and retain shared errors for relative comparisons. Freeze solved overlap constraints when extending a requested window. Unreconcilable new support creates `basis_conflict` and a new explicit revision. A color change never initiates a re-solve.

**Use.** `at_depth` takes the weighted median of a valid 9×9 interior patch and lifts the original tracked ray. Reject mixed surfaces. Without room pose put a camera-relative group at `Xview+Rlocal offset`. With a pose transform the point into the declared parent basis. Project back to verify UV before crop. World pinning requires the world solution. Let [optics.md](optics.md) assess per-pixel uncertainty for the actual operation.
