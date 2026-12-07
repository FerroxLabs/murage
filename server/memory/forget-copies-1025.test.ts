// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// q1025-forgetcopies (MAIN-RULING 2026-12-06T13:46Z item 2, _small fd-forgetkill5 ARB 9a/9b): a Forget on the Memory screen, entered
// through the screen's own route (memoryOwnerRoute "/api/memory/action" forget, what server/index.ts calls for that path).
// (a) the bots' notebook topic files (memory/*.md) are swept like MEMORY.md, and a memory/ folder that cannot be listed leaves the
//     sweep NOT complete: the owed row stays and the answer says the notebooks are still pending;
// (b) the copies of messages.db a memory upgrade took (messages.pre-memory-v2/v3/v4.db) and their side files are removed BEFORE the
//     Forget commits; one that cannot be removed refuses the Forget with a named cause and nothing is forgotten.
import { appendFileSync, chmodSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, statSync, writeFileSync, writeSync } from "node:fs";
import { basename, join } from "node:path";
import { beforeEach, expect, it, vi } from "vitest";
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
import { notebookRoot, writeMemoryFile } from "../workspace.ts";
import { __setFreeDiskProbeForTests, DISK_FLOOR_BYTES } from "../disk-space.ts";
import { DISK_FULL_MESSAGE, DISK_UNKNOWN_MESSAGE } from "../../shared/attachment-storage.ts";

const NOW = Date.now() - 3_600_000;
const THREAD = "finch-direct";
const roster: MemoryRoster = { bots: [{ id: "finch", threadId: THREAD }], groups: [] };
useOutsideStoreFixture();

