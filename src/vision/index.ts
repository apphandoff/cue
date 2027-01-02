import { landmark, partHint } from './parts.js'
import { spawn, execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { fileDigest as shaFile } from "../io.js"
import { fileStamp } from "../file-identity.js"
import { readFileSync, readdirSync } from 'node:fs'
import type { Socket } from 'node:net'
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { createInterface } from 'node:readline'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import { inflate, inflateSync } from 'node:zlib'
import type { VisionArtifact, VisionOptions, VisionPlane, VisionRequest } from './types.js'
export * from './types.js'

const home = path.dirname(fileURLToPath(import.meta.url))
const defaultPython = process.platform === 'win32' ? ['py','-3.11'] : ['python3']
const hash = (value: string | Buffer) => createHash('sha256').update(value).digest('hex')
const canonical = (value: unknown) => JSON.stringify(value, (_, v) =>
  v && typeof v === 'object' && !Array.isArray(v) ?
    Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]])) : v)
const inflateAsync = promisify(inflate)
const run = promisify(execFile)
const modelRoot = (dir?: string) => path.resolve(dir ?? '.models/vision')
type Model = {name: string, sha256: string}
async function catalog(): Promise<Record<string,Model>> {
  return JSON.parse(await readFile(path.join(home,'models.json'),'utf8'))
}

const workerEnvironment = () => ({ ...process.env, GROQ_API_KEY:undefined, PYTHONIOENCODING:'utf8' })

export class VisionError extends Error {
  constructor(readonly code: string, message: string, readonly observed?: unknown, readonly repair?: string) {
    super(message)
    this.name = 'VisionError'
  }
}


function profile(req: VisionRequest): {provider: string, models: string[], modules: string[]} {
  switch (req.kind) {
    case 'track_point': case 'track_surface':
      if (req.kind==='track_surface' && req.mode!==undefined && req.mode!=='plane')
        throw new VisionError('surface_mode','Only a rigid planar surface can be tracked',req.mode)
      return {provider:'opencv',models:[],modules:['geometry','patch']}
    case 'reconstruct':
      return {provider:'depth-anything-v2-small',models:['depth'],modules:['depth','inference']}
    case 'isolate_subject':
      return {provider:'rvm',models:['rvm'],modules:['matte','inference']}
    case 'track_person': {
      const point=landmark(req.part??'head',req.mirrored)
      if(!point) throw new VisionError('part_invalid',partHint,req.part)
      return {provider:'mediapipe',models:[...new Set(['pose',point.model])],modules:['geometry','person']}
    }
    default:
      throw new VisionError('vision_unsupported', 'Unsupported vision request', req.kind)
  }
}

/** Resolve the Python executable before launching. On Windows killing py.exe alone
 * would otherwise leave an orphan process writing into the cancelled job. */
