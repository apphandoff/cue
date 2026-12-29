/** Desk and kitchen checks. Run from the Cue root with
 * node --import tsx tests/vision.gates.ts head chest finger kitchen point deskPlane blank */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { prepareVision, readVisionArtifact, VisionError, type VisionRequest, type VisionSource, type XY } from '../src/vision/index.js'

const root = path.resolve(process.env.CUE_FIXTURES ?? '_test')
const dir = path.resolve(process.env.CUE_VISION_OUTPUT ?? path.join(root,'runs/G-vision'))
const modelDir = path.resolve(root,'../.models/vision')
const options = {dir:path.join(dir,'cache'),modelDir}
const files = {desk:'(3).mp4',park:'(4).mp4',kitchen:'(2).MOV',roof:'(1).mp4',aerial:'(2).mp4'}
type Name = keyof typeof files

export function load(name: Name) {
  const file = path.join(root,'sample video to edit '+files[name])
  const data = JSON.parse(execFileSync('ffprobe',['-v','error','-select_streams','v:0','-show_packets','-show_streams',
    '-show_entries','stream=index,width,height,time_base,color_range,color_space,color_transfer,color_primaries:stream_side_data=rotation:packet=pts,flags',
    '-of','json',file],{encoding:'utf8',windowsHide:true,maxBuffer:8e6}))
  const stream = data.streams[0]
  const pts = (data.packets as {pts:number,flags:string}[]).filter(q=>q.pts!==undefined && !q.flags.includes('D'))
    .map(q=>q.pts).sort((a,b)=>a-b)
  const source: VisionSource = {path:file,digest:createHash('sha256').update(readFileSync(file)).digest('hex'),
    stream:stream.index,timeBase:stream.time_base.split('/').map(Number),width:stream.width,height:stream.height,
    rotation:stream.side_data_list?.[0]?.rotation??0,color:{matrix:stream.color_space,primaries:stream.color_primaries,
      transfer:stream.color_transfer,range:stream.color_range,chroma:'left'}}
  return {source,pts}
}

export function request(name: Name,start: number,end: number,ref: number,
  fields: Omit<VisionRequest,'source'|'samples'|'ref'>): VisionRequest {
  const {source,pts} = load(name)
  assert.ok(0<=start && start<end && end<=pts.length && ref>=0 && ref<pts.length)
  const samples = pts.slice(start,end).map((pts,n)=>({pts,displayID:start+n}))
  return {source,samples,ref:pts[ref],...fields}
}

export function quad(pixels: number[][],size: XY): XY[] {
  return pixels.map(([x,y])=>[x/size[0],y/size[1]])
}

