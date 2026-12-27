// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// GAPCHECK row 5 (q1024-memforget): a memory the owner forgets on the Memory screen is not recalled anywhere. Entered through the
// screen's own route (memoryOwnerRoute "/api/memory/action" forget), with the app's own forgotten-messages hook and the real Flux forget
// worker; only Flux itself is a fake endpoint. The forgotten turn's capture is forgotten at Flux by id (the other turn's is not), and the
// bot is told it cannot forget a saved memory itself. Forget no longer rewrites the bot's notebook (MAIN :17234 (1), fd-forgetsimple3 E9:
// the notebook witnesses W3, W5, W10 and W11 were deleted; server/memory/forgetsimple-1025.test.ts witnesses that the notebook is left).
import { chmodSync, mkdirSync, readFileSync } from "node:fs"; import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DATA_DIR } from "./config.ts";
import { resetDataRootsForTest } from "./data-roots.ts";
import { closeDatabase, database } from "./database.ts";
import { FluxMemoryCapture } from "./flux-memory-capture.ts";
import { setFluxMemorySettings } from "./flux-memory-headers.ts";
import { FluxMemoryForget } from "./flux-memory-forget.ts";
import { stopWalMaintenance } from "./wal-maintenance.ts";
import { inspectInstallationDatabase } from "./installation-database-snapshot.ts";
import { initializeImageLibrary } from "./image-operations-schema.ts";
import { recordPromptBlockSave } from "./image-library-shown.ts";
import { downgradeInstallationMemorySchema } from "./installation-memory-downgrade.ts";
import { installationRecoveryCommand } from "./installation-recovery-command.ts";
import { fluxKeyFingerprint, initializeFluxSpaces, noteFluxCaptureAccepted, noteFluxSpaceUsed } from "./flux-memory-spaces.ts";
import { forgottenMessagesHook } from "./forgotten-messages-hook.ts";
import { InternalCapabilities } from "./internal-capabilities.ts";
import { approveMemory, ownerMemoryTicket, saveMemoryCandidate } from "./memory/authority.ts";
import { buildMemoryBundle } from "./memory/bundle.ts";
import { captureSource } from "./memory/capture.ts";
import { captureWork } from "./memory/chunks.ts";
import { claimMemoryJob, publishMemoryWork } from "./memory/jobs.ts";
import { drainRevokeMarker, runRevocationJobsNow } from "./memory/memory-revocation.ts";
import { LineageAllowance } from "./memory/replay-lineage.ts";
import { searchMemory, type MemorySearchBridge } from "./memory/search.ts";
import { setMemoryCaptureRoster } from "./memory/capture-scope.ts";
import { onMemoryMessagesForgotten } from "./memory/forget.ts";
import { initializeForgetTables, noteForgottenPhrases, putOwed } from "./memory/forgotten-phrases.ts";
import { noteProjectForget } from "./project-forget.ts";
import { reconcileInterruptedMemoryTurns, recordMemorySettlement } from "./memory/settlement.ts";
import { reconcileMemoryRoster, type MemoryRoster } from "./memory/policy.ts";
import { setMemoryMode } from "./memory/repository.ts";
import { memoryOwnerRoute } from "./memory/settings.ts";
import { fixtureMemoryAccess as memoryAccess } from "./testing/recall-access-fixture.ts";
import { removeTempDirSync } from "./testing/cleanup.ts";
import { useOutsideStoreFixture } from "./testing/outside-store-fixture.ts";
import { memorySystemPrompt, notebookRoot, writeMemoryFile } from "./workspace.ts";

const NOW = Date.now() - 3_600_000;
const KEY = "fx-test-key-forget";
const THREAD = "finch-direct";
const roster: MemoryRoster = { bots: [{ id: "finch", threadId: THREAD }], groups: [] };
let woke = 0;
useOutsideStoreFixture();

beforeEach(() => {
  closeDatabase(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true }); resetDataRootsForTest();
  setMemoryCaptureRoster(() => roster); setMemoryMode("active"); reconcileMemoryRoster(roster);
  setFluxMemorySettings({ external: true }); // the owner saved "Use Flux memory" on (off until saved on, H06)
  woke = 0;
  // the hook the app registers (server/index.ts onMemoryMessagesForgotten)
  onMemoryMessagesForgotten(forgottenMessagesHook({
    roster: () => roster,
    messageAt: (db, thread, id) => (db.prepare("SELECT at FROM messages WHERE thread_id=? AND id=?").get(thread, id) as { at?: number } | undefined)?.at,
    fluxForgetOwed: () => { woke++; },
  }));
});
afterEach(() => { onMemoryMessagesForgotten(null); setFluxMemorySettings({}); });

function say(id: string, at: number, text: string, turnId?: string) {
  database().prepare("INSERT INTO messages(thread_id, id, at, role, kind, text, json) VALUES(?,?,?,'user','text',?,?)").run(THREAD, id, at, text, JSON.stringify({ id, role: "user", kind: "text", text, at }));
  captureSource(database(), { id: `message:${THREAD}:${id}`, threadId: THREAD, messageId: id, turnId, kind: "text", speaker: "owner", outcome: "recorded", text });
}

/** Two owner turns, each captured to the bot's Flux space after it (the receipt Flux answered with). */
function twoCapturedTurns(): string {
  const db = database(); initializeFluxSpaces(db);
  const fp = fluxKeyFingerprint(KEY);
  say("m-locker", NOW, "My locker code is 4417.");
  const target = noteFluxSpaceUsed(db, THREAD, "finch", fp, NOW + 1_000)!;
  noteFluxCaptureAccepted(db, { threadId: THREAD, botId: "finch", keyFp: fp, space: target.space, tag: target.tag, sourceId: "cap-locker", messageId: "m-locker", turnId: "t-locker" }, NOW + 5_000);
  say("m-fern", NOW + 60_000, "The plant on my desk is a fern.");
  noteFluxCaptureAccepted(db, { threadId: THREAD, botId: "finch", keyFp: fp, space: target.space, tag: target.tag, sourceId: "cap-fern", messageId: "m-fern", turnId: "t-fern" }, NOW + 65_000);
  return target.space;
}

function fluxWorker(calls: Array<{ method: string; url: string; body: unknown }>) {
  return new FluxMemoryForget({
    db: () => database(), key: () => KEY, busy: () => false,
    now: () => Date.now() + 60_000, setTimer: () => null, clearTimer: () => {}, log: () => {},
    fetch: (async (url: string, init: RequestInit) => {
      calls.push({ method: String(init.method), url: String(url), body: init.body ? JSON.parse(String(init.body)) : null });
      return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
    }) as unknown as typeof fetch,
  });
}

/** MAIN-RULING 2026-11-28T16:44Z on :9879: a pre-build capture carries no id, and no time window places it, so the forgotten message's thread is forgotten
 * WHOLE in Flux (POST /spaces/{space}/forget {thread}), toward deleting more, never less. What the worker sent that forgets a thread. */
const wholeThread = (calls: Array<{ method: string; url: string; body: unknown }>) => calls.filter(call => call.method === "POST" && call.url.endsWith("/forget") && typeof (call.body as { thread?: unknown } | null)?.thread === "string").map(() => "thread");
const byId = (calls: Array<{ method: string; url: string; body: unknown }>) => calls.flatMap(call => (call.body as { source_ids?: string[] } | null)?.source_ids ?? []);
const forget = (body: Record<string, unknown>) => memoryOwnerRoute("/api/memory/action", { action: "forget", ...body }, ownerMemoryTicket(), roster);

it("W1 Forget of one memory's message forgets that turn's Flux capture by id, and only that one", async () => {
  const space = twoCapturedTurns();
  await forget({ kind: "source", id: `message:${THREAD}:m-locker` });
  const calls: Array<{ method: string; url: string; body: unknown }> = [];
  await fluxWorker(calls).tick();
  expect(calls).toEqual([{ method: "POST", url: `https://api.fluxrouter.ai/v1/memory/spaces/${encodeURIComponent(space)}/forget`, body: { source_ids: ["cap-locker"] } }]);
  expect(woke).toBe(1);
  // done: nothing is asked again
  await fluxWorker(calls).tick();
  expect(calls.length).toBe(1);
});

