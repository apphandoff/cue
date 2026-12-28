import { spawn } from "node:child_process";
import { pipeline } from "node:stream/promises";




export interface RunResult { code: number; stdout: Buffer; stderr: string }

/** Run a binary with args (no shell). Rejects with stderr tail on non-zero exit unless allowFail. */
export function run(bin: string, args: string[], opts: { allowFail?: boolean; input?: Buffer | AsyncIterable<Buffer>; signal?:AbortSignal; cwd?: string } = {}): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const p = spawn(bin, args, { windowsHide:true, signal:opts.signal, cwd: opts.cwd, stdio: ["pipe", "pipe", "pipe"] });
    const out: Buffer[] = [];
    let err = "";
    p.stdout.on("data", (d: Buffer) => out.push(d));
    p.stderr.on("data", (d: Buffer) => { err += d.toString(); if (err.length > 4_000_000) err = err.slice(-2_000_000); });
    p.on("error", (e) => reject(new Error(`${bin} failed to start: ${e.message} (is it on PATH?)`)));
    p.on("close", (code) => {
      const r = { code: code ?? -1, stdout: Buffer.concat(out), stderr: err };
      if (code !== 0 && !opts.allowFail) reject(new Error(`${bin} exited ${code}: ${err.trim().split("\n").slice(-6).join(" | ")}`));
      else resolve(r);
    });
    if (opts.input && !Buffer.isBuffer(opts.input)) {
      pipeline(opts.input,p.stdin).catch(e=>{p.kill();reject(e);});
    } else p.stdin.end(opts.input);
  });
}

export async function checkBinaries(): Promise<{ ffmpeg: string; ffprobe: string }> {
  const a = await run("ffmpeg", ["-hide_banner", "-version"]);
  const b = await run("ffprobe", ["-hide_banner", "-version"]);
  return { ffmpeg: a.stdout.toString().split("\n")[0], ffprobe: b.stdout.toString().split("\n")[0] };
}


