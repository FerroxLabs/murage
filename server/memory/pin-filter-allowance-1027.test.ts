// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// A turn whose sender is not proven to be the owner is handed only the pins that rest on its own thread. That question is asked inside the
// turn's allowance: read a page at a time, paid for before each read, and one it cannot pay for is not answered.
import { useOutsideStoreFixture } from "../testing/outside-store-fixture.ts";
import { expect, it, vi } from "vitest";
import { database } from "../database.ts";
import { buildMemoryBundle } from "./bundle.ts";
import { LineageAllowance } from "./lineage-allowance.ts";
import { MemoryPinProjectionPending } from "./recall-recovery.ts";
import { access, hits, world } from "./testing/xthread-world.ts";

useOutsideStoreFixture();

const LINES = 3000;
function pinned() {
  const { person, x } = world({ flipFirst: false }), db = database();
  db.prepare("UPDATE memory_records SET owner_pinned=1,kind='constraint' WHERE id=? AND version=?").run(x.id, x.version);
  // the pin rests on many places of one line of thread t1
  const e = db.prepare("SELECT * FROM memory_evidence WHERE record_id=? AND record_version=? LIMIT 1").get(x.id, x.version)!;
  const columns = Object.keys(e), add = db.prepare(`INSERT OR IGNORE INTO memory_evidence(${columns.join(",")}) VALUES(${columns.map(() => "?").join(",")})`);
  db.exec("BEGIN"); for (let n = 1; n <= LINES; n++) add.run(...columns.map(name => name === "start_byte" ? 100_000 + n : name === "end_byte" ? 100_001 + n : e[name]) as never[]); db.exec("COMMIT");
  expect(Number(db.prepare("SELECT COUNT(*) AS n FROM memory_evidence WHERE record_id=?").get(x.id)!.n), "setup").toBeGreaterThan(LINES);
  return { reader: access("finch", "t2", { human: person, notOwnerAudience: true, ownThreadOnly: true }), own: access("finch", "t1", { human: person, notOwnerAudience: true, ownThreadOnly: true }), x };
}

it("a pin of another thread is left out after its first page, whatever it rests on, and that page is paid for", async () => {
  const { reader, x } = pinned(), allowance = LineageAllowance.tool(100), reserved = vi.spyOn(allowance, "reserveRows"), paid = vi.spyOn(allowance, "spendRows");
  const bundle = await buildMemoryBundle("", reader, hits([x]), { allowance });
  expect(bundle.pinned).toEqual([]);
  expect(reserved).toHaveBeenCalled(); expect(paid).toHaveBeenCalled();
  expect(allowance.spent).toBeLessThan(10);
});
it("a pin the allowance cannot pay for is not read to its end: the answer is not known yet, never a guess", async () => {
  const { own, x } = pinned(), allowance = LineageAllowance.tool(20);
  await expect(buildMemoryBundle("", own, hits([x]), { allowance })).rejects.toBeInstanceOf(MemoryPinProjectionPending);
  expect(allowance.hit).toBe(true);
});