it("W2 Forget of a saved memory resting on the message reaches Flux the same way", async () => {
  const space = twoCapturedTurns();
  const registry = new InternalCapabilities(); registry.begin("finch", THREAD, "g");
  const access = memoryAccess(registry, registry.resolve(`Bearer ${registry.mint({ botId: "finch", threadId: THREAD, generation: "g", depth: 0, kind: "memory", skillAuthoring: false })}`)!, () => roster);
  const record = saveMemoryCandidate("My locker code is 4417.", [{ sourceId: `message:${THREAD}:m-locker`, revision: 1, startByte: 0, endByte: 23 }], "k", access);
  await forget({ kind: "record", id: record });
  const calls: Array<{ method: string; url: string; body: unknown }> = [];
  await fluxWorker(calls).tick();
  expect(calls.map(call => [call.url.endsWith(`/spaces/${encodeURIComponent(space)}/forget`), call.body])).toEqual([[true, { source_ids: ["cap-locker"] }]]);
});

it("W4 the bot is told to forget a saved memory with memory_forget when the owner asks (core on), and where the owner does it otherwise, with or without file tools (q1024-forgettool: was \"cannot forget\", TOOLAUDIT-B H2; FORGETOFFER :32233 core off)", () => {
  expect(memorySystemPrompt("finch")).toContain("When the owner asks you to forget something, say nothing was forgotten and point to Settings > Memory, where the owner chooses Forget.");
  // MAIN-RULING FORGETOFFER (board :32233): with the core off memory_forget is not offered (drivers/memory-proxy.ts), so no prompt names it;
  // with the core on the FORGET-SIMPLE text stays as it was, its refusal sentence included
  expect(memorySystemPrompt("finch"), "W4 core off: memory_forget never named").not.toContain("memory_forget");
  vi.stubEnv("MURAGE_MEMCORE", "1");
  try {
    expect(memorySystemPrompt("finch"), "W4 core on: unchanged").toContain("call memory_forget with words: the name, number or phrase itself as it was said");
    expect(memorySystemPrompt("finch")).toContain("If the tool refuses, say nothing was forgotten and point to Settings > Memory.");
  } finally { vi.unstubAllEnvs(); }
  writeMemoryFile("wren", "# Memory\n\n- The owner keeps a fern on the desk.\n");
  expect(memorySystemPrompt("wren", { fileTools: false })).toContain("When the owner asks you to forget something, say nothing was forgotten and point to Settings > Memory, where the owner chooses Forget.");
});

it("W6 a message that was never captured sends nothing to Flux (only the captured one forgotten beside it is sent)", async () => {
  twoCapturedTurns();
  say("m-quiet", NOW + 30_000, "My spare key is under the blue pot.");
  await forget({ kind: "source", id: `message:${THREAD}:m-quiet` }); await forget({ kind: "source", id: `message:${THREAD}:m-locker` });
  const calls: Array<{ method: string; url: string; body: unknown }> = [];
  await fluxWorker(calls).tick();
  expect(calls.map(call => call.body)).toEqual([{ source_ids: ["cap-locker"] }]);
});

it("W7 a capture that lands after the Forget (its turn was still running) is forgotten when it lands", async () => {
  const db = database(); initializeFluxSpaces(db);
  const fp = fluxKeyFingerprint(KEY);
  say("m-late", NOW, "My gate code is 9021.");
  const target = noteFluxSpaceUsed(db, THREAD, "finch", fp, NOW + 1_000)!;
  await forget({ kind: "source", id: `message:${THREAD}:m-late` });
  const calls: Array<{ method: string; url: string; body: unknown }> = [];
  await fluxWorker(calls).tick();
  expect(calls).toEqual([]);
  // the turn finishes and Flux accepts its capture now: the forget is owed again at once
  expect(noteFluxCaptureAccepted(db, { threadId: THREAD, botId: "finch", keyFp: fp, space: target.space, tag: target.tag, sourceId: "cap-late", messageId: "m-late", turnId: "t-late" })).toBe(true);
  await fluxWorker(calls).tick();
  expect(calls.map(call => call.body)).toEqual([{ source_ids: ["cap-late"] }]);
});

it("W8 a capture written before receipts named their message is forgotten with its whole thread (no time window places it)", async () => {
  const db = database(); initializeFluxSpaces(db);
  const fp = fluxKeyFingerprint(KEY);
  say("m-old", NOW, "My old locker code is 3310.");
  const target = noteFluxSpaceUsed(db, THREAD, "finch", fp, NOW + 1_000)!;
  answered("t-old", NOW + 3_000);
  noteFluxCaptureAccepted(db, { threadId: THREAD, botId: "finch", keyFp: fp, space: target.space, tag: target.tag, sourceId: "cap-old" }, NOW + 5_000);
  say("m-next", NOW + 60_000, "The plant on my desk is a fern.");
  released({ "m-old": "t-old", "m-next": "t-next" });
  answered("t-next", NOW + 63_000);
  noteFluxCaptureAccepted(db, { threadId: THREAD, botId: "finch", keyFp: fp, space: target.space, tag: target.tag, sourceId: "cap-next" }, NOW + 65_000);
  await forget({ kind: "source", id: `message:${THREAD}:m-old` });
  const calls: Array<{ method: string; url: string; body: unknown }> = [];
  await fluxWorker(calls).tick();
  expect(wholeThread(calls), "the thread is forgotten whole in Flux; no id-less capture is picked by time").toEqual(["thread"]);
  expect(byId(calls)).toEqual([]);
});

it("W9 a Forget before the chat's first capture is honoured when that capture lands", async () => {
  const db = database(); initializeFluxSpaces(db);
  const fp = fluxKeyFingerprint(KEY);
  say("m-first", NOW, "My door code is 7788.");
  await forget({ kind: "source", id: `message:${THREAD}:m-first` });
  const target = noteFluxSpaceUsed(db, THREAD, "finch", fp)!;
  expect(noteFluxCaptureAccepted(db, { threadId: THREAD, botId: "finch", keyFp: fp, space: target.space, tag: target.tag, sourceId: "cap-first", messageId: "m-first", turnId: "t-first" })).toBe(true);
  const calls: Array<{ method: string; url: string; body: unknown }> = [];
  await fluxWorker(calls).tick();
  expect(calls.map(call => call.body)).toEqual([{ source_ids: ["cap-first"] }]);
});

it("W12 an engine without file tools and an empty notebook (Grok, Box Agent) is told where saved memories are forgotten", () => {
  expect(memorySystemPrompt("robin", { fileTools: false })).toContain("When the owner asks you to forget something, say nothing was forgotten and point to Settings > Memory, where the owner chooses Forget.");
});

/** The schema objects of messages.db (name -> SQL). */
const objectsOf = (db: DatabaseSync) => new Map((db.prepare("SELECT name, sql FROM sqlite_schema WHERE sql IS NOT NULL").all() as Array<{ name: string; sql: string }>).map(row => [row.name, row.sql]));

it("W13 after a Forget, the backup/restore database check (inspectInstallationDatabase) still accepts messages.db", async () => {
  twoCapturedTurns();
  writeMemoryFile("finch", "# Memory\n\n- My locker code is 4417.\n");
  await forget({ kind: "source", id: `message:${THREAD}:m-locker` });
  const db = database();
  expect(objectsOf(db).has("flux_mem_forget_msg")).toBe(true);
  let refused: unknown = null;
  try { inspectInstallationDatabase(db); } catch (error) { refused = String((error as Error).message ?? error); }
  expect(refused).toBe(null);
});

it("W14 an archive made by 1.0.23 (Flux receipts without message/turn ids, no forget tables) is still accepted", async () => {
  twoCapturedTurns();
  const file = join(DATA_DIR, "archive-1023.db");
  database().exec(`VACUUM INTO '${file}'`);
  const archive = new DatabaseSync(file);
  try {
    // the 1.0.23 shape: the receipt table as it was created, without the columns and indexes this build appends
    archive.exec("DROP INDEX flux_mem_receipt_msg; DROP INDEX flux_mem_receipt_turn; ALTER TABLE flux_mem_receipt DROP COLUMN turn_id; ALTER TABLE flux_mem_receipt DROP COLUMN message_id; DROP TABLE IF EXISTS flux_mem_forget_msg; DROP TABLE IF EXISTS notebook_forget_owed");
    let refused: unknown = null;
    try { inspectInstallationDatabase(archive); } catch (error) { refused = String((error as Error).message ?? error); }
    expect(refused).toBe(null);
  } finally { archive.close(); }
});

