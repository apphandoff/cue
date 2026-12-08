# cue: video editing engine + harness. all my thoughts so far

status: raw thinking, consolidated into one place. nothing here is final. only my own thoughts are in this file.

---

## 1. why this exists

- the `*-editx` skills (kallaway-editx, minimal-editx, arthur-editx etc) are heavily overengineered, useless, and produce ai slop. terribly failed experiment. stop building them.
- the root problem: video editing software was never made for ai agents. we need to solve that problem, not patch around it.
- so we need a video editing harness of our own, and underneath it an engine of our own. i want to reinvent the tech of video editing itself.

## 2. what i am building

internal codename of the harness: **`cue`**

three parts:
1. `video editing engine`: a new kind of engine, built on something else entirely (not wrapping existing editors)
2. `the harness (cue)`: effects, templates, motion and plugins that let a model use the engine effectively
3. `minimal cool interface`: a glass-style chat. blurred soft-sky wallpaper, a floating pill toggle at the top (Chat / Projects), small pills for search and avatar, message bubbles, one input bar at the bottom, and agent work shown as compact result cards (a small live preview of what the agent did plus a one-line outcome, e.g. "Chatted with ChatGPT about dream destinations"). minimal, calm, nothing busy.

the editor we are building should be much more powerful than After Effects in what it can do, but very minimal and very easy to use. the drag-and-drop thing in section 8 is just one example. we should be able to do hundreds of such things in there.

priority: engine + harness first, built on the strongest possible foundation from the start. no "make it work first, then make it look better" rule. i will improve the interface myself later.

## 3. versions

### release plan: foundation first, features later
- two rounds: **v0.5** first, then **v1.0**.
- i want the strongest foundation from the start, so every next release looks like a button change compared to the foundation.
- scale (code complexity of the architecture and foundation frameworks, not features), with v3.0 = 100: v0.5 = 55, v1.0 = 75, v1.5 = 87, v2.0 = 95, v2.5 = 98.
- "foundation" means things like the architecture and the automatic fetch/setup from settings.json. "features" means things like decoding 5 more styles into the existing settings.json framework, or small improvements to it. features should never need a new foundation.

### v0.5: first round
the foundation (architecture and framework) at about 55% of the final complexity, with only a thin set of features on top.


### v1.0: everything prebuilt, works with the least effort
the model barely has to write any code itself. v1.0 covers three kinds of video:

1. **reel editing from raw clips** with the styles `arthur`, `andrew`, `kallaway`, `minimal`, `joseph`. reel editing styles that follow a set template but still look cool.
2. **motion graphics end to end**, created from audio with creativity (not from a rigid template). what this looks like is described in section 9.
3. **cool reel caption editing with sfx on raw video**, built as `@effects`: every effect described in section 8 becomes an effect i can apply to any video. prebuilt python tools, for example **headlock** (the effect moves with something specific in the frame, like a person who is moving, and the captions stay with her or sit around her). i want these as prebuilt scripts that apply instantly on anything. there will be many, many such effects, so i want to enumerate them heavily with /filler.

### v1.5: future
1. **product launch videos** (motion graphics saas explainers etc). NOT a `@template` thing. it takes storyboard images from me + a raw clip to edit, asks me some questions or gives me options (select transitions and sound effects) before building, then creates everything end to end.
2. more breadth in v1's features
3. **landscape video editing** in a few styles (the same way reels have arthur/andrew/kallaway/minimal/joseph, long videos get their own set of styles)

### v2.0
custom plugins and extensibility, only after v1 reaches the standard and we have early users.

## 4. engine requirements

### lightweight, ultra fast
- lightweight and ultra fast rendering
- fast import and export

### ultra-ease of the model to know everything
- somehow a method for the model to see any video with full understanding and with no context fill-up.
- worth it even if it makes our system complex. everything inside a space should be readable to the model in the simplest way.
- the best version of this feature:
  - see all frames
  - understand motion (important)
  - see the live transcript
  - understand bgm (like earshot)
- all in one tool.

### space
- a space is a new project inside the video editing engine.
- the engine sets a space up from a template.

## 5. the harness and the `@` handles

the engine side answers "how to start work on video editing". the harness answers "how to end it": the model must know what done looks like.

everything the model can reach for in cue has an `@` handle.

