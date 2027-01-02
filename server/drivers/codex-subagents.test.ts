import { observeOutsideMarks } from '../email/external-marks.ts';
import { noteToolStartOutside } from '../outside-wire.ts';
import { Store } from '../store.ts';
import { BotOutsideWrites } from '../bot-outside-writes.ts';
import { fixtureBotFolder } from "../testing/bot-folder-fixture.ts";
// Codex sub agents (collabAgentToolCall helper threads), against the fake
// app-server: the parent's turn/completed is not the end of the turn while a
// helper thread still runs.
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import type { ChildProcess } from "node:child_process";
import * as procs from "../procs.ts";

import type { ProviderInstance } from "../contracts.ts";
import { recordEvents, type EventRecorder } from "../testing/events.ts";
import { CodexDriver } from "./codex.ts";
import { removeTempDir } from "../testing/cleanup.ts";
import { beginOutsideTurn, restartOutsideForTests, turnOutsideRead, wireOutsideStore } from "../email/external-marks.ts";
import { fileOutsideStore } from "../outside-store.ts";

const FAKE_CLI = join(dirname(fileURLToPath(import.meta.url)), "..", "testing", "fake-codex-app-server.ts");
const ENV = ["FAKE_CODEX_BG_MESSAGES", "FAKE_CODEX_BOTCREATE", "FAKE_CODEX_BG_LOG", "FAKE_CODEX_BG_ASKS", "FAKE_CODEX_BG_HOLD", "FAKE_CODEX_BG_WAKE", "FAKE_CODEX_BG_STOP_GATE", "FAKE_CODEX_BG_TERMINALS", "MURAGE_BACKGROUND_CAP_MIN_MS", "MURAGE_BACKGROUND_CAP_MS", "MURAGE_CODEX_WAKE_GRACE_MS"];

