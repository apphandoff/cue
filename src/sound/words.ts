export function normalizeWord(word: string) {
  return word.normalize("NFKC").toLocaleLowerCase("und")
    .replace(/[’‘ʼ]/gu, "'").replace(/(^[^\p{L}\p{M}\p{N}]+|[^\p{L}\p{M}\p{N}]+$)/gu, "")
    .replace(/\s+/gu, " ");
}


import type { TimedToken } from "./types.js";

/** Preserve IDs only for unique, time-overlapping word matches that keep source
 * order. A duplicate with ambiguous support never steals the old binding. */
export function survivingTokenIds(previous: readonly TimedToken[], next: readonly TimedToken[]) {
  const old = previous.slice().sort((a,b) => a.startSample - b.startSample || a.endSample - b.endSample);
  const order = next.map((token, index) => ({ token, index })).sort((a,b) =>
    a.token.startSample - b.token.startSample || a.token.endSample - b.token.endSample);
  const candidates: { next: number; old: number }[] = [];
  const occupied = new Set(next.map(t => t.id).filter(Boolean));
  const used = new Map<number, number>();
  let first = 0;
  for (const { token, index } of order) {
    if (token.id) continue;
    while (first < old.length && old[first].endSample <= token.startSample) first++;
    const matches: number[] = [];
    for (let i = first; i < old.length && old[i].startSample < token.endSample; i++) {
      const prior = old[i];
      if (!prior.id || occupied.has(prior.id) || prior.endSample <= token.startSample ||
          prior.speaker !== token.speaker || normalizeWord(prior.original) !== normalizeWord(token.original)) continue;
      matches.push(i);
      used.set(i, (used.get(i) ?? 0) + 1);
    }
    if (matches.length === 1) candidates.push({ next: index, old: matches[0] });
  }
  const unique = candidates.filter(x => used.get(x.old) === 1);
  const future = new Array<number>(unique.length);
  let min = Infinity;
  for (let i = unique.length - 1; i >= 0; i--) {
    future[i] = min;
    min = Math.min(min, unique[i].old);
  }
  const ids = next.map(t => t.id);
  let max = -1;
  for (const [i, match] of unique.entries()) {
    if (max < match.old && match.old < future[i]) ids[match.next] = old[match.old].id;
    max = Math.max(max, match.old);
  }
  return ids;
}
