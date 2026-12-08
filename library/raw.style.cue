+++
# The style of @raw spaces (04 §3): no judgment, every library component, every curve.
# Its roles, palette and materials are the neutral defaults components fall back to.
[template]
id       = "raw"
version  = 1
kind     = "reel-talking-head"
canvas   = "1080x1920"
fps      = 30

[resources]
key      = "global"

[type]
roles = { display = "Inter Display:800", caption = "Inter:600", serif-accent = "Instrument Serif:italic", sans-bold = "Inter Display:700", mono = "JetBrains Mono:500", serif-expressive = "Instrument Serif:italic", sans-structure = "Inter Display:800", mono-artifact = "JetBrains Mono:500" }
caption = { role = "caption", case = "sentence", tracking = 0.0, max_words = 6 }
keyword = { role = "serif-accent", scale = [1.4, 2.2] }

[palette]
ink      = "#F5F3EE"
paper    = "#111111"
accent   = "#F2B33D"
accent-2 = "#3D7BF2"
shadow   = "#000000"

[optics]
grain = { kind = "35mm", amount = 0.12 }
halation = 0.1
aberration = { at_rest = 0.0, on_hit = 0.2 }
vignette = 0.15

[materials]
flat      = { remap = ["paper", "ink"], texture = { kind = "flat" } }
line-ink  = { remap = ["ink", "paper"], texture = { kind = "flat" }, boil = { fps = 8, strength = 0.25 } }
chalk-ink = { remap = ["paper", "ink"], texture = { kind = "chalk", density = 0.6 }, boil = { fps = 8, strength = 0.5 } }
riso      = { remap = ["ink", "accent", "paper"], texture = { kind = "riso", density = 0.7, dot = 1.2 }, misregister = 0.002, edge = { tooth = 0.4, bleed = 0.15 } }
halftone  = { remap = ["shadow", "paper", "ink"], texture = { kind = "halftone", dot = 0.9, angle = 45.0 } }
stipple   = { remap = ["accent-2", "paper"], texture = { kind = "stipple", density = 0.7, dot = 1.2 }, boil = { fps = 6, strength = 0.3 } }

[motion]
curves   = ["glide", "signature", "snap-settle", "smart-overshoot", "molten", "swing", "domino", "elastic-letters", "counter-sweep", "depth"]
in_out   = { in = ["rack-focus", "float", "scale", "slam", "tilt-settle", "rise", "type-on", "draw-on"], out = ["float", "fade", "rack-focus", "sink", "scale"] }
drift    = "breath"
hold_max = "1.2s"
handoff  = "auto"

[cut]
grid = "words"
pacing = "natural"
padding = "25ms"

[components]
enable = []
+++
