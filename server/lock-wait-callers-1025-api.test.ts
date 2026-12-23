// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 1.0.25 q1025-rbsandbox (NOTE :16027, MAIN scope item 2): source-sandbox tests that eval index.ts functions threw ReferenceError for the
// lock-wait names (deferOnLock, walkHeldContinuations, requeueStrandedRoomRequests). This proves the product does not: on a booted server
// the real callers run them from module scope. A bot write through the HTTP routes fires store.onChange (index.ts drainHeldContinuations
// -> deferOnLock -> walkHeldContinuations), and the 30 s room sweep calls requeueStrandedRoomRequests. A load hook counts entries into
// walkHeldContinuations and requeueStrandedRoomRequests (nothing else changes); the server keeps answering and its log has no ReferenceError.
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, expect, it, onTestFailed, vi } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { removeTempDirSync } from "./testing/cleanup.ts";

let fixture: VerificationServer, proof: string, fixtureRoot: string;
const COUNT_SOURCE = `
{ const { registerHooks } = await import("node:module"), fs = await import("node:fs"), path = await import("node:path"), key = Symbol.for("murage.test.lockWaitCallers");
  globalThis[key] = { walks: 0, requeues: 0 };
  const anchors = [["async function walkHeldContinuations(botId: string): Promise<void> {", "walks"], ["function requeueStrandedRoomRequests(): void {", "requeues"]];
  registerHooks({ load(url, context, next) { const loaded = next(url, context);
    if (!url.endsWith("/server/index.ts")) return loaded;
    let source = String(loaded.source);
    for (const [anchor, name] of anchors) { if (!source.includes(anchor)) throw new Error("lock-wait caller anchor missing: " + name);
      source = source.replace(anchor, anchor + " globalThis[Symbol.for('murage.test.lockWaitCallers')]." + name + "++;"); }
    return { ...loaded, source }; } });
  const data = process.env.MURAGE_DATA_DIR;
  if (data) setInterval(() => { const file = path.join(data, "lockwait-callers.json"); fs.writeFileSync(file + ".tmp", JSON.stringify(globalThis[key])); fs.renameSync(file + ".tmp", file); }, 5).unref(); }`;

beforeEach(() => onTestFailed(() => {
  try { if (fixture?.info.logPath) console.error(`[fixture server log, last 12000 bytes]\n${readFileSync(fixture.info.logPath, "utf8").slice(-12000)}`); } catch { /* no log yet */ }
}));
// a server that died answers status 0, so the test reaches its assertions instead of throwing from fetch
const api = async (method: string, path: string, body?: unknown) => {
  const response = await fetch(`${fixture.info.url}${path}`, { method, headers: { "content-type": "application/json", "x-murage-surface": "desktop", "x-murage-surface-secret": proof }, body: body === undefined ? undefined : JSON.stringify(body) }).catch(() => undefined);
  return { status: response?.status ?? 0, body: await response?.json().catch(() => null) as any };
};
const counts = (): { walks: number; requeues: number } => {
  const file = join(fixture.info.dataDir, "lockwait-callers.json");
  try { return JSON.parse(readFileSync(file, "utf8")); } catch { return { walks: 0, requeues: 0 }; }
};
const until = async (done: () => boolean, ms: number) => { const end = Date.now() + ms; while (!done() && Date.now() < end) await new Promise(resolve => setTimeout(resolve, 20)); };

beforeAll(async () => {
  fixtureRoot = mkdtempSync(join(tmpdir(), "lock-wait-callers-"));
  vi.stubEnv("TMPDIR", fixtureRoot);
  fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: COUNT_SOURCE });
  proof = (await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string }).secret;
}, 60000);
afterAll(async () => { await fixture?.close(); if (fixtureRoot) removeTempDirSync(fixtureRoot); vi.unstubAllEnvs(); });

it("a bot write walks held work through deferOnLock and the room sweep runs requeueStrandedRoomRequests, with no ReferenceError", async () => {
  const instance = (await api("GET", "/api/instances")).body?.instances?.find((entry: any) => entry.instanceId === "verification");
  const model = instance?.models.options[0]?.id || instance?.models.default || "fixture-model";
  const before = counts().walks;
  const made = await api("POST", "/api/bots", { name: "Lock wait callers", modelSelection: { instanceId: "verification", model } });
  const patched = await api("PATCH", `/api/bots/${made.body?.bot?.id}`, { computer: "off", browser: false, composio: false });
  // store.onChange -> queueMicrotask -> drainHeldContinuations -> deferOnLock -> walkHeldContinuations (index.ts)
  await until(() => counts().walks > before, 5000);
  expect(readFileSync(fixture.info.logPath, "utf8")).not.toMatch(/ReferenceError|is not defined/);
  expect([made.status, patched.status], JSON.stringify(made.body)).toEqual([201, 200]);
  expect(counts().walks).toBeGreaterThan(before);
  // the room sweep (index.ts guardedWriter("room-sweep"), every 30 s) -> requeueStrandedRoomRequests
  await until(() => counts().requeues > 0, 40000);
  expect(counts().requeues).toBeGreaterThan(0);
  expect((await api("GET", "/api/instances")).status).toBe(200);
  expect(readFileSync(fixture.info.logPath, "utf8")).not.toMatch(/ReferenceError|is not defined/);
}, 90000);
