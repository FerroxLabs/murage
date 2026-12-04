// SPDX-License-Identifier: AGPL-3.0-or-later
// Behavioural witnesses for the REAL spawn expression in wal-maintenance.ts (walseam-19m): P1/P2 (the ledger the worker gets) and P4 (the meter copy the worker gets).
// Runs untransformed (vitest.walprod.config.ts): the test transform anchors on the spawn line itself, so a mutant of that line would die in the transform, not by assertion.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import * as workerThreads from "node:worker_threads";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { IO_BUDGET_IDLE_BYTES_PER_MINUTE, ioBudget } from "./io-budget.ts";
import type { IoMeterFileId } from "./engine-exclusion.ts";
import { ensureIoMeter, ioMeterNativeId, ioMeterNativePath, resetIoMeterForTest } from "./io-meter.ts";
import { checkpointLedger } from "./admission-shared.ts";
import { removeTempDirSync } from "./testing/cleanup.ts";

const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms));
async function until(cond: () => boolean, ms = 20_000): Promise<boolean> { const end = Date.now() + ms; while (Date.now() < end) { if (cond()) return true; await sleep(25); } return cond(); }
const syncEsm = async () => (await import("node:module") as unknown as { syncBuiltinESMExports(): void }).syncBuiltinESMExports();
const saved = { ...process.env };
let dir = "";
afterEach(() => { for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k]; Object.assign(process.env, saved); if (dir) removeTempDirSync(dir); });

interface Spawned { workerData: Record<string, unknown>; worker: workerThreads.Worker }
/** Starts the REAL maintenance (real spawn expression, real worker) over a WAL database that has a backlog, records what the spawn handed the worker, runs `body`, and stops. */
async function withRealMaintenance<T>(body: (ctx: { seen: Spawned[]; wal: typeof import("./wal-maintenance.ts"); db: DatabaseSync }) => Promise<T>, extra?: Record<string, unknown>, backlog?: { rows: number; before?: (seen: Spawned[]) => void }): Promise<T> {
  const seen: Spawned[] = [];
  const real = workerThreads.Worker;
  const builtin = process.getBuiltinModule("node:worker_threads") as typeof workerThreads;
  builtin.Worker = class extends real { constructor(source: string | URL, options?: ConstructorParameters<typeof real>[1]) { if (extra && options?.workerData) Object.assign(options.workerData as object, extra); super(source as string, options); seen.push({ workerData: options?.workerData as Record<string, unknown>, worker: this }); } } as typeof real;
  await syncEsm();
  const dir = mkdtempSync(join(tmpdir(), "wal-seam-b-"));
  let db: DatabaseSync | undefined, wal: typeof import("./wal-maintenance.ts") | undefined;
  try {
    wal = await import("./wal-maintenance.ts");
    const file = join(dir, "messages.db");
    db = new DatabaseSync(file); db.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE t(x)");
    wal.startWalMaintenance(file, { setAutocheckpoint() {}, nudge: async () => false } as never);
    await until(() => wal!.walMaintenanceReady(), 20_000);
    backlog?.before?.(seen);
    db.exec("BEGIN"); const st = db.prepare("INSERT INTO t VALUES (?)"); for (let i = 0; i < (backlog?.rows ?? 3000); i++) st.run("x".repeat(1000)); db.exec("COMMIT");
    return await body({ seen, wal, db });
  } finally {
    await wal?.stopWalMaintenance().catch(() => undefined);
    try { db?.close(); } catch { /* closed */ }
    builtin.Worker = real; await syncEsm(); removeTempDirSync(dir);
  }
}

// ---------------------------------------------------------------------------------------------------------------------------------- idle bar in the worker
// 1.0.24 q1024-catchup (FINDING MAIN n4:12085 fix): the worker evaluates checkpointLedger's SOURCE, without its module scope, so the idle bar inside
// it must be self-contained. 755756f9ed read the module constant there: every idle copy threw ReferenceError in the worker and the checkpointer stopped.
// First in this file on purpose: the ledger is this fork's own, and a copy charged earlier in the same minute (P1/P2 copies about 3 MB)
// counts against the idle bar, so after it this copy is rightly refused. The server is idle by the owner's own verdict (ioBudget.setIsIdle, the hook the server sets). The backlog (about 1.5 MB) sits between the old 1 MiB bar and the 4 MiB bar (IO_BUDGET_IDLE_BYTES_PER_MINUTE, shared/health-protocol.mjs).
describe("W-IDLE-BAR-WORKER-1024: the real worker judges an idle minute against the 4 MiB idle bar and keeps running", () => {
  it("idle ledger, 1.5 MB backlog: the real worker copies it, charges it, and never stops", async () => {
    const warn = vi.spyOn(console, "warn");
    let seenIdle = 0n, copiedBytes = 0n, ready = false;
    try {
      await withRealMaintenance(async ({ seen, wal }) => {
        const s = seen[0]!;
        const slots = new BigInt64Array(s.workerData.admission as SharedArrayBuffer), copied = new BigInt64Array(s.workerData.copied as SharedArrayBuffer);
        await until(() => copied[0]! > 0n || warn.mock.calls.some(c => /checkpointer stopped/.test(String(c[0]))));
        seenIdle = Atomics.load(slots, 7); copiedBytes = copied[0]!; ready = wal.walMaintenanceReady();
      }, undefined, { rows: 1500, before: seen => { ioBudget.setIsIdle(() => true); Atomics.store(new BigInt64Array(seen[0]!.workerData.admission as SharedArrayBuffer), 7, 1n); } });
    } finally { ioBudget.setIsIdle(() => false); }
    const stopped = warn.mock.calls.map(c => String(c[0])).filter(l => /checkpointer stopped/.test(l));
    warn.mockRestore();
    expect(seenIdle, "the owner verdict stayed idle for the whole copy (the idle rule judged it)").toBe(1n);
    expect(stopped, "the checkpointer kept running").toEqual([]);
    expect(copiedBytes, "the idle copy under the 4 MiB bar was admitted and done by the real worker").toBeGreaterThan(0n);
    expect(ready).toBe(true);
    expect(IO_BUDGET_IDLE_BYTES_PER_MINUTE).toBe(4 * 1024 * 1024);
  });
});

