// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// Owners: the held ask answer's retry (handoff-boundary.ts askBotRoute) and this witness = q1026-roomstart; the delivery authorisation
// (result-egress.ts step 1 -> execution-audience.ts authorizeWork) and the sharing route (sharing-routes.ts) are unchanged.
// MAIN-RULING :36410 (ASTRA BLOCK :36382): a shared teammate's answer that waits on the start's check is delivered only if its delivery is
// still authorised when the check ends. The owner withdraws sharing during the wait (explicit stop): the asking engine is handed no word of
// the answer. Sharing kept: the answer arrives once. Real ask route on a booted server in a room (an owner's direct chat is never re-judged
// at release, so its answer is never held); the only fixture is the pending check on the answer's own line.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";

let fixture: VerificationServer;
let headers: Record<string, string>;
afterEach(async () => { await fixture?.close(); });

async function api(method: string, route: string, value?: unknown) {
  const response = await fetch(fixture.info.url + route, {
    method, headers: { ...headers, "content-type": "application/json" },
    body: value === undefined ? undefined : JSON.stringify(value),
  });
  return { status: response.status, body: await response.json() as any };
}

const REPLY = "The shared teammate has an answer.";
const WAITING = "retained fence pending; the release waits for its check";
const SETTLED = "pending fence settle outcome=";
const settled = (): string[] => log().match(/pending fence settle outcome=\w+|retained fence refused|ledger refusal cause=\S+/g) ?? [];
const fixtureFile = (name: string) => join(fixture.info.dataDir, name);
const log = () => readFileSync(fixture.info.logPath, "utf8");
const engineAnswers = () => existsSync(fixtureFile("roomstart-engine.jsonl"))
  ? readFileSync(fixtureFile("roomstart-engine.jsonl"), "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line)).filter((row: any) => "response" in row) as Array<{ reply: string; isError: boolean }>
  : [];
const anchors = ["  // q1026-roomstart: the answer may meet the start's revoke walk", "  return sendBot(res, asked.status, asked.body);"];
const setup = `
const { registerHooks } = await import("node:module");
const fs = await import("node:fs");
const path = await import("node:path");
const { DatabaseSync } = await import("node:sqlite");
const { WritetimeFixture } = await import(${JSON.stringify(new URL("./memory/testing/writetime-fixture.ts", import.meta.url).href)});
const { bodyShown } = await import(${JSON.stringify(new URL("./bot-egress.ts", import.meta.url).href)});
const { raise } = await import(${JSON.stringify(new URL("./memory/revoke-wake.ts", import.meta.url).href)});
const { WINDOW_WAKE } = await import(${JSON.stringify(new URL("./memory/revoke-marker.ts", import.meta.url).href)});
const dir = process.env.MURAGE_DATA_DIR;
const configPath = path.join(dir, "config.json");
const config = JSON.parse(fs.readFileSync(configPath, "utf8"));
config.instances.asker = {
  driver: "grokAgent", displayName: "Shared asker fixture", fullAuto: true,
  environment: { FAKE_ACP_MODE: "ask-peer", FAKE_ACP_MCP_READY: "1", FAKE_ACP_MCP_READY_METHOD: "_x.ai/mcp_initialized", FAKE_ACP_MCP_LIST: "all:ready",
    FAKE_REVIEW_REPLAY_LOG: path.join(dir, "roomstart-engine.jsonl") },
  config: { cli: ${JSON.stringify(fileURLToPath(new URL("./testing/fake-acp-cli.ts", import.meta.url)))} },
};
fs.writeFileSync(configPath, JSON.stringify(config));
globalThis[Symbol.for("murage.hostPower.testUnwrapped")] = true;
// The start's revoke walk still checking the answer's own line (the teammate's thread reads checking:pending) until the test lets it end.
globalThis.roomstartPrepare = async (threadId, body) => {
  const proof = path.join(dir, "roomstart-answer.json");
  const origin = bodyShown(body).origins[0];
  if (fs.existsSync(proof) || !origin) return;
  fs.writeFileSync(proof, JSON.stringify({ origin, text: body.text }));
  const db = new DatabaseSync(path.join(dir, "messages.db"));
  try {
    new WritetimeFixture(db).job(1000001, Number.MAX_SAFE_INTEGER).pending(origin.threadId, 1, 1000001);
    db.prepare("INSERT INTO memory_revoke_frontier(revoke_id,seq,node) VALUES(1000001,1,'{unreadable')").run();
  } finally { db.close(); }
};
// The check ends when the test says so: its pending row goes and the waiter is woken, as the revoke runner does when a walk finishes.
const ending = setInterval(() => {
  if (!fs.existsSync(path.join(dir, "roomstart-release"))) return;
  clearInterval(ending);
  const db = new DatabaseSync(path.join(dir, "messages.db"));
  try { db.prepare("DELETE FROM memory_deny_pending WHERE revoke_id=1000001").run(); } finally { db.close(); }
  raise(WINDOW_WAKE);
}, 20);
ending.unref?.();
registerHooks({ load(url, context, next) {
  const loaded = next(url, context);
  if (!url.endsWith("/server/handoff-boundary.ts")) return loaded;
  const source = String(loaded.source);
  const marker = ${JSON.stringify(anchors)}.find(anchor => source.split(anchor).length === 2);
  if (!marker) throw new Error("Missing ask egress fixture anchor");
  return { ...loaded, source: source.replace(marker, "  await globalThis.roomstartPrepare(fromThreadId, asked.body);\\n" + marker) };
}});
`;

async function refreshDesktopProof() {
  const proof = await api("GET", "/api/desktop-secret");
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.body.secret };
}

