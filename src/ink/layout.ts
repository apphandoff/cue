import * as hb from "harfbuzzjs";
import { createRequire } from "node:module";
import type { Bidi } from "bidi-js";
import { listUnicodeScriptCodes, unicodeScriptCode } from "unicode-script";
import { InkError, finite, interval, positive } from "./error.js";
import { glyphOutline, loadedFont, type FontRef } from "./font.js";
import { box, bounds, transform, unionBoxes, type Box, type Outline, type Point } from "./outline.js";

export type IndexRange = [number, number];
export type PartKind = "char" | "word" | "glyph";
export interface Span {
  range: IndexRange;
  font?: string;
  fill?: string;
}
export interface ShapeOptions {
  text: string;
  font: string;
  size?: number;
  width?: number;
  /** Tracking and leading are in em. */
  tracking?: number;
  leading?: number;
  align?: "left" | "center" | "right";
  features?: Record<string, boolean | number>;
  language?: string;
  direction?: "ltr" | "rtl" | "auto";
  script?: string;
  spans?: Span[];
}

interface Logical {
  index: number;
  /** Half-open range of logical graphemes, including in RTL runs. */
  range: IndexRange;
  text: string;
  line: number;
}
export interface ShapeGlyph extends Logical {
  /** Font-local glyph ID. The index is the visual drawing order. */
  id: number;
  face: string;
  font: string;
  ordinal: number;
  flags: number;
  word: number | null;
  script: string;
  bidiLevel: number;
  upem: number;
  offset: Point;
  pen: Point;
  advance: number;
  baseline: number;
  box: Box;
  outline: Outline;
  fill?: string;
}
export interface ShapePart extends Logical {
  glyphs: number[];
  baseline: number;
  advance: number;
  box: Box;
}
export interface Character extends ShapePart {
  /** Byte and UTF-16 ranges into the original, unnormalized string. */
  bytes: IndexRange;
  utf16: IndexRange;
  word: number | null;
  bidiLevel: number;
  script: string;
  font: string;
}
export interface Line {
  range: IndexRange;
  advance: number;
  baseline: number;
  ascender: number;
  descender: number;
  box: Box;
}
export interface Layout {
  text: string;
  /** Effective em after visible-ink fit. */
  size: number;
  box: Box;
  baseline: number;
  advance: number;
  lines: Line[];
  chars: Character[];
  words: ShapePart[];
  glyphs: ShapeGlyph[];
}
type Fonts = Record<string, FontRef>;
type Chains = Map<string, string[]>;

const bidi: Bidi = createRequire(import.meta.url)("bidi-js")();
const scripts = listUnicodeScriptCodes();
const layouts = new Map<string, Layout>();
const bases = new Map<string, Layout>();

function validate(input: ShapeOptions) {
  if (typeof input.text !== "string" || typeof input.font !== "string") {
    throw new InkError("text_invalid", "Text and a registered font alias are required.");
  }
  if (input.size !== undefined && input.width !== undefined) {
    throw new InkError("fit_conflict", "Choose a text width or em size, not both.");
  }
  if (input.width !== undefined) positive(input.width, "width");
  if (input.size !== undefined) positive(input.size, "size");
  if (input.tracking !== undefined) finite(input.tracking, "tracking");
  if (input.leading !== undefined) positive(input.leading, "leading");
  if (input.direction !== undefined && !["auto", "ltr", "rtl"].includes(input.direction)) {
    throw new InkError("direction_invalid", "Choose auto, ltr or rtl for a horizontal run.");
  }
  if (input.align !== undefined && !["left", "center", "right"].includes(input.align)) {
    throw new InkError("align_invalid", "Choose left, center or right text alignment.");
  }
  if (input.script !== undefined && !scripts.has(input.script)) {
    throw new InkError("script_invalid", "Choose an ISO 15924 script code.", { script: input.script });
  }
  if (input.language !== undefined) {
    try { new Intl.Locale(input.language); }
    catch { throw new InkError("language_invalid", "Expected a BCP 47 language tag.", { language: input.language }); }
  }
  if (input.spans !== undefined) {
    if (!Array.isArray(input.spans) || input.spans.some(span => !span || !Array.isArray(span.range) ||
      (span.font !== undefined && typeof span.font !== "string") ||
      (span.fill !== undefined && typeof span.fill !== "string") ||
      Object.keys(span).some(name => !["range", "font", "fill"].includes(name)))) {
      throw new InkError("span_invalid", "A text span takes a grapheme range, optional font and optional fill.");
    }
  }
}

