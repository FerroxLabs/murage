// SPDX-License-Identifier: AGPL-3.0-or-later
// q1025-idlestarve-fable (owners: the helper's batch loop worker.ts = this lane, the ticket book helper-admission.ts and its issuer
// worker-controller.ts = scperf-p1, rulings = MAIN).
// W-BATCH-PURPOSE-REAL-1025, the real path of the "write put off with no check owed" row (worker.ts: only a check the log really owes
// keeps the batch's purpose). Everything the helper runs is real here: its own message loop (worker.ts process.on("message") -> drain),
// the real MemoryIndex on a real index file (applyBatch -> the checked writer -> helperHasGrant), the real ticket book
// (helper-admission.ts) and the real maintenance step that follows a refused batch. The test stands in for the PARENT only: it answers
// the helper's asks over the channel, as worker-controller.ts does (a ticket, or a ticket cut to a smaller step: stepBytes).
// The put-off is the production one: the parent answers an owner deletion's ask with a CUT ticket, the step plan changes, and the write
// the helper had planned is put off (index-wal.ts admit -> BG_DEFERRED -> index.ts applyBatch "check-owed", no check owed). The
// maintenance that follows is background work: the owner's ticket is handed back unused before it, and nothing of it is spent or
// charged as the owner's. The batch is then written under the next ticket and acknowledged.
import { expect, it, vi } from "vitest";
import { mkdtempSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeTempDirSync } from "../testing/cleanup.ts";
import { IoBudget, type AdmissionTicket } from "../io-budget.ts";

vi.mock("./embeddings.ts", () => ({ MemoryEmbeddings: class { identity = "fixture"; backend = "native"; embed(texts: string[]) { return Promise.resolve(texts.map(() => [1])); } } }));

type Sent = Record<string, unknown> & { type?: string };
const MiB = 1024 * 1024;
/** What the parent cuts the owner deletion's first ticket to (worker-controller.ts: an adaptive ask is answered with the room there is). */
const CUT_BYTES = 2 * MiB;

function authority(dir: string) {
  const path = join(dir, "authority.db"), db = new DatabaseSync(path);
  db.exec("PRAGMA journal_mode=WAL; CREATE TABLE memory_meta(id INTEGER PRIMARY KEY, policy_revision INTEGER, deletion_epoch INTEGER, data_revision INTEGER); INSERT INTO memory_meta VALUES(1,1,1,1); CREATE TABLE memory_records(scope_id TEXT, id TEXT, version INTEGER, state TEXT)");
  return { path, db };
}

