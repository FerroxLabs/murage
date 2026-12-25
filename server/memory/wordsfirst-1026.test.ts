// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// q1026-wordsfirst (owner: q1026-wordsfirst, ledger M16; rule: MAIN-RULING :20328 (2); the pick itself: memory-revocation.ts wordsOwedJob in the
// runner's tick). The TWOJOBS tidyUntouchedWhenGone field, taken over from forgetblank-1025.test.ts (owner of that row: q1026-basemerge).
// An older tidy job is queued ahead of an owner source Forget; the Forget is the Memory screen's POST /api/memory/action on the real booted
// server (server/testing/forgetblank-server.ts), killed right after its own COMMIT (server/testing/forgetblank-1025-preload.mjs); then the real
// server starts again idle on the same data folder. The forgotten words must be blanked before the older tidy job runs (ASTRA :17392), and
// with no pacing the tidy job then runs to its end too (no hold, MAIN-RULING :19310).
import { mkdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { crashSignal } from "../testing/forget-crash.ts";
import { expect, it } from "vitest";
import { DATA_DIR } from "../config.ts";
import { closeDatabase, database } from "../database.ts";
import { removeTempDirSync } from "../testing/cleanup.ts";
import { onServer } from "../testing/forgetblank-server.ts";
import { sleep } from "../testing/strict-fs.ts";
import { stopWalMaintenance } from "../wal-maintenance.ts";
import { captureSource } from "./capture.ts";
import { createRevocationJob, INLINE_REVOCATION, REVOCATION_JOB_SUBJECT, SOURCE_WORK_ROWS } from "./memory-revocation.ts";
import { reconcileMemoryRoster } from "./policy.ts";

const WORD = "quillmarrow";
const SOURCE = "fixture-wordsfirst-source";
// past the Forget's own page and the job slice the server runs inline in the Forget's request, so the kill leaves the restart words to blank
const VERSIONS = SOURCE_WORK_ROWS + INLINE_REVOCATION.rows + 44;
const roster = { bots: [{ id: "a", threadId: "thread-a" }], groups: [] };
const PRELOAD = join(dirname(fileURLToPath(import.meta.url)), "..", "testing", "forgetblank-1025-preload.mjs");
/** An older queued job that owes no words: a records revocation's `refs` job, queued before the Forget, so the oldest-row pick reaches it first. */
const TIDY = { v: 2 as const, id: "fixture-older-tidy", phases: ["refs" as const, "done" as const], c: null, cause: "fixture-tidy" };
const TIDY_ROW = `${REVOCATION_JOB_SUBJECT}:${TIDY.id}`;
const tidyIntent = (db: DatabaseSync) => db.prepare("SELECT intent FROM memory_scope_bindings WHERE id=?").get(TIDY_ROW)?.intent as string | undefined;
const versionsWithWords = (db: DatabaseSync) => Number(db.prepare("SELECT count(*) AS n FROM memory_source_versions WHERE source_id=? AND instr(payload,?)>0").get(SOURCE, WORD)!.n);

it("M16: an older tidy job queued ahead of a source Forget killed after its commit, then the real server started idle: the forgotten words are blanked before the older tidy job runs, and the tidy job then ends with no hold", { timeout: 900_000 }, async () => {
  closeDatabase(); await stopWalMaintenance(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true });
  reconcileMemoryRoster(roster);
  const seedDb = database();
  seedDb.exec("UPDATE memory_meta SET mode='active'");
  captureSource(seedDb, { id: SOURCE, threadId: "thread-a", origin: { kind: "attended" }, kind: "text", speaker: "owner", outcome: "recorded", text: `The owner said ${WORD} once.` });
  seedDb.prepare("WITH RECURSIVE k(value) AS (SELECT 1 UNION ALL SELECT value+1 FROM k WHERE value<?) INSERT INTO memory_source_versions SELECT source_id,revision+value,content_hash||'-'||value,payload,created_at FROM memory_source_versions, k WHERE source_id=?").run(VERSIONS - 1, SOURCE);
  seedDb.prepare("UPDATE memory_sources SET revision=? WHERE id=?").run(VERSIONS - 1, SOURCE);
  // the row createRevocationJob writes, taken out again and queued inside the Forget's transaction ahead of the Forget's own job (preload
  // FORGETBLANK_OLDER): queued before the server's start, a slow box could run it to its end before the Forget was asked
  createRevocationJob(seedDb, TIDY);
  const seeded = tidyIntent(seedDb);
  const olderRow = Object.values(seedDb.prepare("SELECT * FROM memory_scope_bindings WHERE id=?").get(TIDY_ROW)!);
  seedDb.prepare("DELETE FROM memory_scope_bindings WHERE id=?").run(TIDY_ROW);
  expect(seeded).toBeDefined();
  closeDatabase(); await stopWalMaintenance();

  // the owner's Forget on the real server, killed right after its own COMMIT
  const killed = await onServer(roster, async (action, run) => {
    await action({ action: "forget", kind: "source", id: SOURCE }).catch(() => null);
    for (const deadline = Date.now() + 60_000; run.exited() === undefined && Date.now() < deadline;) await sleep(50);
    return { signal: crashSignal(run.child.signalCode, run.child.exitCode, run.out()), out: run.out() };
  }, { NODE_OPTIONS: `--import ${pathToFileURL(PRELOAD).href}`, FORGETBLANK_AT: "after:0", FORGETBLANK_OLDER: JSON.stringify(olderRow) });
  // preconditions (not the witness): the kill landed, versions past the Forget's page keep the words, the older job is still queued as seeded
  expect(killed.signal, killed.out.slice(-4000)).toBe("SIGKILL");
  const look = new DatabaseSync(join(DATA_DIR, "messages.db"), { readOnly: true });
  try { expect({ words: versionsWithWords(look) > 0, tidy: tidyIntent(look) }).toEqual({ words: true, tidy: seeded }); } finally { look.close(); }

  // the real server's start on that folder, idle (no request at all)
  const result = await onServer(roster, async (_action, run) => {
    const db = new DatabaseSync(join(DATA_DIR, "messages.db"), { readOnly: true });
    try {
      // until no version keeps the words (120 s cap); the older job is read after the words each time, so it is seen as it stood once the last word went
      let words = versionsWithWords(db), tidy = tidyIntent(db);
      for (const deadline = Date.now() + 120_000; words > 0 && run.exited() === undefined && Date.now() < deadline; await sleep(50)) { words = versionsWithWords(db); tidy = tidyIntent(db); }
      const wordsGone = words === 0, tidyUntouchedWhenGone = tidy === seeded;
      // ordering only: the older tidy job is not held after the words, it runs to its end (120 s cap)
      for (const deadline = Date.now() + 120_000; tidyIntent(db) !== undefined && run.exited() === undefined && Date.now() < deadline;) await sleep(100);
      return { wordsGone, tidyUntouchedWhenGone, tidyEnded: tidyIntent(db) === undefined, exited: run.exited() !== undefined };
    } finally { db.close(); }
  });
  console.info(`WORDSFIRST-TWOJOBS ${JSON.stringify(result)}`);
  // the witness: the words were gone while the older tidy job was still untouched
  expect(result.tidyUntouchedWhenGone, JSON.stringify(result)).toBe(true);
  expect(result).toEqual({ wordsGone: true, tidyUntouchedWhenGone: true, tidyEnded: true, exited: false });
});
