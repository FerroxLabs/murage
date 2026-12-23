// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 1.0.25 MAIN-RULING :15306 (b) on :15278 H2 (ASTRA :15301): the double fault on the real path. A real server/index.ts start (spawned, as
// Electron does) on a restored home (a rollback-journal messages.db carrying the restore marker, a roster with a browser grant On) while another
// process holds a read lock on messages.db: the marker's COMMIT waits out the start's one boot budget and times out, and putting bots.json back
// fails as well (its permissions are taken away while the COMMIT waits). The start names that in one plain line and ends in the clean exit 1.
// Then a real restart finishes the restore and listens, and the owner gives the grant again through the real route (PATCH /api/bots/:id from
// the desktop surface). No helper process stands in for the server and nothing here writes bots.json after the roster the restore brought.
import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { afterAll, expect, it } from "vitest";
import { removeTempDirSync, waitForExit } from "./testing/cleanup.ts";
import { freePortBlock } from "./testing/ports.ts";
import { BOOT_LOCK_WAIT_MS } from "./read-only-start.ts";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const homes: string[] = [];
const children: ChildProcess[] = [];
afterAll(async () => {
  for (const child of children) if (child.exitCode === null && child.signalCode === null) await waitForExit(child, { signal: "SIGKILL" });
  for (const home of homes) { try { chmodSync(join(home, ".murage", "bots.json"), 0o600); } catch { /* none */ } removeTempDirSync(home); }
});

function start(home: string, port: number) {
  let out = "";
  const child = spawn(process.execPath, [join(SERVER_DIR, "index.ts")], {
    windowsHide: true, cwd: join(SERVER_DIR, ".."), stdio: ["ignore", "pipe", "pipe"],
    env: { ...(process.env.PATH ? { PATH: process.env.PATH } : {}), HOME: home, USERPROFILE: home, MURAGE_PORT: String(port), MURAGE_WEBHOOK_PORT: String(port + 1), MURAGE_ALLOW_DEV_DESKTOP_SECRET: "1" },
  });
  children.push(child);
  child.stdout!.on("data", c => { out += c; }); child.stderr!.on("data", c => { out += c; });
  const exited = new Promise<number | null>(resolve => child.once("exit", code => resolve(code)));
  return { child, exited, out: () => out };
}
async function health(port: number, ms: number, exited: Promise<unknown>): Promise<boolean> {
  let gone = false; void exited.then(() => { gone = true; });
  for (const end = Date.now() + ms; Date.now() < end && !gone;) {
    try { if ((await fetch(`http://127.0.0.1:${port}/api/health`)).ok) return true; } catch { /* not up yet */ }
    await sleep(50);
  }
  return false;
}
// the other process: a reader that takes its shared lock on the rollback-journal file and keeps it until killed
const READER = `const { DatabaseSync } = require("node:sqlite"); const db = new DatabaseSync(process.argv[1]);
db.exec("BEGIN"); db.prepare("SELECT count(*) FROM sqlite_master").get(); process.stdout.write("READING\\n"); setInterval(() => {}, 1000);`;

