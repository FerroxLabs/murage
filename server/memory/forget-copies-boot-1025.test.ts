// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// q1025-forgetcopies (ASTRA :17110, MAIN-RULING :17166 (2)): the Forget free-space guard measures the notebook's memory/ folder, where
// the topic files stage their replace and copy-back, not only the notebook folder. Entered the way the owner does: the server process
// (server/index.ts) boots on a data dir, the Memory screen POSTs /api/memory/action forget, and a restart runs the startup drain
// (bootStep memory.notebookForgets). memory/ is a separate disk below the free floor while the notebook folder above it has room; the
// booted server reads its disk through server/testing/forget-disk-preload.mjs (test-only, statfs per path; a late writer).
import { spawn, type ChildProcess } from "node:child_process";
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, beforeEach, expect, it } from "vitest";
import { DATA_DIR } from "../config.ts";
import { restartOutsideForTests, wireOutsideStore } from "../email/external-marks.ts";
import { fileOutsideStore } from "../outside-store.ts";
import { resetDataRootsForTest } from "../data-roots.ts";
import { closeDatabase, database } from "../database.ts";
import { InternalCapabilities } from "../internal-capabilities.ts";
import { Store } from "../store.ts";
import { notebookRoot, writeMemoryFile } from "../workspace.ts";
import { removeTempDirSync, waitForExit } from "../testing/cleanup.ts";
import { freePortBlock } from "../testing/ports.ts";
import { fakeEngineImportArgs, powerBlockTestEnv } from "../testing/power-block-test.ts";
import { fixtureMemoryAccess as memoryAccess } from "../testing/recall-access-fixture.ts";
import { DISK_FULL_MESSAGE } from "../../shared/attachment-storage.ts";
import { saveMemoryCandidate } from "./authority.ts";
import { captureSource } from "./capture.ts";
import { setMemoryCaptureRoster } from "./capture-scope.ts";
import { reconcileMemoryRoster, type MemoryRoster } from "./policy.ts";
import { setMemoryMode } from "./repository.ts";
import { MEMORY_PRE_V2_SNAPSHOT, MEMORY_PRE_V3_SNAPSHOT, MEMORY_PRE_V4_SNAPSHOT } from "./schema.ts";

const root = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
const secret = "f1f1f1f1f1f1f1f1".repeat(4);
const filler = "- filler line for a long topic note.\n".repeat(64_000);
let server: ChildProcess | undefined, home = "", port = 0, stderr = "";

beforeEach(() => { closeDatabase(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true }); resetDataRootsForTest();
  // the marks file the server wires (server/index.ts), so a saved memory's own-write mark is the one it reads
  restartOutsideForTests(); expect(wireOutsideStore(fileOutsideStore(join(DATA_DIR, "outside-state.jsonl")))).toBe(true);
  home = mkdtempSync(join(tmpdir(), "forget-copies-boot-")); });
afterEach(async () => { await stop(); removeTempDirSync(home); });

/** One bot with a saved memory resting on one owner message (as memforget-1024 W10/W11 make it), written by the runtime writers into the
 * data dir the server then boots on. */
function seed(): { botId: string; record: string } {
  const store = new Store(() => ({ instanceId: "", model: "" }));
  const bot = store.createBot({ name: "Finch" }, { seedMessages: false });
  const roster: MemoryRoster = { bots: [{ id: bot.id, threadId: bot.threadId }], groups: [] };
  setMemoryCaptureRoster(() => roster); setMemoryMode("active"); reconcileMemoryRoster(roster);
  const at = Date.now() - 3_600_000, thread = bot.threadId;
  database().prepare("INSERT INTO messages(thread_id, id, at, role, kind, text, json) VALUES(?,?,?,'user','text',?,?)").run(thread, "m-locker", at, "My locker code is 4417.", JSON.stringify({ id: "m-locker", role: "user", kind: "text", text: "My locker code is 4417.", at }));
  captureSource(database(), { id: `message:${thread}:m-locker`, threadId: thread, messageId: "m-locker", kind: "text", speaker: "owner", outcome: "recorded", text: "My locker code is 4417." });
  const registry = new InternalCapabilities(); registry.begin(bot.id, thread, "g");
  const access = memoryAccess(registry, registry.resolve(`Bearer ${registry.mint({ botId: bot.id, threadId: thread, generation: "g", depth: 0, kind: "memory", skillAuthoring: false })}`)!, () => roster);
  const record = saveMemoryCandidate("My locker code is 4417.", [{ sourceId: `message:${thread}:m-locker`, revision: 1, startByte: 0, endByte: 23 }], "k", access);
  return { botId: bot.id, record };
}
const SITES = [
  { site: "MEMORY.md", make: (botId: string) => { writeMemoryFile(botId, "# Memory\n\n- My locker code is 4417.\n- The owner keeps a fern on the desk.\n"); return join(notebookRoot(botId), "MEMORY.md"); } },
  { site: "topic memory/locker.md", make: (botId: string) => {
    writeMemoryFile(botId, "# Memory\n\n- The owner keeps a fern on the desk.\n- See memory/locker.md\n");
    mkdirSync(join(notebookRoot(botId), "memory"), { recursive: true });
    const topic = join(notebookRoot(botId), "memory", "locker.md");
    writeFileSync(topic, "# Locker\n\n- My locker code is 4417.\n- The locker is on the second floor.\n", { mode: 0o600 });
    return topic;
  } },
];

