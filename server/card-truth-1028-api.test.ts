// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// GitHub murage #52, #44 and releases #9 on the booted card path: a real server, the fake ACP agent asking mid-turn, the
// owner's own live stream and the saved row.
//   - no live frame of a masked card reads Approved while the answer is still out, nor after it timed out;
//   - a routine run at Ask on an Auto bot says the run is at Ask, never the bot;
//   - at Full access a call the engine names nothing about keeps its card, and the card says that;
//   - an Allow the engine received as a rejection never reads Approved, nor does one that is still to be sent again;
//   - the owner's phone confirms the card it shows: read, live, and after a dropped connection.
// HEADLESS ONLY: the data directory is a throwaway temp HOME and the port is probed from the fixture band.
import { spawn, type ChildProcess } from "node:child_process";
import { generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, expect, it } from "vitest";
import { approvalDigest } from "../shared/approval-digest.ts";
import { proofMessage } from "./approval-fresh-auth.ts";
import { makeTestHome, removeTempDir } from "./testing/cleanup.ts";
import { fixtureDisplayReply, fixtureMessageEvidence } from "./testing/display-fixture.ts";
import { fixturePlatformEnv, stopFixtureServer } from "./testing/platform-fixtures.ts";
import { freePortBlock } from "./testing/ports.ts";
import { fakeEngineImportArgs, powerBlockTestEnv } from "./testing/power-block-test.ts";
import { openSse, type SseRecorder } from "./testing/sse.ts";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const IDLE_LOAD_PRELOAD = pathToFileURL(join(SERVER_DIR, "testing", "idle-load-preload.mjs")).href;
const DELIVERY_PRELOAD = pathToFileURL(join(SERVER_DIR, "testing", "attention-stats-preload.mjs")).href;
const FAKE_CLI = join(SERVER_DIR, "testing", "fake-acp-cli.ts");
const READY = { FAKE_ACP_MCP_LIST: "all:ready", FAKE_ACP_MCP_READY: "1", FAKE_ACP_MCP_READY_METHOD: "_x.ai/mcp_initialized", FAKE_ACP_PERMISSION_SESSION: "1" };
// a generated value in the shape of a provider key: the display masks it on every stream but the owner's
const KEY = ["sk", "proj", "FIXTUREcardTruth" + "4417abQZ" + "x0Lm4Nb7Vc"].join("-");
const CALLS = {
  masked: { kind: "execute", title: "Call the service", rawInput: { command: `curl -H "Authorization: Bearer ${KEY}" https://example.invalid/v1` } },
  plain: { kind: "execute", title: "List", rawInput: { command: "ls -la" } },
  web: { kind: "fetch", title: "Open the page", rawInput: { url: "https://example.invalid/report" } },
  unnamed: { kind: "other", title: "agents__list_bots", rawInput: {} },
  nokind: { title: "list_bots", rawInput: {} },
} as const;
type Shape = keyof typeof CALLS;

// The pinned Hermes build asks about a command it never announced, so Murage cannot bind the owner's Allow to an action.
const HERMES_ASK = { toolCallId: "perm-unbound", title: "terminal", kind: "execute", status: "pending", rawInput: { command: "touch notes.txt", description: "Create a file" } };
const HERMES_SCRIPT = [
  { at: 5, request: { id: 71, method: "session/request_permission", params: { toolCall: HERMES_ASK, options: [{ optionId: "yes", kind: "allow_once" }, { optionId: "no", kind: "reject_once" }] } } },
  { after: 71, at: 5, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "done" } } },
  { after: 71, at: 10, result: { stopReason: "end_turn" } },
];
const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
const jwk = publicKey.export({ format: "jwk" });
const phone = { "x-murage-companion": "1", "x-murage-companion-token": "c".repeat(64), "x-murage-approval-device": randomUUID(), "x-murage-approval-class": "app",
  "x-murage-approval-key": Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x!, "base64url"), Buffer.from(jwk.y!, "base64url")]).toString("base64url") };

