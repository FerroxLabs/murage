// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// Restoring a backup made before a Forget: the forget's tombstones travel into
// the restored file (restore.ts mergeDestinationMemoryDeletions), and every
// record they end comes back deleted AND without its words, the same end state
// a live Forget leaves (forget-scrub.test.ts).
import { mkdirSync, mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { backup, DatabaseSync } from "node:sqlite";
import { beforeEach, expect, it } from "vitest";
import { DATA_DIR } from "../config.ts";
import { closeDatabase, database } from "../database.ts";
import { appendMessage } from "../message-db.ts";
import { setMemoryMode } from "./repository.ts";
import { claimMemoryJob, publishMemoryWork } from "./jobs.ts";
import { captureWork } from "./chunks.ts";
import { ownerMemoryTicket } from "./authority.ts";
import { forgetMemory } from "./forget.ts";
import { mergeDestinationMemoryDeletions } from "./restore.ts";
import { forgottenLineKeys } from "./line-keys.ts";
import { SET_ASIDE_KEY } from "./set-aside.ts";
import { stopWalMaintenance } from "../wal-maintenance.ts";
import { removeTempDirSync } from "../testing/cleanup.ts";

beforeEach(async () => { closeDatabase(); await stopWalMaintenance(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true }); setMemoryMode("capture"); });

it("a record restored as deleted from a pre-Forget backup comes back without its words", async () => {
  appendMessage("thread", { id: "source", at: 1, role: "user", kind: "text", text: "SENTINEL-RESTORE my old address" });
  const work = claimMemoryJob("worker")!; publishMemoryWork(work, "worker", captureWork(work));
  const root = mkdtempSync(join(tmpdir(), "murage-restore-scrub-"));
  try {
    const candidate = join(root, "candidate"); mkdirSync(candidate);
    await backup(database(), join(candidate, "messages.db"));
    forgetMemory(ownerMemoryTicket(), { kind: "source", id: work.sourceId });
    closeDatabase(); await stopWalMaintenance();
    expect(mergeDestinationMemoryDeletions(DATA_DIR, candidate).merged).toBeGreaterThan(0);
    const restored = new DatabaseSync(join(candidate, "messages.db"));
    try {
      const rows = restored.prepare("SELECT state,text FROM memory_records").all();
      expect(rows.length).toBeGreaterThan(0);
      expect(rows.every(row => row.state === "deleted")).toBe(true);
      expect(Number(restored.prepare("SELECT count(*) AS n FROM memory_records WHERE text LIKE '%SENTINEL-RESTORE%'").get()!.n)).toBe(0);
    } finally { restored.close(); }
  } finally { removeTempDirSync(root); }
});

it("a saved copy from a pre-Forget backup leaves when it holds only the forgotten line; one with another fact or no text stays", async () => {
  const line = "The fixture pond is beside the yellow bench.", texts = [line, `${line}\n\n- ${line}`, `${line}\nThe fixture shed is green.`, " \n"];
  const saved = texts.map((text, i) => SET_ASIDE_KEY + JSON.stringify(["fixture-hold", "memory_records", i + 1, JSON.stringify({ id: `rec-${i}`, version: 1, text })]));
  const root = mkdtempSync(join(tmpdir(), "murage-restore-scrub-"));
  try {
    const candidate = join(root, "candidate"); mkdirSync(candidate);
    await backup(database(), join(candidate, "messages.db"));
    const older = new DatabaseSync(join(candidate, "messages.db"));
    try { for (const name of saved) older.prepare("INSERT INTO transcript_index_state(name,done,cursor,skipped) VALUES(?,1,0,0)").run(name); } finally { older.close(); }
    // since that backup the owner forgot the line here, from a record of another id
    database().prepare("INSERT INTO memory_tombstones(id,target_type,target_id,revision,content_hash,epoch,reason,created_at) VALUES('tomb-line','import','rec-other',NULL,?,5,'notebook-complete',1)").run(forgottenLineKeys(line)[0]!);
    closeDatabase(); await stopWalMaintenance();
    mergeDestinationMemoryDeletions(DATA_DIR, candidate);
    const restored = new DatabaseSync(join(candidate, "messages.db"));
    try { expect(restored.prepare("SELECT name FROM transcript_index_state WHERE name GLOB ?").all(SET_ASIDE_KEY + "*").map(row => String(row.name)).sort()).toEqual(saved.slice(2).sort()); }
    finally { restored.close(); }
  } finally { removeTempDirSync(root); }
});
