// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// H258 (MAIN-RULING :35194 (3)): a hand-off whose sender has "ask before bots talk to each other" on reaches a busy teammate, and is
// dispatched only after the sender's turn has ended (or after a restart). The card it owes needs that turn's authority, so the owner must
// get it while the turn lives (or have answered it); otherwise the hand-off ends with the not-approved receipt and line. Never a target turn
// without an allow, never queued with no card and no line. Driven through the real routes (POST /api/internal/delegate-bot and
// /api/internal/ask-bot with the turn's own token) on a booted server with the fake engine.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { withTurnSecrets } from "./testing/fixture-dump.ts";

type Turn = { pid: number; promptWallMs: number; prompt?: unknown; mcpConfig: { mcpServers: { agents?: { env: Record<string, string> } } } };

let fixture: VerificationServer;
let desktop: Record<string, string> = {};
async function api(method: string, path: string, body?: unknown, headers = desktop) {
  const response = await fetch(fixture.info.url + path, {
    method, signal: AbortSignal.timeout(20_000), headers: { ...headers, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() as any };
}
async function signIn() {
  desktop = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await api("GET", "/api/desktop-secret", undefined, {})).body.secret };
}
beforeAll(async () => {
  fixture = await launchVerificationServer(process.env, undefined, { dumpLog: true, env: { FAKE_CLAUDE_MODE: "hang", FAKE_CLAUDE_DUMP_EACH_TURN: "1" } });
  await signIn();
}, 120_000);
afterAll(async () => { await fixture?.close(); });
// a failed row shows why the server did not dispatch (no secrets: these lines carry ids and error text only)
let lastSender: { id: string; threadId: string } | undefined;
afterEach(async context => {
  if (context.task.result?.state !== "fail" || !existsSync(fixture.info.logPath)) return;
  if (lastSender) console.log(JSON.stringify({ busy: (await api("GET", "/api/bots/" + lastSender.id)).body.bot?.busy,
    rows: (await rows(lastSender.threadId)).slice(-12).map(row => ({ role: row.role, kind: row.kind, text: row.text?.slice(0, 160), tool: row.tool, card: row.card && { tool: row.card.tool, answered: row.card.answered, title: row.card.title } })) }));
  console.log(readFileSync(fixture.info.logPath, "utf8").split("\n").filter(line => /dispatch|approval|claim|delegation|shared/i.test(line)).slice(-25).join("\n"));
});

function turns(threadId: string): Turn[] {
  const log = fixture.fixtureDumpLogPath;
  return existsSync(log) ? readFileSync(log, "utf8").trimEnd().split("\n").filter(Boolean)
    .map(line => withTurnSecrets(JSON.parse(line) as Turn))
    .filter(turn => turn.mcpConfig?.mcpServers.agents?.env.MURAGE_THREAD_ID === threadId) : [];
}
/** Every turn of a bot, in any conversation (team work runs in a linked chat, not the teammate's own thread). */
function botTurns(botId: string): Turn[] {
  const log = fixture.fixtureDumpLogPath;
  return existsSync(log) ? readFileSync(log, "utf8").trimEnd().split("\n").filter(Boolean)
    .map(line => withTurnSecrets(JSON.parse(line) as Turn))
    .filter(turn => turn.mcpConfig?.mcpServers.agents?.env.MURAGE_BOT_ID === botId) : [];
}
async function turnOn(threadId: string, count = 1): Promise<Turn> {
  await expect.poll(() => turns(threadId).length, { timeout: 20_000 }).toBeGreaterThanOrEqual(count);
  return turns(threadId)[count - 1]!;
}
const finish = (turn: Turn) => writeFileSync(join(fixture.fixtureFinishGateDir, String(turn.pid)), "finish");
function call(route: "delegate-bot" | "ask-bot", turn: Turn, toBotId: string, message: string) {
  const env = turn.mcpConfig.mcpServers.agents!.env;
  return api("POST", "/api/internal/" + route, { fromBotId: env.MURAGE_BOT_ID, fromThreadId: env.MURAGE_THREAD_ID, toBotId, message },
    { authorization: "Bearer " + env.MURAGE_COMMS_TOKEN });
}

