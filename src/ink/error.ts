/** A geometry failure has a concrete author-facing remedy. The caller supplies the owning address. */
export class InkError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly observed?: Record<string, unknown>,
    readonly repair?: string,
  ) {
    super(message);
    this.name = "InkError";
  }
}

export function finite(value: number, field: string): number {
  if (!Number.isFinite(value)) {
    throw new InkError("invalid_number", `${field} must be finite.`, { field });
  }
  return value;
}

export function positive(value: number, field: string): number {
  if (finite(value, field) <= 0) {
    throw new InkError("invalid_dimension", `${field} must be positive.`, { field, value });
  }
  return value;
}

export function interval(range: readonly number[], length: number, kind: string): void {
  if (range.length !== 2 || !range.every(Number.isInteger) || range[0] < 0 ||
      range[0] >= range[1] || range[1] > length) {
    throw new InkError("selector_range", `The ${kind} selection is outside this run.`,
      { range, length }, `Choose a nonempty half-open ${kind} range within [0,${length}).`);
  }
}
