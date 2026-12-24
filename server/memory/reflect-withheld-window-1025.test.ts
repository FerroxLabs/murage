// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 1.0.25 q1025-reflectcause phase B: a Pip reflection window that holds a source the send gate withholds. The gate re-checks every shown
// source with memoryLookup (learning-send.ts heldRefsCurrent) and refuses the whole call on one that is not shown; the window reader admitted
// sources by their place and learnability only, so a deny mark a deleted conversation's walk left on one owner line (or a revoke still
// pending on it) refused every reflection of that thread before the engine, run after run (seandb copy: 208/208 shown sources withheld or
// pending, 12/12 runs "dropped before send ... cause=held-row"). Driven through runPipReflect, the production entry; the engine stub releases
// its request through the call's gate as every driver does. Synthetic fixture text only; no process and no network.
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DATA_DIR } from "../config.ts";
import { closeDatabase, database } from "../database.ts";
import { removeTempDirSync } from "../testing/cleanup.ts";
import { setMemoryCaptureRoster } from "./capture-scope.ts";
import { admissibleActionSources, admissibleActionSourcesSliced, admissibleOwnerSources, admissibleOwnerSourcesSliced } from "./pip-admission.ts";
import { maintainPip, pipReadHooks, readReflectState, resetPipPendingScans, runPipReflect, type ReflectBot, type ReflectDeps } from "./pip-reflect.ts";
import type { IsolationReport, TextOnlyTurnInput, TextOnlyTurnResult } from "./pip-transport.ts";
import { reconcileMemoryRoster } from "./policy.ts";
import { setMemoryMode } from "./repository.ts";
import { captureStoredMessage } from "./testing/captured-message.ts";

const T0 = 1_760_000_000_000, MIN = 60_000;
const roster = { bots: [{ id: "moss", threadId: "private" }], groups: [] as never[] };
beforeEach(() => {
  closeDatabase(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true });
  reconcileMemoryRoster(roster); setMemoryMode("active"); setMemoryCaptureRoster(() => roster as never); resetPipPendingScans();
});
afterEach(() => { setMemoryCaptureRoster(null); pipReadHooks.between = undefined; vi.restoreAllMocks(); closeDatabase(); });

const done = () => database().exec("UPDATE memory_jobs SET status='complete',cursor=100");
const NOTES = ["Alpha note.", "Bravo note.", "Charlie note."], ACTION = "zq_open_plan";
function seedConversation() {
  NOTES.forEach((text, i) => {
    captureStoredMessage(database(), "private", { id: `o${i + 1}`, at: T0 + i * MIN, role: "user", kind: "text", text, origin: "desktop" } as never); done();
    captureStoredMessage(database(), "private", { id: `b${i + 1}`, at: T0 + i * MIN + 1000, role: "bot", kind: "text", text: "Sure.", turnTerminal: true, from: { botId: "moss" } } as never); done();
  });
  // one completed action (capture.ts: an activity row with a tool result becomes a tool-outcome source labelled by the tool name)
  captureStoredMessage(database(), "private", { id: "t1", at: T0 + 2 * MIN + 2000, role: "bot", kind: "activity", text: "", tool: { name: ACTION, ok: true }, from: { botId: "moss" } } as never); done();
}
const sourceIdOf = (id: string) => `message:private:${id}`;
/** A content deny mark on a source (memory_deny_object, not audience-only), as a deleted conversation's walk leaves on a line it reached. */
const markSource = (id: string) => database().prepare("INSERT INTO memory_deny_object(kind,id,version,revoke_id) VALUES('source',?,0,9001)").run(sourceIdOf(id));
const iso: IsolationReport = { mcpServers: [], tools: [], homeNewFiles: [], cwdNewFiles: [], exited: true, initLine: true, stopReason: "end_turn" };
const empty = { proposals: [], stance: [], episode: null };
const validated = (): TextOnlyTurnResult => ({ text: JSON.stringify(empty), usage: { inputTokens: 100, outputTokens: 50 }, isolation: iso, verdict: { state: "validated", structured: empty } });

