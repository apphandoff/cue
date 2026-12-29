# Collections, relationships and custom tools

A tool lets an agent invent a useful behavior once, apply it in one call and revise any resulting member. Build it on the project records already shipped. No second renderer and no plugin host.

## 1. Distribution is a transform

`distribute_collection(items,rule,...)` binds an ordered collection or selection to one relation. Resolve slot membership by ID. For rank i, count n and a closed arrangement let θ = phase + i × sweep/n. For open curves f=i/(n−1), with f=0 for a singleton. Defaults are center at the parent origin, phase 0deg, sweep 360deg and fixed facing. The caller chooses values. Use the parent's basis for lengths. Return individual matrices and bounds through `measure`.

| Rule | Position in the parent |
|---|---|
| `"line"` | `start + i × step` |
| `"grid"` | `start + [i mod columns, floor(i/columns)] × cell` componentwise, positive integer columns |
| `"path"` | `point(path,f)` by measured arc length. For a closed path use i/n. |
| `"ellipse"` | `center + Rx(tilt)[rx cos θ, ry sin θ,0]`. In 2D omit Z and tilt. Equal radii give a circle. |
| `"orbit"` | `center + [rx cos θ,−ry sin θ,rz sin θ]` in camera-aligned axes. Positive sine is higher and farther. |

`facing="camera"` aligns each face to the camera plane about its own center. `"tangent"` aligns local X to the path derivative and preserves the plane normal. For a spatial path transport the previous frame of axes along the path by minimum rotation from the authored initial normal, computed from path distance and independent of playback order. `"fixed"` preserves the member axes. Reject zero tangents, empty distributions, incompatible spaces and multiple placement writers. A member's offset and rotation act after distribution. Word centers distribute in text-local coordinates, preserving in-word shaping. The owner's pose still applies.

**A real spatial composition.** This block expects the outdoor walk and six separately registered stills. Use stills taken from the supplied aerial footage for proof, never a baked animation. Select the source seed and available framing margin on the chosen passage.

```cue
walk = footage("park")
subject = isolate_subject(walk, seed=[.50,.47], ref=walk.start + 1s)
body = track_person(walk, part="chest", subject=subject)
eyes = track_person(walk, part="head", subject=subject)
scene = reconstruct(walk, ref=walk.start + 1s, subject=subject)
view = camera(scene=scene)
lock = camera_lock(walk, eyes, anchor=[540px,760px], strength=.5, zoom=1.28)
rig = group("unbound", camera=view, over=walk)
ride = follow(rig, body, ref=walk.start + 1s, scene=scene, offset=[0u,.08u,0u])
cards = compose.image(each({left:"one",a:"two",b:"three",c:"four",d:"five",e:"six"}),
                      parent=rig, size=[.12u,.085u], radius=.006u)
ring = distribute_collection(cards,"orbit",rx=.24u,ry=.045u,rz=.18u,facing="camera")
spin = motion(ring.phase,walk.start,[(0f,0deg),(walk.end - walk.start,360deg)],ease="linear")
enter = motion(cards.scale,walk.start,[(0f,.01),(7f,1)],ease="out",stagger=2f)
cross = depth_occlusion(rig,subject,scene,band=.035u)
```

```cue
change: cards.left.asset = "replacement"
change: ring.rx = .28u
change: lock.strength = .35
```

This changes one drawable, a transform family and the output framing. It issues no new inference requests over the same prepared span. The card called `left` keeps its identity as it moves. An uncertain crossing or impossible crop must return its measured reason. The numbers illustrate authorship and do not guarantee support before measuring the actual take.

## 2. Fields and directed dependencies

`field(items,expression)` produces a slot-keyed typed result. Local inputs are `i` rank, `n` count, `key` stable slot, `p` base center after distribution and before the consuming offset, `t` project instant. `property_relationship(path,expression,mode="replace")` applies a scalar, vector or keyed result to a compatible property. Join collections by slot ID. Never zip unrelated lists by row. All normal replace/add/multiply, unit, scope and conflict rules apply.

Separate stage reads. A field of base positions can drive final offsets. A field of final positions feeding those same positions is a cycle. Detect cycles even through sampled time, parents, tools or aggregate selection. A valid sample of another channel at an earlier time reads the same pinned revision. No previous-frame mutable state.