async function probe(python = defaultPython, required = ['av','cv2','numpy'], signal?: AbortSignal, directml=false) {
  try {
    const script = `import sys,json,importlib.metadata as p,importlib.util as i
packages = {}
for name,dist in json.loads(sys.argv[1]).items():
    try: packages[name] = p.version(dist) if i.find_spec(name) else None
    except p.PackageNotFoundError:
        try: packages[name] = p.version(dist+'-weekly')
        except p.PackageNotFoundError: packages[name] = None
print(json.dumps([sys.executable,sys.version.split()[0],packages]))`
    const names: Record<string,string> = {cv2:'opencv-python', onnxruntime:directml?'onnxruntime-directml':'onnxruntime'}
    const {stdout} = await run(python[0],[...python.slice(1),'-c',script,JSON.stringify(Object.fromEntries(required.map(n=>[n,names[n]??n])))],{windowsHide:true,signal,env:workerEnvironment()})
    const [executable,version,packages]: [string,string,Record<string,string|null>] = JSON.parse(stdout)
    return {executable,version,packages}
  } catch {
    signal?.throwIfAborted()
    throw new VisionError('vision_runtime_missing','Python vision runtime is unavailable',undefined,'Install the documented Python vision dependencies.')
  }
}
const probes = new Map<string,ReturnType<typeof probe>>()
async function runtime(python=defaultPython, required:string[], signal?:AbortSignal, dml=false) {
  const key=JSON.stringify([python,dml])
  let pending=probes.get(key)
  if(!pending) {
    pending=probe(python,['av','cv2','numpy','mediapipe','onnxruntime','onnx'],undefined,dml)
    probes.set(key,pending)
    pending.catch(()=>probes.delete(key))
  }
  const {executable,version,packages}=await pending
  signal?.throwIfAborted()
  return {executable,version,packages:Object.fromEntries(required.map(k=>[k,packages[k]]))}
}
export async function visionCapabilities(options: Partial<VisionOptions> = {}) {
  const models = await catalog()
  const runtimeInfo = await runtime(options.python,['av','cv2','numpy','mediapipe','onnxruntime'], options.signal).catch(() => undefined)
  const available: Record<string,boolean> = {}
  for (const [id,m] of Object.entries(models)) {
    available[id] = await shaFile(path.join(modelRoot(options.modelDir),m.name), options.signal).catch(()=>null) === m.sha256
  }
  options.signal?.throwIfAborted()
  return {python: runtimeInfo?.version,packages:runtimeInfo?.packages,models:available}
}

function validateRequest(req: VisionRequest) {
  const s = req.source
  const positive = (v: number) => Number.isSafeInteger(v) && v > 0
  const uv = (p: number[]) => Array.isArray(p) && p.length === 2 && p.every(x=>Number.isFinite(x) && x >= 0 && x <= 1)
  if (!s || !s.path || !/^[0-9a-f]{64}$/.test(s.digest) || !positive(s.width) || !positive(s.height) ||
    !Array.isArray(s.timeBase) || s.timeBase.length !== 2 || !s.timeBase.every(positive) ||
    !Number.isSafeInteger(s.stream) || s.stream < 0 || !Number.isInteger(s.rotation/90))
    throw new VisionError('source_invalid','Expected a SHA256-bound video stream, coded size, right-angle rotation and rational time base')
  if (!Number.isSafeInteger(req.ref) || !req.samples?.length || req.samples.some((q,i,a)=>
    !Number.isSafeInteger(q.pts) || !Number.isSafeInteger(q.displayID) || q.displayID < 0 ||
    (i>0 && (q.pts<=a[i-1].pts || q.displayID<=a[i-1].displayID))))
    throw new VisionError('vision_samples_invalid','Expected strictly ordered source presentations and a reference PTS')
  if ((req.seed!==undefined || req.kind==='track_point') && !uv(req.seed??[]))
    throw new VisionError('seed_invalid','Choose a seed inside the oriented source image')
  if (req.kind === 'reconstruct' && req.region!==undefined) {
    const r=req.region
    if (!Array.isArray(r) || r.length!==4 || !uv(r.slice(0,2)) ||
        !(r[2]>0 && r[3]>0 && uv([r[0]+r[2],r[1]+r[3]])))
      throw new VisionError('region_invalid','Use an upright reference rectangle [x,y,width,height] in source UV')
  }
  if (req.kind === 'track_surface' && (req.corners?.length !== 4 || !req.corners.every(uv)))
    throw new VisionError('surface_invalid','Supply four cyclic corners in source UV')
}

function planePath(dir: string, plane: VisionPlane) {
  if (!/^[0-9a-f]{64}\/[0-9]+-[\w-]+\.z$/.test(plane.path) || !/^[a-f0-9]{64}$/.test(plane.digest) ||
    plane.compression !== 'zlib' || ![plane.width,plane.height,plane.channels].every(v=>Number.isSafeInteger(v) && v>0))
    throw new VisionError('evidence_invalid','Corrupt vision plane descriptor')
  return path.join(dir,plane.path)
}

