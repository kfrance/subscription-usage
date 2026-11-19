/**
 * Value guards the providers, the cache, and the inventory reader all need.
 *
 * Every one of these was written separately in each vendor's file before the two
 * repositories were merged, so the package inherited five copies of `isRecord`
 * and four of the error renderer — one of them under a different name, which is
 * how you end up auditing error text and missing a call site. They are internal:
 * `src/lib/index.ts` does not re-export them, so the package's public surface is
 * unchanged.
 */

/** A JSON object, excluding arrays and null, which `typeof` alone admits. */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Render an unknown thrown value as a message safe to interpolate. */
export function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** A whole number above zero: a vendor count or an epoch time that is set. */
export function isPositiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0;
}

/** An ISO timestamp as epoch ms, or undefined when absent or unparseable. */
export function epochMsFromIso(value: unknown): number | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const time = Date.parse(value);
  return Number.isNaN(time) ? undefined : time;
}

/** A real finite number, or undefined when the value is anything else. */
export function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}