it("W15 the step back to an older release drops both forget tables (no Flux capture left to wait for)", async () => {
  say("m-first", NOW, "My door code is 7788.");
  writeMemoryFile("finch", "# Memory\n\n- My door code is 7788.\n");
  chmodSync(notebookRoot("finch"), 0o500);
  try { await forget({ kind: "source", id: `message:${THREAD}:m-first` }); } finally { chmodSync(notebookRoot("finch"), 0o700); }
  expect(objectsOf(database()).has("flux_mem_forget_msg")).toBe(true);
  closeDatabase();
  expect(await downgradeInstallationMemorySchema(DATA_DIR, 13, { testOnlyBefore102: true }).then(() => null, (error: Error) => String(error.message))).toBe(null);
  const after = new DatabaseSync(join(DATA_DIR, "messages.db"), { readOnly: true });
  try { expect([...objectsOf(after).keys()].filter(name => name === "flux_mem_forget_msg" || name === "notebook_forget_owed")).toEqual([]); } finally { after.close(); }
});

// MAIN :27231: removing a populated phrase list lets background learning retain forgotten words again.
it("W15-WORDS preserves the phrase list and pending cleanup together", async () => {
  const db = database();
  initializeForgetTables(db);
  noteForgottenPhrases(db, "finch", ["door code"]);
  putOwed(db, "finch", "d", 1);
  closeDatabase();
  // closeDatabase() lets the log checkpointer leave on its own, and as the last connection it may still fold the log into the file.
  expect(await stopWalMaintenance()).toBe(true);
  const file = join(DATA_DIR, "messages.db");
  const before = readFileSync(file);
  const error = await installationRecoveryCommand(["memory-downgrade", "--data-dir", DATA_DIR, "--to", "13"])
    .then(() => null, failure => failure.code);
  expect({ error, unchanged: before.equals(readFileSync(file)) }).toEqual({ error: "DOWNGRADE_PRESERVATION_FAILED", unchanged: true });
});

it("W15-WORDS the step back to an older release drops the empty words-forget tables (forgotten_phrases, forget_owed)", async () => {
  initializeForgetTables(database());
  closeDatabase();
  const error = await downgradeInstallationMemorySchema(DATA_DIR, 13, { testOnlyBefore102: true }).then(() => null, (failure: Error) => String(failure.message));
  const after = new DatabaseSync(join(DATA_DIR, "messages.db"), { readOnly: true });
  try { expect({ error, left: [...objectsOf(after).keys()].filter(name => name === "forgotten_phrases" || name === "forget_owed") }, "W15-WORDS after the step back").toEqual({ error: null, left: [] }); } finally { after.close(); }
});

// q1026-projreds group 1: the project Forget clock (1.0.26, project-forget.ts) is newer than every downgrade target as well; left behind,
// the older release's inspector refuses the whole file, so an owner cannot go back. Setup: the clock made by its own writer after a Forget.
it("W15-PROJCLOCK the step back to an older release drops the project Forget clock", async () => {
  const db = database();
  noteProjectForget(db);
  expect(objectsOf(db).has("project_forget_clock")).toBe(true);
  closeDatabase();
  const error = await downgradeInstallationMemorySchema(DATA_DIR, 13, { testOnlyBefore102: true }).then(() => null, (failure: Error) => String(failure.message));
  const after = new DatabaseSync(join(DATA_DIR, "messages.db"), { readOnly: true });
  try { expect({ error, left: [...objectsOf(after).keys()].filter(name => name === "project_forget_clock") }, "W15-PROJCLOCK after the step back").toEqual({ error: null, left: [] }); } finally { after.close(); }
});

// q1026-l5revokewalk r22 (M21 self-review H): the table that keeps which turn saved a prompt block version (1.0.26, image-library-shown.ts)
// is newer than every downgrade target, so the step back drops it with the words-forget tables. Setup: one save row by its own writer.
// Pre-fix c05ed10bce: the table is left behind for the older release.
it("W15-M21 the step back to an older release drops the prompt block save table (image_prompt_block_saves)", async () => {
  const db = database();
  initializeImageLibrary(db);
  recordPromptBlockSave(db, "block-1", { threadId: "thread-1", turnLsn: 7 } as Parameters<typeof recordPromptBlockSave>[2]);
  expect(db.prepare("SELECT count(*) AS n FROM image_prompt_block_saves").get()).toEqual({ n: 1 });
  closeDatabase();
  const error = await downgradeInstallationMemorySchema(DATA_DIR, 13, { testOnlyBefore102: true }).then(() => null, (failure: Error) => String(failure.message));
  const after = new DatabaseSync(join(DATA_DIR, "messages.db"), { readOnly: true });
  try { expect({ error, left: [...objectsOf(after).keys()].filter(name => name === "image_prompt_block_saves") }, "W15-M21 after the step back").toEqual({ error: null, left: [] }); } finally { after.close(); }
});

it("W16 a capture written before receipts named their message, landing after a steer in the same turn, is still forgotten, with its whole thread", async () => {
  const db = database(); initializeFluxSpaces(db);
  const fp = fluxKeyFingerprint(KEY);
  say("m-old", NOW, "My old locker code is 3310.");
  const target = noteFluxSpaceUsed(db, THREAD, "finch", fp, NOW + 1_000)!;
  // the owner adds a line while the turn still runs; the turn's capture lands after it. The app names the turn each owner message was
  // released to on its row (index.ts dispatchedIn): the steer went into m-old's turn
  say("m-steer", NOW + 2_000, "and keep it short");
  released({ "m-old": "t-old", "m-steer": "t-old" });
  answered("t-old", NOW + 4_000);
  noteFluxCaptureAccepted(db, { threadId: THREAD, botId: "finch", keyFp: fp, space: target.space, tag: target.tag, sourceId: "cap-old" }, NOW + 5_000);
  say("m-next", NOW + 60_000, "The plant on my desk is a fern.");
  released({ "m-next": "t-next" });
  answered("t-next", NOW + 63_000);
  noteFluxCaptureAccepted(db, { threadId: THREAD, botId: "finch", keyFp: fp, space: target.space, tag: target.tag, sourceId: "cap-next" }, NOW + 65_000);
  await forget({ kind: "source", id: `message:${THREAD}:m-old` });
  const calls: Array<{ method: string; url: string; body: unknown }> = [];
  await fluxWorker(calls).tick();
  expect(wholeThread(calls), "the thread is forgotten whole in Flux; no id-less capture is picked by time").toEqual(["thread"]);
  expect(byId(calls)).toEqual([]);
});

/** The turn each owner message was released to, as index.ts writes it on the message row (dispatchedIn). */
function released(turns: Record<string, string>) {
  for (const [id, turn] of Object.entries(turns)) database().prepare("UPDATE messages SET json=json_set(json, '$.dispatchedIn', ?) WHERE thread_id=? AND id=?").run(turn, THREAD, id);
}

/** The turn's terminal reply row (store.ts markTerminalAssistantMessage): the app marks it when the turn settles, before the capture is sent. */
function answered(turn: string, at: number) {
  const id = `r-${turn}`;
  database().prepare("INSERT INTO messages(thread_id, id, at, role, kind, text, json) VALUES(?,?,?,'bot','text',?,?)").run(THREAD, id, at, "Noted.", JSON.stringify({ id, role: "bot", kind: "text", text: "Noted.", at, turnId: turn, turnTerminal: true }));
}

// ASTRA n4:9624 (bc8f2aae2b, flux-memory-spaces.ts:302): a capture written before receipts named their message is matched only inside the
// forgotten message's own turn window, never the thread's next such capture wherever it landed (MAIN-RULING memroot (2))
it("W25 a pre-build capture of a later turn is forgotten with the thread, whatever turn it came from", async () => {
  const db = database(); initializeFluxSpaces(db);
  const fp = fluxKeyFingerprint(KEY);
  say("m-old", NOW, "My old locker code is 3310.");
  const target = noteFluxSpaceUsed(db, THREAD, "finch", fp, NOW + 1_000)!;
  // m-old's turn ended without a capture; the next owner message's turn wrote one
  answered("t-old", NOW + 3_000);
  say("m-next", NOW + 60_000, "The plant on my desk is a fern.");
  released({ "m-old": "t-old", "m-next": "t-next" });
  answered("t-next", NOW + 63_000);
  noteFluxCaptureAccepted(db, { threadId: THREAD, botId: "finch", keyFp: fp, space: target.space, tag: target.tag, sourceId: "cap-next" }, NOW + 65_000);
  await forget({ kind: "source", id: `message:${THREAD}:m-old` });
  const calls: Array<{ method: string; url: string; body: unknown }> = [];
  await fluxWorker(calls).tick();
  expect(wholeThread(calls), "the thread is forgotten whole in Flux; no id-less capture is picked by time").toEqual(["thread"]);
  expect(byId(calls)).toEqual([]);
});

