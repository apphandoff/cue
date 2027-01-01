// harfbuzzjs 1.6.4 exposes native destructors only to its finalizer. Keep
// the finalizer as a fallback, and unregister it before explicit release.
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";

const file = new URL(import.meta.resolve("harfbuzzjs"));
const source = readFileSync(file, "utf8");
const hash = createHash("sha256").update(source).digest("hex");
if (hash === "fded9ba60b6954a97f411cf6fce6e17963a07d2f40d1cefb3a42a03dc9665bb5") process.exit(0);
if (hash !== "16016989059a6600a1b82b42f61b494c776db02dec49bf645af65b8a5e599bf9")
  throw Error("Review native lifetimes before updating harfbuzzjs from 1.6.4.");

// referenceTable creates another native blob not registered with the GC.
// Copy the table before releasing that reference.
const patched = source
  .replace("registry.register(obj, () => destroy(ptr));", `registry.register(obj, () => destroy(ptr), obj);
  obj.destroy = function() {
    if (registry.unregister(this)) {
      destroy(ptr);
      this.ptr = 0;
    }
  };`)
  .replace("if (!length) return;\n\t\tconst blobptr", "try {\n\t\tif (!length) return;\n\t\tconst blobptr")
  .replace("return Module.HEAPU8.subarray(blobptr, blobptr + length);",
           "return Module.HEAPU8.slice(blobptr, blobptr + length);\n\t\t} finally { exports.hb_blob_destroy(blob); }");
writeFileSync(file, patched);
