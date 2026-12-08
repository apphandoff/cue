# cue interview answers

Exported 2026-12-07T19:21:25.233Z

## 1. What is the atomic unit of the one style file?
_The style file_

**Pick:** none

**My answer:**

actually.. as i have seen from how simple the arthur or any other editing style is.. they are actually very stupidly simple and we don't need this much complications for it. i have seen you (yes, you are the same model which written the specs and the skill file itself but in another folders for all editx skill) and you always add these
a) triggers and b) storing such things in same way c) literal reels in the template(stupid idea)

you always end up creating the video edits which PERFECTLY FOLLOW ALL 3 END RESULTS.
when i was irritated from the editx skills,, i wasn't saying "oh gawd, the model failed these 2 checks and didn't did Y from X"

if it was the case i will be asking to improve the skills to make model strictly follow the instructions. but i am not, cause the slop it created passed every test and the edited video is PERFECT according to the model who edited the video with the skill.

i seriously hate these options cause all make me remember of those slops u are addicted to creating.. you are literally overenginnering the thing.

let's make it simplest:(break it down to first priciples)

to edit videos like humans in any of these styles we just need to have two things-
the models struggle with two things when editing videos. what to put and how to put the things on the video edit, it’s the problem with remotion that it gives the model freedom for both and it end ups creating pure slop and professional slop if we give it a skill file like `-editx` too.

1. what to put at each place ; it’s rarest ability to master from the reference videos.. it simply means creative ability to decide at what being said what should be shown. for each `@template` it’s diffrent - what ui,artifact or any other element from the specific resources to use → after deciding the model should create a simple storyboard file of what he plans to do for the frames (the what) in the space (like models create a plan/todo list before working on a codebase or feature implementation)

btw, off-topic but i want to have these two modes in video editing harness
i) manual: the model in harness should have features to output ui (Like https://www.openui.com/ ) to ask me questions on what to put at what frame with options(like u are doing) to let me decide. 
ii) auto: the model uses it’s own creativity + that one file to decide and create all videos by himself

2. how to put those things ; even if good creativity the model gets the right things to place at diffrent places but fucks up when actually creating the things. 

that’s why we are creating our own engine 😂, cause i know it’s not possible with these stupid frameworks of remotion and shit to make it this easy to animate and put the things.

the template is our own, engine is our own, harness is our own. we don’t give a fuck about anything else 💀🗿

we don’t have to magically master all video editing and beat humans etc. at first principles we must be able to decide what to do [the good decisions] → then implement those good decisions

our engine should make the friction of implementation to near zero by giving models all settings(like the tools) for a [component] to just change them like dial or something

---

if we really go deep into what exactly → these videos have 
i) captions; only need two font pairing(all common fonts already in the harness, if video needs someother even then they load quickly in the space for the video style itself)in-out animations(can be easily copied from the video itself), colours(so dumb, just a selector), placing(easily revered from reference videos)… 
ii) artifacts; the style specific artifacts are a little hard and effort putting.. i am thinking of having a feature of `canvas` in the spaces with instructions to make it piece of cake for model to create the style specific illustrations & animate them with prebuilt tools → and import them as [whatever our cool language or framework our `canvas x engine` will work on] → to the video directly and check + place it accordingly. i have attached one very short clip of such illustration in arthur (from the original human edited video)
iii) sfx ; easy shit. i have seen many videos and have realized each editing style just needs 3-4 sfx or 5-6 max for any video style + one compact section in settings section of when to use what
iv) b-roll/other resources: already in the `/resources` folder (like paintings etc.) cause we don’t need 100s of these. and if we do need them then i am planning to create a custom data base of the resource + one liner description of it to use when. this database will be only accisible to our harness video the resources. each template will have a `key` when cloned into space and database will give access to all resources in the key with embeddings. the model will get access to all resources and can quickly import those which he wants to have using the resources key. the model doesn’t need to know the template style’s key, it should already get connected to the database’s specific project as soon as it’s cloned. GENIUS!!
v) graphics: the graph and other things, instead of a saparate thing. this should be a `canvas`'s feature to create a graph(for example we have to create a rising graph, the line should follow the ‘path’ with glow and camera above it, as soon as the graph reaches the end we zoom out. yup, the canvas should be able to create this pretty easily with all functions) .. 
vi) i don’t think anything anything else is left much imp, u can add but i don;t think of it’s need 🥱… see how easy it was and u were overcomplicating it. btw, also update the skill from all these new info u got about me to help u better understand me and think like me when i tell u to do so