function extent(plane:VisionPlane) {
  const width = {f32:4,f16:2,u8:1}[plane.dtype]
  const bytes = plane.width * plane.height * plane.channels * width
  if (!(bytes > 0 && bytes <= 512 * 1024**2))
    throw new VisionError('evidence_invalid','Unsupported plane format or extent')
  return bytes
}

const verifiedFiles=new Map<string,string>()
function verified(source:string,plane:VisionPlane,stamp:string,packed?:Buffer) {
  const key=stamp+"/"+plane.digest
  if (!packed || !stamp || (verifiedFiles.get(source)!==key && hash(packed) !== plane.digest)) throw new VisionError('evidence_stale','Missing or changed vision plane',plane.path)
  if(verifiedFiles.size>4096)verifiedFiles.clear()
  verifiedFiles.set(source,key)
  return packed
}

/** A verified compressed packet can be transported directly to the rendering context. */
export async function packedPlane(dir: string, plane: VisionPlane) {
  const source=planePath(dir,plane), bytes=extent(plane)
  return {packed:verified(source,plane,fileStamp(source),await readFile(source).catch(()=>undefined)),bytes}
}

/** Synchronous source samples for the evaluation cache, never a new inference. */
export function readVisionPlaneSync(dir:string, plane:VisionPlane):Uint8Array|Float32Array {
  const source=planePath(dir,plane), bytes=extent(plane)
  if (plane.dtype==='f16') throw new VisionError('evidence_invalid','Expected FP32 depth or 8-bit alpha')
  const stamp=fileStamp(source)
  let packed:Buffer
  try {packed=readFileSync(source)}
  catch {throw new VisionError('evidence_stale','Missing vision plane',plane.path)}
  verified(source,plane,stamp,packed)
  let raw:Buffer
  try {raw=inflateSync(packed,{maxOutputLength:bytes})}
  catch {throw new VisionError('evidence_invalid','Corrupt compressed vision plane',plane.path)}
  if (raw.length!==bytes) throw new VisionError('evidence_invalid','Truncated vision plane',plane.path)
  return plane.dtype==='f32'?new Float32Array(raw.buffer,raw.byteOffset,bytes/4):raw
}

export async function readVisionPlane(dir: string, plane: VisionPlane): Promise<Float32Array | Uint16Array | Uint8Array> {
  const {packed,bytes}=await packedPlane(dir,plane)
  const width = {f32:4,f16:2,u8:1}[plane.dtype]
  const raw = await inflateAsync(packed,{maxOutputLength:bytes}).catch(()=>{
    throw new VisionError('evidence_invalid','Corrupt compressed vision plane',plane.path)
  })
  if (raw.byteLength !== bytes) throw new VisionError('evidence_invalid','Truncated vision plane',plane.path)
  const Type = plane.dtype === 'f32' ? Float32Array : plane.dtype === 'f16' ? Uint16Array : Uint8Array
  return new Type(raw.buffer,raw.byteOffset,bytes/width)
}

