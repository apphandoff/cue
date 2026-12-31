import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { mkdir, readFile, rm, stat } from 'node:fs/promises'
import path from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'

type ModelPin = {name: string, sha256: string, url?: string}
type Manifest = {
  schema: 'cue/vision-accelerated-1'
  request: Record<string, unknown> & {kind: 'isolate_subject', source: {digest: string}}
  kernels: {matte: string, flow: string, artifact: string, models: Record<string, ModelPin>}
  requestDigest: string
}
type Plane = {path: string, digest: string, width: number, height: number, channels: number,
  dtype: 'f16'|'f32'|'u8', compression: 'zlib'}
type Sample = {pts: number, displayID: number, planes?: Record<string, Plane>}
type Artifact = {
  digest: string
  key: string
  kind: string
  method: string
  source: Record<string, unknown>
  size: [number, number]
  timeBase: [number, number]
  ref: number
  samples: Sample[]
  provenance: Record<string, unknown>
  [key: string]: unknown
}
type ErrorBody = {code: string, message: string, observed?: unknown, repair?: string}
type Job = {
  id: string
  manifest: Manifest
  expectedKey: string
  sourcePath: string
  temp: string
  status: 'queued'|'running'|'complete'|'failed'
  created: number
  child?: ChildProcess
  artifact?: Artifact
  planes?: Record<string, string>
  timing?: Record<string, number>
  error?: ErrorBody
}

export interface AcceleratedVisionWorkerOptions {
  /** Resolve a source digest to an on-disk source. The wire request never carries a path. */
  sourceByDigest: ReadonlyMap<string, string> | Record<string, string> | ((digest: string) => string | undefined | Promise<string | undefined>)
  modelDir?: string
  python?: string[]
  maxJobs?: number
  maxBodyBytes?: number
  maxTransferBytes?: number
  ttlMs?: number
}

export interface AcceleratedVisionWorker {
  server: Server
  listen(port?: number, host?: string): Promise<{port: number}>
  close(): Promise<void>
}

const here = path.dirname(fileURLToPath(import.meta.url))
const defaultPython = process.platform === 'win32' ? ['py', '-3.11'] : ['python3']
const defaultModelDir = path.resolve('.models/vision')
const sha256 = (value: string | Buffer) => createHash('sha256').update(value).digest('hex')
const canonical = (value: unknown) => JSON.stringify(value, (_, v) =>
  v && typeof v === 'object' && !Array.isArray(v)
    ? Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]]))
    : v)
const json = (res: ServerResponse, status: number, body: unknown) => {
  const data = Buffer.from(JSON.stringify(body), 'utf8')
  res.statusCode = status
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('content-length', data.byteLength)
  res.end(data)
}
const fail = (code: string, message: string, observed?: unknown, repair?: string): ErrorBody =>
  ({code, message, ...(observed === undefined ? {} : {observed}), ...(repair === undefined ? {} : {repair})})
const statusFor = (code: string) =>
  code === 'vision_job_missing' ? 404 : code === 'vision_busy' ? 429 :
  code === 'source_missing' || code === 'model_missing' ? 404 :
  code === 'model_changed' || code === 'evidence_stale' ? 409 : 400

async function hashFile(filename: string) {
  const digest = createHash('sha256')
  for await (const chunk of createReadStream(filename)) digest.update(chunk as Buffer)
  return digest.digest('hex')
}

async function readJson(filename: string) {
  return JSON.parse(await readFile(filename, 'utf8')) as Record<string, ModelPin>
}

async function localCatalog() {
  return {
    ...await readJson(path.join(here, 'models.json')),
    ...await readJson(path.join(here, 'flow_models.json'))
  }
}

function sourceResolver(value: AcceleratedVisionWorkerOptions['sourceByDigest'], digest: string) {
  if (typeof value === 'function') return value(digest)
  if (typeof (value as ReadonlyMap<string, string>).get === 'function') return (value as ReadonlyMap<string, string>).get(digest)
  return (value as Record<string, string>)[digest]
}

async function boundedBody(req: IncomingMessage, maxBytes: number) {
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of req) {
    const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    total += data.byteLength
    if (total > maxBytes) {
      req.destroy()
      throw Object.assign(new Error('request body exceeds the bounded transfer size'), {code: 'request_too_large'})
    }
    chunks.push(data)
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown> }
  catch { throw Object.assign(new Error('request body is not valid JSON'), {code: 'request_invalid'}) }
}

