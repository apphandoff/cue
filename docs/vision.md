# Local vision

A prepare call can run Groq speech, CPU tracking and GPU inference concurrently. The decoder uses the registered presentation index and checks decoded timestamps. Compatible forward walks share one decode. Within an API session one idle interpreter can serve the next edit for up to two minutes. Closing the parent also closes the worker. The worker serializes DirectML calls on one device thread and overlaps the next prediction with CPU stabilization. Cached requests check file identity and the pinned manifest without launching Python. Rendering checks the planes it uses. Use `verify: true` for a full MP4 audit.

Coordinates are normalized upright source UVs. Observations use presentation timestamps. `prepare` only computes requested tracks, mattes and depth maps. `inspect` reads their coverage without running a model. A track or matte reference defaults to the first requested presentation. Pin `ref` to a project time to follow a specific reference across windows.

- A `point` takes a `seed`. OpenCV tracks nearby corners in both directions and fits a similarity transform. A `plane` takes four cyclic `corners` and returns a homography.
- Person tracks use MediaPipe detections, local feature tracking and smoothing on observed intervals. `face` and `head` follow the eye midpoint. `person` and `chest` use the shoulders. `waist` uses the hips. `left_hand` and `right_hand` follow the center of the palm. Other choices include named pose joints, `face.0` through `face.477`, `pose.0` through `pose.32` and hand landmarks 0 through 20. For example, `right_hand.8` and `right_index` both follow the right index tip.
- A matte uses recurrent MobileNetV3 RVM in FP32. On Windows, the optional DirectML environment specializes each recurrent state to its actual grid. The CPU provider is used when DirectML is unavailable. The working image fits within 640 pixels on its long side. The recurrent pass uses up to 352 pixels. Each presentation stores a compressed 8-bit alpha plane. An optional seed selects a connected silhouette and subsequent frames follow its overlap. People who touch can share a silhouette. Without a seed the matte includes all detected people.
- WebGL samples alpha and the original video at the same UV. On mixed pixels the alpha gradient guides an interior foreground color estimate. A transparent graphic preserves the original plate exactly. Lost subjects and unavailable evidence are reported.

Model files are local and digest checked. Use the [installation instructions](../README.md#setup) before preparing observations.

## Relative view depth

Add these nodes to a project with a flat video named `host`. Prepare `stage` for the desired interval to bind all required observations.

```json
[
  {"type":"track","id":"head","clip":"host","part":"face"},
  {"type":"matte","id":"person","clip":"host"},
  {"type":"reconstruct","id":"room","clip":"host","subject":"person","ref":"0f"},
  {"type":"group","id":"stage","mode":"unbound","at_depth":{"track":"head","scene":"room"},"depth_occlusion":{"subject":"person","scene":"room","band":0.045}},
  {"type":"shape","id":"card","parent":"stage","geometry":"rect","size":[0.8,0.4],"yaw":-60,"fill":"#ffffff"}
]
```

Depth Anything V2 Small runs in FP32 on a patch grid near 294 pixels on the long side. Inverse depth is stabilized using half-grid bidirectional flow and local expansion. With a subject matte, the estimator matches visible background to the reference outside both silhouettes. It uses the apparent scale of independently tracked subject features when supported, so motion toward the camera changes depth. One reference presentation fixes the scale across prepared windows, defaulting to the clip start. Use a subject's interior, a normalized `region` of `[x,y,width,height]`, or the central half by default. The median reference disparity corresponds to Z = 1. Far Z saturates at 100. The view provides relative distances only. Metric scale and world camera motion are unknown.

Inspect `room` at a prepared time for the device, intrinsics and basis ID. The optional `focal` is in upright source pixels and defaults to the longer source dimension. Use `{"op":"measure","what":"at_depth","id":"head","scene":"room","at":"15f"}` to lift a tracked ray and check its spread and output projection. Crop and lock apply to both the video and the projected geometry.

Bind `depth_occlusion` or `behind` to a graphic or group, including a child of an unbound group. Nested transforms preserve each child's optical Z. WebGL compares that Z against the subject at each fragment. The band is the half-width of the smooth crossing in relative units. Zero resolves a tie in favor of the subject. Overlapping graphics on one subject share a scene and can use independent bands. Apply filters to individual planes when a group spans several depths.

## Attachments

`lock.strength` interpolates the zoomed track toward the requested anchor from 0 to 1. Use `follow:{track:"head",offset:[30,0],axes:"similarity"}` to inherit changes in the track's scale and angle from the first live frame or a specified `ref`. A three-component offset needs a camera. Set `follow.scene` for a lifted track.

For a planar attachment, add a `track` with `part:"plane"`, `clip` and four cyclic `corners` in source UV. Put `pin:{track:"roof"}` on text, an image, a shape or a video. Preparing the graphic prepares its track. The ink box maps through the measured homography for each source PTS. The tracker aligns the reference region against current luma and checks the fitted homography against held-out interior features. Larger motions trigger a pyramidal recovery pass. For short, fixed views the decoder can retain up to 256 MiB of selected, cropped YUV alongside the track for delivery. A missing or lost surface cannot reuse an old transform.

For multiple live views of the same source, set `pin.view`, `follow.view` or the graphic's `view` for a subject attachment. A graphic behind a subject in a plate uses the video view on that plate.
