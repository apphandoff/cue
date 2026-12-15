// Opt-in English CPU recognizer. Only model weights leave the model hub. PCM stays in memory here.
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { cueDir, ensureDir } from "../store.js";
import type { Word } from "./hear.js";

export const COMPACT_EN = "whisper-tiny.en-q4_0-24s";
const url = "https://huggingface.co/Pomni/whisper-tiny.en-ggml-allquants/resolve/e48392c8bf4f2051e6761a4334fce6b0661b7a3d/ggml-tiny.en-q4_0.bin";
const sha256 = "674e157633e592b7393312931a852f70e6e99b5e14ce5bd7979bc2fcba5a08a7";
const valid = (b: Buffer) => b.length === 24_874_571 && createHash("sha256").update(b).digest("hex") === sha256;

async function weights(root: string) {
  // Accept a project-local copy for portable/offline jobs. Share downloaded weights
  // with subsequent projects using the same Transformers file cache as the matte model.
  const projectFile = path.join(cueDir(root, "cache", "models"), COMPACT_EN + ".bin");
  if (fs.existsSync(projectFile) && valid(fs.readFileSync(projectFile))) return projectFile;
  const { env } = await import("@huggingface/transformers");
  let file = projectFile;
  if (env.useFSCache && env.cacheDir) {
    const shared = path.join(env.cacheDir, "cue", COMPACT_EN + ".bin");
    if (fs.existsSync(shared) && valid(fs.readFileSync(shared))) return shared;
    try {
      fs.accessSync(ensureDir(path.dirname(shared)), fs.constants.W_OK);
      file = shared;
    } catch { /* Read-only package install. Use the project's cache. */ }
  }
  if (!env.allowRemoteModels) throw new Error(`compact-en needs cached model weights at ${file}`);
  ensureDir(path.dirname(file));
  // GGML Tiny.en stores 1,500 positions (30 s) x 384 floats. Keep the first 1,200 (24 s).
  // The two range reads omit six unused seconds of positional embeddings entirely.
  const name = "encoder.positional_embedding", offset = 1_274_431;
  const data = offset + name.length, row = 384 * 4, positions = 1200;
  async function range(first: number, last: number) {
    const res = await fetch(url, { headers: { Range: `bytes=${first}-${last}` }, signal: AbortSignal.timeout(120_000) });
    if (res.status !== 206 || res.headers.get("content-range") !== `bytes ${first}-${last}/25335371`) {
      await res.body?.cancel();
      throw new Error(`compact-en weight range unavailable (HTTP ${res.status})`);
    }
    return Buffer.from(await res.arrayBuffer());
  }
  const head = await range(0, data + positions * row - 1);
  if (head.indexOf(name) !== offset || head.readInt32LE(8) !== 1500 || head.readInt32LE(offset - 4) !== 1500) {
    throw new Error("unexpected Tiny.en model header");
  }
  head.writeInt32LE(positions, 8); // n_audio_ctx
  head.writeInt32LE(positions, offset - 4); // matching tensor shape
  const model = Buffer.concat([head, await range(data + 1500 * row, 25_335_370)]);
  if (!valid(model)) throw new Error("compact-en model checksum mismatch");
  const tmp = file + "." + randomUUID();
  try {
    fs.writeFileSync(tmp, model);
    fs.renameSync(tmp, file);
  } finally { fs.rmSync(tmp, { force: true }); }
  return file;
}

type Token = { text: string; t0: number; t1: number; tDtw: number };
interface Context {
  transcribeData(audio: Buffer, opts: object): { promise: Promise<{ segments: { tokens: Token[] }[] }> };
  release(): Promise<void>;
}

/** Pick the quietest 100 ms boundary between 12 and 18 seconds, leaving decoder headroom. */
function chunkEnd(pcm: Int16Array, start: number) {
  if (pcm.length <= start + 18 * 16000) return pcm.length;
  let best = Infinity, end = start + 12 * 16000;
  for (let i = end; i <= start + 18 * 16000; i += 320) {
    let energy = 0;
    for (let j = i - 800; j < Math.min(i + 800, pcm.length); j++) energy += pcm[j] ** 2;
    if (energy < best) { best = energy; end = i; }
  }
  return end;
}

export async function compactEnglish(root: string, pcm: Int16Array): Promise<Word[]> {
  // Install just the current platform's CPU binding, without the optional CUDA and Vulkan bundles.
  const binding = `@fugood/node-whisper-${process.platform}-${process.arch}`;
  const { WhisperContext } = createRequire(import.meta.url)(binding) as { WhisperContext: new (opts: object) => Context };
  const context = await new WhisperContext({ filePath: await weights(root), useGpu: false, useFlashAttn: false,
    dtwAheadsPreset: "tiny.en", maxModelBytes: 25_000_000 });
  const words: Word[] = [];
  try {
    for (let start = 0, end; start < pcm.length; start = end) {
      end = chunkEnd(pcm, start);
      const audio = Buffer.from(pcm.buffer, pcm.byteOffset + start * 2, (end - start) * 2);
      const { segments } = await context.transcribeData(audio, { language: "en", maxThreads: Math.min(os.availableParallelism(), 4),
        tokenTimestamps: true, includeTokens: true, temperature: 0 }).promise;
      let last: Word | undefined;
      for (const { tokens } of segments) {
        for (const t of tokens) {
          const text = t.text.trim();
          if (!text) continue;
          const at = Math.floor(start / 16);
          const edge = at + (t.tDtw > 0 ? t.tDtw : t.t1);
          if (last && !/^\s/.test(t.text)) {
            last.text += text;
            if (/\w/.test(text)) last.end_ms = Math.max(last.end_ms, Math.min(Math.floor(end / 16), edge));
          } else {
            // DTW locates token boundaries. Do not stretch a word over a long preceding silence.
            const start_ms = Math.max(last?.end_ms ?? at, Math.min(at + t.t0, edge - 60), edge - 650);
            const end_ms = Math.min(Math.floor(end / 16), Math.max(start_ms + 20, edge));
            if (end_ms <= start_ms) continue;
            last = { text, start_ms, end_ms };
            words.push(last);
          }
        }
      }
    }
  } finally { await context.release(); }
  return words;
}
