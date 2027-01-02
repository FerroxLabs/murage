// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// q1025-forgetcopies (ASTRA :17233; MAIN r9 2026-12-16 ends :17237 (2), see FC2c-boot): a second Forget of a record already forgotten keeps the memory
// upgrade copies of messages.db and names them in its answer, or refuses with their cause. Entered the way the owner does: the server process (server/index.ts) boots on
// a data dir and the Memory screen POSTs /api/memory/action forget. Its notebook free-space rows (FC1f/g/i) went with the notebook sweep
// (fd-forgetsimple3-ARB, MAIN :17234 (1); q1025-forgetblank fold onto v6b).
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, afterEach, beforeEach, expect, it } from "vitest";
import { DATA_DIR } from "../config.ts";
import { restartOutsideForTests, wireOutsideStore } from "../email/external-marks.ts";
import { fileOutsideStore } from "../outside-store.ts";
import { resetDataRootsForTest } from "../data-roots.ts";
import { closeDatabase, database } from "../database.ts";
import { InternalCapabilities } from "../internal-capabilities.ts";
import { groupDeletionKey, recordOwnerDeletion } from "../owner-deletions.ts";
import { migrateChannelProjects, snapshotProjectRows } from "../project-migration.ts";
import { Store } from "../store.ts";
import { removeTempDirSync } from "../testing/cleanup.ts";
import { builtAddonPath } from "../testing/engine-exclusion-fake.ts";
import { bootOnOwnPorts } from "../testing/own-ports.ts";
import { stopFixtureServer } from "../testing/platform-fixtures.ts";
import { fakeEngineImportArgs, powerBlockTestEnv } from "../testing/power-block-test.ts";
import { fixtureMemoryAccess as memoryAccess } from "../testing/recall-access-fixture.ts";
import { saveMemoryCandidate } from "./authority.ts";
import { captureSource } from "./capture.ts";
import { setMemoryCaptureRoster } from "./capture-scope.ts";
import { reconcileMemoryRoster, type MemoryRoster } from "./policy.ts";
import { setMemoryMode } from "./repository.ts";
import { MEMORY_PRE_V2_SNAPSHOT, MEMORY_PRE_V3_SNAPSHOT, MEMORY_PRE_V4_SNAPSHOT } from "./schema.ts";

const root = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
const secret = "f1f1f1f1f1f1f1f1".repeat(4);
const ownerHeaders = { "x-murage-surface": "desktop", "x-murage-surface-secret": secret };
let server: ChildProcess | undefined, home = "", port = 0, stderr = "";
let compileCache: string | undefined;

beforeEach(() => { closeDatabase(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true }); resetDataRootsForTest();
  // the marks file the server wires (server/index.ts), so a saved memory's own-write mark is the one it reads
  restartOutsideForTests(); expect(wireOutsideStore(fileOutsideStore(join(DATA_DIR, "outside-state.jsonl")))).toBe(true);
  home = mkdtempSync(join(tmpdir(), "forget-copies-boot-")); });
afterEach(async () => { await stop(); removeTempDirSync(home); });
afterAll(() => { if (compileCache) removeTempDirSync(compileCache); });

/** One bot with a saved memory resting on one owner message (as memforget-1024 W10/W11 make it), written by the runtime writers into the
 * data dir the server then boots on. */