const roomSays = async (room: any) => ((await api("GET", `/api/threads/${room.threadId}/messages?limit=200`)).body.messages as any[])
  .filter(m => m.role === "bot" && m.kind === "text" && String(m.text).startsWith("peer says:")).map(m => String(m.text));

/** Sam (Sales) asks Iris (Design, shared with every team) in a Sales room: the answer is held on the start's check. With sameTeam Iris is
 * Sam's own teammate in Sales, not shared: the ask runs the direct path (askBotAndWait) instead of the shared queue. */
async function start(sameTeam = false) {
  fixture = await launchVerificationServer({}, undefined, { instrumentationSource: setup, turnLog: { replies: [REPLY, REPLY] } });
  await refreshDesktopProof();
  const instances = (await api("GET", "/api/instances")).body.instances;
  async function bot(name: string, instanceId: string, section: string) {
    const model = instances.find((item: any) => item.instanceId === instanceId).models.options[0].id;
    const made = await api("POST", "/api/bots", { name, modelSelection: { instanceId, model } });
    expect(made.status).toBe(201);
    expect((await api("PATCH", `/api/bots/${made.body.bot.id}`, { section, computer: "off", browser: false, composio: false, approvePeerComms: false })).status).toBe(200);
    return made.body.bot;
  }
  const iris = await bot("Iris", "verification", sameTeam ? "Sales" : "Design");
  const sam = await bot("Sam", "asker", "Sales");
  // Sam is the Chief of Staff, whose roster reaches a bot shared from another team (shared-bots-socket.test.ts SOCKET)
  await fixture.stop();
  const file = fixtureFile("bots.json");
  const bots = JSON.parse(readFileSync(file, "utf8"));
  Object.assign(bots.find((b: any) => b.id === sam.id), { chiefOfStaff: true });
  writeFileSync(file, JSON.stringify(bots));
  await fixture.restart();
  await refreshDesktopProof();
  if (!sameTeam) expect((await api("PATCH", `/api/bots/${iris.id}/sharing`, { mode: "all" })).status).toBe(200);
  // a Sales room: the owner's room turn is judged at its release (an owner's own direct chat never is, send-fence.ts readsSettledView)
  const room = (await api("POST", "/api/groups", {
    name: "Sales room", section: "Sales", memberIds: [sam.id, iris.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: sam.id } },
  })).body.group;
  expect(room?.threadId, "the room exists").toBeTruthy();
  // the owner's room message is the asking turn's only held context: nothing it holds depends on the sharing
  expect((await api("POST", `/api/groups/${room.id}/messages`, { text: "Ask Iris to reply." })).status).toBeLessThan(300);
  const answerFile = fixtureFile("roomstart-answer.json");
  await expect.poll(() => existsSync(answerFile) || { engine: engineAnswers() }, { timeout: 60_000 }).toBe(true);
  const answer = JSON.parse(readFileSync(answerFile, "utf8"));
  expect(String(answer.text), "the held body is the shared teammate's answer").toContain(REPLY);
  await expect.poll(() => log().includes(WAITING), { timeout: 5_000 }).toBe(true);
  expect(log(), "the answer is still waiting on the start's check").not.toContain(SETTLED);
  expect(engineAnswers().some(row => row.reply.includes(REPLY)), "nothing reached the asking engine yet").toBe(false);
  return { iris, room };
}

