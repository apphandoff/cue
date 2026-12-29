# Photographed and authored surfaces · Visibility, light and focus

Consume the pinned view from [depth.md](depth.md) and the two-color edges from [tracking.md](tracking.md). Use positive optical Z increasing away from the lens. Each consumer decides whether its own requested footprint is supported. No independent depth remapping per effect.

## 1. A single graphic can cross the person

`depth_occlusion(target,subject,scene,band)` names a graphic or unbound group and the subject it can intersect. `behind(target,subject)` permanently places it behind observed alpha. These decisions have different evidence requirements. The former needs calibrated relative geometry for that view. A 2D canvas without Z, an ordinal map or a pre-flattened ring cannot satisfy it.

For each shutter sample register the captured image, matte, person Z and every graphic through the same K, view, PTS and distortion map. Draw unbound children through the consuming camera. Keep surviving fragments with premultiplied linear color, effective coverage, ID and view Z. Ignore zero-alpha margins. Resolve once before common output crop. Without an explicit room-occlusion relation the photographed background remains the background.

```text
d = Zgraphic − Zperson
σ² = varGraphic + varPerson − 2 cov(graphic,person)
w = smoothstep(−band,band,d)
```

w is the probability weight assigned to the graphic lying **behind** the person by the chosen soft band. Include shared calibration and tracking uncertainty. When covariance is unknown bound σ conservatively by the sum of standard deviations. For a hard crossing use the sign of d, exact ties toward the person when uncertainty is zero. Accept a separated order if `|d| > band + 2σ`, or an explicitly authored soft band covering uncertainty if `band > 0 and 2σ ≤ band`. Otherwise report `order_uncertain` with the actual fragment, interval, gap, σ and UV box. Never enlarge the band silently.

### One foreground, many translucent fragments

At one subpixel sort visible graphic fragments near to far. Let a be foreground alpha and F,B the isolated surface colors. Define `A over B = A.rgb + (1−A.a)B`.

1. Compose **all** graphics over B for the uncovered branch Cbg. Outside foreground support this is the answer.
2. For the covered branch, compose only the prefix in front of F. Nearer translucent cards must still transmit F. A farther card must not reappear through them inside an opaque person.
3. For a soft crossing, use a single insertion threshold shared by all fragments. With a common band and sorted Z, w increases monotonically. The weight for zero front fragments is w₁, for k front fragments it is `wₖ₊₁−wₖ` and for all n it is `1−wₙ`. Accumulate these weighted prefix results over F. Maintain prefix color P and transmittance T incrementally, `P+=T×rgb` and `T*=1−alpha`. Each prefix over F is `P+TF`. This is linear work after ordering and inserts the person exactly once. With no fragments use F.
4. Resolve `a Cfg + (1−a) Cbg`. With no graphics this must return the recorded pixel. Verify a card nearer the hand, a second card farther than the shirt, a translucent overlapping pair and a single tilted triangle spanning both orders.

Use per-tile lists or iterative depth peeling until no survivors. Coplanar ties use stable authored order. A full buffer triggers another range, never loss of a translucent layer. When aperture integration is active, shift the separate surfaces first and do visibility per lens sample. A nearest-depth postprocess on a blurred group cannot recover the correct order.

## 2. Light the visible geometry

`world_light(scene,target,space,pos?,direction?,color,power,reach?,softness,shadows,anchor?)` creates an ordinary editable relation. Exactly one of `pos` and `direction`. Direction points toward the emitter. `space` is `"view"`, `"world"` or `"subject"`. For subject space supply `anchor=at_depth(track,scene)` and local axes. For a world-fixed position require a supported T. Target a receiver clip, subject or registered geometry. Point reach is a positive reference distance, softness a nonnegative emitter radius. Distant softness is angular. `shadows` is `"off"`, `"visible"` or `"required"`.

```cue
take = footage("desk")
speaker = isolate_subject(take, seed=[.47,.39], ref=take.start + 3s)
room = reconstruct(take, ref=take.start + 3s, subject=speaker)
key = world_light(room, target=take, space="view", pos=[-.38u,-.18u,.66u],
                  color="#FFD49C", power=.6, reach=.45u, softness=.06u, shadows="visible")
swing = motion(key.pos.x, take.start + 4s, [(0s,-.38u),(2s,.38u)])
```

