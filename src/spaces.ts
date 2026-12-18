import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { safeName, slotSchema, spaceSchema, type Slot } from "./recipe.js";
import { ensureDir, parseProject, projectFile, readProject, snapshot, writeProject } from "./store.js";
import { checkedParse, findShot, mustItem, mustSound } from "./ops-core.js";
import { palette } from "./tokens.js";
import { type Project } from "./schema.js";

type Dict = Record<string,unknown>;
type Bind = Slot["bind"][number];
const bindingValue = z.union([z.string(),z.number(),z.array(z.string())]);
export const bindings = z.record(safeName,bindingValue);
export const spaceInput = z.strictObject({
  project:z.string().optional(),name:safeName,slots:z.array(slotSchema).default([]),
  dial_defaults:z.record(z.string(),z.unknown()).default({}),overwrite:z.boolean().default(false),
});
const blueprint = z.strictObject({version:z.literal(1),...spaceSchema.shape,project:z.unknown()});

function field(p:Project,b:Bind) {
  const keys = [b.item_id,b.shot_id,b.sound_id,b.token].filter(Boolean);
  if (keys.length > 1) throw new Error("a binding can have only one owner");
  const root = b.item_id ? mustItem(p,b.item_id).item : b.shot_id ? findShot(p,b.shot_id) : b.sound_id ? mustSound(p,b.sound_id) : b.token ? p.tokens : p;
  const parts = (b.token?.replace(/^\$/,"") ?? b.field ?? "src").split(".");
  let at = root as unknown as Dict;
  for (const [i,key] of parts.entries()) {
    if (!key || ["constructor","__proto__","prototype"].includes(key) || !at || !Object.hasOwn(at,key))
      throw new Error("missing slot field " + parts.join("."));
    if (i === parts.length-1) return {at,key};
    at = at[key] as Dict;
  }
  throw new Error("empty slot field");
}

const mediaKey = /^(src|rendered_src|file|lut_src|url|font_url|logo|texture_image|clean_plate_fill|cube_lut|lut_path|custom_cube_lut)$/;
const extension = /\.(?:mov|m4v|mp4|webm|mkv|avi|jpe?g|avif|png|webp|gif|svg|wav|mp3|m4a|opus|ogg|flac|aac|woff2?|[to]tf|cube)$/i;
function inferType(src:string): Slot["type"] {
  return /\.cube$/i.test(src) ? "lut" : /\.(woff2?|[to]tf)$/i.test(src) ? "font" :
    /\.(wav|mp3|m4a|opus|ogg|flac|aac)$/i.test(src) ? "audio" :
    /\.(png|jpe?g|avif|webp|gif|svg)$/i.test(src) ? "image" : "video";
}

export function saveSpace(root:string,input:z.infer<typeof spaceInput>) {
  const p = readProject(root);
  if (p.space?.unbound.length) throw new Error("bind all required media before saving");
  const slots = structuredClone(input.slots);
  delete p.space;
  // Don't retain any path literals, even in brand records, maps or recipe defaults.
  const paths = new Map<string,{slot:Slot;index?:number}>();
  const used = new Set<string>();
  for (const slot of slots) {
    if (used.has(slot.name)) throw new Error("duplicate space slot " + slot.name);
    used.add(slot.name);
    for (const [i,b] of slot.bind.entries()) {
      const {at,key} = field(p,b);
      const v = at[key];
      const index = slot.type.endsWith("[]") ? (b.index ??= i) : undefined;
      if (typeof v === "string" && !["text","color","text[]"].includes(slot.type)) paths.set(v,{slot,index});
      if (typeof v !== "number") at[key] = "slot://" + slot.name + (index !== undefined ? "/" + index : "");
    }
  }
  function walk(o:Dict, keys:string[] = []) {
    for (const [k,v] of Object.entries(o)) {
      if (v && typeof v === "object") {walk(v as Dict,[...keys,k]); continue;}
      if (typeof v !== "string" || v.startsWith("slot://") || (!mediaKey.test(k) && !extension.test(v) && !path.isAbsolute(v))) continue;
      let entry = paths.get(v);
      if (!entry) {
        let j = slots.length+1;
        while (used.has("media_"+j)) j++;
        const slot:Slot = {name:"media_"+j,type:inferType(v),bind:[]};
        used.add(slot.name); slots.push(slot); entry = {slot}; paths.set(v,entry);
      }
      entry.slot.bind.push({field:[...keys,k].join("."),index:entry.index});
      o[k] = "slot://" + entry.slot.name + (entry.index !== undefined ? "/" + entry.index : "");
    }
  }
  walk(p);
  const data = blueprint.parse({version:1,project:p,name:input.name,typed_slots:slots,dial_defaults:input.dial_defaults,unbound:slots.map(s=>s.name)});
  const file = path.join(ensureDir(path.join(root,"spaces")),input.name+".json");
  if (fs.existsSync(file) && !input.overwrite) throw new Error("space already exists " + input.name);
  const body = JSON.stringify(data,null,2);
  fs.writeFileSync(file,body);
  return {path:file,name:input.name,typed_slots:slots,bytes:Buffer.byteLength(body)};
}

export function cloneSpace(file:string,root:string,overwrite=false) {
  const f = projectFile(root);
  const exists=fs.existsSync(f);
  if (exists&&!overwrite) throw new Error("project already exists at "+root);
  const {project,version,...space} = blueprint.parse(JSON.parse(fs.readFileSync(file,"utf8")));
  const p = parseProject({...project as Dict,space});
  ensureDir(root);
  if(exists){
    snapshot(root,"clone_space");
    writeProject(root,p);
  }else fs.writeFileSync(f,JSON.stringify(p,null,2)+"\n",{flag:"wx"});
  return {path:f,root,space};
}

export function bindSlots(root:string,inputs:z.infer<typeof bindings>) {
  const p = readProject(root);
  if (!p.space) throw new Error("project has no space");
  for (const [name,value] of Object.entries(inputs)) {
    const slot = p.space.typed_slots.find(s=>s.name===name);
    if (!slot) throw new Error("unknown space slot " + name);
    const many = slot.type.endsWith("[]"), type = slot.type.replace(/\[\]$/,"");
    if (many !== Array.isArray(value) || (many && (value as string[]).length !== Math.max(...slot.bind.map((b,i)=>b.index??i))+1))
      throw new Error("wrong length or type for slot "+name);
    for (const [i,b] of slot.bind.entries()) {
      const v = Array.isArray(value) ? value[b.index ?? i] : value;
      if ((type === "number" ? typeof v !== "number" : typeof v !== "string") ||
          (typeof v === "string" && !["color","text","media","footage"].includes(type) && inferType(v) !== type))
        throw new Error("expected " + slot.type + " in " + name);
      const {at,key} = field(p,b);
      at[key] = v;
    }
    p.space.unbound = p.space.unbound.filter(k=>k!==name);
  }
  if (p.space.unbound.length) throw new Error("missing slots " + p.space.unbound.join(", "));
  p.tokens = palette(p.tokens);
  const draft = checkedParse(p,root);
  snapshot(root,"bind_slots");
  writeProject(root,draft);
  return {bound:Object.keys(inputs),space:p.space.name};
}