| handle | what it is | state |
|---|---|---|
| `@template:[style]` | a whole editing style: what is allowed, how it looks, what resources it uses. tells the model what process to follow immediately | defined (sections 6, 7) |
| `@effects:[name]` | pre-made scripts (python/javascript, or our own language built for the engine) that create heavily used effects. a ton of types | direction clear (section 8), language OPEN |
| `@motion:[name]` | how things move: camera, objects, text in/out. effects bundle a default motion, templates can override it | decided |
| `@plugins:[name]` | user-made effects and motions, packaged for sharing | v2 |
| `@space:[name]` | a project folder: clone a template into it, list, open. plain folder, and every tool call adds one line plus a preview frame to a feed that the interface just tails, so i can watch the agent work live | decided |

## 6. `@template`: the most important part of the whole project

for any editing style there is exactly one template folder:

```
@template:[style]/
  settings.json   (or something else, format OPEN)
  resources/
    sfx/          few sfx to use
    bg/           background images
    [more]        OPEN
```

- `settings.json` is the equivalent of SKILL.md in a `.skill`. it is the most important file in this project. nothing is more effective than a genius plan for its architecture. planned correctly, it can change the whole trajectory of video editing.
- it is basically a single file that should be more effective than our whole `*-editx` skills built from tens of steps and a complicated overengineered workflow.

### what settings.json is for
- not for the model to read and edit the video.
- it is for the video engine to set up the harness, with a command like `clone @template:arthur` inside its tools, which sets up a new space.
- the space already has ready-to-use resources, with links to directly fetch more if we want.
- i also need to create a library for it.

### what settings.json contains
- different dials and fields for every detail a video editor needs to have
- not those stupid `/fingerprint` folders. genuinely novel and genius.
- everything from what and when:
  - transitions
  - motions
  - captions (even font and in/out animations)
  - colour palette
  - creative direction
  - and everything else

## 7. templates in v1

### what a template is
- the named styles: `arthur`, `andrew`, `kallaway`, `minimal`, `joseph`
- each is a specific editing style with its own specific transitions, sfx, captions, motion and effects. you do not actually need to create anything from scratch.
- once a style is broken down into its fundamentals, we make a `@template` out of it, and any raw clip can be edited into that style.
- they are built specifically around cue. with one click it sets up the whole space with everything ready, as easy as drag and drop, to put anything on top of the video or behind an object.

### example template: `@template:arthur`
different scenes (the styles of animation) are different "TYPES" of allowed scenes in a template.

structure on top of the RAW VIDEO:

**specific scene types**
- resources: paintings, b-roll, other things placed as-is in the background
- illustrations: some framework to make ai draw these illustrations with motion
- graphics: lines and charts illustrations. camera angle and the motion in the illustration are the only 2 things that matter most here.

**captions**
- 2 fonts
- in-out animations

**audio**
- sfx: only 4-5 sfx plus bg music are used by a single video template. just store them separately in one `/resources` folder.

### the `/reverse` page: new styles without me doing anything
- for any new genre or editing style, i just put videos into the `/reverse` page.
- after a few minutes or hours, a reversing agent (with access to sophisticated prebuilt tools) creates a template file out of the resources and videos. i do not need to do anything except upload all the videos.
- it must not be a dumbass. it should be thoughtful and intelligent. example: if i upload files and it recognises totally different genres, it asks whether to
  - copy the common part and keep the non-matching features of these videos as separate extra features, or
  - create them separately as different templates.
- the resulting templates get added automatically.

## 8. `@effects`: what i learned from the reference (a pro editor's drag-and-drop caption/graphics effects on a talking-head reel)

this section is written so the reference is not needed anymore.

**the format it was shown on:** a vertical 9:16 talking-head reel (a woman talking to camera in a room), edited inside a pro desktop editor. about 49 seconds of screen recording, no audio, showing effects being applied one after another.

