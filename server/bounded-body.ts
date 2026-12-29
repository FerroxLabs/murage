// SPDX-License-Identifier: AGPL-3.0-or-later
/** Reads a response body whole, up to `limit` bytes. Bytes are counted as they land, so a body with a missing or false
 * content-length is dropped at the limit and never held in memory; `tooLarge` is what the caller then throws. */
export async function readBoundedBytes(response: Response, limit: number, tooLarge: () => Error): Promise<Uint8Array> {
  if (Number(response.headers.get("content-length")) > limit) {
    void response.body?.cancel().catch(() => {});
    throw tooLarge();
  }
  if (!response.body) return new Uint8Array(0);
  const reader = response.body.getReader();
  const parts: Uint8Array[] = [];
  let size = 0;
  let complete = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) throw tooLarge();
      parts.push(value);
    }
    complete = true;
  } finally {
    if (!complete) void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  const bytes = new Uint8Array(size);
  let at = 0;
  for (const part of parts) { bytes.set(part, at); at += part.byteLength; }
  return bytes;
}
