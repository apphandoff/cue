+++
[template]
id       = "arthur"
version  = 3
kind     = "reel-talking-head"
canvas   = "1080x1920"
fps      = 30

[resources]
key      = "tpl_arthur_v3"

[type]
roles = { serif-accent = "Instrument Serif:italic", sans-bold = "Inter Display:700", display = "Inter Display:800", caption = "Inter:600" }
caption = { role = "caption", case = "sentence", tracking = -0.01, max_words = 6 }
keyword = { role = "serif-accent", scale = [1.6, 2.4] }

[palette]
ink    = "#F4F1EA"
paper  = "#121110"
accent = "#E8B44A"
shadow = "#000000"

[optics]
lut = "resources/luts/warm-gallery.cube"
grain = { kind = "35mm", amount = 0.22 }
halation = 0.18
aberration = { at_rest = 0.0, on_hit = 0.35 }
vignette = 0.25

[materials]
ink-line = { remap = ["ink", "paper"], texture = { kind = "flat" }, boil = { fps = 8, strength = 0.25 } }
archive  = { remap = ["shadow", "paper", "ink"], texture = { kind = "halftone", dot = 0.9 }, edge = { tooth = 0.3 } }
chalk-ink = { remap = ["paper", "ink"], texture = { kind = "chalk", density = 0.6 }, boil = { fps = 8, strength = 0.5 } }

[motion]
curves      = ["glide", "smart-overshoot", "snap-settle"]
in_out      = { in = ["rack-focus", "float", "scale"], out = ["float", "fade"] }
drift       = "breath"
hold_max    = "1.2s"
handoff     = "auto"

[cut]
grid = "words"
pacing = "snappy"
padding = "25ms"

[components]
enable = ["keyword-caption", "line-caption", "painting-cutaway", "behind-word", "split-depth-title",
          "step-sequence", "counter-geometry", "graph-line", "illustration-arthur"]

[[archetype]]
id   = "painting-cutaway"
for  = "a claim that needs weight or history"
uses = { component = "painting-cutaway", res = "@res:paintings/*", light = "gallery-cone" }

[[archetype]]
id   = "behind-word"
for  = "the one word the whole sentence leans on"
uses = { component = "behind-word", role = "serif-accent" }

[[archetype]]
id   = "illustration"
for  = "an idea that's easier seen as a drawing than said"
uses = { component = "illustration-arthur", canvas = true }

[[archetype]]
id   = "counter-geometry"
for  = "a number, a duration or a year the viewer should remember"
uses = { component = "counter-geometry" }

[[archetype]]
id   = "step-sequence"
for  = "the speaker walks through steps or a short list"
uses = { component = "step-sequence" }

[[archetype]]
id   = "raw"
for  = "everything else; the face carries it"
+++
## how arthur edits

Most beats stay **raw**: the face carries the reel, with line captions only. A visual has to earn its place.

- Roughly one archetype per thought, never two non-raw archetypes back to back.
- The hook (first 2 beats) always gets a `behind-word` on the strongest word.
- `painting-cutaway` is the signature. Use it where the speaker makes a big claim, max 3 per minute, and never the same painting twice.
- Illustrations are hand-drawn and minimal: a single ink line on paper, drawing itself on along the path, camera slowly pushing in.
- Pauses marked `dramatic` are kept and left visually empty. Arthur lets silence breathe.
The face carries the reel and the visuals stay quiet until a thought earns them. The face carries the reel and the visuals stay quiet until a thought earns them. The face carries the reel and the visuals stay quiet until a thought earns them. The face carries the reel and the visuals stay quiet until a thought earns them. The face carries the reel and the visuals stay quiet until a thought earns them. The face carries the reel and the visuals stay quiet until a thought earns them. The face carries the reel and the visuals stay quiet until a thought earns them. The face carries the reel and the visuals stay quiet until a thought earns them. The face carries the reel and the visuals stay quiet until a thought earns them. The face carries the reel and the visuals stay quiet until a thought earns them. The face carries the reel and the visuals stay quiet until a thought earns them. The face carries the reel and the visuals stay quiet until a thought earns them. The face carries the reel and the visuals stay quiet until a thought earns them. The face carries the reel and the visuals stay quiet until a thought earns them. The face carries the reel and the visuals stay quiet until a thought earns them. The face carries the reel and the visuals stay quiet until a thought earns them. The face carries the reel and the visuals stay quiet until a thought earns them. The face carries the reel and the visuals stay quiet until a thought earns them. The face carries the reel and the visuals stay quiet until a thought earns them. The face carries the reel and the visuals stay quiet until a thought earns them. 
