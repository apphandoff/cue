/** Camera and relative depth gates. Run as tests/vision.depth.ts desk park kitchen aerial */
import assert from 'node:assert/strict'
import path from 'node:path'
import {mkdir,readFile,writeFile} from 'node:fs/promises'
import {prepareVision,readVisionArtifact,readVisionPlane,VisionError,type VisionRequest,type VisionSample} from '../src/vision/index.js'
import {request} from './vision.gates.js'

const root=path.resolve(process.env.CUE_FIXTURES??'_test')
const output=path.join(root,'runs/I-vision')
const dir=path.join(root,'runs/H-vision/cache')
const modelDir=path.resolve(root,'../.models/vision')
const cases: Record<string,()=>VisionRequest>={
  desk:()=>request('desk',96,105,100,{kind:'reconstruct',provider:'moge',mode:'relative'}),
  fixed:()=>request('desk',96,105,100,{kind:'reconstruct',motion:'fixed',provider:'moge',mode:'relative'}),
  park:()=>request('park',0,8,0,{kind:'reconstruct',provider:'moge',mode:'relative'}),
  kitchen:()=>request('kitchen',126,132,126,{kind:'reconstruct',provider:'moge',mode:'relative'}),
  view:()=>request('desk',96,105,100,{kind:'reconstruct',provider:'moge',motion:'view',mode:'relative'}),
  metric:()=>request('desk',96,105,100,{kind:'reconstruct',provider:'moge',mode:'metric'}),
  conflict:()=>request('desk',96,105,100,{kind:'reconstruct',provider:'moge',mode:'relative',
    constraints:[{pts:100000,uv:[.48,.41],z:.8,sigma:.02},{pts:100000,uv:[.48,.41],z:1.2,sigma:.02}]}),
  unstable:()=>request('kitchen',0,84,0,{kind:'solve_camera',provider:'opencv',motion:'fixed',focal:2160}),
  world:()=>request('desk',96,105,100,{kind:'reconstruct',provider:'moge',motion:'world'}),
  aerial:()=>request('aerial',0,241,0,{kind:'reconstruct',provider:'moge'}),
  room:()=>request('kitchen',0,97,0,{kind:'reconstruct',provider:'moge'}),
  approach:()=>request('park',0,181,0,{kind:'reconstruct',provider:'moge'}),
}
function sampled(name: string,req: VisionRequest) {
  const indices:Record<string,number[]>={
    aerial:[0,24,48,72,96,120,180,240],room:[0,12,24,36,48,60,72,84,96],approach:[0,30,60,90,120,150,180],
    unstable:[0,12,24,36,48,60,72],
  }
  if(indices[name])req.samples=req.samples.filter(q=>indices[name].includes(q.displayID))
  return req
}
async function measure(sample: VisionSample) {
  const planes=sample.planes!
  const z=await readVisionPlane(dir,planes.z!)
  const raw=await readVisionPlane(dir,planes.raw!)
  assert.ok(z instanceof Float32Array && raw instanceof Float32Array)
  const w=planes.z!.width, h=planes.z!.height
  const face=(sample.fit?.face as {centerUV?:number[]})?.centerUV
  const stats=(u:number,v:number)=>{
    const px=Math.floor(w*u),py=Math.floor(h*v)
    const current:number[]=[],before:number[]=[]
    for(let y=py-4;y<=py+4;y++)for(let x=px-4;x<=px+4;x++){
      if(z[y*w+x]>0)current.push(z[y*w+x])
      if(raw[y*w+x]>0)before.push(raw[y*w+x])
    }
    const median=(a:number[])=>a.sort((a,b)=>a-b)[Math.floor(a.length/2)]
    return {raw:median(before),corrected:median(current)}
  }
  return {pts:sample.pts,support:sample.poseSupport,valid:sample.fit?.validFraction,
    anchor:sample.fit?.anchored,gain:sample.fit?.gain,shift:sample.fit?.shift,
    face:face?stats(face[0],face[1]):undefined,wall:stats(.2,.2),
    rawHold:sample.fit?.rawMedianError,hold:sample.fit?.correctedMedianError,
    poseError:sample.support?.heldOut,pose:sample.T,faceFit:sample.fit?.face}
}
async function check(name: string) {
  const req=sampled(name,cases[name]())
  await mkdir(dir,{recursive:true})
  await mkdir(output,{recursive:true})
  if(['desk','fixed','park','kitchen','view','world','conflict'].includes(name)){
    const selection=['park','kitchen'].includes(name)?name:'desk'
    const {key,digest}=JSON.parse(await readFile(path.join(root,'runs/H-vision',selection+'.result.json'),'utf8'))
    req.subject=await readVisionArtifact(dir,key,digest)
  }
  const write=(ext:string,data:unknown)=>writeFile(path.join(output,name+'.'+ext+'.json'),JSON.stringify(data,null,2))
  await write('request',req)
  const start=Date.now()
  const expected=({metric:'calibration_required',conflict:'constraint_conflict',unstable:'fixed_conflict'}as Record<string,string>)[name]
  const opt={dir,modelDir,onProgress:(e:{stage:string,completed:number,total:number})=>{
    if(e.completed===1 || e.completed===e.total)console.log(name,e.stage,e.completed,e.total)
  }}
  if(expected){
    await assert.rejects(prepareVision(req,opt),asyncError=>{
      assert.ok(asyncError instanceof VisionError)
      assert.equal(asyncError.code,expected)
      console.log(name,asyncError.code)
      return true
    })
    await write('negative',{code:expected})
    return
  }
  const artifact=await prepareVision(req,opt)
  assert.equal(artifact.units,'u')
  const warm=await readVisionArtifact(dir,artifact.key,artifact.digest)
  assert.deepEqual(warm,artifact)
  const rows=[]
  for(const s of artifact.samples){
    assert.ok(s.visible && s.K?.length===9 && s.planes?.z?.dtype==='f32')
    assert.equal(s.planes?.normal?.channels,4)
    assert.ok(s.planes?.validity && s.planes.sigma)
    if(name==='view')assert.equal(s.T,undefined)
    if(name==='fixed')assert.equal(s.poseSupport,'declared-fixed')
    rows.push(await measure(s))
  }
  const result={key:artifact.key,digest:artifact.digest,method:artifact.method,size:artifact.size,
    seconds:(Date.now()-start)/1000,scope:artifact.scope,provenance:artifact.provenance,rows}
  await write('result',result)
  console.log(name,result.key,result.seconds,result.method,rows.map(r=>[r.pts,r.face?.corrected?.toFixed(3),r.wall.corrected?.toFixed(3),r.hold]))
  if(name==='aerial')assert.ok(rows.some(r=>r.pose&&Math.hypot(r.pose[3],r.pose[7],r.pose[11])>0))
  if(name==='approach')assert.ok(rows.at(-1)?.face?.corrected!<rows[0].face?.corrected!)
}
if(process.argv[1]?.endsWith('vision.depth.ts')) {
  const selected=process.argv.slice(2)
  for(const key of (selected.length?selected:['metric','desk','view','fixed','park','kitchen','conflict','unstable','aerial','approach','room']))await check(key)
}
