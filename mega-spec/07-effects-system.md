# 07 · effects system (`@effects`)

An effect is a component whose world is a real person in real footage. Every behaviour from the pro drag-and-drop editor (text behind the person, captions that follow her, cards around the body, step sequences) is one engine with different anchors. Effects never track anything themselves; the index already did (02 §6).

## 1. the effect manifest

Effects are components (05 §4) with an extra `effect` block. One file per effect in `library/effects/`.

```kdl
component "step-sequence" version=2 {
  effect category="list" use-when="the speaker walks through numbered steps or a short list"
  slots {
    items kind="list<text>" min=2 max=5
    key   kind="list<text>" per="items" optional=true     // the highlighted part of each item
    big   kind="number" default="auto"                     // the giant number behind; auto = item index
  }
  anchors primary="subject.chest" allow="subject.torso" "zone" "frame.center"
  sides "behind" "front"
  dials {
    per-item range="1.2s..3.5s" default="beat"             // advance with the speaker's beats by default
    size     range="0.4..1.0"   default=0.7
    tone     kind="enum" values="light" "dark"            default="light"
  }
  looks "glide" "signature" "domino" "smart-overshoot"
  speed default="default"

  layer "big"   text role="display" slot=slot.big side="behind" anchor=primary scale=2.6 opacity=0.9 tint="accent"
  layer "pills" component use="pill-tracker" count=len(slot.items) anchor=primary offset="0,-0.18"
  layer "line"  text role="caption" slot=slot.items[i] highlight=slot.key[i] side="front" at="zone:best"
}
```

## 2. the four controls (identical for every effect)

| control | what it changes | how it's stored |
|---|---|---|
| **Quick Look** | the motion variant: the in/out presets and curves for every layer (`glide`, `signature`, `swing`, `molten-edge`, `counter-sweep`, `elastic-letters`, `smart-overshoot`, `depth`, `domino`) | `look="…"` on the node |
| **Speed** | `fast` (0.75× durations) / `default` / `slow` (1.35×); springs scale stiffness to match | `speed="…"` |
| **Slots** | the text lines, key words, numbers, media | `slots { … }` |
| **Style** | size, tone light/dark, colour tokens (`ink`, `accent`, `accent-2`), font role | dials and tokens only, never hex or font names |

A look is a library file (`library/looks/<name>.toml`) mapping each layer role (`primary-text`, `secondary-text`, `container`, `number`, `media`) to an in preset, out preset, curve and stagger. Every effect declares which layer plays which role, so **every look works on every effect**. That sameness is what makes it easy.

## 3. anchors

Anchor names come from the index (02 §6). An effect lists the anchors it supports. `place` picks the primary unless told otherwise.

| anchor | effects that use it |
|---|---|
| `subject.head` | headlock captions, halo pills, name tags |
| `subject.face` | (never covered; it's the exclusion zone for everything else) |
| `subject.chest` / `subject.torso` | step sequence, key-word stacks, counters |
| `subject.hand.l` / `.r` | cards in hand, "holding" reveals, pointing callouts |
| `subject.silhouette` | orbit pills, image trail, outline glow, text wrapped along the body edge |
| `zone:<name>` / `zone:best` | free-zone placement (02 §6) |
| `prop.<name>` | callouts on objects Gemini identified (02 §7) |
| `frame.center` | fallbacks, full-frame type |

### follow behaviour (headlock)
Anchored nodes bind position to the anchor's track through a critically damped spring:
- `lag` (0–0.3 s, default 0.08) and `stiffness` from the look.
- **Scale follows depth:** when the subject moves toward the camera (the face box grows, the depth decreases), anchored text scales proportionally so it stays "attached in the room", not glued to the screen.
- **Rotation follows only with `follow-rotation=true`** (head-tilt captions). Default off; text tilting with every head wobble looks cheap.
- **Clamping:** the follower never leaves the title-safe area or enters the face exclusion box; if the track would push it there, it slides along the boundary.

## 4. depth: behind and in front of the person

- `side="behind"`: the node is placed at `subject − 0.05` depth and composited under the matte alpha (01 §3). The matte's soft edge (from the matting model) gives natural hair edges.
- `side="front"`: above the matte, with an optional `rim` light pass on the subject edge, so the subject looks lit by the type when `glow > 0`.
- **Split depth (the "Most / editors" move):** one effect can put its primary text behind and its secondary text in front. This is just two layers with different sides.
- **Occlusion honesty:** when the matte is unstable in a frame (02 §10), `behind` is refused for those frames and the verb returns `E_MATTE_UNSTABLE(b07, 13.2–13.6s)` with `alternatives: ["front", "zone:best"]`.

## 5. body-anchored cards and media swap

- `cards-around` places N cards on a body-relative layout (`ring`, `hands`, `shoulders`, `stack-left`, `stack-right`). Card positions are offsets in **subject-relative units** (1.0 = the subject's shoulder width), so the layout scales with framing.
- Cards are `prop` nodes: lit, with contact shadows, and following their anchors with per-card lag (0.04–0.12 s, staggered) so the group moves like objects, not a sticker sheet.
- **Media swap:** the slot type is `list<media|colour>`. Placeholder colour cards render until media is set. `tune(node, {slots: {cards: ["@res:…", "@res:…"]}})` swaps them in with the look's swap transition. In edit mode, the same action is a picker grid (10).

## 6. the v1.0 effect library (talking-head)

| effect | category | primary anchor |
|---|---|---|
| `keyword-caption` | caption | `zone:best` (lower third by default) |
| `line-caption` | caption | `zone:best` |
| `behind-word` | emphasis | `subject.chest`, behind |
| `split-depth-title` | emphasis | `subject.chest` |
| `headlock-caption` | caption | `subject.head` |
| `body-wrap-lines` | caption | `subject.silhouette` |
| `step-sequence` | list | `subject.chest` |
| `counter-geometry` | number | `zone:best` |
| `cards-around` | media | `subject.hand.*` / `subject.torso` |
| `orbit-pills` | list | `subject.silhouette` |
| `image-trail` | media | `subject.hand.r` |
| `carousel` | media | `subject.chest` |
| `gradient-word` | emphasis | `zone:best` |
| `editorial-poster` | title | `frame.center`, behind |
| `brush-glow` | emphasis | `zone:best` |
| `word-cloud-title` | title | `subject.silhouette` |

Each ships with at least 3 looks that pass gate 1 of the critic (09) on the 10-clip effect test set (11 §4).

## 7. drag and drop (human path)

In edit mode (10), dragging an effect from the library over the preview:
1. Hit-tests anchors live. The hover tag shows the anchor and the subject's depth from the index: `Person · chest · 1.9 m`.
2. On drop: `place` is called with the hovered anchor and the beat under the playhead. Same verb, same diff and the same taste-layer patch as a model call.
3. The properties panel opens with the four controls.

## 8. boundaries

- **Engine:** tracks, depth compositing, follow springs, clamping, lighting.
- **Effect:** layers, slots, anchors allowed, dials, the role mapping for looks.
- **Template:** which effects are enabled, colour tokens, font roles, the default look.
- **Model:** which effect, on which beat, with what words.