function features(input: ShapeOptions): hb.Feature[] {
  if (input.features === null || input.features !== undefined &&
      (typeof input.features !== "object" || Array.isArray(input.features))) {
    throw new InkError("feature_invalid", "Use an OpenType feature record.");
  }
  return Object.entries(input.features ?? {}).map(([tag, value]) => {
    if (!/^[\x20-\x7E]{4}$/.test(tag) ||
        !(typeof value === "boolean" || Number.isInteger(value) && value >= 0 && value <= 0xffffffff)) {
      throw new InkError("feature_invalid", "Expected a four-character OpenType tag and a boolean or integer setting.", { tag, value });
    }
    return new hb.Feature(tag, Number(value));
  });
}

function chainsFor(input: ShapeOptions, fonts: Fonts): Chains {
  const chains: Chains = new Map();
  function resolve(alias: string, stack: string[]): string[] {
    const existing = chains.get(alias);
    if (existing) return existing;
    if (!Object.hasOwn(fonts, alias)) {
      throw new InkError("font_missing", "Text refers to an unregistered font.", { font: alias },
        "Register the requested font file or select a pinned alias.");
    }
    if (stack.includes(alias)) throw new InkError("font_cycle", "Cyclic font fallback.", { path: [...stack, alias] });
    const ref = fonts[alias];
    loadedFont(ref);
    const names = [alias, ...(ref.fallback ?? []).flatMap(id => resolve(id, [...stack, alias]))];
    const chain = [...new Set(names)];
    chains.set(alias, chain);
    return chain;
  }
  resolve(input.font, []);
  for (const span of input.spans ?? []) if (span.font !== undefined) resolve(span.font, []);
  return chains;
}

function faceFor(text: string, chain: string[], fonts: Fonts): string {
  if (chain.length === 1) return chain[0];
  const points = [...text.normalize("NFC")].filter(c => !/\p{Default_Ignorable_Code_Point}/u.test(c));
  // A fallback decision covers the entire grapheme. Never put a combining mark
  // in a separate font or split a ZWJ sequence. Actual coverage is checked after shaping.
  return chain.find(name => {
    const { font } = loadedFont(fonts[name]);
    return points.every(c => font.nominalGlyph(c.codePointAt(0)!) !== undefined);
  }) ?? chain[0];
}

function scriptOf(text: string): string {
  for (const scalar of text) {
    const script = unicodeScriptCode(scalar);
    if (script && !["Zyyy", "Zinh", "Zzzz"].includes(script)) return script;
  }
  return "";
}

function emptyPart(index: number, range: IndexRange, text: string, line: number): ShapePart {
  return { index, range, text, line, box: box(0, 0, 0, 0), glyphs: [], advance: 0, baseline: 0 };
}

// For Latin letters, digits and spaces, graphemes are single code units and
// each alphanumeric run is a word. Keep ICU and UAX #9 for all other input.
function* latinSegments(text: string, pattern: RegExp) {
  for (const match of text.matchAll(pattern))
    yield { segment: match[0], index: match.index, isWordLike: true };
}

