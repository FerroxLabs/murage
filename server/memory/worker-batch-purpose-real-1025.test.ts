// SPDX-License-Identifier: AGPL-3.0-or-later
// Worker message loop owner: memory-worker. Checked WAL and charge controller owners: scperf-p1 and MAIN.
// b15fd9d34f retired the helper ticket handshake. A checked WAL charge can still be refused by the parent.
import { expect, it, vi } from "vitest";
import { mkdtempSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeTempDirSync } from "../testing/cleanup.ts";
import { holdDatabasesUntilExit } from "../testing/left-open-databases.ts";

vi.mock("./embeddings.ts", () => ({ MemoryEmbeddings: class { identity = "fixture"; backend = "native"; embed(texts: string[]) { return Promise.resolve(texts.map(() => [1])); } } }));

type Sent = Record<string, unknown> & { type?: string };
function authority(dir: string) {
  const path = join(dir, "authority.db"), db = new DatabaseSync(path);
  db.exec("PRAGMA journal_mode=WAL; CREATE TABLE memory_meta(id INTEGER PRIMARY KEY, policy_revision INTEGER, deletion_epoch INTEGER, data_revision INTEGER); INSERT INTO memory_meta VALUES(1,1,1,1); CREATE TABLE memory_records(scope_id TEXT, id TEXT, version INTEGER, state TEXT)");
  return { path, db };
}

it("W-BATCH-PURPOSE-REAL-1025 the real helper retries a refused owner deletion charge before acknowledging the whole batch", async () => {
  const dir = mkdtempSync(join(tmpdir(), "batch-purpose-real-"));
  const auth = authority(dir);
  vi.resetModules();
  const realProcess = process, listeners = new Map<string, (message: unknown) => unknown>(), sent: Sent[] = [];
  const receive = (event: unknown) => listeners.get("message")?.(event);
  let first: Sent | undefined;
  let requestRefusal = false;
  const acknowledge = (charge: Sent, granted: boolean) => receive({
    type: "charge-ack", helperRunId: charge.helperRunId, fileId: charge.fileId, attempt: charge.attempt, granted,
  });
  const answer = (message: Sent) => {
    if (message.type !== "charge") return;
    if (requestRefusal && !first && message.purpose === "owner-delete") first = message;
    else queueMicrotask(() => acknowledge(message, true));
  };
  const workerProcess = Object.create(realProcess) as NodeJS.Process;
  Object.defineProperties(workerProcess, {
    on: { value: (event: string, listener: (message: unknown) => unknown) => { if (event === "message" || event === "disconnect" || event === "error") listeners.set(event, listener); return workerProcess; } },
    send: { value: (message: Sent, cb?: (e: Error | null) => void) => { if (typeof cb === "function") cb(null); sent.push(message); answer(message); return true; } },
    exit: { value: vi.fn() },
  });
  vi.stubGlobal("process", workerProcess);
  const exited = holdDatabasesUntilExit();
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});
  const acked = (requestId: string) => sent.find(message => message.type === "index-result" && message.requestId === requestId);
  const records = (deleted: boolean, from = 0, to = 4) => Array.from({ length: to - from }, (_, k) => k + from).map(n => ({ id: `record-${n}`, version: 1, scopeId: "fixture-scope", text: deleted ? "" : `fixture fact number ${n} about the garden`, deleted, archived: true }));
  try {
    await import("./worker.ts");
    receive({ type: "init", indexPath: join(dir, "memory-index.db"), authorityPath: auth.path, modelDirectory: "/unused/model", manifest: { model: "fixture", revision: "1", dimensions: 1, files: [] } });
    await vi.waitFor(() => expect(sent.some(message => message.type === "initialised" || message.type === "error")).toBe(true), { timeout: 20_000 });
    expect(sent.filter(message => message.type === "error"), "fixture: the real index opened").toEqual([]);
    // four records are written first (background work), so the deletions below remove real rows
    receive({ type: "index", requestId: "write", records: records(false) });
    await vi.waitFor(() => expect(acked("write")).toBeTruthy(), { timeout: 20_000 });
    expect((acked("write") as { failed?: unknown; records?: unknown[] }), "fixture: the four records are in the index").toMatchObject({ records: records(false).map(r => ({ id: r.id, version: 1, deleted: false })) });
    requestRefusal = true;
    receive({ type: "index", requestId: "delete", records: records(true) });
    await vi.waitFor(() => expect(first, "owner deletion asks the parent to check the WAL").toBeDefined(), { timeout: 20_000 });
    expect(acked("delete"), "an outstanding checked WAL charge holds the acknowledgment").toBeUndefined();
    acknowledge(first!, false);
    await vi.waitFor(() => expect(acked("delete")).toBeTruthy(), { timeout: 20_000 });
    const beforeAck = sent.slice(sent.indexOf(first!) + 1, sent.indexOf(acked("delete")!));
    expect(beforeAck.filter(message => message.type === "charge")).toContainEqual(expect.objectContaining({
      purpose: "owner-delete", fileId: first!.fileId, helperRunId: first!.helperRunId, attempt: expect.any(Number),
    }));
    expect(beforeAck.find(message => message.type === "charge" && message.purpose === "owner-delete")?.attempt).not.toBe(first!.attempt);
    expect(acked("delete")).toMatchObject({ records: records(true).map(r => ({ id: r.id, version: 1, deleted: true })) });
    expect(acked("delete")).not.toHaveProperty("failed");
  } finally {
    try { await listeners.get("disconnect")?.(undefined); } catch { /* the helper is ending */ }
    errors.mockRestore(); vi.unstubAllGlobals(); vi.resetModules(); exited(); auth.db.close(); removeTempDirSync(dir);
  }
}, 120_000);
