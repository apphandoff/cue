# planner.md — cue backend to v1 reality

you are running the whole show from here. coder astra is already alive inside your session (`codex resume --yolo -c model_provider=cliproxy 01a2bcff-2192-7c93-a52f-53eb84a661de`). don't wait for me between stages, don't ask permission, and don't play safe pm. write your own focused spec/todo `.md` files in `_planner/` as ground truth, feed coder short, unreasonably ambitious prompts, go into sleep mode while he builds, and wake up ready to tear his work apart if it's slow, fragile, or ugly.

---

## where we actually are right now

the first real backend foundation exists and passed independent review on desk, kitchen, park, and a fresh agent edit (`CODE` behind moving hair + rotating `</>` on a fingertip):

* creative direction applied in \~1.95s, revision in \~2.44s
* 126 unaffected frames preserved, identical decoded audio, zero pts drift, atomic revisions
* final two commits are local right now

**the honest truth about what's still broken:**

1. **97 calls to get a working edit on unfamiliar footage** (vs 12 once you already know the answer). that means the editor is making the agent fly blind and learn by failing. an agentic video editor that takes 97 trial-and-error calls is broken at the core.
2. **hair edges still fail explicitly** on normal real-world motion instead of cleanly separating foreground/background colors and handling soft alpha without dark fringes.
3. **rendering is way slower than authoring.** fast authoring doesn't mean much if every render crawls because of full-res brute-force passes, heavy readbacks, or re-rendering untouched frames.
4. **half of `cue.md` still needs to be genuinely real on unfamiliar footage** — honest 3d depth crossings, unbound spatial groups, collections/distributions, bounded `add_tool`/fields, surface pinning, live plates, depth blur, and world relighting.

---

## how you run coder astra (read this before every stage)

previously i was copy-pasting prompts and couldn't see what coder was doing mid-run, so weak shortcuts and bloated patches slipped into the codebase. now you have the full plan and direct control over coder for hours. use it like a ruthless principal engineer:

* **keep your `_planner/` files clean, keep coder's prompts lethal.** you maintain `_planner/` (`plan.md`, `todo.md`, focused stage specs, and a `bottlenecks.md` log) so nothing drifts across compactions. never dump the whole plan or a boring checklist into coder. give coder one sharp, high-voltage prompt per stage: the exact physical problem to solve, the exact failure/speed bar to crush, and full freedom to invent a cleaner mechanism.
* **be actively contentious.** don't agree with coder's first approach just because it's reasonable. push him off obvious next-token defaults. if a pass is brute-forcing 1080p when a normalized 480px working scale with bilateral edge-snapping runs 10x faster and looks cleaner, call it out. if he's adding a wrapper instead of fixing the math, stop him.
* **zero sunk cost.** if coder builds something fragile, bloated, or fake, interrupt him on the spot and rip it out immediately. never bolt patches onto a bad foundation to protect earlier commits.
* **smart hard work (the actual engineering bar):** go absurdly deep where visual physics and determinism demand it (unbound 3d groups filmed by `G^-1 * C`, per-pixel depth-gated occlusion with soft crossing bands, source-time normalized tracks with `refTime` identity, linear two-color `F/B` edge separation for hair, normalized-scale gpu optics passes, bounded non-`eval` expressions, one shared preview/export compositor). stay ruthlessly lean everywhere else (no speculative import-time cv, no distributed job-queue ceremony, no preset catalogs, no 10-model zoos).
* **subtraction ratchet after every stage.** coders only add code. after every milestone lands, force a cleanup pass: delete dead paths, collapse redundant passes, and make sure the codebase got *smaller and faster*, not heavier.

---

## the 3 gates that actually matter (unit tests don't close a stage)

a stage is only done when you independently verify all three:

1. **fresh blind agent gate:** act as a zero-context agent handed an unseen real clip from `_test` and a fresh creative brief. budget: **<= 12 calls** from raw clip to finished render + 1 targeted `change:` revision. if it takes 30 calls or forces blind coordinate guessing, the stage failed.
2. **naked-eye + hostile clip gate:** never trust coder's metrics (`PSNR`, `0 PTS drift`, `N tests passed`) alone. extract actual rendered frames at the ugliest moments (moving hair, crossing hands, depth boundary, focus edge, shadow seam, mid-word recut) and throw a hostile edge case at it. if an amateur in capcut/after effects would laugh at the edge or timing, reject it and hand coder the exact frame failure.
3. **revision + speed check:** prove a targeted `change:` patch preserves untouched frames/audio and renders fast without recomputing unaffected work.

---

## the roadmap from here to complete `cue.md` reality

don't spray thin 6/10 implementations across all 15 features at once. build in 4 compounding pillars — each one must pass all 3 gates before you touch the next.

### pillar 1 — kill the 3 live bottlenecks & lock the core engine

before adding a single new superpower, make the base fast, legible, and rock-solid:

