// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Off Windows, closing any descriptor on a file drops every lock the process holds on it, SQLite's included. So no place in the server
// opens and closes a file by path while a connection of this process stands on it: another program that opens the database for writing
// and closes it would take itself for the last one and remove the log. Each row lets one such place look at the file, lets another
// process open it for writing and close it, writes 100 rows through the standing connection and asks another process for them.
// SQLite 3.51.0 and later notices a broken lock and mostly saves those rows itself (3.50.4 lost all 100), so the lock is asked for as well:
// another process tries to take it (python3, on Linux and on a Mac), and on Linux the locks are counted too.
import { spawnSync } from "node:child_process";
import fs, { chmodSync, closeSync, existsSync, fstatSync, linkSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import childProcess from "node:child_process";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { DATA_DIR } from "./config.ts";
import { SqliteOperationJournal, SqliteReceiptStore } from "./connected-app-journal.ts";
import { closeDatabase, database } from "./database.ts";
import { beginOutsideTurn, forgetOutsideState, turnOutsideRead, wireOutsideStore } from "./email/external-marks.ts";
import { RESCUE_MARKER, rescueCopyOnce } from "./memory/open-set-aside.ts";
import { MemoryWorkerController } from "./memory/worker-controller.ts";
import { fileOutsideStore } from "./outside-store.ts";
import { noteToolStartOutside, scanDisk } from "./outside-wire.ts";
import { removeTempDirSync } from "./testing/cleanup.ts";

const posixOnly = describe.skipIf(process.platform === "win32");
const folders: string[] = [], opened: DatabaseSync[] = [], undo: Array<() => void> = [];
afterEach(() => {
  for (const back of undo.splice(0).reverse()) back();
  syncBuiltinESMExports();
  for (const db of opened.splice(0)) { try { db.close(); } catch { /* closed */ } }
  for (const dir of folders.splice(0)) removeTempDirSync(dir);
});
function folder(): string { const dir = mkdtempSync(join(tmpdir(), "open-file-locks-")); folders.push(dir); return dir; }
/** What another process says; this one never opens the file by path itself. */
function elsewhere(code: string, ...args: string[]): string {
  const run = spawnSync(process.execPath, ["--no-warnings", "-e", `const { DatabaseSync } = require("node:sqlite"); ${code}`, ...args], { encoding: "utf8", timeout: 60_000 });
  if (run.status !== 0) throw new Error(`other process: ${run.stderr}`);
  return run.stdout;
}
const hashes = (...files: string[]): string => elsewhere(`const { createHash } = require("node:crypto"), { readFileSync } = require("node:fs");
  process.stdout.write(process.argv.slice(1).map(f => createHash("sha256").update(readFileSync(f)).digest("hex")).join(" "));`, ...files);
/** A standing connection of this process on `file`, with a row that is still in the log only. */
function standing(file: string): DatabaseSync {
  const db = new DatabaseSync(file); opened.push(db);
  db.exec("PRAGMA journal_mode=WAL; CREATE TABLE IF NOT EXISTS written(n INTEGER); INSERT INTO written VALUES(-1)");
  return db;
}
/** Whether this process still holds the lock SQLite keeps while a connection stands: on the main file 510 bytes from 0x40000002, on its -shm
 * the byte 128. Another process that asks for it is refused. Without python3 only Linux can answer, by its own list. */
function held(file: string): { refused: boolean; counted?: number } {
  const [start, length] = file.endsWith("-shm") ? ["128", "1"] : ["1073741826", "510"];
  const ask = spawnSync("python3", ["-c", `import fcntl, sys
with open(sys.argv[1], "rb+") as f:
    try: fcntl.lockf(f, fcntl.LOCK_EX | fcntl.LOCK_NB, int(sys.argv[3]), int(sys.argv[2])); print("free")
    except OSError: print("held")`, file, start, length], { encoding: "utf8", timeout: 60_000 });
  const said = ask.status === 0 ? ask.stdout.trim() : null;
  if (process.platform !== "linux") {
    if (said === null) throw new Error(`the lock proof needs python3 here: ${ask.error?.message ?? ask.stderr}`);
    return { refused: said === "held" };
  }
  const ino = String(statSync(file).ino);
  const counted = readFileSync("/proc/locks", "utf8").split("\n").map(line => line.trim().split(/\s+/)).filter(part => part[1] === "POSIX" && part[4] === String(process.pid) && part[5]?.endsWith(`:${ino}`)).length;
  return { refused: said === null ? counted > 0 : said === "held", counted };
}
/** The place under test runs in `look`; then the other process, the 100 writes and the count. */
function proven<T>(db: DatabaseSync, file: string, look: () => T, locked = file): T {
  const before = held(locked);
  const got = look();
  const after = held(locked);
  elsewhere(`const db = new DatabaseSync(process.argv[1]); db.prepare("SELECT count(*) FROM written").get(); db.close();`, file);
  const insert = db.prepare("INSERT INTO written VALUES(?)");
  for (let n = 0; n < 100; n++) insert.run(n);
  const found = Number(elsewhere(`const db = new DatabaseSync(process.argv[1], { readOnly: true }); process.stdout.write(String(db.prepare("SELECT count(*) AS n FROM written WHERE n>=0").get().n)); db.close();`, file));
  expect(before.refused, "the standing connection holds a lock to lose").toBe(true);
  expect({ found, ...after }, `lock before ${JSON.stringify(before)}, after ${JSON.stringify(after)}; ${found} of 100 writes found`).toEqual({ found: 100, ...before });
  return got;
}

type Fs = Record<string, (...args: never[]) => unknown>;
function replace(of: object, name: string, by: (real: (...args: unknown[]) => unknown, args: unknown[]) => unknown): void {
  const module = of as unknown as Fs, real = module[name]!;
  module[name] = ((...args: unknown[]) => by((...given) => real.apply(module, given as never[]), args)) as never;
  undo.push(() => { module[name] = real; });
  syncBuiltinESMExports();
}
/** Every open of this file by path in this process while `work` runs. */
function openedByPath(file: string, work: () => void): number {
  const { ino } = statSync(file); let count = 0;
  replace(fs, "openSync", (real, args) => { const fd = real(...args); if (fstatSync(fd as number).ino === ino) count++; return fd; });
  work();
  return count;
}
/** This process cannot list its descriptors. */
const noList = () => replace(fs, "readdirSync", (real, args) => { if (args[0] === "/proc/self/fd" || args[0] === "/dev/fd") throw Object.assign(new Error("EMFILE"), { code: "EMFILE" }); return real(...args); });
/** Every read of this file through a descriptor fails. */
function unreadable(file: string): void {
  const { ino } = statSync(file);
  replace(fs, "readSync", (real, args) => { if (fstatSync(args[0] as number).ino === ino) throw Object.assign(new Error("EIO: i/o error, read"), { code: "EIO" }); return real(...args); });
}

posixOnly("a look at a database file leaves the locks of the standing connection alone", () => {
  it("control: a file opened and closed by path in this process loses them", () => {
    const file = join(folder(), "messages.db"), db = standing(file);
    expect(() => proven(db, file, () => closeSync(openSync(file, "r")))).toThrow(/ of 100 writes found/);
  });

  it("the connected-app ledger: reading the receipts, and a second journal on the same file", () => {
    const file = join(folder(), "connected-app-ledger.db"), first = new SqliteOperationJournal(file);
    first.load();
    const db = standing(file);
    proven(db, file, () => new SqliteReceiptStore(file).load(0));
    db.exec("DELETE FROM written");
    proven(db, file, () => new SqliteOperationJournal(file).load());
  });
  it("the connected-app ledger: a new file is made private, and a name that is no file is still an error", () => {
    const dir = folder(), file = join(dir, "new", "connected-app-ledger.db");
    new SqliteReceiptStore(file).load(0);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    const taken = join(dir, "taken.db"); mkdirSync(taken); chmodSync(taken, 0o755);
    for (const open of [() => new SqliteReceiptStore(taken).load(0), () => new SqliteOperationJournal(taken).load()]) {
      let code: unknown; try { open(); } catch (error) { code = (error as { code?: unknown }).code; }
      expect({ code, mode: statSync(taken).mode & 0o777 }, "a folder in its place: the error of the open, and its mode as it was").toEqual({ code: "EISDIR", mode: 0o755 });
    }
  });

  it("the start of the memory helper: the look at the index file's header, with the same answers", () => {
    closeDatabase(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true });
    database();
    try {
      const file = join(DATA_DIR, "memory-index.db"), db = standing(file);
      const holds = () => (new MemoryWorkerController() as unknown as { startHoldsReader(idle: boolean): boolean }).startHoldsReader(false);
      expect(proven(db, file, holds), "a WAL database that is open here: the reader stays open").toBe(false);
      db.close();
      expect(holds(), "the same file, open nowhere").toBe(false);
      const plain = new DatabaseSync(file); opened.push(plain); plain.exec("PRAGMA journal_mode=DELETE");
      expect(holds(), "no WAL header, open here").toBe(true);
      plain.close();
      expect(holds(), "no WAL header, open nowhere").toBe(true);
      writeFileSync(file, "");
      expect(holds(), "an empty file").toBe(true);
    } finally { closeDatabase(); }
  });

  it.each(["file", "symbolic link", "hard link", "log", "shared memory"])("a program or script a bot names: %s of the database", kind => {
    const dir = folder(), file = join(dir, "messages.db"), db = standing(file);
    let named = file;
    if (kind === "symbolic link") symlinkSync(file, named = join(dir, "run.sh"));
    if (kind === "hard link") linkSync(file, named = join(dir, "run.sh"));
    if (kind === "log") named = `${file}-wal`;
    if (kind === "shared memory") named = `${file}-shm`;
    expect(proven(db, file, () => scanDisk("no-turn", dir).probe!(named, true), kind === "shared memory" ? named : file)).toMatchObject({ kind: "file", zip: false, native: false });
  });
  it("a read that fails through the open handle is the answer: the file is not opened again", () => {
    closeDatabase(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true });
    database();
    try {
      const file = join(DATA_DIR, "memory-index.db"), db = standing(file), controller = new MemoryWorkerController() as unknown as { startHoldsReader(idle: boolean): boolean };
      proven(db, file, () => {
        unreadable(file);
        expect(openedByPath(file, () => {
          expect(() => scanDisk("no-turn", DATA_DIR).probe!(file, true)).toThrow(/EIO/);
          expect(controller.startHoldsReader(false), "a header that cannot be read keeps the reader shut").toBe(true);
        })).toBe(0);
        for (const back of undo.splice(0).reverse()) back();
        syncBuiltinESMExports();
      });
    } finally { closeDatabase(); }
  });
  it("a handle closed before the read, its number taken by another file: the command is marked", () => {
    const dir = folder(), tool = join(dir, "tool"), other = join(dir, "other");
    // one turn runs ./tool; it began long after the files were written, so that only what they hold can mark it
    const marked = () => {
      forgetOutsideState();
      wireOutsideStore(fileOutsideStore(join(folder(), "marks.jsonl")), () => Date.now() + 60_000); beginOutsideTurn("t", "i", "turn", false);
      noteToolStartOutside("t", { origin: "engine", title: "./tool", toolIdentity: { name: "shell" }, input: { command: "./tool" } }, dir);
      return turnOutsideRead("t") !== null;
    };
    writeFileSync(tool, "#!/bin/sh\n"); writeFileSync(other, "#!/bin/sh\n");
    expect(marked(), "a plain script").toBe(false);
    writeFileSync(tool, Buffer.from([0x7f, 0x45, 0x4c, 0x46]));
    const { ino } = statSync(tool), taken: number[] = [openSync(tool, "r")], number = taken[0]!;
    try {
      expect(marked(), "a program outside the system folders").toBe(true);
      let swapped = false;
      replace(fs, "readSync", (real, args) => {
        if (!swapped && args[0] === number && fstatSync(number).ino === ino) {
          closeSync(number); taken.length = 0; swapped = true;
          while (!taken.includes(number) && taken.length < 200) taken.push(openSync(other, "r"));
        }
        return real(...args);
      });
      const got = marked();
      expect(swapped && taken.includes(number), "the number now belongs to the other file").toBe(true);
      expect(got, "read under the handle's number").toBe(true);
    } finally { forgetOutsideState(); for (const fd of taken) closeSync(fd); }
  });
  it.each(["file", "hard link"])("where the open files cannot be listed: a program keeps its answer whatever its name, and the database (%s) its locks", kind => {
    const dir = folder(), file = join(dir, "messages.db"), db = standing(file), named = kind === "file" ? file : join(dir, "run.sh");
    if (kind === "hard link") linkSync(file, named);
    const native = join(dir, "tool.db"), zip = join(dir, "pack.db-wal");
    writeFileSync(native, Buffer.from([0x7f, 0x45, 0x4c, 0x46])); writeFileSync(zip, "PK\x03\x04rest");
    noList();
    proven(db, file, () => {
      const probe = scanDisk("no-turn", dir).probe!;
      expect(probe(native, true)).toMatchObject({ native: true, zip: false });
      expect(probe(zip, true)).toMatchObject({ native: false, zip: true });
      expect(probe(named, true)).toMatchObject({ kind: "file", native: false, zip: false });
    });
  });
  it("a program this process has open for another reason is still seen for what it is", () => {
    const dir = folder(), probe = scanDisk("no-turn", dir).probe!;
    const files = { zip: Buffer.from("PK\x03\x04rest"), native: Buffer.from([0x7f, 0x45, 0x4c, 0x46]), text: Buffer.from("#!/bin/sh\n"), short: Buffer.from("x") };
    for (const [name, bytes] of Object.entries(files)) {
      const file = join(dir, name); writeFileSync(file, bytes);
      const closed = probe(file, true), fd = openSync(file, "r");
      try { expect(probe(file, true), name).toEqual(closed); } finally { closeSync(fd); }
      expect({ zip: closed!.zip, native: closed!.native }, name).toEqual({ zip: name === "zip", native: name === "native" });
    }
  });
});

