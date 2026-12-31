import { spawn, execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { createInterface } from 'node:readline'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import { inflate } from 'node:zlib'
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
  const load = async (file: string)=> JSON.parse(await readFile(path.join(home,file),'utf8'))
  return {...await load('models.json'),...await load('flow_models.json')}
}

const workerEnvironment = () => ({
  ...process.env, GROQ_API_KEY:undefined, CUDA_VISIBLE_DEVICES:'', HF_HUB_OFFLINE:'1',
  PYTHONIOENCODING:'utf8', OMP_NUM_THREADS:'2', OPENBLAS_NUM_THREADS:'1', MKL_NUM_THREADS:'2'
})

async function interpreter(opt: Partial<VisionOptions>) {
  if(opt.python) return opt.python
  const local = path.join(modelRoot(opt.modelDir),'.matting-runtime',
    process.platform==='win32'?'Scripts/python.exe':'bin/python')
  return (await stat(local).catch(()=>null))?.isFile()?[local]:defaultPython
}

const mattingPackages = ['torch','torchvision','omegaconf','huggingface_hub','imageio','PIL','tqdm']
const MAX_ACCELERATED_BYTES = 512 * 1024 ** 2
const ACCELERATED_SCHEMA = 'cue/vision-accelerated-1'

export class VisionError extends Error {
  constructor(readonly code: string, message: string, readonly observed?: unknown, readonly repair?: string) {
    super(message)
    this.name = 'VisionError'
  }
}

async function shaFile(filename: string, signal?: AbortSignal) {
  const digest = createHash('sha256')
  for await (const chunk of createReadStream(filename,{signal})) digest.update(chunk as Buffer)
  return digest.digest('hex')
}

const workerEntry = (req: VisionRequest)=>req.kind==='isolate_subject'&&req.previous?'temporal':'worker'

function profile(req: VisionRequest): {provider: string, models: string[], modules: string[]} {
  switch (req.kind) {
    case 'track_point': case 'track_surface':
      if (req.kind==='track_surface' && req.mode!==undefined && req.mode!=='plane')
        throw new VisionError('surface_mode','Only a rigid planar surface can be tracked',req.mode)
      return {provider:'opencv',models:[],modules:['geometry','patch']}
    case 'isolate_subject': {
      const {provider, flow='neuflow-v2'} = req
      if (provider!=='rvm' && provider!=='edgesam-matanyone-e' && provider!=='accelerated')
        throw new VisionError('vision_provider_unavailable','Select a supported human matte provider',provider,
          'Choose rvm for zero-click preview, edgesam-matanyone-e locally, or accelerated with CUE_VISION_ENDPOINT.')
      if (provider==='accelerated') return {provider,models:[],modules:[]}
      if (flow!=='neuflow-v2' && flow!=='dis')
        throw new VisionError('vision_provider_unavailable','Choose neuflow-v2 or dis for flow',flow)
      if (req.previous && provider!=='edgesam-matanyone-e')
        throw new VisionError('prompt_required','Temporal separation needs a prompted subject')
      const models = req.previous?[]:provider==='rvm'?['rvm']:['edgesam_encoder','edgesam_decoder','matanyone_e','matanyone_e_source']
      const modules = req.previous?['edges','boundary','transport']:['inference','edges','transport','matte']
      if (flow==='neuflow-v2') {models.push('neuflow'); modules.push('flow_neuflow')}
      return {provider,models,modules}
    }
    case 'track_person': {
      const part = req.part ?? 'head'
      const models = ['pose']
      if (part === 'head' || part.startsWith('face.')) models.push('face')
      if (/^(left|right)_(wrist|index|hand)/.test(part)) models.push('hand')
      return {provider:'mediapipe',models,modules:['geometry','person']}
    }
    default:
      throw new VisionError('vision_unsupported', 'Unsupported vision request', req.kind)
  }
}

/** Resolve the Python executable before launching. On Windows killing py.exe alone
 * would otherwise leave an orphan process writing into the cancelled job. */
