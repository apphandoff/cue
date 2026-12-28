export class MotionError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly observed?: Record<string, unknown>,
    readonly repair?: string,
  ) {
    super(message);
    this.name = "MotionError";
  }
}

export function finite(value: number, field: string): number {
  if (!Number.isFinite(value)) {
    throw new MotionError("nonfinite", "Expected finite motion parameters and results.", { field });
  }
  return value;
}