btw intresting thing(this idea is just a small proposal so i want u to compare between this and a saparate file for instructions instead of blending everything into settings. but i also don’t want too many shitty files in a template. so act accordingly) - the `settings.[whatever]` should do two jobs of first telling engine to setup the space with all resources and customs + second that it should have some sections of instructions.. when model call the template clonning, the model’s context should automatically get those sections(eg: the what sfx to use where things too)

we do not need to give 100s of tools like after effects for the kind of videos we create. we don’t even need them in any way. we must just have some basic onces(camera movement, animations(["position", "rotation", "tilt", "scale", "opacity", "size", "follow path", "wiggle"] with curves and settings) etc.) for all videos and other should be decided by the `@template` on what features to have for the specific style’s space

[btw, the animations are of two types: the usual ones(to be put anywhere) and the `in-out` (presets = ["Fade", "Slide", "Float", "Scale", "Wipe", "Rack Focus"]) ones 

no, these aren’t complex things to do actually. there aren’t many tools needed for even v2 man.. you might be overcomplicating this shit again if u think so. but when i say tools i mean the ones usable for the model not the base. the base should be ultra strong of the engine but we don’t need these cheap 100s of tools when we can have a very few, specific and effective ones

remember these all the feature avilable in the specific template copied space, the raw space should still be very powerful with all features, the reverser agent who creates the `@template` should know all tools and decide from what video needs by breaking it into parts and analyzing

## 2. Arthur vs Andrew in one sentence. What actually makes them different?
_The style file_

**Pick:** none

**My answer:**

in one sentence: Arthur vs Andrew is C + A - which moments they decide to turn into visuals (vs leave raw) and the specific visual language/kit they reach for when they do.
how the bytes in the style file should split (with everything universal living in the engine):
 * C (editorial judgment - what earns a visual) + visual language/archetypes is the real soul -> knowing which lines stay raw on the speaker, which lines earn a cutaway/graphic/effect, and what kind of visual vocabulary this editor uses (along with their signature motion/transition feel).
 * A (the curated kit in /resources + embeddings DB) is the unmistakable skin -> the 2 font pairings, palette/accent, textures, 3-6 SFX, and style-specific assets/tools. tiny in the style file itself since /resources and the DB hold the actual files.
 * don't turn B (rhythm) into a bloated statistical timing sheet -> remember how we hate static number-chasing (38 cuts/min, 1.4s holds). rhythm in the style file should just be a compact feel/bias (snappy vs letting dramatic beats breathe), while the engine handles universal smooth curves, cutting, and timing physics.
so the engine owns all the universal craft/physics, and the style file stays super dense and focused on editorial judgment + visual language + curated kit 🗿

## 3. How should an sfx know when it is used?
_The style file_

**Pick:** none

**My answer:**

i am also a little confused on this.. the model has understanding and decision but will create slop but engine is brainless and energy&motion curve theories are shit
the best thing that we don't have to `create any music` like earshot(yes, i don't like it now) to be used for sfx.. we just need to have best few sfx to be used everytime, that's the tough part. once we figure out those, we will easily get when to use them.
.. wait a min. let me watch a few videos and get back to u.....
okay. this is way simpler for what we trying to achieve

basically there are 2 places where this happens:
i) the transitions and motion : 2-3 repeated sfx  for the movement or change (like the next frame,  camera motion, in-out for captions or other components etc.)
ii) some artifact is showing something : 3-4 custom sfx
.

.

i think we should just skip this part to the v.1.5.. i will find some creative solution to do this all pretty easily till then.. it isn’t much logical to ruin our energy on it now. no need to think or worry about it.. remove all mentions too, we will do all once we have `the perfect motion graphics` .. that;s what not achieved till now and will give me massive domapine hit.. which will give me testosterone boost to do literally anything and will crush this sound design in perfect way with coolest solution myself 

