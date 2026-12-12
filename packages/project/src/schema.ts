// Small, strict, data-only schemas. The same definitions produce runtime parsers
// and discovery JSON schemas; no UI or transport owns a competing schema.
export class ContractError extends Error {
  readonly code: string;
  constructor(code: string, message: string) { super(message); this.code = code; }
}
export function fail(code: string, message: string): never { throw new ContractError(code, message); }
export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
export interface Schema<T> { parse(value: unknown, path?: string): T; json: Record<string, unknown> }
export type Infer<S> = S extends Schema<infer T> ? T : never;
function make<T>(json: Record<string, unknown>, read: (v: unknown, p: string) => T): Schema<T> {
  return { json, parse: (v, p = "value") => read(v, p) };
}
export const str = (pattern?: string, maxLength = 256) => make<string>(
  { type: "string", maxLength, ...(pattern ? { pattern } : {}) }, (v, p) =>
    typeof v === "string" && v.length <= maxLength && (!pattern || new RegExp(pattern).test(v)) ? v : fail("INVALID", `${p}: invalid string`));
export const num = (minimum: number, maximum = Number.MAX_SAFE_INTEGER, integer = false) => make<number>(
  { type: integer ? "integer" : "number", minimum, maximum }, (v, p) =>
    typeof v === "number" && Number.isFinite(v) && v >= minimum && v <= maximum && (!integer || Number.isSafeInteger(v)) ? v : fail("INVALID", `${p}: invalid number`));
export const bool = make<boolean>({ type: "boolean" }, (v, p) => typeof v === "boolean" ? v : fail("INVALID", `${p}: expected boolean`));
export function choice<const T extends readonly string[]>(...values: T): Schema<T[number]> {
  return make({ type: "string", enum: values }, (v, p) => typeof v === "string" && values.includes(v) ? v : fail("INVALID", `${p}: unsupported value`));
}
export const array = <T>(item: Schema<T>, maxItems = 10000) => make<T[]>({ type: "array", items: item.json, maxItems }, (v, p) => {
  if (!Array.isArray(v) || v.length > maxItems) fail("INVALID", `${p}: invalid array`);
  return v.map((x, i) => item.parse(x, `${p}[${i}]`));
});
export function object<S extends Record<string, Schema<unknown>>>(fields: S): Schema<{ [K in keyof S]: Infer<S[K]> }> {
  return make({ type: "object", properties: Object.fromEntries(Object.entries(fields).map(([k, s]) => [k, s.json])), required: Object.keys(fields), additionalProperties: false }, (v, p) => {
    if (!v || typeof v !== "object" || Array.isArray(v)) fail("INVALID", `${p}: expected object`);
    const record = v as Record<string, unknown>;
    if (Object.keys(record).some(k => !Object.hasOwn(fields, k))) fail("INVALID", `${p}: unknown property`);
    return Object.fromEntries(Object.entries(fields).map(([k, s]) => [k, s.parse(record[k], `${p}.${k}`)])) as { [K in keyof S]: Infer<S[K]> };
  });
}
export function union<T extends readonly Schema<unknown>[]>(...schemas: T): Schema<Infer<T[number]>> {
  return make({ oneOf: schemas.map(s => s.json) }, (v, p) => {
    for (const schema of schemas) { try { return schema.parse(v, p) as Infer<T[number]>; } catch (e) { if (!(e instanceof ContractError)) throw e; } }
    return fail("INVALID", `${p}: no matching shape`);
  });
}
export function data(value: unknown, depth = 0): Json {
  if (depth > 24) fail("LIMIT", "state exceeds nesting limit");
  if (typeof value === "string" && value.length > 1024 * 1024) fail("LIMIT", "state string exceeds limit");
  if (value === null || typeof value === "boolean" || typeof value === "string") return value;
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (Array.isArray(value)) { if (value.length > 10000) fail("LIMIT", "state array exceeds limit"); return value.map(v => data(v, depth + 1)); }
  if (value && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype) {
    if (Object.keys(value).length > 4096) fail("LIMIT", "state object exceeds limit");
    return Object.fromEntries(Object.entries(value).map(([k, v]) => {
      if (["__proto__", "constructor", "prototype"].includes(k)) fail("INVALID", "reserved state key");
      return [k, data(v, depth + 1)];
    }));
  }
  return fail("INVALID", "state must be finite JSON data");
}
export const jsonData = make<Json>({}, v => data(v));
export const id = str("^[a-zA-Z][a-zA-Z0-9_.:-]{0,95}$", 96);
export const tick = num(0, 2 ** 40, true);
export const duration = num(1, 2 ** 40, true);
export function canonical(value: unknown): string {
  const v = data(value);
  function encode(x: Json): string {
    if (Array.isArray(x)) return `[${x.map(encode).join(",")}]`;
    if (x !== null && typeof x === "object") return `{${Object.keys(x).sort().map(k => `${JSON.stringify(k)}:${encode(x[k])}`).join(",")}}`;
    return JSON.stringify(x);
  }
  return encode(v);
}
