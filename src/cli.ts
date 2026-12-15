#!/usr/bin/env node
// cue v0.2 CLI: `cue <tool> [--json '{...}'] [--project <dir>] [--<arg> <value> ...]`. Prints JSON to stdout.
import { z } from "zod";
import { EditError } from "./ops.js";
import { TOOLS, callTool, shutdown } from "./tools.js";

const USAGE = `cue v0.2 — deterministic AI-native video editor

usage:
  cue <tool> [--json '<args as JSON>'] [--project <dir>] [--<arg> <value> ...]
  cue tools                 list tools with their input schemas (JSON)
  cue help <tool>           describe one tool

Scalar flags are parsed as JSON when possible (--time_ms 1500, --count 9),
otherwise kept as strings. --json is merged first, then flags override it.

tools:
${TOOLS.map((t) => `  ${t.name.padEnd(18)} ${t.description.split(". ")[0].slice(0, 96)}`).join("\n")}
`;

function parseArgv(argv: string[]): { tool?: string; args: Record<string, unknown> } {
  const [tool, ...rest] = argv;
  const args: Record<string, unknown> = {};
  const flags: Record<string, unknown> = {};
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (!a.startsWith("--")) throw new Error(`unexpected argument "${a}"`);
    const eq = a.indexOf("=");
    const key = (eq > 0 ? a.slice(2, eq) : a.slice(2)).replace(/-/g, "_");
    const raw = eq > 0 ? a.slice(eq + 1) : rest[i + 1] !== undefined && !rest[i + 1].startsWith("--") ? rest[++i] : "true";
    if (key === "json") {
      const parsed = JSON.parse(raw);
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error("--json must be a JSON object");
      Object.assign(args, parsed);
      continue;
    }
    let v: unknown = raw;
    try { v = JSON.parse(raw); } catch { /* keep string */ }
    flags[key] = v;
  }
  return { tool, args: { ...args, ...flags } };
}

async function main(): Promise<number> {
  const argv = process.argv.slice(2);
  if (!argv.length || argv[0] === "--help" || argv[0] === "-h" || argv[0] === "help" && argv.length === 1) { process.stdout.write(USAGE); return 0; }
  if (argv[0] === "tools") {
    process.stdout.write(JSON.stringify(TOOLS.map((t) => ({ name: t.name, description: t.description, input_schema: z.toJSONSchema(t.input as z.ZodType, { io: "input" }) })), null, 2) + "\n");
    return 0;
  }
  if (argv[0] === "help") {
    const t = TOOLS.find((x) => x.name === argv[1]);
    if (!t) { process.stderr.write(`unknown tool "${argv[1]}"\n`); return 2; }
    process.stdout.write(JSON.stringify({ name: t.name, description: t.description, input_schema: z.toJSONSchema(t.input as z.ZodType, { io: "input" }) }, null, 2) + "\n");
    return 0;
  }
  let parsed: ReturnType<typeof parseArgv>;
  try { parsed = parseArgv(argv); } catch (e) { process.stderr.write(`${(e as Error).message}\n\n${USAGE}`); return 2; }
  try {
    const result = await callTool(parsed.tool!, parsed.args);
    if (parsed.tool === "export_mp4" || parsed.tool === "render_filmstrip") process.stderr.write("\n");
    process.stdout.write(JSON.stringify(result, null, 2) + "\n");
    if (parsed.tool === "preview_serve") {
      process.stderr.write(`preview running at ${(result as { url: string }).url} — Ctrl-C to stop\n`);
      await new Promise<void>((r) => process.once("SIGINT", () => r()));
    }
    return 0;
  } catch (e) {
    const err = e as Error;
    const body: Record<string, unknown> = { ok: false, error: err.message };
    if (e instanceof EditError) { body.op_index = e.op_index; body.op = e.op_name; body.rolled_back = true; }
    process.stdout.write(JSON.stringify(body, null, 2) + "\n");
    return 1;
  } finally {
    await shutdown();
  }
}

main().then((code) => process.exit(code), (e) => { process.stderr.write(`${(e as Error).stack}\n`); process.exit(1); });