async function reflect(whileOut?: () => void) {
  const bot: ReflectBot = { id: "moss", name: "Moss", threadIds: ["private"], continuity: true, options: { reflect: true } };
  const sent: TextOnlyTurnInput[] = [], causes: Array<string | undefined> = [];
  const deps: ReflectDeps = {
    now: () => T0 + 60 * MIN, bootEpoch: { pid: 1, startedAt: 1 }, tmpBase: join(DATA_DIR, "pip-tmp"), bots: () => [bot], memoryMode: () => "active",
    resolveRoute: async () => ({
      fingerprint: "fp-1", engine: "Stub engine", kind: "cli", model: "stub-model",
      textOnlyTurn: async input => {
        const gate = input.transport?.gate;
        if (!gate) throw new Error("no gate");
        try { return await gate.send(() => { sent.push(input); whileOut?.(); return validated(); }); } finally { causes.push(gate.cause); }
      },
    }),
  };
  const lines: string[] = [];
  vi.spyOn(console, "info").mockImplementation((line: unknown) => { lines.push(String(line)); });
  const outcome = await runPipReflect(deps, undefined, new AbortController().signal);
  return { outcome, sent, causes, dropped: lines.filter(line => line.startsWith("[memory] learning call dropped before send")) };
}

describe("Pip reflection window: a source the send gate withholds is never shown, so the rest of the window reaches the engine", () => {
  it.each([
    // site S1 ownerRow (span read, pip-admission.ts): one owner line of the window carries a deny mark
    ["one owner line of the window carries a content deny mark", () => markSource("o2"), ["Alpha note.", "Charlie note."], ["Bravo note."]],
    // the same, on the first line: the window's oldest source is the withheld one (the cursor never moved past it on base)
    ["the oldest owner line of the window carries a content deny mark", () => markSource("o1"), ["Bravo note.", "Charlie note."], ["Alpha note."]],
    // site S2 actionRow (span read): the window's completed action carries a deny mark
    ["the window's completed action carries a content deny mark", () => markSource("t1"), NOTES, [ACTION]],
  ] as const)("%s: the request is sent without it, nothing is dropped", async (_name, withhold, kept, withheld) => {
    seedConversation(); withhold();
    const { sent, causes, dropped } = await reflect();
    expect(dropped, `gate cause=${causes.join(",")}`).toEqual([]);
    expect(sent).toHaveLength(1);
    for (const text of kept) expect(sent[0]!.text).toContain(text);
    for (const text of withheld) expect(sent[0]!.text).not.toContain(text);
  });
  it("every source of the window carries a deny mark: no request, nothing dropped, the run ends idle (no paid call, no refusal)", async () => {
    seedConversation(); ["o1", "o2", "o3", "t1"].forEach(markSource);
    const { outcome, sent, dropped } = await reflect();
    expect(dropped).toEqual([]);
    expect(sent).toHaveLength(0);
    expect(outcome.status).toBe("idle");
  });
  it("KEEP: with no mark the whole window is sent (the check withholds only what the gate withholds)", async () => {
    seedConversation();
    const { sent, dropped } = await reflect();
    expect(dropped).toEqual([]);
    expect(sent).toHaveLength(1);
    for (const text of [...NOTES, ACTION]) expect(sent[0]!.text).toContain(text);
  });
  // site S8 shownPager (readShownSliced at publication, readShownNow for a stored result): the window the request showed is re-read by
  // identity; a line marked while the request was out leaves that re-read, so the result shaped by it is never applied
  it("a line of the window is marked while the request is out: the result shaped by it is not applied; the next request leaves it out", async () => {
    seedConversation();
    let marks = 0;
    const { sent } = await reflect(() => { if (marks++ === 0) markSource("o2"); });
    expect(sent[0]?.text ?? "").toContain("Bravo note.");
    expect(sent.at(-1)!.text).not.toContain("Bravo note.");
  });
  // site S7: the one-turn lists (admissibleOwnerSources/admissibleActionSources) have no production caller (buildSnapshot and the full
  // reflectableThreads are test-only); they are the reference the sliced readers are compared against (pip-run-sliced), so they leave out
  // the same withheld sources
  it("KEEP: the one-turn reference lists leave out the same withheld sources as the sliced readers the run uses", async () => {
    seedConversation(); markSource("o2"); markSource("t1");
    const db = database(), q = { threadId: "private" }, ids = (rows: Array<{ sourceId: string }>) => rows.map(row => row.sourceId);
    const sliced = [...await admissibleOwnerSourcesSliced(db, "moss", q, async () => {}), ...await admissibleActionSourcesSliced(db, "moss", q, async () => {})];
    expect(ids(sliced)).toEqual([sourceIdOf("o1"), sourceIdOf("o3")]);
    expect(ids([...admissibleOwnerSources(db, "moss", q), ...admissibleActionSources(db, "moss", q)])).toEqual(ids(sliced));
  });
});

