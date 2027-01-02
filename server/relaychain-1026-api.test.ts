// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// SOCKET TEST (real server, real HTTP + SSE, fake engines), _small/DESIGN-RELAYCHAIN-1026.md W1..W6: COS hands a task to a lead
// (POST /api/internal/delegate-bot), the lead hands part of it to a specialist (ask-bot past the inline wait, delegate-bot, or a busy
// specialist) and ends its turn with an acknowledgment. COS must receive the lead's REAL answer (its wake turn's reply, after the
// specialist returned), once, never the acknowledgment. Middle state (after the lead's first turn, before the specialist returns): the
// hand-off reads running and COS's thread has no result row. Fake engine: a held turn ends "Fixture turn finished." (the lead's
// acknowledgment); an unheld turn, the lead's wake, replies "hello from fake claude".
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { openSse } from "./testing/sse.ts";
import { withTurnSecrets } from "./testing/fixture-dump.ts";
import { prepareFixtureRecall } from "./testing/recall-ready-fixture.ts";

let fixture: VerificationServer, desktop: Record<string, string>, wakeGate: string;
let sweepRequest = 0;
/** a held lead wake turn (asker-wake.ts askerWakePrompt) for a specialist named "... HELD": W17 and W13 (W13 opens the gate, so W17 runs first) */
const HELD_WAKE = "HELD replied to the task you handed off";
const wakeOf = (specName: string) => `@${specName} replied to the task you handed off`;
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const HOLD = "__fixture_hold_authority__";
const ACK = "Fixture turn finished.";
/** what the fake engine's unheld turn says: the lead's wake turn, after the specialist returned (fake-claude-cli.ts stream reply) */
const WAKE = "hello from fake claude";
const post = async (path: string, body: unknown, headers: Record<string, string> = desktop, method = "POST") => {
  const response = await fetch(`${fixture.info.url}${path}`, { method, headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  return { status: response.status, body: await response.json().catch(() => null) as any };
};
const newBot = async (name: string) => {
  const made = await post("/api/bots", { name, modelSelection: { instanceId: "verification", model: "sonnet" } });
  expect(made.status).toBe(201);
  return made.body.bot as { id: string; threadId: string };
};
type Turn = { pid: number; mcpConfig?: { mcpServers?: Record<string, { env?: Record<string, string> }> } };
const turnFor = async (tag: string, timeout = 40000): Promise<Turn> => {
  for (const started = Date.now(); Date.now() - started < timeout; await sleep(100)) {
    let lines: string[] = [];
    try { lines = readFileSync(fixture.fixtureDumpLogPath, "utf8").split("\n"); } catch { /* not yet */ }
    for (let i = lines.length - 1; i >= 0; i--) if (lines[i].replaceAll("@\u2060", "@").includes(tag)) { const turn = withTurnSecrets(JSON.parse(lines[i]) as Turn); opened.push(turn); return turn; }
  }
  throw new Error(`no turn for ${tag}`);
};
/** every held fake turn a test opened: released after each test, so a witness that fails early leaves no busy bot to the next one */
const opened: Turn[] = [];
const tokenOf = (turn: Turn) => Object.values(turn.mcpConfig?.mcpServers ?? {}).map(server => server.env?.MURAGE_COMMS_TOKEN).find(Boolean)!;
const bearer = (turn: Turn) => ({ authorization: `Bearer ${tokenOf(turn)}` });
const finish = (turn: Turn) => writeFileSync(join(fixture.fixtureFinishGateDir, String(turn.pid)), "finish");
const query = <T,>(sql: string, ...args: string[]) => {
  const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
  try { return db.prepare(sql).all(...args) as T[]; }
  finally { db.close(); }
};
/** The hand-off's result row in the asking conversation (its stable id, handoff-reply.ts handoffReplyId). */
const resultRows = (threadId: string, taskId: string) => query<{ text: string | null; json: string }>("SELECT text, json FROM messages WHERE thread_id = ? AND id = ?", threadId, `dres-${taskId}`);
const rowWords = (row: { text: string | null; json: string }) => `${row.text ?? ""} ${row.json}`;
/** The thread's recall view is built before the turn that must hold memory starts (a turn sent before it starts without recall, and no roster
 * change can refuse it); the wait repeats while the server answers that its view storage is full (c11-refused-resend-api.test.ts). */
const recallReady = async (botId: string, threadId: string) => {
  for (;;) {
    try { return await prepareFixtureRecall(fixture.info.dataDir, botId, threadId); }
    catch (error) { if (!String(error).includes("MEMORY_RECALL_STORAGE_LIMIT")) throw error; await sleep(100); }
  }
};
const TICKET_REASON = "the wait for the reply ended and its ticket could not be written";
/** C08: a fixture-DB trigger refusing only the ask ticket row from `sourceThreadId` to `toBotId`; returns its removal. */
const refuseAskTicket = (sourceThreadId: string, toBotId: string) => {
  const quoted = (value: string) => `'${value.replaceAll("'", "''")}'`;
  const run = (sql: string) => {
    const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"));
    try { db.exec("PRAGMA busy_timeout = 10000"); db.exec(sql); }
    finally { db.close(); }
  };
  run(`CREATE TRIGGER fixture_c08_refuse_ask_ticket BEFORE INSERT ON pending_delegations
    WHEN NEW.source_thread_id = ${quoted(sourceThreadId)} AND NEW.to_bot_id = ${quoted(toBotId)} AND NEW.phase = 'started'
    BEGIN SELECT RAISE(ABORT, 'fixture C08: this ask ticket row is refused'); END`);
  return () => run("DROP TRIGGER IF EXISTS fixture_c08_refuse_ask_ticket");
};
/** C08: the could-not-start details lines (reason + Diagnostic ID) in one chat. */
const detailsIn = async (threadId: string) => {
  const res = await post(`/api/threads/${threadId}/messages?limit=200`, undefined, desktop, "GET");
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return ((res.body?.messages ?? []) as { tool?: { errorDetails?: string } }[])
    .map(row => String(row.tool?.errorDetails ?? "")).filter(details => details.includes("Diagnostic ID: "));
};
const handoffRunning = (taskId: string) => query<{ id: string }>("SELECT id FROM pending_delegations WHERE id = ?", taskId).length === 1;
type Frame = { kind: string; notification?: { kind: string; botId: string; threadId: string; body?: string; deliveryId?: string } };

async function runWakeSweep() {
  const request = String(++sweepRequest);
  const receipt = join(fixture.info.dataDir, "wake-sweep-done");
  writeFileSync(join(fixture.info.dataDir, "wake-sweep-request"), request);
  await expect.poll(() => existsSync(receipt) && readFileSync(receipt, "utf8"), { timeout: 32000, interval: 50 }).toBe(request);
}

// Keep the normal sweep and let a held turn request that same guarded pass immediately.
const sweepSchedule = `
  let lastRequest = "";
  const sweep = guardedWriter("parked-delegations", () => {
    const request = globalThis.relayWakeSweepFixture.request();
    retryParkedDelegations();
    if (request && request !== lastRequest) {
      globalThis.relayWakeSweepFixture.receipt(request);
      lastRequest = request;
    }
  });
  setInterval(sweep, PARKED_DELEGATION_SWEEP_MS).unref?.();
  setInterval(() => {
    if (globalThis.relayWakeSweepFixture.request() !== lastRequest) void sweep();
  }, 25).unref?.();
`;

beforeAll(async () => {
  // W1: the specialist answers after the inline wait (5 s is the floor, server/index.ts ASK_BOT_TIMEOUT_MS)
  // W17/W13: the lead's wake turn for a "Spec W1x HELD" stays open until the gate file exists (fake-claude-cli.ts FAKE_CLAUDE_HOLD_MARKER, matched anywhere in the prompt)
  wakeGate = join(mkdtempSync(join(tmpdir(), "relaychain-w13-")), "release");
  // W20: the recall view of the lead's thread is built on request (recall-ready-preload.mjs, the c11-refused-resend fixture rule), so its wake turn
  // holds memory and the owner's roster change over HTTP refuses it (the memory ledger's refusal of a running, accepted turn)
  fixture = await launchVerificationServer(process.env, undefined, { dumpLog: true, env: { FAKE_CLAUDE_HOLD_MARKER: HELD_WAKE, FAKE_CLAUDE_HOLD_GATE: wakeGate }, instrumentationSource: `
    process.env.MURAGE_ASK_BOT_TIMEOUT_MS = "5000";
    await import(${JSON.stringify(new URL("./testing/recall-ready-preload.mjs", import.meta.url).href)});
    // W22: the hand-back engine (an id handed back, the prompt written later behind the submission fence; memory-late-submission-api.test.ts).
    // Each turn waits at its own gate; a tool step runs before the late write, so a refusal there is carded, never rebuilt (TOOL_FIRST)
    // and the adapter confirms each turn's close after its terminal event (TEARDOWN, as the real engines do): the refused turn's ticket is
    // decided at that close, after its terminal event was folded
    const fs = await import("node:fs"), path = await import("node:path");
    const { registerHooks } = await import("node:module");
    const sweepTimer = 'setInterval(guardedWriter("parked-delegations", retryParkedDelegations), PARKED_DELEGATION_SWEEP_MS).unref?.();';
    const requestPath = path.join(process.env.MURAGE_DATA_DIR, "wake-sweep-request");
    const receiptPath = path.join(process.env.MURAGE_DATA_DIR, "wake-sweep-done");
    globalThis.relayWakeSweepFixture = {
      request: () => fs.existsSync(requestPath) ? fs.readFileSync(requestPath, "utf8") : "",
      receipt: request => fs.writeFileSync(receiptPath, request),
    };
    registerHooks({ load(url, context, next) {
      const loaded = next(url, context);
      if (url !== ${JSON.stringify(new URL("./index.ts", import.meta.url).href)}) return loaded;
      const source = String(loaded.source);
      if (!source.includes(sweepTimer)) throw new Error("Missing parked-delegation sweep timer");
      return { ...loaded, source: source.replace(sweepTimer, ${JSON.stringify(sweepSchedule)}) };
    } });
    const { BUILT_IN_DRIVERS } = await import(${JSON.stringify(new URL("./drivers/builtIn.ts", import.meta.url).href)});
    const { makeLateTerminalDriver } = await import(${JSON.stringify(new URL("./testing/fake-late-terminal-driver.ts", import.meta.url).href)});
    BUILT_IN_DRIVERS.push(makeLateTerminalDriver());
    const file = path.join(process.env.MURAGE_DATA_DIR, "config.json"), cfg = JSON.parse(fs.readFileSync(file, "utf8"));
    cfg.instances.relayhandback = { driver: "fakeLateTerminal", environment: { FAKE_LATE_HANDBACK: "1", FAKE_LATE_GATE_EACH: "1", FAKE_LATE_TOOL_FIRST: "1", FAKE_LATE_TEARDOWN: "1",
      FAKE_LATE_SESSION_GATE: path.join(process.env.MURAGE_DATA_DIR, "w22-gate"), FAKE_LATE_AGENTS_ENV: path.join(process.env.MURAGE_DATA_DIR, "w22-agents-env.json") } };
    // W24: the same engine with no tool step before its late write, so a refusal there is rebuilt (its own gate, taken per turn)
    cfg.instances.relayrebuild = { driver: "fakeLateTerminal", environment: { FAKE_LATE_FENCED_WRITES: "1", FAKE_LATE_HANDBACK: "1", FAKE_LATE_GATE_EACH: "1",
      FAKE_LATE_SESSION_GATE: path.join(process.env.MURAGE_DATA_DIR, "w24-gate"), FAKE_LATE_AGENTS_ENV: path.join(process.env.MURAGE_DATA_DIR, "w24-agents-env.json") } };
    // W21: the same engine whose stopped turn reports its end only when the test says so (its terminal gate: the close of a real engine's process)
    cfg.instances.relaystale = { driver: "fakeLateTerminal", environment: { FAKE_LATE_HANDBACK: "1", FAKE_LATE_GATE_EACH: "1", FAKE_LATE_TERMINAL_GATE: path.join(process.env.MURAGE_DATA_DIR, "w21-term"),
      FAKE_LATE_SESSION_GATE: path.join(process.env.MURAGE_DATA_DIR, "w21-gate"), FAKE_LATE_AGENTS_ENV: path.join(process.env.MURAGE_DATA_DIR, "w21-agents-env.json") } };
    fs.writeFileSync(file, JSON.stringify(cfg));
  ` });
  const secret = (await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string }).secret;
  desktop = { "x-murage-surface": "desktop", "x-murage-surface-secret": secret };
}, 90000);
afterEach(async () => { for (const turn of opened.splice(0)) { try { finish(turn); } catch { /* already gone */ } } await sleep(500); });
afterAll(async () => { await fixture?.close(); });

/** COS -> Lead (delegate-bot); the lead's first turn is running. */
async function chainToLead(tag: string, specName = `Spec ${tag}`) {
  const cos = await newBot(`COS ${tag}`), lead = await newBot(`Lead ${tag}`), spec = await newBot(specName);
  expect((await post(`/api/bots/${cos.id}/messages`, { text: `${tag}_COS ${HOLD}` })).status).toBeLessThan(300);
  const cosTurn = await turnFor(`${tag}_COS`);
  const handed = await post("/api/internal/delegate-bot", { fromBotId: cos.id, fromThreadId: cos.threadId, toBotId: lead.id, message: `Find out. ${tag}_LEAD ${HOLD}` }, bearer(cosTurn));
  expect(handed.status, JSON.stringify(handed.body)).toBe(200);
  const taskId = handed.body.taskId as string;
  expect(taskId).toBeTruthy();
  finish(cosTurn);
  const leadTurn = await turnFor(`${tag}_LEAD`);
  return { cos, lead, spec, taskId, leadTurn };
}
/** After the lead's acknowledgment and before the specialist returns: the hand-off is running and COS has no result row (base: the ack). */
async function expectMiddle(cosThread: string, taskId: string) {
  await sleep(2500);
  expect(resultRows(cosThread, taskId).map(rowWords), "COS already got a result while the lead still waits on its specialist").toEqual([]);
  expect(handoffRunning(taskId), "the hand-off no longer reads running").toBe(true);
}
/** End state: exactly ONE result row in COS's thread, holding the lead's wake-turn answer, never the acknowledgment. */
async function expectAnswered(cosThread: string, taskId: string) {
  await expect.poll(() => resultRows(cosThread, taskId).length, { timeout: 30000, interval: 250 }).toBe(1);
  const words = rowWords(resultRows(cosThread, taskId)[0]!);
  expect(words, words).toContain(WAKE);
  expect(words, words).not.toContain(ACK);
  await sleep(1500);
  expect(resultRows(cosThread, taskId)).toHaveLength(1);
}

describe.skipIf(process.platform === "win32")("a delegated answer goes back up the chain (DESIGN-RELAYCHAIN-1026)", () => {
  it("W1 slow ask: the specialist answers after the inline wait; COS gets the lead's real answer once", async () => {
    const { cos, lead, spec, taskId, leadTurn } = await chainToLead("W1");
    const asking = post("/api/internal/ask-bot", { fromBotId: lead.id, fromThreadId: lead.threadId, toBotId: spec.id, message: `Look. W1_SPEC ${HOLD}` }, bearer(leadTurn));
    const specTurn = await turnFor("W1_SPEC");
    const asked = await asking;
    expect(asked.status, JSON.stringify(asked.body)).toBe(200);
    expect(asked.body?.timeout, JSON.stringify(asked.body)).toBe(true);
    finish(leadTurn);
    await expectMiddle(cos.threadId, taskId);
    finish(specTurn);
    await expectAnswered(cos.threadId, taskId);
  }, 150000);

  it("W2 delegate_bot: COS gets the lead's real answer once", async () => {
    const { cos, lead, spec, taskId, leadTurn } = await chainToLead("W2");
    const sub = await post("/api/internal/delegate-bot", { fromBotId: lead.id, fromThreadId: lead.threadId, toBotId: spec.id, message: `Look. W2_SPEC ${HOLD}` }, bearer(leadTurn));
    expect(sub.status, JSON.stringify(sub.body)).toBe(200);
    finish(leadTurn);
    const specTurn = await turnFor("W2_SPEC");
    await expectMiddle(cos.threadId, taskId);
    finish(specTurn);
    await expectAnswered(cos.threadId, taskId);
  }, 150000);

  it("W2c control: an ask the lead already had out before COS's task does not hold COS's hand-off; COS gets the lead's answer at its turn end", async () => {
    const cos = await newBot("COS W2c"), lead = await newBot("Lead W2c"), other = await newBot("Other W2c");
    // the owner's own earlier turn on the lead hands something to another bot, still out when COS's task arrives
    expect((await post(`/api/bots/${lead.id}/messages`, { text: `W2c_OWNER ${HOLD}` })).status).toBeLessThan(300);
    const ownerTurn = await turnFor("W2c_OWNER");
    const earlier = await post("/api/internal/delegate-bot", { fromBotId: lead.id, fromThreadId: lead.threadId, toBotId: other.id, message: `Earlier. W2c_OTHER ${HOLD}` }, bearer(ownerTurn));
    expect(earlier.status, JSON.stringify(earlier.body)).toBe(200);
    finish(ownerTurn);
    await turnFor("W2c_OTHER");
    expect((await post(`/api/bots/${cos.id}/messages`, { text: `W2c_COS ${HOLD}` })).status).toBeLessThan(300);
    const cosTurn = await turnFor("W2c_COS");
    const handed = await post("/api/internal/delegate-bot", { fromBotId: cos.id, fromThreadId: cos.threadId, toBotId: lead.id, message: `Answer now. W2c_LEAD ${HOLD}` }, bearer(cosTurn));
    expect(handed.status, JSON.stringify(handed.body)).toBe(200);
    finish(cosTurn);
    const leadTurn = await turnFor("W2c_LEAD");
    finish(leadTurn);
    await expect.poll(() => resultRows(cos.threadId, handed.body.taskId).length, { timeout: 15000, interval: 250 }).toBe(1);
    expect(rowWords(resultRows(cos.threadId, handed.body.taskId)[0]!)).toContain(ACK);
  }, 150000);

  it("W3 busy specialist (queued ask): COS gets the lead's real answer once", async () => {
    const { cos, lead, spec, taskId, leadTurn } = await chainToLead("W3");
    expect((await post(`/api/bots/${spec.id}/messages`, { text: `W3_BUSY ${HOLD}` })).status).toBeLessThan(300);
    const busyTurn = await turnFor("W3_BUSY");
    const asked = await post("/api/internal/ask-bot", { fromBotId: lead.id, fromThreadId: lead.threadId, toBotId: spec.id, message: `Look. W3_SPEC ${HOLD}` }, bearer(leadTurn));
    expect(asked.status, JSON.stringify(asked.body)).toBe(200);
    finish(leadTurn);
    await expectMiddle(cos.threadId, taskId);
    finish(busyTurn);
    const specTurn = await turnFor("W3_SPEC");
    finish(specTurn);
    await expectAnswered(cos.threadId, taskId);
  }, 150000);

  it("W4 control, fast ask: the answer comes inside the wait, nothing is held, COS gets the lead's reply at its turn end", async () => {
    const { cos, lead, spec, taskId, leadTurn } = await chainToLead("W4");
    const asked = await post("/api/internal/ask-bot", { fromBotId: lead.id, fromThreadId: lead.threadId, toBotId: spec.id, message: "Quick. W4_SPEC" }, bearer(leadTurn));
    expect(asked.status, JSON.stringify(asked.body)).toBe(200);
    expect(asked.body?.timeout).toBeFalsy();
    finish(leadTurn);
    await expect.poll(() => resultRows(cos.threadId, taskId).length, { timeout: 20000, interval: 250 }).toBe(1);
    expect(rowWords(resultRows(cos.threadId, taskId)[0]!)).toContain(ACK);
  }, 150000);

  it("W5 the owner stops the specialist: COS gets the failed line within one sweep, never the acknowledgment as done", async () => {
    const { cos, lead, spec, taskId, leadTurn } = await chainToLead("W5");
    const sub = await post("/api/internal/delegate-bot", { fromBotId: lead.id, fromThreadId: lead.threadId, toBotId: spec.id, message: `Look. W5_SPEC ${HOLD}` }, bearer(leadTurn));
    expect(sub.status, JSON.stringify(sub.body)).toBe(200);
    finish(leadTurn);
    await turnFor("W5_SPEC");
    await expectMiddle(cos.threadId, taskId);
    // the owner's Stop in the specialist's conversation (its running hand-off turn)
    const stopped = await post(`/api/bots/${spec.id}/interrupt`, { threadId: spec.threadId });
    expect(stopped.status, JSON.stringify(stopped.body)).toBe(200);
    await expect.poll(() => resultRows(cos.threadId, taskId).length, { timeout: 45000, interval: 500 }).toBe(1);
    const words = rowWords(resultRows(cos.threadId, taskId)[0]!);
    expect(words, words).not.toContain(ACK);
    expect(words, words).toContain("did not finish");
    expect(handoffRunning(taskId)).toBe(false);
    expect(query<{ status: string }>("SELECT json_extract(json, '$.status') AS status FROM messages WHERE thread_id = ? AND id = ?", cos.threadId, `dres-${taskId}`)[0]?.status ?? "failed").not.toBe("done");
  }, 150000);

  for (const [name, stopBody] of [["W8a conversation Stop", (lead: { threadId: string }) => ({ threadId: lead.threadId })], ["W8b Stop everything", () => ({ all: true })]] as const) {
    it(`${name} on the held lead: COS gets the stopped line, never the acknowledgment, and nothing after the specialist returns`, async () => {
      const tag = name.slice(0, 3);
      const { cos, lead, spec, taskId, leadTurn } = await chainToLead(tag);
      const sub = await post("/api/internal/delegate-bot", { fromBotId: lead.id, fromThreadId: lead.threadId, toBotId: spec.id, message: `Look. ${tag}_SPEC ${HOLD}` }, bearer(leadTurn));
      expect(sub.status, JSON.stringify(sub.body)).toBe(200);
      finish(leadTurn);
      const specTurn = await turnFor(`${tag}_SPEC`);
      await expectMiddle(cos.threadId, taskId);
      const stopped = await post(`/api/bots/${lead.id}/interrupt`, stopBody(lead));
      expect(stopped.status, JSON.stringify(stopped.body)).toBe(200);
      await expect.poll(() => resultRows(cos.threadId, taskId).length, { timeout: 10000, interval: 250 }).toBe(1);
      const words = rowWords(resultRows(cos.threadId, taskId)[0]!);
      expect(words, words).toContain("was stopped before it finished");
      expect(words, words).not.toContain(ACK);
      expect(handoffRunning(taskId)).toBe(false);
      finish(specTurn);
      await sleep(4000);
      expect(resultRows(cos.threadId, taskId)).toHaveLength(1);
      expect(rowWords(resultRows(cos.threadId, taskId)[0]!)).not.toContain(WAKE);
    }, 150000);
  }

  it("W12 COS uses ask_bot and the lead acknowledges inside the inline wait: COS reads still working, then gets the lead's real answer once", async () => {
    const cos = await newBot("COS W12"), lead = await newBot("Lead W12"), spec = await newBot("Spec W12");
    expect((await post(`/api/bots/${cos.id}/messages`, { text: `W12_COS ${HOLD}` })).status).toBeLessThan(300);
    const cosTurn = await turnFor("W12_COS");
    const askedAt = Date.now();
    const asking = post("/api/internal/ask-bot", { fromBotId: cos.id, fromThreadId: cos.threadId, toBotId: lead.id, message: `Find out. W12_LEAD ${HOLD}` }, bearer(cosTurn));
    const leadTurn = await turnFor("W12_LEAD");
    const sub = await post("/api/internal/delegate-bot", { fromBotId: lead.id, fromThreadId: lead.threadId, toBotId: spec.id, message: `Look. W12_SPEC ${HOLD}` }, bearer(leadTurn));
    expect(sub.status, JSON.stringify(sub.body)).toBe(200);
    finish(leadTurn);
    const asked = await asking;
    // the lead ended INSIDE the inline wait (5 s): this is the T0 path, not the timer's ticket
    expect(Date.now() - askedAt, "the ask outlived the inline wait: not the in-wait path").toBeLessThan(4500);
    expect(asked.status, JSON.stringify(asked.body)).toBe(200);
    expect(asked.body?.timeout, `COS read the lead's acknowledgment as the answer: ${JSON.stringify(asked.body)}`).toBe(true);
    const taskId = asked.body.taskId as string;
    finish(cosTurn);
    const specTurn = await turnFor("W12_SPEC");
    await expectMiddle(cos.threadId, taskId);
    finish(specTurn);
    await expectAnswered(cos.threadId, taskId);
  }, 150000);

  // C08: the real ask ticket insert is refused. T0 is W12's in-wait path (index.ts convertsToHeld); timer is the control.
  for (const path of ["T0", "timer"] as const) {
    it(`C08-${path}${path === "timer" ? " control" : ""} the ask's ticket could not be written: COS and the lead carry the same reason and Diagnostic ID, and COS reads no success`, async () => {
      const tag = `C08${path}`;
      const cos = await newBot(`COS ${tag}`), lead = await newBot(`Lead ${tag}`), spec = path === "T0" ? await newBot(`Spec ${tag}`) : undefined;
      expect((await post(`/api/bots/${cos.id}/messages`, { text: `${tag}_COS ${HOLD}` })).status).toBeLessThan(300);
      const cosTurn = await turnFor(`${tag}_COS`);
      const dropTrigger = refuseAskTicket(cos.threadId, lead.id);
      try {
        const askedAt = Date.now();
        const asking = post("/api/internal/ask-bot", { fromBotId: cos.id, fromThreadId: cos.threadId, toBotId: lead.id, message: `Find out. ${tag}_LEAD ${HOLD}` }, bearer(cosTurn));
        const leadTurn = await turnFor(`${tag}_LEAD`);
        if (path === "T0") {
          const sub = await post("/api/internal/delegate-bot", { fromBotId: lead.id, fromThreadId: lead.threadId, toBotId: spec!.id, message: `Look. ${tag}_SPEC ${HOLD}` }, bearer(leadTurn));
          expect(sub.status, JSON.stringify(sub.body)).toBe(200);
          finish(leadTurn);
        }
        const asked = await asking;
        if (path === "T0") expect(Date.now() - askedAt, "the ask outlived the inline wait: not the in-wait path").toBeLessThan(4500);
        else expect(Date.now() - askedAt, "the ask ended before the wait's timer").toBeGreaterThanOrEqual(4500);
        expect(asked.status, JSON.stringify(asked.body)).toBe(200);
        expect(asked.body?.timeout, JSON.stringify(asked.body)).toBeFalsy();
        expect(asked.body?.taskId, JSON.stringify(asked.body)).toBeUndefined();
        expect(String(asked.body?.text ?? ""), JSON.stringify(asked.body)).not.toContain(ACK);
        expect(query("SELECT id FROM pending_delegations WHERE source_thread_id = ? AND to_bot_id = ?", cos.threadId, lead.id), "a ticket row was written").toEqual([]);
        // both rows are written before the /ask-bot response (handoff-boundary.ts writeActivityRow, index.ts couldNotStart)
        const asker = await detailsIn(cos.threadId);
        expect(asker, "COS's chat has one could-not-start line").toHaveLength(1);
        expect(asker[0], "COS's chat names why the ask ended").toContain(TICKET_REASON);
        expect(asker[0], "COS's chat carries a Diagnostic ID").toMatch(/Diagnostic ID: [\w-]+/);
        expect(await detailsIn(lead.threadId), "the lead's chat holds the same reason under the same Diagnostic ID").toEqual(asker);
        finish(cosTurn);
        if (path === "T0") await turnFor(`${tag}_SPEC`);
      } finally { dropTrigger(); }
    }, 150000);
  }

  it("W12b after the inline conversion another bot hands the lead a task: COS's hand-off is held, not overwritten, and still ends with one row, never the acknowledgment", async () => {
    const cos = await newBot("COS W12b"), cos2 = await newBot("Other W12b"), lead = await newBot("Lead W12b"), spec = await newBot("Spec W12b");
    expect((await post(`/api/bots/${cos.id}/messages`, { text: `W12b_COS ${HOLD}` })).status).toBeLessThan(300);
    const cosTurn = await turnFor("W12b_COS");
    const asking = post("/api/internal/ask-bot", { fromBotId: cos.id, fromThreadId: cos.threadId, toBotId: lead.id, message: `Find out. W12b_LEAD ${HOLD}` }, bearer(cosTurn));
    const leadTurn = await turnFor("W12b_LEAD");
    const sub = await post("/api/internal/delegate-bot", { fromBotId: lead.id, fromThreadId: lead.threadId, toBotId: spec.id, message: `Look. W12b_SPEC ${HOLD}` }, bearer(leadTurn));
    expect(sub.status, JSON.stringify(sub.body)).toBe(200);
    finish(leadTurn);
    const asked = await asking;
    expect(asked.body?.timeout, `COS read the lead's acknowledgment as the answer: ${JSON.stringify(asked.body)}`).toBe(true);
    const taskId = asked.body.taskId as string;
    finish(cosTurn);
    const specTurn = await turnFor("W12b_SPEC");
    // a second bot hands the lead its own task while COS's waits on the specialist (design T1/W14: the lead's watch slot is free)
    expect((await post(`/api/bots/${cos2.id}/messages`, { text: `W12b_OTHER ${HOLD}` })).status).toBeLessThan(300);
    const otherTurn = await turnFor("W12b_OTHER");
    const handed = await post("/api/internal/delegate-bot", { fromBotId: cos2.id, fromThreadId: cos2.threadId, toBotId: lead.id, message: `Also. W12b_LEAD2 ${HOLD}` }, bearer(otherTurn));
    expect(handed.status, JSON.stringify(handed.body)).toBe(200);
    finish(otherTurn);
    finish(await turnFor("W12b_LEAD2"));
    await expect.poll(() => resultRows(cos2.threadId, handed.body.taskId).length, { timeout: 20000, interval: 250 }).toBe(1);
    expect(resultRows(cos.threadId, taskId).map(rowWords), "COS's hand-off ended with the other bot's task").toEqual([]);
    finish(specTurn);
    // COS's hand-off is not lost: it ends once, never as the acknowledgment (an interleaved hand-off message fails the lineage gate: a truthful
    // failed line, MAIN-RULING :17899 (5) on QUESTION :17883)
    await expect.poll(() => resultRows(cos.threadId, taskId).length, { timeout: 45000, interval: 250 }).toBe(1);
    expect(rowWords(resultRows(cos.threadId, taskId)[0]!)).not.toContain(ACK);
    expect(handoffRunning(taskId)).toBe(false);
  }, 150000);

  it("W17 the owner re-saves the engine while the bound wake turn is working: COS gets the engine-changed failed line once, never the acknowledgment", async () => {
    // SITES index.ts reloadScopedProviders retirement (finalizeDelegationWatch with run.generation): the bound hand-off ends with its retired wake turn
    const { cos, lead, spec, taskId, leadTurn } = await chainToLead("W17", "Spec W17 HELD");
    const sub = await post("/api/internal/delegate-bot", { fromBotId: lead.id, fromThreadId: lead.threadId, toBotId: spec.id, message: `Look. W17_SPEC ${HOLD}` }, bearer(leadTurn));
    expect(sub.status, JSON.stringify(sub.body)).toBe(200);
    finish(leadTurn);
    const specTurn = await turnFor("W17_SPEC");
    await expectMiddle(cos.threadId, taskId);
    finish(specTurn);
    await turnFor(wakeOf("Spec W17 HELD")); // the lead's wake turn is running, bound to COS's hand-off (held open, never released here)
    // the owner re-saves the engine (same cli): Settings reloads that engine and retires its running turns (PATCH /api/instances/:id, scoped reload)
    const cli = (JSON.parse(readFileSync(join(fixture.info.dataDir, "config.json"), "utf8")) as { instances: Record<string, { config: { cli: string } }> }).instances.verification.config.cli;
    const changed = await post("/api/instances/verification", { cli }, desktop, "PATCH");
    expect(changed.status, JSON.stringify(changed.body)).toBe(200);
    await expect.poll(() => resultRows(cos.threadId, taskId).length, { timeout: 45000, interval: 250 }).toBe(1);
    const words = rowWords(resultRows(cos.threadId, taskId)[0]!);
    expect(words, words).toContain("did not finish: Delegated turn did not finish: its engine was turned off or changed");
    expect(words, words).not.toContain(ACK);
    expect(handoffRunning(taskId)).toBe(false);
    await sleep(1500);
    expect(resultRows(cos.threadId, taskId)).toHaveLength(1);
  }, 150000);

  it("W20 the memory ledger refuses the bound wake turn's submission: COS gets the refusal failed line once, never the acknowledgment", async () => {
    // SITES index.ts ledger lease settle (the accepted, running wake turn's lease is refused): the bound hand-off ends with that turn. Not endRefusedWatch:
    // this refusal leaves no owed late ticket (mutating endRefusedWatch survives W20). The refusal is real: an owner roster write over HTTP, then the
    // wake turn's own next release over HTTP meets the retained fence (no instrumentation)
    const { cos, lead, spec, taskId, leadTurn } = await chainToLead("W20", "Spec W20 HELD");
    const sub = await post("/api/internal/delegate-bot", { fromBotId: lead.id, fromThreadId: lead.threadId, toBotId: spec.id, message: `Look. W20_SPEC ${HOLD}` }, bearer(leadTurn));
    expect(sub.status, JSON.stringify(sub.body)).toBe(200);
    finish(leadTurn);
    const specTurn = await turnFor("W20_SPEC");
    await expectMiddle(cos.threadId, taskId);
    await recallReady(lead.id, lead.threadId); // the wake turn starts with recall, so it holds memory the roster write revokes
    finish(specTurn);
    const wakeTurn = await turnFor(wakeOf("Spec W20 HELD")); // the lead's wake turn is running, bound to COS's hand-off (held open, never released here)
    // the owner moves the lead to another section (PATCH /api/bots/:id): a revocation-relevant roster write, so the running wake turn's memory is refused
    const moved = await post(`/api/bots/${lead.id}`, { section: "Moved while the wake works" }, desktop, "PATCH");
    expect(moved.status, JSON.stringify(moved.body)).toBe(200);
    // the wake turn releases its own request after the move (it hands a teammate a task over the comms route): the retained fence rechecks the live
    // ledger at that release (memory/send-fence.ts) and refuses the turn
    const spec2 = await newBot("Spec2 W20");
    const again = await post("/api/internal/delegate-bot", { fromBotId: lead.id, fromThreadId: lead.threadId, toBotId: spec2.id, message: `Look again. W20_SPEC2 ${HOLD}` }, bearer(wakeTurn));
    expect(again.status, "the refused turn's own hand-off went out").not.toBe(200);
    await expect.poll(() => resultRows(cos.threadId, taskId).length, { timeout: 45000, interval: 250 }).toBe(1);
    const words = rowWords(resultRows(cos.threadId, taskId)[0]!);
    // the refusal's own failure (delegated_turn_failed, submission_refused -> "other"), not the plain abandoned line, a stall or an engine change
    expect(words, words).toContain("Delegated turn did not finish: it did not say why");
    expect(words, words).not.toContain(ACK);
    expect(words, words).not.toContain(WAKE);
    expect(handoffRunning(taskId)).toBe(false);
    await sleep(1500);
    expect(resultRows(cos.threadId, taskId)).toHaveLength(1);
  }, 150000);

  it("W13 a sweep runs while the bound wake turn is still working: nothing is finalized until that turn ends with the lead's real answer", async () => {
    const { cos, lead, spec, taskId, leadTurn } = await chainToLead("W13", "Spec W13 HELD");
    const sub = await post("/api/internal/delegate-bot", { fromBotId: lead.id, fromThreadId: lead.threadId, toBotId: spec.id, message: `Look. W13_SPEC ${HOLD}` }, bearer(leadTurn));
    expect(sub.status, JSON.stringify(sub.body)).toBe(200);
    finish(leadTurn);
    const specTurn = await turnFor("W13_SPEC");
    await expectMiddle(cos.threadId, taskId);
    finish(specTurn);
    await turnFor(wakeOf("Spec W13 HELD")); // the lead's wake turn is running (held open by the gate)
    await runWakeSweep();
    expect(resultRows(cos.threadId, taskId).map(rowWords), "the sweep settled the hand-off while its bound wake turn was still working").toEqual([]);
    expect(handoffRunning(taskId), "the hand-off no longer reads running while its bound wake turn works").toBe(true);
    writeFileSync(wakeGate, "go");
    await expectAnswered(cos.threadId, taskId);
  }, 150000);

  it("W6 the hand-off notice for COS's thread carries the lead's real answer text", async () => {
    const { cos, lead, spec, taskId, leadTurn } = await chainToLead("W6");
    const stream = await openSse(`${fixture.info.url}/api/events`, desktop);
    const unsigned = await openSse(`${fixture.info.url}/api/events`);
    try {
      await Promise.all([stream.until(frame => frame.kind === "hello"), unsigned.until(frame => frame.kind === "hello")]);
      const sub = await post("/api/internal/delegate-bot", { fromBotId: lead.id, fromThreadId: lead.threadId, toBotId: spec.id, message: `Look. W6_SPEC ${HOLD}` }, bearer(leadTurn));
      expect(sub.status, JSON.stringify(sub.body)).toBe(200);
      finish(leadTurn);
      const specTurn = await turnFor("W6_SPEC");
      await expectMiddle(cos.threadId, taskId);
      const handoffNotice = (frame: Frame) => frame.kind === "notify" && frame.notification?.threadId === cos.threadId && frame.notification.deliveryId === `delegation:dres-${taskId}`;
      finish(specTurn);
      await expect(stream.until(handoffNotice, 30000)).resolves.toMatchObject({
        notification: { body: expect.stringContaining(WAKE) },
      });
      expect(resultRows(cos.threadId, taskId)).toHaveLength(1);
      // The later roster frame drains both streams past the signed notice.
      const marker = await newBot("W6 stream marker");
      const isMarker = (frame: { kind: string; bot?: { id: string } }) => frame.kind === "bot" && frame.bot?.id === marker.id;
      await Promise.all([stream.until(isMarker), unsigned.until(isMarker)]);
      expect((unsigned.frames as Frame[]).filter(handoffNotice)).toHaveLength(0);
    } finally { unsigned.close(); stream.close(); }
  }, 150000);

  it("W18 two hand-offs held on one lead at once, both specialists return: each COS gets exactly one row, never the acknowledgment", async () => {
    // several held hand-offs on one lead, each ended by the wake that carries its own reply (the replies come back on separate wakes, so this does
    // not reach two hand-offs bound to ONE wake: that branch has no witness yet)
    const first = await chainToLead("W18");
    const sub1 = await post("/api/internal/delegate-bot", { fromBotId: first.lead.id, fromThreadId: first.lead.threadId, toBotId: first.spec.id, message: `Look. W18_SPEC ${HOLD}` }, bearer(first.leadTurn));
    expect(sub1.status, JSON.stringify(sub1.body)).toBe(200);
    finish(first.leadTurn);
    const spec1Turn = await turnFor("W18_SPEC");
    await expectMiddle(first.cos.threadId, first.taskId);
    // a second bot hands the same lead a task; the lead asks a second specialist and acknowledges (both hand-offs now held)
    const cos2 = await newBot("Other W18"), spec2 = await newBot("Spec2 W18");
    expect((await post(`/api/bots/${cos2.id}/messages`, { text: `W18_OTHER ${HOLD}` })).status).toBeLessThan(300);
    const otherTurn = await turnFor("W18_OTHER");
    const handed = await post("/api/internal/delegate-bot", { fromBotId: cos2.id, fromThreadId: cos2.threadId, toBotId: first.lead.id, message: `Also. W18_LEAD2 ${HOLD}` }, bearer(otherTurn));
    expect(handed.status, JSON.stringify(handed.body)).toBe(200);
    const task2 = handed.body.taskId as string;
    finish(otherTurn);
    const lead2Turn = await turnFor("W18_LEAD2");
    const sub2 = await post("/api/internal/delegate-bot", { fromBotId: first.lead.id, fromThreadId: first.lead.threadId, toBotId: spec2.id, message: `Look too. W18_SPEC2 ${HOLD}` }, bearer(lead2Turn));
    expect(sub2.status, JSON.stringify(sub2.body)).toBe(200);
    finish(lead2Turn);
    const spec2Turn = await turnFor("W18_SPEC2");
    await expectMiddle(cos2.threadId, task2);
    expect(handoffRunning(first.taskId)).toBe(true);
    // both specialists return; the lead's wake turns carry their replies
    finish(spec1Turn); finish(spec2Turn);
    await expect.poll(() => [resultRows(first.cos.threadId, first.taskId).length, resultRows(cos2.threadId, task2).length], { timeout: 45000, interval: 250 }).toEqual([1, 1]);
    for (const [thread, task] of [[first.cos.threadId, first.taskId], [cos2.threadId, task2]] as const) {
      expect(rowWords(resultRows(thread, task)[0]!)).not.toContain(ACK);
      expect(handoffRunning(task)).toBe(false);
    }
    await sleep(1500);
    expect([resultRows(first.cos.threadId, first.taskId).length, resultRows(cos2.threadId, task2).length]).toEqual([1, 1]);
  }, 150000);

  it("W18b both specialists return while the lead works on a second hand-off: ONE wake carries both replies and ends both held hand-offs, each once", async () => {
    // SITES index.ts finalizeDelegationWatch bound branch, several hand-offs bound to ONE wake (`for (const held of bound)`): replies that land while the
    // lead is busy join one owed record when asked under the same authority (asker-wake.ts deliver, sameAuthority: one coordination root, so ONE COS
    // turn hands the lead both tasks), and the wake that carries it binds every held hand-off waiting on either (bindHeldHandoffs)
    const cos = await newBot("COS W18b"), lead = await newBot("Lead W18b"), spec1 = await newBot("Spec W18b"), spec2 = await newBot("Spec2 W18b");
    expect((await post(`/api/bots/${cos.id}/messages`, { text: `W18b_COS ${HOLD}` })).status).toBeLessThan(300);
    const cosTurn = await turnFor("W18b_COS");
    const handOff = async (message: string) => {
      const handed = await post("/api/internal/delegate-bot", { fromBotId: cos.id, fromThreadId: cos.threadId, toBotId: lead.id, message }, bearer(cosTurn));
      expect(handed.status, JSON.stringify(handed.body)).toBe(200);
      return handed.body.taskId as string;
    };
    const task1 = await handOff(`Find out. W18b_LEAD1 ${HOLD}`), task2 = await handOff(`Also. W18b_LEAD2 ${HOLD}`);
    finish(cosTurn);
    const lead1Turn = await turnFor("W18b_LEAD1");
    const sub1 = await post("/api/internal/delegate-bot", { fromBotId: lead.id, fromThreadId: lead.threadId, toBotId: spec1.id, message: `Look. W18b_SPEC1 ${HOLD}` }, bearer(lead1Turn));
    expect(sub1.status, JSON.stringify(sub1.body)).toBe(200);
    finish(lead1Turn);
    const spec1Turn = await turnFor("W18b_SPEC1");
    const lead2Turn = await turnFor("W18b_LEAD2");
    await expectMiddle(cos.threadId, task1);
    // an ask past the inline wait (W1 shape): the second specialist runs while the lead's second turn is still working (a delegate_bot made inside
    // a running turn starts its target only after that turn ends)
    const asking = post("/api/internal/ask-bot", { fromBotId: lead.id, fromThreadId: lead.threadId, toBotId: spec2.id, message: `Look too. W18b_SPEC2 ${HOLD}` }, bearer(lead2Turn));
    const spec2Turn = await turnFor("W18b_SPEC2");
    const asked = await asking;
    expect(asked.body?.timeout, JSON.stringify(asked.body)).toBe(true);
    // both specialists return while the lead's second turn still runs: both replies are committed in the lead's thread (the wake port delivers
    // right after each commit, into one owed record while the lead is busy) before that turn ends
    finish(spec1Turn); finish(spec2Turn);
    const subTasks = [sub1.body.taskId as string, asked.body.taskId as string];
    await expect.poll(() => subTasks.map(task => resultRows(lead.threadId, task).length), { timeout: 30000, interval: 100 }).toEqual([1, 1]);
    await sleep(500);
    finish(lead2Turn);
    // ONE wake ends BOTH held hand-offs, each with one row holding the lead's real answer
    await expect.poll(() => [resultRows(cos.threadId, task1).length, resultRows(cos.threadId, task2).length], { timeout: 45000, interval: 250 }).toEqual([1, 1]);
    const wakes = readFileSync(fixture.fixtureDumpLogPath, "utf8").split("\n").filter(line => line.includes("W18b replied to the task you handed off"));
    expect(wakes, "the two replies did not come back on one wake").toHaveLength(1);
    for (const task of [task1, task2]) {
      const words = rowWords(resultRows(cos.threadId, task)[0]!);
      expect(words, words).toContain(WAKE);
      expect(words, words).not.toContain(ACK);
      expect(handoffRunning(task)).toBe(false);
    }
    await sleep(1500);
    expect([resultRows(cos.threadId, task1).length, resultRows(cos.threadId, task2).length]).toEqual([1, 1]);
  }, 150000);

  it("W22 the hand-back lead's wake turn is refused over memory at its late write: COS gets the failed line once, never the acknowledgment", async () => {
    // SITES index.ts endRefusedWatch, the bound-hand-off clause (ARBITER (3) H4). The refusal is real: the owner's roster write over HTTP lands
    // while the wake turn's id is handed back and its prompt not yet written; the engine's own late write then meets the submission fence
    // (MEMORY_CONTEXT_REVOKED, a late ticket; a tool already ran, so it is carded, never rebuilt). The hand-off was bound to the wake's dispatch
    // when the engine accepted it (index.ts startTurnAdmitting acceptance: a hand-back engine's wake is done before its fence). The refused
    // turn's terminal event is folded while the ticket is still owed (decided at the confirmed close), so the fold leaves the hand-off to the
    // ticket, and the ticket's card ends it through endRefusedWatch: nothing else does (a bound hand-off is not the sweep's)
    const gate = join(fixture.info.dataDir, "w22-gate"), waiting = `${gate}.waiting`;
    const heldTurn = async (seen: Set<string>) => {
      await expect.poll(() => { try { const id = readFileSync(waiting, "utf8"); return id && !seen.has(id) ? id : ""; } catch { return ""; } }, { timeout: 40000, interval: 100 }).not.toBe("");
      const id = readFileSync(waiting, "utf8"); seen.add(id); return id;
    };
    rmSync(gate, { force: true }); rmSync(waiting, { force: true });
    const cos = await newBot("COS W22"), spec = await newBot("Spec W22");
    const lead = (await post("/api/bots", { name: "Lead W22", modelSelection: { instanceId: "relayhandback", model: "late-1" } })).body.bot as { id: string; threadId: string };
    // the owner lets the lead talk to the specialist by name (Permissions, Can talk to): the later section move narrows what the lead's memory
    // may show (its receipts are revoked) but leaves its authority over the specialist's carried reply in place (index.ts asker wake start)
    expect((await post(`/api/bots/${lead.id}/message-allow`, { mode: "list", botIds: [spec.id] }, desktop, "PATCH")).status).toBe(200);
    expect((await post(`/api/bots/${lead.id}`, { computer: "off", browser: false, composio: false }, desktop, "PATCH")).status).toBe(200);
    expect((await post(`/api/bots/${cos.id}/messages`, { text: `W22_COS ${HOLD}` })).status).toBeLessThan(300);
    const cosTurn = await turnFor("W22_COS");
    const handed = await post("/api/internal/delegate-bot", { fromBotId: cos.id, fromThreadId: cos.threadId, toBotId: lead.id, message: "Find out. W22_LEAD" }, bearer(cosTurn));
    expect(handed.status, JSON.stringify(handed.body)).toBe(200);
    const taskId = handed.body.taskId as string;
    finish(cosTurn);
    const seen = new Set<string>();
    await heldTurn(seen); // the lead's first turn: id handed back, held at its gate; it hands the specialist part of the task as that turn
    const env = JSON.parse(readFileSync(join(fixture.info.dataDir, "w22-agents-env.json"), "utf8")) as Record<string, string>;
    const sub = await post("/api/internal/delegate-bot", { fromBotId: lead.id, fromThreadId: lead.threadId, toBotId: spec.id, message: `Look. W22_SPEC ${HOLD}` }, { authorization: `Bearer ${env.MURAGE_COMMS_TOKEN}` });
    expect(sub.status, JSON.stringify(sub.body)).toBe(200);
    writeFileSync(gate, ""); // the first turn writes and ends with its acknowledgment ("Hello from late")
    const specTurn = await turnFor("W22_SPEC");
    await expectMiddle(cos.threadId, taskId);
    await recallReady(lead.id, lead.threadId); // the wake turn starts with recall, so it holds memory the roster write revokes
    finish(specTurn);
    await heldTurn(seen); // the lead's wake turn for COS's held hand-off (bound at its acceptance): id handed back, prompt not yet written
    const moved = await post(`/api/bots/${lead.id}`, { section: "Moved before the wake writes" }, desktop, "PATCH");
    expect(moved.status, JSON.stringify(moved.body)).toBe(200);
    writeFileSync(gate, ""); // its tool step runs, then the late write meets the fence and is refused
    await expect.poll(() => resultRows(cos.threadId, taskId).length, { timeout: 45000, interval: 250 }).toBe(1);
    const words = rowWords(resultRows(cos.threadId, taskId)[0]!);
    expect(words, words).toContain("Delegated turn did not finish");
    expect(words, words).not.toContain("Hello from late");
    expect(handoffRunning(taskId)).toBe(false);
    // the wake turn was refused over memory at its late write (the late ticket's card in the lead's thread), not cancelled or dropped another way
    const leadCard = query<{ json: string }>("SELECT json FROM messages WHERE thread_id = ? ORDER BY rowid", lead.threadId).map(row => row.json).filter(json => json.includes("MEMORY_CONTEXT_REVOKED"));
    expect(leadCard, "the lead's wake turn was not refused over memory").toHaveLength(1);
    await sleep(1500);
    expect(resultRows(cos.threadId, taskId)).toHaveLength(1);
  }, 150000);

  it("W23 the hand-back lead's wake turn is accepted, then waits past a sweep before its late write: nothing ends early; COS gets the lead's real answer once", async () => {
    // SITES index.ts startTurnAdmitting acceptance (T2 on an engine that hands its id back before the fence, the ACP and Codex shape): the wake
    // is done at acceptance, its replies no longer owed, so the late fence has nothing left to bind by; unbound, the sweep read the held
    // hand-off as abandoned and ended it failed while the lead was still answering. On this engine the acknowledgment and the answer are the
    // same words ("Hello from late"), so the two are told apart by when the row lands: none after the first turn, none across the sweep
    const gate = join(fixture.info.dataDir, "w22-gate"), waiting = `${gate}.waiting`;
    const heldTurn = async (seen: Set<string>) => {
      await expect.poll(() => { try { const id = readFileSync(waiting, "utf8"); return id && !seen.has(id) ? id : ""; } catch { return ""; } }, { timeout: 40000, interval: 100 }).not.toBe("");
      const id = readFileSync(waiting, "utf8"); seen.add(id); return id;
    };
    rmSync(gate, { force: true }); rmSync(waiting, { force: true });
    const cos = await newBot("COS W23"), spec = await newBot("Spec W23");
    const lead = (await post("/api/bots", { name: "Lead W23", modelSelection: { instanceId: "relayhandback", model: "late-1" } })).body.bot as { id: string; threadId: string };
    expect((await post(`/api/bots/${lead.id}`, { computer: "off", browser: false, composio: false }, desktop, "PATCH")).status).toBe(200);
    expect((await post(`/api/bots/${cos.id}/messages`, { text: `W23_COS ${HOLD}` })).status).toBeLessThan(300);
    const cosTurn = await turnFor("W23_COS");
    const handed = await post("/api/internal/delegate-bot", { fromBotId: cos.id, fromThreadId: cos.threadId, toBotId: lead.id, message: "Find out. W23_LEAD" }, bearer(cosTurn));
    expect(handed.status, JSON.stringify(handed.body)).toBe(200);
    const taskId = handed.body.taskId as string;
    finish(cosTurn);
    const seen = new Set<string>();
    await heldTurn(seen); // the lead's first turn: id handed back, held at its gate; it hands the specialist part of the task as that turn
    const env = JSON.parse(readFileSync(join(fixture.info.dataDir, "w22-agents-env.json"), "utf8")) as Record<string, string>;
    const sub = await post("/api/internal/delegate-bot", { fromBotId: lead.id, fromThreadId: lead.threadId, toBotId: spec.id, message: `Look. W23_SPEC ${HOLD}` }, { authorization: `Bearer ${env.MURAGE_COMMS_TOKEN}` });
    expect(sub.status, JSON.stringify(sub.body)).toBe(200);
    writeFileSync(gate, ""); // the first turn writes and ends with its acknowledgment
    const specTurn = await turnFor("W23_SPEC");
    await expectMiddle(cos.threadId, taskId);
    finish(specTurn);
    await heldTurn(seen); // the lead's wake turn: the engine accepted it (id handed back), its prompt is not yet written
    await runWakeSweep();
    expect(resultRows(cos.threadId, taskId).map(rowWords), "the sweep ended the hand-off while its accepted wake turn had not written yet").toEqual([]);
    expect(handoffRunning(taskId), "the hand-off no longer reads running").toBe(true);
    writeFileSync(gate, ""); // the wake turn writes and ends with the lead's answer
    await expect.poll(() => resultRows(cos.threadId, taskId).length, { timeout: 30000, interval: 250 }).toBe(1);
    const words = rowWords(resultRows(cos.threadId, taskId)[0]!);
    expect(words, words).toContain("Hello from late");
    expect(words, words).not.toContain("did not finish");
    expect(handoffRunning(taskId)).toBe(false);
    await sleep(1500);
    expect(resultRows(cos.threadId, taskId)).toHaveLength(1);
  }, 180000);

  function rebuildGate() {
    const gate = join(fixture.info.dataDir, "w24-gate"), waiting = `${gate}.waiting`, seen = new Set<string>();
    const heldTurn = async (pending?: string) => {
      const id = await vi.waitUntil(() => {
        if (pending) expect(handoffRunning(pending), "the refusal ended the hand-off before the rebuild").toBe(true);
        try { const next = readFileSync(waiting, "utf8"); return next && !seen.has(next) ? next : ""; } catch { return ""; }
      }, { timeout: 40000, interval: 100 });
      expect(id).not.toBe("");
      seen.add(id);
      return id;
    };
    return { gate, waiting, heldTurn };
  }

  /** W24: COS -> hand-back lead (no tool step) -> specialist, up to the lead's wake turn accepted and held before its late write, the lead's
   * thread holding memory. The owner lets the lead talk to the specialist by name, so a section move leaves that authority in place. */
  async function refusedWakeChain(tag: string) {
    const { gate, waiting, heldTurn } = rebuildGate();
    rmSync(gate, { force: true }); rmSync(waiting, { force: true });
    const cos = await newBot(`COS ${tag}`), spec = await newBot(`Spec ${tag}`);
    const lead = (await post("/api/bots", { name: `Lead ${tag}`, modelSelection: { instanceId: "relayrebuild", model: "late-1" } })).body.bot as { id: string; threadId: string };
    expect((await post(`/api/bots/${lead.id}/message-allow`, { mode: "list", botIds: [spec.id] }, desktop, "PATCH")).status).toBe(200);
    expect((await post(`/api/bots/${lead.id}`, { computer: "off", browser: false, composio: false }, desktop, "PATCH")).status).toBe(200);
    expect((await post(`/api/bots/${cos.id}/messages`, { text: `${tag}_COS ${HOLD}` })).status).toBeLessThan(300);
    const cosTurn = await turnFor(`${tag}_COS`);
    const handed = await post("/api/internal/delegate-bot", { fromBotId: cos.id, fromThreadId: cos.threadId, toBotId: lead.id, message: `Find out. ${tag}_LEAD` }, bearer(cosTurn));
    expect(handed.status, JSON.stringify(handed.body)).toBe(200);
    const taskId = handed.body.taskId as string;
    finish(cosTurn);
    await heldTurn(); // the lead's first turn: id handed back, held at its gate; it hands the specialist part of the task as that turn
    const env = JSON.parse(readFileSync(join(fixture.info.dataDir, "w24-agents-env.json"), "utf8")) as Record<string, string>;
    const sub = await post("/api/internal/delegate-bot", { fromBotId: lead.id, fromThreadId: lead.threadId, toBotId: spec.id, message: `Look. ${tag}_SPEC ${HOLD}` }, { authorization: `Bearer ${env.MURAGE_COMMS_TOKEN}` });
    expect(sub.status, JSON.stringify(sub.body)).toBe(200);
    writeFileSync(gate, ""); // the first turn writes and ends with its acknowledgment
    const specTurn = await turnFor(`${tag}_SPEC`);
    await expectMiddle(cos.threadId, taskId);
    await recallReady(lead.id, lead.threadId); // the wake turn starts with recall, so it holds memory the roster write revokes
    finish(specTurn);
    const wakeTurnId = await heldTurn(); // the lead's wake turn: the engine accepted it (COS's hand-off is bound to it), its prompt is not yet written
    return { cos, lead, taskId, gate, heldTurn, wakeTurnId };
  }

  it("W24 the hand-back lead's wake turn is refused over memory at its late write and rebuilt: the refused attempt ends nothing; COS gets the rebuilt turn's answer once", async () => {
    // SITES index.ts late ticket take("rebuild") (the bound hand-off stays for the rebuild) + startTurnAdmitting acceptance (the rebuild binds it
    // to its own dispatch). No tool ran, so the refused write is rebuilt; the refused attempt's terminal event must leave the hand-off running
    const { cos, lead, taskId, gate, heldTurn, wakeTurnId } = await refusedWakeChain("W24");
    const moved = await post(`/api/bots/${lead.id}`, { section: "Moved before the wake writes" }, desktop, "PATCH");
    expect(moved.status, JSON.stringify(moved.body)).toBe(200);
    writeFileSync(gate, ""); // the late write meets the fence and is refused; the turn is rebuilt
    const rebuiltTurnId = await heldTurn(taskId); // the rebuilt wake turn: accepted, held before its own late write
    expect(rebuiltTurnId).not.toBe(wakeTurnId);
    await sleep(2500);
    expect(resultRows(cos.threadId, taskId).map(rowWords), "the refused attempt ended the hand-off while its rebuild was still to answer").toEqual([]);
    expect(handoffRunning(taskId), "the hand-off no longer reads running").toBe(true);
    writeFileSync(gate, ""); // the rebuilt turn writes and ends with the lead's answer
    await expect.poll(() => resultRows(cos.threadId, taskId).length, { timeout: 30000, interval: 250 }).toBe(1);
    const words = rowWords(resultRows(cos.threadId, taskId)[0]!);
    expect(words, words).toContain("Hello from late");
    expect(words, words).not.toContain("did not finish");
    expect(handoffRunning(taskId)).toBe(false);
    await sleep(1500);
    expect(resultRows(cos.threadId, taskId)).toHaveLength(1);
  }, 180000);

  it("W26 a rebuilt wake turn may no longer carry one of its two replies: that hand-off ends failed once (the sweep), the other gets the rebuilt turn's answer once", async () => {
    // SITES index.ts startTurnAdmitting acceptance, the rebuild's unbind. ONE wake carries both specialists' replies and is bound to both of
    // COS's hand-offs. The owner moves the lead (its memory is revoked: the wake's late write is refused and rebuilt) and takes the first
    // specialist out of the lead's reach. The rebuild carries the second reply only: the first hand-off must not stay bound to the refused
    // attempt (nothing would ever end it), it is let go and the sweep ends it failed; the second ends with the rebuilt turn's answer
    const { gate, waiting, heldTurn } = rebuildGate();
    const leadToken = () => ({ authorization: `Bearer ${(JSON.parse(readFileSync(join(fixture.info.dataDir, "w24-agents-env.json"), "utf8")) as Record<string, string>).MURAGE_COMMS_TOKEN}` });
    rmSync(gate, { force: true }); rmSync(waiting, { force: true });
    const cos = await newBot("COS W26"), spec1 = await newBot("Spec W26"), spec2 = await newBot("Spec2 W26");
    const lead = (await post("/api/bots", { name: "Lead W26", modelSelection: { instanceId: "relayrebuild", model: "late-1" } })).body.bot as { id: string; threadId: string };
    expect((await post(`/api/bots/${lead.id}/message-allow`, { mode: "list", botIds: [spec1.id, spec2.id] }, desktop, "PATCH")).status).toBe(200);
    expect((await post(`/api/bots/${lead.id}`, { computer: "off", browser: false, composio: false }, desktop, "PATCH")).status).toBe(200);
    expect((await post(`/api/bots/${cos.id}/messages`, { text: `W26_COS ${HOLD}` })).status).toBeLessThan(300);
    const cosTurn = await turnFor("W26_COS");
    const handOff = async (message: string) => {
      const handed = await post("/api/internal/delegate-bot", { fromBotId: cos.id, fromThreadId: cos.threadId, toBotId: lead.id, message }, bearer(cosTurn));
      expect(handed.status, JSON.stringify(handed.body)).toBe(200);
      return handed.body.taskId as string;
    };
    const task1 = await handOff("Find out. W26_LEAD1"), task2 = await handOff("Also. W26_LEAD2");
    finish(cosTurn);
    await heldTurn(); // the lead's turn for the first task: it hands the first specialist part of it, then acknowledges
    const sub1 = await post("/api/internal/delegate-bot", { fromBotId: lead.id, fromThreadId: lead.threadId, toBotId: spec1.id, message: `Look. W26_SPEC1 ${HOLD}` }, leadToken());
    expect(sub1.status, JSON.stringify(sub1.body)).toBe(200);
    writeFileSync(gate, "");
    const spec1Turn = await turnFor("W26_SPEC1");
    await heldTurn(); // the lead's turn for the second task, held at its gate: it asks the second specialist past the inline wait (W18b shape)
    const asking = post("/api/internal/ask-bot", { fromBotId: lead.id, fromThreadId: lead.threadId, toBotId: spec2.id, message: `Look too. W26_SPEC2 ${HOLD}` }, leadToken());
    const spec2Turn = await turnFor("W26_SPEC2");
    const asked = await asking;
    expect(asked.body?.timeout, JSON.stringify(asked.body)).toBe(true);
    await expectMiddle(cos.threadId, task1);
    await recallReady(lead.id, lead.threadId); // the wake turn starts with recall, so it holds memory the roster write revokes
    finish(spec1Turn); finish(spec2Turn); // both replies land while the lead is busy: one owed record
    await sleep(2500);
    writeFileSync(gate, ""); // the lead's second turn acknowledges; both hand-offs are held
    await heldTurn(); // the ONE wake turn carrying both replies: accepted (both hand-offs bound to it), its prompt not yet written
    expect([resultRows(cos.threadId, task1).length, resultRows(cos.threadId, task2).length]).toEqual([0, 0]);
    expect((await post(`/api/bots/${lead.id}`, { section: "Moved before the wake writes" }, desktop, "PATCH")).status).toBe(200);
    expect((await post(`/api/bots/${lead.id}/message-allow`, { mode: "list", botIds: [spec2.id] }, desktop, "PATCH")).status).toBe(200);
    writeFileSync(gate, ""); // the late write is refused over memory; the turn is rebuilt carrying the second specialist's reply only
    await heldTurn(task2); // the rebuilt wake turn: accepted, held before its own late write
    writeFileSync(gate, ""); // it writes and ends with the lead's answer
    await expect.poll(() => resultRows(cos.threadId, task2).length, { timeout: 30000, interval: 250 }).toBe(1);
    const answered = rowWords(resultRows(cos.threadId, task2)[0]!);
    expect(answered, answered).toContain("Hello from late");
    expect(answered, answered).not.toContain("did not finish");
    await expect.poll(() => resultRows(cos.threadId, task1).length, { timeout: 45000, interval: 500 }).toBe(1);
    const failed = rowWords(resultRows(cos.threadId, task1)[0]!);
    expect(failed, failed).toContain("did not finish");
    expect(failed, failed).not.toContain("Hello from late");
    expect([handoffRunning(task1), handoffRunning(task2)]).toEqual([false, false]);
    await sleep(1500);
    expect([resultRows(cos.threadId, task1).length, resultRows(cos.threadId, task2).length]).toEqual([1, 1]);
  }, 240000);

  // W27 / W28 (ASTRA :18155), one row per acceptance: the wake's first (W27) and the rebuild of that wake after a refusal over memory (W28).
  it.each<[string, boolean]>([["W27", false], ["W28", true]])("%s another turn already took in one of the wake's two replies (wake refused over memory and rebuilt: %s): the wake carries the other only; that hand-off gets its answer once, the first ends failed once (the sweep)", async (tag, rebuild) => {
    // SITES index.ts startTurnAdmitting acceptance: the first acceptance's filter (W27) and the rebuild's rebind (W28). The first specialist's reply lands while the
    // lead works on COS's second task and is owed a wake. COS's third task starts next and takes that reply in as its own context, and the
    // second specialist's reply joins the same owed record meanwhile. The ONE wake that follows carries the second reply only (wakeAsker's
    // filter): accepted before its fence, it must bind the second hand-off alone. The first is nobody's any more: failed at the sweep (T3).
    // W28: the owner moves the lead before that wake writes, so it is refused and rebuilt; the rebuild binds no more than the refused attempt did
    const { gate, waiting, heldTurn } = rebuildGate();
    const leadToken = () => ({ authorization: `Bearer ${(JSON.parse(readFileSync(join(fixture.info.dataDir, "w24-agents-env.json"), "utf8")) as Record<string, string>).MURAGE_COMMS_TOKEN}` });
    rmSync(gate, { force: true }); rmSync(waiting, { force: true });
    const cos = await newBot(`COS ${tag}`), spec1 = await newBot(`Spec ${tag}`), spec2 = await newBot(`Spec2 ${tag}`);
    const lead = (await post("/api/bots", { name: `Lead ${tag}`, modelSelection: { instanceId: "relayrebuild", model: "late-1" } })).body.bot as { id: string; threadId: string };
    expect((await post(`/api/bots/${lead.id}/message-allow`, { mode: "list", botIds: [spec1.id, spec2.id] }, desktop, "PATCH")).status).toBe(200);
    expect((await post(`/api/bots/${lead.id}`, { computer: "off", browser: false, composio: false }, desktop, "PATCH")).status).toBe(200);
    expect((await post(`/api/bots/${cos.id}/messages`, { text: `${tag}_COS ${HOLD}` })).status).toBeLessThan(300);
    const cosTurn = await turnFor(`${tag}_COS`);
    const handOff = async (message: string) => {
      const handed = await post("/api/internal/delegate-bot", { fromBotId: cos.id, fromThreadId: cos.threadId, toBotId: lead.id, message }, bearer(cosTurn));
      expect(handed.status, JSON.stringify(handed.body)).toBe(200);
      return handed.body.taskId as string;
    };
    const task1 = await handOff(`Find out. ${tag}_LEAD1`), task2 = await handOff(`Also. ${tag}_LEAD2`), task3 = await handOff(`And. ${tag}_LEAD3`);
    finish(cosTurn);
    await heldTurn(); // the lead's turn for the first task: it hands the first specialist part of it, then acknowledges
    const sub1 = await post("/api/internal/delegate-bot", { fromBotId: lead.id, fromThreadId: lead.threadId, toBotId: spec1.id, message: `Look. ${tag}_SPEC1 ${HOLD}` }, leadToken());
    expect(sub1.status, JSON.stringify(sub1.body)).toBe(200);
    writeFileSync(gate, "");
    const spec1Turn = await turnFor(`${tag}_SPEC1`);
    await heldTurn(); // the lead's turn for the second task, held at its gate: it asks the second specialist past the inline wait (W18b shape)
    const asking = post("/api/internal/ask-bot", { fromBotId: lead.id, fromThreadId: lead.threadId, toBotId: spec2.id, message: `Look too. ${tag}_SPEC2 ${HOLD}` }, leadToken());
    const spec2Turn = await turnFor(`${tag}_SPEC2`);
    const asked = await asking;
    expect(asked.body?.timeout, JSON.stringify(asked.body)).toBe(true);
    await expectMiddle(cos.threadId, task1);
    finish(spec1Turn); // the first reply lands while the lead is busy: an owed record, in the lead's thread and not yet taken in by any turn
    await expect.poll(() => resultRows(lead.threadId, sub1.body.taskId as string).length, { timeout: 30000, interval: 100 }).toBe(1);
    await sleep(500);
    writeFileSync(gate, ""); // the lead's second turn acknowledges (its hand-off is held); the queued third task starts and takes the first reply in
    await heldTurn();
    finish(spec2Turn); // the second reply joins the owed record while the third task's turn runs
    await expect.poll(() => resultRows(lead.threadId, asked.body.taskId as string).length, { timeout: 30000, interval: 100 }).toBe(1);
    await sleep(500);
    if (rebuild) await recallReady(lead.id, lead.threadId); // the wake turn starts with recall, so it holds memory the roster write revokes
    writeFileSync(gate, ""); // the third task's turn ends with its own words: that hand-off asked nobody and is answered now
    await expect.poll(() => resultRows(cos.threadId, task3).length, { timeout: 30000, interval: 250 }).toBe(1);
    expect([resultRows(cos.threadId, task1).length, resultRows(cos.threadId, task2).length], "the turn after the lead's second was not the third task's: the first reply went out on a wake of its own").toEqual([0, 0]);
    const wakeTurnId = await heldTurn(); // the ONE wake turn: accepted, its prompt (the second reply only) not yet written
    if (rebuild) {
      expect((await post(`/api/bots/${lead.id}`, { section: "Moved before the wake writes" }, desktop, "PATCH")).status).toBe(200);
      writeFileSync(gate, ""); // the late write is refused over memory; the turn is rebuilt, both specialists still in the lead's reach
      expect(await heldTurn(task2), "the refused wake turn was not rebuilt").not.toBe(wakeTurnId); // the rebuilt wake turn: accepted, held before its own late write
    }
    writeFileSync(gate, ""); // it writes and ends with the lead's answer
    await expect.poll(() => resultRows(cos.threadId, task2).length, { timeout: 30000, interval: 250 }).toBe(1);
    const answered = rowWords(resultRows(cos.threadId, task2)[0]!);
    expect(answered, answered).toContain("Hello from late");
    expect(answered, answered).not.toContain("did not finish");
    await expect.poll(() => resultRows(cos.threadId, task1).length, { timeout: 45000, interval: 500 }).toBe(1);
    const failed = rowWords(resultRows(cos.threadId, task1)[0]!);
    expect(failed, `a wake that did not carry the first reply ended its hand-off as answered: ${failed}`).toContain("did not finish");
    expect(failed, failed).not.toContain("Hello from late");
    expect([handoffRunning(task1), handoffRunning(task2), handoffRunning(task3)]).toEqual([false, false, false]);
    await sleep(1500);
    expect([resultRows(cos.threadId, task1).length, resultRows(cos.threadId, task2).length, resultRows(cos.threadId, task3).length]).toEqual([1, 1, 1]);
  }, 240000);

  it("W21 a stopped owner turn on the lead reports its end late, after the wake turn bound COS's hand-off: that stale end ends nothing; COS gets the wake's answer once", async () => {
    // SITES index.ts boundHeldHandoffs, the generation filter (ARBITER (1) H3). The owner's own turn X on the lead is stopped through the
    // send-action Stop (POST /api/bots/:id/interrupt, contract 1): the thread is released, the engine has not yet reported X's end (the
    // close of its process). COS then hands the lead a task, the lead hands part to a specialist and acknowledges, the specialist returns and
    // the lead's wake turn is accepted (COS's hand-off is bound to it). Only then does X's turn.completed land: the end of ANOTHER dispatch
    // in the same thread, which must not end the hand-off bound to the wake
    const dir = fixture.info.dataDir, gate = join(dir, "w21-gate"), waiting = `${gate}.waiting`, term = join(dir, "w21-term"), seen = new Set<string>();
    const heldTurn = async () => {
      await expect.poll(() => { try { const id = readFileSync(waiting, "utf8"); return id && !seen.has(id) ? id : ""; } catch { return ""; } }, { timeout: 40000, interval: 100 }).not.toBe("");
      const id = readFileSync(waiting, "utf8"); seen.add(id); return id;
    };
    for (const file of [gate, waiting, term, `${term}.emitted`]) rmSync(file, { force: true });
    const cos = await newBot("COS W21"), spec = await newBot("Spec W21");
    const lead = (await post("/api/bots", { name: "Lead W21", modelSelection: { instanceId: "relaystale", model: "late-1" } })).body.bot as { id: string; threadId: string };
    expect((await post(`/api/bots/${lead.id}`, { computer: "off", browser: false, composio: false }, desktop, "PATCH")).status).toBe(200);
    // the owner's own turn X on the lead: accepted, held before its write, then stopped by its send's own Stop; its end is not reported yet
    const sendId = "w21-owner-send-0001";
    const sent = await post(`/api/bots/${lead.id}/messages`, { threadId: lead.threadId, text: "W21_X", sendId });
    expect(sent.status, JSON.stringify(sent.body)).toBeLessThan(300);
    const xTurn = await heldTurn();
    let state: any;
    await expect.poll(async () => { state = await (await fetch(`${fixture.info.url}/api/bots/${lead.id}/turn-state?threadId=${lead.threadId}&sendId=${sendId}`, { headers: desktop })).json().catch(() => null); return state?.turnId; }, { timeout: 15000, interval: 200 }).toBe(xTurn);
    const stop = await post(`/api/bots/${lead.id}/interrupt`, { contract: 1, actionId: "w21-stop-action-0001", threadId: lead.threadId, sendId, attemptId: state.attemptId, receiptRevision: state.receiptRevision, bindingEpoch: state.bindingEpoch, turnId: state.turnId });
    expect(stop.status, JSON.stringify({ stop: stop.body, state })).toBe(200);
    writeFileSync(gate, ""); // the stopped X passes its gate and writes nothing (it takes the gate with it)
    await expect.poll(() => existsSync(gate), { timeout: 10000, interval: 50 }).toBe(false);
    // COS -> lead -> specialist, X's end still unreported
    expect((await post(`/api/bots/${cos.id}/messages`, { text: `W21_COS ${HOLD}` })).status).toBeLessThan(300);
    const cosTurn = await turnFor("W21_COS");
    const handed = await post("/api/internal/delegate-bot", { fromBotId: cos.id, fromThreadId: cos.threadId, toBotId: lead.id, message: "Find out. W21_LEAD" }, bearer(cosTurn));
    expect(handed.status, JSON.stringify(handed.body)).toBe(200);
    const taskId = handed.body.taskId as string;
    finish(cosTurn);
    await heldTurn(); // the lead's first turn for COS: id handed back, held at its gate; it hands the specialist part of the task as that turn
    const env = JSON.parse(readFileSync(join(dir, "w21-agents-env.json"), "utf8")) as Record<string, string>;
    const sub = await post("/api/internal/delegate-bot", { fromBotId: lead.id, fromThreadId: lead.threadId, toBotId: spec.id, message: `Look. W21_SPEC ${HOLD}` }, { authorization: `Bearer ${env.MURAGE_COMMS_TOKEN}` });
    expect(sub.status, JSON.stringify(sub.body)).toBe(200);
    writeFileSync(gate, ""); // the first turn writes and ends with its acknowledgment
    const specTurn = await turnFor("W21_SPEC");
    await expectMiddle(cos.threadId, taskId);
    finish(specTurn);
    const wakeTurn = await heldTurn(); // the lead's wake turn: accepted (COS's hand-off is bound to its dispatch), held before its write
    expect(wakeTurn).not.toBe(xTurn);
    writeFileSync(term, ""); // only now the engine reports X's end
    await expect.poll(() => { try { return readFileSync(`${term}.emitted`, "utf8"); } catch { return ""; } }, { timeout: 15000, interval: 50 }).toBe(xTurn);
    await sleep(2000);
    expect(resultRows(cos.threadId, taskId).map(rowWords), "the stopped turn's late end ended the hand-off bound to the wake turn").toEqual([]);
    expect(handoffRunning(taskId), "the hand-off no longer reads running").toBe(true);
    writeFileSync(gate, ""); // the wake turn writes and ends with the lead's answer
    await expect.poll(() => resultRows(cos.threadId, taskId).length, { timeout: 30000, interval: 250 }).toBe(1);
    const words = rowWords(resultRows(cos.threadId, taskId)[0]!);
    expect(words, words).toContain("Hello from late");
    expect(words, words).not.toMatch(/did not finish|stopped/i);
    expect(handoffRunning(taskId)).toBe(false);
    await sleep(1500);
    expect(resultRows(cos.threadId, taskId)).toHaveLength(1);
  }, 180000);

  it("W19 the bound wake turn asks a teammate again before it ends: the hand-off is held again, then ends once with the second wake's answer", async () => {
    // re-hold: finalizeDelegationWatch, bound branch: still owed what the bound turn itself asked -> held again (`if (owed.length)`)
    rmSync(wakeGate, { force: true }); // W13 opened the shared gate: the lead's wake for "Spec W19 HELD" holds again
    try {
      const { cos, lead, spec, taskId, leadTurn } = await chainToLead("W19", "Spec W19 HELD");
      const spec2 = await newBot("Spec2 W19");
      const sub = await post("/api/internal/delegate-bot", { fromBotId: lead.id, fromThreadId: lead.threadId, toBotId: spec.id, message: `Look. W19_SPEC ${HOLD}` }, bearer(leadTurn));
      expect(sub.status, JSON.stringify(sub.body)).toBe(200);
      finish(leadTurn);
      const specTurn = await turnFor("W19_SPEC");
      await expectMiddle(cos.threadId, taskId);
      finish(specTurn);
      const wakeTurn = await turnFor(wakeOf("Spec W19 HELD")); // the lead's wake turn, bound to COS's hand-off
      const again = await post("/api/internal/delegate-bot", { fromBotId: lead.id, fromThreadId: lead.threadId, toBotId: spec2.id, message: `Look again. W19_SPEC2 ${HOLD}` }, bearer(wakeTurn));
      expect(again.status, JSON.stringify(again.body)).toBe(200);
      writeFileSync(wakeGate, "go"); // the wake turn ends, its own ask still out
      const spec2Turn = await turnFor("W19_SPEC2");
      await expectMiddle(cos.threadId, taskId);
      finish(spec2Turn);
      await expectAnswered(cos.threadId, taskId);
    } finally { writeFileSync(wakeGate, "go"); }
  }, 150000);
});
