// SPDX-License-Identifier: AGPL-3.0-or-later
// q1026-linuxnew2: turning memory off right after a start is answered at once. The setting was stored first, but the answer waited for the
// worker's maintenance pass, and that pass waited for the whole start to settle (up to 60 s).
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer } from "../scripts/control-murage.ts";

let fixture: Awaited<ReturnType<typeof launchVerificationServer>>;
let headers: Record<string, string> = {};
const api = async (method: string, path: string, body?: unknown) => {
  const response = await fetch(fixture.info.url + path, { method, headers: { ...headers, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, body: await response.json() as any };
};

beforeAll(async () => {
  fixture = await launchVerificationServer({}, undefined, {});
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await api("GET", "/api/desktop-secret")).body.secret };
}, 120_000);
afterAll(async () => { await fixture?.close(); }, 60_000);

it("turning memory off right after a start does not wait for the start to settle", async () => {
  const before = performance.now();
  const off = await api("POST", "/api/memory/action", { action: "configure", mode: "off" });
  const took = performance.now() - before;
  expect(off.status).toBe(200);
  // the window gives a request 15 s; the wait this guards against was up to 60 s (after-listen.test.ts pins the stop itself, whatever the start's length)
  expect(took).toBeLessThan(10_000);
}, 90_000);
