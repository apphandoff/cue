# Source-space observations

Vision preparation runs in an isolated Python 3.11 process. Rendering reads verified artifacts directly. No model or Python runtime is required to read them.

## Setup

The recorded test environment is pinned in the requirements file. Run from the repository root on Windows.

```powershell
py -3.11 -m pip install -r src/vision/requirements.txt
py -3.11 src/vision/install.py pose face hand
node --import tsx --test tests/vision.test.ts
node --import tsx tests/vision.gates.ts point blank shirt cloth head finger kitchen park plane long
```

The installer downloads only the named model weights and verifies the SHA-256 values in `models.json`. Installation is separate from project import, preparation and rendering. The default model directory is `.models/vision`. The worker accepts an explicit interpreter and model directory.

## Contract

`prepareVision(request, options)` owns source analysis. The request names a SHA-256-bound video stream and a strictly increasing list of original PTS and zero-based display IDs. Supply the coded raster dimensions and signed rotation from ffprobe. The reference is a presented PTS, even when it falls outside the requested interval. Seeds, surface corners and all returned image coordinates are oriented source UV before cropping. The top left pixel center is [0.5/width, 0.5/height]. When using kitchen, the coded 3840 × 2160 grid rotates −90° into 2160 × 3840.

The request fingerprint includes stream identity, interpretation, exact reference, prompts, requested presentations, runtime package versions, kernel digests and model digests. Paths, project edits and styling are excluded. A content-addressed manifest contains only requested observations. Analysis includes intervening source frames and the reference for identity propagation. An aborted job cannot replace an existing artifact. A valid cache hit reports `cached`. A mismatched digest or timing map fails explicitly.

Load a pinned manifest with `readVisionArtifact(dir, key, digest)`. A missing observation has `visible=false` and a reason. A caller must surface a gap when the affected sample is consumed. Never interpolate across a missing observation. A track does not grant camera pose, matte, or depth authority.

## Tracking

- `track_person` uses the pose model to maintain identity. Face and hand crops are recorded per frame. Use `head`, `chest`, `waist`, a pose name such as `left_shoulder`, `left_wrist`, `right_wrist`, `left_index`, `right_index` or indexed parts such as `face.33`, `pose.12` and `right_hand.8`. The hand model supplies fingertip positions. The anatomical side comes from the pose wrist association and handedness score. An explicit mirrored input reverses the side assignment.
- `track_point` propagates the exact seed with round-trip checked features and a robust orientation-preserving similarity. The reference remains exact. Source-space velocities are UV per second and covariance is in UV squared. Axes are a row-major rotation in the upright pixel basis. Use the ratio of scales across observations.
- `track_surface` with `mode="plane"` returns a row-major homography from the live unit square to source UV. Correspondences are held out before fitting. After motion prediction the measured reference footprint is resampled to account for rotation and foreshortening, then refined by symmetric transfer error. `mode="deform"` returns 9 × 9 row-major UV vertices for 8 × 8 material cells. Split each along the top-left to bottom-right diagonal. A folded or unsupported cell blocks the observation.

## Acceptance observations

Replayable kernel requests and evidence are in `_test/runs/G-vision`. The diagnostic command above is independent of the editor-level placement and export gate.

- Desk [3,5) yielded all 60 head, right index and microphone observations. The microphone seed [.714,.702] at PTS 100000/30000 had a median held-out error of .021 px across the interval. A blank wall had zero supporting corners and returned `point_lost`.
- A fixed-axis LK window lost support on 462 of 1136 roof presentations as the camera moved. Warping the entire measurement window by the current estimated plane recovered 1136/1136. The median withheld residual was .078 px. The worst per-frame median was .202 px. Residuals are measured on a 1080 px short side.
- The desk shirt provided only 56 reliable corners for a 64-cell deformation. The request returned `surface_textureless`. The moving plaid textile in kitchen at PTS 860–940/600 gave five supported samples, with a worst independent median of .97 px.
- Kitchen face tracking preserved all 24 unevenly timed presentations from 2520 to 2981/600, and the first 30 presentations in park supported a face track. Small face detection relies on the pose-derived crop.

