// SPDX-License-Identifier: AGPL-3.0-or-later
import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, rmSync, type BigIntStats } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { Worker } from "node:worker_threads";
import { DATA_DIR } from "./config.ts";
import { database } from "./database.ts";
import { heldFileOf, loadExclusionAddon } from "./engine-exclusion.ts";
import { groupDeletionKey, ownerDeletedThread } from "./owner-deletions.ts";
import { readPersistedJson } from "./persisted-state.ts";
import { PROJECT_TABLE_NAMES } from "./project-tables.ts";
import { sqliteFilePath, WORKER_OPEN_SQLITE, type DatabaseSync } from "./sqlite-open.ts";
import type { Store } from "./store.ts";

// This function also runs in the packaged server. Pass its inputs explicitly to the worker.
function checkSnapshot(open: (path: string, options: { readOnly: true }) => DatabaseSync,
  { live, copy, tables }: { live: string; copy: string; tables: string[] }): string[] {
  const db = open(live, { readOnly: true });
  try {
    const old = open(copy, { readOnly: true });
    try {
      for (const file of [db, old]) {
        file.exec("PRAGMA trusted_schema=OFF; BEGIN");
        if (file.prepare("PRAGMA quick_check(1)").get()?.quick_check !== "ok") return [];
      }
      const projects = old.prepare("SELECT group_id FROM project_settings").all().map(row => String(row.group_id));
      if (!projects.length) return [];
      for (const table of tables) {
        if (old.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(table)
          && old.prepare(`SELECT 1 FROM ${table} WHERE group_id NOT IN (SELECT group_id FROM project_settings) LIMIT 1`).get()) return [];
      }
      const deleted = db.prepare("SELECT 1 FROM owner_deleted_threads WHERE thread_id=?");
      const message = db.prepare("SELECT text,json FROM messages WHERE thread_id=? AND id=?");
      for (const row of old.prepare("SELECT thread_id,id,text,json FROM messages").iterate()) {
        const current = message.get(row.thread_id, row.id);
        if (current ? current.text !== row.text || current.json !== row.json : !deleted.get(row.thread_id)) return [];
      }
      const send = db.prepare("SELECT text,prompt FROM owner_sends WHERE thread_id=? AND queue_id=?");
      for (const row of old.prepare("SELECT thread_id,queue_id,text,prompt FROM owner_sends WHERE text IS NOT NULL OR prompt IS NOT NULL").iterate()) {
        const current = send.get(row.thread_id, row.queue_id);
        if (current ? current.text !== row.text || current.prompt !== row.prompt : !deleted.get(row.thread_id)) return [];
      }
      const pin = db.prepare("SELECT 1 FROM memory_records WHERE id=? AND version=? AND text=? AND assertion=?");
      for (const row of old.prepare("SELECT id,version,text,assertion FROM memory_records WHERE owner_pinned=1").iterate()) {
        if (!pin.get(row.id, row.version, row.text, row.assertion)) return [];
      }
      return projects;
    } finally { old.close(); }
  } finally { db.close(); }
}

function plainCopy(file: string) {
  const stat = lstatSync(file, { bigint: true });
  if (!stat.isFile() || stat.nlink !== 1n || ["-wal", "-shm", "-journal"].some(suffix => lstatSync(file + suffix, { throwIfNoEntry: false }))) return;
  return stat;
}

function removeCheckedCopy(file: string, before: BigIntStats): boolean {
  const addon = loadExclusionAddon();
  if (!addon) return false;
  const unchanged = () => {
    const after = plainCopy(file);
    return after && after.dev === before.dev && after.ino === before.ino && after.size === before.size && after.ctimeNs === before.ctimeNs;
  };
  if (process.platform === "win32") {
    const handle = addon.openFile!(file, 1);
    if (!handle) return false;
    const held = heldFileOf(addon, handle);
    try { return held.id().dev === before.dev && held.id().ino === before.ino && !!unchanged() && held.markDelete(); }
    finally { held.close(); }
  }
  let fd: number | undefined;
  try {
    if (process.platform === "darwin") {
      const open = addon.guardRemoval?.([file]);
      if (typeof open !== "object" || open.writers.length || (before.mode & 0o077n) !== 0n ||
        open.unreadable.some(p => p.uid === null || p.uid === process.getuid!())) return false;
    } else {
      fd = openSync(file, constants.O_RDWR | constants.O_NOFOLLOW);
      const held = fstatSync(fd, { bigint: true });
      if (held.dev !== before.dev || held.ino !== before.ino || addon.guardRemoval?.(fd) !== true) return false;
    }
    if (!unchanged()) return false;
    rmSync(file);
    return true;
  } finally { if (fd !== undefined) closeSync(fd); }
}

const retry = () => console.warn("[project-migration] project copy cleanup will retry at the next start");

async function checkCopy(store: Store, file: string, recheck: boolean): Promise<void> {
  const before = plainCopy(file);
  if (!before) return;
  const db = database();
  // data_version observes other connections, total_changes catches this one.
  const version = () => [db.prepare("PRAGMA data_version").get()?.data_version, db.prepare("SELECT total_changes() AS n").get()?.n].join("/");
  let start: string | undefined;
  const projects = await new Promise<string[]>((resolve, reject) => {
    const worker = new Worker(`${WORKER_OPEN_SQLITE}
      const {parentPort, workerData} = require("node:worker_threads");
      parentPort.postMessage(null);
      parentPort.once("message", () => parentPort.postMessage((${checkSnapshot.toString()})(openSqlite, workerData)));`, {
      eval: true, name: "project-copy", workerData: { live: sqliteFilePath(join(DATA_DIR, "messages.db")), copy: sqliteFilePath(file),
        tables: PROJECT_TABLE_NAMES.filter(table => table !== "usage_ledger") },
    });
    // Exclude worker startup from the interval in which the database must stay unchanged.
    let result: string[] | undefined;
    worker.once("message", async () => {
      try {
        if (!recheck) await delay(500, undefined, { ref: false });
        worker.once("message", value => { result = value; });
        start = version();
        worker.postMessage(null);
      }
      catch (error) { void worker.terminate(); reject(error); }
    });
    worker.once("error", reject);
    worker.once("exit", code => code === 0 && result ? resolve(result) : reject());
    worker.unref();
  });
  if (!projects.length) return;
  const roster = readPersistedJson(join(DATA_DIR, "groups.json"));
  if (!Array.isArray(roster) || projects.some(id => store.group(id) || roster.some(group => group.id === id)
    || !ownerDeletedThread(db, groupDeletionKey(id)) || db.prepare("SELECT 1 FROM project_settings WHERE group_id=?").get(id))) return;
  if (database() !== db || start !== version()) {
    // Boot and deletion can still be writing. Take one fresh snapshot before deferring to next boot.
    if (recheck) return checkCopy(store, file, false);
    return retry();
  }
  if (!removeCheckedCopy(file, before)) retry();
}

export async function cleanProjectCopies(store: Store): Promise<void> {
  let names: string[];
  try { names = readdirSync(DATA_DIR); } catch { retry(); return; }
  for (const name of names) {
    const stamp = /^project-rows-before-prune-(\d{13})\.db$/.exec(name);
    if (!stamp || Number(stamp[1]) >= Date.now() - 7 * 86_400_000) continue;
    try { await checkCopy(store, join(DATA_DIR, name), true); }
    catch { retry(); }
  }
}