/** Boots server/index.ts on DATA_DIR (the test's own connection closed first); `disk` "memory" = memory/ short from the first line. */
async function boot(disk: "" | "memory"): Promise<void> {
  closeDatabase();
  writeFileSync(join(DATA_DIR, "config.json"), JSON.stringify({ engineDiscovery: "explicit", instances: {} }));
  port = await freePortBlock([0, 1]); stderr = "";
  const child = spawn(process.execPath, [...fakeEngineImportArgs(), "--import", pathToFileURL(join(root, "server/testing/forget-disk-preload.mjs")).href, join(root, "server/index.ts")], {
    cwd: root, stdio: ["ignore", "ignore", "pipe", "ipc"], windowsHide: true,
    env: { ...powerBlockTestEnv(), ...(process.env.PATH ? { PATH: process.env.PATH } : {}), ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}), HOME: home, USERPROFILE: home, MURAGE_DATA_DIR: DATA_DIR, MURAGE_PORT: String(port), MURAGE_WEBHOOK_PORT: String(port + 1), MURAGE_DEV_DESKTOP_SECRET: secret, MURAGE_MODEL_PROVIDER_CONNECTIONS: "", MURAGE_MODEL_PROVIDER_COMMIT_TOKEN: "", FC_DISK: disk },
  });
  server = child;
  child.stderr!.on("data", (chunk) => { stderr += chunk; });
  await expect.poll(async () => {
    if (child.exitCode !== null) throw new Error(`server exited: ${stderr.slice(-3000)}`);
    return fetch(`http://127.0.0.1:${port}/api/health`).then((r) => r.status, () => 0);
  }, { timeout: 60_000, interval: 200 }).toBe(200);
}
async function stop(): Promise<void> {
  const child = server; server = undefined;
  if (child && child.exitCode === null) { child.kill("SIGTERM"); await waitForExit(child); }
}
/** The Memory screen's Forget: POST /api/memory/action on the booted server, as the desktop owner. */
async function forget(record: string): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await fetch(`http://127.0.0.1:${port}/api/memory/action`, { method: "POST", headers: { "content-type": "application/json", "x-murage-surface": "desktop", "x-murage-surface-secret": secret }, body: JSON.stringify({ action: "forget", kind: "record", id: record }) });
  return { status: response.status, body: await response.json() as Record<string, unknown> };
}
/** One fixture message to the booted server's preload, answered once applied. */
function tell(message: Record<string, unknown>): Promise<void> {
  const child = server!;
  return new Promise((resolve) => { const on = (reply: { kind?: string }) => { if (reply?.kind === "fc-ack") { child.off("message", on); resolve(); } }; child.on("message", on); child.send(message); });
}
const owedRows = () => database().prepare("SELECT 1 FROM sqlite_master WHERE name='notebook_forget_owed'").get() ? Number(database().prepare("SELECT count(*) AS n FROM notebook_forget_owed").get()!.n) : 0;
const recordText = (id: string) => String(database().prepare("SELECT text FROM memory_records WHERE id=? ORDER BY version DESC LIMIT 1").get(id)!.text);
const tombstones = (id: string) => Number(database().prepare("SELECT count(*) AS n FROM memory_tombstones WHERE target_id=?").get(id)!.n);
/** A first Forget while MEMORY.md cannot be read leaves its notebook row owed (v6a too). */
async function owedForget(botId: string, record: string): Promise<void> {
  const notebook = join(notebookRoot(botId), "MEMORY.md");
  chmodSync(notebook, 0o000);
  try { expect((await forget(record)).status).toBe(200); } finally { chmodSync(notebook, 0o600); }
}

for (const row of SITES) {
  it.skipIf(process.platform === "win32")(`FC1f-boot [${row.site}, memory/ only] POST forget: a writer's words added right after a sweep replace are never lost to a copy-back that cannot write`, async () => {
    const { botId, record } = seed();
    const file = row.make(botId);
    const before = readFileSync(file, "utf8");
    await boot("memory");
    await tell({ kind: "fc-writer", file, text: filler });
    let status = 0; try { status = (await forget(record)).status; } finally { await tell({ kind: "fc-writer-close" }); }
    expect(readFileSync(file, "utf8")).toBe(`${before}${filler}`);
    expect(status).toBe(507);
  }, 120_000);
}

