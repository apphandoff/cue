# Read a take before directing it

Use one MEASURE request on a pinned video occurrence. This example uses the existing desk take at revision 13. Change the ID, revision and range to the occurrence you are editing.

~~~json
{"op":"measure","what":"context","id":"talk","rev":13,"range":["128f","180f"]}
~~~

Open the local JPEG at **result.sheet.path**. Read the cells left to right, then down. Each entry in **views** gives its exact project clock, source clock and presentation timestamp. The sheet shows the upright uncropped source. The source-to-output matrix maps normalized upright UV coordinates into the design in pixels. A static matrix is shared at **uvToOutput**. With animated framing each view carries its own matrix. A null matrix means the framing could not be evaluated.

The range is half-open in project time. A read intersects it with the live occurrence and covers at most 180 source presentations. **next**, when present, is a complete request for the following page on the same revision. The read never runs preparation, speech recognition or a model. It writes only a content-addressed contact sheet in the project cache.

## When to place the edit

- **speech.words** and **speech.pauses** give source and output spans in rational seconds. Copy a complete event's **anchor** into an object or motion key. Add a phase or offset as needed. Tokens keep the same measured word or pause across a trim that removes earlier repetitions. A clipped event is marked partial. Ordinals still refer to the current occurrence.
- **cuts** lists the authored clip boundaries in scope. An endpoint such as **talk.end** can drive the next clip and both motion channels. **shots** reports visual change candidates on indexed source pictures. The FFmpeg scene score threshold is 10. The three strongest comparisons are included for inspection even below threshold. Neither camera motion nor a change score proves an editorial cut.
- **valid** and **gaps** pair source and output windows. A missing request is listed in **unrequested**. An unprepared interval has **evidence_pending**. An observed interval with no measured pauses has an empty pause list. Missing observations cannot establish absence. A track can have valid individual points but lack the neighboring witness needed by a shutter tap. See **interpolationGaps**.

## Where to place the edit

- **tracks** and **subjects** are keyed by authored ID. Their samples correspond to measured sheet views. Track UVs and design positions are rounded for reading. The matte **core** bounds include pixels with measured opacity of at least 0.5.
- **unsupported** on a subject gives spans containing mixed pixels without a supported background. **unsupportedBounds** encloses those pixels over the requested presentations. The envelope can contain supported locations. It cannot certify an artwork footprint. Source boxes are upright pixel x, y, width, height. Output boxes are left, top, right, bottom in design pixels, including bilinear support for mixed pixels.
- For the full-precision track and individual unsupported boxes at an instant, use **detail** or supply an explicit project time. For example

~~~json
{"op":"measure","what":"context","id":"talk","rev":13,"at":"136f"}
~~~

## Repair a refusal

An unsuccessful APPLY keeps the old revision. The diagnostic retains the first failed exposure and its observed reason. **support.failures** gives the failed frame runs with source and output intervals, the number of failing exposures, a first witness and the affected bounds where measurable. An unavailable track has no invented position. **nearby** provides a measured point when possible. For a crop, inspect the mapped source corners and measured zoom bound.

**nearest** gives a supported interval for the failing constraint. **verified** appears only when those field changes pass full candidate validation. To use them, resubmit the intended mutation against the same base with the indicated values, replacing any existing writes to those paths. A shorter interval can change the intended rhythm. The caller decides whether to accept it. A **refinement** hint identifies an eligible prompted matte for separate temporal preparation. Its success remains unknown until measured.

Run the offline CLI proof with the saved pins and footage available.

~~~powershell
node --import tsx tests/context.ts
~~~

The proof records every request and reply under a new _test/runs/core-context-* directory. It checks the two locked refusals, one explicit repair for each, a zoom bound, a shutter gap, rotated footage and trim-stable timing. The desk size check compares the same views, words and evidence windows with the original oversized reply when available.