it("W26 a forgotten steer never takes the capture of a later turn whose owner message was queued before the steer", async () => {
  const db = database(); initializeFluxSpaces(db);
  const fp = fluxKeyFingerprint(KEY);
  say("m-old", NOW, "Book the table for Friday.");
  const target = noteFluxSpaceUsed(db, THREAD, "finch", fp, NOW + 1_000)!;
  // while m-old's turn runs the owner queues m-queued for the next turn, then steers the running turn; m-queued's turn captures later
  say("m-queued", NOW + 1_500, "The plant on my desk is a fern.");
  say("m-steer", NOW + 2_000, "and my old locker code is 3310");
  released({ "m-old": "t-old", "m-steer": "t-old", "m-queued": "t-next" });
  answered("t-old", NOW + 4_000);
  noteFluxCaptureAccepted(db, { threadId: THREAD, botId: "finch", keyFp: fp, space: target.space, tag: target.tag, sourceId: "cap-old" }, NOW + 5_000);
  answered("t-next", NOW + 64_000);
  noteFluxCaptureAccepted(db, { threadId: THREAD, botId: "finch", keyFp: fp, space: target.space, tag: target.tag, sourceId: "cap-next" }, NOW + 65_000);
  await forget({ kind: "source", id: `message:${THREAD}:m-steer` });
  const calls: Array<{ method: string; url: string; body: unknown }> = [];
  await fluxWorker(calls).tick();
  expect(calls.flatMap(call => (call.body as { source_ids?: string[] }).source_ids ?? []), "the queued message's turn capture stays").not.toContain("cap-next");
});

it("W27 a forgotten message queued while an earlier turn ran never takes the earlier turn's pre-build capture that landed after it", async () => {
  const db = database(); initializeFluxSpaces(db);
  const fp = fluxKeyFingerprint(KEY);
  say("m-old", NOW, "Book the table for Friday.");
  const target = noteFluxSpaceUsed(db, THREAD, "finch", fp, NOW + 1_000)!;
  // while m-old's turn runs the owner queues m-queued for the next turn; m-old's capture lands after it, then m-queued's turn captures
  say("m-queued", NOW + 1_500, "My old locker code is 3310.");
  released({ "m-old": "t-old", "m-queued": "t-next" });
  answered("t-old", NOW + 4_000);
  noteFluxCaptureAccepted(db, { threadId: THREAD, botId: "finch", keyFp: fp, space: target.space, tag: target.tag, sourceId: "cap-old" }, NOW + 5_000);
  answered("t-next", NOW + 64_000);
  noteFluxCaptureAccepted(db, { threadId: THREAD, botId: "finch", keyFp: fp, space: target.space, tag: target.tag, sourceId: "cap-next" }, NOW + 65_000);
  await forget({ kind: "source", id: `message:${THREAD}:m-queued` });
  const calls: Array<{ method: string; url: string; body: unknown }> = [];
  await fluxWorker(calls).tick();
  expect(calls.flatMap(call => (call.body as { source_ids?: string[] }).source_ids ?? []), "m-old's capture stays").not.toContain("cap-old");
});

it("W28 two messages queued during one turn: forgetting the second never takes the first queued turn's pre-build capture", async () => {
  const db = database(); initializeFluxSpaces(db);
  const fp = fluxKeyFingerprint(KEY);
  say("m-a", NOW, "Book the table for Friday.");
  const target = noteFluxSpaceUsed(db, THREAD, "finch", fp, NOW + 500)!;
  // m-b and m-c are queued for their own turns while m-a's runs; all three captures land after m-c was written
  say("m-b", NOW + 1_000, "The plant on my desk is a fern.");
  say("m-c", NOW + 1_500, "My old locker code is 3310.");
  released({ "m-a": "t-a", "m-b": "t-b", "m-c": "t-c" });
  answered("t-a", NOW + 4_000); answered("t-b", NOW + 28_000); answered("t-c", NOW + 58_000);
  for (const [id, at] of [["cap-a", 5_000], ["cap-b", 30_000], ["cap-c", 60_000]] as const)
    noteFluxCaptureAccepted(db, { threadId: THREAD, botId: "finch", keyFp: fp, space: target.space, tag: target.tag, sourceId: id }, NOW + at);
  await forget({ kind: "source", id: `message:${THREAD}:m-c` });
  const calls: Array<{ method: string; url: string; body: unknown }> = [];
  await fluxWorker(calls).tick();
  const sent = calls.flatMap(call => (call.body as { source_ids?: string[] }).source_ids ?? []);
  expect({ a: sent.includes("cap-a"), b: sent.includes("cap-b") }, "the other turns' captures stay").toEqual({ a: false, b: false });
});

// FABLE n4:9888 H1 / OPUS n4:9885 H1 / Astra precheck pass 3 on 581a8e1a08 (forgotten-messages-hook.ts:56): a receipt in the gap before the
// forgotten message is no proof the previous turn's capture landed; pre-build captures are placed by the terminal replies (v1.0.20 capture order)
it("W29 queued chain (B queued in A, A's capture lands, C queued in B, B's lands after C): forgetting C forgets the thread whole", async () => {
  const db = database(); initializeFluxSpaces(db);
  const fp = fluxKeyFingerprint(KEY);
  say("m-a", NOW, "Book the table for Friday.");
  const target = noteFluxSpaceUsed(db, THREAD, "finch", fp, NOW + 500)!;
  say("m-b", NOW + 1_000, "The plant on my desk is a fern.");
  answered("t-a", NOW + 4_000);
  noteFluxCaptureAccepted(db, { threadId: THREAD, botId: "finch", keyFp: fp, space: target.space, tag: target.tag, sourceId: "cap-a" }, NOW + 5_000);
  say("m-c", NOW + 10_000, "My old locker code is 3310.");
  released({ "m-a": "t-a", "m-b": "t-b", "m-c": "t-c" });
  answered("t-b", NOW + 28_000);
  noteFluxCaptureAccepted(db, { threadId: THREAD, botId: "finch", keyFp: fp, space: target.space, tag: target.tag, sourceId: "cap-b" }, NOW + 30_000);
  answered("t-c", NOW + 55_000);
  noteFluxCaptureAccepted(db, { threadId: THREAD, botId: "finch", keyFp: fp, space: target.space, tag: target.tag, sourceId: "cap-c" }, NOW + 60_000);
  await forget({ kind: "source", id: `message:${THREAD}:m-c` });
  const calls: Array<{ method: string; url: string; body: unknown }> = [];
  await fluxWorker(calls).tick();
  expect(wholeThread(calls), "the thread is forgotten whole in Flux; no id-less capture is picked by time").toEqual(["thread"]);
  expect(byId(calls)).toEqual([]);
});

// FABLE n4:9888 H2: the turn before left no capture (memory connected mid-chat): the forgotten message's own capture is still forgotten
it("W30 memory connected mid-chat: the first captured turn's pre-build capture is forgotten with its whole thread", async () => {
  const db = database(); initializeFluxSpaces(db);
  const fp = fluxKeyFingerprint(KEY);
  say("m-old", NOW, "Book the table for Friday.");
  answered("t-old", NOW + 3_000);
  say("m-next", NOW + 60_000, "My old locker code is 3310.");
  released({ "m-old": "t-old", "m-next": "t-next" });
  answered("t-next", NOW + 63_000);
  const target = noteFluxSpaceUsed(db, THREAD, "finch", fp, NOW + 64_000)!;
  noteFluxCaptureAccepted(db, { threadId: THREAD, botId: "finch", keyFp: fp, space: target.space, tag: target.tag, sourceId: "cap-next" }, NOW + 65_000);
  await forget({ kind: "source", id: `message:${THREAD}:m-next` });
  const calls: Array<{ method: string; url: string; body: unknown }> = [];
  await fluxWorker(calls).tick();
  expect(wholeThread(calls), "the thread is forgotten whole in Flux; no id-less capture is picked by time").toEqual(["thread"]);
  expect(byId(calls)).toEqual([]);
});

