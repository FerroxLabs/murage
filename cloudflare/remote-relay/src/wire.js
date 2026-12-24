export const HEADER = 17;
export const U64_MAX = (1n << 64n) - 1n;
export const counterText = (value) => typeof value === "string" && /^(0|[1-9][0-9]{0,19})$/.test(value) && BigInt(value) <= U64_MAX;
export const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export function encode(bytes) {
  return btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

export function decode(value, length) {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]+$/.test(value)) throw new Error("encoding");
  const bytes = Uint8Array.from(atob(value.replaceAll("-", "+").replaceAll("_", "/")), (byte) => byte.charCodeAt(0));
  if ((length !== undefined && bytes.length !== length) || encode(bytes) !== value) throw new Error("encoding");
  return bytes;
}

export function label(value) {
  const size = typeof value === "string" && encoder.encode(value).length;
  return size >= 1 && size <= 128 && !/[\p{Cc}\p{Cs}]/u.test(value);
}

export function readLabel(bytes) {
  if (bytes[0] !== bytes.length - 1) throw new Error("label");
  const value = decoder.decode(bytes.subarray(1));
  if (!label(value)) throw new Error("label");
  return value;
}

export function labelBytes(value) {
  const bytes = encoder.encode(value);
  return Uint8Array.of(bytes.length, ...bytes);
}

export function join(...fields) {
  const result = new Uint8Array(fields.reduce((size, field) => size + field.length, 0));
  let offset = 0;
  for (const field of fields) {
    result.set(field, offset);
    offset += field.length;
  }
  return result;
}

export function u64(value) {
  const bytes = new Uint8Array(8);
  new DataView(bytes.buffer).setBigUint64(0, BigInt(value));
  return bytes;
}

export function readU64(bytes) {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getBigUint64(0);
}

export function control(kind, endpoint, ...fields) {
  return join(Uint8Array.of(kind), new Uint8Array(8), decode(endpoint, 8), ...fields);
}

export function byteOrder(a, b) {
  const first = decode(a);
  const second = decode(b);
  for (let i = 0; i < first.length; i++) {
    if (first[i] !== second[i]) return first[i] - second[i];
  }
  return 0;
}

const jsonString = String.raw`"(?:[^"\\\u0000-\u001f]|\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4}))*"`;
const ws = String.raw`[\t\r\n ]*`;
const emptyObject = new RegExp(`^${ws}\\{${ws}\\}${ws}$`);
const oneString = new RegExp(`^${ws}\\{${ws}(${jsonString})${ws}:${ws}(${jsonString})${ws}\\}${ws}$`);

export async function readControl(request, field, length) {
  const reader = request.body?.getReader();
  if (!reader) throw new Error("invalid");
  const bytes = new Uint8Array(4096);
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (size + value.length > bytes.length) {
      await reader.cancel();
      throw new Error("too_large");
    }
    bytes.set(value, size);
    size += value.length;
  }
  const body = decoder.decode(bytes.subarray(0, size));
  if (!field && emptyObject.test(body)) return null;
  const match = field && oneString.exec(body);
  if (!match || JSON.parse(match[1]) !== field) throw new Error("invalid");
  const value = JSON.parse(match[2]);
  decode(value, length);
  if (field === "endpoint" && value === "AAAAAAAAAAA") throw new Error("invalid");
  return value;
}
