import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { inflateSync } from "node:zlib";
import * as hb from "harfbuzzjs";
import { InkError } from "./error.js";
import { fromCommands, type Outline } from "./outline.js";

const require = createRequire(import.meta.url);
const decompress: (bytes: Uint8Array) => Promise<Uint8Array> = require("wawoff2/decompress.js");
const maxSize = 128 * 1024 * 1024;

export interface FontDescriptor {
  path?: string;
  fontPackage?: string;
  weight?: number;
  style?: "normal" | "italic";
  subset?: string;
  face?: number;
  variations?: Record<string, number>;
  fallback?: string[];
}

/** JSON-safe, including the actual file digest rather than decompressed table bytes. */
export interface FontRef extends FontDescriptor {
  path: string;
  digest: string;
  face: number;
  bytes: number;
  upem: number;
  variations: Record<string, number>;
  family: string;
  engine: typeof shapingRuntime;
}

export const shapingRuntime = {
  harfbuzz: hb.versionString(), unicode: process.versions.unicode, icu: process.versions.icu,
  bidi: "bidi-js/1.1.0", script: "Unicode/17.0",
};
export interface FontState {
  face: hb.Face;
  font: hb.Font;
  outlines: Map<number, Outline>;
}
// An open project can outlive cache eviction. Retain only JS bytes with
// its references so an old handle can reopen a face synchronously.
const sources = new WeakMap<FontRef, Buffer>();
const recent = new Map<string, FontState & { bytes: Buffer }>();

function key({ digest, face, variations }: FontRef) {
  return JSON.stringify([digest, face, Object.entries(variations).sort()]);
}

export function loadedFont(ref: FontRef): FontState {
  const found = recent.get(key(ref));
  if (found) return found;
  const bytes = sources.get(ref);
  if (!bytes) {
    throw new InkError("font_not_loaded", "The pinned font is not loaded.", { digest: ref.digest },
      "Load the registered font before shaping this run.");
  }
  return activate(bytes, ref.face, () => ref).state;
}

function invalid(message: string, observed: Record<string, unknown> = {}): never {
  throw new InkError("font_invalid", message, observed,
    "Provide a readable TTF, OTF, TTC, WOFF, or WOFF2 file and a valid face index.");
}
function unavailable(message: string, observed: Record<string, unknown>): never {
  throw new InkError("font_variant_missing", message, observed,
    "Choose an installed style, weight and subset, or register the intended face directly.");
}

async function packaged(input: FontDescriptor): Promise<string> {
  const name = input.fontPackage ?? "";
  const match = /^@fontsource(-variable)?\/([a-z0-9-]+)$/.exec(name);
  if (!match) unavailable("Expected an installed Fontsource package.", { fontPackage: name });
  let directory: string;
  try { directory = path.join(path.dirname(require.resolve(name + "/package.json")), "files"); }
  catch {
    throw new InkError("font_package_missing", "Font package is not installed.", { fontPackage: name },
      "Install the pinned font package or register the actual font file.");
  }
  const subset = input.subset ?? "latin", style = input.style ?? "normal";
  if (!/^[a-z0-9-]+$/.test(subset)) unavailable("Invalid font subset.", { subset });
  const files = await fs.readdir(directory);
  // These variant names distinguish available axis sets within the same face.
  // Always choose the most complete set. No substitution of style, weight or subset.
  const variants = match[1] ? ["full", "standard", "wght"] : [String(input.weight ?? 400)];
  for (const variant of variants) {
    const file = `${match[2]}-${subset}-${variant}-${style}.woff2`;
    if (files.includes(file)) return path.join(directory, file);
  }
  return unavailable("Requested font variant is not installed.", { fontPackage: name, subset, style, weight: input.weight });
}

async function source(file: string): Promise<{ bytes: Buffer; digest: string }> {
  let bytes: Buffer;
  try {
    const stat = await fs.stat(file);
    if (stat.size > maxSize || !stat.isFile()) invalid("Invalid font resource.", { path: file, bytes: stat.size });
    bytes = await fs.readFile(file);
  } catch (error) {
    if (error instanceof InkError) throw error;
    throw new InkError("asset_missing", "Cannot read the registered font.", { path: file },
      "Relink the registered font to a readable file with the same bytes.");
  }
  return { bytes, digest: createHash("sha256").update(bytes).digest("hex") };
}

