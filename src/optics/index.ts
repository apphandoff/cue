import { OpticalDevice, Scope } from "./gpu.js";
import { drawState, uploadState } from "./state.js";
import { uploadEvidence, splitMaterials, type OpticalPlane } from "./evidence.js";
import { resolveFocus, type ApertureDraw, type FocusResult } from "./focus.js";
import { illuminate, type LightingResult } from "./light.js";
import { viewBounds, type Lens, type OpticalView, type Surface, type ViewLight } from "./model.js";

export * from "./model.js";
export * from "./planes.js";
export * from "./transform.js";
export type { OpticalPlane } from "./evidence.js";
export type { LightingResult, VisibilityReport } from "./light.js";
export { apertureOffset, type ApertureDraw, type ApertureView, type FocusResult } from "./focus.js";

/** One instance per WebGL context. The caller releases every result after the last consumer. */
export class Optics {
  private readonly gpu: OpticalDevice;
  constructor(gl: WebGL2RenderingContext) {
    this.gpu = new OpticalDevice(gl);
  }

  private resolve<T>(view: OpticalView, run: (scope: Scope) => T): T {
    viewBounds(view);
    const scope = new Scope(this.gpu, view.size);
    try {
      return drawState(this.gpu.gl, this.gpu.maxSamplers, () => {
        const result = run(scope);
        this.gpu.finish();
        return result;
      });
    } catch (error) {
      scope.release();
      throw error;
    }
  }

  upload(plane: OpticalPlane, raw: ArrayBuffer) {
    const scope = new Scope(this.gpu, plane.size);
    try {
      return uploadState(this.gpu.gl, () => uploadEvidence(scope, plane, raw));
    } catch (error) {
      scope.release();
      throw error;
    }
  }

  split(view: OpticalView, plate: WebGLTexture, matte: WebGLTexture) {
    return this.resolve(view, scope => splitMaterials(scope, plate, matte));
  }

  focus(view: OpticalView, surfaces: Surface[], lens: Lens, draw?: ApertureDraw): FocusResult {
    return this.resolve(view, scope => resolveFocus(scope, view, surfaces, lens, draw));
  }

  light(view: OpticalView, surface: Surface, lights: ViewLight[], occluders: Surface[] = []): LightingResult {
    return this.resolve(view, scope => illuminate(scope, view, surface, lights, occluders));
  }

  dispose() {
    this.gpu.dispose();
  }
}
