# Motion and cameras · Evaluate any instant directly

A logo, a letter, a camera, a filter, a sound gain and a light are all possible targets of the same property evaluator. Each field declares type, legal range, coordinate basis, writability and evaluation stage. No property-specific timeline hidden in a shader.

## 1. One event, multiple responses

`event(at, peak=0f, release=0f)` has one start instant and two nonnegative durations measured from that start. Require `peak ≤ release`. `e.start + e.peak` is an instant. A point event can have both durations zero. Peaks are chosen by the author, never inferred from a scale curve.

`motion(path, at, keys, ease="smooth", mode="replace", offset=0f, stagger=0f)` creates a channel. Inside `couple(e)`, `drive(path, keys, …)` lowers to a channel at `e.start`. `on_peak` and `on_release` are linked durations. The following assumes a unique selected speech token.

```cue
impact = event(word("growth") - 2f, peak=7f, release=17f)
headline = compose.text("Growth", width=770px, pos=[540px,270px], at=impact.start)
couple(impact) {
  zoom = drive(headline.scale, [(0f,.38),(on_peak,1.30),(13f,.94),(on_release,1)])
  resolve = drive(headline.blur, [(0f,28px),(on_peak,7px),(14f,0px)], offset=60ms)
  flash = drive(headline.glow, [(0f,0),(on_peak,.8),(on_release,0)])
  tail = drive(headline.pos.y, [(0f,38px),(on_peak,-14px),(15f,6px),(20f,0px)], mode="add")
}
```

For member rank i, key time is `resolve(at)+offset+i×stagger+resolve(dt)`. Evaluate the source event once per sample. Delay the entire channel by its offset. A phase-relative key can additionally use `on_peak + 60ms`. Require strictly increasing resolved keys. Report the two key IDs when a timing change reverses them. No reordering or frame snapping. Hold the first and last values inside the target lifetime. To enter invisibly author zero opacity or a later `at`.

A slot list fans out channels by stable key. Rank sets stagger. A reordered member retains its local override. For a stable subpart selection, expand only over those IDs. A collection path in a scalar context requires a slot. A word selection is measured after shaping, independent of speech tokens.

**Composition order.** Resolve default, linked shared value, local authored override, one replacement, sum of additive drivers, product of multipliers. Enforce units. Reduce in stable ID order. A vector replacement conflicts with a replacement of its component. A scalar uniform scale applies to every geometric axis unless an explicit vector is supplied. Clamp opacity once at the end. Never clamp purposeful scale or angle overshoot. Declare unbounded angles so a 360deg key completes a revolution. For a replaced base, `explain` names the driver that currently wins.

## 2. Curves with explicit mathematics

Normalize a positive-duration segment of T seconds to x in [0,1]. Sample using actual rational instants converted at this point. Interpolate numeric vectors componentwise and colors in working linear space. Discrete values allow step only. At an exact key choose its authored value.

| Ease | Definition |
|---|---|
| `"linear"`, `"smooth"`, `"out"`, `"step"` | Fraction x, `3x²−2x³`, `1−(1−x)³` or left hold until next key. |
| `bezier(x1,y1,x2,y2)` | Endpoints (0,0),(1,1). Require 0 ≤ x1 ≤ x2 ≤ 1. Bisect the time cubic on [0,1] to 1e−7 parameter error and evaluate the matching y. Allow y overshoot. |
| `hermite(v0,v1)` | Use `h00=2x³−3x²+1, h10=x³−2x²+x, h01=−2x³+3x², h11=x³−x²`. Interpolate `h00 p0+h10 T v0+h01 p1+h11 T v1`. Velocities are property units per second. |
| `spring(frequency,damping,velocity)` | Positive frequency in Hz, damping ratio ζ ≥ 0. With ω=2πf and state `[y−goal,y']` use `exp([[0,1],[−ω²,−2ζω]] × elapsed)` times the initial state. Evaluate directly for each instant. Use critical damping limit for repeated roots. |

For a spring ending at a hard next key, add `h01(x)(goal−y(T)) − h11(x)T y'(T)`. This correction preserves initial position and velocity and lands with zero terminal velocity. Use prescribed keys when the peak itself is the design. For velocity handoff allow `velocity(path,t)` in a Hermite or spring argument. Differentiate the actual curve in seconds, including composed time scale. At a knot select the incoming slope for a handoff. A jump has no derivative. Reject a cyclic read of the channel being solved.

## 3. Spaces and transforms