skipp>>

## 4. What is "professional smoothness", physically?
_Feel_

**Pick:** none

**My answer:**

this is one of the most important questions u could have asked. great!!

the problem with me giving exact solution for this is:

it might be a lot easier or a lot complex then we think. what we need till v3 (universally good at editing videos) is what we don’t have to achieve till v.1.5
the reference videos(all of them) for a specific style follow same smoothness 

but this doesnt; mean we don’t have to add motion tools, we will add all those FUNDAMENTAL tools who have smooth curves and motion to it and quickly check the first version model builds and compare to the style’s human edited video and will be able to find `real root cause` of wheather it’s a `creativity problem or enginnering problem` .. if we don’t know the problem correctly after giving all the fundamental tools we will definately overenginner and stuck into loops like with editx skills.

what if we might discover that one or two scripts or a extra plugin/effect could had solved all of it?
what if we might discover we just needed a para in template files to fix all problems?
what if we could create some `@` tool which make it drastically cool at doing all smoothness?

that’s what i am leaving gap for. but all fundamentals must be hella strong

## 5. A pro editor watches an AI edit. What makes them cringe first?
_Feel_

**Pick:** none

**My answer:**

none of A, B, or C is actually what makes a pro editor cringe in the first 2 seconds 💀

from every real AI edit i've seen vs pro human edits.. AI edits ALREADY tie visuals to the script (so C passes), they aren't "too loud" (B misses the point), and nobody even gets to notice a 2-frame timing offset (A) when frame 1 already screams cheap PowerPoint slop.

what actually makes a pro go "ugh" in 2 seconds flat:

1. **coded / "PowerPoint-HTML" visual craft** -> flat solid highlight pills slapped over the speaker, fake procedural noise textures, generic UI rounded cards and linear progress bars, static PNG cutouts pasted on plain backgrounds, weak typography (bad hierarchy, loose kerning, flat contrast). pro edits feel *tactile and art-directed* (tight editorial serif+sans contrast, real film grain/paper/vignette, layered collage depth). AI edits look like CSS slides glued onto video.
2. **spatial & composition blindness** -> captions overlapping the mic/hands/face, awkward blank holes mid-sentence waiting for a hero word to fade in, text dropped on busy/low-contrast areas instead of breathing cleanly in free screen zones.
3. **dead "slide-deck" motion & pacing** -> graphic frames sitting frozen for 2-4s with a stiff fade or linear crawl, zero easing curves, no continuous camera push/drift or layered momentum, mechanical cuts disconnected from the speaker's vocal cadence.
4. **lazy, literal, recycled visuals** -> every visual technically "cites the words" (a percentage -> generic progress bar, a comparison -> two side-by-side boxes) and recycles the same stock silhouettes/b-roll. passes rule C 100% and still has zero taste or visual continuity.

so here's the real architecture fix (don't repeat the `*-editx` critic-loop trap where slop passes every check):

- **prevent ugly craft at the engine + `@template` + `canvas` level first.** you can't critic-loop your way out of ugly primitives. bake editorial typography/kerning, real tactile textures/grain, non-linear easing curves, continuous camera physics, safe zones, and frame-exact syllable/beat snapping directly into engine defaults so the model literally *can't* emit cheap CSS-looking frames.
- **make the critic catch real visual & structural cringe on actual rendered frames** -> spatial collisions (text over face/mic/subject using our video index matte + free-zone map), contrast/readability fails, dead static frames with zero motion, broken word-layout gaps, repetitive/recycled assets, and off-rhythm cuts.
- btw, timing snap (A) is still super useful, just bake it in as an automatic engine/index primitive instead of pretending it's the main critic. and in manual mode, the user is the taste critic live in the space anyway.

## 6. Where does a great cut actually land?
_Feel_

**Pick:** none

**My answer:**