it.skipIf(process.platform === "win32")("FC1g-boot [memory/ only] POST forget is refused 507 with the disk-full cause before it commits; with room it goes through", async () => {
  const { botId, record } = seed();
  const topic = SITES[1].make(botId);
  const before = readFileSync(topic, "utf8");
  await boot("memory");
  const refused = await forget(record);
  expect({ status: refused.status, error: refused.body.error }).toEqual({ status: 507, error: DISK_FULL_MESSAGE });
  expect(readFileSync(topic, "utf8")).toBe(before);
  // room again: the same record is forgotten now (not a second tap on a done one), so the refusal committed nothing
  await tell({ kind: "fc-disk", mode: "" });
  const done = await forget(record);
  expect({ status: done.status, notebookCleanup: done.body.notebookCleanup, already: done.body.already }).toEqual({ status: 200, notebookCleanup: "complete", already: undefined });
  await stop();
  expect(recordText(record)).toBe("");
  expect(tombstones(record)).toBeGreaterThan(0);
  expect(owedRows()).toBe(0);
  expect(readFileSync(topic, "utf8")).not.toContain("4417");
}, 120_000);

for (const row of SITES) {
  it.skipIf(process.platform === "win32")(`FC1h-boot [${row.site}, memory/ only] an owed row drained by the next POST forget replaces nothing, so a late writer's words are kept`, async () => {
    const { botId, record } = seed();
    const file = row.make(botId);
    await boot("");
    await owedForget(botId, record);
    // the bot writes the forgotten line again before the row is drained
    appendFileSync(file, "- My locker code is 4417.\n");
    const before = readFileSync(file, "utf8");
    await tell({ kind: "fc-disk", mode: "memory" });
    await tell({ kind: "fc-writer", file, text: filler });
    let answer: { status: number; body: Record<string, unknown> };
    try { answer = await forget(record); } finally { await tell({ kind: "fc-writer-close" }); }
    expect(answer.body.already).toBe(true);
    expect(readFileSync(file, "utf8")).toBe(`${before}${filler}`);
    await stop();
    expect(owedRows()).toBe(1);
  }, 120_000);
}

it.skipIf(process.platform === "win32")("FC1i-boot [topic memory/locker.md, memory/ only] an owed row is skipped by the startup drain after a restart and stays owed", async () => {
  const { botId, record } = seed();
  const topic = SITES[1].make(botId);
  await boot("");
  await owedForget(botId, record);
  await stop();
  expect(owedRows()).toBe(1);
  appendFileSync(topic, "- My locker code is 4417.\n");
  const before = readFileSync(topic, "utf8");
  // restart with memory/ short: bootStep memory.notebookForgets (server/index.ts) runs before the server answers health
  await boot("memory");
  await stop();
  expect(readFileSync(topic, "utf8")).toBe(before);
  expect(owedRows()).toBe(1);
  // control: restarted with room, the same startup drain finishes the row
  await boot("");
  await stop();
  expect(readFileSync(topic, "utf8")).not.toContain("4417");
  expect(owedRows()).toBe(0);
}, 180_000);

// ASTRA :17233 / MAIN-RULING :17237 (2): a second tap on a record already forgotten whole still removes the memory upgrade copies of
// messages.db (they hold the forgotten words), or refuses with their named cause; it never answers "already" over a copy left in place.
const COPY_FILES = [MEMORY_PRE_V2_SNAPSHOT, `${MEMORY_PRE_V3_SNAPSHOT}-wal`, `${MEMORY_PRE_V3_SNAPSHOT}-shm`, MEMORY_PRE_V3_SNAPSHOT, `${MEMORY_PRE_V4_SNAPSHOT}-journal`, MEMORY_PRE_V4_SNAPSHOT];
it("FC2c-boot POST forget on a record already forgotten removes the upgrade copies that hold its words", async () => {
  const { record } = seed();
  await boot("");
  expect((await forget(record)).status).toBe(200);
  for (const name of COPY_FILES) writeFileSync(join(DATA_DIR, name), "My locker code is 4417.");
  const again = await forget(record);
  expect(COPY_FILES.filter(name => existsSync(join(DATA_DIR, name)))).toEqual([]);
  expect({ status: again.status, already: again.body.already }).toEqual({ status: 200, already: true });
}, 120_000);

it("FC2d-boot POST forget on a record already forgotten is refused 409 with the named cause when an upgrade copy cannot be removed", async () => {
  const { record } = seed();
  await boot("");
  expect((await forget(record)).status).toBe(200);
  writeFileSync(join(DATA_DIR, MEMORY_PRE_V3_SNAPSHOT), "My locker code is 4417.");
  // a side file that is a non-empty folder cannot be removed as a file
  mkdirSync(join(DATA_DIR, `${MEMORY_PRE_V3_SNAPSHOT}-wal`)); writeFileSync(join(DATA_DIR, `${MEMORY_PRE_V3_SNAPSHOT}-wal`, "held"), "x");
  const again = await forget(record);
  expect({ status: again.status, error: again.body.error }).toEqual({ status: 409, error: "MEMORY_UPGRADE_COPY_UNREMOVABLE" });
}, 120_000);
