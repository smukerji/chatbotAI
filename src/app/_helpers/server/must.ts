/**
 * Narrow a lookup result (e.g. Mongo `findOne`, which returns `null` when nothing
 * matches) and fail with a clear message instead of a "cannot read properties of null"
 * crash further down. Throws at the same point the old code would have crashed, so
 * callers' error handling (apiHandler -> 500, local try/catch) is unchanged.
 */
export function must<T>(value: T | null | undefined, what: string): T {
  if (value === null || value === undefined) {
    throw new Error(`${what} not found`);
  }
  return value;
}
