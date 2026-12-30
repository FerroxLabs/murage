// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The helper's index work steps aside for a turn's search. The search has one second; a model call over sixteen windows of index text, or
// a hold of merge steps before a batch, takes most of it on a busy computer, and so does a write check whose ack the parent is too busy to
// send. The search waited for all of it. The real helper loop
// (worker.ts), the real index file and the real embedding loop run here; only the model's own call and the reader's view are stand-ins.
import { beforeEach, expect, it, vi } from "vitest";
import { mkdtempSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeTempDirSync } from "../testing/cleanup.ts";
import { workerQueryAuthority, WorkerQueryEligibility } from "./testing/worker-query-fixture.ts";

const model = vi.hoisted(() => ({ calls: [] as Array<{ texts: string[]; release: () => void }>, hold: false }));
vi.mock("./embeddings.ts", async importOriginal => {
  const actual = await importOriginal<typeof import("./embeddings.ts")>();
  return { ...actual, MemoryEmbeddings: class extends actual.MemoryEmbeddings {
    constructor() {
      super("/unused", { model: "fixture", revision: "1", dimensions: 1, files: [] });
      (this as unknown as { extractor: unknown }).extractor = (texts: string[]) => new Promise(resolve => {
        const release = () => resolve({ tolist: () => texts.map(() => [1]) });
        model.calls.push({ texts: [...texts], release });
        if (!model.hold) release();
      });
    }
  } };
});
vi.mock("./eligibility.ts", () => ({ MemoryEligibility: WorkerQueryEligibility }));

type Sent = Record<string, unknown> & { type?: string; requestId?: string };
let dir: string, sent: Sent[], heldAcks: Array<() => void> | null, onSend: ((message: Sent) => void) | null, listeners: Map<string, (message: unknown) => unknown>;
const receive = (event: unknown) => listeners.get("message")?.(event);
const answered = (requestId: string) => sent.findIndex(message => message.requestId === requestId && /-result$/.test(String(message.type)));
const ask = (requestId: string) => receive({ type: "query", requestId, input: { ...workerQueryAuthority, query: "owner question", scopeIds: [], policyRevision: 1, deletionEpoch: 1, historical: false, cursor: "", limit: 10, semantic: true } });
const record = (id: string, text: string) => ({ id, version: 1, scopeId: "fixture-scope", text, deleted: false });

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "worker-aside-")); sent = []; heldAcks = null; onSend = null; listeners = new Map(); model.calls.length = 0; model.hold = false;
  vi.resetModules();
  const helper = Object.create(process) as NodeJS.Process;
  Object.defineProperties(helper, {
    on: { value: (event: string, listener: (message: unknown) => unknown) => { if (event === "message" || event === "disconnect" || event === "error") listeners.set(event, listener); return helper; } },
    send: { value: (message: Sent, cb?: (error: Error | null) => void) => {
      if (typeof cb === "function") cb(null);
      sent.push(message);
      if (message.type === "charge") {
        const ack = () => { void receive({ type: "charge-ack", helperRunId: message.helperRunId, fileId: message.fileId, attempt: message.attempt, granted: true }); };
        if (heldAcks) heldAcks.push(ack); else queueMicrotask(ack);
      }
      onSend?.(message); return true;
    } },
    exit: { value: vi.fn() },
  });
  vi.stubGlobal("process", helper);
  const opened = vi.spyOn((await import("./index.ts")).MemoryIndex, "create");
  return async () => {
    model.hold = false; for (const call of model.calls) call.release();
    // The stubbed exit leaves the worker in this process. Stop its reader and close the index the OS would release.
    try {
      await receive({ type: "io-stop" });
      for (const result of opened.mock.settledResults) if (result.type === "fulfilled") result.value.close();
    } finally {
      vi.unstubAllGlobals(); vi.restoreAllMocks(); vi.resetModules(); removeTempDirSync(dir);
    }
  };
});
async function boot() {
  const authority = new DatabaseSync(join(dir, "authority.db")); authority.exec("PRAGMA journal_mode=WAL; CREATE TABLE fixture(id INTEGER)"); authority.close();
  await import("./worker.ts");
  void receive({ type: "init", indexPath: join(dir, "memory-index.db"), authorityPath: join(dir, "authority.db"), modelDirectory: "/unused/model", manifest: { model: "fixture", revision: "1", dimensions: 1, files: [] } });
  await vi.waitFor(() => expect(sent.some(message => message.type === "initialised")).toBe(true), { timeout: 20_000 });
}

