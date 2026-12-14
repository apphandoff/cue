// cue v0.2 — §3.4 rich typography & kinetic text (+ §3.8 set_entrance/set_exit for any layer).
import { z } from "zod";
import { GradientSchema, KineticSchema, TextStyleSchema, type Kinetic, type TextStyle } from "../schema.js";
import { defOp, mustItem, mustType, idArg, insertItem, type OpCtx } from "../ops-core.js";
import { common, base, strip } from "./layers.js";

type Run = { start: number; end: number; style: TextStyle };

/** Merge `style` into [start,end) of a run list (non-overlapping, sorted); clear removes keys (or all styling). */
export function applyRunStyle(runs: Run[], start: number, end: number, style: TextStyle | undefined, clear: boolean): Run[] {
  const cuts = new Set<number>([start, end]);
  for (const r of runs) { cuts.add(r.start); cuts.add(r.end); }
  const pts = [...cuts].sort((a, b) => a - b);
  const out: Run[] = [];
  for (let i = 0; i < pts.length - 1; i++) {
    const a = pts[i], b = pts[i + 1];
    const cur = runs.find((r) => r.start <= a && r.end >= b);
    let st: TextStyle | undefined = cur ? { ...cur.style } : undefined;
    if (a >= start && b <= end) {
      if (clear) {
        if (!style) st = undefined;
        else if (st) { for (const k of Object.keys(style)) delete (st as Record<string, unknown>)[k]; }
      } else st = { ...(st ?? {}), ...(style ?? {}) };
    }
    if (st && Object.keys(st).length) out.push({ start: a, end: b, style: st });
  }
  // merge adjacent identical runs
  const merged: Run[] = [];
  for (const r of out) {
    const last = merged[merged.length - 1];
    if (last && last.end === r.start && JSON.stringify(last.style) === JSON.stringify(r.style)) last.end = r.end;
    else merged.push({ ...r });
  }
  return merged;
}

/** Character ranges for match / occurrence / all / ignore_case, or explicit start/end. */
export function textRanges(content: string, a: { match?: string; start?: number; end?: number; occurrence?: number; all?: boolean; ignore_case?: boolean }): Array<[number, number]> {
  if (a.match !== undefined) {
    if (!a.match) throw new Error("match must be non-empty");
    const hay = a.ignore_case ? content.toLowerCase() : content, needle = a.ignore_case ? a.match.toLowerCase() : a.match;
    const hits: Array<[number, number]> = [];
    for (let i = hay.indexOf(needle); i >= 0; i = hay.indexOf(needle, i + needle.length)) hits.push([i, i + needle.length]);
    if (!hits.length) throw new Error(`"${a.match}" not found in text "${content.slice(0, 80)}"`);
    if (a.all) return hits;
    const occ = a.occurrence ?? 1;
    if (occ < 1 || occ > hits.length) throw new Error(`occurrence ${occ} out of range (found ${hits.length})`);
    return [hits[occ - 1]];
  }
  const s = a.start ?? 0, e = a.end ?? content.length;
  if (s < 0 || e > content.length || s >= e) throw new Error(`range ${s}..${e} outside text (length ${content.length})`);
  return [[s, e]];
}

const textFont = {
  font: z.string().optional(), font_url: z.string().optional(), size: z.number().positive().optional(), weight: z.number().min(1).max(1000).optional(), italic: z.boolean().optional(),
  line_height: z.number().positive().optional(), letter_spacing: z.number().optional(), word_spacing: z.number().optional(), align: z.enum(["left", "center", "right", "justify"]).optional(),
  color: z.string().optional(), text_case: z.enum(["none", "upper", "lower", "title", "small-caps"]).optional(),
  font_axes: z.record(z.string(), z.number()).optional(), open_type_features: z.record(z.string(), z.union([z.number(), z.boolean()])).optional(),
  truncate: z.boolean().optional(), max_lines: z.number().int().positive().nullable().optional(),
  pill_bg: z.strictObject({ color: z.string(), padding_x: z.number().nonnegative(), padding_y: z.number().nonnegative(), radius: z.number().nonnegative() }).nullable().optional(),
};

