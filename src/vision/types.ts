/** Public boundary for source-space preparation. All sample keys are presentation ticks. */
export type XY = [number, number]
export type VisionKind = 'track_person' | 'track_point' | 'track_surface' | 'isolate_subject' | 'solve_camera' | 'reconstruct'
export interface VisionSource {
  path: string
  digest: string
  stream: number
  timeBase: XY
  /** Encoded raster, before the signed display rotation in degrees. */
  width: number
  height: number
  rotation: number
  color?: {transfer?: string, matrix?: string, primaries?: string, range?: string, chroma?: string}
}
export interface Presentation { pts: number, displayID: number }
export interface VisionRequest {
  kind: VisionKind
  source: VisionSource
  samples: Presentation[]
  /** Reference PTS. It may be outside the requested output interval. */
  ref: number
  /** Coordinates throughout are oriented uncropped source UV, top left (0,0). */
  seed?: XY
  positive?: XY[]
  negative?: XY[]
  part?: string
  mirrored?: boolean
  corners?: XY[]
  mode?: 'plane' | 'deform' | 'relative' | 'metric'
  motion?: 'auto' | 'fixed' | 'world' | 'view'
  provider?: string
  flow?: 'neuflow-v2' | 'dis'
  constraints?: {pts: number, uv: XY, z: number, sigma: number}[]
  /** Row-major calibrated intrinsics in oriented pixels. */
  K?: number[]
  focal?: number
  /** Only independently measured calibration. Relative depth never supplies these. */
  calibration?: {
    K: number[]
    metresPerUnit: number
    relativeSigma: number
    provenance: string
    focalMm?: number
    activeWidthMm?: number
  }
  /** Optional verified prior. For a prompted matte this requests a temporal
   * edge pass over the same observation without rerunning segmentation. */
  previous?: VisionArtifact
  /** Optional pinned input evidence, e.g. subject masks for static pose fitting. */
  subject?: VisionArtifact
}
export interface VisionOptions {
  /** Content-addressed artifact cache root. Plane paths are relative to this directory. */
  dir: string
  modelDir?: string
  /** Executable followed by optional leading arguments. */
  python?: string[]
  signal?: AbortSignal
  onProgress?: (event: {stage: string, completed: number, total: number, unit: 'samples'}) => void
}
export interface VisionPlane {
  path: string
  digest: string
  width: number
  height: number
  channels: number
  dtype: 'f16' | 'f32' | 'u8'
  compression: 'zlib'
}
export interface VisionMesh {
  /** Row-major output positions in upright UV for a regular grid on [0,1]². */
  rows: number
  cols: number
  vertices: XY[]
  confidence: number[]
  invalidCells: number[]
}
export interface Ownership {
  core: [number,number,number,number] | null
  runs: [number,number,number,number][]
}
export interface VisionSample extends Presentation {
  visible: boolean
  confidence?: number
  /** Source-linear premultiplied F = aI+R and B = (1-a)I-R.
   *  Validity 255 = observed/reconstructed, 128 = opaque (hidden B unknown), 0 = gap. */
  separation?: {encoding:'linear-opposite-residual-v1', unsupported:number, opaque:number, gaps?:[number,number,number,number][], ownership?:Ownership}
  reason?: string
  uv?: XY
  rawUV?: XY
  /** Row-major 2x2 orthonormal basis in upright pixels, multiply by scale to transport. */
  axes?: [number, number, number, number]
  scale?: number
  velocity?: XY
  covariance?: number[]
  support?: Record<string, unknown>
  /** Row-major unit-square to source-UV homography. */
  H?: number[]
  mesh?: VisionMesh
  /** R=a(F-I),a in matte.rgba, R32F camera Z in z, R16F σZ in sigma. */
  planes?: Partial<Record<'matte' | 'confidence' | 'z' | 'sigma' | 'validity' | 'normal' | 'raw' | 'boundary' | 'foregroundZ' | 'backgroundZ', VisionPlane>>
  K?: number[]
  /** Row-major 4x4 world-to-camera matrix only for supported poses. */
  T?: number[]
  poseSupport?: string
  fit?: Record<string, unknown>
}
export interface VisionArtifact {
  digest: string
  key: string
  kind: VisionKind
  method: string
  source: Omit<VisionSource, 'path'>
  size: XY
  timeBase: XY
  ref: number
  samples: VisionSample[]
  basisID?: string
  units?: 'u' | 'm'
  scope?: 'view' | 'world'
  scaleSource?: string
  limitations?: string[]
  provenance: Record<string,unknown>
}
