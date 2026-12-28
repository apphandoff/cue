/** Native edge diagnostics on actual frames. Run as tests/vision.edges.ts desk park prop. */
import assert from 'node:assert/strict'
import path from 'node:path'
import {mkdir,writeFile} from 'node:fs/promises'
import {prepareVision,readVisionArtifact,readVisionPlane,type VisionRequest} from '../src/vision/index.js'
import {request} from './vision.gates.js'

const root=path.resolve(process.env.CUE_FIXTURES??'_test')
const output=path.join(root,'runs/H-vision')
const dir=path.join(output,'cache')
const modelDir=path.resolve(root,'../.models/vision')
const cases:Record<string,()=>VisionRequest>={
  desk:()=>request('desk',96,105,100,{kind:'isolate_subject',provider:'sam-rvm',seed:[.47,.39],negative:[[.714,.702],[.31,.575]]}),
  park:()=>request('park',0,8,0,{kind:'isolate_subject',provider:'sam-rvm',seed:[.5,.44]}),
  prop:()=>request('desk',96,105,100,{kind:'isolate_subject',provider:'sam',seed:[.714,.702],positive:[[.575,.613]],negative:[[.47,.39]]}),
  kitchen:()=>request('kitchen',126,132,126,{kind:'isolate_subject',provider:'sam-rvm',seed:[.46,.39]}),
  rvm:()=>request('desk',100,103,100,{kind:'isolate_subject',provider:'rvm',seed:[.47,.39]}),
  vit:()=>request('desk',100,101,100,{kind:'isolate_subject',provider:'sam-vitmatte',seed:[.47,.39],negative:[[.714,.702],[.31,.575]]}),
}

async function check(name: string) {
  const req=cases[name]()
  await mkdir(dir,{recursive:true})
  await writeFile(path.join(output,name+'.request.json'),JSON.stringify(req,null,2))
  const start=Date.now()
  const artifact=await prepareVision(req,{dir,modelDir,onProgress:e=>{
    if(e.completed%5===0)console.log(name,e.stage,e.completed,e.total)
  }})
  const warm=await readVisionArtifact(dir,artifact.key,artifact.digest)
  assert.deepEqual(warm,artifact)
  const ok=artifact.samples.filter(s=>s.visible)
  const result={key:artifact.key,digest:artifact.digest,method:artifact.method,size:artifact.size,
    elapsed:Math.round((Date.now()-start)/100)/10,accepted:ok.length,total:artifact.samples.length,
    gaps:artifact.samples.filter(s=>!s.visible).map(s=>[s.pts,s.reason]),
    recombination:Math.max(...ok.map(s=>Number(s.support?.maxError))),
    uncertainty:ok.map(s=>Number(s.support?.uncertain)/Number(s.support?.edgePixels))}
  console.log(name,JSON.stringify(result))
  await writeFile(path.join(output,name+'.result.json'),JSON.stringify(result,null,2))
  assert.equal(ok.length,artifact.samples.length)
  for(const s of ok) {
    const plane=s.planes?.matte
    assert.ok(plane && plane.width===artifact.size[0] && plane.height===artifact.size[1])
    assert.ok(Number(s.support?.maxError)<2e-6)
    assert.ok(Number(s.support?.edgePixels)>100)
    assert.ok(Number(s.support?.maxResidual)>0 && Number(s.support?.minResidual)<0)
    if(s.pts===req.ref) {
      const bits=await readVisionPlane(dir,plane)
      assert.ok(bits instanceof Uint16Array)
      const sample=(uv:number[])=>bits[4*(Math.floor(uv[1]*plane.height)*plane.width+Math.floor(uv[0]*plane.width))+3]
      assert.ok(sample(req.seed!)>0x3800)
      for(const p of req.negative??[])assert.ok(sample(p)<0x3800)
    }
  }
}
if(process.argv[1]?.endsWith('vision.edges.ts')) {
  const selected=process.argv.slice(2)
  for(const key of (selected.length ? selected : ['desk','prop','park']))await check(key)
}