it("sharing withdrawn during the wait: the asking engine is handed no word of the held answer", async () => {
  const { iris, room } = await start();
  const answers = engineAnswers;
  const withdrawn = await api("PATCH", `/api/bots/${iris.id}/sharing`, { mode: "none", running: "stop" });
  expect(withdrawn.status).toBe(200);
  writeFileSync(fixtureFile("roomstart-release"), "release");
  // On 84a3c8873f (no re-ask) the exact check itself already reads the answer withheld once sharing is withdrawn (deny-memory) and the
  // retained fence refuses the retry: this row is GREEN there too (ev/base7.log). It guards the outcome on the real route whichever gate
  // refuses; the delivery re-ask is the defensive repair MAIN-RULING :36393/:36410 ordered.
  await expect.poll(() => settled().join(" | "), { timeout: 10_000 }).toContain(SETTLED);
  // the ask ends: the asking engine reads a refusal, or its turn is refused with nothing written; never the answer
  await expect.poll(() => answers().some(row => row.isError) || settled().includes("retained fence refused"), { timeout: 15_000 }).toBe(true);
  await new Promise(resolve => setTimeout(resolve, 1_000));
  expect(answers().filter(row => row.reply.includes(REPLY)), "no word of the answer reaches the asking engine").toEqual([]);
  expect((await roomSays(room)).filter(text => text.includes(REPLY)), "nor the asking bot's room reply").toEqual([]);
}, 150_000);

// The same delivery authorisation refuses an archived bot (execution-audience.ts authorizeWork "archived"), which the memory reader does not
// judge: archived during the wait, the held answer was written on 84a3c8873f; the re-ask hands the asking engine the refusal instead.
for (const [path, sameTeam] of [["shared queue", false], ["direct ask", true]] as const) it(`the asked bot archived during the wait (${path}): the asking engine is handed no word of the held answer`, async () => {
  const { iris, room } = await start(sameTeam);
  const answers = engineAnswers;
  const archived = await api("PATCH", `/api/bots/${iris.id}`, { hidden: true });
  expect(archived.status, JSON.stringify(archived.body)).toBe(200);
  writeFileSync(fixtureFile("roomstart-release"), "release");
  await expect.poll(() => settled().join(" | "), { timeout: 10_000 }).toContain(SETTLED);
  await expect.poll(() => answers().length > 0 || settled().includes("retained fence refused"), { timeout: 15_000 }).toBe(true);
  await new Promise(resolve => setTimeout(resolve, 1_000));
  expect(answers().filter(row => row.reply.includes(REPLY)), "no word of the answer reaches the asking engine").toEqual([]);
  expect((await roomSays(room)).filter(text => text.includes(REPLY)), "nor the asking bot's room reply").toEqual([]);
}, 150_000);

it("sharing kept: the held answer arrives once when the check ends", async () => {
  const { room } = await start();
  const answers = engineAnswers;
  writeFileSync(fixtureFile("roomstart-release"), "release");
  await expect.poll(() => settled().join(" | "), { timeout: 10_000 }).toContain(SETTLED + "shown");
  await expect.poll(() => answers().filter(row => row.reply.includes(REPLY)).length, { timeout: 15_000 }).toBe(1);
  expect(answers().filter(row => row.reply.includes(REPLY))[0]!.isError).toBe(false);
  await expect.poll(async () => (await roomSays(room)).filter(text => text === `peer says: ${answers().find(row => row.reply.includes(REPLY))!.reply}`).length, { timeout: 15_000 }).toBe(1);
}, 150_000);
