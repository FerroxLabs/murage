// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// Owners: this witness = q1025-forgetkill (MAIN-RULING q1025-forgetkill 2026-12-06T07:30:19Z, FABLE :16565 H2d/H2e); the Forget = the memory
// route (settings.ts memoryOwnerRoute, the handler of POST /api/memory/action) and its job (forget.ts, memory-revocation.ts); the restore =
// installation-restore.ts restoreInstallation (the desktop host's own restore, electron/main.mjs mergeOriginalMemoryDeletions, reaches the same
// restore.ts mergeDestinationMemoryDeletions -> pauseRestoredMemory -> applyMemoryTombstones).
// The owner's line in a chat, captured as memory and learned from (a learned record resting on the captured source), then forgotten by the
// owner. The forgotten words may stay only in the chat line itself (Forget is not Delete chat): not in the captured source's versions, not in
// the learned record, not in any other column of messages.db. Both after the live Forget, and after restoring a backup made before it.
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { beforeEach, expect, it } from "vitest";
import { DATA_DIR } from "../config.ts";
import { closeDatabase, database } from "../database.ts";
import { restoreInstallation } from "../installation-restore.ts";
import { writeInstallationArchive } from "../installation-archive.ts";
import { appendMessage } from "../message-db.ts";
import { removeTempDirSync } from "../testing/cleanup.ts";
import { stopWalMaintenance } from "../wal-maintenance.ts";
import { ownerMemoryTicket } from "./authority.ts";
import { captureWork } from "./chunks.ts";
import { claimMemoryJob, publishMemoryWork } from "./jobs.ts";
import { memoryRevocationIdle, stopMemoryRevocation, wakeMemoryRevocation } from "./memory-revocation.ts";
import { setMemoryMode } from "./repository.ts";
import { memoryOwnerRoute } from "./settings.ts";

const WORD = "zephyrquill";
/** Where a Forget leaves the words on purpose: the chat line (that is Delete chat, forget.ts `originals: "retained outside memory"`). */
const KEPT = /^messages\.(text|json)$|^messages_fts\[match\]$/;
const roster = { bots: [], groups: [] };

/** Every column of every table of messages.db holding the word, and every FTS5 index matching it, with a count. */
function places(dir: string): Record<string, number> {
  const db = new DatabaseSync(join(dir, "messages.db"), { readOnly: true });
  const found: Record<string, number> = {};
  const count = (sql: string, ...args: string[]) => Number((db.prepare(sql).get(...args) as { n: number }).n);
  try {
    for (const t of db.prepare("SELECT name,sql FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%'").all() as Array<{ name: string; sql: string | null }>) {
      if (/^\s*CREATE\s+VIRTUAL/i.test(String(t.sql ?? ""))) {
        if (/fts5\s*\(/i.test(String(t.sql))) { const n = count(`SELECT count(*) AS n FROM "${t.name}" WHERE "${t.name}" MATCH ?`, `"${WORD}"`); if (n) found[`${t.name}[match]`] = n; }
        continue;
      }
      if (/_(data|idx|docsize|config)$/.test(t.name)) continue;
      for (const c of db.prepare(`PRAGMA table_info("${t.name}")`).all() as Array<{ name: string }>) {
        const n = count(`SELECT count(*) AS n FROM "${t.name}" WHERE instr(CAST("${c.name}" AS TEXT),?)>0`, WORD);
        if (n) found[`${t.name}.${c.name}`] = n;
      }
    }
  } finally { db.close(); }
  return found;
}
const outsideChat = (found: Record<string, number>) => Object.keys(found).filter(key => !KEPT.test(key));

async function closeAll() { stopMemoryRevocation(); closeDatabase(); await stopWalMaintenance(); }
/** The owner's chat line, captured and learned from by the memory worker's own capture step (chunks.ts captureWork). */
function seed(): string {
  appendMessage("thread-forgetkill", { id: "m-forgetkill", at: 1, role: "user", kind: "text", text: `Fixture owner note: the ${WORD} gate code lives in the blue binder.` });
  const work = claimMemoryJob("fixture-worker")!;
  publishMemoryWork(work, "fixture-worker", captureWork(work));
  const seeded = places(DATA_DIR);
  // the fixture reaches what it guards: the captured source's version and a learned record hold the words
  expect(seeded["memory_source_versions.payload"], JSON.stringify(seeded)).toBeGreaterThan(0);
  expect(seeded["memory_records.text"], JSON.stringify(seeded)).toBeGreaterThan(0);
  return work.sourceId;
}
/** The owner's Forget through the memory route, then the revocation runner until the Forget's job is done. */
async function forget(id: string, kind: "source" | "record" = "source") {
  await memoryOwnerRoute("/api/memory/action", { action: "forget", kind, id }, ownerMemoryTicket(), roster);
  wakeMemoryRevocation(() => database(), { retryMs: 5, pauseMs: 5, busyPauseMs: 5, busy: () => false });
  await memoryRevocationIdle();
}

beforeEach(async () => { await closeAll(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true }); setMemoryMode("capture"); });

it("an owner Forget of a captured chat line leaves its words only in the chat line, not in the source's versions or the record learned from it", async () => {
  const sourceId = seed();
  await forget(sourceId);
  await closeAll();
  const left = places(DATA_DIR);
  expect(outsideChat(left), JSON.stringify(left)).toEqual([]);
});

// FABLE :16609 H3: a Forget of the learned RECORD ends the captured source it rested on (forget.ts supportingTombstones); that source's
// version is memory too, so its words go with the record's (the source's own chat line stays: Forget is not Delete chat)
it("an owner Forget of the record learned from a captured chat line leaves its words only in the chat line, not in the source it rested on", async () => {
  const sourceId = seed();
  const learned = database().prepare("SELECT DISTINCT e.record_id AS id FROM memory_evidence e JOIN memory_records r ON r.id=e.record_id WHERE e.source_id=? AND instr(r.text,?)>0").all(sourceId, WORD) as Array<{ id: string }>;
  expect(learned.length, JSON.stringify(learned)).toBeGreaterThan(0);
  for (const { id } of learned) await forget(id, "record");
  await closeAll();
  const left = places(DATA_DIR);
  expect(left["messages.text"], JSON.stringify(left)).toBe(1);
  expect(outsideChat(left), JSON.stringify(left)).toEqual([]);
});

it("restoring a backup made before the owner's Forget brings the forgotten words back only in the chat line", async () => {
  const sourceId = seed();
  writeFileSync(join(DATA_DIR, "bots.json"), "[]"); writeFileSync(join(DATA_DIR, "groups.json"), "[]");
  await closeAll();
  const root = mkdtempSync(join(tmpdir(), "murage-forgetkill-restore-"));
  try {
    const archive = join(root, "backup.zip");
    const backup = await writeInstallationArchive(DATA_DIR, archive);
    database();
    await forget(sourceId);
    await closeAll();
    await restoreInstallation(DATA_DIR, archive, backup.sha256);
    const restored = places(DATA_DIR);
    // the backup's copy of the chat line is back (the fixture restored what it guards), and nothing else of the Forget's words
    expect(restored["messages.text"], JSON.stringify(restored)).toBe(1);
    expect(outsideChat(restored), JSON.stringify(restored)).toEqual([]);
  } finally { removeTempDirSync(root); }
});
