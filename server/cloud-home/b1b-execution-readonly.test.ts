// SPDX-License-Identifier: AGPL-3.0-or-later
// MAIN-RULING 2026-12-06T22:45:00Z (1) + 22:46:20Z (closes ASTRA :17302): a read-only (full-disk) Cloud home cannot write its execution lease, so the
// hold lives in the process: open() stays false and every B1b caller sees the home paused. Driven on a store opened read-only, as the home's own is,
// with the process marked read-only (setReadOnly sticks for the process, so these rows live in their own file). The real boot is witnessed end to end
// by low-disk-strict.test.ts CLOUD-LEASE, where the restore's config write is refused first.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, describe, expect, it } from "vitest";
import { CloudSessions } from "../cloud-sessions.ts";
import { setReadOnly } from "../read-only-state.ts";
import { HomeExecutionGate } from "./b1b-execution.ts";

const dir = mkdtempSync(join(tmpdir(), "b1b-readonly-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
setReadOnly({ since: Date.now(), reason: "start-floor", freeBytes: 1, needBytes: 2 });
/** A home store made while the disk had room (`before` runs then), reopened read-only as a full-disk start opens it. */
function readOnlyStore(name: string, before?: (gate: HomeExecutionGate) => void): DatabaseSync {
  const file = join(dir, `${name}.db`), db = new DatabaseSync(file);
  try { new CloudSessions(db); before?.(new HomeExecutionGate(db, () => true)); } finally { db.close(); }
  return new DatabaseSync(file, { readOnly: true });
}
const leaseRows = (db: DatabaseSync) => db.prepare("SELECT key FROM cloud_meta WHERE key IN ('lease-hold','lease-previous-pause')").all();

describe("a read-only Cloud home's execution lease", () => {
  it("boot hold (index.ts holdLease at start): the gate stays closed with authority, nothing written", () => {
    const db = readOnlyStore("boot");
    try {
      const gate = new HomeExecutionGate(db, () => true);
      gate.holdLease(false);
      expect(gate.open()).toBe(false);
      expect(gate.leaseHeld()).toBe(true);
      expect(() => gate.requireOpen()).toThrow("Your Cloud is paused.");
      expect(leaseRows(db)).toEqual([]);
    } finally { db.close(); }
  });

  it("restore path (leaseRestore releases the lease): a release the read-only store refuses leaves the gate closed", () => {
    const db = readOnlyStore("restore");
    try {
      const gate = new HomeExecutionGate(db, () => true);
      gate.holdLease(false);
      expect(() => gate.releaseLease()).toThrow(/readonly/i);
      expect(gate.open()).toBe(false);
    } finally { db.close(); }
  });

  it("automations resume (lifecycle resume refuses while leaseHeld()): a stopped home stays held after the read-only start", () => {
    const db = readOnlyStore("resume", gate => gate.hold("stop", false));
    try {
      const gate = new HomeExecutionGate(db, () => true);
      gate.holdLease(false);
      expect(gate.explicitHeld()).toBe(true);
      expect(gate.leaseHeld()).toBe(true);
      expect(gate.open()).toBe(false);
    } finally { db.close(); }
  });

  it("a release that lands clears the in-process hold (the disk had room again)", () => {
    const db = new DatabaseSync(":memory:");
    try {
      new CloudSessions(db);
      const gate = new HomeExecutionGate(db, () => true);
      gate.holdLease(false);
      expect(gate.open()).toBe(false);
      gate.releaseLease();
      expect(gate.leaseHeld()).toBe(false);
      expect(gate.open()).toBe(true);
    } finally { db.close(); }
  });
});
