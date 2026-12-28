// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, expect, it, vi } from "vitest";
import { readBoundedBytes } from "./bounded-body.ts";

const tooLarge = () => new Error("too large");
/** A body that never ends: it counts what was asked of it and whether it was let go. */
function endless(chunk: number, headers: Record<string, string> = {}) {
  const seen = { sent: 0, cancelled: false };
  const body = new ReadableStream<Uint8Array>({
    pull(controller) { seen.sent += chunk; controller.enqueue(new Uint8Array(chunk)); },
    cancel() { seen.cancelled = true; },
  }, { highWaterMark: 0 });
  return { response: new Response(body, { headers }), seen };
}

describe("readBoundedBytes", () => {
  it("returns a body up to the limit whole and in order", async () => {
    const body = new ReadableStream<Uint8Array>({ start(c) { c.enqueue(new Uint8Array([1, 2])); c.enqueue(new Uint8Array([3])); c.close(); } });
    expect([...await readBoundedBytes(new Response(body), 3, tooLarge)]).toEqual([1, 2, 3]);
    expect((await readBoundedBytes(new Response(null), 3, tooLarge)).byteLength).toBe(0);
  });
  it("stops an endless body at the limit and lets it go", async () => {
    const { response, seen } = endless(10);
    await expect(readBoundedBytes(response, 100, tooLarge)).rejects.toThrow("too large");
    await vi.waitFor(() => expect(seen.cancelled).toBe(true));
    expect(seen.sent).toBeLessThanOrEqual(120);
  });
  it("refuses an announced size over the limit without reading it", async () => {
    const { response, seen } = endless(10, { "content-length": "101" });
    await expect(readBoundedBytes(response, 100, tooLarge)).rejects.toThrow("too large");
    await vi.waitFor(() => expect(seen.cancelled).toBe(true));
    expect(seen.sent).toBe(0);
  });
});