let's be real about what we're actually editing in v1 @template reels (talking-head / podcast clips):
A (word grid) is the non-negotiable foundation -> deterministic, rock solid, strips dead air + bad takes cleanly without ever chopping a word. this handles 80% of reel cutting out of the box.
add lightweight B (energy + breath) right into the audio index -> pure A alone has one big con: robotic "Descript jump-cut" pacing that kills intentional pauses. detecting voice energy drops + breaths on the waveform is cheap DSP (no heavy model needed), and it lets the engine tell the difference between dead silence (chop it) vs a real dramatic beat/thought finish (let it breathe).
don't build C (motion cuts) as the main cut engine for v1 -> in talking-head reels, people sit at a desk and wave hands mid-sentence. you can't wait for a head turn to cut a 2s silence, and cutting on motion over speech breaks the audio. keep motion tracking in the index for @effects (headlock etc) and save motion match-cuts for b-roll / cinematic edits later.
btw, with A + B in the index, each @template's settings can just expose one simple pacing dial (e.g. tight/snappy jump-cuts vs keeping natural 0.2-0.3s dramatic breaths for storytelling styles). simple, clean, zero overengineering 🗿

## 7. What is the model's main verb?
_Engine & model_

**Pick:** none

**My answer:**

honestly each of A, B, and C solves one real need and breaks another, so i don't want to lock you into one guess.. here's the actual problem the verb/tool surface needs to solve:
in v1.0, the model should barely write raw code. whenever it gets low-level layout/coordinate/CSS-like freedom (pure A), it immediately drifts back into cheap PowerPoint slop.
for @effects and @template reels, it needs the pro-by-construction feel of B (using crafted primitives, looks, slots, and dials so ugly frames are hard to make, and the user can watch it operate the space live).
at the same time, pure C kills creativity - if the engine deterministically picks everything from script annotations, every reel starts looking identical, manual mode tweaks get awkward, and Type 2 motion graphics / canvas scenes won't have the freedom they need to invent real scenes.
underneath, we still want clean edits, diffs, undo, and easy iteration without fighting a messy timeline.
design the main verb / tool surface that nails all four of those without slipping back into raw-code slop or boxing the model into a rigid template-filler. if you think a hybrid or layered model (or something cleaner than A/B/C) works best, push for that.

## 8. Watching the agent work. What should it feel like?
_Engine & model_

**Pick:** none

**My answer:**

kill C completely for now. do BOTH A and B together - they actually merge into one super clean UI (attaching the Hark.com reference screenshot so you see the exact vibe).
how it should feel:
the whole app is that calm, minimal glass-chat layout: floating Chat / Projects pill at the top center, tiny home/search/avatar pills in the corners, one floating input bar at the bottom, and the live animated Cloudscape WebGL sky shader running softly as the full-screen background.
in chat, the agent's work shows up as a compact live card (B) right inside the stream - a clean preview of the space with a floating status pill at the bottom (one-line current/final outcome) and an expand button next to it.
inside that card - and full-size when you click expand - you're watching the live canvas update in real time as the agent edits (A). so it's calm and skimmable in chat by default, and magical live over-the-shoulder preview whenever you want to watch or expand it.
add a Developer Mode toggle in settings. off by default so the UI stays dead simple; when toggled on, it exposes all raw tool calls, payloads, and an expanded view so i can inspect everything the agent is doing under the hood.

## 9. When you tweak something by hand, what happens next?
_Engine & model_

**Pick:** none

**My answer:**

B + a git-style version of C (with a separate layer file, never mutating the main `@template` directly):

1. when the agent finishes and drops the final video card in chat -> hovering the top-right shows two minimal buttons: `expand` and `download`.
2. clicking `expand` opens a full-screen popup card with top-right actions (`edit`, `download`, etc).
3. clicking `edit` unlocks direct manipulation on the preview - i can grab and move anything at any point in the video.
4. every change gets captured live in a right sidebar that pops open, listing all my edits in plain english (like a git commit summary). i can add optional comments on why i changed something (or leave them as-is) and hit `commit`.
5. hitting `commit` sends that report to the agent, which saves it into a separate taste/override layer file instead of touching the main `@template` file directly.
6. whenever that layer file gets big (or whenever i want), i can tell the agent to merge it into the main `@template` with my permission -> it shows a diff review before finalizing (btw, in `Developer Mode` i can approve/finalize all in one go).

zero popup spam, zero accidental template bloat from one-off shot tweaks, and full control over how my taste graduates into the template 🗿

