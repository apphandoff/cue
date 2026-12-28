import { InkError, interval } from "./error.js";
import { union, unionBoxes, type Outline, type Box } from "./outline.js";
import { sharedCluster, type IndexRange, type Layout, type PartKind } from "./layout.js";

export interface Selection {
  kind: PartKind;
  index: number | IndexRange;
  range: IndexRange;
  glyphs: number[];
  text: string;
  box: Box;
  outline: Outline;
  advance: number;
  baseline: number;
}

/** Select complete clusters. A slice can own a ligature that a single char cannot split. */
export function select(layout: Layout, kind: PartKind, index: number | IndexRange): Selection {
  const span: IndexRange = Array.isArray(index) ? index : [index, index + 1];
  const [a, b] = span;
  let glyphs: number[], range: IndexRange, fallback: Box, baseline: number;
  if (kind === "glyph") {
    interval(span, layout.glyphs.length, kind);
    const selected = layout.glyphs.slice(a, b);
    glyphs = selected.map(g => g.index);
    range = [layout.chars.length, 0];
    for (const glyph of selected) {
      range[0] = Math.min(glyph.range[0], range[0]);
      range[1] = Math.max(glyph.range[1], range[1]);
    }
    fallback = selected[0].box;
    baseline = selected[0].baseline;
  } else {
    const parts = kind === "word" ? layout.words : layout.chars;
    interval(span, parts.length, kind);
    const selected = parts.slice(a, b);
    range = [parts[a].range[0], parts[b - 1].range[1]];
    glyphs = [...new Set(selected.flatMap(p => p.glyphs))].sort((x, y) => x - y);
    for (const i of glyphs) {
      const g = layout.glyphs[i];
      if (g.range[0] < range[0] || g.range[1] > range[1]) sharedCluster(g, range);
    }
    fallback = parts[a].box;
    baseline = parts[a].baseline;
  }
  const shapes = glyphs.map(i => layout.glyphs[i]);
  const ink = shapes.filter(g => g.outline.contours.length);
  return {
    kind, index, range, glyphs, baseline, text: layout.chars.slice(...range).map(ch => ch.text).join(""),
    box: ink.length ? unionBoxes(ink.map(g => g.box)) : fallback,
    outline: union(ink.map(g => g.outline)), advance: shapes.reduce((sum, g) => sum + g.advance, 0),
  };
}

interface Match { index?: number; candidates: number[] }
interface Mapping { char: Match[]; word: Match[]; glyph: Match[] }
const mappings = new WeakMap<Layout, WeakMap<Layout, Mapping>>();

/**
 * Identify mandatory matches across *all* longest common subsequences.
 * An old token can survive only when its deletion would shorten the optimal
 * alignment and every optimal alignment sends it to the same destination.
 */
function diff(a: string[], b: string[]): Match[] {
  const n = a.length, m = b.length;
  if (n === m && a.every((value, i) => b[i] === value)) {
    return a.map((_, index) => ({ index, candidates: [index] }));
  }
  if ((n + 1) * (m + 1) > 20_000_000) {
    throw new InkError("diff_limit", "Text exceeds the part reconciliation budget.", { before: n, after: m },
      "Split the text into shorter runs before addressing individual parts.");
  }
  const prefix = new Uint16Array((n + 1) * (m + 1));
  for (let i = 0; i < n; i++) {
    const prev = i * (m + 1), next = prev + m + 1;
    for (let j = 0; j < m; j++) {
      prefix[next + j + 1] = a[i] === b[j] ? prefix[prev + j] + 1 :
        Math.max(prefix[prev + j + 1], prefix[next + j]);
    }
  }
  const length = prefix[prefix.length - 1];
  let suffix = new Uint16Array(m + 1), current = new Uint16Array(m + 1);
  const result: Match[] = [];
  for (let i = n - 1; i >= 0; i--) {
    const row = i * (m + 1), candidates: number[] = [];
    let optional = prefix[row + m] === length;
    for (let j = m - 1; j >= 0; j--) {
      if (prefix[row + j] + suffix[j] === length) optional = true;
      if (a[i] === b[j]) {
        current[j] = suffix[j + 1] + 1;
        if (prefix[row + j] + current[j] === length && candidates.length < 32) candidates.push(j);
      } else current[j] = Math.max(current[j + 1], suffix[j]);
    }
    result[i] = { candidates: candidates.reverse(), index: !optional && candidates.length === 1 ? candidates[0] : undefined };
    [current, suffix] = [suffix, current];
  }
  return result;
}

function count(words: string[]): Map<string, number[]> {
  const indices = new Map<string, number[]>();
  words.forEach((value, index) => {
    const list = indices.get(value);
    if (list) list.push(index);
    else indices.set(value, [index]);
  });
  return indices;
}

function reconcile(before: Layout, after: Layout): Mapping {
  let found = mappings.get(before);
  if (!found) mappings.set(before, found = new WeakMap());
  const cached = found.get(after);
  if (cached) return cached;
  const a = before.words.map(w => w.text), b = after.words.map(w => w.text);
  const oldWords = count(a), newWords = count(b);
  const word = diff(a, b);
  const char = diff(before.chars.map(c => c.text), after.chars.map(c => c.text));
  const claimed = new Map<number, number>();
  for (const old of before.words) {
    const candidates = newWords.get(old.text) ?? [];
    // A complete unique word may move across another word. This is the only
    // non-monotone move we infer, and it transfers its grapheme IDs as a unit.
    if (oldWords.get(old.text)!.length === 1 && candidates.length === 1) {
      word[old.index] = { index: candidates[0], candidates };
    }
    const matched = word[old.index].index;
    if (matched === undefined) continue;
    const dest = after.words[matched];
    if (dest.range[1] - dest.range[0] !== old.range[1] - old.range[0]) continue;
    for (let i = old.range[0]; i < old.range[1]; i++) {
      const index = dest.range[0] + i - old.range[0];
      claimed.set(index, i);
      char[i] = { index, candidates: [index] };
    }
  }
  char.forEach((match, i) => {
    if (match.index !== undefined && claimed.has(match.index) && claimed.get(match.index) !== i) delete match.index;
  });
  const glyph = before.glyphs.map(old => {
    const ids = char.slice(...old.range).map(match => match.index);
    const start = ids[0];
    if (start === undefined || !ids.every((id, i) => id === start + i)) {
      return { candidates: char[old.range[0]].candidates.flatMap(c => after.chars[c].glyphs) };
    }
    const candidates = after.chars[start].glyphs;
    const index = candidates.find(i => {
      const g = after.glyphs[i];
      return g.range[0] === start && g.range[1] === start + ids.length &&
        old.face === g.face && old.id === g.id && old.ordinal === g.ordinal;
    });
    return { index, candidates };
  });
  const result = { word, char, glyph };
  found.set(after, result);
  return result;
}

/** Return the sole surviving index. Never resolve a repeated token by its former ordinal alone. */
export function remapPart(before: Layout, after: Layout, kind: PartKind, index: number): number {
  const old = kind === "glyph" ? before.glyphs : kind === "char" ? before.chars : before.words;
  const next = kind === "glyph" ? after.glyphs : kind === "char" ? after.chars : after.words;
  interval([index, index + 1], old.length, kind);
  const match = reconcile(before, after)[kind][index];
  if (match.index !== undefined) return match.index;
  throw new InkError("part_orphaned", `The edit no longer identifies ${kind}[${index}] uniquely.`,
    { text: old[index].text, range: old[index].range, candidates: match.candidates.map(i => ({ index: i, range: next[i].range })) },
    "Redirect the dependent selection explicitly or remove its override in this transaction.");
}
