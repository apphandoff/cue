export interface SourceSpan {
  start: number; end: number; line: number; column: number;
}
export interface Diagnostic {
  code: string; severity: "error" | "warning" | "info"; message: string;
  node?: string; address?: string; requestId?: string; span?: SourceSpan;
  project?: unknown; source?: unknown; uv?: number[];
  observed?: unknown; required?: unknown; repair?: string;
  support?: import("./diagnostic-support.js").FailureSupport;
}
export type StatusCode = 2 | 3 | 4 | 5 | 130;
export class CueError extends Error {
  constructor(readonly diagnostic: Diagnostic, readonly status: StatusCode = 2){
    super(diagnostic.message); this.name = "CueError";
  }
  get code() { return this.diagnostic.code; }
}
export function fail(code: string, message: string, context: Partial<Diagnostic> = {}, status: StatusCode = 2): never {
  throw new CueError({ severity: "error", ...context, code, message },status);
}
export function checkAbort(signal?: AbortSignal) {
  if(signal?.aborted) fail("cancelled","Operation cancelled.",{},130);
}
export type Progress = (stage:string,completed:number,total?:number,unit?:string)=>void;