function logical(input: ShapeOptions, fonts: Fonts, chains: Chains) {
  const { text, language = "en", direction } = input;
  const chars: Character[] = [], words: ShapePart[] = [], lines: Line[] = [];
  const offsets = new Uint32Array(text.length + 1);
  const latin = language === "en" && direction !== "rtl" && /^[A-Za-z0-9 ]+$/.test(text);
  const levels = latin ? new Uint8Array(text.length) : bidi.getEmbeddingLevels(text, direction).levels;
  const graphemes = latin ? latinSegments(text, /./g) : new Intl.Segmenter(language, { granularity: "grapheme" }).segment(text);
  const tokens = latin ? latinSegments(text, /[^ ]+/g) : new Intl.Segmenter(language, { granularity: "word" }).segment(text);
  let first = 0, bytes = 0;
  function line(last: number) {
    lines.push({ range: [first, last], baseline: 0, advance: 0, ascender: 0, descender: 0, box: box(0, 0, 0, 0) });
    first = last + 1;
  }
  for (const { segment, index } of graphemes) {
    const i = chars.length, end = index + segment.length, byteEnd = bytes + Buffer.byteLength(segment);
    offsets.fill(i, index, end);
    chars.push({
      ...emptyPart(i, [i, i + 1], segment, lines.length), bytes: [bytes, byteEnd], utf16: [index, end],
      word: null, bidiLevel: levels[index], script: input.script ?? scriptOf(segment), font: input.font,
    });
    bytes = byteEnd;
    if (/^[\r\n\u2028\u2029]+$/.test(segment)) line(i);
  }
  line(chars.length);
  offsets[text.length] = chars.length;
  for (const { segment, index, isWordLike } of tokens) {
    if (!isWordLike) continue;
    const start = offsets[index], end = offsets[index + segment.length - 1] + 1;
    for (let i = start; i < end; i++) chars[i].word = words.length;
    words.push(emptyPart(words.length, [start, end], segment, chars[start].line));
  }
  for (const span of input.spans ?? []) {
    if (span.font === undefined) continue;
    interval(span.range, chars.length, "char");
    for (let i = span.range[0]; i < span.range[1]; i++) chars[i].font = span.font;
  }
  for (const { range: [start, end] } of lines) {
    let previous = "";
    for (let i = start; i < end; i++) {
      const ch = chars[i];
      ch.font = faceFor(ch.text, chains.get(ch.font)!, fonts);
      if (!ch.script) ch.script = previous;
      else previous = ch.script;
    }
    let next = "Zyyy";
    for (let i = end - 1; i >= start; i--) {
      if (!chars[i].script) chars[i].script = next;
      else next = chars[i].script;
    }
  }
  return { chars, words, lines, offsets };
}

interface Run { start: number; end: number; font: string; script: string; level: number }

/** UAX #9 L2 over runs. HarfBuzz produces the visual glyph order inside each run. */
function visualRuns(chars: Character[], [start, end]: IndexRange): Run[] {
  const runs: Run[] = [];
  let highest = 0, lowestOdd = Infinity;
  for (let i = start; i < end; i++) {
    const { font, bidiLevel: level, script } = chars[i];
    const last = runs.at(-1);
    if (last && last.font === font && last.level === level && last.script === script) last.end++;
    else runs.push({ start: i, end: i + 1, font, script, level });
    highest = Math.max(highest, level);
    if (level % 2) lowestOdd = Math.min(lowestOdd, level);
  }
  for (let level = highest; level >= lowestOdd; level--) {
    let i = 0;
    while (i < runs.length) {
      if (runs[i].level < level) { i++; continue; }
      let j = i;
      while (j < runs.length && runs[j].level >= level) j++;
      for (let a = i, b = j - 1; a < b; a++, b--) [runs[a], runs[b]] = [runs[b], runs[a]];
      i = j;
    }
  }
  return runs;
}

function metrics(part: ShapePart, glyphs: ShapeGlyph[], line: Line) {
  const own = part.glyphs.map(i => glyphs[i]);
  const visible = own.filter(g => g.outline.contours.length);
  part.box = visible.length ? unionBoxes(visible.map(g => g.box)) : own[0]?.box ?? box(line.advance, line.baseline, line.advance, line.baseline);
  part.advance = own.reduce((sum, g) => sum + g.advance, 0);
  part.baseline = line.baseline;
}