function seed(): { store: Store; botId: string; record: string } {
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
  return { store, botId: bot.id, record };
}
/** Boots server/index.ts on DATA_DIR (the test's own connection closed first); `disk` "memory" = memory/ short from the first line. */
async function boot(disk: "" | "memory", blockedRemovals: string[] = [], native = false, expectProjectCopyCheck = false): Promise<void> {
  closeDatabase();
  writeFileSync(join(DATA_DIR, "config.json"), JSON.stringify({ engineDiscovery: "explicit", instances: {} }));
  compileCache ??= mkdtempSync(join(tmpdir(), "forget-copies-compile-"));
  let checking = 0;
  let projectCopyCheck: Promise<string> | undefined;
  ({ port } = await bootOnOwnPorts((ownPort) => {
    stderr = ""; checking = 0;
    const child = spawn(process.execPath, [...fakeEngineImportArgs(), "--import", pathToFileURL(join(root, "server/testing/forget-disk-preload.mjs")).href, join(root, "server/index.ts")], {
      cwd: root, stdio: ["ignore", "ignore", "pipe", "ipc"], windowsHide: true,
      env: { ...powerBlockTestEnv(), ...(native && { MURAGE_ENGINE_EXCLUSION_PATH: builtAddonPath() ?? undefined }), ...(process.env.PATH ? { PATH: process.env.PATH } : {}), ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}), HOME: home, USERPROFILE: home, NODE_COMPILE_CACHE: compileCache, MURAGE_DATA_DIR: DATA_DIR, MURAGE_PORT: String(ownPort), MURAGE_WEBHOOK_PORT: String(ownPort + 1), MURAGE_DEV_DESKTOP_SECRET: secret, MURAGE_MODEL_PROVIDER_CONNECTIONS: "", MURAGE_MODEL_PROVIDER_COMMIT_TOKEN: "", FC_DISK: disk, FC_BLOCKED_REMOVALS: JSON.stringify(blockedRemovals), ...(expectProjectCopyCheck && { FC_QUIET_PROJECT_COPY: "1" }) },
    });
    server = child;
    projectCopyCheck = new Promise(resolve => {
      child.on("message", data => {
        if (server !== child) return;
        if (data === "copy-start") checking++;
        if (data === "copy-end" && --checking === 0) resolve("finished");
      });
      child.once("exit", () => resolve("exited"));
    });
    child.stderr!.on("data", (chunk) => { stderr += chunk; });
    return child;
  }, { headers: ownerHeaders, waitMs: 60_000 }));
  if (expectProjectCopyCheck) expect(await projectCopyCheck, "the project copy check ran on this boot").toBe("finished");
  else if (native) await expect.poll(() => checking, { timeout: 5000 }).toBe(0);
}
async function stop(): Promise<void> {
  const child = server; server = undefined;
  await stopFixtureServer(child);
}
/** The Memory screen's Forget: POST /api/memory/action on the booted server, as the desktop owner. */
async function forget(record: string): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await fetch(`http://127.0.0.1:${port}/api/memory/action`, { method: "POST", headers: { ...ownerHeaders, "content-type": "application/json" }, body: JSON.stringify({ action: "forget", kind: "record", id: record }) });
  return { status: response.status, body: await response.json() as Record<string, unknown> };
}
async function waitForDerivedCleanup() {
  await expect.poll(async () => {
    const response = await fetch(`http://127.0.0.1:${port}/api/memory/status`, { headers: ownerHeaders });
    const { forget: state } = await response.json() as { forget?: { pending?: string[] } };
    return response.ok && Array.isArray(state?.pending) && !state.pending.includes("derived");
  }, { timeout: 30_000, interval: 250 }).toBe(true);
}