**how the editor is laid out**
- left: a preset library. filter tabs (All / Favourite / My presets / Templates), a look switch (Light / Dark / Glass), accent colour chips, and a grid of preset cards with a thumbnail and a category tag (Reels Titles, Carousels). preset names show the range: Brush Glow, Gold Serif Behind, Italic Accent Whip, Script + Contrast, Counter + Geometry (a big "10 MIN discipline" counter), Editorial Poster, Split Blocks + Line, Behind + Outline, Caption Key Word, Step Sequence, Orbit Pills, Word Cloud Title, Gradient Word, Carousel, Image Trail.
- centre: the video preview.
- right: properties of the selected effect (below).
- bottom: a timeline with a camera layer (a "Steady" phone-camera setting), an adjustment layer, the video layer, a **person-matte layer** (a cut-out of the person, tagged MATTE/PROXY), and every effect as its own layer that can be moved and trimmed.

**the interaction that matters: drag and drop**
- you drag a preset from the library onto the video. while hovering, a tag shows the detected person and her distance from the camera in meters (e.g. "Person · 1.9 m"). the effect is therefore placed in the scene relative to the person, not stuck flat on the screen.
- the effect just works on drop. no setup.

**what the effects actually do (the behaviours to build)**
1. **text behind the person**: a big gold italic serif word ("editors") sits behind her body, with a small sans word in front ("Most"), while the camera slowly pushes in as it animates. needs the person matte.
2. **text that follows the person**: lines of text anchored to her, staying with her as she moves, sometimes around her body (e.g. caption lines placed beside her torso).
3. **step sequence**: a 1 - 2 - 3 pill tracker over her chest, a giant lime-green number behind her, and a two-tone line in front ("Plan your" + highlighted "first hook"), advancing one item at a time (about 2.2s per item).
4. **key-word captions**: the whole line shown in white with one word highlighted big in an accent colour (e.g. yellow "Audience").
5. **counter + geometry**: a large number or timer ("3", "10 MIN") with a thin line/shape motif.
6. **cards around the body**: flat coloured cards (red, blue, white) laid out around her hands and torso, staying attached to her; then **swapped for real media**: a picker opens with a grid of images/videos and the chosen ones replace the placeholder cards, so the cards become photo cards hanging around her.
7. **orbit pills / image trail / carousel**: pills circling the subject, a trail of images following a path, a rotating carousel of cards.

**how you customise an effect after dropping it (same panel for every effect)**
- **Quick Look**: a small set of named motion variants for that same effect (examples: Glide, Signature, Swing, Molten Edge, Counter Sweep, Elastic Letters, Smart Overshoot, Depth, Domino). one click swaps how it animates.
- **Speed**: Fast / Default / Slow.
- **slots**: the text lines and key words (e.g. Item 1 "Plan your" + key "first hook"), plus per-item duration, editable as plain fields.
- **style**: size (percent), text light/dark, colours (text white, accent gold or lime), font.
- everything above is the same set of controls across all effects. that sameness is what makes it easy.

**what i want from this for cue**
- all of these as `@effects`: any effect can be dropped on any video, and i can change fonts, layout etc. of the text, or lock it to move around with the human, or anything else.
- prebuilt python tools for the hard parts: headlock (anchor to a moving subject), text behind the subject, captions around the subject.
- the ai must be able to **see and do all of this conveniently** with prebuilt tools, commands to run, and customisation options.
- we have to plan all these features out. there will be many more than listed above, so i will enumerate with /filler.

### effect design (decided)

- **anchors**: tracking is done once per video by the analysis tools (person matte, head, hands, torso, depth, frame centre). an effect never tracks anything itself. it just says what it attaches to and whether it sits behind or in front. headlock, text behind the person, cards around the hands and captions around the body are all the same effect with a different anchor.
- **behaviour vs look**: an effect is behaviour only. its look comes from the template's theme (palette, 2 fonts, caption in/out). every effect exposes the same four controls: slots (text/media), look (named motion variants), speed, theme. so two templates can use the same effect and still look different.
- **manifest**: an effect is a small manifest plus a script. the manifest lists slots, supported anchors, looks, speed, tags and a one-line "use when". the engine validates it, so adding the 200th effect is cheap, the /filler list becomes a todo of manifests, and the reverse agent can write new ones.

## 9. what i learned from the reference motion graphic (v1.0 type 2)

this section is written so the reference is not needed anymore.

