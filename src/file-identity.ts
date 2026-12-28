import fs from "node:fs";

// Fast invalidation for derived metadata, including replacements which preserve
// the old length and modification time. Encoded content is keyed by SHA-256.
export function fileStamp(file:string) {
  const s=fs.statSync(file,{bigint:true,throwIfNoEntry:false});
  return s?.isFile()?[s.dev,s.ino,s.size,s.ctimeNs,s.mtimeNs].join("/"):"";
}
