// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// Owner: q1026-memperf3 (tracked-notebook poller, import.ts syncTrackedMemoryImports). Seed side: workspace.ts ensureWorkspace owners.
// G04c (board :43188): a tracked notebook whose MEMORY.md is missing at startup is rewritten with the built-in seed (workspace.ts
// ensureWorkspace), and the tracked sync then replaced the owner's active notebook memory with the seed's words. The seed is no owner
// edit (discovery skips it, import.ts migrateDetectedMemoryNotebooks): the tracked memory stays; a real owner edit still imports.
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DATA_DIR } from "../config.ts";
import { closeDatabase, database } from "../database.ts";
import { ensureWorkspace, MEMORY_SEED } from "../workspace.ts";
import { ownerMemoryTicket } from "./authority.ts";
import { reconcileMemoryRoster } from "./policy.ts";
import { commitMemoryImport, previewMemoryImport, syncTrackedMemoryImports } from "./import.ts";
import { removeTempDirSync } from "../testing/cleanup.ts";

const roster = { bots: [{ id: "a", threadId: "thread-a" }], groups: [] };
beforeEach(() => {
  closeDatabase(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true });
  reconcileMemoryRoster(roster);
  database().exec("UPDATE memory_meta SET mode='active'");
});
const OWNER = "# Memory\n\nThe fixture owner prefers short replies and keeps the garden plan in topic notes.\n";
const active = () => (database().prepare("SELECT text FROM memory_records WHERE id LIKE '%:chunk:%' AND state='active' ORDER BY id").all() as Array<{ text: string }>).map(row => row.text).join("\n");
function track() {
  const path = join(ensureWorkspace("a"), "MEMORY.md"), ticket = ownerMemoryTicket();
  writeFileSync(path, OWNER);
  commitMemoryImport(ticket, previewMemoryImport(ticket, [{ kind: "bot", botId: "a" }], roster).previewId, roster, true);
  return path;
}
// each look is 61 s after the last on the poller's own clock, so every poll is due and takes the full read
afterEach(() => { vi.restoreAllMocks(); });
let offset = 0;
function poll() {
  const realNow = Date.now.bind(Date);
  if (!vi.isMockFunction(Date.now)) vi.spyOn(Date, "now").mockImplementation(() => realNow() + offset);
  offset += 61_000;
  database().exec("UPDATE memory_scope_bindings SET intent=json_set(intent,'$.checkedAt',0) WHERE subject_id='notebook-link'");
  syncTrackedMemoryImports(roster);
}

it("G04c: a tracked notebook missing at startup is rewritten with the seed and its active memory keeps the owner's words", () => {
  const path = track();
  expect(active()).toContain("prefers short replies");
  rmSync(path);
  ensureWorkspace("a");
  poll();
  expect(active(), "the seed replaced the tracked active memory").toContain("prefers short replies");
  expect(active()).not.toContain(MEMORY_SEED.split("\n")[2]);
});

it("G04c: after the seed, a real owner edit to the tracked notebook still imports", () => {
  const path = track();
  rmSync(path);
  ensureWorkspace("a");
  poll();
  writeFileSync(path, "# Memory\n\nThe fixture owner now prefers long replies.\n");
  poll();
  expect(active(), "an owner edit after the seed did not import").toContain("prefers long replies");
  expect(active()).not.toContain("prefers short replies");
});
