import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, mkdtemp, rename, rm, stat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { pipeline } from "node:stream/promises";
import { checkAbort, CueError, fail } from "../errors.js";

interface RunOptions {
  input?: AsyncIterable<Buffer>;
  signal?: AbortSignal;
  /** Optional streamed stderr inspection. The bounded tail remains available. */
  line?: (line: string) => void;
}

/** No shell. Only FFprobe JSON, version/help text or FFmpeg null-sink diagnostics
 * may leave the subprocess through these pipes. Wait for child exit even on abort
 * so Windows can release the file before temporary output is removed. */
export async function mediaCommand(command: string[], opts: RunOptions = {}) {
  checkAbort(opts.signal);
  const [bin, ...args] = command;
  const child = spawn(bin, args, { windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
  let startError: Error | undefined, writeError: unknown, inspectError: unknown;
  const stop = () => { if (child.exitCode == null && !child.killed) child.kill(); };
  opts.signal?.addEventListener("abort", stop, { once: true });
  const done = new Promise<number | null>(resolve => {
    child.on("error", e => { startError = e; });
    child.once("close", resolve);
  });
  const chunks: Buffer[] = [];
  child.stdout.on("data", (b: Buffer) => { chunks.push(b); });
  const tail: string[] = [];
  const lines = createInterface({ input: child.stderr, crlfDelay: Infinity });
  lines.on("line", line => {
    if (tail.length >= 128) tail.shift();
    tail.push(line);
    if (opts.line && !inspectError) {
      try { opts.line(line); }
      catch (e) { inspectError = e; stop(); }
    }
  });
  let writer: Promise<void> | undefined;
  if (opts.input) {
    // Keep the writer bounded by the pipe's high water mark. The async iterator
    // receives return() on process failure. Abort need not await a slow producer.
    writer = pipeline(opts.input, child.stdin, { signal: opts.signal }).catch(e => {
      writeError = e; stop();
    });
  } else child.stdin.end();
  const status = await done;
  if (status === 0 && writer && !opts.signal?.aborted) await writer;
  opts.signal?.removeEventListener("abort", stop);
  checkAbort(opts.signal);
  if (inspectError) throw inspectError;
  if (startError) fail("binary_missing", "Could not launch " + bin + ".", {
    repair: "Install FFmpeg and ffprobe on the backend PATH.",
  }, 3);
  if (writeError instanceof CueError) throw writeError;
  if (writeError && (writeError as NodeJS.ErrnoException).code !== "EPIPE") throw writeError;
  if (status !== 0 || writeError) fail("delivery_failed", bin + " could not finish the media operation.", {
    observed: { status, error: tail.slice(-5).join("\n").slice(-1200) },
    repair: "Check the input streams, codec support, available disk and the output path.",
  }, 4);
  return { text: Buffer.concat(chunks).toString("utf8"), log: tail.join("\n") };
}

async function hashFile(path: string, signal?: AbortSignal) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path, { signal })) hash.update(chunk);
  return hash.digest("hex");
}

/** Work and target share a volume. There is no intermediate visible movie. */
export async function publish<T>(
  target: string, signal: AbortSignal | undefined, build: (temp: string, dir: string) => Promise<T>,
) {
  checkAbort(signal);
  const dest = resolve(target);
  await mkdir(dirname(dest), { recursive: true });
  const dir = await mkdtemp(join(dirname(dest), ".cue-export-"));
  const temp = join(dir, "output.mp4");
  try {
    const result = await build(temp, dir);
    checkAbort(signal);
    const bytes = (await stat(temp)).size;
    const digest = await hashFile(temp, signal);
    checkAbort(signal);
    await rename(temp, dest);
    return { ...result, path: dest, digest, bytes };
  } catch (error) {
    checkAbort(signal);
    throw error;
  } finally { await rm(dir, { recursive: true, force: true, maxRetries: 5 }); }
}