interface WorkerJob {
  request:VisionRequest;temp:string;key:string;models:Record<string,Model>;subjects:string[]
}
type ClockIndex=Record<string,{pts:number[],end:number}>
// Keep a single idle interpreter for the next edit. The worker owns no
// project state between batches. Closing the parent closes stdin as well.
function launch(executable:string,version:string){
  const child=spawn(executable,['-B',path.join(home,'worker.py')],{
    stdio:['pipe','pipe','pipe'],windowsHide:true,env:workerEnvironment(),
  })
  const lines=createInterface({input:child.stdout})[Symbol.asyncIterator]()
  const closed=new Promise<void>(resolve=>child.once("close",()=>resolve()))
  const worker={child,version,lines,closed,stderr:""}
  child.stderr.setEncoding("utf8").on("data",s=>{worker.stderr=(worker.stderr+s).slice(-1200)})
  child.on("error",e=>{worker.stderr=e.message})
  child.stdin.on("error",()=>{}) // Read the diagnostic on stdout before rejecting.
  return worker
}
type Worker=ReturnType<typeof launch>
let idle:{worker:Worker,timer:NodeJS.Timeout}|undefined
function takeWorker(executable:string){
  const version=executable+readdirSync(home).filter(n=>n.endsWith(".py")).map(n=>fileStamp(path.join(home,n))).join()
  if(idle){
    const {worker,timer}=idle
    idle=undefined
    clearTimeout(timer)
    const {child}=worker
    if(worker.version===version&&child.exitCode===null&&!child.killed&&child.stdin.writable){
      child.ref()
      for(const pipe of child.stdio)(pipe as Socket).ref()
      worker.stderr=""
      return worker
    }
    child.stdin.end()
  }
  return launch(executable,version)
}
async function executeWorker(executable:string, jobs:WorkerJob[], clocks:ClockIndex, opt:VisionOptions) {
  opt.signal?.throwIfAborted()
  const worker=takeWorker(executable),{child,lines}=worker
  const stop=()=>{child.kill()}
  opt.signal?.addEventListener('abort',stop,{once:true})
  try{
    child.stdin.write(JSON.stringify({jobs,clocks,modelDir:modelRoot(opt.modelDir),dir:path.resolve(opt.dir)})+"\n")
    for(;;){
      const {value,done}=await lines.next()
      opt.signal?.throwIfAborted()
      if(done)throw new VisionError('vision_failed','Local vision worker failed',{code:child.exitCode,stderr:worker.stderr})
      let event
      try{event=JSON.parse(value)}
      catch{throw new VisionError('vision_protocol','Invalid worker progress message',value)}
      if(event.error)throw new VisionError(event.error,event.message,event.observed,event.repair)
      if(event.stage)opt.onProgress?.({...event,unit:'samples'})
      if(event.done)break
    }
    if(idle){child.stdin.end();return}
    child.unref()
    for(const pipe of child.stdio)(pipe as Socket).unref()
    idle={worker,timer:setTimeout(()=>{idle=undefined;child.stdin.end()},120000).unref()}
  }catch(e){
    stop()
    await worker.closed // release handles before discarding the staging directory
    throw e
  }finally{
    opt.signal?.removeEventListener('abort',stop)
  }
}

function validateResult(req: VisionRequest, artifact: VisionArtifact) {
  const {width,height,rotation} = req.source
  const [w,h] = rotation%180 ? [height,width] : [width,height]
  if (artifact.kind !== req.kind || artifact.ref !== req.ref || artifact.source.digest !== req.source.digest
    || artifact.size[0] !== w || artifact.size[1] !== h || artifact.samples.length !== req.samples.length ||
    artifact.samples.some((s,i)=>s.pts !== req.samples[i].pts || s.displayID !== req.samples[i].displayID ||
      typeof s.visible !== 'boolean' || (!s.visible && !s.reason)))
    throw new VisionError('evidence_invalid','Result does not cover the submitted source presentations')
  if (typeof artifact.provenance.confidenceSource !== 'string' || !artifact.provenance.confidenceSource ||
      artifact.samples.some(s=>typeof s.confidence!=='number' ||
        (s.visible ? !(s.confidence>0 && s.confidence<=1) : s.confidence!==0)))
    throw new VisionError('evidence_invalid','Missing or invalid provider confidence')
  if (req.kind==='reconstruct') for (const sample of artifact.samples) {
    const plane=sample.planes?.z
    if (!sample.visible || !plane || plane.dtype!=='f32' || plane.channels!==1)
      throw new VisionError('evidence_invalid','Missing or invalid FP32 optical depth',{pts:sample.pts})
  }
  if (req.kind==='isolate_subject') for (const sample of artifact.samples) {
    if (!sample.visible) continue
    const plane=sample.planes?.matte
    if (!plane || plane.width>w || plane.height>h || plane.dtype!=='u8' || plane.channels!==1)
      throw new VisionError('evidence_invalid','Missing or invalid subject alpha',{pts:sample.pts})
  }
}