beforeEach(() => {
  closeDatabase(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true }); resetDataRootsForTest(); probe.ino = -1; probe.furthest = 0; probe.atEof = null; probe.afterRename = null; probe.fullDisk = false; __setFreeDiskProbeForTests(undefined);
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
function topicWithWords(): string {
  writeMemoryFile("finch", "# Memory\n\n- The owner keeps a fern on the desk.\n- See memory/locker.md\n");
  const topic = join(notebookRoot("finch"), "memory", "locker.md");
  writeFileSync(topic, "# Locker\n\n- My locker code is 4417.\n- The locker is on the second floor.\n", { mode: 0o600 });
  return topic;
}

it.skipIf(process.platform === "win32")("FC1 a notebook topic folder that cannot be listed leaves the Forget's notebook sweep not complete: the owed row stays, the answer says pending", async () => {
  const record = lockerMemory();
  const topic = topicWithWords();
  const folder = join(notebookRoot("finch"), "memory");
  // write and enter, no read: the folder cannot be listed while the Forget sweeps it
  chmodSync(folder, 0o300);
  let answer: Record<string, unknown>;
  try { answer = await forget({ kind: "record", id: record }); } finally { chmodSync(folder, 0o700); }
  expect(recordText(record)).toBe("");
  expect(owedRows()).toBe(1);
  expect(answer.notebookCleanup).toBe("pending");
  // the next tap, with the folder readable, takes the words out of the topic file and clears the row
  await forget({ kind: "record", id: record });
  expect(readFileSync(topic, "utf8")).not.toContain("4417");
  expect(owedRows()).toBe(0);
});

it("FC1b a Forget takes the forgotten line out of the bot's notebook topic files (memory/*.md), keeping the other lines", async () => {
  const record = lockerMemory();
  const topic = topicWithWords();
  const answer = await forget({ kind: "record", id: record });
  const text = readFileSync(topic, "utf8");
  expect(text).not.toContain("4417");
  expect(text).toContain("- The locker is on the second floor.");
  expect(owedRows()).toBe(0);
  expect(answer.notebookCleanup).toBe("complete");
});

const COPY_FILES = [MEMORY_PRE_V2_SNAPSHOT, `${MEMORY_PRE_V3_SNAPSHOT}-wal`, `${MEMORY_PRE_V3_SNAPSHOT}-shm`, MEMORY_PRE_V3_SNAPSHOT, `${MEMORY_PRE_V4_SNAPSHOT}-journal`, MEMORY_PRE_V4_SNAPSHOT];

it("FC2 a Forget removes the memory upgrade copies of messages.db and their side files (wal/shm/journal)", async () => {
  const record = lockerMemory();
  for (const name of COPY_FILES) writeFileSync(join(DATA_DIR, name), "My locker code is 4417.");
  await forget({ kind: "record", id: record });
  expect(recordText(record)).toBe("");
  expect(COPY_FILES.filter(name => existsSync(join(DATA_DIR, name)))).toEqual([]);
});

it("FC2b an upgrade copy that cannot be removed refuses the Forget with a named cause, and nothing is forgotten", async () => {
  const record = lockerMemory();
  writeFileSync(join(DATA_DIR, MEMORY_PRE_V3_SNAPSHOT), "My locker code is 4417.");
  // a side file that is a non-empty folder cannot be removed as a file
  mkdirSync(join(DATA_DIR, `${MEMORY_PRE_V3_SNAPSHOT}-wal`)); writeFileSync(join(DATA_DIR, `${MEMORY_PRE_V3_SNAPSHOT}-wal`, "held"), "x");
  await expect(forget({ kind: "record", id: record })).rejects.toThrow("MEMORY_UPGRADE_COPY_UNREMOVABLE");
  expect(recordText(record)).toBe("My locker code is 4417.");
  expect(tombstones(record)).toBe(0);
  expect(owedRows()).toBe(0);
});

it("FC1c a topic file too large for the sweep to read stays owed, unread and unchanged (the boot drain never reads it whole)", async () => {
  const record = lockerMemory();
  writeMemoryFile("finch", "# Memory\n\n- See memory/big.md\n");
  const big = join(notebookRoot("finch"), "memory", "big.md");
  const text = `- My locker code is 4417.\n${"- filler line for a long topic note.\n".repeat(32_000)}`;
  writeFileSync(big, text, { mode: 0o600 }); probe.ino = statSync(big).ino;
  const answer = await forget({ kind: "record", id: record });
  expect(owedRows()).toBe(1);
  expect(answer.notebookCleanup).toBe("pending");
  expect(readFileSync(big, "utf8")).toBe(text);
  expect(probe.furthest).toBeLessThanOrEqual(MIB + 1);
});

it("FC1d a topic that grows past the cap after the sweep read it is never read whole by the save either; it stays owed and unchanged", async () => {
  const record = lockerMemory();
  const topic = topicWithWords();
  const filler = "- filler line for a long topic note.\n".repeat(64_000);
  probe.ino = statSync(topic).ino;
  probe.atEof = () => appendFileSync(topic, filler);
  const answer = await forget({ kind: "record", id: record });
  expect(probe.furthest).toBeLessThanOrEqual(MIB + 1);
  expect(owedRows()).toBe(1);
  expect(answer.notebookCleanup).toBe("pending");
  expect(readFileSync(topic, "utf8")).toBe(`# Locker\n\n- My locker code is 4417.\n- The locker is on the second floor.\n${filler}`);
});

it("FC1e a writer holding a topic open that grows it past the cap right after the sweep's replace gets its words back (copied, not lost)", async () => {
  const record = lockerMemory();
  const topic = topicWithWords();
  const before = readFileSync(topic, "utf8");
  const filler = "- filler line for a long topic note.\n".repeat(64_000);
  const writer = openSync(topic, "a");
  probe.afterRename = (target) => { if (target === topic) { probe.afterRename = null; writeSync(writer, filler); } };
  let answer: Record<string, unknown>;
  try { answer = await forget({ kind: "record", id: record }); } finally { closeSync(writer); }
  expect(readFileSync(topic, "utf8")).toBe(`${before}${filler}`);
  expect(owedRows()).toBe(1);
  expect(answer.notebookCleanup).toBe("pending");
});

// MAIN-RULING 12-06 :17060 (2): a writer still holding a notebook file open adds words right after the Forget sweep's replace, and the
// disk is full, so the save's copy-back of those words cannot write (ENOSPC). Ruled inherited, plus one guard: no replace without the
// disk floor free; the Forget is refused before it commits, with the disk-full cause. Driven through each replace site of the sweep.
const SITES = [
  { site: "MEMORY.md", file: () => join(notebookRoot("finch"), "MEMORY.md"), make: () => writeMemoryFile("finch", "# Memory\n\n- My locker code is 4417.\n- The owner keeps a fern on the desk.\n") },
  { site: "topic memory/locker.md", file: () => join(notebookRoot("finch"), "memory", "locker.md"), make: () => { topicWithWords(); } },
];
// the whole disk short; or (ASTRA :17110) only memory/, a separate disk where the topic files stage their replace and copy-back, while
// the notebook folder above it has room
const LOWS = [
  { low: "whole disk", short: () => __setFreeDiskProbeForTests(() => DISK_FLOOR_BYTES - 1) },
  { low: "memory/ only", short: () => {
    mkdirSync(join(notebookRoot("finch"), "memory"), { recursive: true });
    __setFreeDiskProbeForTests((path) => basename(path) === "memory" ? DISK_FLOOR_BYTES - 1 : 64 * DISK_FLOOR_BYTES);
  } },
];
const filler = "- filler line for a long topic note.\n".repeat(64_000);
/** A writer holding `file` open: it writes `filler` right after the sweep's replace of that file, after which the disk is full; or,
 * if no replace came, once the Forget has answered. */
function heldWriter(file: string): () => void {
  const writer = openSync(file, "a");
  let wrote = false;
  probe.afterRename = (target) => { if (target === file) { probe.afterRename = null; wrote = true; writeSync(writer, filler); probe.fullDisk = true; } };
  return () => { try { if (!wrote) writeSync(writer, filler); } finally { closeSync(writer); probe.fullDisk = false; probe.afterRename = null; } };
}

for (const row of SITES.flatMap((site) => LOWS.map((low) => ({ ...site, ...low })))) {
  it(`FC1f [${row.site}, ${row.low}] a writer's words added right after a sweep replace are never lost to a copy-back that cannot write (full disk)`, async () => {
    const record = lockerMemory();
    row.make();
    const file = row.file();
    const before = readFileSync(file, "utf8");
    row.short();
    const done = heldWriter(file);
    try { await forget({ kind: "record", id: record }).catch(() => undefined); } finally { done(); }
    expect(readFileSync(file, "utf8")).toBe(`${before}${filler}`);
  });
}

for (const { low, short } of LOWS) it(`FC1g [${low}] a disk without its free floor refuses the Forget with the disk-full cause before it commits; unreadable free space refuses too`, async () => {
  const record = lockerMemory();
  const topic = topicWithWords();
  const before = readFileSync(topic, "utf8");
  short();
  await expect(forget({ kind: "record", id: record })).rejects.toMatchObject({ status: 507, message: DISK_FULL_MESSAGE });
  expect(recordText(record)).toBe("My locker code is 4417.");
  expect(tombstones(record)).toBe(0);
  expect(owedRows()).toBe(0);
  expect(readFileSync(topic, "utf8")).toBe(before);
  __setFreeDiskProbeForTests(() => { throw new Error("statfs failed"); });
  await expect(forget({ kind: "record", id: record })).rejects.toMatchObject({ status: 507, message: DISK_UNKNOWN_MESSAGE });
  expect(recordText(record)).toBe("My locker code is 4417.");
  // exactly the floor free: the Forget goes through and sweeps the topic
  __setFreeDiskProbeForTests(() => DISK_FLOOR_BYTES);
  await expect(forget({ kind: "record", id: record })).resolves.toMatchObject({ notebookCleanup: "complete" });
  expect(recordText(record)).toBe("");
  expect(readFileSync(topic, "utf8")).not.toContain("4417");
});

for (const row of SITES.flatMap((site) => LOWS.map((low) => ({ ...site, ...low })))) {
  it.skipIf(process.platform === "win32")(`FC1h [${row.site}, ${row.low}] an owed row drained later (the next tap; the boot drain is the same drain) replaces nothing on a disk without its floor, so a late writer's words are kept`, async () => {
    const record = lockerMemory();
    row.make();
    // a MEMORY.md that cannot be read while the Forget sweeps leaves the row owed (v6a too)
    const notebook = join(notebookRoot("finch"), "MEMORY.md");
    chmodSync(notebook, 0o000);
    try { await forget({ kind: "record", id: record }); } finally { chmodSync(notebook, 0o600); }
    expect(owedRows()).toBe(1);
    // the bot writes the forgotten line again before the row is drained
    const file = row.file();
    appendFileSync(file, "- My locker code is 4417.\n");
    const before = readFileSync(file, "utf8");
    row.short();
    const done = heldWriter(file);
    let answer: Record<string, unknown>;
    try { answer = await forget({ kind: "record", id: record }); } finally { done(); }
    expect(answer.already).toBe(true);
    expect(readFileSync(file, "utf8")).toBe(`${before}${filler}`);
    expect(owedRows()).toBe(1);
  });
}

// (vi.hoisted / vi.mock run before the imports above; the test setup already loaded workspace.ts, so the modules this file imports are
// loaded afresh, with the mock.) Every readSync passes through unchanged; for the one watched inode it records the furthest byte read,
// and may run `atEof` once, right after the first read of that inode reaches its end (another writer growing the file between the
// sweep's read and its save).
const MIB = 1024 * 1024;
const probe = vi.hoisted(() => { vi.resetModules(); return { ino: -1, furthest: 0, atEof: null as null | (() => void), afterRename: null as null | ((target: string) => void), fullDisk: false }; });
vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  const readSync = ((fd: number, buffer: NodeJS.ArrayBufferView, offset: number, length: number, position: number | null) => {
    const count = fs.readSync(fd, buffer, offset, length, position);
    if (probe.ino >= 0 && fs.fstatSync(fd).ino === probe.ino) {
      probe.furthest = Math.max(probe.furthest, (position ?? 0) + count);
      if (!count && probe.atEof) { const grow = probe.atEof; probe.atEof = null; grow(); }
    }
    return count;
  }) as typeof fs.readSync;
  // renameSync passes through too, then runs `afterRename` with the target (a writer acting right after a replace)
  const renameSync = ((from: string, to: string) => { fs.renameSync(from, to); probe.afterRename?.(String(to)); }) as typeof fs.renameSync;
  return { ...fs, readSync, renameSync, default: { ...fs, readSync, renameSync } };
});
// the notebook save writes its private files through counted-fs (which holds its own copy of node:fs): while `fullDisk` is set, a write
// to an open file fails as on a full disk (ENOSPC)
vi.mock("../counted-fs.ts", async (importOriginal) => {
  const counted = await importOriginal<typeof import("../counted-fs.ts")>();
  const writeFileSync = ((file: unknown, ...rest: unknown[]) => {
    if (probe.fullDisk && typeof file === "number") throw Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" });
    return (counted.writeFileSync as (...args: unknown[]) => void)(file, ...rest);
  }) as typeof counted.writeFileSync;
  return { ...counted, writeFileSync };
});