## 10. Without a video-watcher model, what is hardest to see?
_Seeing_

**Pick:** none

**My answer:**

actually we can kill the "no Gemini for now" constraint completely - we don't need to pay for expensive video APIs ourselves.

here's the fix:

1. **sign-in / ACP (Agent Client Protocol) + MCP provider architecture** -> let users connect the AI plans they already pay for (sign-in engines run their own loop and get `cue`'s tools over MCP, plus direct API key support).
   - **Google Antigravity (compulsory on setup)**: default vision/quick model = `gemini 4 hydrogen (low)`.
     - ideal case: Gemini is the main model itself -> native eyes on the video, way less fake-vision work needed.
     - when another model is the main model: Antigravity Gemini acts as the eyes (compulsory for video indexing + quick direct visual queries when the main model needs to actually see a clip/frame).
   - **main model options**: Google Antigravity (Gemini), Codex (Continue with ChatGPT), Claude Code, and DeepSeek API.

2. **for the rare fallback (Gemini down or quota exhausted)**:
   - among A, B, and C, **C (what the person is actually doing - gestures, expressions, holding props)** is the hardest thing to fake with numbers alone, which is exactly why Antigravity Gemini as the primary eyes solves the nastiest problem cleanly.
   - we're already building **A (person matte + free-zone maps)** for `@effects`/headlock and **B (prosody/energy + word grid)** for pacing anyway - so if Gemini is ever unavailable, fall back gracefully to the local index (A + B + lightweight motion/contact-sheet fallback) so `cue` still works cleanly without bricking, and can also switch accounts or resume once Gemini is back.

design the cleanest provider + indexing fallback architecture around this so Gemini handles real visual understanding by default and the local index keeps `cue` rock solid as the backup 🗿

## 11. Beyond transcript, shots and tracks: what does the index capture that nobody else does?
_Seeing_

**Pick:** none

**My answer:**

**C (editability map) is the real moat nobody has, with A (emphasis map) right beside it as a cheap no-brainer.**

here's how i see all three:

1. **A (emphasis map)** is dirt cheap and huge leverage -> knowing vocal stress, pitch jumps, and pauses tells the model *when* a word actually deserves hero size or a hit. definitely include it.
2. **C (editability / visual headroom)** is what separates an editor from a viewer -> it directly kills the worst AI editing habit (slapping captions/cards onto busy, tight, or low-contrast frames until it's clutter). knowing where a frame has clean space to let an effect sing vs where it's crowded and should stay clean or cut away is genuinely unique.
   - one thing to watch out for on C: don't collapse it into just one opaque score like `0.64` where the model has no idea *why*. keep it actionable (what's busy, where the free zones/contrast are, how tight the framing is) so it knows what kind of visual actually fits.
3. **B (gestures & gaze)** -> now that we have Antigravity Gemini in our indexing pipeline (from Q10), we don't need to overbuild brittle pose heuristics for this. Gemini can flag the moments where a gesture, prop, or expression actually matters as an anchor, and we only track heavy motion where `@effects` needs it.

if you see an even cleaner way to unify emphasis + editability + Gemini's visual read into one compact editor-brain layer in the index, go for it 🗿

## 12. Where does creativity come from in scene-for-sentence?
_Motion graphics_

**Pick:** none

**My answer:**

it's A + B + C working together as one creative director system, NOT picking just one - and honestly, clever scene picking alone still produces ugly slop if the engine, asset pipeline, and /reverse aren't built for real 2.5D tactile motion design from the ground up.
so here's the complete end-to-end framework we need in cue for audio-driven motion graphics (engine + asset gen + /reverse + main model loop). if i drop any high-end motion-graphic reference videos into /reverse with zero extra instructions, and then feed fresh audio into the resulting template, the output has to match top-tier After Effects craft frame for frame:
 * the creativity engine (A + B + C combined in a Visual Director Storyboard before generating a single pixel)
 * when audio comes in, auto-index word/syllable stress, pauses, and music beats -> slice narration into tight 1.2-3.0s narrative beats.
 * before generating any asset, the model writes a compact Visual Director Storyboard for the whole piece:
   i) Hero Object Rule (C): lock 1-2 recurring hero objects/motifs for the entire film so every scene puts the exact same hero into a new physical world -> instant film continuity instead of random clips.
   ii) Metaphor Ladder (A): force every abstract sentence at least one rung past boring literal stock clichés into a clever physical scene or prop interaction (e.g. an idea getting rejected = a crumpled document physically dropping into a trash bin in a dark room, not a sad stock face).
   iii) Composable Scene Archetypes (B): every beat picks from physical, tactile scene archetypes (parallax diorama/collage, tactile top-down desk/wall surface, minimal kinetic-type breather, annotated artifact/inspection, multi-frame grid or stacked showcase, graded archival moment, meta-UI payoff) while enforcing rhythm alternation -> high-density visual scenes (1.5-3.0s) alternating with 0.8-1.5s minimal kinetic-type breathers, and never two identical backdrops back-to-back.
   iv) One repeating accent color threads the entire film even when background palettes shift completely from scene to scene.
 * in Manual Mode this storyboard pops up as a quick interactive review so i can swap any metaphor/scene before generation starts; in Auto Mode it executes straight through.
 * true 2.5D motion-design engine (Rust + wgpu) - why frames look filmed/designed instead of flat slides
   almost nothing in elite editorial motion graphics needs AI video generation or heavy 3D modeling. the entire magic is layered 2D cutouts inside a real 2.5D engine:
 * Z-depth scene graph + live virtual camera rig (x, y, z, rx, ry, rz, depth-of-field rack-focus). moving the camera automatically creates real depth parallax across background (0.3x), midground (0.7x), hero (1.0x), and foreground dust/smoke/text (1.2x).
 * real 2.5D lighting & cast-shadow compositor: virtual lights (overhead gallery cone lamps, sweeping spotlights, soft rim glow) that illuminate BOTH the surface plate AND dropped transparent PNG cutouts, plus automatic directional drop shadows so cutouts feel physically seated on walls/desks instead of pasted on.
 * zero-static-frame physics: continuous ambient camera drift/push/tilt/rack-focus on every single beat, spring/overshoot easing curves with directional motion blur (zero robotic linear slides).
 * motivated object-linked transitions: whip-pan with blur, rack-focus blur bridge, flash/exposure dip, scale punch-through into a detail, physical wipes (sliding panels, tape strips), and hard rhythmic jump-cuts snapped to percussion/syllables.
 * unified master optical "glue" shader: runs over the entire composited frame so generated cutouts, archival stills, and crisp engine text fuse into one cohesive film (toggleable per style: 35mm film grain or CRT scanlines, subtle RGB chromatic aberration on fast moves/hits, directional vignette, soft halation/bloom on bright accents, unified black levels/LUT).
 * built-in procedural tactile micro-primitives (engine tools, NEVER image-gen'd)
   half the precision details that make pro motion graphics pop get mangled by image generators. build these as native engine primitives the model can drop cleanly:
 * torn masking-tape labels with custom text
 * glowing magnifying loupe / zoom callout bar with highlight beam
 * live typing cursor + OS-style text selection highlight handles
 * rolling mechanical odometer counter (for years/numbers)
 * animated radar / sonar / signal wave arcs
 * physical picture frame wrappers (wood/gold) with subtle glass sheen
 * drifting dust / smoke / light-leak atmospheric particles
 * stacked 3D extruded UI badges/pills
 * meta-UI payoff elements (clickable cursor, morphing search bar typing a URL)
 * typography as a physical prop (never a subtitle strip)
 * 100% rendered natively by the engine and lit by scene shaders (image gen NEVER renders text).
 * only 1-4 key words per beat, placed in physical relationship to objects (flanking left/right of a hero, inside a torn tape label, typed with live cursor/selection handles, rolling odometers, scattered in 3D depth space, or rapid single-word rhythmic cuts).
 * 3-font editorial role system (expressive italic serif, bold condensed/geometric sans, mono/typewriter) + crisp reveal kit (RGB glitch pop, typewriter + highlight drag, letter slam, blur-to-sharp, tape reveal).
 * layered asset generation pipeline + Hero Continuity Lock (how image gen produces zero slop)
   never generate flat full-frame finished slides (kills parallax, mutates objects across scenes, garbles text). enforce layered generation:
 * canonical Hero Objects are generated ONCE as clean high-res transparent PNG cutouts and locked in the Space Asset Registry (@asset:...) so every scene references the exact same pixel-consistent hero across different worlds.
 * clean, text-free physical surface plates (textured walls, cutting mats, scanline paper, desks, chalkboards, dark grids) are generated separately from movable transparent prop cutouts (hands, tools, archival prints, physical objects) so the engine animates them with real parallax and shadows.
 * every @template carries a locked art-direction prompt wrapper (lighting, editorial/filmic texture, zero glossy plastic AI sheen, consistent color temperature) so assets from parallel calls share one visual DNA.
 * fast automated asset gate checks alpha cutout edges and rejects any accidental baked gibberish text, auto-rerolling bad assets before they ever touch the timeline.
 * what /reverse MUST extract automatically from reference motion-graphic videos
   when i drop reference videos into /reverse with zero extra instructions, Antigravity Gemini + engine analysis must reverse-engineer and pack into one dense @template:
 * optical & material DNA (grain vs scanlines, RGB split intensity, vignette, LUT, lighting rigs, physical surface material palette).
 * scene archetype catalog + allowed procedural micro-primitives + transition signatures.
 * typography & accent grammar (3 font roles, accent color threading rule, text-as-prop reveal behaviors).
 * rhythm & sound grammar (beat duration range, visual-scene <-> kinetic-type breather alternation, compact 6-8 tactile micro-SFX kit like paper slide, shutter click, typewriter tick, lamp/boom hit, soft whoosh, riser, UI click with 1-line usage mapping).
 * storytelling/metaphor style rules + locked image-gen art-direction wrapper.
 * audio sync + Antigravity Gemini Visual Director Review (real eyes closing the loop)
 * snap every motion hit, text pop, and transition 1-2 frames ahead of stressed syllables/beats, layer event-matched tactile micro-SFX, and mix under voice with ducked music bed.
 * render a fast preview -> Antigravity Gemini actually watches the rendered video like an art director to catch real craft failures: dead static frames, pasted-on cutouts (bad alpha edges, missing shadow, lighting mismatch), text colliding with hero objects, consecutive repetitive or boring literal scenes, or sluggish off-beat pacing -> surgical diff fixes on only flagged beats -> deterministic final export.
build the engine, /reverse, and harness around this full loop so any reference motion-graphic style i drop into /reverse reproduces this exact level of physical, cinematic craft from pure audio input 🗿

## 13. How do environments get made?
_Motion graphics_

**Pick:** none

**My answer:**

A + B together, with C strictly for lighting/optical shaders (never fake procedural walls).
here's how they fit cleanly without the cons of any single one:
 * A (2.5D layered planes + light + camera rig) is the engine architecture -> every set runs as stacked Z-depth planes with real parallax, virtual lights, and cast shadows in wgpu. super fast, looks physical.
 * B (generated on demand) is how we get infinite variety -> instead of pre-building 500 sets by hand, image gen creates clean, text-free surface plates and separate transparent props using the template's locked art-direction wrapper (way cleaner than generating a baked busy scene and praying a depth-splitter doesn't leave ugly halo artifacts), and drops them straight into the A rig. plus /resources + our embeddings DB can cache and reuse the best generated plates across projects so we aren't wasting calls regenerating a basic cutting mat or textured wall every time.
 * C (shaders) handles the physics & optical glue, NOT replacing real textures -> pure procedural walls easily slip into cheap synthetic Canva/Perlin-noise slop. keep shaders for what they dominate at: overhead cone lamps, sweeping spotlights, cast shadows, film grain/scanlines, vignette, halation, and simple dark/grid breather backdrops.
