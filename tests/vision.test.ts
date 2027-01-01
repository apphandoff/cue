import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { deflateSync } from 'node:zlib'
import { prepareVision, readVisionArtifact, readVisionPlane, readVisionPlaneSync, type VisionPlane, type VisionRequest } from '../src/vision/index.js'

const digest = (v: string | Buffer) => createHash('sha256').update(v).digest('hex')

test('plane decoder preserves signed linear values and refuses partial or stale payloads',async t=>{
  const dir = await mkdtemp(join(tmpdir(),'cue-plane-'))
  t.after(()=>rm(dir,{recursive:true,force:true}))
  const key = digest('plane decoder test')
  const source = new Float32Array([-.103,0,1.018,1/9])
  const data = deflateSync(source)
  const plane: VisionPlane = {path:key+'/1-z.z',digest:digest(data),width:2,height:2,channels:1,dtype:'f32',compression:'zlib'}
  await mkdir(join(dir,key))
  await writeFile(join(dir,plane.path),data)
  assert.deepEqual(await readVisionPlane(dir,plane),source)
  assert.deepEqual(readVisionPlaneSync(dir,plane),source)
  assert.throws(()=>readVisionPlaneSync(dir,{...plane,width:1}),{code:'evidence_invalid'})
  assert.throws(()=>readVisionPlaneSync(dir,{...plane,path:'../outside'}),{code:'evidence_invalid'})
  await assert.rejects(readVisionPlane(dir,{...plane,width:1}),{code:'evidence_invalid'})
  await assert.rejects(readVisionPlane(dir,{...plane,path:'../outside'}),{code:'evidence_invalid'})
  await writeFile(join(dir,plane.path),data.subarray(0,4))
  await assert.rejects(readVisionPlane(dir,plane),{code:'evidence_stale'})
  assert.throws(()=>readVisionPlaneSync(dir,plane),{code:'evidence_stale'})
  await writeFile(join(dir,key,'manifest.json'),'{')
  await assert.rejects(readVisionArtifact(dir,key),{code:'evidence_stale'})
})

test('rejects invalid source grids, prompts and unpublished providers before inference',async ()=>{
  const req: VisionRequest = {source:{path:'absent',digest:digest('test'),stream:0,width:1080,height:1920,
    rotation:0,timeBase:[1,600]},samples:[{pts:2740,displayID:137}],ref:2740,kind:'track_point',seed:[.5,.6]}
  const opts = {dir:tmpdir()}
  await assert.rejects(prepareVision({...req,seed:[1.5,.1]},opts),{code:'seed_invalid'})
  await assert.rejects(prepareVision({...req,samples:[...req.samples,...req.samples]},opts),{code:'vision_samples_invalid'})
  await assert.rejects(prepareVision({...req,kind:'reconstruct',region:[.7,.2,.5,.1]},opts),{code:'region_invalid'})
  await assert.rejects(prepareVision({...req,kind:'track_surface'},opts),{code:'surface_invalid'})
  await assert.rejects(prepareVision({...req,provider:'unavailable'},opts),{code:'vision_provider_unavailable'})
  await assert.rejects(prepareVision(req,{...opts,signal:AbortSignal.abort()}),{name:'AbortError'})
  await assert.rejects(prepareVision(req,opts),{code:'source_missing'})
})

test("track parts resolve at graph parse time and use bounded worker landmarks",async()=>{
  const {nodeSchema}=await import("../src/graph.js");
  const {landmark}=await import("../src/vision/parts.js");
  const track=(part:string)=>nodeSchema.safeParse({id:"p",type:"track",clip:"take",part});
  for(const part of ["right_hand","left_hand","right_index","left_wrist","face","head","person",
    "waist","nose","left_elbow","face.477","pose.32","right_hand.20","point","plane"])
    assert(track(part).success,part);
  assert.deepEqual(landmark("right_hand"),{model:"hand",ids:[0,5,9,13,17]});
  assert.deepEqual(landmark("left_index"),{model:"hand",ids:[8]});
  assert.deepEqual(landmark("left_shoulder",true),landmark("right_shoulder"));
  for(const part of ["right_handheld","right_hand.21","face.478","pose.33","left_index.1",""]){
    const parsed=track(part);
    assert(!parsed.success);
    assert.deepEqual(parsed.error.issues[0].path,["part"]);
    assert.match(parsed.error.issues[0].message,/right_hand.*face\.0-477/);
  }
});