- **Canvas.** Display pixels, top left origin, +X right, +Y down. A canvas shares its parent's plane. Its local extent defaults to the parent's design size. Translate its pivot to `pos`. It does not silently crop children.
- **Plate.** Own canvas with explicit pixel `size`. Resolve its contents to a live premultiplied texture and clip to its bounds. Its spatial `width` sets physical size in the camera's basis. A plate in 3D contributes one real plane with perspective-varying fragment depth. Keep nested clocks and IDs editable.
- **Unbound.** Live children share an inherited or named camera. No intermediate viewport or texture. The parent carries a transform. Local origin defaults to [0u,0u,0u]. In Phase 2 `over=clip` registers the same source view and crop. Reject a missing camera or incompatible basis.
- **Captured.** Source UV is upright and uncropped. Keep the map from lens pixels to rectified rays and back. A track and matte on a rotated take share this map. A projected screen attachment applies framing once, after alignment.

Use column vectors. In local coordinates use `T(pos) Rz(turn) Ry(yaw) Rx(tilt) S(scale) T(−pivot)`. With +Y down, positive Z turn appears clockwise. An object's pivot is the ink center in its native coordinates unless authored. Parent world matrix multiplies its child on the left. Explicit per-member placement and local overrides remain separate. For an unbound group whose world transform is G and camera-to-world transform C, the camera in group space is `G⁻¹ C`. Either transform the vertices or transform the camera. Doing both doubles the motion.

**`camera(focal,pos,turn,tilt,yaw,shutter,scene)`.** For an authored perspective view use focal length in design px, principal point at canvas center, origin default [0u,0u,0u] and +Z forward. For a prepared capture use the calibrated K and pose at source time. Reject a replacement focal length or free viewpoint on a captured plate. A designed stage with the plate as geometry is valid. A 2D canvas is already in screen coordinates.

```text
Pc = inverse(C) × G × Plocal
xy = [cx + fx Xc/Zc, cy + fy Yc/Zc]
Pw = C × [Z(x−cx)/fx, Z(y−cy)/fy, Z, 1]
Zfragment = 1 / sum(screenBarycentric_i / Zi)
```

Clip triangles and paths in view space before the divide. Use a positive near plane small relative to the scene (default 1e−4 of its base unit). Reject singular inverses. Never force a zero denominator to a small positive number. Clip viewport bounds after projecting. Perspective-correct UV with the same reciprocal Z. Keep optical depth linear and available to the next phase. Use explicit coverage and deterministic ties for coplanar content in author order.

### A concrete camera move

On a 1080 × 1920 canvas, an aperture 3u wide at Z=3u with focal 1080px initially fills the width exactly. Moving the eye to −1u leaves an 810px-wide picture. Place a figure in front of that plane and a word across it. The relative scale of the pieces must change as the camera moves.

```cue
source = footage("desk", show=false)
eye = camera(focal=1080px, shutter=144deg)
stage = group("unbound", camera=eye)
page = group("plate", parent=stage, size=[1080px,1920px], width=3u, pos=[0u,0u,3u])
movie = compose.video(source, parent=page, width=1080px)
caption = compose.text("Inside", parent=page, width=490px, pos=[530px,220px])
front = compose.text("Outside", parent=stage, width=1.1u, pos=[0u,.72u,1.8u], extrusion=.04u)
pull = motion(eye.pos.z, source.start, [(0f,0u),(30f,-1u)], ease=bezier(.2,0,.2,1))
```

This exercise simultaneously requires an active nested source, camera projection, extrusion, measurement and independent planes. The inset must remain live while the foreground stays sharp at delivery resolution.

## 4. Temporal integration

A zero shutter evaluates one instant. For angle θ in (0,360] use exposure length `θ/(360×fps)` centered at the frame instant. Intersect with the current continuous edit segment, never straddle an unrelated hard cut. Evaluate eight equal-weight midpoint samples over the retained interval, with the same normalized schedule for every contributing object. A declared dissolve or transition evaluates its own two valid handles. Split integration at discontinuities in coverage or explicit key steps and weight by duration.

For each subframe resolve media sample identity, all property values, projection, masks, depth and visibility together. Accumulate premultiplied linear light before transfer encoding. Do not average transforms, run an unrelated screen blur or re-animate time on the browser clock. Source exposures already contain camera blur. Compare the integrated result with a denser reference on fast text and edges. Increase samples where the comparison reveals strobing. Persist the selected render policy in the receipt so a direct seek and export agree.