describe("W-IDLE-BAR-PIN-1024: the shipped ledger source's own idle bar is IO_BUDGET_IDLE_BYTES_PER_MINUTE to the byte", () => {
  it("evaluated as the worker does: an idle copy filling the bar (less the 64 KiB margin) is admitted, one byte more is refused", () => {
    const idleCopy = (ceiling: number) => {
      const worker = (0, eval)("(" + checkpointLedger.toString() + ")")(new SharedArrayBuffer(34 * 8), 7, 2000, { gen: 1 }) as ReturnType<typeof checkpointLedger>;
      const now = Math.floor(Date.now() / 60_000) * 60_000 + 10_000;
      worker.lock(); try { worker.rotate(now); Atomics.store(worker.slots, 7, 1n); } finally { worker.unlock(); }
      try { return worker.beginCopy(ceiling, now) !== null; } catch (error) { return `threw ${String(error)}`; } // base 8e60ae8248: ReferenceError
    };
    const fits = idleCopy(IO_BUDGET_IDLE_BYTES_PER_MINUTE - 65536), over = idleCopy(IO_BUDGET_IDLE_BYTES_PER_MINUTE - 65536 + 1);
    expect(fits, "a copy that fills the idle bar is admitted on an idle minute").toBe(true);
    expect(over, "one byte over the idle bar is refused on an idle minute").toBe(false);
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------- P1 / P2
describe("B19m-ledger: the real worker runs the shipped checkpointLedger", () => {
  it("P1/P2: a log backlog is copied by the real worker AND the shared ledger records the charge (closure, identity and producer of admissionSource)", async () => {
    await withRealMaintenance(async ({ seen }) => {
      const s = seen[0]!;
      const slots = new BigInt64Array(s.workerData.admission as SharedArrayBuffer), copied = new BigInt64Array(s.workerData.copied as SharedArrayBuffer);
      let charged = 0n;
      const ok = await until(() => { charged = charged > slots[8]! ? charged : slots[8]!; return copied[0]! > 0n && charged > 0n; });
      expect(copied[0], "the real worker copied the backlog (an unusable ledger refuses every copy)").toBeGreaterThan(0n);
      expect(charged, "the copy was charged to the shared ledger by the shipped checkpointLedger (slot 8, settled charge)").toBeGreaterThan(0n);
      expect(ok).toBe(true);
      expect(String(s.workerData.admissionSource), "the producer handed to the worker is the shipped function").toBe(checkpointLedger.toString());
    });
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------- P4 (real addon)
describe.skipIf(process.platform !== "linux")("B19m-p4: the spawn hands the worker the published private copy of the real addon", () => {
  it("P4: workerData.nativeMeterPath is ioMeterNativePath() (the private copy), its identity is ioMeterNativeId(), and the worker loads it", async () => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), "wal-seam-p4-")));
    const binary = join(dir, "engine-exclusion.node");
    execFileSync("cc", ["-std=c11", "-D_GNU_SOURCE", "-O2", "-Wall", "-Werror", "-fPIC", "-shared", "-DNAPI_VERSION=9", "-I", resolve(dirname(process.execPath), "../include/node"), "native/engine-exclusion/exclusion.c", "native/engine-exclusion/meter.c", "-o", binary], { stdio: "pipe" });
    process.env.MURAGE_ENGINE_EXCLUSION_PATH = binary; resetIoMeterForTest();
    expect(ensureIoMeter(), "the real addon loads into SQLite").toBe(true);
    const published = ioMeterNativePath(), id = ioMeterNativeId();
    expect(published).toBeTypeOf("string"); expect(published).not.toBe(binary);
    await withRealMaintenance(async ({ seen, wal }) => {
      const s = seen[0]!;
      expect(s.workerData.nativeMeterPath, "the spawn passes the published private copy").toBe(published);
      expect(s.workerData.nativeMeterId).toEqual(id);
      expect(createHash("sha256").update(readFileSync(s.workerData.nativeMeterPath as string)).digest("hex")).toBe((s.workerData.nativeMeterId as IoMeterFileId).sha256);
      expect(await until(() => wal.walMaintenanceReady()), "the real worker loaded that copy and came up").toBe(true);
    });
    expect(existsSync(published!)).toBe(true);
  });
});