/** A sender at Ask with "ask before bots talk to each other" on and no Always allow, and a teammate held busy by the owner's own turn. */
async function pair(label: string, team: boolean) {
  const model = (await api("GET", "/api/instances")).body.instances.find((row: any) => row.instanceId === "verification").models.options[0].id;
  const bots: { id: string; threadId: string }[] = [];
  for (const name of ["Sender " + label, "Target " + label]) {
    const created = await api("POST", "/api/bots", { name, modelSelection: { instanceId: "verification", model } });
    expect(created.status).toBe(201);
    expect((await api("PATCH", "/api/bots/" + created.body.bot.id, { computer: "off", browser: false, composio: false, autoReview: "off" })).status).toBe(200);
    bots.push({ id: created.body.bot.id, threadId: created.body.bot.threadId });
  }
  const [sender, target] = bots as [{ id: string; threadId: string }, { id: string; threadId: string }];
  if (team) {
    // team work: the teammate is in another team and shared with the whole workspace, so the hand-off is a shared request
    expect((await api("PATCH", "/api/bots/" + sender.id, { section: "Sales" })).status).toBe(200);
    expect((await api("PATCH", "/api/bots/" + target.id, { section: "Design" })).status).toBe(200);
    await fixture.stop();
    const file = join(fixture.info.dataDir, "bots.json"), stored = JSON.parse(readFileSync(file, "utf8"));
    Object.assign(stored.find((b: any) => b.id === target.id), { sharedWith: { mode: "all", teams: [] }, partitionedAt: Date.now() });
    Object.assign(stored.find((b: any) => b.id === sender.id), { chiefOfStaff: true });
    writeFileSync(file, JSON.stringify(stored));
    await fixture.restart();
    await signIn();
  }
  const level = await api("PATCH", "/api/bots/" + sender.id, { approvePeerComms: true, alwaysAllow: [], autoApprove: false, fullAccess: false });
  expect(level.status).toBe(200);
  expect(level.body.bot).toMatchObject({ approvePeerComms: true, autoApprove: false, fullAccess: false });
  expect((await api("POST", "/api/bots/" + target.id + "/messages", { text: "Keep busy " + label })).status).toBe(202);
  const targetTurn = await turnOn(target.threadId);
  expect((await api("POST", "/api/bots/" + sender.id + "/messages", { text: "Hand it on " + label })).status).toBe(202);
  return { sender, target, senderTurn: await turnOn(sender.threadId), targetTurn };
}

async function rows(threadId: string) { return (await api("GET", "/api/threads/" + threadId + "/messages?limit=100")).body.messages as any[]; }
/** Every contact card this hand-off put in front of the owner on the sender's thread (open or answered). */
async function cards(threadId: string) { return (await rows(threadId)).filter(row => ["delegate_bot", "ask_bot"].includes(row.card?.tool) && row.card.requestHandle); }
/** The shipped line a hand-off whose card was not allowed writes under the sender (handoff-dispatch.ts peerCardRefused). */
async function refusedLine(threadId: string, targetName: string) {
  return (await rows(threadId)).some(row => row.tool?.ok === false && typeof row.tool.name === "string" && row.tool.name.startsWith("Delegation to @" + targetName)
    || JSON.stringify(row).includes("The shared request was not approved."));
}
/** What the owner has in front of them for this hand-off: a card, or the not-approved line. Neither = it waits with nothing shown. */
async function shown(threadId: string, targetName: string) {
  return (await cards(threadId)).length > 0 ? "card" : await refusedLine(threadId, targetName) ? "line" : "nothing";
}

const SETTLE_MS = 3_000;

