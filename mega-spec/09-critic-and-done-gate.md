# 09 · critic and the done gate

Why `*-editx` passed every check and still looked like garbage: it checked surface compliance (hex, font, cut rate) and treated it as the finish line. That's floor zero. cue's critic hunts the things a pro actually cringes at (dead motion, spatial blindness, pasted-on craft, laziness), and it checks them where they can be checked exactly: **in the document first, with eyes last.**

There is no statistical distance-to-reference anywhere in this file.

## 1. the three gates

```
render{draft}
  ├─ gate 1  ANALYTIC   from the document + index; exact; every frame; free; binary
  │           any fail → findings → fix → re-run gate 1 only
  ├─ gate 2  EYES       Gemini, flagged + sampled beats, pairwise vs template refs
  │           weak beats → findings → surgical fix → re-check those beats only
  └─ gate 3  TASTE      committed taste patches re-applied and verified
done = gate 1 zero fails ∧ gate 2 no "weak" verdict ∧ gate 3 every patch applied
max 3 fix rounds, then ship the best round with open findings listed on the card
```

## 2. gate 1: analytic (the hard fail gate)

The engine knows every node, curve, box and hit time, because it built the frames. So these are lookups, not vision tasks.

| check | exact definition | finding |
|---|---|---|
| text on face/mic/hands | any text glyph box ∩ (face box +10% ∪ hand boxes ∪ `prop.mic`) > 0 for ≥ 2 frames | `F_COLLISION(b07.keyword, face, 12.8–13.1s)` |
| text off a free zone | text box centre outside the beat's free zones and not anchored `behind` | `F_PLACEMENT` |
| dead frame | a window > `hold_max` where camera velocity, every visible node's velocity and every reveal are all ≈ 0 (a `boil`ing or `float`ing layer counts as moving) | `F_DEAD(b11, 1.6s)` |
| off-rhythm hit | an in-transition's peak or a text pop more than 3 frames from the nearest stressed syllable or downbeat it cites | `F_OFFBEAT(b05.counter, +4f)` |
| word-layout gap | a caption shows words not yet spoken > 250 ms ahead, or keeps a line > 400 ms after the last word, or leaves a blank slot mid-sentence | `F_CAPTION_GAP` |
| legibility | contrast ratio of text vs the background behind its glyphs (sampled from the rendered frame) < 4.5:1 for body, < 3:1 for display | `F_CONTRAST` |
| unseated cutout | a `prop` with `shadow=none` and no reason (normally impossible; covers imported docs) | `F_UNSEATED` |
| asset repeat | the same `@res` in two beats without the hero lock | `F_REPEAT` |
| transition repeat (MG) | the same transition kind twice in a row | `F_TRANSITION_REPEAT` |
| backdrop repeat (MG) | identical plate in adjacent beats | `F_BACKDROP_REPEAT` |
| storyboard drift | a beat's nodes don't match its storyboard archetype (e.g. a beat says `painting-cutaway` but has no plate) | `F_DRIFT` |
| audio | true peak > −1 dBTP, or voice under music by < 9 dB during speech | `F_AUDIO` |
| safe area | text or key media in the platform UI zones (02 §6) | `F_SAFE` |

Every finding carries: beat id, node id, a time span, a one-line reason and a **fix hint** naming the verb ("tune b07.keyword {zone: top-right}").

Gate 1 runs in **< 1 s for a 60 s reel**, because it reads the compiled IR and samples rendered pixels only for contrast.

## 3. gate 2: real-eyes director review (anti-laziness)

### what the eyes judge
Only things a document can't know:
- Is the motion **alive** or mechanical? Do the transitions feel motivated?
- Is the visual idea **lazy or literal** (a progress bar for a percentage, two boxes for a comparison)?
- Does the beat feel like **the template's style**?
- Does the energy of the visual match the energy of the speech?

### how: pairwise, never absolute
Models judge comparisons far more reliably than absolute quality, and comparisons can't be "passed" by self-congratulation.

```
CompareRequest {
  beat_clip: the rendered beat (proxy, 480p, sampled at 8 fps for this short clip, ±0.5 s context)
  ref_clip:  the closest template ref (04 §1) by archetype
  speech:    the beat's words + stress marks
  question:  fixed rubric (below), JSON schema enforced
}
```

Rubric (JSON out):
```json
{
  "alive":       "weaker | equal | stronger",     // motion energy and life vs the ref
  "craft":       "weaker | equal | stronger",     // tactile, seated, lit, kerned vs the ref
  "idea":        "lazy | fine | inspired",         // given the words, is this a clever choice?
  "matches_style": true,
  "weakest_moment_s": 0.6,
  "fix": "the word arrives flat; it should slam in with overshoot and the camera should punch 3%"
}
```

**Verdict:** a beat is **weak** if `alive == weaker` or `craft == weaker` or `idea == lazy` or `matches_style == false`. The `fix` text becomes the finding. The model translates it into `tune`/`place` calls (it never edits by prose).

### which beats get reviewed
- every beat gate 1 touched in a fix round
- every non-raw beat in the hook (first 3 beats)
- a random 30% of the remaining non-raw beats (seeded, so it's reproducible)
- the final render: one whole-video pass at 2 fps for global flow ("does any stretch feel samey?"), one call

### anti-self-grading
- The eyes never see the model's storyboard reasoning, only the pixels, the words and the reference.
- If the main model is also Gemini, gate 2 runs in a separate session with no shared history.
- Fix rounds are capped at 3. A beat that stays weak after 3 rounds is reported, never silently accepted.

### when the eyes are unavailable
Gate 2 is skipped with a visible note on the result card ("reviewed without eyes"). It's queued, and the card offers "review now" when the eyes return. Gate 1 and gate 3 still run.

## 4. gate 3: taste

- Every committed patch (04 §6) is re-applied after the last fix round and verified as present in the compiled IR.
- Orphaned patches block "done" until the user re-attaches or drops them (one sidebar action, 10).
- The model is told, in the `user.commit` notification, to treat taste patches as constraints. Gate 3 checks that it did.

## 5. what the critic never does

- never compares cut counts, caption percentages, palette distances or any distribution to the references
- never blocks on a minor surface miss when the motion and craft are strong (a slightly different font weight isn't a finding)
- never rewrites the document itself: it reports, and the model fixes through verbs (so every fix is in the history and undoable)

## 6. output

```ts
type Finding = {
  gate: 1 | 2 | 3; code: string; beat: BeatId; node?: NodeId;
  span?: [number, number]; reason: string; fix_hint: string; severity: "fail" | "weak";
}
```

Findings appear in the chat card as a quiet line ("2 beats tightened") and in full in Developer Mode.