/** Shape once in em units. Copy, features and font selection are the only inputs to the shaper. */
function baseLayout(input: ShapeOptions, fonts: Fonts, chains: Chains, settings: hb.Feature[]): Layout {
  const { text, language = "en", tracking = 0, leading = 1.15 } = input;
  const { chars, words, lines, offsets } = logical(input, fonts, chains);
  const glyphs: ShapeGlyph[] = [];
  const missing = new Map<number, { index: number; text: string; font: string }>();
  const fontMetrics = loadedFont(fonts[input.font]).font.hExtents();
  for (let lineNo = 0; lineNo < lines.length; lineNo++) {
    const line = lines[lineNo];
    line.baseline = lineNo * leading;
    const runs = visualRuns(chars, line.range);
    if (!runs.length) {
      line.ascender = fontMetrics.ascender / fonts[input.font].upem;
      line.descender = fontMetrics.descender / fonts[input.font].upem;
    }
    for (const run of runs) {
      const { level, script, start, end } = run;
      const ref = fonts[run.font], state = loadedFont(ref);
      const { font } = state, { upem } = ref;
      const extents = font.hExtents();
      line.ascender = Math.max(line.ascender, extents.ascender / upem);
      line.descender = Math.min(line.descender, extents.descender / upem);
      const begin = chars[start].utf16[0], finish = chars[end - 1].utf16[1];
      const buffer = new hb.Buffer();
      let glyphData;
      try {
        buffer.addText(text, begin, finish - begin);
        buffer.setLanguage(language);
        buffer.setDirection(level % 2 ? hb.Direction.RTL : hb.Direction.LTR);
        buffer.setScript(script);
        buffer.setClusterLevel(hb.ClusterLevel.MONOTONE_GRAPHEMES);
        hb.shape(font, buffer, settings);
        glyphData = buffer.getGlyphInfosAndPositions();
      } finally {
        buffer.destroy();
      }
      const starts = [...new Set(glyphData.map(g => offsets[g.cluster]))].sort((a, b) => a - b);
      const ends = new Map(starts.map((from, i) => [from, starts[i + 1] ?? end]));
      const ordinals = new Map<number, number>();
      for (const data of glyphData) {
        const from = offsets[data.cluster], to = ends.get(from)!;
        const ch = chars[from], cluster = text.slice(ch.utf16[0], chars[to - 1].utf16[1]);
        if (!data.codepoint) missing.set(from, { index: from, text: cluster, font: run.font });
        const ordinal = ordinals.get(from) ?? 0;
        ordinals.set(from, ordinal + 1);
        const previous = glyphs.at(-1);
        if (tracking && previous && previous.line === lineNo && previous.range[0] !== from) {
          const unsafe = (level % 2 ? previous.flags : data.flags) & hb.GlyphFlag.UNSAFE_TO_BREAK;
          const joined = unsafe && !["Latn", "Grek", "Cyrl", "Zyyy"].includes(script);
          if (!joined) {
            previous.advance += tracking;
            line.advance += tracking;
          }
        }
        const offset: Point = [(data.xOffset ?? 0) / upem, -(data.yOffset ?? 0) / upem];
        const x = line.advance + offset[0], y = line.baseline + offset[1];
        const native = glyphOutline(state, data.codepoint);
        const outline = transform(native, [1 / upem, 0, 0, -1 / upem, x, y]);
        const ink = outline.contours.length ? bounds(outline) : box(x, y, x, y);
        const advance = (data.xAdvance ?? 0) / upem;
        const index = glyphs.length;
        glyphs.push({
          id: data.codepoint, index, font: run.font, face: `${ref.digest}#${ref.face}`, ordinal, word: ch.word,
          text: cluster, range: [from, to], advance, pen: [line.advance, line.baseline], offset, upem,
          line: lineNo, baseline: line.baseline, flags: data.flags, script, bidiLevel: level, outline, box: ink,
        });
        for (let j = from; j < to; j++) chars[j].glyphs.push(index);
        if (ch.word !== null) words[ch.word].glyphs.push(index);
        line.advance += advance;
      }
    }
  }
  if (missing.size) {
    throw new InkError("glyph_missing", "The registered faces cannot shape every grapheme.",
      { characters: [...missing.values()], fonts: [...chains.keys()] },
      "Register a font containing these characters and use a font span or a pinned fallback.");
  }
  for (const ch of chars) metrics(ch, glyphs, lines[ch.line]);
  for (const word of words) metrics(word, glyphs, lines[word.line]);
  const byLine: Box[][] = lines.map(() => []);
  for (const glyph of glyphs) if (glyph.outline.contours.length) byLine[glyph.line].push(glyph.box);
  const align = input.align === "left" ? 0 : input.align === "right" ? 1 : 0.5;
  let advance = 0;
  for (const line of lines) advance = Math.max(advance, line.advance);
  const offsetsX = lines.map(line => (advance - line.advance) * align);
  for (const [i, line] of lines.entries()) {
    const b = unionBoxes(byLine[i]), dx = offsetsX[i];
    line.box = box(b.left + dx, b.top, b.right + dx, b.bottom);
  }
  const ink = unionBoxes(lines.filter((_, i) => byLine[i].length).map(line => line.box));
  const base: Layout = { text, box: ink, baseline: 0, advance, lines, chars, words, glyphs, size: 1 };
  return place(base, 1, offsetsX);
}