/** Read and verify a pinned prepared artifact. Does not invoke Python, access models or mutate the cache. */
export async function readVisionArtifact(dir: string, key: string, digest?: string, deep=true): Promise<VisionArtifact> {
  if (!/^[a-f0-9]{64}$/.test(key)) throw new VisionError('evidence_invalid','Invalid request fingerprint')
  const file = path.join(dir,key,'manifest.json')
  const text = await readFile(file,'utf8').catch(()=>null)
  if (text === null) throw new VisionError('evidence_missing','Vision manifest not found',key)
  let parsed
  try {parsed = JSON.parse(text)} catch {throw new VisionError('evidence_stale','Unreadable vision manifest',key)}
  if (!parsed || !Array.isArray(parsed.samples))
    throw new VisionError('evidence_invalid','Incomplete vision manifest',key)
  const {digest:stored,...body} = parsed
  if (body.key !== key || (digest && stored !== digest) || hash(canonical(body)) !== stored)
    throw new VisionError('evidence_stale','Vision evidence digest mismatch',key)
  if(!deep)return {...body,digest:stored}
  const planes:VisionPlane[]=body.samples.flatMap((s:VisionArtifact['samples'][number])=>Object.values(s.planes??{}))
  for(let i=0;i<planes.length;i+=16)
    await Promise.all(planes.slice(i,i+16).map(plane=>packedPlane(dir,plane)))
  return {...body,digest:stored}
}

interface BatchEntry {
  request: VisionRequest
  frames?: readonly {pts:number,endPTS:number}[]
  /** Earlier matte jobs or verified, pinned intervals in presentation ownership order. */
  subjects?: (number|VisionArtifact)[]
}
async function plan(req:VisionRequest, opt:VisionOptions, digest:(file:string)=>Promise<string|null>){
  validateRequest(req)
  opt.signal?.throwIfAborted()
  const {provider,models,modules} = profile(req)
  if (req.provider && provider !== req.provider)
    throw new VisionError('vision_provider_unavailable','Requested method is unavailable for this evidence type',req.provider, 'Select a supported method explicitly.')
  const {path:sourcePath,...source} = req.source
  const packages = ['av','cv2','numpy']
  if (provider==='mediapipe') packages.push('mediapipe')
  const dml=path.join(modelRoot(opt.modelDir),'.depth-runtime','Scripts','python.exe')
  const useDml=process.platform==='win32' && !opt.python && !!(await stat(dml).catch(()=>null))
  if (provider==='rvm' || req.kind==='reconstruct') packages.push('onnxruntime')
  const [actualSource, files] = await Promise.all([digest(sourcePath), catalog()])
  opt.signal?.throwIfAborted()
  if (!actualSource) throw new VisionError('source_missing','Original media is unavailable')
  if (actualSource !== source.digest)
    throw new VisionError('source_changed','Original media no longer matches the bound digest')
  const selected: Record<string,Model> = {}
  const [{executable,...versions}]=await Promise.all([
    runtime(useDml?[dml]:opt.python,useDml&&provider==='rvm'?[...packages,'onnx']:packages,opt.signal,useDml),
    ...models.map(async id=>{
      const m=files[id]
      const actual=await digest(path.join(modelRoot(opt.modelDir),m.name))
      opt.signal?.throwIfAborted()
      if (actual!==m.sha256) throw new VisionError(actual ? 'model_changed' : 'model_missing',
        'A pinned vision model is unavailable',{model:id,expected:m.sha256,actual},'Run src/vision/install.py for the required model.')
      selected[id]={name:m.name,sha256:m.sha256}
    })
  ])
  for (const name of packages) if (!versions.packages[name])
    throw new VisionError('vision_runtime_missing','Missing vision dependency',name)
  const kernels = Object.fromEntries(await Promise.all(['worker','common',...modules].map(async m=>
    [m,hash(await readFile(path.join(home,m+'.py'),'utf8').then(s=>s.replace(/\r\n/g,'\n')))])))
  const provenance = {provider,models:selected,versions,kernels}
  const gpu = useDml&&(req.kind==='reconstruct'||provider==='rvm'&&!!versions.packages.onnx)
  const request = {...req,provider,directml:gpu||undefined,landmark:req.kind==='track_person'?landmark(req.part??'head',req.mirrored):undefined}
  return {request,source,executable,provenance,models:selected}
}

