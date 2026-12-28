import { OpticalDevice, Scope } from "./gpu.js";
import { resolveFocus, type ApertureDraw, type FocusResult } from "./focus.js";
import { viewBounds, type Lens, type OpticalView, type Surface } from "./model.js";

export * from "./model.js";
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
      const result = run(scope);
      this.gpu.finish();
      return result;
    } catch (error) {
      scope.release();
      throw error;
    }
  }

  focus(view: OpticalView, surfaces: Surface[], lens: Lens, draw?: ApertureDraw): FocusResult {
    return this.resolve(view, scope => resolveFocus(scope, view, surfaces, lens, draw));
  }

  dispose() {
    this.gpu.dispose();
  }
}
