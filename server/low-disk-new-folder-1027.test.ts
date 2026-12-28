// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The disk fills while Murage makes a NEW data folder: the start passed the start check (128 MB free), then one of the first tables does not fit.
// Nothing of the owner's exists yet, so the start ends and says that the disk is full, and the next start with room works. A folder that holds
// the owner's messages opens read-only instead, whatever tables it lacks.
// The rows on a really full disk run only where /strict is a real mount (it-remote IT_DOCKER_EXTRA="--tmpfs /strict:size=1024m").
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { downgradeMemorySchema } from "./memory/schema.ts";
import { FULL_DISK_PRELOAD, STRICT, desktopHeaders, freeBytes, healthOk, onStrictMount, startServer, type Run } from "./testing/strict-fs.ts";
import { waitForExit } from "./testing/cleanup.ts";
import { freePortBlock } from "./testing/ports.ts";

/** The disk really fills just before the one statement named by FULL_AT: a ballast file takes every free byte, and SQLite meets the full disk itself. */
const REALLY_FULL = `
import { closeSync, openSync, writeSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { isMainThread } from "node:worker_threads";
if (isMainThread && process.env.FULL_AT) {
  const at = new RegExp(process.env.FULL_AT), exec = DatabaseSync.prototype.exec; let filled = false;
  DatabaseSync.prototype.exec = function (sql, ...rest) {
    if (!filled && at.test(String(sql))) {
      filled = true; const fd = openSync(process.env.BALLAST, "a");
      for (let size = 1048576; size >= 1; ) { try { if (writeSync(fd, Buffer.alloc(size, 1)) < size) size = Math.floor(size / 2); } catch { size = Math.floor(size / 2); } }
      closeSync(fd);
    }
    return exec.call(this, sql, ...rest);
  };
}`;
const CHAT = "CREATE TABLE IF NOT EXISTS branch_change", INBOX = "CREATE TABLE IF NOT EXISTS inbox", LAST = "CREATE TABLE IF NOT EXISTS room_shares";

