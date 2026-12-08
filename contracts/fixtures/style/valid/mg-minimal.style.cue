+++
[template]
id = "minimal"
version = 1
kind = "motion-graphics"
canvas = "1080x1920"
fps = 30

[resources]
key = "tpl_minimal_v1"

[type]
roles = { serif-expressive = "Instrument Serif:italic", sans-structure = "Inter Display:800", mono-artifact = "JetBrains Mono:500" }

[palette]
ink = "#111111"
paper = "#F2EDE4"
accent = "#D6372B"

[materials]
riso-ink = { remap = ["ink", "accent", "paper"], levels = 0, texture = { kind = "stipple", density = 0.7, dot = 1.2 }, misregister = 0.002, edge = { tooth = 0.4, bleed = 0.15 }, boil = { fps = 8, strength = 0.5 } }

[motion]
curves = ["snap-settle", "signature"]
in_out = { in = ["tilt-settle"], out = ["float"] }
drift = "always"
hold_max = "0.8s"

[cut]
grid = "shots"
pacing = "natural"

[components]
enable = ["tape-label", "odometer", "frame-wrap"]

[[archetype]]
id = "type-breather"
for = "a pause between dense scenes"
uses = { component = "odometer" }

[art]
wrapper = "editorial still-life photograph, matte paper, soft directional light from upper left, no text"
negative = "text, watermark, letters, glossy, 3d render"
plate_suffix = "flat even lighting, nothing in the centre"
prop_suffix = "isolated single object, plain light grey background"

[audio]
duck_db = -9.0
lufs = -14.0
+++
## when minimal shows something

Every scene revolves around the hero. Dense scenes alternate with type breathers.