that way we get real tactile craft (A), infinite topic variety (B), and living lighting/optical cohesion (C) on the exact same wgpu rig 🗿

## 14. How does the critic score "done"?
_Taste & moat_

**Pick:** none

**My answer:**

kill A completely - statistics are the exact part i hate 💀
here's the real reason *-editx passed 100% of checks while looking like garbage: it treated static surface compliance (exact hex code, exact font, exact cut rate, exact speaker %) as the finish line, when that's literally floor zero. think logically -> if an edit slightly misses a minor surface detail, even a font, BUT has crazy good motion, crisp transitions, and real visual energy.. will i be mad? NO. the reverse (100% stats passed, dead lazy motion) is instant slop.
a big part of why agents output lazy edits isn't missing rules - it's bad reversing + a high-friction environment where the right high-craft move isn't effortless, so the model lacks mental clarity and phones it in.
so "done" should be a clean 3-layer gate that optimizes for feel, motion, and craft (never statistical box-checking):
 * hard fail gate (B) - fast, binary, zero tolerance -> catches objective bugs automatically (text over face/mic, dead static frames, broken word-layout gaps, bad cutout edges/missing shadows, off-beat hits, audio clipping).
 * real-eyes director review (Antigravity Gemini) -> since Gemini can actually watch the rendered draft, it judges like a ruthless editor: are the motions, transitions, pacing, and visual ideas actually alive and exciting, or did the model get lazy and settle for flat, static, literal frames? flags only the weak/lazy beats for surgical diffs (with a tight retry cap).
 * real taste learning (better version of C) -> skip thumbs-up/down rating spam. our git-style edit/commit layer from Q9 already captures my real taste whenever i tweak something and commit it, so the critic checks against both the template's craft bar and my committed taste layer.
