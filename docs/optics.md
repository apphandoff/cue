# Optics kernel

The optics module consumes one calibrated, upright raster per view. Pixel (0,0) is the upper-left pixel, (x,y) increases right and down, and positive optical Z points away from the camera. K is a row-major 3×3 matrix scaled to the exact raster. Textures are linear premultiplied color in RGBA16F unless the API says otherwise. Captured Z is R32F, sigma is R16F, validity is normalized R8, and normals are signed view-space XYZ with confidence in A.

```ts
const optics = new Optics(gl)
const z = optics.upload({size, channels: 1, dtype: "f32"}, zBytes)
const sigma = optics.upload({size, channels: 1, dtype: "f16"}, sigmaBytes)
const matte = optics.upload({size, channels: 4, dtype: "f16"}, signedResidualBytes)
const split = optics.split(view, plate, matte.texture)
const lit = optics.light(view, {
  color: split.person, z: z.texture, sigma: sigma.texture, authored: false
}, [light])
```

The caller owns each returned result until release(). It supplies generated spatial geometry through the focus callback. focus uses the same signed radius for photographed and generated layers, checks background support, and rejects missing depth or focus uncertainty. light adds irradiance to the captured material and exposes normal and visibility diagnostics. A zero-power light returns the recorded color exactly.

fitObservedPlanes fits inverse depth only inside observed support. toViewLight accepts a supported world-to-view pose or subject anchor. It never invents a pose, scale, or extrapolated plane. The desk evidence used in the optical probe is a relative u gauge. It is not a metric lens calibration.

## State and limits

Optics snapshots and restores caller GL state, including framebuffer bindings, viewport, current program, VAO, active texture, texture and sampler bindings, renderbuffer, pack and unpack state, blend and depth state, color mask and clear values. Uploads force tight row-major data with no Y flip. The module requires WebGL2, EXT_color_buffer_float, high fragment precision, and float render targets.

On a GTX 1050 Ti, a 540×960 desk frame with two fitted planes took 0.53 s for plane fitting. Warm visible-only light passes took 47–79 ms per 77472-pixel wall region and 33–57 ms per 15264-pixel person region. The first pass includes shader compilation. A full-frame receiver with 70,722 normal disagreements was rejected. The same frame reconstructed the split foreground and background with max error 9.2e-5 and RMS 5.0e-7 in linear float readback. Required background support and focus uncertainty remain explicit errors.

Depth from an uncalibrated learned prior is diagnostic. Relative scale, temporal stabilization, independent normal disagreement, unknown shadow rays, disocclusions and clipping limitations stay in the report. The kernel does not claim physical room dimensions or lens calibration from that evidence.