/** Restore a WOFF1 table directory and the individually zlib-compressed tables. */
function woff(bytes: Buffer): Buffer {
  const count = bytes.readUInt16BE(12), size = bytes.readUInt32BE(16);
  if (!count || 44 + count * 20 > bytes.length || size < 12 + count * 16) invalid("Invalid WOFF directory.");
  const font = Buffer.alloc(size);
  bytes.copy(font, 0, 4, 8);
  const selector = Math.floor(Math.log2(count));
  font.writeUInt16BE(count, 4);
  font.writeUInt16BE(16 << selector, 6);
  font.writeUInt16BE(selector, 8);
  font.writeUInt16BE(count * 16 - (16 << selector), 10);
  let offset = 12 + count * 16;
  for (let i = 0; i < count; i++) {
    const entry = 44 + i * 20, dest = 12 + i * 16;
    const pos = bytes.readUInt32BE(entry + 4), compressed = bytes.readUInt32BE(entry + 8);
    const length = bytes.readUInt32BE(entry + 12);
    if (pos + compressed > bytes.length || offset + length > size || compressed > length) invalid("Invalid WOFF extent.");
    bytes.copy(font, dest, entry, entry + 4);
    bytes.copy(font, dest + 4, entry + 16, entry + 20);
    font.writeUInt32BE(offset, dest + 8);
    font.writeUInt32BE(length, dest + 12);
    const data = bytes.subarray(pos, pos + compressed);
    const raw = compressed < length ? inflateSync(data, { maxOutputLength: length }) : data;
    if (raw.length !== length) invalid("Damaged WOFF table.");
    raw.copy(font, offset);
    offset += (length + 3) & ~3;
  }
  return font;
}

async function unpack(bytes: Buffer, index: number): Promise<Buffer> {
  if (!Number.isSafeInteger(index) || index < 0) invalid("Invalid face index.", { index });
  try {
    if (bytes.length < 20) invalid("Font header is truncated.");
    const signature = bytes.toString("ascii", 0, 4);
    if (signature === "wOF2" || signature === "wOFF") {
      const size = bytes.readUInt32BE(16);
      if (size < 12 || size > maxSize) invalid("Invalid decompressed font size.", { size });
      bytes = signature === "wOF2" ? Buffer.from(await decompress(bytes)) : woff(bytes);
    }
    const count = bytes.toString("ascii", 0, 4) === "ttcf" ? bytes.readUInt32BE(8) : 1;
    if (index >= count) invalid("Face index is outside the font collection.", { index, count });
    return bytes;
  } catch (e) {
    if (e instanceof InkError) throw e;
    return invalid("Could not decompress or read font tables.");
  }
}

function axes(face: hb.Face, input: FontDescriptor): Record<string, number> {
  const metadata = face.getAxisInfos();
  const values = { ...input.variations };
  if (input.weight !== undefined) {
    if (!Number.isFinite(input.weight) || input.weight < 1 || input.weight > 1000) {
      unavailable("Font weight must be within 1…1000.", { weight: input.weight });
    }
    if (metadata.wght) {
      if (values.wght !== undefined && values.wght !== input.weight) {
        unavailable("Weight disagrees with the wght variation.", { weight: input.weight, wght: values.wght });
      }
      values.wght = input.weight;
    } else {
      const os2 = face.referenceTable("OS/2");
      const weight = os2 && os2.length >= 6 ? os2[4] * 256 + os2[5] : undefined;
      if (weight !== input.weight) unavailable("Static face has a different weight.", { weight, requested: input.weight });
    }
  }
  if (input.style !== undefined) {
    if (!["normal", "italic"].includes(input.style)) unavailable("Unknown face style.", { style: input.style });
    const italic = input.style === "italic";
    if (metadata.ital) {
      if (values.ital !== undefined && values.ital !== Number(italic)) {
        unavailable("Style disagrees with the ital variation.", { style: input.style, ital: values.ital });
      }
      values.ital = Number(italic);
    } else {
      const head = face.referenceTable("head")!;
      if (Boolean(head[45] & 2) !== italic) unavailable("Static face has a different style.", { requested: input.style });
    }
  }
  for (const [tag, value] of Object.entries(values)) {
    const axis = metadata[tag];
    if (!Object.hasOwn(metadata, tag) || !Number.isFinite(value) || value < axis.min || value > axis.max) {
      unavailable("Unsupported font variation.", { tag, value, axes: metadata });
    }
  }
  return Object.fromEntries(Object.entries(metadata).map(([tag, axis]) => [tag, values[tag] ?? axis.default]));
}

