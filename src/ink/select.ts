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

export type OrphanReason = "ambiguous" | "removed" | "reshaped";
type Match =
  | { index: number; candidates: number[]; reason?: never }
  | { index?: never; candidates: number[]; reason: OrphanReason };
interface Mapping { char: Match[]; word: Match[]; glyph: Match[] }
const mappings = new WeakMap<Layout, WeakMap<Layout, Mapping>>();

function matched(index: number): Match {
  return { index, candidates: [index] };
}

function orphan(candidates: number[], reason: OrphanReason = candidates.length ? "ambiguous" : "removed"): Match {
  return { candidates, reason };
}

/**
 * Identify mandatory matches across *all* longest common subsequences.
 * An old token can survive only when its deletion would shorten the optimal
 * alignment and every optimal alignment sends it to the same destination.
 */
function diff(a: string[], b: string[], occupied?: Set<number>): Match[] {
  const n = a.length, m = b.length;
  if (n === m && a.every((value, i) => b[i] === value)) {
    return a.map((_, index) => matched(index));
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
        if (prefix[row + j] + current[j] === length) {
          // The diagnostic is bounded, but even unlisted words own their characters.
          occupied?.add(j);
          if (candidates.length < 32) candidates.push(j);
        }
      } else current[j] = Math.max(current[j + 1], suffix[j]);
    }
    result[i] = !optional && candidates.length === 1 ? matched(candidates[0]) : orphan(candidates.reverse());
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

function canonical(part: { text: string }): string {
  return part.text.normalize("NFC");
}

function reconcileText(before: Layout, after: Layout) {
  const a = before.words.map(canonical), b = after.words.map(canonical);
  const oldWords = count(a), newWords = count(b);
  const occupied = new Set<number>();
  const word = diff(a, b, occupied);
  const char = before.chars.map(() => orphan([]));
  const anchors: { from: number; to: number }[] = [];
  for (const old of before.words) {
    const key = a[old.index], candidates = newWords.get(key) ?? [];
    // A complete unique word may move across another word. This is the only
    // non-monotone move we infer, and it transfers its grapheme IDs as a unit.
    if (oldWords.get(key)!.length === 1 && candidates.length === 1) {
      word[old.index] = matched(candidates[0]);
    }
    const match = word[old.index];
    if (match.index !== undefined) anchors.push({ from: old.index, to: match.index });
    if (!match.candidates.length) continue;
    // Repeated words must stay ambiguous even if surrounding spaces differ.
    for (let i = old.range[0]; i < old.range[1]; i++) {
      const offset = i - old.range[0];
      const target = (j: number) => after.words[j].range[0] + offset;
      char[i] = match.index === undefined ? orphan(match.candidates.map(target)) : matched(target(match.index));
    }
  }

  // Compare edited words and separators only between the same two anchors.
  // A moved pair keeps its internal punctuation, even across other moves.
  anchors.push({ from: a.length, to: b.length });
  const ordered = anchors.map(anchor => anchor.to).sort((x, y) => x - y);
  const previous = new Map(ordered.map((to, i) => [to, ordered[i - 1] ?? -1]));
  let prevFrom = -1, prevTo = -1;
  for (const { from, to } of anchors) {
    if (previous.get(to) === prevTo) {
      const source = before.chars.slice(before.words[prevFrom]?.range[1] ?? 0, before.words[from]?.range[0])
        .filter(c => c.word === null || !word[c.word].candidates.length);
      const dest = after.chars.slice(after.words[prevTo]?.range[1] ?? 0, after.words[to]?.range[0])
        .filter(c => c.word === null || !occupied.has(c.word));
      if (source.length && dest.length) {
        const gap = diff(source.map(canonical), dest.map(canonical));
        gap.forEach((m, i) => {
          char[source[i].index] = m.index === undefined ?
            orphan(m.candidates.map(j => dest[j].index)) : matched(dest[m.index].index);
        });
      }
    }
    prevFrom = from;
    prevTo = to;
  }
  return { word, char };
}

function reconcile(before: Layout, after: Layout): Mapping {
  let found = mappings.get(before);
  if (!found) mappings.set(before, found = new WeakMap());
  const cached = found.get(after);
  if (cached) return cached;
  const { word, char } = reconcileText(before, after);
  const glyph = before.glyphs.map(old => {
    const cluster = char.slice(...old.range);
    const start = cluster[0].index;
    if (start !== undefined && cluster.every((match, i) => match.index === start + i)) {
      const index = after.chars[start].glyphs.find(i => {
        const g = after.glyphs[i];
        return g.range[0] === start && g.range[1] === start + cluster.length &&
          old.face === g.face && old.id === g.id && old.ordinal === g.ordinal;
      });
      if (index !== undefined) return matched(index);
    }
    if (cluster.some(m => m.reason === "removed")) return orphan([]);
    const candidates = cluster.flatMap(m => m.candidates.flatMap(c => after.chars[c].glyphs));
    return orphan([...new Set(candidates)].sort((a, b) => a - b),
      cluster.some(m => m.reason === "ambiguous") ? "ambiguous" : "reshaped");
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
  const repair = {
    ambiguous: "Choose the intended occurrence explicitly or remove its override in this transaction.",
    removed: "Choose a surviving part explicitly or remove the deleted part's override in this transaction.",
    reshaped: "Select the new glyphs explicitly or target the complete character cluster.",
  };
  throw new InkError("part_orphaned", `The edit left ${kind}[${index}] ${match.reason}.`,
    { kind, index, reason: match.reason, text: old[index].text, range: old[index].range,
      candidates: match.candidates.map(i => ({ index: i, range: next[i].range })) }, repair[match.reason]);
}