**the format:** a vertical 9:16 piece, about 42 seconds, with a narrator and a music bed. a short story about Munch's painting *The Scream* that ends with a pitch for a video editing job site. visuals are made entirely from the audio: the narration's gist reads through the on-screen words (a question about turning fear into a painting, the year 1892, the artist's name, the painting's title, "oil" and "pastel", "fear" and "isolation", "could only have been painted by a madman?", "it became a symbol of fear"), then a hard pivot to editors and a website.

**how it is built, scene by scene (one idea per phrase, a new scene every ~1.5 to 3 seconds)**
1. hook: a painter at an easel painting the picture, with a red italic serif headline in the air ("What if Fear could be turned into a painting?").
2. the year: "1892" in bold white with a red underline, on a warm wall under a hanging picture-light.
3. the artist: the man stands in front of a Norway landscape (flag, red house, mountains). his name appears in a yellow tape-label tag next to him.
4. the painting arrives: it flies in tilted in a gold frame, the title appears below in bold white sans with a glitchy typing reveal, and single words ("Oil", "Pastel") sit on the two sides of the frame.
5. context: a black-and-white collage of scattered archive photos (war, ruins) with the camera drifting across it and red glitch text.
6. back to the painting: slow camera dolly with a focus pull (blurry to sharp), side words "Fear" and "Isolation".
7. a dark brown grid-textured wall with a spotlight and one italic serif word ("And").
8. a flash to white, then the painting tiled in a grid on a white wall, panels sliding and stacking, italic serif words ("Paint", "Pastel") landing next to the frames, a red tape graphic wiping across with a black-and-white image.
9. a top-down shot on a green cutting mat, a real hand touching the painting, typed text ("Could only have been painted by a madman?").
10. a blue wall, the painting lit by a cone of light from above, stage-like.
11. a dark chalk-texture screen where single words fly around and settle in a scattered, non-linear layout at different sizes.
12. a bold tilted word that builds letter by letter ("EDI" to "EDITORS"), then a grid of 3D app icons being pressed by hands from top and bottom, then the word morphs into a search bar showing the website. that is the call to action.

**the learnings (the things worth copying)**
- **one hero object stays identical across all scenes** (the same painting) while the environment around it changes every time (wall, mat, stage, collage). this is what makes it feel like one film and not random clips.
- **environments feel physical**: walls with lamps, a cutting mat, stage light, props like hands and tape labels. not flat gradients.
- **the camera never stops**: push-in, tilt, dolly, focus pull, objects enter tilted and settle. nothing is ever static.
- **text is a prop in the scene, not a caption strip**: 1 to 2 key words, placed next to the object, small or big on purpose, and the font changes per scene (italic serif, bold sans, tape label, scattered kinetic words). reveals are typed, glitched, or built letter by letter.
- **transitions are different every time and tied to objects**: the object slides or flips out, a graphic wipes across (red tape), a flash to white, a blur.
- **colour**: every scene has its own palette (warm brown, white, green, blue, black) but one accent colour (red) repeats as the thread (underline, tape, glitch).
- **it is driven by the audio**: the transcript is cut into ideas, and each idea gets a literal or metaphorical visual. the creativity is in choosing the scene for the sentence.
- **it closes with a call to action by morphing into a real interface element** (a search bar).
- note: the audio itself could not be transcribed (no network in the tool environment), so the story above is read from the frames and on-screen words.

## 10. unsaid rules

- in chat, the model can create and manage different **spaces**, like creating different folders. it clones templates with the clone command.
- it should feel like when an agent uses a browser and we can **watch it work live** there. the space is visible while the agent works in it.

## 11. how i want to work

- strongest foundation from the start. engine + harness now, interface later. i do not go slow from basics.
- my thoughts come out foggy and with fillers, and my attention span is low. the job is to join them into a clear picture without dropping the quality and without replacing my direction.
- keep one dense file for each style instead of a complicated workflow.
- i want creative solutions that fix the engineering and creation problems, and more clarity and consistency in how all of this fits together.

## 12. open items (mine)

- format of settings.json (json or something else)
- own scripting language for `@effects` or just python/js
- the unnamed 5th branch of the "end goal" cluster
- the engine's foundation ("something else entirely"): what it is built on
- how the model "sees" a video with no context fill-up (the core mechanism)
- the library for templates and resources
- more `/resources` subfolders beyond sfx and bg
- the full list of `@effects` (to be enumerated with /filler)
- what the `/reverse` agent's prebuilt tools are