describe.skipIf(process.platform === "win32")("a new data folder on a disk that fills while it is made", () => {
  const root = mkdtempSync(join(tmpdir(), "low-disk-new-")), preload = join(root, "full.mjs"), really = join(root, "really-full.mjs"), runs: Run[] = [];
  writeFileSync(preload, FULL_DISK_PRELOAD); writeFileSync(really, REALLY_FULL);
  const strict = (name: string) => join(STRICT, `new-folder-${name}`);
  afterAll(async () => {
    for (const run of runs) if (run.exited() === undefined) await waitForExit(run.child, { signal: "SIGTERM" });
    rmSync(root, { recursive: true, force: true });
    if (onStrictMount) for (const name of ["chat", "inbox"]) rmSync(strict(name), { recursive: true, force: true });
  });
  const begin = (home: string, port: number, env: Record<string, string> = {}, module = preload) => {
    const run = startServer(home, port, env.FULL_AT ? { ...env, NODE_OPTIONS: `--import=${pathToFileURL(module).href}` } : env); runs.push(run); return run;
  };
  const stop = (run: Run) => waitForExit(run.child, { signal: "SIGTERM" });
  const folder = (home: string) => { const data = join(home, ".murage"); mkdirSync(data, { recursive: true }); writeFileSync(join(data, "config.json"), JSON.stringify({ instances: {} })); return data; };
  /** 74 is the exit the app shows as "your disk is full". */
  const endsNamingTheDisk = async (port: number, run: Run) => {
    const opened = await healthOk(port, run), text = run.out();
    expect({ opened, exit: run.exited(), named: /disk is full/.test(text), missingTable: /no such table/.test(text) }, text.slice(-2500)).toEqual({ opened: false, exit: 74, named: true, missingTable: false });
  };
  const opens = async (port: number, run: Run) => {
    expect(await healthOk(port, run), run.out().slice(-2500)).toBe(true);
    const made = await fetch(`http://127.0.0.1:${port}/api/bots`, { method: "POST", headers: await desktopHeaders(port), body: JSON.stringify({ name: "Fixture One" }) });
    expect(made.status, "the start with room takes changes").toBe(201);
  };

  it.each([["the chat tables", CHAT, 21_231], ["the inbox tables", INBOX, 21_251], ["the last table", LAST, 21_271]] as const)("no room for %s: the start names the disk, so does a second one that meets it again, and the next start with room works", { timeout: 180_000 }, async (_name, fullAt, base) => {
    const port = await freePortBlock([0, 1], base, 200), home = join(root, String(base)); folder(home);
    await endsNamingTheDisk(port, begin(home, port, { FULL_AT: fullAt }));
    // the file is there now, half made: still nobody's
    await endsNamingTheDisk(port, begin(home, port, { FULL_AT: fullAt }));
    const again = begin(home, port); await opens(port, again); await stop(again);
    const db = new DatabaseSync(join(home, ".murage", "messages.db"), { readOnly: true });
    try { expect(db.prepare("SELECT mode FROM memory_meta").get(), "memory is on, as in any new folder").toEqual({ mode: "active" }); } finally { db.close(); }
  });

  // each row keeps ONE of the things that make a file without the last table the owner's
  it.each([["messages", 21_291], ["an older memory version", 21_351], ["bots, made before Murage had memory", 21_371], ["messages and nothing else", 21_391]] as const)("a folder with %s that lacks a newer table is not taken for a new one: it opens read-only", { timeout: 180_000 }, async (owner, base) => {
    const port = await freePortBlock([0, 1], base, 200), home = join(root, String(base)), data = folder(home);
    const first = begin(home, port); await opens(port, first); await stop(first);
    const db = new DatabaseSync(join(data, "messages.db"));
    db.exec("DROP TABLE room_shares; DELETE FROM messages");
    if (owner.startsWith("messages")) db.exec(`INSERT INTO messages(id,thread_id,role,kind,at,json) VALUES('m-fixture','t-fixture','user','text',1,'{"id":"m-fixture","role":"user","kind":"text","text":"mine","at":1}')`);
    else if (owner === "an older memory version") downgradeMemorySchema(db, 15);
    else {
      // DISKOLDFOLDER-1028: no messages and no memory tables at all; what says it is the owner's stands beside it
      db.exec("PRAGMA foreign_keys=OFF");
      for (const type of ["trigger", "view", "table"]) for (const { name } of db.prepare("SELECT name FROM sqlite_schema WHERE type=? AND (name LIKE 'memory%' OR tbl_name LIKE 'memory%') AND name NOT LIKE '%\\_fts\\_%' ESCAPE '\\'").all(type) as Array<{ name: string }>) db.exec(`DROP ${type} IF EXISTS "${name}"`);
      expect(existsSync(join(data, "bots.json")), "setup: the folder has its bots").toBe(true);
    }
    db.exec("PRAGMA wal_checkpoint(TRUNCATE)"); db.close();
    // only messages.db says whose folder it is: no bots.json, nor any other file of the first start beside it
    const alone = owner === "messages and nothing else";
    if (alone) for (const name of readdirSync(data)) if (name !== "messages.db" && name !== "config.json") rmSync(join(data, name), { recursive: true });
    const run = begin(home, port, { FULL_AT: LAST });
    expect(await healthOk(port, run), run.out().slice(-2500)).toBe(true);
    expect(run.out()).toMatch(/low disk during start at (database\.open|start-write): read-only for this run/);
    if (!alone) expect((await (await fetch(`http://127.0.0.1:${port}/api/bots`, { headers: await desktopHeaders(port) })).json() as { bots: Array<{ name: string }> }).bots.map(bot => bot.name), "the owner's bots are there").toContain("Fixture One");
    await stop(run);
    const kept = new DatabaseSync(join(data, "messages.db"), { readOnly: true });
    try { expect(kept.prepare("SELECT count(*) AS n FROM messages WHERE id='m-fixture'").get()).toEqual({ n: owner.startsWith("messages") ? 1 : 0 }); } finally { kept.close(); }
  });

  it.skipIf(!onStrictMount).each([["chat", CHAT, 21_311], ["inbox", INBOX, 21_331]] as const)("on a really full disk, at the %s tables: the start names the disk, and the next start with room works", { timeout: 180_000 }, async (name, fullAt, base) => {
    const port = await freePortBlock([0, 1], base, 200), home = join(strict(name), "home"), ballast = join(strict(name), "ballast"); folder(home);
    const run = begin(home, port, { FULL_AT: fullAt, BALLAST: ballast }, really);
    await endsNamingTheDisk(port, run);
    expect(existsSync(ballast), "setup: the ballast was written").toBe(true);
    expect(freeBytes(), "setup: the disk is really full").toBeLessThan(8 * 1024 * 1024);
    rmSync(ballast);
    const again = begin(home, port); await opens(port, again); await stop(again);
  });
});
