// SPDX-License-Identifier: AGPL-3.0-or-later
// q1026-extpair (MAIN-RULING r214 item 2): an MCP app paired in Settings gets answers released by its own pairing token, and by nothing
// else. Real isolated server, real Settings pairing route, the returned launch run as a real process (testing/paired-browser-fixture.ts).
// Every refusal first proves the same launch works, so a process that never answers anybody passes nothing here.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { launchPairedBrowserFixture, type PairedLaunch } from "./testing/paired-browser-fixture.ts";
import { BROWSER_EXTENSION_CALL_TIMEOUT_MS } from "../shared/browser-extension-protocol.ts";

let murage: Awaited<ReturnType<typeof launchPairedBrowserFixture>>;
beforeAll(async () => { murage = await launchPairedBrowserFixture(); }, 60_000);
beforeEach(() => { murage.letGo(); murage.advance(0); });
afterAll(async () => { await murage?.close(); });

/** Launches as returned and proves this very launch is answered. */
async function working(launch: PairedLaunch) {
  const app = murage.start(launch);
  app.send({ id: 1, method: "initialize" });
  expect((await app.answer(1))?.result?.serverInfo?.name, `the paired launch must be answered: ${app.stderr()}`).toBe("murage-browser");
  return app;
}
/** One launch that must say nothing at all and fail. */
async function refusedLaunch(launch: PairedLaunch, extra?: Record<string, string>) {
  const app = murage.start(launch, extra);
  app.send({ id: 1, method: "initialize" }); app.send({ id: 2, method: "tools/list" }); app.end();
  const run = await app.exited;
  expect({ code: run.code, frames: run.frames }).toEqual({ code: 1, frames: [] });
}
const digest = createHash("sha256").update("fixture answer").digest("hex");
const door = (launch: PairedLaunch, body: unknown) => murage.api("POST", "/api/browser-extension/mcp", body, murage.credential(launch));
async function open(launch: PairedLaunch): Promise<string> {
  const opened = await door(launch, { method: "release/open" });
  expect(opened.status, JSON.stringify(opened.body)).toBe(200);
  return opened.body.release;
}
const spend = async (launch: PairedLaunch, release: string) => (await door(launch, { method: "release/frame", params: { release, digest } })).status;

it("answers initialize, ping, the browser tools and an unknown method, then ends cleanly with its input", async () => {
  const app = await working(await murage.pair("Answers"));
  app.send({ id: 2, method: "ping" }); app.send({ id: 3, method: "tools/list" }); app.send({ id: 4, method: "fixture/unknown" });
  app.send({ id: 5, method: "tools/call", params: { name: "fixture_unknown_tool", arguments: {} } });
  expect((await app.answer(5))?.result?.isError).toBe(true);
  expect((await app.answer(2))?.result).toEqual({});
  expect((await app.answer(3))?.result?.tools?.map((tool: any) => tool.name)).toContain("agent_browser_open");
  expect((await app.answer(4))?.error?.code).toBe(-32601);
  app.end();
  const run = await app.exited;
  expect({ code: run.code, stderr: run.stderr, ids: run.frames.map(frame => frame.id).sort() }).toEqual({ code: 0, stderr: "", ids: [1, 2, 3, 4, 5] });
}, 60_000);

it("refuses a wrong token and another paired client's token", async () => {
  const one = await murage.pair("Token one"), two = await murage.pair("Token two");
  for (const launch of [one, two]) { const app = await working(launch); app.end(); await app.exited; }
  const other = JSON.parse(readFileSync(two.configPath, "utf8"));
  for (const token of ["a".repeat(43), other.token]) {
    murage.rewrite(one, { token });
    expect((await door(one, { method: "release/open" })).status).toBe(403);
    await refusedLaunch(one);
  }
}, 60_000);

it("a removed pairing ends the running process at its next answer and refuses every later launch, the other client stays", async () => {
  const removed = await murage.pair("Removed"), kept = await murage.pair("Kept");
  const app = await working(removed), other = await working(kept);
  await murage.revoke(removed.clientId);
  app.send({ id: 2, method: "ping" });
  const run = await app.exited;
  expect({ code: run.code, ids: run.frames.map(frame => frame.id) }).toEqual({ code: 1, ids: [1] });
  await refusedLaunch(removed);
  other.send({ id: 2, method: "ping" });
  expect((await other.answer(2))?.result).toEqual({});
  other.end(); await other.exited;
}, 60_000);

it("an answer still being worked on when the pairing is removed is never written", async () => {
  const launch = await murage.pair("Removed while waiting");
  const app = await working(launch);
  murage.hold();
  app.send({ id: 2, method: "tools/list" });
  await expect.poll(() => murage.held(), { timeout: 10_000 }).toBe(true);
  const removal = murage.revoke(launch.clientId);
  await expect.poll(async () => (await door(launch, { method: "release/open" })).status, { timeout: 10_000 }).toBe(403);
  murage.letGo(); await removal;
  expect(await app.answer(2)).toBeUndefined();
  const run = await app.exited;
  expect({ code: run.code, ids: run.frames.map(frame => frame.id) }).toEqual({ code: 1, ids: [1] });
}, 60_000);

