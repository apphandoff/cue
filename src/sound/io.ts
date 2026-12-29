import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { createReadStream, closeSync, openSync, readSync, writeSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HZ, SoundError, type AudioSource } from "./types.js";

export function fingerprint(data: unknown) {
  return createHash("sha256").update(JSON.stringify(data)).digest("hex");
}

export async function fileHash(path: string, signal?: AbortSignal) {
  const hash = createHash("sha256");
  for await (const b of createReadStream(path, { signal })) hash.update(b);
  return hash.digest("hex");
}

/** Helpers only write media to regular files. A failing process cannot print a transcript,
 * audio bytes, an access token or a raw provider exception to the command transport. */
export async function child(
  executable: string, args: string[], signal?: AbortSignal,
): Promise<string> {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const worker = spawn(executable, args, {
      windowsHide: true, env: { ...process.env, GROQ_API_KEY: undefined }, stdio: ["ignore", "pipe", "pipe"], signal,
    });
    let error: Error | undefined;
    let text = "";
    worker.stderr.resume();
    worker.stdout.setEncoding("utf8").on("data", (data: string) => {
      if (text.length < 8192) text += data.slice(0, 8192 - text.length);
    });
    worker.on("error", (reason) => { error = reason; });
    worker.on("close", (code) => {
      if (signal?.aborted) return reject(signal.reason);
      if (error) return reject(new SoundError("provider_unavailable", "Cannot start " + executable + "."));
      if (code !== 0) return reject(new SoundError(
        executable === "ffmpeg" ? "audio_decode_failed" : "analysis_failed",
        executable + " failed with exit status " + code + ".",
        undefined, "Check the selected audio stream and local runtime.",
      ));
      resolve(text);
    });
  });
}

export function validateSource(source: AudioSource) {
  if (!(source.channels > 0)) throw new SoundError("stream_missing", "Source has no audio stream.");
  if (![1, 2].includes(source.channels)) {
    throw new SoundError("channel_layout", "Cue requires mono or stereo input.",
      undefined, "Register an explicit mono or stereo downmix.");
  }
  if (!Number.isSafeInteger(source.origin ?? 0) ||
      source.stream != null && (!Number.isInteger(source.stream) || source.stream < 0)) {
    throw new SoundError("timing_missing", "Invalid audio stream index or origin.");
  }
}

export function checkRange(a: number, b: number, node?: string) {
  if (!Number.isSafeInteger(a) || !Number.isSafeInteger(b) || a >= b) {
    throw new SoundError("sample_range", "Expected an increasing half-open interval on the 48 kHz grid.", node);
  }
}

export function writeFully(fd: number, buf: Uint8Array) {
  for (let at = 0; at < buf.byteLength;) {
    const n = writeSync(fd, buf, at, buf.byteLength - at);
    if (n === 0) throw new SoundError("audio_write_failed", "Cannot write output audio.");
    at += n;
  }
}

export function asBytes(floats: Float32Array) {
  return Buffer.from(floats.buffer, floats.byteOffset, floats.byteLength);
}

/** Absolute sample reads include real stream gaps and source lead/lag as silence.
 * File-backed storage bounds RAM even when a range needs sidechain preroll. */
export class Plane {
  private readonly fd: number;
  constructor(
    readonly path: string, readonly channels: number, readonly origin: number,
    readonly samples: number, readonly digest: string,
  ) {
    this.fd = openSync(path, "r");
  }
  read(start: number, length: number) {
    const n = this.channels;
    const floats = new Float32Array(length * n);
    const a = Math.max(start, this.origin);
    const b = Math.min(start + length, this.origin + this.samples);
    if (b <= a) return floats;
    const bytes = asBytes(floats);
    const count = (b - a) * n * 4;
    for (let at = 0; at < count;) {
      const got = readSync(this.fd, bytes, (a - start) * n * 4 + at, count - at, (a - this.origin) * n * 4 + at);
      if (!got) throw new SoundError("audio_corrupt", "Decoded PCM ended before its verified sample count.");
      at += got;
    }
    return floats;
  }
  close() { closeSync(this.fd); }
}

let toolVersion: string | undefined;

export class AudioSession {
  private readonly planes = new Map<string, Plane>();
  private readonly hashes = new Map<string, string>();

  private constructor(readonly dir: string, readonly cache?: string, readonly signal?: AbortSignal) {}

  static async open(cacheDir?: string, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const cache = cacheDir && join(cacheDir, "pcm");
    if (cache) await mkdir(cache, { recursive: true });
    const dir = await mkdtemp(join(cache || tmpdir(), "cue-audio-"));
    return new AudioSession(dir, cache, signal);
  }

  async close() {
    for (const plane of this.planes.values()) plane.close();
    await rm(this.dir, { recursive: true, force: true, maxRetries: 3 });
  }

  async decode(source: AudioSource) {
    validateSource(source);
    const { path, stream, channels, origin = 0 } = source;
    const identity = source.digest || this.hashes.get(path) || await fileHash(path, this.signal);
    this.hashes.set(path, identity);
    toolVersion ??= await child("ffmpeg", ["-version"], this.signal);
    const key = fingerprint(["decode-v2", toolVersion, identity, stream, channels, origin]);
    return this.materialize(key, channels, origin, async (dest) => {
      // Timestamp rebasing happens after priming/skip handling. Restore the shared
      // stream origin in Plane, including any edit-list gap before audio begins.
      const graph = "asetpts=PTS-STARTPTS,aresample=" + HZ + ":async=1:first_pts=0:min_hard_comp=0.000020833333";
      await child("ffmpeg", [
        "-nostdin", "-v", "error", "-xerror", "-i", path, "-map", stream == null ? "0:a:0" : "0:" + stream,
        "-vn", "-sn", "-dn", "-af", graph, "-ac", String(channels), "-ar", String(HZ),
        "-c:a", "pcm_f32le", "-f", "f32le", "-y", dest,
      ], this.signal);
    });
  }

  async materialize(
    key: string, channels: number, origin: number, produce: (dest: string) => Promise<void>,
  ): Promise<Plane> {
    const existing = this.planes.get(key);
    if (existing) return existing;
    const path = join(this.cache || this.dir, key + ".f32");
    const meta = path + ".json";
    const bind = (samples: number, digest: string) => {
      const plane = new Plane(path, channels, origin, samples, digest);
      this.planes.set(key, plane);
      return plane;
    };
    if (this.cache) {
      try {
        const entry = JSON.parse(await readFile(meta, "utf8"));
        if ((await stat(path)).size === entry.samples * channels * 4 &&
            entry.digest === await fileHash(path, this.signal)) return bind(entry.samples, entry.digest);
      } catch (e) {
        if (!(e instanceof SyntaxError) && (e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
      }
    }
    const work = join(this.dir, randomUUID() + ".f32");
    await produce(work);
    this.signal?.throwIfAborted();
    const samples = (await stat(work)).size / (channels * 4);
    if (!Number.isInteger(samples) || samples <= 0) {
      throw new SoundError("audio_empty", "Audio stream produced no complete PCM frames.");
    }
    const digest = await fileHash(work, this.signal);
    await rename(work, path);
    if (this.cache) {
      await writeFile(work + ".json", JSON.stringify({ samples, digest }));
      await rename(work + ".json", meta);
    }
    return bind(samples, digest);
  }
}
