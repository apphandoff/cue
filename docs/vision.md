# Local vision

Coordinates are normalized upright source UVs. Observations use presentation timestamps. `prepare` only computes requested tracks and mattes. `inspect` reads their coverage without running a model. A reference defaults to the first requested presentation. Pin `ref` to a project time to follow a specific reference across windows.

- A `point` takes a `seed`. OpenCV tracks nearby corners in both directions and fits a similarity transform. A `plane` takes four cyclic `corners` and returns a homography.
- Person tracks use MediaPipe detections, local feature tracking and smoothing on observed intervals. `face` and `head` follow the eye midpoint. `person` and `chest` use the shoulders. `waist` uses the hips. `left_hand` and `right_hand` follow the center of the palm. Other choices include named pose joints, `face.0` through `face.477`, `pose.0` through `pose.32` and hand landmarks 0 through 20. For example, `right_hand.8` and `right_index` both follow the right index tip.
- A matte uses recurrent MobileNetV3 RVM in FP32 on the CPU. The working image fits within 640 pixels on its long side. The recurrent pass uses up to 352 pixels. Each presentation stores a compressed 8-bit alpha plane. An optional seed selects a connected silhouette and subsequent frames follow its overlap. People who touch can share a silhouette. Without a seed the matte includes all detected people.
- WebGL samples alpha and the original video at the same UV. On mixed pixels the alpha gradient guides an interior foreground color estimate. A transparent graphic preserves the original plate exactly. Lost subjects and unavailable evidence are reported.

Model files are local and digest checked. Use the [installation instructions](../README.md#install-in-a-new-checkout) before preparing observations.
