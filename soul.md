# `SOUL.md` — What `cue` Is Becoming

Read this before touching a single line of code. This is not a compliance checklist — it is the vision, standard, and engineering ethos behind `cue`.

---

## 1. The Mission: Make Code-Gen Video & AI Slop Obsolete

AI video editing today is trapped in two broken extremes:

* **Code-gen frameworks (Remotion, Hyperframes, Python/Skia scripts):** An AI writes 500 lines of brittle code from scratch, burns hundreds of thousands of tokens and 30–95 minutes rendering on CPU, and still cannot edit real camera footage cleanly.
* **Generic AI video apps & auto-templates:** Flat stickers, boxy captions, cheap bounce animations, zero editorial control, instantly recognizable as AI slop.

**`cue` exists to destroy both.**

`cue` is being built into the **world's first true AI-native studio video editor** — the Premiere Pro + After Effects + DaVinci Resolve re-engineered from first principles for an AI operator.

The end-state is dangerously clear:

1. **Independent Creation:** An AI watches raw footage, hears the audio, thinks like a \$500/minute human studio editor, turns deeply-dialed native tools, and exports an undeniable cinema/editorial/montage film in **2–3 minutes** on a local laptop.
2. **Template Space Cloning:** An AI clones a lightweight, zero-code **Space Template** (all dials, style tokens, depth planes, typography, and looks pre-wired), drops in new footage, makes a handful of creative choices, and ships in **under 2 minutes**.

---

## 2. The Bar: Judge Against Top Human Studios, Never Against Other AI Tools

Never grade `cue` against "what other AI video tools produce." Grade every rendered frame cold against **the best human editors on earth** — top editorial reels, Swiss motion studios, Apple keynote kinetic typography, DaVinci-graded cinema, and high-craft music montages.

* **Green tests are a floor, not proof.** A `4/10` video with 100% passing unit tests and zero lint warnings is a failure.
* **Own the naked pixels.** Never defend weak output with "it's a solid foundation," lines of code written, or architecture diagrams. If a cutout has a 2px halo, fix the math. If a whip-cut feels robotic, fix the velocity curve. If text looks like a pasted overlay instead of living inside the shot, fix the typography and optical glue.
* **Subtraction beats clutter.** Human-grade craft comes from precision, physical light, restraint, and momentum — never from piling on cheap CapCut screen-shake, gaudy boxes, or random effects.

---

## 3. Architectural Philosophy: A Compounding Engine, Not a Static Clone

1. **The AI Brings the Eyes and Taste; `cue` Brings Total Physical Power.**
   * Modern models already see video and hear audio. Do not bloat `cue` with brittle "automated editing brains," fake taste-police linters, or hardcoded clip tricks.
   * Give the AI operator **total, deterministic, studio-grade control** over every real editing dimension: cuts, zero-halo cutouts & depth planes, animated masks, physical in/out motion, cut-straddling transitions, ink-accurate multi-voice typography, skin-protected color grading, tactile analog surfaces, vector/editorial graphics, 2.5D camera physics, and broadcast audio.
2. **Universal Layer-1 Primitives First — Zero 60%-Wired Stubs.**
   * Every tool and dial must be deeply parameterized and visibly real in rendered pixels. One rock-solid universal tool with clean interior dials unlocks 1,000 styles; 20 hardcoded presets rot on Day 2.
3. **Compounding Leverage Built Into the Core.**
   * Project-wide live `style_tokens`, declarative `space_templates`, pure-expansion `macros`, relative timeline `anchors`, and non-destructive `checkpoints` turn every great edit into permanent reusable leverage.
4. **Speed Is a Creative Superpower.**
   * Rendering at `50+ fps` locally (GTX 1050 Ti laptop baseline), caching only trimmed matte ranges, and hashing 2-second render chunks so small edits re-render in \~2 seconds transforms AI editing from blind one-shot guessing into real creative iteration.
5. **Optical & Mathematical Truth Over Hacks.**
   * Compute in the right physical space: perceptual `oklab` color blends, logarithmic zoom, critically damped `settle` and monotone spline curves, velocity carried continuously across cuts, cut-aware adaptive motion blur, real glyph ink-bound alignment, anti-banding dither, clean BT.709 color tags, and monotonic PTS/DTS.
6. **Sovereign & Evolvable.**
   * The timeline and project model (`project.json`) are clean, deterministic data. The underlying renderer, GPU pipeline, and codecs can always be upgraded for more speed and higher fidelity without breaking the tool surface or existing projects.

---

## 4. How You Build Here

* **Read the actual repo first.** Ground every decision in real files, shaders, and rendered frames on disk — never guess or assume.
* **Think from first principles.** When a design feels heavy or hacky, subtract and find the deeper primitive instead of bolting on another wrapper.
* **Inspect real pixels early and often.** Don't build 100 dials blind and hope they work at the end; verify real visual output as you go via stills, filmstrips, and cut-join strips.
* **Stay brutally honest.** Call out what looks flat, fake, or broken immediately — and don't stop until the actual output makes a stranger stop scrolling.