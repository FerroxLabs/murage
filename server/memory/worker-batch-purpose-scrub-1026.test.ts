// SPDX-License-Identifier: AGPL-3.0-or-later
// The q1026-green5 (e5cca00840) version of W-BATCH-PURPOSE-REAL-1025, kept beside the Projects one (worker-batch-purpose-real-1025.test.ts,
// the refused owner-deletion charge retry) at the Projects fold: the two rows grew different fixtures for the same ruled change.
// q1025-idlestarve-fable (owners: the helper's batch loop worker.ts = this lane, the ticket book helper-admission.ts and its issuer
// worker-controller.ts = scperf-p1, rulings = MAIN).
// W-BATCH-PURPOSE-REAL-1025, the real helper loop (worker.ts process.on("message") -> drain) on the real MemoryIndex and a real index
// file. The test stands in for the PARENT only: it answers the helper's charges over the channel, as worker-controller.ts does.
// MAIN-RULING 2026-12-09T08:01:43Z (1) (board :19285) deleted the background tickets and the helper's grant handshake, so the rows that
// asserted a cut ticket was handed back unused before the maintenance step checked only that pacing and are gone. What they checked
// through it stays, directly: the owner's deletion that arrives in the turn its first deletion is acknowledged (a scrub now owed) is
// written and acknowledged whole, and the deleted records are gone from the index.
import { expect, it, vi } from "vitest";
import { mkdtempSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeTempDirSync } from "../testing/cleanup.ts";
import { holdDatabasesUntilExit } from "../testing/left-open-databases.ts";

vi.mock("./embeddings.ts", () => ({ MemoryEmbeddings: class { identity = "fixture"; backend = "native"; embed(texts: string[]) { return Promise.resolve(texts.map(() => [1])); } } }));

type Sent = Record<string, unknown> & { type?: string };
/** The deleted records' rows the index still holds (index.ts entries and lexical_keys; a deletion removes both, index.ts applyBatch). */
const INDEX_ROWS = (db: DatabaseSync) => db.prepare("SELECT id FROM entries WHERE id LIKE 'record-%' UNION ALL SELECT id FROM lexical_keys WHERE id LIKE 'record-%'").all();

function authority(dir: string) {
  const path = join(dir, "authority.db"), db = new DatabaseSync(path);
  db.exec("PRAGMA journal_mode=WAL; CREATE TABLE memory_meta(id INTEGER PRIMARY KEY, policy_revision INTEGER, deletion_epoch INTEGER, data_revision INTEGER); INSERT INTO memory_meta VALUES(1,1,1,1); CREATE TABLE memory_records(scope_id TEXT, id TEXT, version INTEGER, state TEXT)");
  return { path, db };
}