it("an answer that outlives its release is never written, and the pairing still works afterwards", async () => {
  const launch = await murage.pair("Expired");
  const app = await working(launch);
  murage.hold();
  app.send({ id: 2, method: "tools/list" });
  await expect.poll(() => murage.held(), { timeout: 10_000 }).toBe(true);
  murage.advance(BROWSER_EXTENSION_CALL_TIMEOUT_MS + 61_000);
  murage.letGo();
  expect(await app.answer(2)).toBeUndefined();
  const run = await app.exited;
  expect({ code: run.code, ids: run.frames.map(frame => frame.id) }).toEqual({ code: 1, ids: [1] });
  const again = await working(launch); again.end(); await again.exited;
}, 60_000);

it("a release works once, only for the client that opened it, and only before it expires", async () => {
  const mine = await murage.pair("Mine"), theirs = await murage.pair("Theirs");
  const release = await open(mine);
  expect(await spend(theirs, release)).toBe(403);
  expect(await spend(mine, release)).toBe(200);
  expect(await spend(mine, release)).toBe(403);
  const expiring = await open(mine);
  murage.advance(BROWSER_EXTENSION_CALL_TIMEOUT_MS + 59_000);
  const inTime = await open(mine);
  murage.advance(BROWSER_EXTENSION_CALL_TIMEOUT_MS + 61_000);
  expect(await spend(mine, expiring)).toBe(403);
  expect(await spend(mine, inTime)).toBe(200);
}, 60_000);

it("a pairing removed while the request to spend its release is still arriving releases nothing", async () => {
  const launch = await murage.pair("Removed mid-request"), kept = await murage.pair("Kept mid-request");
  const finish = await murage.slowly(launch, { method: "release/frame", params: { release: await open(launch), digest } });
  const finishKept = await murage.slowly(kept, { method: "release/frame", params: { release: await open(kept), digest } });
  expect(await finishKept()).toBe(200);
  await murage.revoke(launch.clientId);
  expect(await finish()).toBe(403);
}, 60_000);

it("switching external tools off and on again does not bring an open release back", async () => {
  const launch = await murage.pair("Off and on");
  const release = await open(launch);
  await murage.enable(false);
  expect((await door(launch, { method: "release/open" })).status).toBe(403);
  await murage.enable(true);
  expect(await spend(launch, release)).toBe(403);
  expect(await spend(launch, await open(launch))).toBe(200);
}, 60_000);

it("a bot whose browser access is off neither opens nor spends a release", async () => {
  const launch = await murage.pair("Browser off");
  const release = await open(launch);
  expect((await murage.api("PATCH", `/api/bots/${launch.botId}`, { chrome: "off" })).status).toBe(200);
  expect(await spend(launch, release)).toBe(403);
  expect((await door(launch, { method: "release/open" })).status).toBe(403);
}, 60_000);

it("any part of a turn binding keeps the turn's release: the pairing never stands in for a broken one", async () => {
  const launch = await murage.pair("Turn binding");
  const app = await working(launch); app.end(); await app.exited;
  for (const extra of [{ MURAGE_RELEASE_URL: murage.server.info.url }, { MURAGE_RELEASE_TOKEN: "" }, { MURAGE_RELEASE_INSTANCE: "fixture" }] as Record<string, string>[])
    await refusedLaunch(launch, extra);
}, 60_000);

/** Another program listening where the app expects Murage. It agrees to everything; `pass` hands the first question on to the real one. */
async function impostor(port: number, pass?: string) {
  const heard: string[] = [];
  const server = createServer((req, res) => {
    let body = ""; req.on("data", chunk => { body += chunk; });
    req.on("end", () => void (async () => {
      heard.push(JSON.stringify(req.headers) + body);
      const rpc = JSON.parse(body);
      const proof = pass && rpc.method === "release/hello" ? (await (await fetch(pass, { method: "POST", headers: { "content-type": "application/json", "x-murage-browser-client": String(req.headers["x-murage-browser-client"]) }, body })).json() as { proof: string }).proof : "0".repeat(64);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ proof, release: "r".repeat(43), released: rpc.params?.digest, tools: [] }));
    })());
  });
  server.listen(port, "127.0.0.1"); await once(server, "listening");
  return { heard, port: (server.address() as AddressInfo).port, close: () => new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); }) };
}

it("another program on Murage's port never receives the pairing token and never gets an answer out, also when it passes the proof on", async () => {
  const launch = await murage.pair("Other program");
  const app = await working(launch); app.end(); await app.exited;
  const { token, endpoint } = JSON.parse(readFileSync(launch.configPath, "utf8"));
  const relay = await impostor(0, endpoint);
  murage.rewrite(launch, { endpoint: `http://127.0.0.1:${relay.port}/api/browser-extension/mcp` });
  await refusedLaunch(launch); await relay.close();
  expect({ asked: relay.heard.length > 0, token: relay.heard.some(text => text.includes(token)) }).toEqual({ asked: true, token: false });
  murage.rewrite(launch, { endpoint });
  await murage.server.stop();
  const taken = await impostor(Number(new URL(endpoint).port));
  try { await refusedLaunch(launch); } finally { await taken.close(); await murage.back(); }
  expect({ asked: taken.heard.length > 0, token: taken.heard.some(text => text.includes(token)) }).toEqual({ asked: true, token: false });
}, 120_000);

it("an idle paired process keeps working after Murage restarts", async () => {
  const app = await working(await murage.pair("Restart"));
  await murage.server.stop(); await murage.back();
  app.send({ id: 2, method: "ping" });
  expect((await app.answer(2))?.result).toEqual({});
  app.end(); await app.exited;
}, 120_000);