/** W-A / W-E: the hand-off reaches the busy teammate after the sender's turn ended. W-B / W-F: the same across a restart (boot drain). */
async function witness(route: "delegate-bot" | "ask-bot", label: string, restart: boolean, team = false, action: "allow" | "deny" | "none" = "allow") {
  const { sender, target, senderTurn, targetTurn } = await pair(label, team);
  lastSender = sender;
  const sent = await call(route, senderTurn, target.id, "Work for " + label);
  expect(sent.status, JSON.stringify(sent.body)).toBe(200);
  expect(sent.body).toMatchObject(route === "ask-bot" ? { busy: true, taskId: expect.any(String) } : { queued: true });
  finish(senderTurn);
  // The owner allows a card shown while the sender's turn lives (at the send or at the turn's end, the teammate still busy); the allow
  // travels on the stored row.
  const openCard = async () => (await cards(sender.threadId)).find(row => !row.card.answered);
  await expect.poll(async () => Boolean(await openCard()) || !(await api("GET", "/api/bots/" + sender.id)).body.bot?.busy, { timeout: 20_000 }).toBe(true);
  await new Promise(r => setTimeout(r, 1_000));
  const open = await openCard();
  // the owner's card was shown at send, while the sender's turn was live: a direct hand-off and team (shared) work alike
  expect(open?.card.title ?? "no card", "the owner's card for the hand-off, shown while the sender's turn lived").toContain("@Target " + label);
  let allowed = false;
  if (open && action !== "none") {
    expect((await api("POST", "/api/threads/" + sender.threadId + "/respond", { requestHandle: open.card.requestHandle, action })).status).toBe(200);
    allowed = action === "allow";
  }
  // the sender's turn is over (team work ended not approved may already have woken it with that result)
  await expect.poll(async () => !(await api("GET", "/api/bots/" + sender.id)).body.bot?.busy || await refusedLine(sender.threadId, "Target " + label), { timeout: 20_000 }).toBe(true);
  // the teammate is still busy with the owner's own turn: nothing ran for the hand-off yet
  expect(botTurns(target.id).length).toBe(1);
  // a Deny is settled at once, with the teammate still busy: the owner reads the line now, not when the teammate frees
  if (action === "deny") await expect.poll(() => refusedLine(sender.threadId, "Target " + label), { timeout: 10_000 }).toBe(true);
  if (restart) await fixture.restart(); else finish(targetTurn);
  if (restart) await signIn();
  await new Promise(r => setTimeout(r, SETTLE_MS));
  // BEHAVIOUR: once the hand-off can reach the teammate, the owner has a card for it or the not-approved line, never nothing.
  await expect.poll(() => shown(sender.threadId, "Target " + label), { timeout: 20_000 }).not.toBe("nothing");
  const seen = await shown(sender.threadId, "Target " + label);
  // exactly one card for this hand-off, whatever happened
  expect((await cards(sender.threadId)).length).toBeLessThanOrEqual(1);
  // the teammate's only turn so far is the owner's own (cut short by a restart)
  const after = 1;
  if (allowed) {
    // Allow -> the teammate's turn runs once
    await expect.poll(() => botTurns(target.id).length, { timeout: 20_000 }).toBe(after + 1);
    await new Promise(r => setTimeout(r, SETTLE_MS));
    expect(botTurns(target.id).length).toBe(after + 1);
    // a direct hand-off runs in the teammate's own conversation (team work runs in a linked chat)
    if (!team) expect(turns(target.threadId).length).toBe(after + 1);
    return;
  }
  // never a target turn without an allow: the owner reads the denied or not-approved line
  expect(seen).not.toBe("nothing");
  await expect.poll(() => refusedLine(sender.threadId, "Target " + label), { timeout: 20_000 }).toBe(true);
  if (action === "deny") expect(await refusedLine(sender.threadId, "Target " + label + " denied by user")).toBe(true);
  // a card the restart left on screen (the approval queue keeps it) decides nothing any more: a late Allow never starts the teammate
  const stale = await openCard();
  if (stale) await api("POST", "/api/threads/" + sender.threadId + "/respond", { requestHandle: stale.card.requestHandle, action: "allow" });
  await new Promise(r => setTimeout(r, SETTLE_MS));
  expect(botTurns(target.id).length).toBe(after);
}

it("W-A: a delegate_bot to a busy teammate, retried after the sender's turn ended, is decided by the owner's card or ends with the line", () =>
  witness("delegate-bot", "WA", false), 120_000);
it("W-A deny: the owner's Deny on that card ends the hand-off with the denied line and the teammate never runs", () =>
  witness("delegate-bot", "WAD", false, false, "deny"), 120_000);
it("W-B: the same delegate_bot across a restart (boot drain)", () => witness("delegate-bot", "WB", true), 180_000);
it("W-B unanswered: a card still open at a restart ends the hand-off not approved; no allow is invented and the teammate never runs", () =>
  witness("delegate-bot", "WBN", true, false, "none"), 180_000);
it("W-C: a team shared request to a busy teammate, dispatched after the sender's turn ended, is decided by the owner's card or ends settled", () =>
  witness("delegate-bot", "WC", false, true), 180_000);
it("W-D: the same team shared request across a restart (boot drain)", () => witness("delegate-bot", "WD", true, true), 240_000);
it("W-C deny: the owner's Deny on the team request's card settles it not approved and the teammate never runs", () =>
  witness("delegate-bot", "WCD", false, true, "deny"), 180_000);
