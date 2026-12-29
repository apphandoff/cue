/** One fresh process per request. The files in examples are the director's actual inputs. */
import assert from "node:assert/strict";
import path from "node:path";
import fs from "node:fs";
import {execFileSync} from "node:child_process";
import {client} from "./client.js";
import {playback} from "./playback.js";
import type {Request} from "../src/backend.js";

const name=process.argv[2]??"caller-"+Date.now();
assert.match(name,/^[\w-]+$/);
const {root,file,send,dir,save}=client(name);
assert.ok(!fs.existsSync(path.join(root,"HEAD")),"Choose a fresh run name.");
console.log(dir);
const call=(label:string,request:Request)=>send(label,request,0,true);
const example=(label:string)=>call(label,JSON.parse(fs.readFileSync("examples/"+label+".json","utf8")));
const range:["0f","93f"]=["0f","93f"];
await example("create");
await example("take");
// Reuse only content-checked provider observations. No snapshots or render caches.
const receipts="_test/runs/first-speech/cache/receipts/groq";
if(fs.existsSync(receipts))fs.cpSync(receipts,path.join(root,"cache/sound/receipts/groq"),{recursive:true});
const original="_test/runs/desk/edit/vision";
if(!process.argv.includes("--recompute")&&fs.existsSync(original)){
  for(const entry of fs.readdirSync(original))if(/^[0-9a-f]{64}$/.test(entry))
    fs.cpSync(path.join(original,entry),path.join(root,"vision",entry),{recursive:true});
}
const heard=await call("speech",{op:"prepare",base:1,targets:["speech:talk"],language:"en",range:["0s","12s"],
  allowRemote:process.argv.includes("--allow-groq")?["speech"]:[]});
assert.equal(heard.state,"ready");
const face=await call("face",{op:"prepare",base:2,targets:["face"],range});
const hand=await call("hand",{op:"prepare",base:3,targets:["finger"],range:["18f","52f"]});
const matte=await call("matte",{op:"prepare",base:4,targets:["speaker"],range:["13f","89f"]});
for(const prepared of [face,hand,matte])assert.equal(prepared.state,"ready");
const first=await example("direct");
assert.equal(first.state,"ready");
const at="42f";
const letter=(await call("letter",{op:"inspect",rev:6,path:"title.glyph[6]",at})).result;
assert.equal(letter.text.text,"R");
const a=await call("original",{op:"render",kind:"mp4",rev:6,range,out:file("original.mp4")});
const changed=await example("revise");
assert.equal(changed.state,"ready");
const address="title.part["+letter.part.id+"]";
const moved=(await call("moved",{op:"inspect",rev:7,path:address,at})).result;
assert.equal(moved.text.text,"R");
assert.notEqual(moved.part.index,letter.part.index);
assert.deepEqual(moved.part.style,letter.part.style);
const b=await call("revision",{op:"render",kind:"mp4",rev:7,range,out:file("revised.mp4")});
assert.equal(a.result.audio.digest,b.result.audio.digest);
assert.equal(a.result.audit.video.decoded,93);assert.equal(b.result.audit.video.decoded,93);
assert.equal(b.result.audit.audio.decoded,148800);
const originalAgain=await call("reopened",{op:"render",kind:"mp4",rev:6,range,out:file("reopened.mp4")});
assert.equal(originalAgain.result.digest,a.result.digest);
assert.equal(originalAgain.result.reused,93);
function fingerprints(path:string,video:boolean){
  const args=video?["-an","-map","0:v:0","-fps_mode","passthrough","-f","framehash"]:["-vn","-map","0:a:0","-c:a","pcm_f32le","-f","hash"];
  return execFileSync("ffmpeg",["-nostdin","-v","error","-i",path,...args,"-hash","SHA256","-"],
    {windowsHide:true,encoding:"utf8"}).trim().split(/\r?\n/).filter(x=>!x.startsWith("#"));
}
const files=[a.result.path,b.result.path];
const [old,fresh]=files.map(f=>fingerprints(f,true));
assert.equal(old.length,93);assert.equal(fresh.length,93);
const diff=old.flatMap((v,i)=>v!==fresh[i]?[i]:[]);
assert.equal(diff[0],23);assert.equal(diff.length,70);
assert.equal(b.result.reused,23);
const [oldSound,newSound]=files.map(f=>fingerprints(f,false));
assert.deepEqual(oldSound,newSound);
const report={original:a.result.digest,reopened:originalAgain.result.digest,revision:b.result.digest,frames:93,
  changed:[diff[0],diff.at(-1)!+1],preservedPart:[letter.part.index,moved.part.index],sound:oldSound[0],samples:148800};
save("comparison.json",report);console.log(report);
for(const f of files)await playback(f);
