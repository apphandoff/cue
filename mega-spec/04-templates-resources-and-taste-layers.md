# 04 · templates, resources and taste layers (`cue-harness`, `cue-res`)

A template is one folder with one file that does two jobs: it tells the engine how to build the space, and it tells the model the editorial judgment of the style. Everything else is assets.

## 1. template folder

```
templates/arthur/
  style.cue              the one file (TOML header + markdown body)
  resources/             the curated kit, small on purpose
    fonts/               only if not in the built-in font library
    paintings/  textures/  broll/  props/  parts/   (whatever the style needs; parts/ = rigged part sets, 05 §4)
  refs/                  3–8 short reference moments (≤ 4 s each) used ONLY by critic gate 2 (09), never shown to the main model
  components/            style-specific components made in canvas (optional)
```

`refs/` is not a moment bank for the model to copy. The model never sees it. It exists so the critic can ask "does this feel like that?" comparatively (09).

## 2. `style.cue`: one file, two readers

```
+++
[template]
id       = "arthur"
version  = 3
kind     = "reel-talking-head"          # reel-talking-head | motion-graphics | caption-sfx
canvas   = "1080x1920"
fps      = 30

[resources]
key      = "tpl_arthur_v3"              # Resource DB namespace, auto-connected on clone

[type]
roles = { serif-accent = "Instrument Serif:italic", sans-bold = "Inter Display:700", display = "Inter Display:800", caption = "Inter:600" }
# effects and components only ever name roles; every template maps the shared roles (display, caption, accent…) to its fonts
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

[materials]                # every `part` names one; any matte, plate, prop or shape may (01 §8.1)
ink-line = { remap = ["ink", "paper"], texture = { kind = "flat" }, boil = { fps = 8, strength = 0.25 } }
archive  = { remap = ["shadow", "paper", "ink"], texture = { kind = "halftone", dot = 0.9 }, edge = { tooth = 0.3 } }

[motion]
curves      = ["glide", "smart-overshoot", "snap-settle"]   # the allowed curves; default first
in_out      = { in = ["rack-focus", "float", "scale"], out = ["float", "fade"] }
drift       = "breath"
hold_max    = "1.2s"
handoff     = "auto"

[cut]
grid = "words"
pacing = "snappy"          # snappy | natural | storytelling (breath-keeping, 02 §3)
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
```

### rules for the two halves

| header (TOML, engine reads) | body (markdown, model reads) |
|---|---|
| validated by schema on clone; errors block the clone | injected verbatim into the model's context on clone |
| holds every value: fonts, palette, optics, curves, components, archetype bindings | holds judgment only: when the style shows something and when it doesn't |
| hex, font files, numbers | **forbidden:** hex codes, px, ms, font names, curve names (they live in the header; the linter rejects them in the body) |
| no length limit | **hard limit: 250 words.** If the judgment needs more, the style isn't understood yet |

The body is the anti-editx guarantee. It can't describe "what good looks like" in vague prose, because everything measurable is in the header and enforced by the engine. All that's left to say is *when*.

## 3. clone: what actually happens

`clone("@template:arthur", into="space-name")` (05):
1. Validate `style.cue` (schema + body linter). Fail → error with line numbers.
2. Create the space folder (00), copy `style.cue` (pinned version), create `space.toml`.
3. **Resource DB auto-connect:** register the template's `key` for this space. The model never sees or types the key. Every resource query in this space is scoped to `key ∪ global-library ∪ space-local`.
4. Load fonts, LUT, components and the light presets the header names into the engine.
5. **Tool surface:** compute the space's enabled components (header `[components]`) and expose them through `place` (05). Components not enabled are invisible to the model in this space.
6. Return to the model: the body text, the archetype list (`id` + `for`), the enabled components with their one-line descriptions, and the beat header if media is already indexed.

**Raw spaces** (`clone("@raw")`): no template. Every library component is enabled, every curve is allowed, there are no archetypes, and the body is empty. Full power, no judgment. The reverse agent works in raw spaces (08).

## 4. `/resources` and the Resource DB

### the DB (`cue-res`, SQLite + `sqlite-vec`)

```sql
resource(id TEXT PK, key TEXT, kind TEXT,           -- painting | texture | plate | prop | broll | font | lut | music
         path TEXT, hash TEXT, w INT, h INT, dur_ms INT, alpha BOOL,
         line TEXT,                                   -- the one-liner: "Wanderer above the sea of fog, romantic, lone figure, blue-grey"
         tags TEXT, origin TEXT,                      -- curated | generated | imported
         license TEXT, created_at INT)
resource_vec(id TEXT, text_emb FLOAT[384], image_emb FLOAT[768])
```

- **Two embeddings per resource:** text (from `line` + tags, bge-small class) and image (SigLIP class, from the pixels). Search uses both, so a query like "lonely figure looking at something vast" finds the right painting even if the one-liner never says "lonely".
- **Namespaces:** `key` = a template key, `global` (the built-in library), or `space:<id>` (generated or imported in that space).
- **Generated assets are cached back into the DB** (06) under the template key with `origin=generated`, so a good cutting-mat plate is never generated twice.
- **References:** documents use `@res:<kind>/<slug>` or `@res:<id>`. The compiler resolves them through the DB, never through file paths.

### `find` contract (the model's only way into resources)