const cases: Record<string,()=>VisionRequest> = {
  point:()=>request('desk',90,150,100,{kind:'track_point',seed:[.714,.702]}),
  deskPlane:()=>request('desk',90,110,100,{kind:'track_surface',mode:'plane',
    corners:[[.62,.66],[.704,.63],[.79,.75],[.70,.79]]}),
  blank:()=>request('desk',100,101,100,{kind:'track_point',seed:[.27,.1]}),
  plane:()=>request('roof',0,150,0,{kind:'track_surface',mode:'plane',
    corners:quad([[1030,203],[1141,195],[1157,262],[1057,265]],[1920,1080])}),
  long:()=>request('roof',0,1136,0,{kind:'track_surface',mode:'plane',
    corners:quad([[1030,203],[1141,195],[1157,262],[1057,265]],[1920,1080])}),
  cloth:()=>request('kitchen',43,48,45,{kind:'track_surface',mode:'deform',
    corners:quad([[456,1160],[525,1164],[532,1284],[454,1277]],[1080,1920])}),
  shirt:()=>request('desk',97,102,100,{kind:'track_surface',mode:'deform',
    corners:quad([[452,1270],[584,1267],[590,1411],[461,1417]],[1080,1920])}),
  head:()=>request('desk',90,150,100,{kind:'track_person',part:'head',seed:[.47,.39]}),
  chest:()=>request('desk',98,103,100,{kind:'track_person',part:'chest',seed:[.47,.39]}),
  finger:()=>request('desk',90,150,100,{kind:'track_person',part:'right_index',seed:[.47,.39]}),
  kitchen:()=>request('kitchen',126,150,137,{kind:'track_person',part:'head'}),
  park:()=>request('park',0,30,0,{kind:'track_person',part:'head'}),
}
async function check(name: string,req: VisionRequest) {
  const write = (suffix: string,data: unknown)=>writeFileSync(path.join(dir,name+'.'+suffix+'.json'),JSON.stringify(data,null,2))
  write('request',req)
  const expected = ({shirt:'surface_textureless',blank:'point_lost'} as Record<string,string>)[name]
  if (expected) {
    await assert.rejects(prepareVision(req,options),error=>{
      assert.ok(error instanceof VisionError)
      assert.equal(error.code,expected)
      write('negative',{code:error.code,message:error.message,observed:error.observed})
      console.log(name,error.code,error.observed)
      return true
    })
    return
  }
  const artifact = await prepareVision(req,options)
  const warm = await readVisionArtifact(options.dir,artifact.key,artifact.digest)
  assert.deepEqual(artifact,warm)
  const ok = artifact.samples.filter(s=>s.visible)
  const missing = artifact.samples.filter(s=>!s.visible)
  const withheld = ok.flatMap(s=>typeof s.support?.heldOutError==='number'?[s.support.heldOutError]:[]).sort((a,b)=>a-b)
  const result = {digest:artifact.digest,key:artifact.key,method:artifact.method,
    accepted:ok.length,total:artifact.samples.length,
    withheld:{median:withheld[Math.floor(withheld.length/2)],max:withheld.at(-1)},
    gaps:missing.map(s=>[s.pts,s.reason]),first:ok[0]?.uv,last:ok.at(-1)?.uv}
  write('result',result)
  console.log(name,JSON.stringify({...result,gaps:result.gaps.slice(0,5)}))
  if (name==='finger') {
    // During the fast gesture, the detector still reports a hand but the
    // independent local fit cannot certify motion in either direction.
    assert.deepEqual(missing.map(s=>s.displayID),[96,102,141,142,143,144,145,146,148,149])
    for (const s of missing) {
      assert.equal(s.reason,'flow_gap')
      assert.equal(s.confidence,0)
      assert.equal(s.uv,undefined)
      const local=s.support!.local as {matches:number,features?:number}
      assert.ok(local.matches<6 || local.features!<6)
    }
    assert.deepEqual(artifact.provenance.validIntervals,[[90,96],[97,102],[103,141],[147,148]]
      .map(display=>({display,pts:display.map(i=>req.samples[i-90].pts)})))
    assert.ok(artifact.limitations?.some(v=>v.includes('wrist only')))
  } else assert.equal(missing.length,0)
  const close=(observed:unknown,expected:number)=>{
    assert.ok(typeof observed==='number' && Math.abs(observed-expected)<1e-12,observed+' vs '+expected)
  }
  for (const s of ok) {
    const m=s.support!
    assert.ok(s.confidence!>0 && s.confidence!<=1)
    if (req.kind==='track_person' && ['head','chest','finger','kitchen'].includes(name)) {
      assert.equal(artifact.provenance.confidenceSource,'witness * precisionFactor')
      const joints=m.model==='pose'?[12,11]:m.model==='face'?[0,2,5]:[16]
      assert.deepEqual(m.visibilityLandmarks,joints)
      const visibility=m.visibility as number[]
      assert.equal(visibility.length,joints.length)
      const witness=Math.min(...visibility)
      assert.ok(witness>=.5 && witness<1)
      close(m.witness,witness)
      if (m.model==='hand') close((m.hand as {poseVisibility:number}).poseVisibility,witness)
      const span=Number(m.span)
      const noise=m.model==='pose' ? .022 : m.model==='face' ? .008 : .03
      let sigma=Math.max(.65,span*noise)
      if (s.pts!==req.ref) {
        const local=m.local as {features:number,roundTripMax:number,innovation:number}
        assert.ok(local.features>=6 && local.roundTripMax<=1)
        sigma+=Math.min(5,.15*local.innovation)
      } else assert.equal(m.local,undefined)
      close(m.sigmaGrid,sigma)
      const precision=1/(1+sigma/(.08*span))
      close(m.precisionFactor,precision)
      close(s.confidence,witness*precision)
    } else if (req.kind==='track_point' || req.mode==='plane') {
      const error=req.kind==='track_point'?'medianError':'heldOutError'
      assert.equal(artifact.provenance.confidenceSource,`inlierRatio / (1 + ${error})`)
      const ratio=Number(m.inliers)/(Number(m.correspondences)-Number(m.heldOut))
      close(m.inlierRatio,ratio)
      close(s.confidence,ratio/(1+Number(m[error])))
    }
  }
  if (req.kind==='track_surface') {
    for (const s of ok) {
      assert.ok(Number(s.support?.heldOutError)<=2)
      assert.ok(Number(s.support?.heldOut)>=2)
      if (req.mode==='deform') {
        assert.equal(s.mesh?.vertices.length,81)
        assert.equal(s.mesh?.invalidCells.length,0)
      } else assert.equal(s.H?.length,9)
    }
  } else {
    assert.ok(ok.every(s=>s.uv && s.rawUV && s.velocity && s.covariance && s.axes && s.scale))
    if (name==='point') {
      const [x,y] = ok.find(s=>s.pts===req.ref)!.uv!
      assert.ok(Math.abs(x-req.seed![0])<1e-8 && Math.abs(y-req.seed![1])<1e-8)
    }
  }
}
if (process.argv[1]?.endsWith('vision.gates.ts')) {
  if (!existsSync(dir)) mkdirSync(dir,{recursive:true})
  const names = process.argv.slice(2)
  for (const name of (names.length ? names : Object.keys(cases).filter(n=>n!=='long'))) {
    const run = cases[name]
    assert.ok(run,'Unknown case '+name)
    await check(name,run())
  }
}
