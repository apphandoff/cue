export function normalizeWord(word: string) {
  return word.normalize("NFKC").toLocaleLowerCase("und")
    .replace(/[’‘ʼ]/gu, "'").replace(/(^[^\p{L}\p{M}\p{N}]+|[^\p{L}\p{M}\p{N}]+$)/gu, "")
    .replace(/\s+/gu, " ");
}