// FABLE n4:9888 H2: the earlier turn's capture was slow (retries) and landed after the next turn's reply, before that turn's own: the
// second receipt in the window is the forgotten turn's, the first stays
it("W32 an earlier turn's slow pre-build capture landing in the next turn's window goes with the thread, with that turn's own", async () => {
  const db = database(); initializeFluxSpaces(db);
  const fp = fluxKeyFingerprint(KEY);
  say("m-a", NOW, "Book the table for Friday.");
  const target = noteFluxSpaceUsed(db, THREAD, "finch", fp, NOW + 1_000)!;
  answered("t-a", NOW + 4_000);
  say("m-b", NOW + 10_000, "My old locker code is 3310.");
  released({ "m-a": "t-a", "m-b": "t-b" });
  answered("t-b", NOW + 30_000);
  noteFluxCaptureAccepted(db, { threadId: THREAD, botId: "finch", keyFp: fp, space: target.space, tag: target.tag, sourceId: "cap-a" }, NOW + 31_000);
  noteFluxCaptureAccepted(db, { threadId: THREAD, botId: "finch", keyFp: fp, space: target.space, tag: target.tag, sourceId: "cap-b" }, NOW + 35_000);
  await forget({ kind: "source", id: `message:${THREAD}:m-b` });
  const calls: Array<{ method: string; url: string; body: unknown }> = [];
  await fluxWorker(calls).tick();
  expect(wholeThread(calls), "the thread is forgotten whole in Flux; no id-less capture is picked by time").toEqual(["thread"]);
  expect(byId(calls)).toEqual([]);
});

// ASTRA precheck on 26a376674b (forgotten-messages-hook.ts:70-83): a turn whose terminal reply row is gone left its receipt; the turn before
// it (whose own capture failed) never takes it
it("W33 a turn with no terminal reply row: its pre-build capture is never handed to the turn before it", async () => {
  const db = database(); initializeFluxSpaces(db);
  const fp = fluxKeyFingerprint(KEY);
  say("m-a", NOW, "Book the table for Friday.");
  const target = noteFluxSpaceUsed(db, THREAD, "finch", fp, NOW + 500)!;
  answered("t-a", NOW + 3_000);
  say("m-b", NOW + 10_000, "My old locker code is 3310.");
  noteFluxCaptureAccepted(db, { threadId: THREAD, botId: "finch", keyFp: fp, space: target.space, tag: target.tag, sourceId: "cap-b" }, NOW + 20_000);
  say("m-c", NOW + 60_000, "The plant on my desk is a fern.");
  released({ "m-a": "t-a", "m-b": "t-b", "m-c": "t-c" });
  answered("t-c", NOW + 63_000);
  await forget({ kind: "source", id: `message:${THREAD}:m-a` });
  const calls: Array<{ method: string; url: string; body: unknown }> = [];
  await fluxWorker(calls).tick();
  expect(calls.flatMap(call => (call.body as { source_ids?: string[] }).source_ids ?? []), "B's capture stays").toEqual([]);
});

// Astra precheck pass 2 on 35f74ec032 (flux-memory-spaces.ts:301): a Forget owed by an earlier build carries its wide id-less window; after the
// upgrade the worker never reads it (W29's chain, owed with the bounds 581a8e1a08 wrote: [m-c, open))
it("W34 a Forget owed by an earlier build with a wide pre-build window sends no other turn's capture after the upgrade", async () => {
  const db = database(); initializeFluxSpaces(db);
  const fp = fluxKeyFingerprint(KEY);
  say("m-c", NOW + 10_000, "My old locker code is 3310.");
  const target = noteFluxSpaceUsed(db, THREAD, "finch", fp, NOW + 500)!;
  for (const [id, at] of [["cap-a", 5_000], ["cap-b", 30_000]] as const)
    noteFluxCaptureAccepted(db, { threadId: THREAD, botId: "finch", keyFp: fp, space: target.space, tag: target.tag, sourceId: id }, NOW + at);
  db.prepare("INSERT INTO flux_mem_forget_msg(thread_id, message_id, turn_id, after_at, before_at, state, attempts, next_at, created_at) VALUES(?,?,?,?,?,'owed',0,?,?)").run(THREAD, "m-c", "", NOW + 10_000, null, 0, NOW + 40_000);
  const calls: Array<{ method: string; url: string; body: unknown }> = [];
  await fluxWorker(calls).tick();
  expect(calls.flatMap(call => (call.body as { source_ids?: string[] }).source_ids ?? []), "B's capture stays").toEqual([]);
});

// FABLE n4:10035 (forgotten-messages-hook.ts:82-93): a turn the process ended inside sent no capture in v1.0.20 (turn.completed never handled),
// so it never makes a later turn's pre-build capture unattributable
it("W36 a turn the process ended inside, after the forgotten one: the forgotten turn's pre-build capture is still forgotten, with its whole thread", async () => {
  const db = database(); initializeFluxSpaces(db);
  const fp = fluxKeyFingerprint(KEY);
  say("m-old", NOW, "Book the table for Friday.");
  answered("t-old", NOW + 3_000);
  say("m-next", NOW + 60_000, "My old locker code is 3310.");
  answered("t-next", NOW + 63_000);
  const target = noteFluxSpaceUsed(db, THREAD, "finch", fp, NOW + 64_000)!;
  noteFluxCaptureAccepted(db, { threadId: THREAD, botId: "finch", keyFp: fp, space: target.space, tag: target.tag, sourceId: "cap-next" }, NOW + 65_000);
  // the app stops inside the next turn, before any text: the restart settles the turn it left working as interrupted (settlement.ts)
  say("m-fail", NOW + 70_000, "Can you read this file?");
  released({ "m-old": "t-old", "m-next": "t-next", "m-fail": "t-fail" });
  recordMemorySettlement(THREAD, "t-fail", "working", { onlyTurn: true });
  reconcileInterruptedMemoryTurns();
  await forget({ kind: "source", id: `message:${THREAD}:m-next` });
  const calls: Array<{ method: string; url: string; body: unknown }> = [];
  await fluxWorker(calls).tick();
  expect(wholeThread(calls), "the thread is forgotten whole in Flux; no id-less capture is picked by time").toEqual(["thread"]);
  expect(byId(calls)).toEqual([]);
});

// the guard on W36's rule: a turn settled cancelled that wrote reply text may have sent its capture (v1.0.20 records a released Stop as
// cancelled while the engine reported ok), so its receipt is never handed to the turn before it
it("W37 a stopped turn that wrote reply text: its pre-build capture is never handed to the turn before it", async () => {
  const db = database(); initializeFluxSpaces(db);
  const fp = fluxKeyFingerprint(KEY);
  say("m-old", NOW, "Book the table for Friday.");
  const target = noteFluxSpaceUsed(db, THREAD, "finch", fp, NOW + 500)!;
  answered("t-old", NOW + 3_000);
  say("m-stop", NOW + 10_000, "My old locker code is 3310.");
  released({ "m-old": "t-old", "m-stop": "t-stop" });
  database().prepare("INSERT INTO messages(thread_id, id, at, role, kind, text, json) VALUES(?,?,?,'bot','text',?,?)").run(THREAD, "r-stop", NOW + 12_000, "Saved it.", JSON.stringify({ id: "r-stop", role: "bot", kind: "text", text: "Saved it.", at: NOW + 12_000, turnId: "t-stop" }));
  recordMemorySettlement(THREAD, "t-stop", "cancelled", { onlyTurn: true });
  noteFluxCaptureAccepted(db, { threadId: THREAD, botId: "finch", keyFp: fp, space: target.space, tag: target.tag, sourceId: "cap-stop" }, NOW + 15_000);
  await forget({ kind: "source", id: `message:${THREAD}:m-old` });
  const calls: Array<{ method: string; url: string; body: unknown }> = [];
  await fluxWorker(calls).tick();
  expect(calls.flatMap(call => (call.body as { source_ids?: string[] }).source_ids ?? []), "the stopped turn's capture stays").toEqual([]);
});