it("W-BATCH-PURPOSE-REAL-1025 the real helper loop on the real index: the owner's deletion that arrives while the first deletion's scrub is owed is written and acknowledged whole, and its records are gone from the index", async () => {
  const dir = mkdtempSync(join(tmpdir(), "batch-purpose-real-"));
  const auth = authority(dir);
  vi.resetModules();
  const realProcess = process, listeners = new Map<string, (message: unknown) => unknown>(), sent: Sent[] = [];
  const receive = (event: unknown) => listeners.get("message")?.(event);
  const answer = (message: Sent) => {
    if (message.type === "charge") queueMicrotask(() => receive({ type: "charge-ack", helperRunId: message.helperRunId, fileId: message.fileId, attempt: message.attempt, granted: true }));
  };
  const workerProcess = Object.create(realProcess) as NodeJS.Process;
  Object.defineProperties(workerProcess, {
    on: { value: (event: string, listener: (message: unknown) => unknown) => { if (event === "message" || event === "disconnect" || event === "error") listeners.set(event, listener); return workerProcess; } },
    send: { value: (message: Sent, cb?: (e: Error | null) => void) => { if (typeof cb === "function") cb(null); sent.push(message); answer(message); if (message.type === "index-result" && message.requestId === "delete-first" && chain) { const next = chain; chain = null; next(); } return true; } },
    exit: { value: vi.fn() },
  });
  vi.stubGlobal("process", workerProcess);
  const exited = holdDatabasesUntilExit();
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});
  const acked = (requestId: string) => sent.find(message => message.type === "index-result" && message.requestId === requestId);
  const records = (deleted: boolean, from = 0, to = 4) => Array.from({ length: to - from }, (_, k) => k + from).map(n => ({ id: `record-${n}`, version: 1, scopeId: "fixture-scope", text: deleted ? "" : `fixture fact number ${n} about the garden`, deleted, archived: true }));
  let chain: (() => void) | null = null;
  try {
    await import("./worker.ts");
    receive({ type: "init", indexPath: join(dir, "memory-index.db"), authorityPath: auth.path, modelDirectory: "/unused/model", manifest: { model: "fixture", revision: "1", dimensions: 1, files: [] } });
    await vi.waitFor(() => expect(sent.some(message => message.type === "initialised" || message.type === "error")).toBe(true), { timeout: 20_000 });
    expect(sent.filter(message => message.type === "error"), "fixture: the real index opened").toEqual([]);
    // four records are written first (background work), so the deletions below remove real rows
    receive({ type: "index", requestId: "write", records: records(false) });
    await vi.waitFor(() => expect(acked("write")).toBeTruthy(), { timeout: 20_000 });
    expect((acked("write") as { failed?: unknown; records?: unknown[] }), "fixture: the four records are in the index").toMatchObject({ records: records(false).map(r => ({ id: r.id, version: 1, deleted: false })) });
    { const index = new DatabaseSync(join(dir, "memory-index.db"), { readOnly: true }); try { expect(INDEX_ROWS(index).length, "fixture: the four records' rows are in the index file").toBe(8); } finally { index.close(); } }
    // the owner deletes two of them: the index now owes their scrub (a maintenance step). In the turn that deletion is acknowledged
    // the owner's next deletion arrives, with the scrub still owed
    let from = -1;
    chain = () => { from = sent.length; receive({ type: "index", requestId: "delete", records: records(true, 2, 4) }); };
    receive({ type: "index", requestId: "delete-first", records: records(true, 0, 2) });
    await vi.waitFor(() => expect(acked("delete")).toBeTruthy(), { timeout: 20_000 });
    const window = sent.slice(from, sent.indexOf(acked("delete")!) + 1);
    const transcript = window.map(message => `${message.type}${message.purpose ? `:${String(message.purpose)}` : ""}${message.id ? `:${String(message.id)}` : ""}${message.used !== undefined ? `:used=${Number(message.used) > 0 ? ">0" : "0"}` : ""}${message.scrubOwed !== undefined ? `:scrubOwed=${String(message.scrubOwed)}` : ""}`);
    console.log(`[W-BATCH-PURPOSE-REAL-1025] ${JSON.stringify(transcript)}`);
    expect((acked("delete-first") as { scrubOwed?: unknown }).scrubOwed, `fixture: the first deletion left a scrub owed: ${JSON.stringify(transcript)}`).toBe(true);
    // the second deletion is written and acknowledged whole: nothing of the owner's deletion is lost or put off for good
    expect({ failed: (acked("delete") as { failed?: unknown }).failed ?? null, records: (acked("delete") as { records: unknown[] }).records }, JSON.stringify(transcript))
      .toEqual({ failed: null, records: records(true, 2, 4).map(r => ({ id: r.id, version: 1, deleted: true })) });
    // and the index holds none of the four deleted records
    const index = new DatabaseSync(join(dir, "memory-index.db"), { readOnly: true });
    try { expect(INDEX_ROWS(index), "the deleted records are gone from the index").toEqual([]); } finally { index.close(); }
  } finally {
    try { await listeners.get("disconnect")?.(undefined); } catch { /* the helper is ending */ }
    errors.mockRestore(); vi.unstubAllGlobals(); vi.resetModules(); exited(); auth.db.close(); removeTempDirSync(dir);
  }
}, 120_000);