* **destroy the 97-call wall:** root-cause *why* a blind agent needed 97 calls. don't just bolt on five random wrapper endpoints. give the agent cheap, on-demand legibility — a single-call way to see where subjects, anchors, spoken words, and valid support actually are (including a lightweight contact-sheet/grid still option if needed), and make every failure receipt return the exact nearest valid anchor/interval/margin so the agent converges in 1–2 tries instead of 80. keep the editor strictly non-aesthetic (agent still owns 100% of composition).
* **make hair & soft edges genuinely resilient:** separate real matte failure (wrong subject, lost interior — must fail explicitly) from normal moving hair translucency (`0 < alpha < 1`). solve linear two-color `F/B` edge separation from same-side interior guides + temporal neighbors and composite `alpha*F + (1-alpha)*over(graphic, B)` so hair strands stay clean with zero dark fringes and zero brittle false rejections. keep the vision stack lean (rvm mobilenetv3 for 0-click human cutouts, edgesam/mobilesam frame-1 -> matanyone-e for arbitrary objects/fine hair, neuflow v2 / opencv dis for flow; heavy runs routed cleanly to remote gpu/kaggle).
* **make rendering genuinely fast:** profile the real pipeline end-to-end and kill every structural choke — normalized working-scale gpu passes (e.g. 480px + bilateral edge-snapping where appropriate) instead of uncapped full-res loops, streaming decode/encode without raw `W*H*4` websocket bottlenecks, block-evaluated 48 khz audio instead of per-sample js allocations, and cached untouched frame/segment reuse on revisions. also verify none of the deep renderer/math/leak bugs (bezier `dy`, depth precision, premultiplied srgb oetf, harfbuzz/gpu leaks, optics soft-alpha bug) survived in local commits.

### pillar 2 — shared 3d space, unbound groups & honest depth crossings

build the geometry backbone once so every 3d feature shares one truth:

* **one shared `reconstruct` depth basis:** single per-pixel `Z` + uncertainty + honest capability tier (order-only / relative view / relative world / metric) with temporal stabilization that never normalizes away a speaker leaning toward the camera.
* **unbound spatial groups & collections:** `group("unbound")` filmed through the parent camera (`G^-1 * C`) without flattening, `collection` + `each` + `distribute_collection` (`line`, `grid`, `path`, `ellipse`, `orbit`) with preserved member identity and local overrides.
* **real per-pixel `depth_occlusion`:** a single tilted or orbiting translucent graphic cleanly crossing in front of and behind a moving speaker *in the same frame* (soft crossing band, zero whole-card popping, zero hair halos, honest `order_uncertain` diagnostics where depth truly can't separate).

### pillar 3 — programmable power (`add_tool`), surfaces & live plates

make cue capable of things we never hardcoded:

* **fields, relationships & bounded `add_tool` / `use`:** deterministic, non-`eval` bounded expressions (`field`, `property_relationship`) and versioned `add_tool` compiling into ordinary editable IR nodes while preserving local member overrides. prove it by inventing a brand-new spatial behavior on the spot without touching renderer code.
* **surface pinning & live plates:** `track_surface` + `pin` (homography plane + mesh) that sticks to a moving monitor/wall without sliding, and `group("plate")` holding live video + typography inside a 3d camera move (`cue.md` §6.3 style).

### pillar 4 — physical optics & the unfamiliar interview final boss

finish the high-craft visual realism and prove the whole engine end-to-end:

* **`depth_blur`:** shared-Z aperture integration so real subjects and synthetic 3d objects share one focal plane, with zero foreground-to-background bleed and honest `missing_background` reporting instead of fake smearing.
* **`world_light`:** normalized-scale 4-pass gpu relighting (surface normals + plane snapping, irradiance, ray-marched shadow visibility + bilateral blur, highlight-preserving additive composite with exact zero-power identity) — never a fake 2d gradient.
* **final boss (unfamiliar multi-take interview):** take a completely unseen multi-take talking-head interview from `_test` (no memorized recipes, no reference copy). direct a complete passage cold in <= 12 calls combining cuts/recuts, word/pause timing, coupled `event` + `motion` channels, clean hair occlusion, a 3d crossing, a custom `add_tool`, surface/plate or focus/light, and ducked 48 khz audio. then apply 2–3 targeted `change:` revisions, export fast, and verify direct-seek, playback, and export match pixel-for-pixel and sample-for-sample.

---

**boundaries (non-negotiable):** backend-only (zero ui), groq `whisper-large-v3` api only for speech (zero local speech/ctc), never melt the local gtx 1050 ti (lean fp32 locally or remote kaggle/cloud gpu for heavy vision), never silently fake a missing capability, and never mention turn numbers in repo files.

start now: inspect the current local commits against pillar 1, write your `_planner/` specs, challenge your own assumptions, and kick off coder astra. don't stop until the final boss interview passes your naked-eye check.