function validateManifest(body: Record<string, unknown>): Manifest {
  if (body.schema !== 'cue/vision-accelerated-1' || !body.request || !body.kernels || typeof body.requestDigest !== 'string')
    throw Object.assign(new Error('unsupported accelerated vision manifest'), {code: 'evidence_invalid'})
  const request = body.request as Manifest['request']
  const kernels = body.kernels as Manifest['kernels']
  if (request.kind !== 'isolate_subject' || request.provider !== 'accelerated' ||
      !request.source || typeof request.source.digest !== 'string' ||
      kernels.matte !== 'edgesam-matanyone-e' || !['neuflow-v2', 'dis'].includes(kernels.flow) ||
      kernels.artifact !== 'cue-native-planes-v1' || !kernels.models ||
      !/^[a-f0-9]{64}$/.test(body.requestDigest))
    throw Object.assign(new Error('accelerated manifest does not select the pinned kernels'), {code: 'evidence_invalid'})
  const withoutDigest = {...body}
  delete withoutDigest.requestDigest
  const actual = sha256(canonical(withoutDigest))
  if (actual !== body.requestDigest)
    throw Object.assign(new Error('requestDigest does not authenticate the submitted manifest'), {code: 'evidence_invalid', observed: {expected: actual, received: body.requestDigest}})
  return body as unknown as Manifest
}

async function verifyModels(manifest: Manifest, modelDir: string) {
  const catalog = await localCatalog()
  const selected: Record<string, {name: string, sha256: string}> = {}
  for (const [id, pin] of Object.entries(manifest.kernels.models)) {
    const expected = catalog[id]
    if (!expected || !pin || pin.name !== expected.name || pin.sha256 !== expected.sha256)
      throw Object.assign(new Error('accelerated model pin differs from the local catalog'), {code: 'model_changed', observed: {id, requested: pin, expected}, repair: 'Use the pinned model manifest shipped with Cue.'})
    const filename = path.join(modelDir, expected.name)
    const actual = await hashFile(filename).catch(() => null)
    if (!actual) throw Object.assign(new Error('pinned accelerated model is unavailable'), {code: 'model_missing', observed: {id, filename}, repair: 'Install the exact pinned model before selecting accelerated.'})
    if (actual !== expected.sha256) throw Object.assign(new Error('pinned accelerated model changed'), {code: 'model_changed', observed: {id, expected: expected.sha256, actual}, repair: 'Restore the exact pinned model bytes before selecting accelerated.'})
    selected[id] = {name: expected.name, sha256: expected.sha256}
  }
  return selected
}

async function terminate(child: ChildProcess | undefined) {
  if (!child || child.exitCode !== null) return
  if (process.platform === 'win32' && child.pid) {
    await new Promise<void>(resolve => {
      execFile('taskkill', ['/PID', String(child.pid), '/T', '/F'], {windowsHide: true}, () => resolve())
    })
  } else child.kill('SIGTERM')
}