async function runtime(python = defaultPython, required = ['av','cv2','numpy','scipy'], signal?: AbortSignal) {
  try {
    const script = 'import sys,json,importlib.metadata as p,importlib.util as i;mods=json.loads(sys.argv[1]);print(json.dumps([sys.executable,sys.version.split()[0],{k:p.version(v) if i.find_spec(k) else None for k,v in mods.items()}]))'
    const names: Record<string,string> = {cv2:'opencv-python',PIL:'Pillow'}
    const {stdout} = await run(python[0],[...python.slice(1),'-c',script,JSON.stringify(Object.fromEntries(required.map(n=>[n,names[n]??n])))],{windowsHide:true,signal,env:workerEnvironment()})
    const [executable,version,packages]: [string,string,Record<string,string|null>] = JSON.parse(stdout)
    return {executable,version,packages}
  } catch {
    signal?.throwIfAborted()
    throw new VisionError('vision_runtime_missing','Python vision runtime is unavailable',undefined,'Install the documented Python vision dependencies.')
  }
}
export async function visionCapabilities(options: Partial<VisionOptions> = {}) {
  const models = await catalog()
  const runtimeInfo = await runtime(await interpreter(options),['av','cv2','numpy','scipy','mediapipe','onnxruntime',...mattingPackages], options.signal).catch(() => undefined)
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
  const seeded = req.kind==='track_point' || (req.kind==='isolate_subject' &&
    (req.provider==='edgesam-matanyone-e' || req.provider==='accelerated'))
  if ((req.seed!==undefined && !uv(req.seed)) || (seeded && !req.seed) ||
      [req.positive,req.negative].some(group=>group!==undefined && (!Array.isArray(group) || !group.every(uv))))
    throw new VisionError('seed_invalid','Choose a seed inside the oriented source image')
  if (req.kind==='isolate_subject' && req.provider==='rvm' && (req.seed||req.positive?.length||req.negative?.length))
    throw new VisionError('prompt_unsupported','RVM previews the principal person without prompts',undefined,
      'Remove the prompts or select edgesam-matanyone-e.')
  if (req.kind === 'track_surface' && (req.corners?.length !== 4 || !req.corners.every(uv)))
    throw new VisionError('surface_invalid','Supply four cyclic corners in source UV')
}

function planePath(dir: string, plane: VisionPlane) {
  if (!/^[0-9a-f]{64}\/[0-9]+-[\w-]+\.z$/.test(plane.path) || !/^[a-f0-9]{64}$/.test(plane.digest) ||
    plane.compression !== 'zlib' || ![plane.width,plane.height,plane.channels].every(v=>Number.isSafeInteger(v) && v>0))
    throw new VisionError('evidence_invalid','Corrupt vision plane descriptor')
  return path.join(dir,plane.path)
}

