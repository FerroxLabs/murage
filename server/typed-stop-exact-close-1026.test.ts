// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Typed stop, exact close (board :25473/:25745/:25796, typed-stop-exact-close): after the owner's plain "Stop!" on an engine that steers,
// the steer the stopped turn took is offered for explicit resend. Only the owner sends it again, once after
// the stopped turn's own engine process has closed. An independent fixture holds the engine's
// stdout open until the test gives the close (FAKE_ACP_CLOSE_HOLD, fake-acp-cli.ts): the driver's group SIGTERM and SIGKILL never reach it,
// so the root's close stays pending on the real kill path, and a resend, before that exact close or after it, is a second session/prompt.
// Cases: the close is held and then given; the engine dies instead of closing; it never closes within the stop budget; a second Stop
// while waiting; a server restart while waiting. Nothing is lost or sent twice, and the owner is never left waiting with no word on screen.
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it, onTestFailed } from "vitest";

import { ENGINE_STOP_UNCONFIRMED_SENTENCE, ENGINE_CLOSED_LATE_NOTE, PROVIDER_STOP_UNCONFIRMED_LINE } from "../shared/engine-close-copy.ts";
import { TURN_STOPPED_NOTE } from "./turn-outcome.ts";
import { removeTempDir, waitForExit } from "./testing/cleanup.ts";
import { freePortBlock } from "./testing/ports.ts";
import { fakeEngineImportArgs, powerBlockTestEnv } from "./testing/power-block-test.ts";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const FAKE_ACP = join(SERVER_DIR, "testing", "fake-acp-cli.ts");
const posixOnly = describe.skipIf(process.platform === "win32");
/** The fake engine holds a prompt whose last line carries this open until it is cancelled (fake-acp-cli.ts). */
const HOLD = "\n__fixture_cancel_ack__";
const STEER = "stop using tabs";

/** How each instance's engine answers the Stop's SIGTERM, and whether a holder keeps its close pending until the test gives it. */
const INSTANCES: Record<string, { term: "gate" | "ignore"; hold: boolean }> = {
  closeHeld: { term: "gate", hold: true }, closeDies: { term: "ignore", hold: true }, closeNever: { term: "ignore", hold: true },
  closeSecondStop: { term: "gate", hold: true }, closeRestart: { term: "gate", hold: true },
  closeRestartDismiss: { term: "gate", hold: true }, closeRestartStop: { term: "gate", hold: true }, closeRestartAnswered: { term: "gate", hold: true },
};

interface Server { child: ChildProcess; base: string; headers: Record<string, string>; log: { text: string } }
interface UserLine { id: string; text: string; sendId?: string }

