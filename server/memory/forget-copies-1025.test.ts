// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// q1025-forgetcopies (MAIN-RULING 2026-12-06T13:46Z item 2, _small fd-forgetkill5 ARB 9a/9b): a Forget on the Memory screen, entered
// through the screen's own route (memoryOwnerRoute "/api/memory/action" forget, what server/index.ts calls for that path): the copies of
// messages.db a memory upgrade took (messages.pre-memory-v2/v3/v4.db) and their side files are now retained and named (H130, MAIN :25136(7)); one that
// is not a regular file refuses the Forget with a named cause and nothing is forgotten. Its notebook rows (FC1*) went with the notebook sweep
// (fd-forgetsimple3-ARB, MAIN :17234 (1): Forget reads and rewrites no bot notebook; q1025-forgetblank fold onto v6b).
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, expect, it } from "vitest";
import { DATA_DIR } from "../config.ts";
import { resetDataRootsForTest } from "../data-roots.ts";
import { closeDatabase, database } from "../database.ts";
import { InternalCapabilities } from "../internal-capabilities.ts";
import { ownerMemoryTicket, saveMemoryCandidate } from "./authority.ts";
import { captureSource } from "./capture.ts";
import { setMemoryCaptureRoster } from "./capture-scope.ts";
import { reconcileMemoryRoster, type MemoryRoster } from "./policy.ts";
import { setMemoryMode } from "./repository.ts";
import { MEMORY_PRE_V2_SNAPSHOT, MEMORY_PRE_V3_SNAPSHOT, MEMORY_PRE_V4_SNAPSHOT } from "./schema.ts";
import { memoryOwnerRoute } from "./settings.ts";
import { fixtureMemoryAccess as memoryAccess } from "../testing/recall-access-fixture.ts";
import { removeTempDirSync } from "../testing/cleanup.ts";
import { useOutsideStoreFixture } from "../testing/outside-store-fixture.ts";

const NOW = Date.now() - 3_600_000;
const THREAD = "finch-direct";
const roster: MemoryRoster = { bots: [{ id: "finch", threadId: THREAD }], groups: [] };
useOutsideStoreFixture();

beforeEach(() => {
  closeDatabase(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true }); resetDataRootsForTest();
  setMemoryCaptureRoster(() => roster); setMemoryMode("active"); reconcileMemoryRoster(roster);
});

const forget = (body: Record<string, unknown>) => memoryOwnerRoute("/api/memory/action", { action: "forget", ...body }, ownerMemoryTicket(), roster) as Promise<Record<string, unknown>>;
// none when the table was never made (a Forget refused before its first owed row)
const owedRows = () => database().prepare("SELECT 1 FROM sqlite_master WHERE name='notebook_forget_owed'").get() ? Number(database().prepare("SELECT count(*) AS n FROM notebook_forget_owed").get()!.n) : 0;
const recordText = (id: string) => String(database().prepare("SELECT text FROM memory_records WHERE id=? ORDER BY version DESC LIMIT 1").get(id)!.text);
const tombstones = (id: string) => Number(database().prepare("SELECT count(*) AS n FROM memory_tombstones WHERE target_id=?").get(id)!.n);

/** A saved memory resting on one owner message, as W10/W11 of memforget-1024 make it. */
function lockerMemory(): string {
  database().prepare("INSERT INTO messages(thread_id, id, at, role, kind, text, json) VALUES(?,?,?,'user','text',?,?)").run(THREAD, "m-locker", NOW, "My locker code is 4417.", JSON.stringify({ id: "m-locker", role: "user", kind: "text", text: "My locker code is 4417.", at: NOW }));
  captureSource(database(), { id: `message:${THREAD}:m-locker`, threadId: THREAD, messageId: "m-locker", kind: "text", speaker: "owner", outcome: "recorded", text: "My locker code is 4417." });
  const registry = new InternalCapabilities(); registry.begin("finch", THREAD, "g");
  const access = memoryAccess(registry, registry.resolve(`Bearer ${registry.mint({ botId: "finch", threadId: THREAD, generation: "g", depth: 0, kind: "memory", skillAuthoring: false })}`)!, () => roster);
  return saveMemoryCandidate("My locker code is 4417.", [{ sourceId: `message:${THREAD}:m-locker`, revision: 1, startByte: 0, endByte: 23 }], "k", access);
}

const COPY_FILES = [MEMORY_PRE_V2_SNAPSHOT, `${MEMORY_PRE_V3_SNAPSHOT}-wal`, `${MEMORY_PRE_V3_SNAPSHOT}-shm`, MEMORY_PRE_V3_SNAPSHOT, `${MEMORY_PRE_V4_SNAPSHOT}-journal`, MEMORY_PRE_V4_SNAPSHOT];

it("FC2 a Forget reports and keeps the memory upgrade copies of messages.db and their side files (wal/shm/journal)", async () => {
  const record = lockerMemory();
  for (const name of COPY_FILES) writeFileSync(join(DATA_DIR, name), "My locker code is 4417.");
  const answer = await forget({ kind: "record", id: record });
  expect(recordText(record)).toBe("");
  expect(COPY_FILES.filter(name => existsSync(join(DATA_DIR, name)))).toEqual(COPY_FILES);
  expect(answer).toMatchObject({ stored: false, finished: false, rescueCopies: expect.arrayContaining(COPY_FILES.map(name => ({ place: join(DATA_DIR, name) }))) });
  expect((answer.pending as string[]).filter(kind => kind !== "derived")).toEqual(["rescue-copy"]);
});

it("FC2b an upgrade copy that is not a regular file refuses the Forget with a named cause, and nothing is forgotten", async () => {
  const record = lockerMemory();
  writeFileSync(join(DATA_DIR, MEMORY_PRE_V3_SNAPSHOT), "My locker code is 4417.");
  // a side file that is a non-empty folder cannot be removed as a file
  mkdirSync(join(DATA_DIR, `${MEMORY_PRE_V3_SNAPSHOT}-wal`)); writeFileSync(join(DATA_DIR, `${MEMORY_PRE_V3_SNAPSHOT}-wal`, "held"), "x");
  await expect(forget({ kind: "record", id: record })).rejects.toThrow("MEMORY_UPGRADE_COPY_UNREMOVABLE");
  expect(recordText(record)).toBe("My locker code is 4417.");
  expect(tombstones(record)).toBe(0);
  expect(owedRows()).toBe(0);
});

it("H130-settings-replay a repeated legacy record Forget still reports remaining copies", async () => {
  const id = lockerMemory();
  await forget({ kind: "record", id });
  expect(recordText(id)).toBe("");
  const place = join(DATA_DIR, MEMORY_PRE_V3_SNAPSHOT);
  writeFileSync(place, "earlier snapshot");
  const answer = await forget({ kind: "record", id });
  expect({ already: answer.already, pending: answer.pending, copies: answer.rescueCopies, kept: existsSync(place) }, "H130-settings-replay")
    .toEqual({ already: true, pending: ["rescue-copy"], copies: [{ place }], kept: true });
});