posixOnly("the rescue copy leaves the locks alone and stays whole", () => {
  /** A data folder with a standing connection whose last rows are in the log only, and the bytes another process reads there. */
  function data(): { dir: string; file: string; db: DatabaseSync; bytes: string } {
    const dir = join(folder(), "data"); mkdirSync(dir);
    const file = join(dir, "messages.db"), db = standing(file);
    db.exec("CREATE TABLE filler(b BLOB)");
    for (let n = 0; n < 40; n++) db.exec("INSERT INTO filler VALUES(randomblob(9000))");
    db.exec("PRAGMA wal_checkpoint(TRUNCATE)"); db.exec("INSERT INTO filler VALUES(randomblob(9000))");
    writeFileSync(join(dir, "config.json"), "{}");
    return { dir, file, db, bytes: hashes(file, `${file}-wal`) };
  }
  const marker = (dir: string) => JSON.parse(readFileSync(join(dir, RESCUE_MARKER), "utf8")) as { state: string; method?: string };
  const whole = (path: string, bytes: string) => {
    expect(hashes(join(path, "messages.db"), join(path, "messages.db-wal")), "the copy is the file and its log, byte for byte").toBe(bytes);
    expect(readdirSync(path).sort()).toEqual(["config.json", "messages.db", "messages.db-wal"]);
  };
  /** Lets this volume pass for one that clones, so the short child process is asked on every disk. */
  const volumeClones = () => replace(fs, "copyFileSync", (real, [from, to, mode]) => basename(String(from)) === RESCUE_MARKER ? real(from, to) : real(from, to, mode));

  it("as this volume does it", () => {
    const { dir, file, db, bytes } = data();
    const made = proven(db, file, () => { const made = rescueCopyOnce(dir); if (made.status === "copied") whole(made.path, bytes); return made; });
    expect(made.status).toBe("copied");
    expect(marker(dir).state).toBe("complete");
  });
  it("a clone by the child process: whole, and named a clone", () => {
    const { dir, file, db, bytes } = data();
    volumeClones();
    // what the child does on a volume that clones, as a plain copy by a child, so it runs on every disk
    replace(childProcess, "spawnSync", (real, [node, args, options]) => real(node, (args as string[]).map(arg => arg.replace(/,\d+\)$/, ",1)")), options));
    const made = proven(db, file, () => { const made = rescueCopyOnce(dir); if (made.status === "copied") whole(made.path, bytes); return made; });
    expect(made).toMatchObject({ status: "copied", method: expect.stringMatching(/^(clone|mixed)$/) });
    expect(marker(dir)).toMatchObject({ state: "complete" });
  });
  it.each(["cannot start", "ends with an error", "runs out of its time", "says yes and made nothing", "says yes and made a short file"])("a child process that %s: the bytes are copied, as on a volume that does not clone", how => {
    const { dir, file, db, bytes } = data();
    volumeClones();
    let asked = 0;
    replace(childProcess, "spawnSync", (real, args) => {
      if (!(args[1] as string[] | undefined)?.[1]?.includes("copyFileSync")) return real(...args);
      asked++;
      const to = (args[1] as string[]).at(-1)!;
      if (how === "ends with an error") return real(process.execPath, ["-e", `require("node:fs").writeFileSync(process.argv[1],"part"); process.exit(1)`, to], args[2]);
      if (how === "runs out of its time") return real(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { ...(args[2] as object), timeout: 300 });
      if (how === "cannot start") return real(join(dir, "no-such-program"), [], args[2]);
      if (how === "says yes and made a short file") writeFileSync(to, "part");
      return { status: 0, signal: null };
    });
    let made!: ReturnType<typeof rescueCopyOnce>;
    const again = proven(db, file, () => { const again = openedByPath(file, () => { made = rescueCopyOnce(dir); }); if (made.status === "copied") whole(made.path, bytes); return again; });
    expect(again, "the byte copy reads through the handle that is open, it opens no second one").toBe(0);
    expect(asked, "the child was asked, and not again for the same copy").toBe(1);
    expect(made).toMatchObject({ status: "copied", method: expect.not.stringMatching(/^clone$/) });
    expect(marker(dir).state).toBe("complete");
  });
  it("a database under a name that is none, a log open for writing, and files that cannot be listed: whole, with the locks", () => {
    const { dir, file, db } = data(), log = join(dir, "server.log"), fd = openSync(log, "a");
    try {
      fs.writeSync(fd, "a line\n");
      linkSync(file, join(dir, "notes.txt"));
      const first = proven(db, file, () => rescueCopyOnce(dir));
      expect(first.status).toBe("copied");
      if (first.status === "copied") {
        expect(readFileSync(join(first.path, "server.log"), "utf8")).toBe("a line\n");
        expect(hashes(join(first.path, "notes.txt"))).toBe(hashes(join(first.path, "messages.db")));
      }
    } finally { closeSync(fd); }
    fs.rmSync(join(dir, RESCUE_MARKER)); db.exec("DELETE FROM written");
    noList();
    const bytes = hashes(file), second = proven(db, file, () => { const made = rescueCopyOnce(dir); if (made.status === "copied") expect(hashes(join(made.path, "messages.db"))).toBe(bytes); return made; });
    expect(second.status).toBe("copied");
  });
  it("a disk that fills up under the copy: said to have failed, never thrown, never complete; the next one is whole", () => {
    const { dir, file, db } = data();
    replace(fs, "writeSync", (real, args) => { if (Buffer.isBuffer(args[1]) && args[1].length === 8 * 1024 * 1024) throw Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" }); return real(...args); });
    replace(fs, "copyFileSync", (_real, args) => { throw Object.assign(new Error("ENOTSUP"), { code: "ENOTSUP", path: args[0] }); });
    expect(proven(db, file, () => rescueCopyOnce(dir))).toMatchObject({ status: "skipped", reason: "copy-failed ENOSPC" });
    expect(marker(dir).state).toBe("copying");
    for (const back of undo.splice(0).reverse()) back();
    syncBuiltinESMExports();
    const bytes = hashes(file, `${file}-wal`), made = rescueCopyOnce(dir);
    expect(made.status).toBe("copied");
    if (made.status === "copied") whole(made.path, bytes);
    expect(existsSync(`${file}-wal`)).toBe(true);
  });
});