// Astra precheck on 5b116cba5f (forgotten-messages-hook.ts:84): a stopped turn whose reply row snapshot repair set aside looks reply-less; a
// cancelled settlement is no proof it sent no capture, so its receipt is never handed to the turn before it
it("W38 a stopped turn whose reply row is gone: its pre-build capture is never handed to the turn before it", async () => {
  const db = database(); initializeFluxSpaces(db);
  const fp = fluxKeyFingerprint(KEY);
  say("m-old", NOW, "Book the table for Friday.");
  const target = noteFluxSpaceUsed(db, THREAD, "finch", fp, NOW + 500)!;
  answered("t-old", NOW + 3_000);
  say("m-stop", NOW + 10_000, "My old locker code is 3310.");
  released({ "m-old": "t-old", "m-stop": "t-stop" });
  recordMemorySettlement(THREAD, "t-stop", "cancelled", { onlyTurn: true });
  noteFluxCaptureAccepted(db, { threadId: THREAD, botId: "finch", keyFp: fp, space: target.space, tag: target.tag, sourceId: "cap-stop" }, NOW + 15_000);
  await forget({ kind: "source", id: `message:${THREAD}:m-old` });
  const calls: Array<{ method: string; url: string; body: unknown }> = [];
  await fluxWorker(calls).tick();
  expect(calls.flatMap(call => (call.body as { source_ids?: string[] }).source_ids ?? []), "the stopped turn's capture stays").toEqual([]);
});

// Astra precheck pass 2 on 2cc554f75e (forgotten-messages-hook.ts:93): an owner message queued before the previous turn's reply keeps its
// early time when it is released into its own turn, so a turn's message times never prove it settled before the first capture attempt
it("W39 a queued stopped turn whose reply row is gone: its pre-build capture is never handed to the turn before it", async () => {
  const db = database(); initializeFluxSpaces(db);
  const fp = fluxKeyFingerprint(KEY);
  say("m-old", NOW, "Book the table for Friday.");
  const target = noteFluxSpaceUsed(db, THREAD, "finch", fp, NOW + 500)!;
  say("m-stop", NOW + 1_000, "My old locker code is 3310.");
  answered("t-old", NOW + 3_000);
  released({ "m-old": "t-old", "m-stop": "t-stop" });
  recordMemorySettlement(THREAD, "t-stop", "cancelled", { onlyTurn: true });
  noteFluxCaptureAccepted(db, { threadId: THREAD, botId: "finch", keyFp: fp, space: target.space, tag: target.tag, sourceId: "cap-stop" }, NOW + 15_000);
  await forget({ kind: "source", id: `message:${THREAD}:m-old` });
  const calls: Array<{ method: string; url: string; body: unknown }> = [];
  await fluxWorker(calls).tick();
  expect(calls.flatMap(call => (call.body as { source_ids?: string[] }).source_ids ?? []), "the queued stopped turn's capture stays").toEqual([]);
});

/** The app's capture (index.ts new FluxMemoryCapture) over the real spaces ledger; Flux answers each capture 200 with its source id. */
function realCapture(sourceIds: string[]) {
  return new FluxMemoryCapture({
    key: () => KEY, threadCaptures: () => true, asksFirst: () => false, sleep: async () => {}, log: () => {},
    userText: (thread, messageId) => (database().prepare("SELECT text FROM messages WHERE thread_id=? AND (? IS NULL OR id=?) ORDER BY at DESC LIMIT 1").get(thread, messageId ?? null, messageId ?? null) as { text?: string } | undefined)?.text,
    ledger: {
      noteUsed: (threadId, botId, keyFp) => noteFluxSpaceUsed(database(), threadId, botId, keyFp),
      keyOff: () => false, setKeyOff: () => {},
      accepted: (input) => noteFluxCaptureAccepted(database(), input),
      threadForgotten: () => {}, spaceGone: () => {}, limit: () => {},
    },
    fetch: (async () => new Response(JSON.stringify({ source_id: sourceIds.shift() }), { status: 200, headers: { "content-type": "application/json" } })) as unknown as typeof fetch,
  });
}
async function captureTurn(capture: FluxMemoryCapture, turnId: string, ownerMessageId?: string) {
  capture.begin({ threadId: THREAD, ownerMessageId, warmIdentity: { botId: "finch", audience: "owner", decidedOwner: true } } as never);
  capture.observe({ type: "turn.started", threadId: THREAD, turnId, provider: "claudeAgent" } as never);
  capture.observe({ type: "item.completed", itemType: "assistant_text", origin: "engine", text: "Noted.", threadId: THREAD, turnId, provider: "claudeAgent" } as never);
  capture.observe({ type: "turn.completed", ok: true, threadId: THREAD, turnId, provider: "claudeAgent" } as never);
  await Promise.all([...capture.inflight]);
}

it("W17 a turn captured by the app's own capture (owner message id at turn start) is forgotten by id when its message is forgotten", async () => {
  const capture = realCapture(["cap-real-locker", "cap-real-fern"]);
  say("m-locker", NOW, "My locker code is 4417.");
  await captureTurn(capture, "t-locker", "m-locker");
  say("m-fern", NOW + 60_000, "The plant on my desk is a fern.");
  await captureTurn(capture, "t-fern", "m-fern");
  await forget({ kind: "source", id: `message:${THREAD}:m-locker` });
  const calls: Array<{ method: string; url: string; body: unknown }> = [];
  await fluxWorker(calls).tick();
  expect(calls.map(call => call.body)).toEqual([{ source_ids: ["cap-real-locker"] }]);
});

it("W18 a turn started without its owner message id is matched by the turn id the capture recorded", async () => {
  const capture = realCapture(["cap-turn-fern", "cap-turn-locker"]);
  say("m-locker", NOW, "My locker code is 4417.", "t-locker");
  say("m-fern", NOW + 60_000, "The plant on my desk is a fern.", "t-fern");
  // the later turn's capture lands first: only the recorded turn id tells the two apart
  await captureTurn(capture, "t-fern");
  await captureTurn(capture, "t-locker");
  await forget({ kind: "source", id: `message:${THREAD}:m-locker` });
  const calls: Array<{ method: string; url: string; body: unknown }> = [];
  await fluxWorker(calls).tick();
  expect(calls.map(call => call.body)).toEqual([{ source_ids: ["cap-turn-locker"] }]);
});

it("W-LEGACY a store opened by the earlier 1.0.24 build (forget table without the turn-window columns) still takes a Forget", async () => {
  const db = database();
  db.exec("CREATE TABLE flux_mem_forget_msg (thread_id TEXT NOT NULL, message_id TEXT NOT NULL, turn_id TEXT NOT NULL DEFAULT '', state TEXT NOT NULL CHECK(state IN ('owed','sent')), attempts INTEGER NOT NULL DEFAULT 0, next_at INTEGER NOT NULL, created_at INTEGER NOT NULL, last_status INTEGER, PRIMARY KEY(thread_id, message_id))");
  initializeFluxSpaces(db);
  say("m-locker", NOW, "My locker code is 4417.");
  const done = await forget({ kind: "source", id: `message:${THREAD}:m-locker` }).then(() => "ok", (error: unknown) => String(error));
  expect(done).toBe("ok");
  // the rebuilt table has the exact layout a fresh store makes (the snapshot registry accepts one layout)
  const fresh = new DatabaseSync(":memory:"); initializeFluxSpaces(fresh);
  const layout = (d: DatabaseSync) => (d.prepare("SELECT sql FROM sqlite_schema WHERE name='flux_mem_forget_msg'").get() as { sql: string }).sql.replace(/\s+/g, " ");
  expect(layout(db).replace(/"/g, "")).toBe(layout(fresh).replace(/"/g, ""));
  expect(db.prepare("SELECT count(*) AS n FROM flux_mem_forget_msg WHERE thread_id=? AND message_id=?").get(THREAD, "m-locker")).toEqual({ n: 1 });
});

it("W-NS Forget adds no object to the memory_ namespace: that prefix is owned by the memory schema, and a restart after a Forget turned memory off on the real store", async () => {
  say("m-locker", NOW, "My locker code is 4417.");
  writeMemoryFile("finch", "# Memory\n\n- Note: my locker code is 4417, set in March.\n");
  const memoryObjects = () => (database().prepare("SELECT name FROM sqlite_schema WHERE name LIKE 'memory\\_%' ESCAPE '\\' ORDER BY name").all() as Array<{ name: string }>).map(row => row.name);
  const before = memoryObjects();
  expect(before.length).toBeGreaterThan(0);
  await forget({ kind: "source", id: `message:${THREAD}:m-locker` });
  expect(memoryObjects()).toEqual(before);
});