build the critic around catching laziness and dead motion/transitions, NOT statistical distance to reference numbers 🗿

## 15. What should /reverse be fed?
_Taste & moat_

**Pick:** none

**My answer:**

A (finished videos only) MUST work at full 10/10 quality as the default - with B and C supported purely as optional power-ups, never required.
here's why:
 * A is the real-world default -> 99% of the time i'm just going to drop 2 to 10 finished reference videos into /reverse with zero extra instructions, and it has to nail the template on its own. now that /reverse has Antigravity Gemini (real video eyes) + full engine analysis tools, inferring the actual craft (motions, transitions, lighting, typography, rhythm, scene archetypes) from finished videos alone should be rock solid.
 * B (optional note) and C (optional raw + edited pair) are nice bonus inputs, never blockers -> if i feel like dropping a quick 1-liner ("ignore the outro CTA, focus on the tactile lighting + transitions") or if i happen to have a raw+edited pair, /reverse can take them and extract even sharper decisions. if i leave them blank, A still delivers top quality.
 * smart clarifying step when needed -> instead of forcing me to pre-write notes every time, /reverse should inspect the uploaded videos first and only ask me if something is genuinely ambiguous (like if i uploaded mixed genres -> ask whether to extract the common core + separate extra features, or split into separate templates).
