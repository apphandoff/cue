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