**Pass A · Surface.** Back-project stabilized Z. On each axis form one-sided tangents at radii 1 and 3 px, choosing the side with the smaller same-surface Z jump. Cross and normalize, orient toward the camera and blend agreeing scales. Fit desk or wall planes with RANSAC then weighted least squares, using the plane normal only within observed support, within 2σZ and 15° of the local normal. Compare with the independent model estimate in matching axes. Flag degenerate tangents or >25° disagreement. Restrict normal smoothing to connected surfaces. A printed texture must not emboss the shirt.

**Pass B · Irradiance.** Transform emitter and receiver into the same coordinate system once. For point L at receiver P use `l=normalize(L−P)`, `r=|L−P|`. With positive numerical near clamp on the denominator and emitter radius s:

```text
attenuation = (reach²+s²)/(r²+s²)
E = power × linearColor × max(0,N·l) × attenuation × visibility
```

Distant sources use unit attenuation. Reject coincident undefined direction. Doubling every relative scene length leaves the appearance invariant. Measured distances do not establish absolute radiometry. Keep power and color editable without recalculating geometry.

**Pass C · Visibility.** For eight fixed stratified emitter samples, march 24 candidates along each segment from a normal-biased receiver. Project into a min/max depth pyramid. Detect actual supported occluder crossings, allowing thickness `max(2σZ,.005Z)`. Refine crossings by four bisections. Reject self-intersection at the start. For distant sources march through the observed view volume. Offscreen rays, missing support and unobserved back faces are unknown. Visible-only uses observed blockers, treating unknown paths as unblocked and reporting the fraction. Required mode refuses missing paths. Estimate local contact occlusion from horizon elevation in eight directions at three radii, weighted by distance. Apply it only to an authored added fill contribution, never darken the untouched plate. Bilaterally filter visibility over a 5×5 neighborhood using depth and normals. Reuse temporal visibility only when light state, receiver and reprojection agree.

**Pass D · Composite.** This is added light on photographed surfaces. Estimate a bounded reflectance proxy `ρ=clamp(I/max(.08,guidedLuma(I)),0,2)` in linear space with a same-surface luma guide. Apply `I' = I + ρ × sum(E)/π`. For mixed edges light the separate material sides before recombination. Leave grain residual intact. Sum lights in float before output mapping. A power of zero returns the original. Missing normals invalidate only their required footprint. Report limitations for clipped values, baked shadows and unseen geometry. Do not claim physical removal of the original light.

## 3. One lens for the photograph and generated geometry

`depth_blur(target,scene?,camera?,focus,gain,limit)` binds a captured view or an authored spatial camera. Include the target's registered spatial children. Use one authoritative lens per view. Resolve focus F from positive optical Z, an object center in the view, or a reliable lifted anchor. A moving focus target is sampled at the same PTS and can be smoothed in inverse depth without filtering an authored pull.

```text
signedRadius = clamp(gain × (1 − F/Z), −limit, limit)
radiusError ≤ gain × (F σZ/Z² + σF/Z)
```

Near is negative. With F=1u and gain 24px, a surface at .8u gives −6px, 1u gives zero and 2u gives +12px. A real cheek and a virtual word at the same Z get the same radius. At a requested sharp edge, radius uncertainty over one design pixel before saturation produces `focus_uncertain`. Ordinary Gaussian blur has no focus semantics.

For a measured lens use `lens={focal,fNumber,sensorWidth}` instead of gain. With all lengths converted to metres, positive f-number N, active width S, focus F>f and output width W, `gain=W f²/(2 S N (F−f))`. Reject missing sensor or calibration with `lens_calibration_required`. Unitless relative blur remains available through the explicit gain call.

**Aperture resolve.** Split foreground and background at mixed pixels. Keep their colors, support, coverage and Z separate. For each of 24 fixed low-discrepancy unit-disk samples v:

1. Project a sample to `xy + v × signedRadius`. Splat small surface quads or conservative triangles connecting adjacent compatible samples. Break connectivity at discontinuities. Avoid overlap counting the same source surface twice.
2. Rasterize generated planes and meshes at the matching aperture offset. Resolve front-to-back transmittance and the photographed person as in §1. Preserve headroom and subpixel coverage.
3. Fill newly exposed background only from registered, previously visible background pixels at an agreed depth, or an explicit aligned clean plate. Exclude foreground contributions. Keep an observed-support mask. If unknown samples matter, report `missing_background`, affected area and supported radius. No guessed edge smear.
4. Average premultiplied linear samples, then integrate shutter samples. At zero radius return the unshifted result. Additional defocus cannot recover detail already absent from the source.

Exercise these operations independently and together. See [proof.md](proof.md) gates I and K. A visible-only shadow result cannot close the required-shadow case, and a normalized lens cannot certify physical units.