/** Scale and center the full ink union. Logical part transforms use the same origin as the glyphs. */
function place(base: Layout, size: number, offsetsX?: number[]): Layout {
  const [cx, cy] = base.box.center;
  const y = -cy * size, x = -cx * size;
  const dx = (line: number) => x + (offsetsX?.[line] ?? 0) * size;
  const fit = (b: Box, left: number) => box(
    b.left * size + left, b.top * size + y,
    b.right * size + left, b.bottom * size + y,
  );
  function part<T extends ShapePart>(p: T): T {
    return { ...p, baseline: p.baseline * size + y, advance: p.advance * size, box: fit(p.box, dx(p.line)) };
  }
  return {
    text: base.text, size, advance: base.advance * size, baseline: base.baseline * size + y,
    box: fit(base.box, x), lines: base.lines.map(line => ({
      ...line, baseline: line.baseline * size + y, advance: line.advance * size,
      ascender: line.ascender * size, descender: line.descender * size, box: fit(line.box, x),
    })),
    chars: base.chars.map(part), words: base.words.map(part),
    glyphs: base.glyphs.map(g => ({
      ...g, advance: g.advance * size, baseline: g.baseline * size + y,
      pen: [g.pen[0] * size + dx(g.line), g.pen[1] * size + y],
      offset: [g.offset[0] * size, g.offset[1] * size],
      outline: transform(g.outline, [size, 0, 0, size, dx(g.line), y]),
      box: fit(g.box, dx(g.line)),
    })),
  };
}

export function sharedCluster(glyph: ShapeGlyph, selection?: IndexRange): never {
  throw new InkError("shared_cluster", "This selection splits a shaped cluster.",
    { range: glyph.range, glyph: glyph.index, selection, text: glyph.text },
    `Select char[${glyph.range[0]}:${glyph.range[1]}] or reshape with features={liga:false} where supported.`);
}

function paint(layout: Layout, spans?: Span[]): Layout {
  if (!spans?.length) return layout;
  const fills: (string | undefined)[] = [];
  for (const span of spans) {
    interval(span.range, layout.chars.length, "char");
    if (span.fill === undefined) continue;
    for (let i = span.range[0]; i < span.range[1]; i++) fills[i] = span.fill;
  }
  if (!fills.length) return layout;
  const glyphs = layout.glyphs.map(g => {
    const [start, end] = g.range;
    for (let i = start + 1; i < end; i++) if (fills[i] !== fills[start]) sharedCluster(g);
    return fills[start] === undefined ? g : { ...g, fill: fills[start] };
  });
  return { ...layout, glyphs };
}

function remember(cache: Map<string, Layout>, key: string, layout: Layout) {
  if (layout.chars.length > 2048) return;
  if (cache.size >= 96) cache.delete(cache.keys().next().value!);
  cache.set(key, layout);
}

/** Every caller sees identical geometry. Paint-only spans share shape and mesh caches. */
export function shapeText(input: ShapeOptions, fonts: Fonts): Layout {
  validate(input);
  const chains = chainsFor(input, fonts);
  const settings = features(input);
  const fontInputs = [...chains.entries()].map(([alias, chain]) => {
    const { digest, face, variations } = fonts[alias];
    return [alias, chain, digest, face, variations];
  });
  const key = JSON.stringify([
    input.text, input.font, fontInputs, input.tracking, input.leading, input.align, input.language, input.direction,
    input.script, input.features, input.spans?.filter(s => s.font !== undefined).map(s => [s.range, s.font]) ?? [],
  ]);
  const full = JSON.stringify([key, input.size, input.width]);
  let layout = layouts.get(full);
  if (!layout) {
    let base = bases.get(key);
    if (!base) {
      base = baseLayout(input, fonts, chains, settings);
      remember(bases, key, base);
    }
    if (input.width !== undefined && !base.box.width) {
      throw new InkError("ink_empty", "Cannot fit an empty ink width.", {}, "Use an em size or supply visible text.");
    }
    const em = input.width === undefined ? input.size ?? 64 : input.width / base.box.width;
    layout = place(base, em);
    remember(layouts, full, layout);
  }
  return paint(layout, input.spans);
}