export function createAcceleratedVisionWorker(options: AcceleratedVisionWorkerOptions): AcceleratedVisionWorker {
  const maxJobs = Math.max(1, options.maxJobs ?? 2)
  const maxBodyBytes = options.maxBodyBytes ?? 2 * 1024 * 1024
  const maxTransferBytes = options.maxTransferBytes ?? 512 * 1024 ** 2
  const ttlMs = options.ttlMs ?? 15 * 60_000
  const modelDir = path.resolve(options.modelDir ?? defaultModelDir)
  const jobs = new Map<string, Job>()
  const timer = setInterval(() => {
    const cutoff = Date.now() - ttlMs
    for (const [id, job] of jobs) {
      if (job.created < cutoff && (job.status === 'complete' || job.status === 'failed')) {
        void rm(job.temp, {recursive: true, force: true})
        jobs.delete(id)
      }
    }
  }, Math.min(ttlMs, 60_000))
  timer.unref()

  const execute = async (job: Job) => {
    job.status = 'running'
    const started = performance.now()
    const localPython = path.join(modelDir, '.matting-runtime', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python')
    const python = options.python ?? ((await stat(localPython).catch(() => null))?.isFile() ? [localPython] : defaultPython)
    const worker = path.join(here, 'worker.py')
    const request = {...job.manifest.request, provider: 'edgesam-matanyone-e', source: {
      ...(job.manifest.request.source as Record<string, unknown>), path: job.sourcePath
    }}
    await mkdir(job.temp, {recursive: true})
    const child = spawn(python[0], [...python.slice(1), '-B', worker], {
      windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
      env: {...process.env, GROQ_API_KEY: undefined, CUDA_VISIBLE_DEVICES: '', HF_HUB_OFFLINE: '1',
        PYTHONIOENCODING: 'utf8', OMP_NUM_THREADS: '2', OPENBLAS_NUM_THREADS: '1', MKL_NUM_THREADS: '2'}
    })
    job.child = child
    let stderr = ''
    const stages: Record<string, number> = {}
    let workerFailure: ErrorBody | undefined
    child.stderr?.setEncoding('utf8').on('data', value => { stderr = (stderr + value).slice(-2000) })
    const lines = child.stdout ? createInterface({input: child.stdout}) : undefined
    lines?.on('line', line => {
      try {
        const event = JSON.parse(line) as {stage?: string, completed?: number, total?: number, error?: string, message?: string, observed?: unknown, repair?: string}
        if (event.error) workerFailure = fail(event.error, event.message ?? 'Accelerated worker failed', event.observed, event.repair)
        if (event.stage && event.completed === 0) stages[event.stage] = performance.now()
      } catch { /* worker errors are reported by exit and stderr */ }
    })
    const close = new Promise<number>((resolve, reject) => {
      child.once('error', reject)
      child.once('close', code => resolve(code ?? -1))
    })
    child.stdin?.end(JSON.stringify({request, temp: job.temp, key: job.expectedKey, models: job.manifest.kernels.models,
      modelDir, dir: job.temp}))
    try {
      const code = await close
      if (code !== 0) throw Object.assign(new Error(workerFailure?.message ?? 'accelerated worker failed'), {
        code: workerFailure?.code ?? 'vision_failed', observed: workerFailure?.observed ?? {exitCode: code, stderr}, repair: workerFailure?.repair})
      const result = JSON.parse(await readFile(path.join(job.temp, 'result.json'), 'utf8')) as Record<string, unknown>
      const body = {...result, key: job.expectedKey, kind: job.manifest.request.kind,
        source: job.manifest.request.source, ref: job.manifest.request.ref,
        timeBase: (job.manifest.request.source as Record<string, unknown>).timeBase,
        provenance: {...(result.provenance as Record<string, unknown> ?? {}), provider: 'accelerated',
          requestDigest: job.manifest.requestDigest, kernels: job.manifest.kernels}}
      const artifact = {...body, digest: sha256(canonical(body))} as unknown as Artifact
      if (!Array.isArray(artifact.samples) || artifact.samples.length === 0)
        throw Object.assign(new Error('accelerated worker returned no samples'), {code: 'evidence_invalid'})
      const encoded: Record<string, string> = {}
      let transferred = 0
      for (const sample of artifact.samples) {
        for (const plane of Object.values(sample.planes ?? {})) {
          if (!/^[a-f0-9]{64}\/[0-9]+-[\w-]+\.z$/.test(plane.path) || !plane.path.startsWith(job.expectedKey + '/'))
            throw Object.assign(new Error('accelerated worker returned an invalid plane path'), {code: 'evidence_invalid', observed: plane.path})
          const filename = path.join(job.temp, path.basename(plane.path))
          const bytes = await readFile(filename).catch(() => null)
          if (!bytes || sha256(bytes) !== plane.digest)
            throw Object.assign(new Error('accelerated worker returned a stale plane'), {code: 'evidence_stale', observed: plane.path})
          transferred += bytes.byteLength
          if (transferred > maxTransferBytes)
            throw Object.assign(new Error('accelerated artifact exceeds the bounded transfer size'), {code: 'transfer_excessive', observed: {bytes: transferred, max: maxTransferBytes}})
          encoded[plane.path] = bytes.toString('base64')
        }
      }
      job.artifact = artifact
      job.planes = encoded
      job.timing = {workerMs: performance.now() - started, ...(Object.fromEntries(Object.entries(stages).map(([k, v]) => [k + 'AtMs', v - started])))}
      await rm(job.temp, {recursive: true, force: true})
      job.status = 'complete'
    } catch (error) {
      const e = error as {code?: string, message?: string, observed?: unknown, repair?: string}
      job.error = fail(e.code ?? 'vision_failed', e.message ?? 'Accelerated worker failed', e.observed, e.repair)
      job.status = 'failed'
      await rm(job.temp, {recursive: true, force: true})
    } finally {
      lines?.close()
      job.child = undefined
    }
  }

  const route = async (req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? '/', 'http://cue.local')
    try {
      if (req.method === 'POST' && url.pathname === '/v1/vision/jobs') {
        const active = [...jobs.values()].filter(j => j.status === 'queued' || j.status === 'running').length
        if (active >= maxJobs) return json(res, 429, {error: fail('vision_busy', 'The bounded accelerated worker is at capacity', {active, maxJobs})})
        const body = await boundedBody(req, maxBodyBytes)
        const manifest = validateManifest(body)
        const sourcePath = await sourceResolver(options.sourceByDigest, manifest.request.source.digest)
        if (!sourcePath || !(await stat(sourcePath).catch(() => null))?.isFile())
          return json(res, 404, {error: fail('source_missing', 'The authenticated source digest is not available to this worker', manifest.request.source.digest, 'Register the original source bytes for this digest.')})
        const actualSource = await hashFile(sourcePath)
        if (actualSource !== manifest.request.source.digest)
          return json(res, 409, {error: fail('source_changed', 'The source resolver returned bytes with a different digest', {expected: manifest.request.source.digest, actual: actualSource}, 'Use the original source matching the bound digest.')})
        await verifyModels(manifest, modelDir)
        const expectedKey = sha256(canonical({...body, requestDigest: manifest.requestDigest}))
        const id = cryptoRandomUUID()
        const temp = path.join(path.resolve('.cue-accelerated-jobs'), id)
        const job: Job = {id, manifest, expectedKey, sourcePath, temp, status: 'queued', created: Date.now()}
        jobs.set(id, job)
        void execute(job)
        return json(res, 202, {jobId: id, status: 'queued'})
      }
      const match = url.pathname.match(/^\/v1\/vision\/jobs\/([^/]+)$/)
      if (match) {
        const id = decodeURIComponent(match[1])
        const job = jobs.get(id)
        if (!job) return json(res, 404, {error: fail('vision_job_missing', 'The accelerated vision job is unknown', id)})
        if (req.method === 'DELETE') {
          if (job.status === 'queued' || job.status === 'running') {
            await terminate(job.child)
            job.error = fail('vision_cancelled', 'The accelerated vision job was cancelled by the caller', {jobId: id})
            job.status = 'failed'
            await rm(job.temp, {recursive: true, force: true})
          }
          return json(res, 200, {jobId: id, status: job.status, ...(job.error ? {error: job.error} : {})})
        }
        if (req.method === 'GET') return json(res, 200, {jobId: id, status: job.status,
          ...(job.status === 'complete' ? {artifact: job.artifact, planes: job.planes, timing: job.timing} : {}),
          ...(job.status === 'failed' ? {error: job.error} : {})})
      }
      return json(res, 404, {error: fail('vision_route_missing', 'Unknown accelerated vision route')})
    } catch (error) {
      const e = error as {code?: string, message?: string, observed?: unknown, repair?: string}
      return json(res, statusFor(e.code ?? 'request_invalid'), {error: fail(e.code ?? 'request_invalid', e.message ?? 'Invalid accelerated vision request', e.observed, e.repair)})
    }
  }

  const server = createServer((req, res) => { void route(req, res) })
  return {
    server,
    listen(port = 0, host = '127.0.0.1') {
      return new Promise(resolve => {
        server.listen(port, host, () => resolve({port: (server.address() as import('node:net').AddressInfo).port}))
      })
    },
    close() {
      clearInterval(timer)
      return new Promise<void>(async resolve => {
        await Promise.all([...jobs.values()].filter(j => j.status === 'queued' || j.status === 'running').map(async job => {
          await terminate(job.child)
          job.error = fail('vision_cancelled', 'The accelerated worker was closed while the job was active', {jobId: job.id})
          job.status = 'failed'
          await rm(job.temp, {recursive: true, force: true})
        }))
        server.close(() => resolve())
      })
    }
  }
}

function cryptoRandomUUID() {
  return createHash('sha256').update(`${Date.now()}-${Math.random()}-${process.pid}`).digest('hex').slice(0, 32)
}