describe("CodexDriver sub agents (fake app-server)", () => {
  let instance: ProviderInstance;
  let recorder: EventRecorder;
  let scratch: string;
  let log: string;
  const verdicts = () => readFileSync(log, "utf8").split("\n").filter((l) => l.startsWith("verdict:"));
  const autoApprove = (threadId: string) =>
    instance.adapter.onEvent((e) => {
      if (e.type === "request.opened" && e.threadId === threadId) void instance.adapter.respondToRequest(threadId, e.requestId!, { behavior: "allow" });
    });
  const send = (threadId: string, text = "go __fixture_subagents__") => instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId, text });

  beforeEach(async () => {
    chmodSync(FAKE_CLI, 0o755);
    scratch = mkdtempSync(join(tmpdir(), "murage-codex-sub-"));
    log = join(scratch, "bg.log");
    writeFileSync(log, "");
    process.env.FAKE_CODEX_BG_LOG = log;
    process.env.MURAGE_BACKGROUND_CAP_MIN_MS = "50";
    process.env.MURAGE_CODEX_WAKE_GRACE_MS = "300";
    instance = await CodexDriver.create({ instanceId: "codex-sub-test", displayName: "Codex Sub Test", environment: {}, enabled: true, config: { cli: FAKE_CLI, fullAuto: false } });
    recorder = recordEvents(instance.adapter);
  });
  afterEach(async () => {
    for (const key of ENV) delete process.env[key];
    recorder?.stop();
    await instance?.dispose();
    await removeTempDir(scratch);
  });

  for (const kind of ['complete', 'row-outside-read', 'torn-row', 'plus-other-mark', 'read-event'] as const) it(`r331 actual Codex ${kind}`, async () => {
    process.env.FAKE_CODEX_BG_ASKS = '0'; process.env.FAKE_CODEX_BG_WAKE = '1'; process.env.FAKE_CODEX_BOTCREATE = kind;
    process.env.MURAGE_CODEX_WAKE_GRACE_MS = '20000';
    restartOutsideForTests(); expect(wireOutsideStore(fileOutsideStore(join(scratch, 'outside.jsonl')))).toBe(true);
    onTestFinished(() => restartOutsideForTests());
    const threadId = 'T'; beginOutsideTurn(threadId, 'codex-sub-test', undefined, false);
    const store = new Store(() => ({ instanceId: 'fixture', model: 'm' }));
    const writes = new BotOutsideWrites(store, turnOutsideRead); writes.ledger.open('G', threadId, 'codex', 'own');
    const off = observeOutsideMarks((thread, source, lifecycle) => writes.ledger.mark(thread, source, lifecycle)); onTestFinished(off);
    const eventsOff = instance.adapter.onEvent(e => { if (e.type === 'item.started' && e.itemType === 'tool') noteToolStartOutside(threadId, e, scratch); }); onTestFinished(eventsOff);
    const bot = store.createBot({ name: `Sable Trainee ${kind}` }, { staged: writes.staging('G', threadId, 'chief', 'turn-open', { autoApprove: true, fullAccess: false, noLimits: false, lead: false }), seedMessages: false }); writes.record(bot.id);
    const { turnId } = await send(threadId);
    const done = await recorder.until(e => e.type === 'turn.completed' && e.turnId === turnId);
    if (done.type !== 'turn.completed') throw new Error('missing terminal');
  expect(done).toMatchObject({ ok: true, readsComplete: true, helperRow: { name: 'codex-helpers', site: 'held_done', recorded: true } });
    writes.settle('G', done); expect(bot.staged?.reason ?? 'ACTIVE').toBe(kind === 'complete' ? 'ACTIVE' : 'outside');
    expect(turnOutsideRead(threadId)).not.toBeNull();
  });

  it("holds the turn past the parent's turn/completed: the helpers' asks take the approval path", async () => {
    autoApprove("t-cx-open");
    const { turnId } = await send("t-cx-open");
    await recorder.until((e) => e.type === "turn.completed" && e.turnId === turnId);
    expect(verdicts()).toHaveLength(2);
    expect(verdicts().every((v) => v !== "verdict:undefined")).toBe(true);
    expect(recorder.events.filter((e) => e.type === "request.opened")).toHaveLength(2);
    expect(recorder.events.filter((e) => e.type === "turn.completed")).toHaveLength(1);
    expect(recorder.events.some((e) => e.type === "runtime.error")).toBe(false);
  });

  it("reports each helper as a turn.subtask and ends them before the turn completes", async () => {
    autoApprove("t-cx-evt");
    const { turnId } = await send("t-cx-evt");
    await recorder.until((e) => e.type === "turn.completed" && e.turnId === turnId);
    const subs = recorder.events.filter((e) => e.type === "turn.subtask") as any[];
    expect(subs.filter((e) => e.subtask.status === "started").map((e) => e.subtask.id)).toEqual(["child-1", "child-2", "child-3"]);
    expect(subs.filter((e) => e.subtask.status === "done").map((e) => e.subtask.id)).toEqual(["child-1", "child-2", "child-3"]);
    expect(subs.find((e) => e.subtask.id === "child-1" && e.subtask.toolCount > 0)).toBeTruthy();
    expect(recorder.events.map((e) => e.type).lastIndexOf("turn.subtask")).toBeLessThan(recorder.events.findIndex((e) => e.type === "turn.completed"));
  });

  it("keeps the native helper progress and result text through the terminal notice", async () => {
    process.env.FAKE_CODEX_BG_MESSAGES = "1";
    process.env.FAKE_CODEX_BG_ASKS = "0";
    const { turnId } = await send("t-cx-words");
    await recorder.until(e => e.type === "turn.completed" && e.turnId === turnId);
    const helpers = recorder.events.flatMap(e => e.type === "turn.subtask" && e.turnId === turnId ? [e.subtask] : []);
    expect(helpers.find(row => row.id === "child-1" && row.status === "running" && row.activity)).toMatchObject({ activity: "Checking the handoff" });
    const firstDone = helpers.find(row => row.id === "child-1" && row.status === "done");
    const report = helpers.find(row => row.id === "child-1" && row.result);
    expect(report).toEqual({ ...firstDone, result: "Found the final record" });
  });

  it("NOLIMITS v1 V8-1: a helper thread's notification marks the parent turn `helper`", async () => {
    const store = join(scratch, "outside-state.jsonl");
    restartOutsideForTests();
    expect(wireOutsideStore(fileOutsideStore(store))).toBe(true);
    onTestFinished(() => restartOutsideForTests());
    beginOutsideTurn("t-cx-v8", "codex-sub-test", undefined, false);
    expect(turnOutsideRead("t-cx-v8")).toBeNull();
    autoApprove("t-cx-v8");
    const { turnId } = await send("t-cx-v8");
    await recorder.until((e) => e.type === "turn.completed" && e.turnId === turnId);
    expect(turnOutsideRead("t-cx-v8")).toBe("helper");
  });

  it("delivers the parent's reply to its helpers inside the same turn", async () => {
    process.env.FAKE_CODEX_BG_WAKE = "1";
    autoApprove("t-cx-wake");
    const { turnId } = await send("t-cx-wake");
    await recorder.until((e) => e.type === "turn.completed" && e.turnId === turnId);
    const reply = recorder.events.findIndex((e) => e.type === "item.completed" && e.itemType === "assistant_text" && e.text === "All helpers reported.");
    expect(reply).toBeGreaterThan(-1);
    expect(reply).toBeLessThan(recorder.events.findIndex((e) => e.type === "turn.completed"));
  });

  it.each(["terminal", "shutdown"])("keeps the woken parent reply when helpers end by %s first", async ending => {
    process.env.FAKE_CODEX_BG_WAKE = ending;
    process.env.FAKE_CODEX_BG_ASKS = "0";
    const { turnId } = await send("t-cx-wake");
    await recorder.until((e) => e.type === "turn.completed" && e.turnId === turnId);
    const reply = recorder.events.findIndex((e) => e.type === "item.completed" && e.itemType === "assistant_text" && e.text === "All helpers reported.");
    expect(reply).toBeGreaterThan(-1);
    expect(reply).toBeLessThan(recorder.events.findIndex((e) => e.type === "turn.completed"));
  });

  it("still asks the owner when the bot's mode asks: nothing is auto answered or refused", async () => {
    process.env.FAKE_CODEX_BG_ASKS = "1";
    const { turnId } = await send("t-cx-ask");
    const opened = await recorder.until((e) => e.type === "request.opened" && e.threadId === "t-cx-ask");
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(verdicts()).toEqual([]);
    expect(recorder.events.some((e) => e.type === "turn.completed")).toBe(false);
    await instance.adapter.respondToRequest("t-cx-ask", opened.requestId!, { behavior: "deny" });
    await recorder.until((e) => e.type === "turn.completed" && e.turnId === turnId);
    expect(verdicts()).toHaveLength(1);
  });

  it("ends cleanly when the owner stops the turn during the wait", async () => {
    process.env.FAKE_CODEX_BG_HOLD = "1";
    process.env.FAKE_CODEX_BG_ASKS = "0";
    const { turnId } = await send("t-cx-stop");
    await recorder.until((e) => e.type === "turn.subtask" && (e as any).subtask.id === "child-3");
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(recorder.events.some((e) => e.type === "turn.completed")).toBe(false);
    expect(await instance.adapter.interruptTurn("t-cx-stop", turnId)).toMatchObject({ closeConfirmed: true });
    const done = (await recorder.until((e) => e.type === "turn.completed" && e.turnId === turnId)) as any;
    expect(done).toMatchObject({ ok: true, stopReason: "cancelled" });
    const last = (recorder.events.filter((e) => e.type === "turn.subtask").at(-1) as any).subtasks;
    expect(last).toMatchObject(Array(3).fill({ status: "stopped", endedAt: expect.any(Number) }));
    expect(recorder.events.some((e) => e.type === "runtime.error")).toBe(false);
  });

  it("distinguishes native Codex helper stops from a failure", async () => {
    process.env.FAKE_CODEX_BG_ASKS = "0";
    process.env.FAKE_CODEX_BG_TERMINALS = "1";
    const { turnId } = await send("t-cx-terminals");
    const terminal = await recorder.until(e => e.type === "turn.subtask" && e.subtask?.id === "child-3" && e.subtask.endedAt !== undefined);
    expect(terminal).toMatchObject({ subtasks: [
      { id: "child-1", status: "stopped" }, { id: "child-2", status: "failed" }, { id: "child-3", status: "stopped" },
    ] });
    await recorder.until(e => e.type === "turn.completed" && e.turnId === turnId);
  });

  // STOP1: a Stop on a held turn (the parent ended, its helpers run) ends as that Stop whichever path then settles it. The kill
  // is held so the app-server lives on after the Stop: its helpers (or the cap) end the turn afterwards,
  // the order in which these paths used to report the stopped turn as finished.
  // MAIN RULING INT-CONFLICT-DEFAULT 83a3a611ca / 870a5fcb77: Stop revokes protocol writes, including denies.
  // Use the real held-kill marker to release the fake helpers independently; retain every STOP1 assertion.
  const stopHeld = async (threadId: string) => {
    const gate = join(scratch, "held-stop");
    process.env.FAKE_CODEX_BG_STOP_GATE = gate;
    const { turnId } = await send(threadId);
    await recorder.until((e) => e.type === "request.opened" && e.threadId === threadId);
    const held: ChildProcess[] = [];
    const kill = vi.spyOn(procs, "killCliTree").mockImplementation((child) => { held.push(child); writeFileSync(gate, "stopped"); });
    const confirm = vi.spyOn(procs, "awaitCliTreeStopped").mockResolvedValue(true);
    try {
      await instance.adapter.interruptTurn(threadId, turnId);
      const done = (await recorder.until((e) => e.type === "turn.completed" && e.turnId === turnId)) as any;
      expect(held.length).toBeGreaterThan(0);
      expect(verdicts()).toEqual([]); // no post-Stop native reply was delivered
      return done;
    } finally {
      kill.mockRestore();
      confirm.mockRestore();
      for (const child of held) { procs.killCliTree(child); await procs.awaitCliTreeStopped(child); }
    }
  };

  it("a Stop on a held turn stays cancelled when the helpers finish after it (STOP1 race)", async () => {
    process.env.FAKE_CODEX_BG_ASKS = "1";
    const done = await stopHeld("t-cx-stop-race");
    expect(done).toMatchObject({ ok: true, stopReason: "cancelled" });
    expect(readFileSync(log, "utf8")).toContain("finished");
    expect(recorder.events.filter((e) => e.type === "turn.completed")).toHaveLength(1);
    expect(recorder.events.some((e) => e.type === "runtime.error")).toBe(false);
  });

  it("a Stop on a held turn stays cancelled when the parent answers its helpers after it (STOP1 race)", async () => {
    process.env.FAKE_CODEX_BG_ASKS = "1";
    process.env.FAKE_CODEX_BG_WAKE = "1";
    // a grace far past the fake's 30 ms wake, so the parent's reply (not the grace) is what ends the held turn
    process.env.MURAGE_CODEX_WAKE_GRACE_MS = "20000";
    const done = await stopHeld("t-cx-stop-wake");
    expect(done).toMatchObject({ ok: true, stopReason: "cancelled" });
    const reply = recorder.events.findIndex((e) => e.type === "item.completed" && e.itemType === "assistant_text" && e.text === "All helpers reported.");
    expect(reply).toBeGreaterThan(-1);
    expect(reply).toBeLessThan(recorder.events.findIndex((e) => e.type === "turn.completed"));
    expect(recorder.events.filter((e) => e.type === "turn.completed")).toHaveLength(1);
  });

  it("a Stop on a held turn is not turned into the background cap (STOP1 race)", async () => {
    process.env.FAKE_CODEX_BG_ASKS = "1";
    process.env.FAKE_CODEX_BG_HOLD = "1";
    process.env.MURAGE_BACKGROUND_CAP_MS = "1500";
    const done = await stopHeld("t-cx-stop-cap");
    expect(done).toMatchObject({ ok: true, stopReason: "cancelled" });
    expect(recorder.events.some((e) => e.type === "item.completed" && e.itemType === "assistant_text" && e.text.includes("Stopped waiting"))).toBe(false);
  });

  it("a helper finishing does not end the turn under an open card; the answer does", async () => {
    process.env.FAKE_CODEX_BG_ASKS = "1";
    process.env.FAKE_CODEX_BG_NO_WAIT = "1";
    onTestFinished(() => { delete process.env.FAKE_CODEX_BG_NO_WAIT; });
    const { turnId } = await send("t-cx-end-card");
    const card: any = await recorder.until((e) => e.type === "request.opened");
    await new Promise((resolve) => setTimeout(resolve, 900));
    expect(recorder.events.some((e) => e.type === "turn.completed" && e.turnId === turnId)).toBe(false);
    expect(recorder.events.some((e) => e.type === "request.resolved" && e.requestId === card.requestId)).toBe(false);
    await instance.adapter.respondToRequest("t-cx-end-card", card.requestId, { behavior: "allow" } as never);
    expect(await recorder.until((e) => e.type === "turn.completed" && e.turnId === turnId)).toMatchObject({ ok: true });
  });

  it("the cap comes round again while a helper's card is open, and ends the turn once it is answered", async () => {
    process.env.FAKE_CODEX_BG_HOLD = "1";
    process.env.FAKE_CODEX_BG_ASKS = "1";
    process.env.MURAGE_BACKGROUND_CAP_MS = "200";
    const { turnId } = await send("t-cx-cap-card");
    const card: any = await recorder.until((e) => e.type === "request.opened");
    await new Promise((resolve) => setTimeout(resolve, 900));
    expect(recorder.events.some((e) => e.type === "turn.completed" && e.turnId === turnId)).toBe(false);
    await instance.adapter.respondToRequest("t-cx-cap-card", card.requestId, { behavior: "deny" } as never);
    expect(await recorder.until((e) => e.type === "turn.completed" && e.turnId === turnId)).toMatchObject({ ok: true, stopReason: "background_wait_cap" });
  });

  it("ends at the cap with a plain note", async () => {
    process.env.FAKE_CODEX_BG_HOLD = "1";
    process.env.FAKE_CODEX_BG_ASKS = "0";
    process.env.MURAGE_BACKGROUND_CAP_MS = "200";
    const { turnId } = await send("t-cx-cap");
    const done = (await recorder.until((e) => e.type === "turn.completed" && e.turnId === turnId)) as any;
    expect(done).toMatchObject({ ok: true, stopReason: "background_wait_cap" });
    expect(recorder.events.some((e) => e.type === "item.completed" && e.itemType === "assistant_text" && e.text.includes("Stopped waiting"))).toBe(true);
  });

  it("a turn with no helpers settles at turn/completed exactly as before", async () => {
    const { turnId } = await send("t-cx-none", "plain turn");
    const done = (await recorder.until((e) => e.type === "turn.completed" && e.turnId === turnId)) as any;
    expect(done.ok).toBe(true);
    expect(recorder.events.some((e) => e.type === "turn.subtask")).toBe(false);
  });
});