Provide arithmetic, comparisons, typed `select(condition,a,b)`, vector construction, dot, cross, normalize, length, distance, lerp, clamp, smoothstep, sin, cos, angle conversion, min, max, abs, floor and the geometry functions from [picture.md](picture.md). `sample(path,t)` evaluates a declared dependency. `velocity(path,t)` and `acceleration(path,t)` read time derivatives where defined, with errors at discontinuities. A track's `xy` maps to its registered view before framing. Coverage is a typed raster reference, never an unbounded array the expression can iterate.

Use deterministic `random(seed,key)`. Serialize the project seed, definition seed and slot key unambiguously, hash to a uint32 and use one fixed PCG permutation in the evaluator. Convert to [0,1) by division by 2³². For continuous noise, interpolate seeded neighboring lattice values with smoothstep. No wall clock, rank-based randomness for a keyed member or device-dependent shader hash. Reject nonfinite math with the failing owner, member and time.

## 3. Author a new mechanism

This tool produces ordinary editable text and a proximity response without introducing a style-specific operation. The supplied positions are a keyed list in canvas pixels. The labels stay where the agent put them. Lifting a nearby one does not move the input to its own distance function.

```cue
add_tool lift@1(hand:Track, words:Map<String,8>, points:Map<Vec2Px,8>, reach:Px, amount:Px) {
  tags = compose.text(each(words), pos=each(points), width=180px, font="display")
  influence = field(tags, 1 - smoothstep(0px, reach, distance(p, hand.xy)))
  response = property_relationship(tags.pos.y, -amount * influence, mode="add")
}
```

```cue
take = footage("desk")
finger = track_person(take, part="right_index", seed=[.47,.39], ref=take.start + 3s)
wave = use(lift@1, hand=finger, words={a:"Cost",b:"Time",c:"Risk"},
           points={a:[220px,860px],b:[540px,860px],c:[860px,860px]},
           reach=330px, amount=64px)
```

```cue
change: wave.amount = 96px
change: wave.tags.b.fill = "#ED9A35"
```

Restrict the take to supported intervals for this fingertip exercise. A missing fingertip is an honest failure, never inferred from a wrist. The direct edit above belongs to `wave/tags/b`, while the reusable argument is `wave.args.amount` internally. `change: wave.tags.b.fill = inherit()` clears just that override. A new instance can declare different words, positions, cardinality and amount.

## 4. Compile and revise

1. Parse `add_tool name@version(typed parameters) { … }` with the core parser. Parameter types are the existing value and node types, including `Px, Vec2Px, Duration, Scalar, Color, Asset, Track, Subject, Collection` and bounded keyed `Map<Type,max>`. Optional defaults are typed constants. The body admits bindings, coupled drives and `use` of exact earlier versions. Reject nested definitions, arbitrary writes, ambient captures and `change:` inside definitions.
2. Type-check before instantiation. Declare every external graph input as a parameter. Resolve static font and asset aliases in the caller's pinned manifest. Compute worst-case generated cardinality before allocating. `each` is compile-time expansion. No recursion, back edges, unrestricted loops, mutable closures, raw shaders, network, filesystem or arbitrary runtime evaluation.
3. Store a digest of signature, typed body and pinned dependency versions. Identical redeclaration is idempotent. Changed code at the same version is an error. Instantiate local nodes under `instance/localID/slot` with provenance including source spans. Expose all named parameters and local bindings. Reject name collisions. Keep input references linked. An edit to a number updates only dependent values. Structural edits reconcile the affected keyed members, retaining overrides and reporting dangling edges.
4. Require explicit migration via `change: wave.version = lift@2`. Compare parameter and emitted member schemas. Keep matching identities and overrides. Return incompatible IDs and required rebindings atomically. Never upgrade an existing instance because a new definition exists. Saving, reopening and rendering must not require the original authoring text or executing code outside the evaluator.
5. Enforce 256 expression nodes, depth 24, 16 external property samples and 2,048 scalar operations per member per sample. Limit `each` to 128 slots, tool nesting to 8 and generated closure to 2,048 nodes per instance including children. Charge nested evaluations and member counts before expansion. Reject excessive input with the measured cost, limit and exact span. No silent truncation or fallback rendering.

Gate J requires a second new mechanism with different inputs and geometry. Reuse one definition on another take, change shared inputs, reorder slots, remove a referenced slot, migrate a definition and reload. A custom tool must remain inspectable down to the channel or primitive that produced the final picture.