// the forget table as a train/1024-mem build created it (before the turn window columns)
const TRAIN_FORGET_DDL = "CREATE TABLE flux_mem_forget_msg (thread_id TEXT NOT NULL, message_id TEXT NOT NULL, turn_id TEXT NOT NULL DEFAULT '', state TEXT NOT NULL CHECK(state IN ('owed','sent')), attempts INTEGER NOT NULL DEFAULT 0, next_at INTEGER NOT NULL, created_at INTEGER NOT NULL, last_status INTEGER, PRIMARY KEY(thread_id, message_id))";

it("W20 a messages.db a train build created (forget table without its turn window) still forgets by id after the update", async () => {
  database().exec(`DROP TABLE IF EXISTS flux_mem_forget_msg; ${TRAIN_FORGET_DDL}`);
  // the update: the app starts again on the same file
  closeDatabase();
  const space = twoCapturedTurns();
  let refused: unknown = null;
  try { await forget({ kind: "source", id: `message:${THREAD}:m-locker` }); } catch (error) { refused = String((error as Error).message ?? error); }
  const calls: Array<{ method: string; url: string; body: unknown }> = [];
  await fluxWorker(calls).tick();
  expect({ refused, calls }).toEqual({ refused: null, calls: [{ method: "POST", url: `https://api.fluxrouter.ai/v1/memory/spaces/${encodeURIComponent(space)}/forget`, body: { source_ids: ["cap-locker"] } }] });
});

it("W21 an archive a train build made (forget table without its turn window) is still accepted by the backup/restore check", async () => {
  twoCapturedTurns();
  await forget({ kind: "source", id: `message:${THREAD}:m-locker` });
  const file = join(DATA_DIR, "archive-train.db");
  database().exec(`VACUUM INTO '${file}'`);
  const archive = new DatabaseSync(file);
  try {
    archive.exec("ALTER TABLE flux_mem_forget_msg DROP COLUMN before_at; ALTER TABLE flux_mem_forget_msg DROP COLUMN after_at");
    let refused: unknown = null;
    try { inspectInstallationDatabase(archive); } catch (error) { refused = String((error as Error).message ?? error); }
    expect(refused).toBe(null);
  } finally { archive.close(); }
});



// ASTRA 89be1fb9c3 High: spans [0,23) and [23,55) share no byte, so the second is a sibling, not a copy.
it("WF27 two memories on ADJACENT bytes of one message (the end of one is the start of the next): Forget of one never blanks the other", async () => {
  const db0 = database(); initializeFluxSpaces(db0);
  const fp = fluxKeyFingerprint(KEY);
  say("m-locker", NOW, "My locker code is 4417. The plant on my desk is a fern.");
  const target = noteFluxSpaceUsed(db0, THREAD, "finch", fp, NOW + 1_000)!, space = target.space;
  noteFluxCaptureAccepted(db0, { threadId: THREAD, botId: "finch", keyFp: fp, space, tag: target.tag, sourceId: "cap-locker", messageId: "m-locker", turnId: "t-locker" }, NOW + 5_000);
  for (let work = claimMemoryJob("w23"); work; work = claimMemoryJob("w23")) publishMemoryWork(work, "w23", captureWork(work));
  const registry = new InternalCapabilities(); registry.begin("finch", THREAD, "g");
  const access = memoryAccess(registry, registry.resolve(`Bearer ${registry.mint({ botId: "finch", threadId: THREAD, generation: "g", depth: 0, kind: "memory", skillAuthoring: false })}`)!, () => roster);
  const source = `message:${THREAD}:m-locker`;
  const locker = saveMemoryCandidate("My locker code is 4417.", [{ sourceId: source, revision: 1, startByte: 0, endByte: 23 }], "k1", access);
  const fern = saveMemoryCandidate("The plant on my desk is a fern.", [{ sourceId: source, revision: 1, startByte: 23, endByte: 55 }], "k2", access);
  approveMemory(ownerMemoryTicket(), locker, 1); approveMemory(ownerMemoryTicket(), fern, 1);
  await forget({ kind: "record", id: locker });
  // full search: every record the store holds (each version, the message's own line record included) is a candidate the index returns,
  // read by the next turn's reader (a Forget moves the deletion epoch, so an access minted before it is refused)
  const every = database().prepare("SELECT id, version FROM memory_records").all() as Array<{ id: string; version: number }>;
  const bridge: MemorySearchBridge = { search: async () => ({ hits: every.map(hit => ({ ...hit, score: 1, lexical: true })), vectorRows: 0, coverageComplete: true }) };
  const search = async (generation: string) => {
    registry.begin("finch", THREAD, generation);
    const reader = memoryAccess(registry, registry.resolve(`Bearer ${registry.mint({ botId: "finch", threadId: THREAD, generation, depth: 0, kind: "memory", skillAuthoring: false })}`)!, () => roster);
    const found = await searchMemory("locker code plant desk", reader, bridge, { allowance: LineageAllowance.tool(1_000_000_000) } as Parameters<typeof searchMemory>[3]);
    const ids = found.hits.map(hit => hit.id);
    // and the bot's own turn recall (the bundle its prompt carries)
    const bundle = (await buildMemoryBundle("locker code plant desk", reader, bridge, { allowance: LineageAllowance.tool(1_000_000_000) } as Parameters<typeof buildMemoryBundle>[3])).text;
    return { fern: ids.includes(fern), locker: ids.includes(locker), words: JSON.stringify(found.hits).includes("4417"), bundle: [bundle.includes("fern"), bundle.includes("4417")] };
  };
  // while the Forget's revoke is still in flight, and once its jobs and walk are done
  const inFlight = await search("g2");
  runRevocationJobsNow(database()); drainRevokeMarker(database());
  const settled = await search("g3");
  const calls: Array<{ method: string; url: string; body: unknown }> = [];
  await fluxWorker(calls).tick();
  expect({ inFlight, settled, flux: calls.map(call => [call.url.endsWith(`/spaces/${encodeURIComponent(space)}/forget`), call.body]) })
    .toEqual({ inFlight: { fern: true, locker: false, words: false, bundle: [true, false] }, settled: { fern: true, locker: false, words: false, bundle: [true, false] }, flux: [[true, { source_ids: ["cap-locker"] }]] });
});


it("W22 after the update, a train-built forget table keeps its owed forget and the backup/restore check accepts the database", async () => {
  database().exec(`DROP TABLE IF EXISTS flux_mem_forget_msg; ${TRAIN_FORGET_DDL}`);
  // a forget the train build still owed when the app stopped
  database().prepare("INSERT INTO flux_mem_forget_msg(thread_id, message_id, turn_id, state, attempts, next_at, created_at) VALUES(?, 'm-fern', '', 'owed', 0, 0, ?)").run(THREAD, NOW);
  closeDatabase();
  twoCapturedTurns();
  await forget({ kind: "source", id: `message:${THREAD}:m-locker` });
  let refused: unknown = null;
  try { inspectInstallationDatabase(database()); } catch (error) { refused = String((error as Error).message ?? error); }
  const calls: Array<{ method: string; url: string; body: unknown }> = [];
  await fluxWorker(calls).tick();
  const sent = calls.flatMap(call => (call.body as { source_ids?: string[] } | null)?.source_ids ?? []).sort();
  expect({ refused, sent }).toEqual({ refused: null, sent: ["cap-fern", "cap-locker"] });
});