optimize /reverse to be a beast on finished videos alone first, and treat B/C as optional extra signal 🗿
btw, super smart real-world detail for C: most raw-vs-edited pairs on the internet (reels/pinterest/shorts) aren't two separate files, they're a single Before/After showcase video with both the Raw and My Edit cards playing side-by-side in one frame. make /reverse smart enough to auto-detect these split-screen / dual-card before-after videos, isolate both cards cleanly, and learn the exact editing decisions straight from them without me manually cropping anything.

## 16. The first demo. What makes someone say "holy shit"?
_Taste & moat_

**Pick:** none

**My answer:**

v0.5 = A (with B's live watching naturally baked in), then v1.0 launch = C.
think backwards ruthlessly:
 * A is the non-negotiable v0.5 proof -> if the final output video looks even slightly like AI slop, nobody cares how cool the UI or "watch it think" looks. dropping a raw talking-head clip, watching it come together live inside our calm chat card (B comes almost for free from Q8), and 60 seconds later playing back an @template:arthur reel nobody can tell apart from a pro human edit proves the engine, index, and craft bar actually work.
 * C is the real "holy shit, this shouldn't be possible" v1.0 launch demo -> once A hits human-indistinguishable quality, unlocking /reverse so you drop a handful of videos of any creator (or motion-graphic style) and cue builds the template and edits your clip/audio in that exact style is the moment competitors realize they're cooked.
 * don't build C before A is bulletproof -> /reverse is only as strong as the engine and template format underneath it. nail A to perfection for v0.5, then turn C loose for v1.0.
let's build this thing like monsters 🗿