it("a search that arrives while a long record is embedded is the model's next call, not the last", async () => {
  await boot();
  model.hold = true;
  void receive({ type: "index", requestId: "batch", records: [record("long", Array.from({ length: 900 }, (_, n) => `word${n}`).join(" "))] });
  await vi.waitFor(() => expect(model.calls).toHaveLength(1), { timeout: 20_000 });
  expect(model.calls[0]!.texts[0], "setup: the record's own text is in the model").toContain("word0");
  void ask("search");
  model.calls[0]!.release();
  await vi.waitFor(() => expect(model.calls).toHaveLength(2), { timeout: 20_000 });
  expect(model.calls[1]!.texts, "the model's next call").toEqual(["owner question"]);
  expect(model.calls[0]!.texts.length, "windows the search waited for").toBeLessThanOrEqual(8);
  model.hold = false; for (const call of model.calls) call.release();
  await vi.waitFor(() => expect(answered("batch")).toBeGreaterThan(-1), { timeout: 20_000 });
  expect(answered("search")).toBeGreaterThan(-1);
  expect(answered("search")).toBeLessThan(answered("batch"));
  // stepping aside loses nothing: every window of the record went through the model once, and the record is indexed
  expect(sent[answered("batch")]).toMatchObject({ embeddingStatus: "indexed", records: [{ id: "long", version: 1 }] });
  const windows = model.calls.filter(call => call.texts[0] !== "owner question").flatMap(call => call.texts).join(" ");
  for (const n of [0, 450, 899]) expect(windows.split(/\s+/).filter(word => word === `word${n}`)).toHaveLength(1);
}, 60_000);

it.each([
  ["windows", [record("long", "a long record ".repeat(600))]],
  ["record slices", Array.from({ length: 5 }, (_, i) => record(`note-${i}`, "one more note"))],
] as const)("indexing between %s finishes and acknowledges while searches keep arriving", async (_, records) => {
  await boot();
  model.hold = true;
  void receive({ type: "index", requestId: "batch", records });
  await vi.waitFor(() => expect(model.calls).toHaveLength(1), { timeout: 20_000 });
  // Replenish the queue on every answer. A finite stream lets a starved write fail at the ordering assertion.
  let next = 0;
  onSend = message => {
    if (message.type === "query-result" && next < 32) void ask(`search-${++next}`);
  };
  void ask("search-0");
  model.hold = false;
  model.calls[0]!.release();
  await vi.waitFor(() => expect(answered("search-32")).toBeGreaterThan(-1), { timeout: 20_000 });
  await vi.waitFor(() => expect(answered("batch")).toBeGreaterThan(-1), { timeout: 20_000 });
  expect(answered("search-0")).toBeLessThan(answered("batch"));
  expect(answered("batch"), "write acknowledged before the stream ends").toBeLessThan(answered("search-32"));
  expect(model.calls[1]!.texts).toEqual(["owner question"]);
  expect(model.calls[2]!.texts).not.toContain("owner question");
  expect(sent[answered("batch")]).toMatchObject({ embeddingStatus: "indexed", records: records.map(({ id }) => ({ id, version: 1 })) });
  const db = new DatabaseSync(join(dir, "memory-index.db"), { readOnly: true });
  try { expect(db.prepare("SELECT COUNT(DISTINCT id) AS n FROM vectors").get()?.n).toBe(records.length); }
  finally { db.close(); }
}, 60_000);

it.each(["success", "failure"])("the worker stamps a query result when sending it (%s)", async outcome => {
  await boot();
  if (outcome === "failure") vi.spyOn(WorkerQueryEligibility.prototype, "read").mockImplementation(() => { throw new Error("unavailable"); });
  model.hold = true;
  void ask("search");
  await vi.waitFor(() => expect(model.calls).toHaveLength(1), { timeout: 20_000 });
  const before = Number(process.hrtime.bigint() / 1000n) / 1000;
  model.calls[0]!.release();
  await vi.waitFor(() => expect(answered("search")).toBeGreaterThan(-1), { timeout: 20_000 });
  const result = sent[answered("search")]!.result as { sentAtMs?: number; degradedReason?: string };
  expect(result.degradedReason).toBe(outcome === "failure" ? "MEMORY_RECALL_UNAVAILABLE" : undefined);
  expect(Number(result.sentAtMs)).toBeGreaterThanOrEqual(before);
  expect(Number(result.sentAtMs)).toBeLessThanOrEqual(Number(process.hrtime.bigint() / 1000n) / 1000);
}, 60_000);

it("a search that arrives while a write check waits for the parent's ack is answered before the ack", async () => {
  await boot();
  const acks: Array<() => void> = heldAcks = [];
  void receive({ type: "index", requestId: "batch", records: [record("note", "one more note")] });
  await vi.waitFor(() => expect(acks).toHaveLength(1), { timeout: 20_000 });
  void ask("search");
  await new Promise(resolve => setTimeout(resolve, 200)); // the parent is busy; the helper gives an unanswered ask up after 2 s
  expect(acks, "setup: the same check still waits").toHaveLength(1);
  expect(answered("search"), "answered while the check waits").toBeGreaterThan(-1);
  expect(answered("batch")).toBe(-1);
  heldAcks = null; for (const ack of acks) ack();
  await vi.waitFor(() => expect(answered("batch")).toBeGreaterThan(-1), { timeout: 20_000 });
  expect(sent[answered("batch")]).toMatchObject({ embeddingStatus: "indexed", records: [{ id: "note", version: 1 }] });
}, 60_000);