function activate(bytes: Buffer, index: number, identify: (face: hb.Face) => FontRef) {
  const blob = new hb.Blob(bytes);
  let face: hb.Face | undefined, font: hb.Font | undefined;
  try {
    face = new hb.Face(blob, index);
    if (!face.referenceTable("head") || !face.referenceTable("cmap") || !face.referenceTable("maxp")) {
      invalid("Missing required OpenType tables.");
    }
    const ref = identify(face), id = key(ref);
    let state = recent.get(id);
    if (!state) {
      font = new hb.Font(face);
      font.setVariations(Object.entries(ref.variations).map(([tag, value]) => new hb.Variation(tag, value)));
      font.setScale(face.upem, face.upem);
      if (recent.size >= 64) {
        const [old, evicted] = recent.entries().next().value!;
        recent.delete(old);
        evicted.font.destroy();
        evicted.face.destroy();
      }
      state = { face, font, bytes, outlines: new Map() };
      recent.set(id, state);
      face = font = undefined; // the cache now owns both handles
    }
    sources.set(ref, state.bytes);
    return { ref, state };
  } finally {
    font?.destroy();
    face?.destroy();
    blob.destroy();
  }
}

export async function resolveFont(input: FontDescriptor, root = process.cwd()): Promise<FontRef> {
  if (Boolean(input.path) === Boolean(input.fontPackage)) invalid("Supply one font path or package.");
  if (input.fallback !== undefined && (!Array.isArray(input.fallback) ||
      input.fallback.some(alias => typeof alias !== "string" || !alias))) invalid("Invalid fallback chain.");
  const file = input.path ? path.resolve(root, input.path) : await packaged(input);
  const { bytes, digest } = await source(file);
  const index = input.face ?? 0;
  return activate(await unpack(bytes, index), index, face => ({
    ...(input.fontPackage ? { fontPackage: input.fontPackage, subset: input.subset ?? "latin", style: input.style ?? "normal" } : {}),
    ...(input.weight !== undefined ? { weight: input.weight } : {}),
    ...(input.style !== undefined ? { style: input.style } : {}),
    ...(input.fallback ? { fallback: [...input.fallback] } : {}),
    path: file, digest, bytes: bytes.length, face: index, upem: face.upem,
    family: face.getName(16, "en") || face.getName(1, "en") || path.basename(file),
    variations: axes(face, input), engine: { ...shapingRuntime },
  })).ref;
}

/** Verify identity even on a warm hit. Never put native pointers in the project. */
export async function loadFont(ref: FontRef): Promise<FontRef> {
  const { bytes, digest } = await source(ref.path);
  if (digest !== ref.digest) throw new InkError("asset_changed", "Font bytes changed after registration.",
    { digest, expected: ref.digest, path: ref.path }, "Relink the original font or register a new alias.");
  if (Object.entries(shapingRuntime).some(([k, v]) => ref.engine?.[k as keyof typeof shapingRuntime] !== v)) {
    throw new InkError("shaping_version", "The pinned text shaping runtime differs.", { actual: shapingRuntime, required: ref.engine },
      "Use the pinned Node, Unicode and shaping versions to reopen the project.");
  }
  const state = recent.get(key(ref));
  if (state) sources.set(ref, state.bytes);
  else activate(await unpack(bytes, ref.face), ref.face, face => {
    axes(face, ref);
    return ref;
  });
  return ref;
}

export function glyphOutline(state: FontState, glyph: number): Outline {
  let outline = state.outlines.get(glyph);
  if (!outline) {
    outline = fromCommands(state.font.glyphToJson(glyph));
    if (state.outlines.size >= 4096) state.outlines.delete(state.outlines.keys().next().value!);
    state.outlines.set(glyph, outline);
  }
  return outline;
}
