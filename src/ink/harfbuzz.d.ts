import "harfbuzzjs";

// Paired with the version-pinned patch in patch-harfbuzz.mjs.
declare module "harfbuzzjs" {
  interface Blob { destroy(): void }
  interface Face { destroy(): void }
  interface Font { destroy(): void }
  interface Buffer { destroy(): void }
}