// ASTRA :17233 / MAIN-RULING :17237 (2) asked a second tap on a record already forgotten whole to remove the memory upgrade copies of
// messages.db. That expectation ENDED with MAIN r9 (q1026-portmem, 2026-12-16): "the newer rule counts (H130, :31827, :25136): safety
// copies stay until the owner removes them, and the Forget answer names them. The old expectation (:17237 (2)) ends. The test follows
// with the ruling quoted; the owner must really be told (witness on the answer), otherwise it is a fault." So the copies stay, and the
// second tap's answer names every one of them (memory/forget-one.ts reportForget, wired at memory/settings.ts for /api/memory/action).
const COPY_FILES = [MEMORY_PRE_V2_SNAPSHOT, `${MEMORY_PRE_V3_SNAPSHOT}-wal`, `${MEMORY_PRE_V3_SNAPSHOT}-shm`, MEMORY_PRE_V3_SNAPSHOT, `${MEMORY_PRE_V4_SNAPSHOT}-journal`, MEMORY_PRE_V4_SNAPSHOT];
it("FC2c-boot POST forget on a record already forgotten keeps the upgrade copies that hold its words and its answer names each one", async () => {
  const { record } = seed();
  await boot("");
  expect((await forget(record)).status).toBe(200);
  await waitForDerivedCleanup();
  for (const name of COPY_FILES) writeFileSync(join(DATA_DIR, name), "My locker code is 4417.");
  const again = await forget(record);
  const named = ((again.body.rescueCopies ?? []) as { place: string }[]).map(copy => copy.place).sort();
  expect({ status: again.status, already: again.body.already, pending: again.body.pending, named }, "the owner is told every copy that still has the words")
    .toEqual({ status: 200, already: true, pending: ["rescue-copy"], named: COPY_FILES.map(name => join(DATA_DIR, name)).sort() });
  expect(COPY_FILES.filter(name => !existsSync(join(DATA_DIR, name))), "only the owner removes a safety copy").toEqual([]);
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

it.each(["listed", "missing", "empty", "another room"])("interrupted project deletion on restart with %s roster", async roster => {
  const { store, botId } = seed();
  const group = store.createGroup("Closing", [botId]);
  const keep = roster === "another room" ? store.createGroup("Remaining", [botId]) : undefined;
  const at = Date.now();
  for (const room of store.groups) store.patchGroup(room.id, { channelProject: { goal: room.name, status: "active", startedAt: at, updatedAt: at } });
  migrateChannelProjects(store);
  closeDatabase();

  // Cut before the roster save, after it, or inside the transaction after the settings row has gone.
  const cut = spawnSync(process.execPath, ["--input-type=module", "-e", `
    import { Store } from "./server/store.ts";
    import { database } from "./server/database.ts";
    const store = new Store();
    const crash = () => process.kill(process.pid, "SIGKILL");
    if (process.env.CUT === "listed") store.saveGroups = crash;
    if (process.env.CUT === "another room") {
      database().function("crash", crash);
      database().exec("CREATE TEMP TRIGGER cut AFTER DELETE ON project_settings BEGIN SELECT crash(); END");
    }
    store.deleteGroup(process.env.ROOM, { committed: process.env.CUT === "empty" || process.env.CUT === "missing" ? crash : undefined });
  `], { cwd: root, encoding: "utf8", env: { ...process.env, HOME: home, USERPROFILE: home, MURAGE_DATA_DIR: DATA_DIR, ROOM: group.id, CUT: roster } });
  expect(cut.signal === "SIGKILL" || (process.platform === "win32" && cut.status === 1 && !cut.stderr.trim()), cut.stderr).toBe(true);
  const file = join(DATA_DIR, "groups.json");
  expect(JSON.parse(readFileSync(file, "utf8")).map((g: { id: string }) => g.id)).toEqual(keep ? [keep.id] : roster === "listed" ? [group.id] : []);
  if (roster === "missing") unlinkSync(file);

  function projectState() {
    const db = new DatabaseSync(join(DATA_DIR, "messages.db"), { readOnly: true });
    try {
      return {
        settings: !!db.prepare("SELECT 1 FROM project_settings WHERE group_id=?").get(group.id),
        words: db.prepare("SELECT description FROM project_goals ORDER BY description").all().map(row => row.description),
        copies: readdirSync(DATA_DIR).filter(name => name.startsWith("project-rows-before-prune-")),
      };
    } finally { db.close(); }
  }
  const other = keep ? [keep.name] : [];
  expect(projectState()).toEqual({ settings: true, words: [group.name, ...other], copies: [] });
  await boot("");
  await stop();
  const retained = roster === "listed" || roster === "missing";
  expect(projectState()).toEqual({ settings: retained, words: retained ? [group.name] : other, copies: [] });
}, 120_000);

it("PRUNECOPY-FORGET names a legacy boot-time safety copy until the owner removes it", async () => {
  const { store, botId, record } = seed();
  const group = store.createGroup("Closing", [botId]);
  const at = Date.now();
  store.patchGroup(group.id, { channelProject: { goal: "Close the books", status: "active", startedAt: at, updatedAt: at } });
  expect(migrateChannelProjects(store)).toBe(1);
  // Recover the state after a confirmed room deletion left its project rows behind.
  recordOwnerDeletion(database(), groupDeletionKey(group.id));
  writeFileSync(join(DATA_DIR, "groups.json"), "[]");
  expect(snapshotProjectRows(database(), at)).toBe(true);
  await boot("");
  const names = readdirSync(DATA_DIR).filter(name => /^project-rows-before-prune-\d+\.db$/.test(name));
  expect(names).toEqual([`project-rows-before-prune-${at}.db`]);
  const place = join(DATA_DIR, names[0]!);
  const snapshot = readFileSync(place);
  expect(snapshot.includes("My locker code is 4417.")).toBe(true);
  const sidecars = ["-journal", "-shm", "-wal"].map(suffix => place + suffix);
  for (const path of sidecars) writeFileSync(path, "owner tool frames");
  writeFileSync(join(DATA_DIR, `${names[0]}.txt`), "owner note");

  const answer = await forget(record);
  const named = ((answer.body.rescueCopies ?? []) as { place: string }[]).map(copy => copy.place).sort();
  const pending = (answer.body.pending as string[] | undefined)?.filter(kind => kind !== "derived");
  expect({ status: answer.status, done: answer.body.done, pending, named }, "the owner is told the prune copy still holds the forgotten words")
    .toEqual({ status: 200, done: false, pending: ["rescue-copy"], named: [place, ...sidecars] });
  expect(readFileSync(place).equals(snapshot)).toBe(true);
  for (const path of sidecars) expect(readFileSync(path, "utf8")).toBe("owner tool frames");

  for (const path of sidecars) unlinkSync(path);
  unlinkSync(place);
  await waitForDerivedCleanup();
  const again = await forget(record);
  expect({ status: again.status, already: again.body.already, pending: again.body.pending, copies: again.body.rescueCopies })
    .toEqual({ status: 200, already: true, pending: undefined, copies: undefined });
}, 120_000);

it("W-PRUNE-LEFT reports interrupted prune artifacts that a reboot could not remove", async () => {
  const { record } = seed();
  const interrupted = join(DATA_DIR, "project-rows-before-prune-1790000000000.db.partial");
  database().prepare("VACUUM INTO ?").run(interrupted);
  const saved = readFileSync(interrupted);
  const partials = ["", "-settle"].flatMap(staging =>
    ["", "-journal", "-wal", "-shm"].map(sidecar => interrupted + staging + sidecar)).sort();
  const swept = join(DATA_DIR, "project-rows-before-prune-1790000000001.db.partial");
  const unrelated = `${interrupted}-notes`;
  for (const path of [...partials.slice(1), swept, unrelated]) writeFileSync(path, saved);

  await boot("", partials);
  expect(existsSync(swept), "the ordinary boot sweep ran").toBe(false);
  let answer = await forget(record);
  // Windows: the search index is cleaned by its own helper; until it answers, Forget says so ("derived"). Only the kept copies stay behind.
  if (process.platform === "win32") await expect.poll(async () => { if ((answer.body.pending as string[] | undefined)?.includes("derived")) answer = await forget(record); return answer.body.pending; }, { timeout: 30_000, interval: 250 }).not.toContain("derived");
  const response = await fetch(`http://127.0.0.1:${port}/api/memory/status`, { headers: ownerHeaders });
  const { forget: card } = await response.json() as { forget?: { pending?: string[]; rescueCopies?: { place: string }[]; bots: unknown[] } };
  const places = (copies: { place: string }[] = []) => copies.map(copy => copy.place).sort();
  expect({
    status: answer.status, done: answer.body.done, pending: answer.body.pending, named: places(answer.body.rescueCopies as { place: string }[]),
    cardStatus: response.status, cardPending: card?.pending, cardNamed: places(card?.rescueCopies), heldBots: card?.bots,
  }, "Forget and Settings identify all retained artifacts without holding a bot").toEqual({
    status: 200, done: false, pending: ["rescue-copy"], named: partials,
    cardStatus: 200, cardPending: ["rescue-copy"], cardNamed: partials, heldBots: [],
  });
  for (const path of partials) {
    expect(readFileSync(path).equals(saved), path).toBe(true);
    unlinkSync(path);
  }
  const again = await forget(record);
  expect({ status: again.status, already: again.body.already, pending: again.body.pending, copies: again.body.rescueCopies })
    .toEqual({ status: 200, already: true, pending: undefined, copies: undefined });
  expect(readFileSync(unrelated).equals(saved)).toBe(true);
}, 120_000);

it.each(["gone", "live delete", "retry", "listed", "mixed", "unknown", "changed", "sidecar", "shm", "reader", "writer", "linked", "damaged", "recent", "missing"])("legacy project copy at boot: %s", async state => {
  const { store, botId } = seed();
  const group = store.createGroup("Closed plan", [botId]);
  if (state === "mixed") store.createGroup("Living plan", [botId]);
  const at = Date.now() - (state === "recent" ? 1 : 8) * 86_400_000;
  for (const room of store.groups) store.patchGroup(room.id, { channelProject: { goal: room.name, status: "active", startedAt: at, updatedAt: at } });
  migrateChannelProjects(store);
  expect(snapshotProjectRows(database(), at)).toBe(true);
  const file = join(DATA_DIR, `project-rows-before-prune-${at}.db`);
  if (state === "linked") linkSync(file, file + ".other");
  if (state === "damaged") writeFileSync(file, group.name);
  const original = readFileSync(file);
  expect(original.includes(group.name)).toBe(true);
  if (state === "live delete") {
    await boot("", [], true);
    expect(existsSync(file) && readFileSync(file).equals(original)).toBe(true);
    const removed = await fetch(`http://127.0.0.1:${port}/api/groups/${group.id}`, { method: "DELETE", headers: ownerHeaders });
    expect(removed.ok).toBe(true);
    await expect.poll(() => existsSync(file), { timeout: 5000 }).toBe(false);
    return;
  }
  if (state === "listed") recordOwnerDeletion(database(), groupDeletionKey(group.id));
  else if (state === "unknown") writeFileSync(join(DATA_DIR, "groups.json"), "[]");
  else expect(store.deleteGroup(group.id)).toBe(true);
  if (state === "missing") unlinkSync(join(DATA_DIR, "groups.json"));
  if (state === "changed") database().prepare("UPDATE messages SET text='different' WHERE id='m-locker'").run();
  if (state === "sidecar" || state === "shm") writeFileSync(file + (state === "sidecar" ? "-journal" : "-shm"), "held");
  const reader = state === "reader" || state === "writer" || (state === "retry" && process.platform === "win32")
    ? new DatabaseSync(file, { readOnly: state !== "writer" }) : null;
  try {
    await boot("", state === "retry" ? [file] : [], true, state === "gone");
    if (reader || state === "retry") {
      await expect.poll(() => stderr.includes("project copy cleanup will retry"), { timeout: 5000 }).toBe(true);
      expect(stderr).not.toContain(group.name);
      expect(stderr).not.toContain(file);
      expect(existsSync(file) && readFileSync(file).equals(original)).toBe(true);
    }
    if (state === "retry") {
      await stop();
      reader?.close();
      await boot("", [], true);
    }
    if (state === "gone") {
      expect(existsSync(file), stderr.includes("project copy cleanup will retry") ? "copy cleanup deferred to the next start" : "copy remained after the check").toBe(false);
    } else if (state === "retry") {
      await expect.poll(() => existsSync(file), { timeout: 5000 }).toBe(false);
    } else {
      await stop();
      expect(existsSync(file) && readFileSync(file).equals(original)).toBe(true);
    }
  } finally { if (reader?.isOpen) reader.close(); }
}, 120_000);