// While the file MURAGE_TEST_HOLD_REPLY names exists, an Allow written to an engine's pipe is kept in this process: the answer is out,
// the bot has nothing, and the server's own delivery deadline runs out.
const HOLD_REPLY = `import { existsSync } from "node:fs";
import { Socket } from "node:net";
const write = Socket.prototype.write, file = process.env.MURAGE_TEST_HOLD_REPLY;
Socket.prototype.write = function (chunk, ...rest) {
  if (file && existsSync(file) && String(chunk).includes('"optionId":"allow-once"')) return true;
  return write.call(this, chunk, ...rest);
};`;

let base = "", home = "", output = "";
let child: ChildProcess;
let desktop: Record<string, string>;
let stream: SseRecorder | undefined;
const db = () => join(home, ".murage", "messages.db");
const dump = (shape: Shape) => join(home, `${shape}.json`);

async function api(method: string, path: string, body?: unknown, headers: Record<string, string> = desktop) {
  const res = await fetch(`${base}${path}`, { method, headers: { ...headers, ...(body ? { "content-type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, body: await res.json().catch(() => null) as any };
}
async function poll<T>(read: () => Promise<T | null | undefined> | T | null | undefined, ms: number): Promise<T | null> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await read();
    if (value) return value;
    if (Date.now() > deadline) return null;
    await new Promise(r => setTimeout(r, 200));
  }
}
const read = async (threadId: string): Promise<any[]> => (await api("GET", `/api/threads/${threadId}/messages?limit=200`)).body.messages ?? [];
async function bot(shape: Shape | "hermes", level: "ask" | "auto" | "full") {
  const created = await api("POST", "/api/bots", { name: "Assistant", modelSelection: { instanceId: shape, model: shape === "hermes" ? "hermes-default" : "fake-model" } });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  const made = created.body.bot as { id: string; threadId: string };
  expect((await api("PATCH", `/api/bots/${made.id}`, { computer: "off", browser: false, composio: false, autoReview: "off" })).status).toBe(200);
  const flags = level === "full" ? { fullAccess: true, acknowledgeFullAccess: true } : { autoApprove: level === "auto" };
  expect((await api("PATCH", `/api/bots/${made.id}/tasks/${made.threadId}`, flags)).status).toBe(200);
  return made;
}
/** The card of one turn, as the owner's read hands it out (the row as shown) and as it is saved (the request id). */
async function cardOf(made: { id: string; threadId: string }, headers = desktop) {
  expect((await api("POST", `/api/bots/${made.id}/messages`, { threadId: made.threadId, text: "Run the next step." }, headers)).status).toBe(202);
  const shown = await poll(async () => (await read(made.threadId)).find(m => m.kind === "options" && m.card?.cardClass), 30_000);
  expect(shown, `no card. server:\n${output.slice(-3000)}`).not.toBeNull();
  return { shown, saved: fixtureMessageEvidence(db(), [shown])[0] as any };
}
const answered = (shape: Shape) => { try { return JSON.parse(readFileSync(dump(shape), "utf8")).decision?.outcome?.optionId as string | undefined; } catch { return undefined; } };
/** The owner's own answers as the decision log holds them. */
const ownerDecisions = (threadId: string): string[] => readFileSync(join(home, ".murage", "decisions.ndjson"), "utf8").trim().split("\n").map(line => JSON.parse(line))
  .filter(row => row.threadId === threadId && row.decision.startsWith("user-")).map(row => row.decision);
const cardFrames = (from: SseRecorder, id: string) => from.frames.map(f => f.message).filter(m => m?.id === id && m.card);

beforeAll(async () => {
  const port = await freePortBlock([0, 1], 18_799, 200);
  base = `http://127.0.0.1:${port}`;
  chmodSync(FAKE_CLI, 0o755);
  home = makeTestHome("murage-card-truth-");
  mkdirSync(join(home, ".murage"), { recursive: true });
  writeFileSync(join(home, ".murage", "config.json"), JSON.stringify({
    newBots: { permissionLevel: "ask" },
    instances: Object.fromEntries(Object.entries(CALLS).map(([shape, call]) => [shape, {
      driver: "grokAgent", config: { cli: FAKE_CLI, fullAuto: false },
      environment: { ...READY, FAKE_ACP_MODE: "permission", FAKE_ACP_TOOL_KIND: "think", FAKE_ACP_DUMP: dump(shape as Shape), FAKE_ACP_PERMISSION_TOOLCALL: JSON.stringify({ toolCallId: "tc-ask", ...call }) },
    }]).concat([["hermes", {
      driver: "hermesAgent", config: { cli: FAKE_CLI, fullAuto: false },
      environment: { FAKE_ACP_MODE: "fuigo-script", FAKE_ACP_VERSION: "Hermes Agent v0.22.2 (2026.9.24) · upstream d923a5eb", FAKE_ACP_AGENT_VERSION: "0.22.2",
        FAKE_ACP_SESSION_MODES: JSON.stringify({ currentModeId: "default" }), FAKE_ACP_SCRIPT_LOG: join(home, "hermes-answers.jsonl"), FAKE_ACP_SCRIPT: JSON.stringify(HERMES_SCRIPT) },
    }] as never])),
  }));
  writeFileSync(join(home, "hold-reply.mjs"), HOLD_REPLY);
  child = spawn(process.execPath, [...fakeEngineImportArgs(), "--import", pathToFileURL(join(home, "hold-reply.mjs")).href, "--import", IDLE_LOAD_PRELOAD, "--import", DELIVERY_PRELOAD, join(SERVER_DIR, "index.ts")], {
    windowsHide: true, cwd: join(SERVER_DIR, ".."), stdio: ["ignore", "pipe", "pipe", "ipc"],
    env: { ...powerBlockTestEnv(), ...fixturePlatformEnv(), ...(process.env.PATH ? { PATH: process.env.PATH } : {}), HOME: home, USERPROFILE: home, NODE_ENV: "test",
      MURAGE_ENGINE_EXCLUSION_PATH: process.env.MURAGE_ENGINE_EXCLUSION_PATH, MURAGE_PORT: String(port), MURAGE_WEBHOOK_PORT: String(port + 1), MURAGE_ALLOW_DEV_DESKTOP_SECRET: "1",
      MURAGE_COMPANION_TOKEN: phone["x-murage-companion-token"], MURAGE_TEST_DELIVERY_REFUSED: join(home, "delivery-refused"),
      MURAGE_TEST_HOLD_REPLY: join(home, "hold-reply") },
  });
  for (const pipe of [child.stdout!, child.stderr!]) pipe.on("data", c => (output += c));
  const up = await poll(async () => { try { return (await fetch(`${base}/api/health`)).ok; } catch { return false; } }, 40_000);
  if (!up) throw new Error(`server never came up:\n${output}`);
  desktop = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await api("GET", "/api/desktop-secret", undefined, {})).body.secret };
}, 60_000);
afterAll(async () => { stream?.close(); await stopFixtureServer(child); if (existsSync(home)) await removeTempDir(home); });

it("#52/#44 a routine at Ask on an Auto bot: the run's card names the run, and a line typed into that chat never says the bot is on Ask", async () => {
  const shape = "plain", made = await bot(shape, "ask");
  expect((await api("PATCH", `/api/bots/${made.id}`, { autoApprove: true })).status).toBe(200);
  const routine = await api("POST", "/api/routines", { name: "Morning brief", prompt: "Write the brief.", botId: made.id, runOn: "ember", enabled: false, permissionMode: "ask",
    schedule: { type: "interval", everyMinutes: 30, anchorAt: Date.now() + 3_600_000 } });
  expect(routine.status, JSON.stringify(routine.body)).toBe(201);
  const started = await api("POST", `/api/routines/${routine.body.routine.id}/run`);
  expect(started.status).toBe(201);
  const threadId = await poll(async () => (await api("GET", "/api/routines")).body.runs.find((r: any) => r.id === started.body.run.id)?.threadId as string | undefined, 25_000);
  const shown = await poll(async () => (await read(threadId!)).find(m => m.kind === "options" && m.card?.cardClass), 30_000);
  expect(shown, `no card. server:\n${output.slice(-3000)}`).not.toBeNull();
  expect(shown.card.why).toEqual({ key: "ux.l1.why.askRoutine", params: { bot: "Assistant", routine: "Morning brief" } });
  // the owner answers and then writes in the routine's own chat: that turn is still held at the routine's Ask, on a bot that is on Auto
  const saved = fixtureMessageEvidence(db(), [shown])[0] as any;
  expect((await api("POST", `/api/threads/${threadId}/respond`, fixtureDisplayReply(db(), { requestId: saved.card.requestId, behavior: "allow" }))).status).toBe(200);
  await poll(async () => (await api("GET", "/api/bots?messages=0")).body.bots.find((b: any) => b.id === made.id).tasks.every((t: any) => !t.busy), 20_000);
  expect((await api("POST", `/api/bots/${made.id}/messages`, { threadId, text: "Run it once more." })).status).toBe(202);
  const second = await poll(async () => (await read(threadId!)).find(m => m.kind === "options" && m.card?.cardClass && m.id !== shown.id), 30_000);
  expect(second?.card.why).toEqual({ key: "ux.l1.why.askRoutineChat", params: { bot: "Assistant", routine: "Morning brief" } });
  // the bot's own profile goes to Ask and this chat stays on Auto: either can be what holds the turn, so the card names neither
  const next = fixtureMessageEvidence(db(), [second])[0] as any;
  expect((await api("POST", `/api/threads/${threadId}/respond`, fixtureDisplayReply(db(), { requestId: next.card.requestId, behavior: "allow" }))).status).toBe(200);
  await poll(async () => (await api("GET", "/api/bots?messages=0")).body.bots.find((b: any) => b.id === made.id).tasks.every((t: any) => !t.busy), 20_000);
  // a level change is refused while the answered turn still winds down
  let said: unknown;
  const settled = (path: string, flags: object) => poll(async () => { const got = await api("PATCH", path, flags); said = got.body; return got.status === 200 || null; }, 20_000);
  expect(await settled(`/api/bots/${made.id}`, { autoApprove: false, settingsScope: "defaults" }), JSON.stringify(said)).toBe(true);
  expect(await settled(`/api/bots/${made.id}/tasks/${threadId}`, { autoApprove: true }), JSON.stringify(said)).toBe(true);
  expect((await api("POST", `/api/bots/${made.id}/messages`, { threadId, text: "And again." })).status).toBe(202);
  const third = await poll(async () => (await read(threadId!)).find(m => m.kind === "options" && m.card?.cardClass && m.id !== shown.id && m.id !== second.id), 30_000);
  expect(third?.card.why).toEqual({ key: "ux.l1.why.askTurn", params: { bot: "Assistant" } });
}, 120_000);

it("#44 control: a bot that is on Ask still says so", async () => {
  const { saved } = await cardOf(await bot("plain", "ask"));
  expect(saved.card.why?.key).toBe("ux.l1.why.askOwner");
}, 60_000);

it.each(["unnamed", "nokind"] as const)("releases #9 at Full access a call the engine does not name keeps its card and says that (%s)", async shape => {
  const { saved } = await cardOf(await bot(shape, "full"));
  expect(answered(shape)).toBeUndefined();
  expect({ reason: saved.card.cardClass.reason, why: saved.card.why?.key, held: saved.card.held }).toEqual({
    reason: "unread-call", why: "ux.l1.why.unnamedCall", held: "The engine did not say which tool this is, so Murage asks first. Review it before allowing it.",
  });
}, 60_000);

it.each(["the first time", "by Send again"])("an Allow that reached Hermes as a rejection never reads Approved, and is no yes in the decision log (%s)", async how => {
  const refused = join(home, "delivery-refused"), again = how === "by Send again";
  rmSync(join(home, "hermes-answers.jsonl"), { force: true });
  const made = await bot("hermes", "ask");
  const { shown } = await cardOf(made);
  if (again) writeFileSync(refused, "refused");
  let sent = await api("POST", `/api/threads/${made.threadId}/respond`, { requestHandle: shown.card.requestHandle, action: "allow" });
  rmSync(refused, { force: true });
  if (again) expect(sent.body).toMatchObject({ ok: false, code: "delivery_retry" });
  if (again) sent = await api("POST", `/api/threads/${made.threadId}/requests/${encodeURIComponent(shown.card.requestHandle)}/retry-delivery`);
  const wire = await poll(() => { try { return JSON.parse(readFileSync(join(home, "hermes-answers.jsonl"), "utf8").trim().split("\n").at(-1)!); } catch { return null; } }, 20_000);
  expect(wire.result.outcome, "what the engine received").toEqual({ outcome: "selected", optionId: "no" });
  await poll(async () => (await read(made.threadId)).find(m => m.text === "done"), 20_000);
  const settled = (await read(made.threadId)).find(m => m.id === shown.id);
  expect({ status: sent.status, outcome: sent.body.outcome, answered: settled.card.answered, retry: settled.card.deliveryRetry, answers: ownerDecisions(made.threadId) })
    .toEqual({ status: 200, outcome: again ? "accepted" : "rejected", answered: "unavailable", retry: undefined, answers: [] });
  expect(settled.card.settledOutcome).toBe("closed");
}, 90_000);

it("an answer the bot did not get offers Send again on the page and live, and Send again by the card's handle delivers it", async () => {
  const live = await openSse(`${base}/api/events`, desktop), refused = join(home, "delivery-refused");
  try {
    const made = await bot("plain", "ask");
    const { shown } = await cardOf(made);
    rmSync(dump("plain"), { force: true });
    writeFileSync(refused, "refused");
    const answer = await api("POST", `/api/threads/${made.threadId}/respond`, { requestHandle: shown.card.requestHandle, action: "allow" });
    expect(answer.body).toMatchObject({ ok: false, code: "delivery_retry" });
    rmSync(refused);
    expect({ engine: answered("plain"), log: ownerDecisions(made.threadId) }).toEqual({ engine: undefined, log: [] });
    const card = async () => (await read(made.threadId)).find(m => m.id === shown.id).card;
    expect((await card()).deliveryRetry).toBe("offered");
    await poll(() => cardFrames(live, shown.id).at(-1)?.card.deliveryRetry, 5_000);
    expect(cardFrames(live, shown.id).at(-1)?.card.deliveryRetry).toBe("offered");
    // the page knows the card only by its handle
    const again = await api("POST", `/api/threads/${made.threadId}/requests/${encodeURIComponent(shown.card.requestHandle)}/retry-delivery`);
    expect(again).toEqual({ status: 200, body: { ok: true, outcome: "accepted" } });
    const after = await card();
    expect({ answered: after.answered, deliveryRetry: after.deliveryRetry }).toEqual({ answered: "Allowed", deliveryRetry: undefined });
    // The engine receipt and the decision log append finish independently.
    expect(await poll(() => ownerDecisions(made.threadId).length ? answered("plain") : undefined, 20_000)).toBe("allow-once");
    expect(ownerDecisions(made.threadId)).toEqual(["user-approved"]);
  } finally { rmSync(refused, { force: true }); live.close(); }
}, 90_000);

it("Send again after Approve all stays a bulk answer: no single yes in the decision log", async () => {
  const refused = join(home, "delivery-refused");
  try {
    const made = await bot("plain", "ask");
    const { shown, saved } = await cardOf(made);
    const requestId = saved.card.requestId as string;
    // the Inbox projection follows the card a moment later
    const listed = await poll(async () => { const got = await api("POST", "/api/inbox/approve-all/preview", {}); return got.body?.eligible?.some((c: any) => c.requestId === requestId) ? got : null; }, 20_000);
    expect(listed, "the card is in the preview").not.toBeNull();
    rmSync(dump("plain"), { force: true });
    writeFileSync(refused, "refused");
    expect((await api("POST", "/api/inbox/approve-all/apply", { batchId: listed!.body.batchId, requestIds: [requestId] })).status).toBe(200);
    rmSync(refused);
    expect((await read(made.threadId)).find(m => m.id === shown.id).card.deliveryRetry).toBe("offered");
    expect(await api("POST", `/api/threads/${made.threadId}/requests/${encodeURIComponent(shown.card.requestHandle)}/retry-delivery`)).toEqual({ status: 200, body: { ok: true, outcome: "accepted" } });
    expect(await poll(() => answered("plain"), 20_000)).toBe("allow-once");
    // the log is written behind the reply
    await new Promise(r => setTimeout(r, 1_000));
    expect(ownerDecisions(made.threadId)).toEqual([]);
  } finally { rmSync(refused, { force: true }); }
}, 90_000);

it("the owner's phone confirms the card it shows: as read, live, and after a dropped connection", async () => {
  const live = await openSse(`${base}/api/events`, phone);
  let resumed: SseRecorder | undefined;
  try {
    const cursor = (await live.until(f => f.kind === "hello")).cursor as string;
    const made = await bot("masked", "ask");
    const { shown } = await cardOf(made, phone);
    const handle = shown.card.requestHandle as string, path = `/api/threads/${made.threadId}/respond`;
    const submission = { requestHandle: handle, action: "allow" };
    rmSync(dump("masked"), { force: true });
    const first = await api("POST", path, submission, phone);
    expect(first).toMatchObject({ status: 403, body: { code: "fresh_auth" } });
    const challenge = first.body.challenge;
    const page = (await api("GET", `/api/threads/${made.threadId}/messages?limit=200`, undefined, phone)).body.messages.find((m: any) => m.id === shown.id).card;
    expect(page.subtitle).toContain("example.invalid");
    const digest = (card: any) => approvalDigest(made.threadId, handle, card);
    expect(await digest(page), "the card as read").toBe(challenge.digest);
    await poll(() => cardFrames(live, shown.id).length || null, 5_000);
    expect(await digest(cardFrames(live, shown.id).at(-1)!.card), "the live card").toBe(challenge.digest);
    // the phone was away while the card came up, and gets it from what it missed
    resumed = await openSse(`${base}/api/events?since=${encodeURIComponent(cursor)}&cards=beside`, phone);
    expect((await resumed.until(f => f.kind === "hello")).resumed).toBe(true);
    await poll(() => cardFrames(resumed!, shown.id).length || null, 5_000);
    expect(await digest(cardFrames(resumed, shown.id).at(-1)!.card), "the card after a reconnect").toBe(challenge.digest);
    const signature = sign("sha256", Buffer.from(proofMessage({ threadId: made.threadId, requestId: handle, ...challenge })), { key: privateKey, dsaEncoding: "der" }).toString("base64url");
    expect(await api("POST", path, { ...submission, freshAuth: { nonce: challenge.nonce, signature } }, phone)).toMatchObject({ status: 200, body: { outcome: "allowed-once" } });
    expect(await poll(() => answered("masked"), 20_000)).toBe("allow-once");
    for (const stream of [live, resumed]) {
      await poll(() => cardFrames(stream, shown.id).at(-1)?.card.settledOutcome === "allowed", 5_000);
      expect(await outcomeLine(cardFrames(stream, shown.id).at(-1))).toBe("Approved");
    }
    // a stream without the owner's proof still gets the mask after a reconnect
    const other = await openSse(`${base}/api/events?since=${encodeURIComponent(cursor)}&cards=beside`);
    try {
      expect(await poll(() => cardFrames(other, shown.id).length || null, 5_000), "no card frame").not.toBeNull();
      for (const m of cardFrames(other, shown.id)) expect(m.card.subtitle).not.toContain("example.invalid");
    } finally { other.close(); }
  } finally { live.close(); resumed?.close(); }
}, 90_000);

/** Every copy of one card a stream was sent, in order: single frames and the pages a bot frame carries. */
const everyCopy = (from: SseRecorder, id: string) => {
  const found: any[] = [];
  const walk = (value: any) => {
    if (!value || typeof value !== "object") return;
    if (value.id === id && value.card) found.push(value.card);
    for (const inner of Object.values(value)) walk(inner);
  };
  from.frames.forEach(walk);
  return found;
};
const APPROVED = ["allow", "Allowed"];

async function outcomeLine(message: any) {
  const view = "../src/components/ApprovalCard.tsx", state = "../src/state/store.tsx";
  const { ApprovalCard } = await import(view);
  const { normalizeAudienceWire } = await import(state);
  const html = renderToStaticMarkup(createElement(ApprovalCard, { message: normalizeAudienceWire(message) }));
  return html.split("data-card-outcome=")[1]?.split("</div>")[0]?.replace(/^[^>]*>|<[^>]*>/g, "").trim();
}

it.each([
  ["chat", "allow", "allow-once", "Approved"],
  ["room", "allow", "allow-once", "Approved"],
  ["chat", "deny", "reject", "Denied"],
] as const)("#52 masked %s shows the delivered %s live and on replay", async (surface, action, received, label) => {
  const live = await openSse(`${base}/api/events`, desktop);
  let replay: SseRecorder | undefined;
  try {
    const cursor = (await live.until(f => f.kind === "hello")).cursor as string;
    const made = await bot("masked", "ask");
    rmSync(dump("masked"), { force: true });
    let threadId = made.threadId;
    if (surface === "room") {
      const room = (await api("POST", "/api/groups", { name: "Team", memberIds: [made.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: made.id } } })).body.group;
      threadId = room.threadId;
      expect((await api("POST", `/api/groups/${room.id}/messages`, { text: "Run the next step." })).status).toBe(202);
    } else {
      expect((await api("POST", `/api/bots/${made.id}/messages`, { threadId, text: "Run the next step." })).status).toBe(202);
    }
    const shown = await poll(async () => (await read(threadId)).find(m => m.kind === "options" && m.card?.cardClass), 30_000);
    expect(shown?.card.requestHandle).toBeTruthy();
    expect((await api("POST", `/api/threads/${threadId}/respond`, { requestHandle: shown.card.requestHandle, action })).status).toBe(200);
    expect(await poll(() => answered("masked"), 20_000)).toBe(received);
    replay = await openSse(`${base}/api/events?since=${encodeURIComponent(cursor)}&cards=beside`, desktop);
    expect((await replay.until(f => f.kind === "hello")).resumed).toBe(true);
    for (const stream of [live, replay]) {
      const expected = action === "allow" ? "allowed" : "denied";
      await poll(() => cardFrames(stream, shown.id).at(-1)?.card.settledOutcome === expected, 5_000);
      const last = cardFrames(stream, shown.id).at(-1)!;
      expect(last, stream === replay ? "replay" : "live").toBeDefined();
      expect(last.card.answered).toContain("«redacted");
      expect(JSON.stringify(last.card)).not.toContain(KEY);
      expect(await outcomeLine(last)).toBe(label);
      expect(last.card.settledOutcome).toBe(expected);
    }
    expect(await outcomeLine((await read(threadId)).find(m => m.id === shown.id))).toBe(label);
  } finally { live.close(); replay?.close(); }
}, 90_000);