defOp({
  name: "add_text", group: "text", doc: "Add a text layer: content, font/font_url (variable fonts ok), size, weight, color, align, line_height, letter/word spacing, styles[] runs, box sizing, entrance.",
  schema: z.strictObject({ ...common, content: z.string(), ...textFont, styles: z.array(z.strictObject({ start: z.number().int().nonnegative(), end: z.number().int().positive(), style: TextStyleSchema })).optional(), fill_gradient: GradientSchema.optional(), box: z.strictObject({ sizing: z.enum(["auto", "fixed-width", "fixed"]), max_width: z.number().positive().optional(), box_height: z.number().positive().optional(), vertical_align: z.enum(["top", "middle", "bottom"]).optional() }).optional(), entrance: z.record(z.string(), z.unknown()).optional(), exit: z.record(z.string(), z.unknown()).optional() }),
  run(ctx, a) {
    const it: Record<string, unknown> = { ...base(ctx, a, "text"), content: a.content, size: a.size ?? 64, color: a.color ?? ctx.p.brand?.colors?.text ?? "#ffffff" };
    for (const k of ["font", "font_url", "weight", "italic", "line_height", "letter_spacing", "word_spacing", "align", "text_case", "font_axes", "open_type_features", "truncate", "max_lines", "pill_bg", "styles", "fill_gradient", "box"] as const) if (a[k] !== undefined && a[k] !== null) it[k] = a[k];
    if (!it.font && ctx.p.brand?.fonts?.display) it.font = ctx.p.brand.fonts.display;
    if (a.w && !a.box) it.box = { sizing: "fixed-width" };
    if (a.entrance) it.entrance = KineticSchema.parse(a.entrance);
    if (a.exit) it.exit = KineticSchema.parse(a.exit);
    return insertItem(ctx, a.shot_id, it, a.parent_id, a.index);
  },
});

defOp({
  name: "set_text_content", group: "text", doc: "Replace text content. Style runs are kept where they still fit (keep_styles default true) or replaced with styles[].",
  schema: z.strictObject({ item_id: idArg, content: z.string(), keep_styles: z.boolean().default(true), styles: z.array(z.strictObject({ start: z.number().int().nonnegative(), end: z.number().int().positive(), style: TextStyleSchema })).optional() }),
  run(ctx, a) {
    const l = mustType(ctx.p, a.item_id, "text");
    const old = l.item.content;
    l.item.content = a.content;
    if (a.styles) l.item.styles = a.styles;
    else if (!a.keep_styles) delete l.item.styles;
    else if (l.item.styles) {
      // keep runs anchored to unchanged prefix/suffix, clip the rest
      let pre = 0; while (pre < old.length && pre < a.content.length && old[pre] === a.content[pre]) pre++;
      let suf = 0; while (suf < old.length - pre && suf < a.content.length - pre && old[old.length - 1 - suf] === a.content[a.content.length - 1 - suf]) suf++;
      const delta = a.content.length - old.length;
      const map = (i: number) => (i <= pre ? i : i >= old.length - suf ? i + delta : Math.min(i, pre + Math.max(0, a.content.length - pre - suf)));
      l.item.styles = l.item.styles.map((r) => ({ ...r, start: map(r.start), end: map(r.end) })).filter((r) => r.end > r.start && r.start < a.content.length).map((r) => ({ ...r, end: Math.min(r.end, a.content.length) }));
      if (!l.item.styles.length) delete l.item.styles;
    }
    ctx.modified.add(l.shot.id);
  },
});