it("W-C stop: the owner stops the team request while its card is open; the card closes, a late Allow starts nothing and the owner reads a line", async () => {
  const label = "WCS", { sender, target, senderTurn, targetTurn } = await pair(label, true);
  lastSender = sender;
  const sent = await call("delegate-bot", senderTurn, target.id, "Work for " + label);
  expect(sent.status, JSON.stringify(sent.body)).toBe(200);
  finish(senderTurn);
  const openCard = async () => (await cards(sender.threadId)).find(row => !row.card.answered);
  // the owner's card for the team request is shown at send, while the sender's turn lives
  await expect.poll(async () => (await openCard())?.card.title ?? "no card", { timeout: 20_000 }).toContain("@Target " + label);
  const open = (await openCard())!;
  // the owner removes the teammate from the team and stops its team work now (the request the card decides ends)
  const stopped = await api("PATCH", "/api/bots/" + target.id + "/sharing", { mode: "none", running: "stop" });
  expect(stopped.status, JSON.stringify(stopped.body)).toBe(200);
  // BEHAVIOUR: the card bound to the stopped request is closed, so the owner is not left deciding work that no longer exists
  await expect.poll(async () => (await openCard())?.card.requestHandle ?? "closed", { timeout: 10_000 }).toBe("closed");
  // a late Allow on that card decides nothing, and the teammate never runs for the stopped request, even once it is free
  await api("POST", "/api/threads/" + sender.threadId + "/respond", { requestHandle: open.card.requestHandle, action: "allow" });
  finish(targetTurn);
  await new Promise(r => setTimeout(r, SETTLE_MS));
  expect(botTurns(target.id).length).toBe(1);
  // and the owner reads why under the sender: the stop line or the not-approved line, never nothing
  await expect.poll(async () => JSON.stringify(await rows(sender.threadId)).includes("is no longer shared with this team.") || await refusedLine(sender.threadId, "Target " + label), { timeout: 10_000 }).toBe(true);
}, 180_000);
it("W-C order: a later team request allowed after the sender's turn ended never starts before an earlier one still owed", async () => {
  const label = "WCO", { sender, target, senderTurn, targetTurn } = await pair(label, true);
  lastSender = sender;
  for (const which of ["First", "Second"]) {
    const sent = await call("delegate-bot", senderTurn, target.id, which + " job for " + label);
    expect(sent.status, JSON.stringify(sent.body)).toBe(200);
  }
  const openCards = async () => (await cards(sender.threadId)).filter(row => !row.card.answered);
  await expect.poll(async () => (await openCards()).length, { timeout: 20_000 }).toBe(2);
  const [first, second] = await openCards() as [any, any];
  expect(JSON.stringify(second)).toContain("Second job for " + label);
  // the sender's turn ends (its authority with it), then the teammate frees: both requests are queued for it, the first one still owed its answer
  finish(senderTurn);
  await expect.poll(async () => (await api("GET", "/api/bots/" + sender.id)).body.bot?.busy, { timeout: 20_000 }).toBe(false);
  finish(targetTurn);
  await expect.poll(async () => (await api("GET", "/api/bots/" + target.id)).body.bot?.busy, { timeout: 20_000 }).toBe(false);
  const ran = (which: string) => botTurns(target.id).filter(turn => JSON.stringify(turn.prompt ?? "").includes(which + " job for " + label));
  // the owner allows the later request first
  expect((await api("POST", "/api/threads/" + sender.threadId + "/respond", { requestHandle: second.card.requestHandle, action: "allow" })).status).toBe(200);
  await new Promise(r => setTimeout(r, SETTLE_MS));
  // BEHAVIOUR: the team's order holds: the later request does not start while the earlier one is still owed
  expect(ran("Second").length, "the later request started ahead of the earlier one").toBe(0);
  // the owner allows the earlier one: it runs, and the later one runs after it, without a second card
  expect((await api("POST", "/api/threads/" + sender.threadId + "/respond", { requestHandle: first.card.requestHandle, action: "allow" })).status).toBe(200);
  await expect.poll(() => ran("First").length, { timeout: 20_000 }).toBe(1);
  expect(ran("Second").length).toBe(0);
  finish(ran("First")[0]!);
  await expect.poll(() => ran("Second").length, { timeout: 30_000 }).toBe(1);
  expect((await cards(sender.threadId)).length).toBe(2);
}, 180_000);
it("W-E: an ask_bot to an ALREADY busy teammate, retried after the sender's turn ended, is decided by the owner's card or ends with the line", () =>
  witness("ask-bot", "WE", false), 120_000);
it("W-F: the same ask_bot across a restart (boot drain)", () => witness("ask-bot", "WF", true), 180_000);