```ts
find(query: string, opts?: { kind?: Kind; n?: number /*≤12*/; alpha?: boolean; aspect?: "portrait"|"landscape"|"square" })
  → { results: { ref: "@res:…"; line: string; kind: Kind; thumb: FrameURI; score: number }[] }
```

## 5. the tool surface, by layer

| layer | who sees it | size |
|---|---|---|
| engine primitives | engine, canvas, components | ~40 (node kinds × properties) |
| components | `place` in a space (filtered by template) | library: 60+ in v1.0; per template: 6–15 enabled |
| model verbs | every model, every space | **11, fixed** (05) |

The model's world is small on purpose, and the engine underneath is huge on purpose. That's Q1's "few, specific, effective tools" on top of a base that's ultra strong.

## 6. taste layers (Q9, git-style)

### files

```
taste/
  pending.kdl     edits made in edit mode, not yet committed
  layer.kdl       committed patches for this space
  layer.log       commit log (id, time, message, patch ids)
~/.cue/taste/
  arthur.kdl      the user's template-level taste layer (graduated patches)
```

### a patch

```kdl
patch "p031" commit="c007" scope="space" status="active" {   // active | orphaned | dropped
  target "b07.keyword"
  anchor word="w0142"           // the word the node cites, captured at commit (index word ids never change)
  set position.y="+0.06"        // relative, in frame heights
  set size="0.58"
  why "keep key words above the shoulder line"     // the user's optional comment
}
```

Patch values are always relative to an anchor or a beat: offsets in frame heights, times as `word(n)` or `beat±ms`. A patch can't store an absolute timestamp, so a re-cut can't make it point at the wrong moment.

- **Targets are stable ids** (00 invariant 5). After any regeneration the compiler re-applies every patch whose target exists, in commit order.

### when the beat itself changes

The cut compiler writes every beat change into `beat_lineage(from, to, kind, cut_version)` in `.cue/space.sqlite`, using the id rules of 02 §3. Patches follow their **anchor word** through the lineage:

| the user edits, then a re-cut… | beats after | what the patch does |
|---|---|---|
| keeps b07 (≥ 60% of its words survive) | `b07` | re-applies as is |
| **splits** b07 | `b07` keeps the half with ≥ 60% of the words, the other half is `b07a`; if neither half reaches 60%, both are new (`b07a`, `b07b`) and `b07` becomes a lineage alias | retargets to whichever beat now holds its anchor word (`b07.keyword` → `b07a.keyword`). If that beat has no node with the same role, the patch is orphaned with a suggestion |
| **merges** b07 + b08 | the beat holding ≥ 60% of the merged words keeps its id (the earlier one on a tie); the other id becomes an alias | patches on both ids retarget to the survivor. Two patches on the same property of the same node: the later commit wins and the sidebar marks the override |
| **removes** b07 (cut or dropped) | none | the patch becomes `status="orphaned"`: kept in `layer.kdl`, never deleted, shown in the sidebar with **re-attach** (a beat picker, pre-filled with the beat whose words are nearest) and **drop**. Gate 3 waits on it (09 §4) |
| changes only the boundaries | `b07` | relative values re-apply against the new span |

Template-scope patches (`~/.cue/taste/<template>.kdl`) target roles and archetypes, not beats, so a re-cut never touches them. Orphaned patches are never merged into a template.
- **Precedence:** engine defaults < `style.cue` < user template layer (`~/.cue/taste/arthur.kdl`) < space layer (`layer.kdl`) < pending edits.

### commit (edit mode → sidebar → commit)

1. Each direct manipulation writes a patch into `pending.kdl` and a plain-English line into the sidebar: "Moved the key word *attention* up a bit in beat 7", "Swapped the painting in beat 12".
2. The user optionally writes why, then hits **commit**. The patches move to `layer.kdl`, the log gets an entry, and the agent gets a `user.commit` notification with the plain-English summary and the patches.
3. The agent acknowledges and **never undoes a committed patch**. Regenerating a beat re-applies them.

### merge (taste → template)

Triggered when the user asks, or suggested once when the space layer has ≥ 12 patches with a `why`.

1. The agent groups patches by their `why` and generalises each group into a **candidate change**: either a header edit (e.g. `keyword.scale` lowered) or a body line (e.g. "key words sit above the shoulder line").
2. A diff review opens as a gate (03 §12, 10 §6): each candidate shows the before/after of `style.cue` and two example beats rendered both ways.
3. The user approves per candidate. In Developer Mode, "approve all" is available.
4. On approval: `style.cue` version bumps (arthur@3 → arthur@4), the change is written to the template folder, and spaces pinned to @3 stay on @3 until the user upgrades them.

**Guard:** a merge can never push the body past 250 words or add measurable values to it. If the agent's generalisation needs a number, it must go in the header.

## 7. failure modes

| failure | behaviour |
|---|---|
| template references a missing resource | clone fails, naming the file |
| resource key has no DB entries (fresh machine) | clone imports `resources/` into the DB first (one-time, with the indexing pill) |
| body linter violation | clone fails: `body line 4: "300ms" belongs in [motion]` |
| two taste patches conflict on one property | the later commit wins; the sidebar shows the override |
| a re-cut splits, merges or removes a patched beat | the lineage rules in §6 |
| template upgrade breaks a pinned space's document | the upgrade is refused for that space, with the compile errors listed |