defOp({
  name: "set_text_font", group: "text", doc: "Font & paragraph: font/font_url, size, weight, italic, line_height, letter/word spacing, align, color, fill_gradient (linear/radial/angular/diamond/mesh; null clears), text_case, font_axes (variable axes), open_type_features, truncate, max_lines, pill_bg. keep_run_styles: false drops conflicting run overrides.",
  schema: z.strictObject({ item_id: idArg, ...textFont, fill_gradient: GradientSchema.nullable().optional(), keep_run_styles: z.boolean().default(true) }),
  run(ctx, a) {
    const l = mustType(ctx.p, a.item_id, "text");
    const it = l.item as Record<string, unknown>;
    for (const k of Object.keys(textFont)) { const v = (a as Record<string, unknown>)[k]; if (v === null) delete it[k]; else if (v !== undefined) it[k] = v; }
    if (a.fill_gradient === null) delete it.fill_gradient; else if (a.fill_gradient) it.fill_gradient = a.fill_gradient;
    if (!a.keep_run_styles && l.item.styles) {
      const drop: Record<string, string> = { font: "family", font_url: "font_url", size: "size", weight: "weight", color: "color", italic: "italic", letter_spacing: "letter_spacing", text_case: "text_case" };
      for (const r of l.item.styles) for (const [k, sk] of Object.entries(drop)) if ((a as Record<string, unknown>)[k] !== undefined) delete (r.style as Record<string, unknown>)[sk];
      l.item.styles = l.item.styles.filter((r) => Object.keys(r.style).length);
      if (!l.item.styles.length) delete l.item.styles;
    }
    ctx.modified.add(l.shot.id);
  },
});

defOp({
  name: "set_text_box", group: "text", doc: "Text box: sizing auto (hug) | fixed-width (wraps at max_width or w) | fixed (box_height), vertical_align top|middle|bottom.",
  schema: z.strictObject({ item_id: idArg, sizing: z.enum(["auto", "fixed-width", "fixed"]), max_width: z.number().positive().optional(), box_height: z.number().positive().optional(), vertical_align: z.enum(["top", "middle", "bottom"]).optional() }),
  run(ctx, a) {
    const l = mustType(ctx.p, a.item_id, "text");
    if (a.sizing === "fixed" && !a.box_height && !l.item.h) throw new Error("fixed sizing needs box_height (or the layer's h)");
    l.item.box = strip({ sizing: a.sizing, max_width: a.max_width, box_height: a.box_height, vertical_align: a.vertical_align }) as NonNullable<typeof l.item.box>;
    if (a.max_width) l.item.w = a.max_width;
    if (a.box_height) l.item.h = a.box_height;
    ctx.modified.add(l.shot.id);
  },
});

defOp({
  name: "set_text_stroke", group: "text", doc: "Glyph outline: enabled, color, width, opacity, fill_enabled (false = outline-only text).",
  schema: z.strictObject({ item_id: idArg, enabled: z.boolean(), color: z.string().optional(), width: z.number().nonnegative().optional(), opacity: z.number().min(0).max(1).optional(), fill_enabled: z.boolean().optional() }),
  run(ctx, a) {
    const l = mustType(ctx.p, a.item_id, "text");
    l.item.stroke = strip({ ...(l.item.stroke ?? {}), enabled: a.enabled, color: a.color ?? l.item.stroke?.color ?? "#000000", width: a.width ?? l.item.stroke?.width ?? 2, opacity: a.opacity, fill_enabled: a.fill_enabled }) as NonNullable<typeof l.item.stroke>;
    ctx.modified.add(l.shot.id);
  },
});

defOp({
  name: "set_text_style", group: "text", doc: "Style a substring: match (+occurrence | all, ignore_case) or start/end; style {family, font_url, weight, size, color, bg, italic, letter_spacing, decoration underline|strikethrough + style/thickness/offset/skip_ink/color, open_type_features, variation_axes, text_case}; clear removes (listed keys or everything).",
  schema: z.strictObject({ item_id: idArg, match: z.string().optional(), start: z.number().int().nonnegative().optional(), end: z.number().int().positive().optional(), occurrence: z.number().int().positive().optional(), all: z.boolean().optional(), ignore_case: z.boolean().optional(), style: TextStyleSchema.optional(), clear: z.boolean().optional() }),
  run(ctx, a) {
    const l = mustType(ctx.p, a.item_id, "text");
    if (!a.style && !a.clear) throw new Error("give style (or clear: true)");
    let runs = l.item.styles ?? [];
    const ranges = textRanges(l.item.content, a);
    for (const [s, e] of ranges) runs = applyRunStyle(runs, s, e, a.style, !!a.clear);
    if (runs.length > 256) throw new Error("too many style runs (max 256)");
    if (runs.length) l.item.styles = runs; else delete l.item.styles;
    ctx.info.ranges = ranges;
    ctx.modified.add(l.shot.id);
  },
});

