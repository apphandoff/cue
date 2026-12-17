import { z } from "zod";
import type { Project } from "./schema.js";

export const defaults = {
  accent: "#ffb82e", bg: "#101215", surface: "#efece3", ink: "#faf8ee", ink_muted: "#aaa9a2", glow: "#ffd68a",
  font_hero: "Anton", font_body: "Inter", font_accent: "Fraunces",
  grain_intensity: 0.055, shadow_opacity: 0.38, corner_radius: 18, vignette: 0.25,
};
export const tokenKey = z.string().regex(/^\$?[a-zA-Z_][\w]*$/);
export const tokenValue = z.union([z.string().min(1), z.number()]);
export const tokenSchema = z.record(tokenKey, tokenValue);
export type Tokens = z.infer<typeof tokenSchema>;

export function palette(input: Tokens = {}): Tokens {
  const out: Tokens = { ...defaults };
  for (const [k, v] of Object.entries(input)) {
    const name = k.replace(/^\$/, "");
    if (["constructor", "__proto__", "prototype"].includes(name)) throw new Error("invalid token " + k);
    out[name] = v;
  }
  return out;
}

const reference = /^\$[a-zA-Z_]\w*$/;
export function lookup(tokens: Tokens, ref: string, path: string[] = []): string | number {
  const key = ref.slice(1);
  if (!Object.hasOwn(tokens, key)) throw new Error("unknown style token " + ref);
  if (path.includes(key)) throw new Error("token cycle " + [...path, key].join(" → "));
  const v = tokens[key];
  return typeof v === "string" && reference.test(v) ? lookup(tokens, v, [...path, key]) : v;
}

export function checkTokens(t: Tokens) {
  for (const name of Object.keys(t)) {
    const v = lookup(t, "$" + name);
    if (!Object.hasOwn(defaults, name)) continue;
    if (typeof defaults[name as keyof typeof defaults] !== typeof v) throw new Error("wrong type for $" + name);
    if (typeof v === "number" && (v < 0 || (name !== "corner_radius" && v > 1))) throw new Error("invalid surface value $" + name);
    if (typeof v === "string" && !name.startsWith("font_") && !/^(#[\da-f]{3,4}|#[\da-f]{6}|#[\da-f]{8}|(?:rgb|hsl|oklch)a?\(.+\)|[a-z]+)$/i.test(v))
      throw new Error("invalid color for $" + name);
  }
}

// Keep authored JSON symbolic, including numbers. Validate the evaluated view with
// the ordinary Zod schema, then put references back at their exact original paths.
// Never substitute an ID, caption, source path, or an unevaluated recipe.
const literal = /^(?:id|.*_id|.*_ids|ref|key|src|text|content|name|label|glsl|tokens|macros|template|exposed_dials|space|slots|bindings_data|font_url|d|prefix|suffix)$/;
type Dict = Record<string, unknown>;
type Ref = { path: string[]; ref: string };
function substitute(v: unknown, t: Tokens, refs?: Ref[], path: string[] = []): unknown {
  if (typeof v === "string" && reference.test(v)) {
    if (refs) refs.push({ path, ref: v });
    return lookup(t, v);
  }
  if (v === null || typeof v !== "object") return v;
  const next = Array.isArray(v) ? [...v] : { ...v };
  for (const [k, x] of Object.entries(next)) if (!literal.test(k) && (typeof x === "object" || (typeof x === "string" && x[0] === "$"))) {
    (next as Dict)[k] = substitute(x, t, refs, refs ? [...path, k] : path);
  }
  return next;
}

export function parseStyled<S extends z.ZodType>(schema: S, raw: unknown, t: Tokens, validate?: (resolved: z.infer<S>) => void): z.infer<S> {
  const refs: Ref[] = [];
  const data = schema.parse(substitute(raw, t, refs));
  validate?.(data);
  for (const {path, ref} of refs) {
    const at = path.slice(0, -1).reduce((o, k) => o?.[k] as Dict, data as Dict);
    const key = path.at(-1)!;
    if (at && Object.hasOwn(at, key)) at[key] = ref;
  }
  return data;
}

// Project snapshots are immutable at render time. Avoid resolving the entire
// movie for every frame, but permit an in-memory theme change between renders.
const evaluated = new WeakMap<Project, { key: string; value: Project }>();
export function evaluateProject(p: Project): Project {
  const key = JSON.stringify(p.tokens);
  const prev = evaluated.get(p);
  if (prev?.key === key) return prev.value;
  const value = substitute(p, palette(p.tokens)) as Project;
  const entry = { key, value };
  evaluated.set(p, entry);
  evaluated.set(value, entry);
  return value;
}
