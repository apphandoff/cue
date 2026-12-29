/** Real first-version human separation. Pass case names as positional arguments.
 * py -3.11 src/vision/install.py --runtime matting
 * node --import tsx tests/vision.matting.ts desk kitchen preview negative
 */
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {createHash} from 'node:crypto'
import {createReadStream} from 'node:fs'
import {mkdir,writeFile} from 'node:fs/promises'
import path from 'node:path'
import {prepareVision,readVisionArtifact,readVisionPlane,VisionError,type VisionRequest,type XY} from '../src/vision/index.js'

const fixtures=path.resolve(process.env.CUE_FIXTURES??'_test')
const run=path.join(fixtures,'runs/first-matting')
const dir=path.join(run,'evidence')
const modelDir=path.resolve(fixtures,'../.models/vision')
const prompted='edgesam-matanyone-e'
type Setup={input:'desk'|'kitchen',start:number,end:number,ref:number,
            provider?:string,flow?:'dis'|'neuflow-v2',negative?:boolean}
const cases:Record<string,Setup>={
  desk:{input:'desk',start:99,end:103,ref:100},
  kitchen:{input:'kitchen',start:128,end:132,ref:129},
  preview:{input:'desk',start:99,end:103,ref:100,provider:'rvm',flow:'dis'},
  kitchen_preview:{input:'kitchen',start:137,end:141,ref:137,provider:'rvm'},
  negative:{input:'desk',start:100,end:101,ref:100,negative:true},
  passage:{input:'desk',start:100,end:176,ref:100},
  passage_preview:{input:'desk',start:100,end:176,ref:100,provider:'rvm'},
}
async function request(c:Setup) {
  const desk=c.input==='desk'
  const file=path.join(fixtures,'sample video to edit '+(desk?'(3).mp4':'(2).MOV'))
  const meta=JSON.parse(execFileSync('ffprobe',['-v','error','-select_streams','v:0','-show_packets','-show_streams',
    '-show_entries','stream=index,width,height,time_base,color_range,color_space,color_transfer,color_primaries,chroma_location:stream_side_data=rotation:packet=pts,flags',
    '-of','json',file],{encoding:'utf8',windowsHide:true,maxBuffer:8e6}))
  const stream=meta.streams[0]
  const pts=(meta.packets as {pts:number,flags:string}[]).filter(q=>q.pts!==undefined&&!q.flags.includes('D'))
    .map(q=>q.pts).sort((a,b)=>a-b)
  const sha=createHash('sha256')
  for await (const bytes of createReadStream(file)) sha.update(bytes)
  const req:VisionRequest={kind:'isolate_subject',provider:c.provider??prompted,flow:c.flow??'neuflow-v2',
    ref:pts[c.ref],samples:pts.slice(c.start,c.end).map((pts,n)=>({pts,displayID:c.start+n})),
    source:{path:file,digest:sha.digest('hex'),stream:stream.index,timeBase:stream.time_base.split('/').map(Number),
      width:stream.width,height:stream.height,rotation:stream.side_data_list?.[0]?.rotation??0,
      color:{matrix:stream.color_space,transfer:stream.color_transfer,primaries:stream.color_primaries,
        range:stream.color_range,chroma:stream.chroma_location}}}
  assert.equal(req.samples.length,c.end-c.start)
  if(req.provider===prompted) {
    req.seed=desk?[.47,.46]:[.45,.39]
    if(desk){
      req.positive=[[.42,.74],[.20,.64],[.678,.682],[.75,.626]]
      req.negative=[[.2,.46],[.696,.433]]
    }
    if(c.negative) req.negative=[req.seed]
  }
  return req
}
async function runCase(label:string,c:Setup){
  const req=await request(c)
  const save=(type:string,value:unknown)=>writeFile(path.join(run,label+'.'+type+'.json'),JSON.stringify(value,null,2))
  await save('request',req)
  const start=Date.now()
  const opts={dir,modelDir,onProgress:(ev:{completed:number,total:number,stage:string})=>{
    if(ev.completed===1||ev.completed===ev.total||ev.completed%10===0)
      console.log(label,ev.stage,ev.completed,ev.total,Math.round((Date.now()-start)/1000)+'s')
  }}
  if(c.negative){
    await assert.rejects(prepareVision(req,opts),e=>e instanceof VisionError&&e.code==='matte_gap')
    await save('negative',{reason:'matte_gap'})
    return
  }
  const a=await prepareVision(req,opts)
  const warm=await readVisionArtifact(dir,a.key,a.digest)
  assert.deepEqual(warm,a)
  const rows=a.samples.map(s=>({pts:s.pts,visible:s.visible,reason:s.reason,confidence:s.confidence,
    unknown:s.separation?.unsupported,opaque:s.separation?.opaque,flow:s.support?.flow,overlap:s.support?.subjectOverlap,
    support:s.support?.subjectSupport,coverage:s.support?.coveragePercent,error:s.support?.maxError}))
  const result={key:a.key,digest:a.digest,method:a.method,size:a.size,provenance:a.provenance,
    seconds:(Date.now()-start)/1000,rows}
  await save('result',result)
  assert.equal(a.method,req.provider)
  assert.equal(a.provenance.device,'cpu')
  const gaps=rows.filter(r=>!r.visible)
  assert.equal(gaps.length,0,JSON.stringify(gaps.slice(0,2)))
  assert.ok(rows.every(s=>s.confidence!>0&&s.confidence!<=1&&Number(s.error)<2e-6))
  const ref=a.samples.find(s=>s.pts===req.ref)!
  const plane=ref.planes!.matte!
  const bits=await readVisionPlane(dir,plane)
  const validity=await readVisionPlane(dir,ref.planes!.validity!)
  assert.ok(bits instanceof Uint16Array&&validity instanceof Uint8Array)
  assert.deepEqual([plane.width,plane.height],a.size)
  const alpha=([u,v]:XY)=>bits[4*(Math.floor(v*plane.height)*plane.width+Math.floor(u*plane.width))+3]
  if(req.seed){
    for (const uv of [req.seed,...req.positive??[]]) assert.ok(alpha(uv)>0x3800,'Missing positive at '+uv)
    for (const uv of req.negative??[]) assert.ok(alpha(uv)<0x3800,'Negative ignored at '+uv)
  }
  assert.equal(validity.filter(v=>v===0).length,ref.separation!.unsupported)
  assert.equal(validity.filter(v=>v===128).length,ref.separation!.opaque)
  assert.ok(validity.every(v=>v===0||v===128||v===255))
  console.log(label,result.key,result.seconds+'s',a.size,rows.length,'accepted',
    Math.min(...rows.map(r=>r.confidence!)),'minimum confidence')
}
await mkdir(dir,{recursive:true})
const selected=process.argv.slice(2)
for(const name of selected.length?selected:['preview','negative','desk','kitchen','kitchen_preview']){
  assert.ok(Object.hasOwn(cases,name),name)
  await runCase(name,cases[name])
}