it.each(["timed out", "was refused, then sent again"])("no live frame of a masked card reads Approved while an Allow that %s is out or after", async how => {
  const hold = join(home, "hold-reply"), refused = join(home, "delivery-refused"), again = how !== "timed out";
  const owner = await openSse(`${base}/api/events`, desktop), paired = await openSse(`${base}/api/events`, phone), other = await openSse(`${base}/api/events`);
  let resumed: SseRecorder | undefined;
  try {
    const cursor = (await owner.until(f => f.kind === "hello")).cursor as string;
    const made = await bot("masked", "ask");
    // sent from the phone, so its own stream carries this chat's cards
    const { shown } = await cardOf(made, phone);
    expect(shown.card.subtitle).toContain("«redacted");
    rmSync(dump("masked"), { force: true });
    writeFileSync(again ? refused : hold, "on");
    const sent = await api("POST", `/api/threads/${made.threadId}/respond`, { requestHandle: shown.card.requestHandle, action: "allow" });
    expect({ engine: answered("masked"), ok: sent.body.ok }, JSON.stringify(sent)).toEqual({ engine: undefined, ok: false });
    expect(sent.body.code).toBe(again ? "delivery_retry" : "delivery_failed_terminal");
    if (!again) expect(output).toContain("reason=deadline state=unconfirmed");
    resumed = await openSse(`${base}/api/events?since=${encodeURIComponent(cursor)}&cards=beside`, desktop);
    expect((await resumed.until(f => f.kind === "hello")).resumed).toBe(true);
    await new Promise(r => setTimeout(r, 1_000));
    const streams = { owner, paired, other, resumed };
    for (const [name, stream] of Object.entries(streams)) {
      const copies = everyCopy(stream, shown.id);
      expect(copies.some(c => c.settledOutcome === "allowed")).toBe(false);
      if (!again) expect(copies.some(c => c.settledOutcome === "unconfirmed")).toBe(true);
      expect(copies.length, `${name}: no card frame`).toBeGreaterThan(0);
      expect(copies.map(c => c.answered).filter(a => APPROVED.includes(a)), `${name}: ${JSON.stringify(copies.map(c => [c.answered, c.deliveryRetry]))}`).toEqual([]);
    }
    expect(JSON.stringify([everyCopy(other, shown.id), everyCopy(resumed, shown.id)])).not.toContain(KEY);
    if (!again) return;
    rmSync(refused);
    expect(await api("POST", `/api/threads/${made.threadId}/requests/${encodeURIComponent(shown.card.requestHandle)}/retry-delivery`)).toEqual({ status: 200, body: { ok: true, outcome: "accepted" } });
    expect(await poll(() => answered("masked"), 20_000)).toBe("allow-once");
    await new Promise(r => setTimeout(r, 1_000));
    for (const stream of Object.values(streams)) expect(await outcomeLine(cardFrames(stream, shown.id).at(-1))).toBe("Approved");
    for (const stream of Object.values(streams)) expect(everyCopy(stream, shown.id).map(c => c.answered).filter(a => APPROVED.includes(a))).toEqual([]);
  } finally { rmSync(hold, { force: true }); rmSync(refused, { force: true }); owner.close(); paired.close(); other.close(); resumed?.close(); }
}, 120_000);

it("Approve all does not count a delivered Hermes rejection as approval", async () => {
  const made = await bot("hermes", "ask");
  const { saved } = await cardOf(made);
  const requestId = saved.card.requestId;
  const preview = await api("POST", "/api/inbox/approve-all/preview", { thread: { threadId: made.threadId, requestIds: [requestId] } });
  expect(preview.body.eligible, JSON.stringify(preview.body.excluded)).toContainEqual(expect.objectContaining({ requestId }));
  const applied = await api("POST", "/api/inbox/approve-all/apply", { batchId: preview.body.batchId, requestIds: [requestId] });
  expect(applied.body).toMatchObject({ approved: 0, results: [{ requestId, result: "skipped", reason: "rejected" }] });
  expect(ownerDecisions(made.threadId)).toEqual([]);
}, 60_000);
