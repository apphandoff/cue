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
- To get full precision for one instant, supply a project time.

~~~json
{"op":"measure","what":"context","id":"talk","rev":13,"at":"136f"}
~~~
