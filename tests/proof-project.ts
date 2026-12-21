import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/** Legacy projects need a local assets tree. A hard link would change the
 * source's ctime both on creation and on teardown, invalidating every open
 * project that uses the same media. Prefer a symlink, then a private clone. */
export function linkAsset(src: string, dst: string): void {
  if (fs.existsSync(dst)) return;
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  try { fs.symlinkSync(src, dst); }
  catch { fs.copyFileSync(src, dst, fs.constants.COPYFILE_FICLONE | fs.constants.COPYFILE_EXCL); }
}
export const TALK = "assets/test-onto/IBl0wFSfAHpIyb7P.mp4"; // 1920×1080 25fps talking head, AAC
export const CAFE = "assets/test-onto/Man_working_in_coffee_shop_c2b7a449.mp4"; // 1280×720 24fps, audio
export const STUDIO = "assets/test-onto/clip (2).mp4"; // 1280×720 30fps, no audio
export const PODCAST = "assets/test-onto/clip (1).mp4"; // 1080×1920 30fps, no audio