// MAIN-RULING memroot (2), Critical, and MEMEXP S3: forgetting ONE memory forgets that record only. Two facts saved from one owner
// message: before, the Forget ended the message itself (forget.ts supportingTombstones / forgetRecordKeys) and the other fact went with it.
it("W23 two memories saved from ONE message: Forget of one leaves the other recalled by full search, and the forgotten one never comes back", async () => {
  const db0 = database(); initializeFluxSpaces(db0);
  const fp = fluxKeyFingerprint(KEY);
  say("m-locker", NOW, "My locker code is 4417. The plant on my desk is a fern.");
  const target = noteFluxSpaceUsed(db0, THREAD, "finch", fp, NOW + 1_000)!, space = target.space;
  noteFluxCaptureAccepted(db0, { threadId: THREAD, botId: "finch", keyFp: fp, space, tag: target.tag, sourceId: "cap-locker", messageId: "m-locker", turnId: "t-locker" }, NOW + 5_000);
  for (let work = claimMemoryJob("w23"); work; work = claimMemoryJob("w23")) publishMemoryWork(work, "w23", captureWork(work));
  const registry = new InternalCapabilities(); registry.begin("finch", THREAD, "g");
  const access = memoryAccess(registry, registry.resolve(`Bearer ${registry.mint({ botId: "finch", threadId: THREAD, generation: "g", depth: 0, kind: "memory", skillAuthoring: false })}`)!, () => roster);
  const source = `message:${THREAD}:m-locker`;
  const locker = saveMemoryCandidate("My locker code is 4417.", [{ sourceId: source, revision: 1, startByte: 0, endByte: 23 }], "k1", access);
  const fern = saveMemoryCandidate("The plant on my desk is a fern.", [{ sourceId: source, revision: 1, startByte: 24, endByte: 55 }], "k2", access);
  approveMemory(ownerMemoryTicket(), locker, 1); approveMemory(ownerMemoryTicket(), fern, 1);
  await forget({ kind: "record", id: locker });
  // full search: every record the store holds (each version, the message's own line record included) is a candidate the index returns,
  // read by the next turn's reader (a Forget moves the deletion epoch, so an access minted before it is refused)
  const every = database().prepare("SELECT id, version FROM memory_records").all() as Array<{ id: string; version: number }>;
  const bridge: MemorySearchBridge = { search: async () => ({ hits: every.map(hit => ({ ...hit, score: 1, lexical: true })), vectorRows: 0, coverageComplete: true }) };
  const search = async (generation: string) => {
    registry.begin("finch", THREAD, generation);
    const reader = memoryAccess(registry, registry.resolve(`Bearer ${registry.mint({ botId: "finch", threadId: THREAD, generation, depth: 0, kind: "memory", skillAuthoring: false })}`)!, () => roster);
    const found = await searchMemory("locker code plant desk", reader, bridge, { allowance: LineageAllowance.tool(1_000_000_000) } as Parameters<typeof searchMemory>[3]);
    const ids = found.hits.map(hit => hit.id);
    // and the bot's own turn recall (the bundle its prompt carries)
    const bundle = (await buildMemoryBundle("locker code plant desk", reader, bridge, { allowance: LineageAllowance.tool(1_000_000_000) } as Parameters<typeof buildMemoryBundle>[3])).text;
    return { fern: ids.includes(fern), locker: ids.includes(locker), words: JSON.stringify(found.hits).includes("4417"), bundle: [bundle.includes("fern"), bundle.includes("4417")] };
  };
  // while the Forget's revoke is still in flight, and once its jobs and walk are done
  const inFlight = await search("g2");
  runRevocationJobsNow(database()); drainRevokeMarker(database());
  const settled = await search("g3");
  const calls: Array<{ method: string; url: string; body: unknown }> = [];
  await fluxWorker(calls).tick();
  expect({ inFlight, settled, flux: calls.map(call => [call.url.endsWith(`/spaces/${encodeURIComponent(space)}/forget`), call.body]) })
    .toEqual({ inFlight: { fern: true, locker: false, words: false, bundle: [true, false] }, settled: { fern: true, locker: false, words: false, bundle: [true, false] }, flux: [[true, { source_ids: ["cap-locker"] }]] });
});



it("WF26 a second memory resting on the SAME words of the message as the forgotten one is not kept by a sibling: the copy of the forgotten words never comes back, the unrelated sibling stays", async () => {
  const db0 = database(); initializeFluxSpaces(db0);
  const fp = fluxKeyFingerprint(KEY);
  say("m-locker", NOW, "My locker code is 4417. The plant on my desk is a fern.");
  const target = noteFluxSpaceUsed(db0, THREAD, "finch", fp, NOW + 1_000)!, space = target.space;
  noteFluxCaptureAccepted(db0, { threadId: THREAD, botId: "finch", keyFp: fp, space, tag: target.tag, sourceId: "cap-locker", messageId: "m-locker", turnId: "t-locker" }, NOW + 5_000);
  for (let work = claimMemoryJob("w23"); work; work = claimMemoryJob("w23")) publishMemoryWork(work, "w23", captureWork(work));
  const registry = new InternalCapabilities(); registry.begin("finch", THREAD, "g");
  const access = memoryAccess(registry, registry.resolve(`Bearer ${registry.mint({ botId: "finch", threadId: THREAD, generation: "g", depth: 0, kind: "memory", skillAuthoring: false })}`)!, () => roster);
  const source = `message:${THREAD}:m-locker`;
  const locker = saveMemoryCandidate("My locker code is 4417.", [{ sourceId: source, revision: 1, startByte: 0, endByte: 23 }], "k1", access);
  const fern = saveMemoryCandidate("The plant on my desk is a fern.", [{ sourceId: source, revision: 1, startByte: 24, endByte: 55 }], "k2", access);
  // MAIN-RULING :24528 (3): (i) the copy that is kept rests on the SAME bytes in other words that still hold 4417, so it is no twin and really
  // is kept; (ii) the exact-words twin is a third save, never approved: the Keep of the locker closes it (1.0.26, record-write.ts closeKeptTwins),
  // and words:false reads it too (every record the store holds is a hit)
  const copy = saveMemoryCandidate("Locker code: 4417.", [{ sourceId: source, revision: 1, startByte: 0, endByte: 23 }], "k3", access);
  saveMemoryCandidate("My locker code is 4417.", [{ sourceId: source, revision: 1, startByte: 0, endByte: 23 }], "k4", access);
  approveMemory(ownerMemoryTicket(), locker, 1); approveMemory(ownerMemoryTicket(), fern, 1); approveMemory(ownerMemoryTicket(), copy, 1);
  await forget({ kind: "record", id: locker });
  // full search: every record the store holds (each version, the message's own line record included) is a candidate the index returns,
  // read by the next turn's reader (a Forget moves the deletion epoch, so an access minted before it is refused)
  const every = database().prepare("SELECT id, version FROM memory_records").all() as Array<{ id: string; version: number }>;
  const bridge: MemorySearchBridge = { search: async () => ({ hits: every.map(hit => ({ ...hit, score: 1, lexical: true })), vectorRows: 0, coverageComplete: true }) };
  const search = async (generation: string) => {
    registry.begin("finch", THREAD, generation);
    const reader = memoryAccess(registry, registry.resolve(`Bearer ${registry.mint({ botId: "finch", threadId: THREAD, generation, depth: 0, kind: "memory", skillAuthoring: false })}`)!, () => roster);
    const found = await searchMemory("locker code plant desk", reader, bridge, { allowance: LineageAllowance.tool(1_000_000_000) } as Parameters<typeof searchMemory>[3]);
    const ids = found.hits.map(hit => hit.id);
    // and the bot's own turn recall (the bundle its prompt carries)
    const bundle = (await buildMemoryBundle("locker code plant desk", reader, bridge, { allowance: LineageAllowance.tool(1_000_000_000) } as Parameters<typeof buildMemoryBundle>[3])).text;
    return { fern: ids.includes(fern), locker: ids.includes(locker), copy: ids.includes(copy), words: JSON.stringify(found.hits).includes("4417"), bundle: [bundle.includes("fern"), bundle.includes("4417")] };
  };
  // while the Forget's revoke is still in flight, and once its jobs and walk are done
  const inFlight = await search("g2");
  runRevocationJobsNow(database()); drainRevokeMarker(database());
  const settled = await search("g3");
  const calls: Array<{ method: string; url: string; body: unknown }> = [];
  await fluxWorker(calls).tick();
  expect({ inFlight, settled, flux: calls.map(call => [call.url.endsWith(`/spaces/${encodeURIComponent(space)}/forget`), call.body]) })
    .toEqual({ inFlight: { fern: true, locker: false, copy: false, words: false, bundle: [true, false] }, settled: { fern: true, locker: false, copy: false, words: false, bundle: [true, false] }, flux: [[true, { source_ids: ["cap-locker"] }]] });
});