export async function prepareBatch(entries:BatchEntry[],opt:VisionOptions) {
  const files=new Map<string,Promise<string|null>>()
  const digest=(name:string)=>{
    if(!files.has(name))files.set(name,shaFile(name,opt.signal).catch(()=>null))
    return files.get(name)!
  }
  const plans=await Promise.all(entries.map(t=>plan(t.request,opt,digest)))
  const clocks:ClockIndex={}
  const jobs=new Map<string,WorkerJob>(), keys:string[]=[], ready=new Map<string,VisionArtifact>()
  for(const [i,{request,source,models,provenance}] of plans.entries()){
    const subjects=(entries[i].subjects??[]).map(x=>typeof x==='number'?keys[x]:x.key)
    if(subjects.some(x=>!x||!/^[a-f0-9]{64}$/.test(x)))throw new VisionError('matte_required','Resolve the subject before scene depth')
    const {transport,...evidence}=request
    const key=hash(canonical({input:{...evidence,source},provenance,subjects}))
    keys.push(key)
    if(jobs.has(key)||ready.has(key))continue
    if(await stat(path.join(opt.dir,key)).catch(()=>null)){
      const artifact=await readVisionArtifact(opt.dir,key)
      validateResult(request,artifact)
      ready.set(key,artifact)
      opt.onProgress?.({stage:'cached',completed:request.samples.length,total:request.samples.length,unit:'samples'})
    }else{
      const temp=path.resolve(opt.dir,'.preparing-'+randomUUID())
      // Share the registered presentation clock once per stream. The
      // decoder still checks every requested PTS against the actual frame.
      const frames=entries[i].frames
      if(frames?.length)clocks[source.digest+"/"+source.stream]??={pts:frames.map(f=>f.pts),end:frames.at(-1)!.endPTS}
      jobs.set(key,{request:{...evidence,transport},temp,key,models,subjects})
    }
  }
  try {
    for(const job of jobs.values())await mkdir(job.temp,{recursive:true})
    if(jobs.size)await executeWorker(plans[0].executable,[...jobs.values()],clocks,opt)
    const results=[]
    for(const [i,key] of keys.entries()){
      const cached=ready.has(key)
      if(!cached){
        const {temp,request}=jobs.get(key)!,{source,provenance}=plans[i]
        const result=JSON.parse(await readFile(path.join(temp,'result.json'),'utf8'))
        const body={...result,key,kind:request.kind,source,ref:request.ref,timeBase:source.timeBase,
          provenance:{...provenance,...result.provenance}}
        const artifact:VisionArtifact={...body,digest:hash(canonical(body))}
        validateResult(request,artifact)
        await rm(path.join(temp,'result.json'))
        const published=canonical(artifact)
        await writeFile(path.join(temp,'manifest.json'),published)
        opt.signal?.throwIfAborted()
        // The optional crop is outside the observation identity. Publish
        // bytes and descriptor together, even if another preparer wins.
        if(request.transport&&await stat(path.join(temp,"frames.json")).catch(()=>null)){
          const stamp=fileStamp(path.join(temp,"frames.yuv"))
          await writeFile(path.join(temp,"frames.json"),JSON.stringify({...request.transport,stamp}))
        }
        const dest=path.join(opt.dir,key)
        try {await rename(temp,dest)}
        catch(e){
          if(!(await stat(dest).catch(()=>null)))throw e
          await readVisionArtifact(opt.dir,key,artifact.digest)
        }
        ready.set(key,JSON.parse(published))
      }
      results.push({data:ready.get(key)!,cached})
    }
    return results
  } finally {
    await Promise.all([...jobs.values()].map(j=>rm(j.temp,{force:true,recursive:true})))
  }
}

export async function prepareVision(request: VisionRequest, opt: VisionOptions): Promise<VisionArtifact> {
  return (await prepareBatch([{request}],opt))[0].data
}
