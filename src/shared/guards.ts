/**
 * Shared runtime object guards.
 *
 * `isRecord` and `isPlainRecord` are NOT interchangeable:
 *  - `isRecord`: any non-null, non-array object (Date, Map, class instances, null-prototype objects).
 *  - `isPlainRecord`: only objects whose prototype is `Object.prototype` or `null`.
 *
 * Zero dependencies; safe for the browser bundle.
 */

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value) as object | null;
  return proto === Object.prototype || proto === null;
}
