+++
[template]
id       = "moving-captions"
version  = 1
kind     = "reel-talking-head"
canvas   = "1080x1920"
fps      = 30

[resources]
key      = "tpl_moving_captions_v1"

[type]
roles = { display = "Inter Display:900", condensed = "Noto Sans Condensed:900", sans-bold = "Inter Display:800", serif-italic = "Instrument Serif:italic", script = "Caveat:700", tall-display = "League Gothic:400", luxury-script = "Allura:400", caption = "Inter:700" }
caption = { role = "caption", case = "upper", tracking = -0.02, max_words = 4 }
keyword = { role = "display", scale = [1.6, 3.2] }

[palette]
ink    = "#F7F5F0"
accent = "#E62E2D"
gold   = "#F5B841"
blue   = "#3B82F6"
muted  = "#C8C3BA"
dark   = "#111113"
shadow = "#000000"
paper  = "#111113"
cream  = "#F2EDE3"

[optics]
grain = { kind = "35mm", amount = 0.10 }
halation = 0.0
bloom = 0.85
bloom_threshold = 0.95
light_wrap = 0.55
aberration = { at_rest = 0.0, on_hit = 0.25 }
vignette = 0.08

[motion]
curves      = ["expo-out", "expo-in", "expo-in-out", "snap-settle", "smart-overshoot", "glide", "depth"]
in_out      = { in = ["blur-pop", "rack-focus", "slam", "scale", "rise", "float"], out = ["fade", "rack-focus", "scale", "float", "blur-pop", "scale-drop", "peel", "fade-blur"] }
drift       = "breath"
hold_max    = "1.6s"
handoff     = "auto"

[cut]
grid = "words"
pacing = "snappy"
padding = "25ms"

[components]
enable = ["keyword-caption", "behind-glow"]

[[archetype]]
id   = "hero-behind"
for  = "the hook or the one word a sentence leans on, huge behind the speaker"

[[archetype]]
id   = "mixed-stack"
for  = "a short phrase set as a tight stack of mixed weights, sizes and an italic accent"

[[archetype]]
id   = "depth-3d"
for  = "a phrase that should feel spatial: words at several depths, the plate far behind"

[[archetype]]
id   = "word-flash"
for  = "a fast run of single words, one per syllable or beat"

[[archetype]]
id   = "detail-cutouts"
for  = "a beat about the eyes, mouth or hands; borderless live crops float beside the face"

[[archetype]]
id   = "impact-cut"
for  = "a turn or punchline: black-and-white grain, zoom blur or a bloom flash"

[[archetype]]
id   = "breathe"
for  = "everything else; the face carries it with one quiet caption"

[[archetype]]
id   = "hero-behind-bloom"
for  = "the hook: one tall-display word huge behind the head, glowing and wrapping light onto the hair"

[[archetype]]
id   = "card-cascade"
for  = "a list or a proof beat: rounded glass-rim cards deal in a curved cascade into the open column, then peel out"

[[archetype]]
id   = "body-wrap-arc"
for  = "a short phrase that hugs the speaker: the smallest run bends round the shoulders"

[[archetype]]
id   = "editorial-selection"
for  = "the one word to point at: a hairline selection frame draws on round it, with hand-drawn marks"

[[archetype]]
id   = "depth-3d-extrude"
for  = "a word that should feel solid: a depth-shaded extrude, lit face and shaded walls"

[[archetype]]
id   = "silhouette-redact"
for  = "a reveal: black-and-white grain, a glowing silhouette rim, words uncovered as ink-tight bars slide off"

[[archetype]]
id   = "kinetic-graphic-card"
for  = "a section card: a paper card whips in over the footage, bold type sets on it, then it punches out"

[[archetype]]
id   = "object-orbit"
for  = "a mantra or a loop: a ring of type circles the speaker's head, the far side dimmed and soft"
+++
## how moving captions edits

Type is the camera here. Every phrase lands with a blur-pop and settles on an expo curve; nothing slides linearly.

- The hook gets **hero-behind**: one word, huge, behind the head, glowing white or crimson.
- Alternate **mixed-stack** and **depth-3d** through the body, with **breathe** beats between so the face can rest.
- **word-flash** only for fast lists or counted runs, never twice in a row.
- **detail-cutouts** when the speaker gestures or the words are about looking or saying.
- One **impact-cut** per reel, on the turn.
- Crimson marks the single word that matters in a beat. Everything else is warm white.