it("W-BATCH-PURPOSE-REAL-1025 the real helper loop on the real index: an owner deletion's write put off by a cut ticket (no check owed) hands that ticket back unused before the maintenance that follows, nothing is charged as the owner's meanwhile, and the batch is written under the next ticket and acknowledged", async () => {
  const dir = mkdtempSync(join(tmpdir(), "batch-purpose-real-"));
  const auth = authority(dir);
  vi.resetModules();
  const realProcess = process, listeners = new Map<string, (message: unknown) => unknown>(), sent: Sent[] = [];
  // the parent: a real ledger issues the tickets (testing/helper-permits.ts shape), the reply is delivered in the ask's own turn
  let at = 0, sequence = 0, cutNext = false;
  const budget = new IoBudget({ read: () => ({ at, fsWriteBlocks: 0, cpuMicros: 0 }), log: () => {} });
  const open = new Map<string, AdmissionTicket>();
  const cuts: string[] = [];
  const receive = (event: unknown) => listeners.get("message")?.(event);
  const answer = (message: Sent) => {
    if (message.type === "bg-grant-request") {
      const cut = cutNext && message.purpose === "owner-delete"; if (cut) cutNext = false;
      const ceiling = cut ? Math.min(Number(message.ceiling), CUT_BYTES) : Number(message.ceiling);
      let ticket = budget.admit("BG", ceiling);
      if (!ticket) { at = (Math.floor(at / 60_000) + 1) * 60_000; ticket = budget.admit("BG", ceiling); }
      if (!ticket) throw new Error("FIXTURE_HELPER_STEP_TOO_LARGE");
      const id = `permit-${++sequence}`; open.set(id, ticket); if (cut) cuts.push(id);
      // (after the cut every later ticket names the same step, as the parent's do while the room is the same: the plan stays)
      receive({ type: "bg-grant", ticket: { ...ticket, id, purpose: message.purpose, ...(cut || cuts.length ? { stepBytes: CUT_BYTES } : {}) } });
    } else if (message.type === "bg-grant-settle") {
      const ticket = open.get(String(message.id)); if (!ticket) throw new Error("FIXTURE_UNKNOWN_HELPER_PERMIT");
      budget.settle(ticket, Number(message.used)); open.delete(String(message.id));
    } else if (message.type === "charge") queueMicrotask(() => receive({ type: "charge-ack", helperRunId: message.helperRunId, fileId: message.fileId, attempt: message.attempt, granted: true }));
  };
  const workerProcess = Object.create(realProcess) as NodeJS.Process;
  Object.defineProperties(workerProcess, {
    on: { value: (event: string, listener: (message: unknown) => unknown) => { if (event === "message" || event === "disconnect" || event === "error") listeners.set(event, listener); return workerProcess; } },
    send: { value: (message: Sent, cb?: (e: Error | null) => void) => { if (typeof cb === "function") cb(null); sent.push(message); answer(message); if (message.type === "index-result" && message.requestId === "delete-first" && chain) { const next = chain; chain = null; next(); } return true; } },
    exit: { value: vi.fn() },
  });
  vi.stubGlobal("process", workerProcess);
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
    expect(open.size, "fixture: no ticket is out before the owner's deletion").toBe(0);
    // the owner deletes two of them: the index now owes their scrub (a maintenance step). In the turn that deletion is acknowledged
    // the owner's next deletion arrives, and its first ask is answered with a cut ticket: the write is put off with the scrub still owed
    let from = -1;
    chain = () => { from = sent.length; cutNext = true; receive({ type: "index", requestId: "delete", records: records(true, 2, 4) }); };
    receive({ type: "index", requestId: "delete-first", records: records(true, 0, 2) });
    await vi.waitFor(() => expect(acked("delete")).toBeTruthy(), { timeout: 20_000 });
    const window = sent.slice(from, sent.indexOf(acked("delete")!) + 1);
    const transcript = window.map(message => `${message.type}${message.purpose ? `:${String(message.purpose)}` : ""}${message.id ? `:${String(message.id)}` : ""}${message.used !== undefined ? `:used=${Number(message.used) > 0 ? ">0" : "0"}` : ""}${message.scrubOwed !== undefined ? `:scrubOwed=${String(message.scrubOwed)}` : ""}`);
    console.log(`[W-BATCH-PURPOSE-REAL-1025] cut=${JSON.stringify(cuts)} ${JSON.stringify(transcript)}`);
    expect(cuts.length, `fixture: the owner deletion's first ask was answered with a cut ticket: ${JSON.stringify(transcript)}`).toBe(1);
    const cutId = cuts[0]!, settledAt = window.findIndex(message => message.type === "bg-grant-settle" && message.id === cutId);
    const askedAt = window.findIndex(message => message.type === "bg-grant-request" && message.purpose === "owner-delete");
    // the write was put off (the plan changed): the cut ticket is handed back unused, and nothing is charged or asked as the owner's
    // between its grant and its return (the maintenance that follows the put-off is background work)
    expect({ returned: settledAt > askedAt, used: Number(window[settledAt]?.used ?? -1) }, `the cut ticket is handed back unused before the maintenance step: ${JSON.stringify(transcript)}`).toEqual({ returned: true, used: 0 });
    expect(window.slice(askedAt + 1, settledAt).filter(message => message.purpose === "owner-delete").map(message => message.type), JSON.stringify(transcript)).toEqual([]);
    // the batch is then written under a later ticket of the owner's and acknowledged whole
    expect({ asks: window.filter(message => message.type === "bg-grant-request" && message.purpose === "owner-delete").length >= 2, failed: (acked("delete") as { failed?: unknown }).failed ?? null, records: (acked("delete") as { records: unknown[] }).records }, JSON.stringify(transcript))
      .toEqual({ asks: true, failed: null, records: records(true, 2, 4).map(r => ({ id: r.id, version: 1, deleted: true })) });
  } finally {
    try { await listeners.get("disconnect")?.(undefined); } catch { /* the helper is ending */ }
    errors.mockRestore(); vi.unstubAllGlobals(); vi.resetModules(); auth.db.close(); removeTempDirSync(dir);
  }
}, 120_000);