const kineticPatch = z.record(z.string(), z.unknown());
function setKinetic(ctx: OpCtx, itemId: string, key: "entrance" | "exit", patchIn: Record<string, unknown> | null, textOnly: boolean): void {
  const l = textOnly ? mustType(ctx.p, itemId, "text") : mustItem(ctx.p, itemId);
  const it = l.item as Record<string, unknown>;
  if (patchIn === null) { delete it[key]; ctx.modified.add(l.shot.id); return; }
  const merged = { ...((it[key] as Kinetic | undefined) ?? {}), ...patchIn };
  const r = KineticSchema.safeParse(merged);
  if (!r.success) throw new Error(r.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "));
  const k = r.data;
  if (k.stagger_mode && k.stagger_mode !== "none" && l.item.type !== "text" && l.item.type !== "captions") throw new Error(`stagger_mode "${k.stagger_mode}" needs a text layer`);
  if ((k.typewriter || k.typewriter_caret || k.typewriter_glow) && l.item.type !== "text") throw new Error("typewriter needs a text layer");
  if (k.stagger_pacing === "bezier" && !k.pacing_bezier) throw new Error("stagger_pacing bezier needs pacing_bezier [x1,y1,x2,y2]");
  const span = l.item.end_ms - l.item.start_ms;
  if ((k.delay_ms ?? 0) + k.duration_ms > span + (k.lead_ms ?? 0)) throw new Error(`${key} (${(k.delay_ms ?? 0) + k.duration_ms}ms) is longer than the layer (${span}ms)`);
  it[key] = k;
  ctx.modified.add(l.shot.id);
}

const kineticDoc = "duration_ms, delay_ms/lead_ms, fade, blur_from/blur_to, slide_x/slide_y, scale_from/scale_to, rotate_from, stagger_mode none|line|word|character, stagger_delay_ms, stagger_order forward|reverse|random, stagger_seed, stagger_pacing even|slow-down|speed-up|bezier (+pacing_bezier), typewriter (+typewriter_glow, typewriter_caret), mask_sweep + mask_direction left|right|up|down, easing (any of 19 / bezier / knots / spring)";
defOp({ name: "set_text_entrance", group: "text", doc: `Kinetic text entrance: ${kineticDoc}. null clears.`, schema: z.strictObject({ item_id: idArg, entrance: kineticPatch.nullable().optional() }).catchall(z.unknown()), run(ctx, a) { const { item_id, entrance, ...rest } = a as Record<string, unknown>; setKinetic(ctx, item_id as string, "entrance", entrance === null ? null : { ...(entrance as object ?? {}), ...rest }, true); } });
defOp({ name: "set_text_exit", group: "text", doc: `Kinetic text exit (mirrors the entrance dials, played out at the layer's end): ${kineticDoc}. null clears.`, schema: z.strictObject({ item_id: idArg, exit: kineticPatch.nullable().optional() }).catchall(z.unknown()), run(ctx, a) { const { item_id, exit, ...rest } = a as Record<string, unknown>; setKinetic(ctx, item_id as string, "exit", exit === null ? null : { ...(exit as object ?? {}), ...rest }, true); } });
defOp({ name: "set_entrance", group: "animation", doc: "Entrance for any layer: type fade|slide|scale|pop|blur|rise|drop|spin|mask-sweep|rack-focus + all kinetic dials. null clears.", schema: z.strictObject({ item_id: idArg, entrance: kineticPatch.nullable().optional() }).catchall(z.unknown()), run(ctx, a) { const { item_id, entrance, ...rest } = a as Record<string, unknown>; setKinetic(ctx, item_id as string, "entrance", entrance === null ? null : { ...(entrance as object ?? {}), ...rest }, false); } });
defOp({ name: "set_exit", group: "animation", doc: "Exit for any layer: same 10 types + dials as set_entrance, ending at the layer's out point. null clears.", schema: z.strictObject({ item_id: idArg, exit: kineticPatch.nullable().optional() }).catchall(z.unknown()), run(ctx, a) { const { item_id, exit, ...rest } = a as Record<string, unknown>; setKinetic(ctx, item_id as string, "exit", exit === null ? null : { ...(exit as object ?? {}), ...rest }, false); } });