## Native edges

Choose a local provider explicitly. Install weights using the same checksum-pinned installer.

```powershell
py -3.11 src/vision/install.py rvm sam_encoder sam_decoder vitmatte
node --import tsx tests/vision.edges.ts desk prop park kitchen rvm vit
py -3.11 tests/vision.review.py _test desk prop park vit
```

- `rvm` uses recurrent MobileNetV3 matting on the selected person. It requires one positive seed. It cannot separate a prop intersecting a person.
- `sam` uses SAM 2.1 Hiera Tiny point prompts for independent objects. A weak or contradictory selection is rejected. Specify `positive` and `negative` lists of extra UV points for an ambiguous object.
- `sam-rvm` combines the prompted selection with recurrent portrait coverage and bidirectional DIS flow. Small people receive a second, fixed-extent crop, inverted before accumulation. This removed an observed false foreground above the park subject caused by tree texture.
- `sam-vitmatte` additionally runs ViTMatte-S on native 1024² trimap tiles, with halos and cosine-weighted overlap. The fixed tile size is part of the pinned ONNX graph. This is the slowest provider and the most useful for fine contacts. None of these providers uploads media or implicitly changes to another model.

At mixed samples, signed RGBA16F storage holds `[a(F−I),a]` with a separate confidence plane. In linear BT.709 space, recover `aF = aI + residual` and `(1−a)B = (1−a)I − residual`. The sum recovers the input. With premultiplied artwork G, display `aF + (1−a)G.rgb + (1−G.a)(1−a)B`. No inferred color behind an opaque person is available. `readVisionPlane` returns raw half bits as Uint16Array. A low guide confidence remains an explicit uncertainty at an edge.

The desk run uses the finger gap and microphone as negative prompts. The separate microphone run uses an extra positive on the windscreen. One point on the body alone ambiguously selected the lower shell. The stronger prompt includes the upper microphone and the mount. The first eight park and six upright kitchen frames in their respective test windows were prepared at native 2160 × 3840. Maximum measured edge recombination error was 1.2 × 10⁻⁷. Recombination tests color arithmetic independently of segmentation accuracy. Fine hair, perforated chair highlights, microphone wire and fast finger contacts still need visual judgment at the actual consumer footprint.

## Camera and depth

Camera and dense surface preparation use an explicit `moge` provider. A calibrated OpenCV solve is available for `solve_camera` when native intrinsics are supplied. `reconstruct` returns the selected reference gauge, per-sample K and supported world-to-camera transforms, plus R32F optical-Z, R16F uncertainty, R8 validity and boundary planes. Relative artifacts use `u` units. Metric artifacts require independently recorded K, metres-per-unit, uncertainty and provenance.

The correction is fitted jointly over the requested source presentations. Static background tracks and held-out points provide camera rows. A detected moving face is fitted as a correlated rigid template. Neighboring source PTS can stabilize agreeing surfaces, while disocclusions, matte-side changes and invalid support remain zero in the validity plane. A pinned `previous` artifact freezes its shared samples and rejects a changed gauge or camera support.

Replayable depth evidence is in `_test/runs/I-vision`. The real desk, park, kitchen and room solves produced dense planes for every requested sample. Aerial accepted a translating camera with measured support and nonzero T. Approach preserved a decreasing face depth as the subject moved toward camera. The following unsupported states are explicit. Metric mode without independent calibration returns `calibration_required`, contradictory pins return `constraint_conflict`, and a fixed-camera declaration against coherent kitchen motion returns `fixed_conflict`. A world request without complete pose support returns `pose_unsupported`.

```powershell
node --import tsx tests/vision.depth.ts metric desk view fixed park kitchen conflict unstable aerial approach room
```