// site S8, second reader: readShownNow (pip-admission.ts) inside storedResultHolds (pip-reflect.ts:1820), the check every path that leaves a
// STORED result in place makes (keepStoredResultIfAdmitted): a moved read (noteReadMove :1620), a stop (revalidateStoredResult :1848) and the
// startup sweep (sweepUnadmittedResults :2156). A line of the window marked after conclusion stored the result, and before publication,
// leaves the stored window, so the stored result is cleared (result-revoked) and its words are never applied. The mark is written by a
// second connection, as a revoke walk writes it. The first call's result cites the whole window; every later call returns nothing.
describe("Pip reflection stored result: a line of its window marked after conclusion clears it on every path that keeps a stored result", () => {
  const WORDS = "kept apart";
  const family = () => readReflectState(database(), "moss").run?.families.lived;
  const bindingRow = () => String(database().prepare("SELECT intent FROM memory_scope_bindings WHERE id='pip-reflect:moss'").get()?.intent ?? "");
  const recordsWithWords = () => Number(database().prepare("SELECT count(*) AS n FROM memory_records WHERE text LIKE ?").get(`%${WORDS}%`)!.n);
  async function storedRig() {
    const bot: ReflectBot = { id: "moss", name: "Moss", threadIds: ["private"], continuity: true, options: { reflect: true } };
    const first = { proposals: [], stance: [], episode: { text: `The owner wrote three notes and asked that each be ${WORDS}.`, sourceIds: ["o1", "o2", "o3"].map(sourceIdOf) } };
    let calls = 0;
    const answer = (): TextOnlyTurnResult => { const v = calls++ === 0 ? first : empty; return { ...validated(), text: JSON.stringify(v), verdict: { state: "validated", structured: v } }; };
    const deps: ReflectDeps = {
      now: () => T0 + 60 * MIN, bootEpoch: { pid: 1, startedAt: 1 }, tmpBase: join(DATA_DIR, "pip-tmp"), bots: () => [bot], memoryMode: () => "active",
      resolveRoute: async () => ({
        fingerprint: "fp-1", engine: "Stub engine", kind: "cli", model: "stub-model",
        textOnlyTurn: async input => { const gate = input.transport?.gate; if (!gate) throw new Error("no gate"); return gate.send(answer); },
      }),
    };
    const { DatabaseSync } = await import("node:sqlite");
    const other = new DatabaseSync(join(DATA_DIR, "messages.db"));
    const mark = (id: string) => other.prepare("INSERT INTO memory_deny_object(kind,id,version,revoke_id) VALUES('source',?,0,9001)").run(sourceIdOf(id));
    other.exec("CREATE TABLE IF NOT EXISTS zz_unrelated(x)");
    const touch = () => other.prepare("INSERT INTO zz_unrelated VALUES(1)").run();
    return { deps, mark, touch, calls: () => calls, close: () => other.close() };
  }
  /** Runs `at` once, at the first hand-back while the family is validated with its result stored (after conclusion, before publication). */
  let stored: boolean | undefined;
  function whileStored(at: () => void) {
    stored = undefined;
    pipReadHooks.between = () => { const f = family(); if (stored !== undefined || f?.state !== "validated" || f.resultAdmitted !== true) return; stored = bindingRow().includes(WORDS); at(); };
    return () => stored;
  }
  const cleared = { state: "pending", attempt: 2, reason: "result-revoked" };
  it.each([
    // noteReadMove :1620: the mark's commit moves publication's read; the stored result is kept only if its window still holds
    ["moved read (noteReadMove)", "result-revoked", async (r: Awaited<ReturnType<typeof storedRig>>) => {
      whileStored(() => r.mark("o2"));
      const outcome = await runPipReflect(r.deps, undefined, new AbortController().signal);
      return { outcome, after: family() };
    }],
    // revalidateStoredResult :1848: a stop before publication finished
    ["stop (revalidateStoredResult)", "cancelled", async (r: Awaited<ReturnType<typeof storedRig>>) => {
      const stop = new AbortController();
      whileStored(() => { r.mark("o2"); stop.abort(); });
      const outcome = await runPipReflect(r.deps, undefined, stop.signal);
      return { outcome, after: family() };
    }],
    // sweepUnadmittedResults :2156: the process died after the mark; the row on disk is the one conclusion stored; the startup sweep runs
    ["restart (startup sweep)", "cancelled", async (r: Awaited<ReturnType<typeof storedRig>>) => {
      const stop = new AbortController();
      let row = "";
      whileStored(() => { r.mark("o2"); row = bindingRow(); stop.abort(); });
      const outcome = await runPipReflect(r.deps, undefined, stop.signal);
      database().prepare("UPDATE memory_scope_bindings SET intent=? WHERE id='pip-reflect:moss'").run(row);
      expect(JSON.parse(row).run.families.lived.resultAdmitted).toBe(true);
      pipReadHooks.between = undefined;
      await maintainPip(r.deps, { startup: true });
      return { outcome, after: family() };
    }],
  ] as const)("%s: the stored result is cleared (result-revoked), its words are never applied", async (_name, reason, path) => {
    seedConversation();
    const r = await storedRig();
    try {
      const { outcome, after } = await path(r);
      expect(stored).toBe(true);
      expect(after).toMatchObject(cleared);
      expect(after?.result).toBeUndefined();
      expect(outcome).toMatchObject({ status: "uncertain", reason });
      expect(r.calls()).toBe(1);
      pipReadHooks.between = undefined;
      for (let pass = 0; pass < 4 && family()?.state !== undefined && recordsWithWords() === 0; pass++) await runPipReflect(r.deps, undefined, new AbortController().signal);
      expect(recordsWithWords()).toBe(0);
      expect(bindingRow()).not.toContain(WORDS);
    } finally { r.close(); }
  });
  it("KEEP: no mark: the stored result survives a stop and the startup sweep, and is published without a second call", async () => {
    seedConversation();
    const r = await storedRig();
    try {
      const stop = new AbortController();
      const stored = whileStored(() => stop.abort());
      await runPipReflect(r.deps, undefined, stop.signal);
      expect(stored()).toBe(true);
      pipReadHooks.between = undefined;
      await maintainPip(r.deps, { startup: true });
      expect(family()).toMatchObject({ state: "validated", attempt: 1, resultAdmitted: true });
      await runPipReflect(r.deps, undefined, new AbortController().signal);
      expect(r.calls()).toBe(1);
      expect(recordsWithWords()).toBe(1);
    } finally { r.close(); }
  });
  it("KEEP: no mark, an unrelated commit moves publication's read: the stored result is kept (noteReadMove) and published without a second call", async () => {
    seedConversation();
    const r = await storedRig();
    try {
      whileStored(() => r.touch());
      const outcome = await runPipReflect(r.deps, undefined, new AbortController().signal);
      expect(stored).toBe(true);
      expect(family()).toMatchObject({ state: "validated", attempt: 1, resultAdmitted: true });
      expect(outcome).toMatchObject({ status: "uncertain", reason: "read-moved" });
      pipReadHooks.between = undefined;
      await runPipReflect(r.deps, undefined, new AbortController().signal);
      expect(r.calls()).toBe(1);
      expect(recordsWithWords()).toBe(1);
    } finally { r.close(); }
  });
});
