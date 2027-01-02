/** Public boundary for source-space preparation. All sample keys are presentation ticks. */
export type XY = [number, number]
export type VisionKind = 'track_person' | 'track_point' | 'track_surface' | 'isolate_subject' | 'reconstruct'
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
  /** Reference scale region in upright source UV, [x,y,width,height]. */
  region?: [number,number,number,number]
  part?: string
  mirrored?: boolean
  corners?: XY[]
  mode?: 'plane'
  transport?: {ids:number[];crop:[number,number,number,number]}
  provider?: string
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
export interface VisionSample extends Presentation {
  visible: boolean
  confidence?: number
  /** Half-opacity extent in upright source pixels (x, y, width, height). */
  core?: [number,number,number,number]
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
  planes?: {matte?:VisionPlane, z?:VisionPlane}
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
  limitations?: string[]
  provenance: Record<string,unknown>
}