it("searches that arrive while a write check waits go through the model one batch at a time, and each is answered once", async () => {
  await boot();
  const acks: Array<() => void> = heldAcks = [];
  void receive({ type: "index", requestId: "batch", records: [record("note", "one more note")] });
  await vi.waitFor(() => expect(acks).toHaveLength(1), { timeout: 20_000 });
  const before = model.calls.length;
  model.hold = true;
  void ask("first");
  await vi.waitFor(() => expect(model.calls).toHaveLength(before + 1), { timeout: 20_000 });
  void ask("second");
  await new Promise(resolve => setTimeout(resolve, 100));
  expect(model.calls, "the second waits for the first").toHaveLength(before + 1);
  model.hold = false; for (const call of model.calls) call.release();
  await vi.waitFor(() => expect(answered("second")).toBeGreaterThan(-1), { timeout: 20_000 });
  heldAcks = null; for (const ack of acks) ack();
  await vi.waitFor(() => expect(answered("batch")).toBeGreaterThan(-1), { timeout: 20_000 });
  for (const id of ["first", "second"]) expect(sent.filter(message => message.requestId === id)).toHaveLength(1);
}, 60_000);

it("a search that arrives while a batch is held for merge steps is answered inside the hold", async () => {
  // a word table over the segment gate, as many small writes leave it
  const path = join(dir, "memory-index.db"), db = new DatabaseSync(path); db.exec("PRAGMA journal_mode=WAL");
  db.exec(`CREATE TABLE entries(id TEXT NOT NULL,version INTEGER NOT NULL,scope_id TEXT NOT NULL,text TEXT NOT NULL,PRIMARY KEY(id,version));
    CREATE VIRTUAL TABLE lexical USING fts5(id UNINDEXED,version UNINDEXED,text,tokenize='unicode61');
    CREATE TABLE vectors(id TEXT NOT NULL,version INTEGER NOT NULL,model TEXT NOT NULL,part INTEGER NOT NULL,vector BLOB NOT NULL,PRIMARY KEY(id,version,model,part));
    CREATE TABLE index_meta(key TEXT PRIMARY KEY,value TEXT NOT NULL) WITHOUT ROWID;
    CREATE TABLE lexical_keys(id TEXT NOT NULL,version INTEGER NOT NULL,fts_rowid INTEGER NOT NULL UNIQUE,PRIMARY KEY(id,version));
    INSERT INTO lexical(lexical,rank) VALUES('automerge',0); INSERT INTO lexical(lexical,rank) VALUES('crisismerge',1999);`);
  for (let n = 1000; n < 1060; n++) {
    db.prepare("INSERT INTO entries VALUES(?,1,'fixture-scope',?)").run(`memory:${n}`, `segment word${n} common`);
    db.prepare("INSERT INTO lexical(rowid,id,version,text) VALUES(?,?,1,?)").run(n, `memory:${n}`, `segment word${n} common`);
    db.prepare("INSERT INTO lexical_keys VALUES(?,1,?)").run(`memory:${n}`, n);
  }
  db.close();
  const { MemoryIndex } = await import("./index.ts");
  type Hold = { holdAtGate(start: number): Promise<string>; mergeStep(...args: unknown[]): boolean };
  const proto = MemoryIndex.prototype as unknown as Hold, hold = proto.holdAtGate, merge = proto.mergeStep;
  let holding = false, asked = false, inside: boolean | undefined;
  proto.holdAtGate = async function (this: Hold, start: number) { holding = true; try { return await hold.call(this, start); } finally { holding = false; } };
  proto.mergeStep = function (this: Hold, ...args: unknown[]) { if (holding && !asked) { asked = true; void ask("search"); } return merge.apply(this, args); };
  onSend = message => {
    // the batch is the first work after the open, before any maintenance step can clear the gate
    if (message.type === "initialised") void receive({ type: "index", requestId: "batch", records: [record("next", "one more note")] });
    if (message.type === "query-result") inside = holding;
  };
  await boot();
  await vi.waitFor(() => expect(answered("search")).toBeGreaterThan(-1), { timeout: 20_000 });
  expect(asked, "setup: the batch was held at the gate and merged").toBe(true);
  expect(inside, "the search was answered while the batch was still held").toBe(true);
  await vi.waitFor(() => expect(answered("batch")).toBeGreaterThan(-1), { timeout: 20_000 });
  expect(sent[answered("batch")]).toMatchObject({ records: [{ id: "next", version: 1 }] });
}, 60_000);