it("BOOTWAIT-5: COMMIT timeout and a failed undo on a real start, then a real restart, then the grant given again through the real route", async () => {
  const home = mkdtempSync(join(tmpdir(), "boot-double-fault-")); homes.push(home);
  const data = join(home, ".murage"); mkdirSync(data, { recursive: true });
  writeFileSync(join(data, "config.json"), JSON.stringify({ instances: {} }));
  const port = await freePortBlock([0, 1], 21_511, 200);
  const dbFile = join(data, "messages.db"), rosterFile = join(data, "bots.json");
  const roster = () => JSON.parse(readFileSync(rosterFile, "utf8")) as Array<Record<string, unknown>>;
  const hasMarker = () => { const db = new DatabaseSync(dbFile, { readOnly: true }); try { return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE name='restore_pending'").get()); } finally { db.close(); } };
  const api = async (method: string, path: string, headers: Record<string, string> = {}, body?: unknown) => {
    const res = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers: { "content-type": "application/json", ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: res.status, body: await res.json().catch(() => null) as any };
  };

  // a first real start makes the home (the real schema); its roster then holds one bot with the browser grant On, as a restored home does
  const first = start(home, port);
  expect(await health(port, 90_000, first.exited), first.out().slice(-4000)).toBe(true);
  await waitForExit(first.child, { signal: "SIGTERM" });
  // what a Cloud reset stages (murage-commands restore_into_place): a rollback-journal messages.db with the marker row, and the roster it restored
  { const db = new DatabaseSync(dbFile); db.exec("PRAGMA journal_mode=DELETE");
    db.exec("CREATE TABLE restore_pending (reset_id TEXT PRIMARY KEY, operation TEXT NOT NULL, at INTEGER NOT NULL)"); db.exec("INSERT INTO restore_pending VALUES ('r1','reset',1)"); db.close(); }
  writeFileSync(rosterFile, JSON.stringify([{ id: "b1", threadId: "t1", name: "One", chrome: "on", screenWithBrowser: true }]), { mode: 0o600 });

  // the start under test, against a reader that holds its lock: the marker's COMMIT cannot finish
  const reader = spawn(process.execPath, ["-e", READER, dbFile], { stdio: ["ignore", "pipe", "inherit"] }); children.push(reader);
  let reading = ""; reader.stdout!.on("data", c => { reading += c; });
  while (!reading.includes("READING") && reader.exitCode === null) await sleep(5);
  const t0 = Date.now();
  const faulted = start(home, port);
  // the scrub is on disk while the COMMIT waits: now the roster cannot be read, so the undo after the rollback fails too (the double fault)
  let scrubbedSeen = false;
  while (!scrubbedSeen && faulted.child.exitCode === null && Date.now() - t0 < BOOT_LOCK_WAIT_MS) {
    try { scrubbedSeen = roster()[0]?.browserGrantMigrated === true && roster()[0]?.chrome === undefined; } catch { /* mid-rename */ }
    if (!scrubbedSeen) await sleep(20);
  }
  if (scrubbedSeen) chmodSync(rosterFile, 0);
  const listened = await health(port, BOOT_LOCK_WAIT_MS + 30_000, faulted.exited);
  if (listened) await waitForExit(faulted.child, { signal: "SIGTERM" });
  const code = await faulted.exited, total = Date.now() - t0, out = faulted.out();
  reader.kill("SIGKILL"); await new Promise(resolve => reader.once("exit", resolve));
  chmodSync(rosterFile, 0o600);
  console.log(`[boot-double-fault] scrubbedSeen=${scrubbedSeen} listened=${listened} code=${code} total=${total} ms\n${out.split("\n").filter(l => /startup|restore-marker|locked|SQLITE|Error/.test(l)).slice(0, 20).join("\n")}`);
  expect({ scrubbedSeen, listened, code, clean: out.includes("another Murage still holds the database"), raw: /database is locked|ERR_SQLITE|SQLITE_BUSY/.test(out), marker: hasMarker() },
    `the double fault ends in the clean exit 1 with the marker kept\n${out.slice(-4000)}`).toEqual({ scrubbedSeen: true, listened: false, code: 1, clean: true, raw: false, marker: true });
  expect(total, `the commit waited past the one ${BOOT_LOCK_WAIT_MS / 1000} s budget`).toBeLessThanOrEqual(BOOT_LOCK_WAIT_MS + 20_000);
  expect(out, "the failed undo is named in one plain line").toMatch(/\[restore-marker\] the restore did not finish and putting bots\.json back failed too \(.*\): browser access stays off for the restored bots until it is given again; the next start finishes the restore/);
  expect(roster().map(bot => ({ id: bot.id, chrome: bot.chrome })), "fail closed: the scrub stays (the grant is only removed)").toEqual([{ id: "b1", chrome: undefined }]);

  // a real restart, no other process: the start finishes the restore and listens
  const next = start(home, port);
  expect({ listened: await health(port, 90_000, next.exited), marker: hasMarker() }, `the next start finishes the restore and listens\n${next.out().slice(-4000)}`).toEqual({ listened: true, marker: false });
  // the owner gives the grant again, from the desktop app, through the real route
  const secret = (await api("GET", "/api/desktop-secret")).body?.secret as string;
  const desktop = { "x-murage-surface": "desktop", "x-murage-surface-secret": secret };
  const live = async () => ((await api("GET", "/api/bots?messages=0", desktop)).body?.bots as Array<Record<string, unknown>> | undefined)?.find(bot => bot.id === "b1")?.chrome;
  expect(await live(), "after the restore the browser grant is off (not On) for the restored bot").not.toBe("on");
  const granted = await api("PATCH", "/api/bots/b1", desktop, { chrome: "on" });
  expect({ status: granted.status, live: await live() }, `the grant can be given again: ${JSON.stringify(granted.body)}`).toEqual({ status: 200, live: "on" });
  await waitForExit(next.child, { signal: "SIGTERM" });
  // and it stays given: the roster the server saved, and one more real start
  expect(roster().find(bot => bot.id === "b1")?.chrome, "the server saved the grant").toBe("on");
  const again = start(home, port);
  expect({ listened: await health(port, 90_000, again.exited), live: await live() }, again.out().slice(-4000)).toEqual({ listened: true, live: "on" });
  await waitForExit(again.child, { signal: "SIGTERM" });
}, 600_000);