/** A verified compressed packet can be transported directly to the rendering context. */
export async function packedPlane(dir: string, plane: VisionPlane) {
  const source = planePath(dir,plane)
  const width = {f32:4,f16:2,u8:1}[plane.dtype]
  const bytes = plane.width * plane.height * plane.channels * width
  if (!(bytes > 0 && bytes <= 512 * 1024**2))
    throw new VisionError('evidence_invalid','Unsupported plane format or extent')
  const packed = await readFile(source).catch(()=>null)
  if (!packed || hash(packed) !== plane.digest) throw new VisionError('evidence_stale','Missing or changed vision plane',plane.path)
  return {packed,bytes}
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

async function executeWorker(executable: string, request: VisionRequest, temp: string, opt: VisionOptions,
  key: string, models: Record<string,Model>) {
  const child = spawn(executable,['-B',path.join(home,workerEntry(request)+'.py')],{
    stdio:['pipe','pipe','pipe'], windowsHide:true,
    env:workerEnvironment(),
  })
  let failure: VisionError | undefined
  let stderr = ''
  child.stderr.setEncoding('utf8').on('data',s=>{stderr=(stderr+s).slice(-1200)})
  child.stdin.on('error',()=>{}) // The worker exit supplies the structured error.
  const lines = createInterface({input:child.stdout})
  lines.on('line',line=>{
    try {
      const event = JSON.parse(line)
      if (event.error) failure = new VisionError(event.error,event.message,event.observed,event.repair)
      if (event.stage) opt.onProgress?.({...event,unit:'samples'})
    } catch (e) {
      failure = new VisionError('vision_protocol','Invalid worker progress message',String(e))
      child.kill()
    }
  })
  const stop = () => {child.kill()}
  opt.signal?.addEventListener('abort',stop,{once:true})
  try {
    const exited = new Promise<number|null>((resolve,reject)=>{
      child.once('close',resolve)
      child.once('error',reject)
    })
    if(opt.signal?.aborted) stop()
    child.stdin.end(JSON.stringify({request,temp,key,models,modelDir:modelRoot(opt.modelDir),dir:path.resolve(opt.dir)}))
    const code = await exited
    opt.signal?.throwIfAborted()
    if (failure) throw failure
    if (code !== 0) throw new VisionError('vision_failed','Local vision worker failed',{code,stderr})
    return JSON.parse(await readFile(path.join(temp,'result.json'),'utf8'))
  } finally {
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
  if (req.kind==='isolate_subject') for (const sample of artifact.samples) {
    if (!sample.visible) continue
    const expected = [['matte','f16',4],['confidence','u8',1],['validity','u8',1]] as const
    for (const [slot,dtype,channels] of expected) {
      const plane=sample.planes?.[slot]
      if (!plane || plane.width!==w || plane.height!==h || plane.dtype!==dtype || plane.channels!==channels)
        throw new VisionError('evidence_invalid','Missing or invalid native human evidence',{pts:sample.pts,slot})
    }
    if (sample.separation?.encoding!=='linear-opposite-residual-v1')
      throw new VisionError('evidence_invalid','Missing native separation support',sample.pts)
  }
}

/** Read and verify a pinned prepared artifact. Does not invoke Python, access models or mutate the cache. */
export async function readVisionArtifact(dir: string, key: string, digest?: string): Promise<VisionArtifact> {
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
  for (const sample of body.samples) for (const plane of Object.values<VisionPlane>(sample.planes??{})) {
    if (await shaFile(planePath(dir,plane)).catch(()=>null) !== plane.digest)
      throw new VisionError('evidence_stale','Vision plane digest mismatch',plane.path)
  }
  return {...body,digest:stored}
}

type AcceleratedReply = {
  jobId?: string
  status?: 'queued'|'running'|'complete'|'failed'
  error?: {code?: string, message?: string, observed?: unknown, repair?: string}
  artifact?: VisionArtifact
  planes?: Record<string,string>
  timing?: Record<string,number>
}
function endpointURL() {
  const value = process.env.CUE_VISION_ENDPOINT?.trim()
  if (!value) throw new VisionError('vision_provider_unavailable',
    'The accelerated vision endpoint is not configured.',undefined,
    'Set CUE_VISION_ENDPOINT or select edgesam-matanyone-e.')
  try { return new URL(value.endsWith('/') ? value : value + '/') }
  catch { throw new VisionError('vision_endpoint_invalid','CUE_VISION_ENDPOINT is not a valid URL.',value) }
}
async function acceleratedManifest(req: VisionRequest) {
  const {path:_,...source}=req.source
  const files=await catalog(), ids=['edgesam_encoder','edgesam_decoder','matanyone_e','matanyone_e_source','neuflow']
  const models=Object.fromEntries(ids.map(id=>[id,files[id]??null]))
  return {schema:ACCELERATED_SCHEMA,request:{...req,source},kernels:{matte:'edgesam-matanyone-e',flow:req.flow??'neuflow-v2',artifact:'cue-native-planes-v1',models}}
}
async function acceleratedVision(req: VisionRequest, opt: VisionOptions): Promise<VisionArtifact> {
  if (req.previous) throw new VisionError('vision_provider_unavailable',
    'The accelerated provider does not accept temporal edge upgrades yet.',undefined,
    'Prepare the complete requested interval with the accelerated provider.')
  const manifest=await acceleratedManifest(req), requestDigest=hash(canonical(manifest))
  const expectedKey=hash(canonical({...manifest,requestDigest}))
  if (await stat(path.join(opt.dir,expectedKey)).catch(()=>null)) {
    const cached=await readVisionArtifact(opt.dir,expectedKey)
    validateResult(req,cached)
    return cached
  }
  const base=endpointURL()
  const submit = await fetch(new URL('v1/vision/jobs',base),{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({...manifest,requestDigest}),signal:opt.signal,redirect:'error'})
  if (!submit.ok) {
    const body=await submit.json().catch(()=>undefined) as AcceleratedReply|undefined
    const error=body?.error
    throw new VisionError(error?.code??'vision_provider_unavailable',error?.message??'The accelerated vision endpoint rejected submission.',
      error?.observed??{status:submit.status},error?.repair??'Check the endpoint contract and availability.')
  }
  const first=await submit.json() as AcceleratedReply
  if (!first.jobId) throw new VisionError('vision_protocol','Accelerated endpoint returned no job ID.')
  const jobURL=new URL('v1/vision/jobs/'+encodeURIComponent(first.jobId),base)
  const cancel=()=>{void fetch(jobURL,{method:'DELETE',redirect:'error'}).catch(()=>{})}
  opt.signal?.addEventListener('abort',cancel,{once:true})
  try {
    let reply=first, waited=0
    while (reply.status!=='complete') {
      opt.signal?.throwIfAborted()
      if (reply.status==='failed') throw new VisionError(reply.error?.code??'vision_provider_failed',
        reply.error?.message??'The accelerated vision job failed.',reply.error?.observed,reply.error?.repair)
      if (waited>=900000) throw new VisionError('vision_timeout','The accelerated vision job exceeded its bounded wait.')
      await new Promise(resolve=>setTimeout(resolve,Math.min(2000,100+waited/20)))
      waited+=Math.min(2000,100+waited/20)
      const poll=await fetch(jobURL,{headers:{accept:'application/json'},signal:opt.signal,redirect:'error'})
      if (!poll.ok) {
        const body=await poll.json().catch(()=>undefined) as AcceleratedReply|undefined
        const error=body?.error
        throw new VisionError(error?.code??'vision_provider_unavailable',error?.message??'The accelerated vision poll failed.',
          error?.observed??{status:poll.status},error?.repair)
      }
      reply=await poll.json() as AcceleratedReply
    }
    const artifact=reply.artifact, planes=reply.planes
    if (!artifact||!planes||artifact.provenance?.requestDigest!==requestDigest)
      throw new VisionError('evidence_invalid','Accelerated artifact does not match the submitted request.',
        {requestDigest,artifactDigest:artifact?.digest})
    validateResult(req,artifact)
    if (artifact.key!==expectedKey)
      throw new VisionError('evidence_invalid','Accelerated artifact key does not match the request manifest.')
    const folder=path.join(opt.dir,artifact.key), temp=path.join(opt.dir,'.accelerated-'+randomUUID())
    await mkdir(temp,{recursive:true})
    try {
      let transferred=0
      for (const sample of artifact.samples) for (const plane of Object.values<VisionPlane>(sample.planes??{})) {
        const encoded=planes[plane.path]
        if (typeof encoded!=='string') throw new VisionError('evidence_invalid','Accelerated artifact omitted a vision plane.',plane.path)
        const bytes=Buffer.from(encoded,'base64'); transferred+=bytes.byteLength
        if (transferred>MAX_ACCELERATED_BYTES) throw new VisionError('evidence_invalid','Accelerated artifact exceeded the transfer bound.')
        if (hash(bytes)!==plane.digest) throw new VisionError('evidence_stale','Accelerated plane digest mismatch.',plane.path)
        const relative=plane.path.startsWith(artifact.key+'/')?plane.path.slice(artifact.key.length+1):undefined
        if (!relative||relative.includes('..')||path.isAbsolute(relative)) throw new VisionError('evidence_invalid','Invalid accelerated plane path.',plane.path)
        const out=path.join(temp,relative); await mkdir(path.dirname(out),{recursive:true}); await writeFile(out,bytes)
      }
      const {digest,...body}=artifact
      if (hash(canonical(body))!==digest) throw new VisionError('evidence_invalid','Accelerated manifest digest mismatch.')
      await writeFile(path.join(temp,'manifest.json'),canonical(artifact))
      await rm(folder,{recursive:true,force:true}); await rename(temp,folder)
      const saved=await readVisionArtifact(opt.dir,artifact.key,digest)
      return {...saved,provenance:{...saved.provenance,provider:'accelerated',requestDigest,timing:reply.timing??{}}}
    } finally { await rm(temp,{recursive:true,force:true}) }
  } finally { opt.signal?.removeEventListener('abort',cancel) }
}

export async function prepareVision(req: VisionRequest, opt: VisionOptions): Promise<VisionArtifact> {
  validateRequest(req)
  opt.signal?.throwIfAborted()
  const {provider,models,modules} = profile(req)
  if (req.provider && provider !== req.provider)
    throw new VisionError('vision_provider_unavailable','Requested method is unavailable for this evidence type',req.provider, 'Select a supported method explicitly.')
  if (provider==='accelerated') return acceleratedVision(req,opt)
  const {path:sourcePath,...source} = req.source
  if (req.kind==='isolate_subject' && req.previous) {
    // Load the authenticated manifest, never trust caller-supplied planes,
    // identity, or claimed timestamps from a prior run.
    const prior=await readVisionArtifact(opt.dir,req.previous.key,req.previous.digest)
    const {flow,seed,positive,negative,temporalEdges}=prior.provenance
    if (prior.kind!==req.kind || prior.method!==provider || prior.ref!==req.ref || temporalEdges ||
        canonical(prior.source)!==canonical(source) ||
        (flow as {provider:string})?.provider!==(req.flow??'neuflow-v2') ||
        canonical([seed,positive,negative])!==canonical([req.seed,req.positive??[],req.negative??[]]))
      throw new VisionError('evidence_stale','The prior observation has a different source or subject selection')
    const stamps=new Map(prior.samples.map(s=>[s.displayID,s.pts]))
    if (req.samples.some(s=>stamps.get(s.displayID)!==s.pts))
      throw new VisionError('presentation_mismatch','The prior observation does not cover the requested timestamps')
    validateResult({...req,samples:prior.samples},prior)
    req={...req,previous:prior}
  }
  const actualSource = await shaFile(sourcePath,opt.signal).catch(()=>null)
  opt.signal?.throwIfAborted()
  if (!actualSource) throw new VisionError('source_missing','Original media is unavailable')
  if (actualSource !== source.digest)
    throw new VisionError('source_changed','Original media no longer matches the bound digest')
  const files = await catalog()
  const selected: Record<string,Model> = {}
  for (const id of models) {
    const m = files[id]
    const actual = await shaFile(path.join(modelRoot(opt.modelDir),m.name),opt.signal).catch(()=>null)
    opt.signal?.throwIfAborted()
    if (actual !== m.sha256) throw new VisionError(actual ? 'model_changed' : 'model_missing',
      'A pinned vision model is unavailable',{model:id,expected:m.sha256,actual},'Run src/vision/install.py for the required model.')
    selected[id] = {name:m.name,sha256:m.sha256}
  }
  const packages = ['av','cv2','numpy','scipy']
  if (models.some(id=>['pose','face','hand'].includes(id))) packages.push('mediapipe')
  if (models.some(id=>files[id].name.endsWith('.onnx'))) packages.push('onnxruntime')
  if (models.includes('matanyone_e')) packages.push(...mattingPackages)
  else if (models.includes('neuflow')) packages.push('torch')
  const {executable,...versions} = await runtime(await interpreter(opt),packages,opt.signal)
  for (const name of packages) if (!versions.packages[name])
    throw new VisionError('vision_runtime_missing','Missing vision dependency',name)
  const kernels = Object.fromEntries(await Promise.all([workerEntry(req),'common',...modules].map(async m=>
    [m,hash(await readFile(path.join(home,m+'.py'),'utf8').then(s=>s.replace(/\r\n/g,'\n')))])))
  const provenance = {provider,models:selected,versions,kernels}
  const input = {...req,provider,source}
  if (req.kind==='isolate_subject') input.flow??='neuflow-v2'
  const key = hash(canonical({input,provenance}))
  const dest = path.join(opt.dir,key)
  if (await stat(dest).catch(()=>null)) {
    const artifact = await readVisionArtifact(opt.dir,key)
    validateResult(req,artifact)
    opt.onProgress?.({stage:'cached',completed:req.samples.length,total:req.samples.length,unit:'samples'})
    return artifact
  }
  const temp = path.resolve(opt.dir,'.preparing-'+randomUUID())
  await mkdir(temp,{recursive:true})
  try {
    const result = await executeWorker(executable,{...req,provider},temp,opt,key,selected)
    const body = {...result,key,kind:req.kind,source,ref:req.ref,timeBase:source.timeBase,
      provenance:{...provenance,...result.provenance}}
    const artifact: VisionArtifact = {...body,digest:hash(canonical(body))}
    validateResult(req,artifact)
    await rm(path.join(temp,'result.json'))
    const published = canonical(artifact)
    await writeFile(path.join(temp,'manifest.json'),published)
    opt.signal?.throwIfAborted()
    try {await rename(temp,dest)}
    catch (e) {
      if (!(await stat(dest).catch(()=>null))) throw e
      return readVisionArtifact(opt.dir,key,artifact.digest)
    }
    return JSON.parse(published)
  } finally {
    await rm(temp,{force:true,recursive:true})
  }
}

export { createAcceleratedVisionWorker } from './accelerated-worker.js'
