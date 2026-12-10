# Cinema proof

The batch uses five `place` calls and one `render` call. Cue compiles the same component placements as the interactive harness into `scene.kdl`. Native export uses the indexed source, RVM matte, GPU compositor, LUT and H.264 encoder. Chromium supplies RGBA layers on the same frame clock.

## Outputs

- `target/cinema-proof/cinema-reel.mp4` is the 12-second portrait reel at 1080 × 1920 and 30 fps.
- `target/cinema-proof/<effect>-clip{1,2}.mp4` contains the five two-second shots on each clip. Each segment is stream-copied at Cue's two-second keyframes.
- The matching PNGs are 1080 × 1920 and 1920 × 1080. Each shows the middle frame of its shot. See `clip1-contact-sheet.jpg` and `clip2-contact-sheet.jpg` in the same directory. The export review also sampled motion at four frames per second.
- The proof sources are continuous twelve-second excerpts starting at 4 seconds in `ref/test-onto/clip (1).mp4` and 2 seconds in `ref/test-onto/clip (2).mp4`. I verified both source files match the original Git blobs and matched the picture offset at four points on each excerpt. Both original files are silent. Packaging drops the silent AAC track so the reel container is exactly twelve seconds.

## Exact editor calls

```jsonl
{"verb":"place","args":{"beat":"b01","component":"editorial-split","slots":{}}}
{"verb":"place","args":{"beat":"b02","component":"pip-editorial","slots":{}}}
{"verb":"place","args":{"beat":"b03","component":"magazine-flip","slots":{}}}
{"verb":"place","args":{"beat":"b04","component":"torn-world-reveal","slots":{}}}
{"verb":"place","args":{"beat":"b05","component":"orbit-kinetic","slots":{}}}
{"verb":"render","args":{"mode":"final"}}
```

The source breathes between the eased entrances and exits. The magazine and tear cut away on the beat with opaque backgrounds and eased motion inside the shot. Beat `b06` holds on the speaker with the same lens pass and LUT.

## Visual revisions

| Shot | Pass 1 | Pass 2 and export |
|---|---|---|
| Editorial split | Early grain preview was harsh in the hoodie. Several letters touched, and the landscape subtitle sat on the speaker's neck. | Adjusted grain in shadows, opened the letter spacing, added light wrap in linear light, and moved the landscape subtitle into open space. |
| PIP editorial | Tight crops cut off the eye. Profile tracking returned tiny boxes on the landscape shot, leaving both panels unreadable. | Sized the images relative to the tracked face, biased the profile crops to the visible features, and rerouted both landscape leaders. In portrait the cards stay above the subject. |
| Magazine flip | Both pages repeated the same framing, and the landscape curl came too close to the top. | Used a wider shot on the left, a closer live crop on the right and on the turn, and backed the camera up in landscape. The page bends across 64 width segments over the printed spine and uses separate front and back materials. |
| Torn world reveal | The lip covered the display word at the midpoint, and the title got too little time on screen. | Moved the word down and moved the full-width fiber edge through the frame sooner. The held title leaves room to read the deckled edge and shadow. |
| Orbit kinetic | Landscape type clipped the top, and without a visible path the spacing looked arbitrary. | Added a projected ring, reduced the portrait radius, and constrained type near the upper edge. The matted subject occludes the far arc. Foreground words stay above the eyes in the reviewed frames. |
| Cinema reel | The first draft was a batch of stills that revealed the cropping and depth issues above. | Rendered six beats with all five effects, one unified grade and a quiet ending. The motion review caught the magazine and torn title ghosting over the microphone during fades. The final pass cuts to opaque backgrounds to remove that overlap. |

## Render times

The final batch rendered the portrait in **405.33 seconds** and the landscape in **298.22 seconds**, with both exports running on the same Windows machine. Each export produced 360 frames. The earlier full-resolution pass took 338.87 and 248.10 seconds respectively. The second five-frame draft batch took 9.89 to 11.70 seconds per clip. Individual shots were extracted from those timeline renders, so they do not have independent export timings. CDP PNG capture is the performance bottleneck. The native encode path alone does not describe the speed of a browser-heavy edit.

## Optical check

Rendered the same 1080 × 1920 editorial frame with `light_wrap` at 0 and 0.34. The difference image isolates the hair and shoulder edges, with the strongest change where the display type meets the hairline. The compositor applies the wrap to the matte before the shared grade. See `target/cinema-proof/light-wrap-comparison.jpg`.

## Compatibility checks

- Rendered the 26 existing native effect manifests and all 21 library shaders on the two primary excerpts. These were regression renders at 540 pixels tall using the legacy smoke fixture scenes. They are separate from the five cinema shots and their visual acceptance.
- Indexed four-second excerpts of `Man_working_in_coffee_shop_c2b7a449.mp4` and `IBl0wFSfAHpIyb7P.mp4`. Rendered each of the five cinema effects on both, with geometry and live source data. The close-up exposed a landscape subtitle collision. The poster now tries several safe positions and omits the small subtitle if no position fits.
- Sent a real `create_web_effect` call over stdio MCP. It returned two images on clip 1. The manifest, Gate 1, nonempty alpha and fresh-browser pixel comparisons all passed. A signed-in provider run remains unverified.
- Verified Chromium used hardware ANGLE with D3D11 on the Intel UHD Graphics 630. The GPU compositor and browser both ran on the same Windows workstation. Some Chromium shutdowns left a temporary profile because Windows held a file open.

## Reproduce

Use the indexed extracts, or make new ones with FFmpeg starting at the offsets above. The original Git paths are under `ref/` and this workspace has the byte-identical files under `ref/test-onto/`. The batch needs Chrome or Edge, Node with a native WebSocket implementation, and Cue's FFmpeg and GPU runtime. Excerpts must be indexed under the supplied index root. Silent clips can use the synthetic two-second proof grid after person geometry completes. When preparing a new excerpt, run `CUE_INDEX_DIR=target/v1-smoke/index CUE_EYES=local target/release/cue-indexd.exe index <excerpt>` after building `cue-indexd`. The index can defer speech-dependent stages in a silent clip and still provide usable geometry.

```sh
source "$LOCALAPPDATA/cue-toolchain/env.sh"
cargo build --release -p cue-harness --bin cue-cinema
target/release/cue-cinema.exe target/v1-smoke/clip1.mp4 target/v1-smoke/index tools/cue-webrender/final.json target/cinema-proof/export/clip1
target/release/cue-cinema.exe target/v1-smoke/clip2.mp4 target/v1-smoke/index tools/cue-webrender/final.json target/cinema-proof/export/clip2
```

Replace `final.json` with `draft.json` to export a full-resolution PNG for each placed effect. An ACP Toolsmith uses `cue-reverse --provider <acp-provider>` and the sibling `cue-toolsmith-mcp` executable. `create_web_effect` takes `name`, `manifest`, `html` and a KDL `sample`. It mounts the scene in a temporary draft and compares native renders from fresh browser sessions before publishing it.

The supplied style references also show editorial pacing driven by speech, mixed live-action and B-roll, and heavier texture-driven transitions. The five effects exercise pieces of that vocabulary. They do not establish that Cue can recreate every edit in the reference folder.