async function bootServer(home: string, port: number, instances: string[], term: boolean): Promise<Server> {
  const base = `http://127.0.0.1:${port}`;
  mkdirSync(join(home, ".murage"), { recursive: true });
  mkdirSync(join(home, ".fuigo"), { recursive: true });
  writeFileSync(join(home, ".fuigo", "auth.json"), "{}");
  const config = Object.fromEntries(instances.map((name) => [name, {
    driver: "fuigoAgent",
    environment: {
      FAKE_ACP_RPC_LOG: join(home, `${name}-rpc.log`), FAKE_ACP_PROMPT_DUMP: join(home, `${name}-prompt.txt`), FAKE_ACP_INTERJECT: "fallback", FAKE_ACP_MCP_READY: "1", FAKE_ACP_MCP_LIST: "all:ready",
      // the close the Stop asks for: held until the test opens the gate, or never given (SIGTERM ignored)
      ...(term ? { FAKE_ACP_TERM: INSTANCES[name].term, FAKE_ACP_TERM_MARK: join(home, `${name}-term`), FAKE_ACP_EXIT_GATE: join(home, `${name}-gate`), FAKE_ACP_PID_FILE: join(home, `${name}-pid`),
        ...(INSTANCES[name].hold ? { FAKE_ACP_CLOSE_HOLD: join(home, `${name}-gate`), FAKE_ACP_CLOSE_HOLD_PID: join(home, `${name}-holder`) } : {}) } : {}),
    },
    config: { cli: FAKE_ACP, fullAuto: false },
  }]));
  const configPath = join(home, ".murage", "config.json");
  const profile = existsSync(configPath) ? JSON.parse(readFileSync(configPath, "utf8")).profile : undefined;
  writeFileSync(configPath, JSON.stringify({ profile, engineDiscovery: "explicit", instances: config }));
  const log = { text: "" };
  const child = spawn(process.execPath, [...fakeEngineImportArgs(), join(SERVER_DIR, "index.ts")], {
    windowsHide: true,
    cwd: join(SERVER_DIR, ".."),
    env: { ...powerBlockTestEnv(),
      ...(process.env.PATH ? { PATH: process.env.PATH } : {}),
      HOME: home, USERPROFILE: home,
      MURAGE_PORT: String(port), MURAGE_WEBHOOK_PORT: String(port + 1),
      MURAGE_ALLOW_DEV_DESKTOP_SECRET: "1",
      MURAGE_MODEL_PROVIDER_CONNECTIONS: "", MURAGE_MODEL_PROVIDER_COMMIT_TOKEN: "",
      MURAGE_FUIGO_INTERJECT_ACK_MS: "500", MURAGE_FUIGO_FALLBACK_GRACE_MS: "500",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stderr!.on("data", (c) => (log.text += c));
  child.stdout!.on("data", (c) => (log.text += c));
  const deadline = Date.now() + 20_000;
  for (;;) {
    try { if ((await fetch(`${base}/api/health`)).ok) break; } catch { /* not up yet */ }
    if (Date.now() > deadline) throw new Error(`server never came up. log:\n${log.text}`);
    await new Promise((r) => setTimeout(r, 150));
  }
  const proof = (await fetch(`${base}/api/desktop-secret`).then((r) => r.json())) as { secret: string };
  return { child, base, log, headers: { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret } };
}

const api = (server: Server) => {
  const request = async (method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> => {
    const res = await fetch(`${server.base}${path}`, { method, headers: { ...server.headers, ...(body ? { "content-type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined });
    return { status: res.status, body: await res.json() };
  };
  const messages = async (threadId: string) => (await request("GET", `/api/threads/${threadId}/messages?limit=200`)).body.messages as any[];
  const userLines = async (threadId: string): Promise<UserLine[]> => (await messages(threadId))
    .filter((m) => m.role === "user" && m.kind === "text").map(({ id, text, sendId }) => ({ id, text, sendId }));
  return {
    request, messages, userLines,
    userTexts: async (threadId: string) => (await userLines(threadId)).map((m) => m.text),
    murageLines: async (threadId: string) => (await messages(threadId)).filter((m) => m.role === "bot" && m.kind === "activity").map((m) => m.tool?.name as string),
    busy: async (botId: string) => (await request("GET", "/api/bots?messages=0")).body.bots.find((b: any) => b.id === botId)?.busy,
    send: (bot: { id: string; threadId: string }, text: string, extra: Record<string, unknown> = {}) => request("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text, ...extra }),
  };
};

let home: string;
const prompts = (instance: string) => {
  const log = join(home, `${instance}-rpc.log`);
  return existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean).filter((line) => (JSON.parse(line) as { method: string }).method === "session/prompt").length : 0;
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const pidIn = (path: string) => (existsSync(path) ? Number(readFileSync(path, "utf8")) : 0);
/** Gives every held close of this home, so no holder outlives its test (each exits on its own once its gate exists). */
const giveAll = (dir: string) => { for (const name of Object.keys(INSTANCES)) writeFileSync(join(dir, `${name}-gate`), ""); };

/** Busy bot, one steer the engine takes but does not answer, then the owner's plain "Stop!", sent without waiting for its answer;
 * returns once the Stop's SIGTERM reached the stopped engine (its exact pid, from the fixture's pid file). */
async function stopWithUnansweredSteer(server: Server, instance: string, steerText = STEER) {
  onTestFailed(() => console.log(`server log (${instance}):\n${server.log.text.split("\n").filter((l) => /acp |\[stop|\[turn|direct/.test(l)).join("\n").slice(-40_000)}`));
  const a = api(server);
  const created = await a.request("POST", "/api/bots", { name: `Exact close ${instance}`, modelSelection: { instanceId: instance, model: "fake-acp-model" } });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  const bot = created.body.bot as { id: string; threadId: string };
  expect((await a.request("PATCH", `/api/bots/${bot.id}`, { autoApprove: true, autoReview: "off", computer: "off", browser: false, composio: false })).status).toBe(200);
  expect((await a.send(bot, `Count the invoices${HOLD}`)).status).toBe(202);
  await expect.poll(() => prompts(instance), { timeout: 30_000 }).toBe(1);
  const pid = pidIn(join(home, `${instance}-pid`));
  expect(alive(pid), "the running turn's engine").toBe(true);
  // with a send id, as the app sends every line (it is what a held chip's Send again repeats)
  const steer = await a.send(bot, steerText, { sendId: randomUUID() });
  expect(steer.body).toMatchObject({ steered: true });
  const stop = a.send(bot, "Stop!", { sendId: "fixture-chat-stop-01" });
  await expect.poll(() => existsSync(join(home, `${instance}-term`)), { timeout: 15_000 }).toBe(true);
  if (INSTANCES[instance].hold) await expect.poll(() => { const pid = pidIn(join(home, `${instance}-holder`)); return pid > 0 && alive(pid); }, { timeout: 5_000 }).toBe(true);
  return { bot, pid, a, stop };
}

/** The old close is still pending: the steer has not been sent again and the conversation still reads as working. */
async function expectHeld(a: ReturnType<typeof api>, bot: { id: string }, instance: string, until: number | (() => boolean)) {
  const end = Date.now() + (typeof until === "number" ? until : 15_000);
  for (;;) {
    expect(prompts(instance), "the unanswered steer was sent again before the stopped engine closed").toBe(1);
    if (typeof until === "function" && until()) break;
    if (Date.now() >= end) { expect(typeof until, "what this wait was for never happened").toBe("number"); break; }
    await sleep(typeof until === "function" ? 20 : 100);
  }
  expect(alive(pidIn(join(home, `${instance}-holder`))), "the fixture still holds the engine stream").toBe(true);
  expect(await a.busy(bot.id)).toBe(true);
}

async function pressAgain(a: ReturnType<typeof api>, bot: { id: string; threadId: string }, instance: string) {
  await expect.poll(() => a.busy(bot.id), { timeout: 20_000 }).toBe(false);
  await sleep(3_000);
  expect(prompts(instance), "the steer of a stopped turn was sent again").toBe(1);
  const before = await a.userLines(bot.threadId);
  expect(before.map((m) => m.text)).toEqual([`Count the invoices${HOLD}`, STEER]);
  const cards = (await a.request("GET", "/api/bots")).body.pendingSends?.[bot.threadId] ?? [];
  expect(cards).toMatchObject([{ state: "refused", text: STEER, stopGen: expect.any(String), notice: "notConfirmed" }]);
  const { sendId, stopGen } = cards[0];
  const actionId = randomUUID();
  expect((await a.send(bot, STEER, { sendId, stopGen, resend: true, actionId })).status).toBe(202);
  return resentLines(before, actionId);
}

function resentLines([first, steer]: UserLine[], actionId: string): [UserLine, UserLine & { sendId: string }] {
  return [first, { ...steer, sendId: `r-${actionId}` }];
}

async function expectReplacementReceipt(a: ReturnType<typeof api>, bot: { id: string; threadId: string }, line: UserLine & { sendId: string }) {
  expect(await a.request("GET", `/api/bots/${bot.id}/turn-state?threadId=${bot.threadId}&sendId=${line.sendId}`)).toMatchObject({
    status: 200, body: { messageId: line.id, delivery: "submitted" },
  });
}

/** Exactly one resend of the unanswered steer, with the original transcript line moved to the new attempt. */
async function expectOneResend(a: ReturnType<typeof api>, bot: { id: string; threadId: string }, instance: string, lines: ReturnType<typeof resentLines>) {
  await expect.poll(() => prompts(instance), { timeout: 20_000 }).toBe(2);
  // the fake engine logs session/prompt before it writes that prompt's dump (fake-acp-cli.ts recordMethod, FAKE_ACP_PROMPT_DUMP)
  await expect.poll(() => readFileSync(join(home, `${instance}-prompt.txt`), "utf8"), { timeout: 5_000 }).toContain(STEER);
  expect(readFileSync(join(home, `${instance}-prompt.txt`), "utf8")).not.toContain("Stop!");
  await expect.poll(() => a.busy(bot.id), { timeout: 20_000 }).toBe(false);
  await sleep(1500);
  expect(prompts(instance), "the unanswered steer was sent more than once").toBe(2);
  expect(await a.userLines(bot.threadId)).toEqual(lines);
  await expectReplacementReceipt(a, bot, lines[1]);
}

posixOnly("typed stop waits for the stopped engine's exact close (fake Fuigo through the server)", () => {
  let server: Server;
  beforeAll(async () => {
    chmodSync(FAKE_ACP, 0o755);
    home = mkdtempSync(join(tmpdir(), "murage-typed-stop-close-"));
    server = await bootServer(home, await freePortBlock([0, 1]), Object.keys(INSTANCES).filter((n) => n !== "closeRestart"), true);
  }, 40_000);
  afterAll(async () => {
    giveAll(home);
    await waitForExit(server.child, { signal: "SIGTERM" });
    await removeTempDir(home);
  });

  it("holds the unanswered steer while the old close is pending, then the owner sends it once after that exact close", async () => {
    const { bot, pid, a, stop } = await stopWithUnansweredSteer(server, "closeHeld");
    // past the driver's SIGTERM grace and its SIGKILL: the engine is gone, its close is not. The close is given inside the Stop's own budget.
    await expectHeld(a, bot, "closeHeld", () => !alive(pid));
    writeFileSync(join(home, "closeHeld-gate"), "");
    expect((await stop).body).toMatchObject({ stopped: true });
    const lines = await pressAgain(a, bot, "closeHeld");
    await expectOneResend(a, bot, "closeHeld", lines);
  }, 90_000);

  it("an engine that dies instead of closing: the death is the close, and the owner sends the steer once", async () => {
    const { bot, a, stop } = await stopWithUnansweredSteer(server, "closeDies");
    await expectHeld(a, bot, "closeDies", 1_500);
    // the last process holding the stopped engine's streams is killed, not released: that death is the close
    const stoppedHolder = pidIn(join(home, "closeDies-holder"));
    process.kill(stoppedHolder, "SIGKILL");
    expect((await stop).body).toMatchObject({ stopped: true });
    const lines = await pressAgain(a, bot, "closeDies");
    // The resend runs on a new engine of the same instance, which holds its own close on its own SIGTERM (its holder writes a new pid):
    // until that close is given the resend's death is unconfirmed, and an unconfirmed close still holds the conversation busy.
    await expect.poll(() => prompts("closeDies"), { timeout: 20_000 }).toBe(2);
    await expect.poll(() => { const pid = pidIn(join(home, "closeDies-holder")); return pid !== stoppedHolder && alive(pid); }, { timeout: 20_000 }).toBe(true);
    await sleep(1_500);
    expect(await a.busy(bot.id), "the resend's own close is not confirmed yet").toBe(true);
    writeFileSync(join(home, "closeDies-gate"), "");
    await expectOneResend(a, bot, "closeDies", lines);
    // the confirmed death was the Stop's close: the turn shows as stopped by the owner, once
    expect((await a.messages(bot.threadId)).filter((m) => m.kind === "activity" && m.tool?.name === TURN_STOPPED_NOTE)).toHaveLength(1);
  }, 90_000);

  it("an engine that never closes: the owner is told, the steer stays held, and a late close allows one explicit resend", async () => {
    const { bot, a, stop } = await stopWithUnansweredSteer(server, "closeNever");
    // past the whole ACP stop budget (5 s grace + 5 s close): the Stop is unconfirmed and says so on screen
    await expect.poll(() => a.murageLines(bot.threadId), { timeout: 20_000 }).toContain(PROVIDER_STOP_UNCONFIRMED_LINE);
    const first = await stop;
    const retry = await a.send(bot, "Stop!", { sendId: "fixture-chat-stop-01" });
    const read = await a.request("GET", `/api/sends/${bot.threadId}/fixture-chat-stop-01`);
    const uncertain = { status: 409, body: { code: "provider_stop_unconfirmed", error: ENGINE_STOP_UNCONFIRMED_SENTENCE } };
    expect({ first, retry, read }).toMatchObject({ first: uncertain, retry: uncertain, read: { body: { status: "unconfirmed" } } });
    await expectHeld(a, bot, "closeNever", 1_500);
    writeFileSync(join(home, "closeNever-gate"), "");
    const lines = await pressAgain(a, bot, "closeNever");
    await expectOneResend(a, bot, "closeNever", lines);
    expect(await a.murageLines(bot.threadId)).toContain(ENGINE_CLOSED_LATE_NOTE);
  }, 90_000);

  it("a second Stop while the close is pending is acknowledged, and the steer is neither lost nor sent", async () => {
    const { bot, a, stop } = await stopWithUnansweredSteer(server, "closeSecondStop");
    const again = a.send(bot, "Stop!");
    await expectHeld(a, bot, "closeSecondStop", 1_500);
    writeFileSync(join(home, "closeSecondStop-gate"), "");
    for (const reply of await Promise.all([stop, again])) expect(reply.status, JSON.stringify(reply.body)).toBe(202);
    const lines = await pressAgain(a, bot, "closeSecondStop");
    await expectOneResend(a, bot, "closeSecondStop", lines);
  }, 90_000);
});

posixOnly("typed stop: a restart while the stopped engine's close is pending", () => {
  let server: Server | undefined;
  const homes: string[] = [];
  afterAll(async () => {
    for (const dir of homes) giveAll(dir);
    if (server) await waitForExit(server.child, { signal: "SIGTERM" });
    for (const dir of homes) await removeTempDir(dir);
  });
  const restart = async (instance: string, port: number) => {
    await waitForExit(server!.child, { signal: "SIGTERM" });
    server = await bootServer(home, port, [instance], false);
    return api(server);
  };
  const chips = async (b: ReturnType<typeof api>, threadId: string) => ((await b.request("GET", "/api/bots")).body.pendingSends?.[threadId] ?? []) as any[];
  /** No new prompt reaches the engine for `ms`: long enough for a queued line to be started, sent and answered on a fresh engine. */
  const noSend = async (instance: string, count: number, ms: number, why: string) => {
    const until = Date.now() + ms;
    while (Date.now() < until) { expect(prompts(instance), why).toBe(count); await sleep(200); }
  };

  /** A fresh home; the previous test's server is stopped first (it holds its home until it exits). */
  const freshHome = async () => {
    if (server) await waitForExit(server.child, { signal: "SIGTERM" });
    home = mkdtempSync(join(tmpdir(), "murage-typed-stop-restart-"));
    homes.push(home);
    return freePortBlock([0, 1]);
  };

  it("Murage quits while the close is pending: it waits for that close and offers the steer without sending it on restart", async () => {
    const port = await freshHome();
    server = await bootServer(home, port, ["closeHeld"], true);
    const { bot, a, stop } = await stopWithUnansweredSteer(server, "closeHeld");
    void stop.catch(() => undefined); // the server goes away under it
    await expectHeld(a, bot, "closeHeld", 1_000);
    const quitting = server, next = restart("closeHeld", port);
    await expect.poll(() => quitting.log.text.includes("event=server-shutdown step=app-close-begun")).toBe(true);
    expect(alive(pidIn(join(home, "closeHeld-holder")))).toBe(true);
    writeFileSync(join(home, "closeHeld-gate"), "");
    const b = await next;
    expect(quitting.child.signalCode).toBeNull();
    await noSend("closeHeld", 1, 10_000, "a steer of a stopped turn was sent after the restart");
    expect(await chips(b, bot.threadId)).toMatchObject([{ state: "refused", text: STEER, stopGen: expect.any(String), notice: "notConfirmed" }]);
    expect(await b.userTexts(bot.threadId)).toEqual([`Count the invoices${HOLD}`, STEER]);
  }, 180_000);

  /** Stop with the steer unanswered, Murage killed while the stopped engine's close is still pending: the steer is a held chip. */
  async function heldAfterRestart(instance: string, steer = STEER) {
    const port = await freshHome();
    server = await bootServer(home, port, [instance], true);
    const { bot, a, stop } = await stopWithUnansweredSteer(server, instance, steer);
    void stop.catch(() => undefined); // the server goes away under it
    await expectHeld(a, bot, instance, 1_000);
    const before = await a.userLines(bot.threadId);
    await waitForExit(server.child, { signal: "SIGKILL" }); // a quit waits for the close, and then there is nothing left to hold
    expect(prompts(instance), "the unanswered steer was sent while the server closed").toBe(1);
    writeFileSync(join(home, `${instance}-gate`), "");
    server = await bootServer(home, port, [instance], false);
    const b = api(server);
    await noSend(instance, 1, 20_000, "the unanswered steer was sent by itself after the restart");
    expect(await b.busy(bot.id)).toBe(false);
    const held = await chips(b, bot.threadId);
    expect(held.map((item) => [item.text, item.state, item.notice, typeof item.stopGen])).toEqual([[steer, "refused", "notConfirmed", "string"]]);
    expect(await b.userTexts(bot.threadId)).toEqual([`Count the invoices${HOLD}`, steer]);
    expect(await b.userLines(bot.threadId)).toEqual(before);
    return { bot, b, port, before, chip: held[0], press: { sendId: held[0].sendId, resend: true, actionId: randomUUID(), stopGen: held[0].stopGen } };
  }

  // MAIN RULING (q1026-typedstop r4, restart while waiting): after a restart the waiting line is kept and shown with a way to send it
  // (the held chip: Send again / Dismiss, carrying the Stop's token), and it is never sent by itself.
  // MAIN (r5): Send again on that chip sends the line exactly once, also on a double press and after a second restart.
  it("a restart while the close is pending keeps the unanswered steer as a held chip; its Send again sends it exactly once, through a double press and a second restart", async () => {
    const { bot, b, port, before, press } = await heldAfterRestart("closeRestart");
    const lines = resentLines(before, press.actionId);
    // the chip's Send again, as the app presses it (same send id, the Stop's token, its action id), pressed twice at once: it runs once
    const [again, double] = await Promise.all([b.send(bot, STEER, press), b.send(bot, STEER, press)]);
    expect(again.status, JSON.stringify(again.body)).toBe(202);
    expect(double.status, JSON.stringify(double.body)).toBeLessThan(300);
    await expect.poll(() => prompts("closeRestart"), { timeout: 20_000 }).toBe(2);
    expect(readFileSync(join(home, "closeRestart-prompt.txt"), "utf8")).toContain(STEER);
    await expect.poll(() => b.busy(bot.id), { timeout: 20_000 }).toBe(false);
    await noSend("closeRestart", 2, 3_000, "Send again sent the line twice");
    expect(await chips(b, bot.threadId)).toEqual([]); // a separate press from a stale view sends nothing
    expect((await b.send(bot, STEER, { ...press, actionId: randomUUID() })).status).toBeLessThan(300);
    await noSend("closeRestart", 2, 5_000, "a second Send again on the same chip sent the line twice");
    expect(await b.userLines(bot.threadId)).toEqual(lines);
    await expectReplacementReceipt(b, bot, lines[1]);
    // a second restart: nothing runs by itself, and the app's retry of the same press (its action id survives) sends nothing
    const c = await restart("closeRestart", port);
    await noSend("closeRestart", 2, 10_000, "the re-sent line was sent again by the second restart");
    expect((await c.send(bot, STEER, press)).status).toBeLessThan(300);
    await noSend("closeRestart", 2, 5_000, "a retried Send again sent the line a second time after the second restart");
    expect((await c.send(bot, STEER, { ...press, actionId: randomUUID() })).status).toBeLessThan(300);
    await noSend("closeRestart", 2, 5_000, "a new Send again on the same chip sent the line again after the second restart");
    expect(await c.busy(bot.id)).toBe(false);
    expect(await c.userLines(bot.threadId)).toEqual(lines);
    await expectReplacementReceipt(c, bot, lines[1]);
  }, 180_000);

  it("Dismiss on the held chip removes it for good: no send, not after a Send again with its token, not after a restart", async () => {
    const { bot, b, port, chip, press } = await heldAfterRestart("closeRestartDismiss");
    const dismissed = await b.request("DELETE", `/api/bots/${bot.id}/queue/${chip.queueId}`);
    expect(dismissed.status, JSON.stringify(dismissed.body)).toBe(200);
    expect(await chips(b, bot.threadId)).toEqual([]);
    await b.send(bot, STEER, press);
    await noSend("closeRestartDismiss", 1, 5_000, "a dismissed line was sent");
    const c = await restart("closeRestartDismiss", port);
    await noSend("closeRestartDismiss", 1, 10_000, "a dismissed line was sent after a restart");
    expect(await chips(c, bot.threadId)).toEqual([]);
  }, 180_000);

  it("a Stop pressed after Send again still wins: the re-sent line's turn ends stopped and nothing runs again", async () => {
    const held = `${STEER}${HOLD}`;
    const { bot, b, press } = await heldAfterRestart("closeRestartStop", held);
    expect((await b.send(bot, held, press)).status).toBe(202);
    await expect.poll(() => prompts("closeRestartStop"), { timeout: 20_000 }).toBe(2);
    await expect.poll(() => b.busy(bot.id), { timeout: 10_000 }).toBe(true);
    const stopsBefore = (await b.messages(bot.threadId)).filter((m) => m.kind === "activity" && m.tool?.name === TURN_STOPPED_NOTE).length;
    expect((await b.send(bot, "Stop!")).status).toBe(202);
    await expect.poll(() => b.busy(bot.id), { timeout: 20_000 }).toBe(false);
    expect((await b.messages(bot.threadId)).filter((m) => m.kind === "activity" && m.tool?.name === TURN_STOPPED_NOTE).length).toBe(stopsBefore + 1);
    await noSend("closeRestartStop", 2, 5_000, "the stopped re-sent line ran again");
  }, 180_000);

  it("a steer explicitly resent after confirmed Stop is never offered or sent again by restart", async () => {
    const port = await freshHome();
    server = await bootServer(home, port, ["closeRestartAnswered"], true);
    const { bot, a, stop } = await stopWithUnansweredSteer(server, "closeRestartAnswered");
    writeFileSync(join(home, "closeRestartAnswered-gate"), "");
    expect((await stop).status).toBe(202);
    const lines = await pressAgain(a, bot, "closeRestartAnswered");
    await expectOneResend(a, bot, "closeRestartAnswered", lines);
    const b = await restart("closeRestartAnswered", port);
    await noSend("closeRestartAnswered", 2, 10_000, "a steer of a stopped turn was sent after the restart");
    expect(await chips(b, bot.threadId)).toEqual([]);
    expect(await b.userLines(bot.threadId)).toEqual(lines);
    await expectReplacementReceipt(b, bot, lines[1]);
  }, 180_000);
});
