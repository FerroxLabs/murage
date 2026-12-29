// Test-only (owner: q1026-backupbuild), loaded with --import by server/backup-run-1026.test.ts into the server and, through fork's
// execArgv, its backup process. A frozen backup drive at the fs layer: a stalled mount blocks every system call on its paths, so here a
// synchronous fs call on a path inside MURAGE_TEST_FROZEN_DRIVE blocks the calling thread, and an async one waits, for
// MURAGE_TEST_FROZEN_MS; then the real call runs. MURAGE_TEST_FROZEN_OPS=reads freezes only opening or reading a file there (the
// drive froze after the copy). Nothing of the backup code is replaced.
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { dirname, resolve, sep } from "node:path";

const dir = process.env.MURAGE_TEST_FROZEN_DRIVE ? resolve(process.env.MURAGE_TEST_FROZEN_DRIVE) : "";
const ms = Number(process.env.MURAGE_TEST_FROZEN_MS || 0), readsOnly = process.env.MURAGE_TEST_FROZEN_OPS === "reads";
const onDrive = p => (typeof p === "string" || p instanceof URL) && (s => s === dir || s.startsWith(dir + sep))(resolve(p instanceof URL ? p.pathname : p));
const isRead = (name, args) => /^readFile/.test(name)
  || (/^open(Sync)?$/.test(name) && (args[1] === undefined || args[1] === "r" || (typeof args[1] === "number" && (args[1] & 3) === 0)));
const frozen = (name, args) => onDrive(args[0]) && (!readsOnly || isRead(name, args));

if (dir && ms) {
  for (const name of Object.keys(fs)) {
    const f = fs[name];
    if (!name.endsWith("Sync") || typeof f !== "function") continue;
    fs[name] = Object.assign(function (...args) {
      if (frozen(name, args)) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
      return f.apply(this, args);
    }, f);
  }
  for (const name of Object.keys(fs.promises)) {
    const f = fs.promises[name];
    if (typeof f !== "function" || name === "constants") continue;
    fs.promises[name] = async function (...args) {
      if (frozen(name, args)) await new Promise(r => setTimeout(r, ms));
      return f.apply(this, args);
    };
  }
  syncBuiltinESMExports();
}

// MURAGE_TEST_RACE_DRIVE=<dir>: another install sharing the folder publishes its backup under the same name right after this run
// found the name free (the first free-name check of a dated file there gets ENOENT, then the other file appears).
// MURAGE_TEST_NO_LINKS=<dir>: link() there fails with MURAGE_TEST_LINK_CODE (default EPERM: a drive without hard links, exFAT/FAT).
const race = process.env.MURAGE_TEST_RACE_DRIVE ? resolve(process.env.MURAGE_TEST_RACE_DRIVE) : "";
const noLinks = process.env.MURAGE_TEST_NO_LINKS ? resolve(process.env.MURAGE_TEST_NO_LINKS) : "";
if (race || noLinks) {
  const inside = (d, p) => typeof p === "string" && (s => s.startsWith(d + sep))(resolve(p));
  const { access, link } = fs.promises; let raced = false;
  fs.promises.access = async function (p, ...rest) {
    try { return await access.call(this, p, ...rest); }
    catch (error) {
      if (race && !raced && error?.code === "ENOENT" && inside(race, p) && /^Murage backup .*\.age$/.test(p.slice(race.length + 1))) { raced = true; fs.writeFileSync(p, "other install's proven backup"); }
      throw error;
    }
  };
  fs.promises.link = async function (from, to) {
    const code = process.env.MURAGE_TEST_LINK_CODE || "EPERM";
    if (noLinks && inside(noLinks, to)) {
      // MURAGE_TEST_RACE_OWN=1: a file is already at the name with this run's id (from the partial's name) appended.
      const id = /\.murage-backup-([^.]+)\.partial$/.exec(String(from))?.[1];
      if (process.env.MURAGE_TEST_RACE_OWN === "1" && id) fs.writeFileSync(String(to).replace(/\.age$/, ` ${id}.age`), "other install's proven backup");
      throw Object.assign(new Error(`${code}: link`), { code });
    }
    return link.call(this, from, to);
  };
  // MURAGE_TEST_RACE_OWN=window: right before this run renames onto its run-id name, another writer with the same id tries to put its
  // file there with an exclusive create (the window a check-then-rename leaves open). Each attempt is listed in MURAGE_TEST_RACE_LOG.
  const { rename } = fs.promises;
  fs.promises.rename = async function (from, to) {
    if (noLinks && process.env.MURAGE_TEST_RACE_OWN === "window" && inside(noLinks, to) && / [0-9a-f]{8}\.age$/.test(String(to))) {
      let got = "planted";
      try { fs.writeFileSync(to, "other install's proven backup", { flag: "wx" }); } catch (error) { got = error?.code ?? "error"; }
      fs.appendFileSync(process.env.MURAGE_TEST_RACE_LOG, `${got} ${String(to).slice(noLinks.length + 1)}\n`);
    }
    return rename.call(this, from, to);
  };
  syncBuiltinESMExports();
}

// Fail once across the server and both workers. A proof check stats the name twice before the final recheck.
const failLook = process.env.MURAGE_TEST_PRUNE_LOOK;
if (failLook) {
  const { lstat } = fs.promises;
  const marker = dirname(failLook) + sep + "look-failed";
  let skip = Number(process.env.MURAGE_TEST_PRUNE_SKIP || 0);
  fs.promises.lstat = async function (p, ...rest) {
    if (p === failLook && skip-- <= 0 && !fs.existsSync(marker)) {
      fs.writeFileSync(marker, "");
      throw Object.assign(new Error("lstat"), { code: "EIO" });
    }
    return lstat.call(this, p, ...rest);
  };
  syncBuiltinESMExports();
}

// A drive with coarse file times permits a replacement to retain the exact timestamp.
if (process.env.MURAGE_TEST_FILE_TIME && process.argv.includes("--backup-run-child")) {
  const { open } = fs.promises;
  fs.promises.open = async function (p, flags, ...rest) {
    if (flags === "r" && String(p).endsWith(".partial")) fs.utimesSync(p, 0, Number(process.env.MURAGE_TEST_FILE_TIME));
    return open.call(this, p, flags, ...rest);
  };
  syncBuiltinESMExports();
}

// Another writer fills the reservation just before the worker looks. Only this look can fail, so rename would still succeed.
if (process.env.MURAGE_TEST_FILL_CLAIM && process.argv.includes("--backup-run-child")) {
  const { lstat } = fs.promises;
  fs.promises.lstat = async function (p, ...rest) {
    if (/ [0-9a-f]{8}\.age$/.test(p) && fs.statSync(p).size === 0) {
      fs.writeFileSync(p, "other file");
      if (process.env.MURAGE_TEST_FILL_CLAIM === "EIO") throw Object.assign(new Error("lstat"), { code: "EIO" });
    }
    return lstat.call(this, p, ...rest);
  };
  syncBuiltinESMExports();
}

// MURAGE_TEST_LATE_RENAME=<dir> (server and its prune process, never the backup process): the backup process of a dead server is still
// alive and its rename onto its run-id name lands right after the end's cleanup looked at that name (the finished archive arrives between
// a check and a removal).
// MURAGE_TEST_SWAP_AFTER_LOOK=<dir> (same processes): right after the cleanup looked at an empty run-id name there, the folder's path
// leads to another folder (<dir> renamed to <dir>.was, a new <dir>) holding a file of that name (SWAPPED_BYTES). Once.
const SWAPPED_BYTES = "another folder's file of that name\n".repeat(64);
const lateRename = process.env.MURAGE_TEST_LATE_RENAME ? resolve(process.env.MURAGE_TEST_LATE_RENAME) : "";
const swapDir = process.env.MURAGE_TEST_SWAP_AFTER_LOOK ? resolve(process.env.MURAGE_TEST_SWAP_AFTER_LOOK) : "";
if ((lateRename || swapDir) && !process.argv.includes("--backup-run-child")) {
  const runIdName = (d, p) => typeof p === "string" && resolve(p).startsWith(d + sep) && / [0-9a-f]{8}\.age$/.test(p);
  for (const name of ["stat", "lstat"]) {
    const look = fs.promises[name];
    fs.promises[name] = async function (p, ...rest) {
      const st = await look.call(this, p, ...rest);
      if (lateRename && runIdName(lateRename, p)) fs.writeFileSync(p, "finished archive");
      if (swapDir && runIdName(swapDir, p) && Number(st.size) === 0 && !fs.existsSync(`${swapDir}.was`)) {
        const file = resolve(p).slice(swapDir.length + 1);
        fs.renameSync(swapDir, `${swapDir}.was`); fs.mkdirSync(swapDir); fs.writeFileSync(`${swapDir}${sep}${file}`, SWAPPED_BYTES);
      }
      return st;
    };
  }
  syncBuiltinESMExports();
}

// MURAGE_TEST_KILL_LOST=1 (server only): the server's SIGKILL to its backup process does not end that process, as with a process stuck in
// a frozen drive's I/O, which outlives SIGKILL until the I/O returns (ASTRA :14981). The kill is sent nowhere; the process lives on.
if (process.env.MURAGE_TEST_KILL_LOST === "1" && !process.argv.includes("--backup-run-child")) {
  const { ChildProcess } = await import("node:child_process"), { kill } = ChildProcess.prototype;
  ChildProcess.prototype.kill = function (signal) {
    return signal === "SIGKILL" && this.spawnargs?.includes("--backup-run-child") ? true : kill.call(this, signal);
  };
}

// MURAGE_TEST_EXIT_FIRST=1 (server only): the server sees its backup process's exit before that process's last messages and the channel's
// close are read (what a loaded host does: both wait in the same poll): from its end message on, they are handed on 50 ms after the exit,
// the process's close after them (Node fires close only once the channel is closed, so never ahead of a message).
if (process.env.MURAGE_TEST_EXIT_FIRST === "1" && !process.argv.includes("--backup-run-child")) {
  const { ChildProcess } = await import("node:child_process"), { emit } = ChildProcess.prototype;
  ChildProcess.prototype.emit = function (event, ...args) {
    if (!this.spawnargs?.includes("--backup-run-child")) return emit.call(this, event, ...args);
    if (!this.exitFirst && event === "message" && args[0]?.type === "end") {
      let connected = this.connected;
      this.exitFirst = { held: [], exited: false };
      Object.defineProperty(this, "connected", { configurable: true, get: () => connected || this.exitFirst.held.some(([e]) => e === "disconnect"), set: v => { connected = v; } });
    }
    const x = this.exitFirst;
    if (!x) return emit.call(this, event, ...args);
    if (!x.flushed && (event === "message" || event === "disconnect" || event === "close")) { x.held.push([event, args]); return true; }
    if (event === "exit") { x.exited = true; const r = emit.call(this, event, ...args); setTimeout(() => { x.flushed = true; for (const [e, a] of x.held.splice(0)) emit.call(this, e, ...a); }, 50); return r; }
    return emit.call(this, event, ...args);
  };
}

// MURAGE_TEST_EXIT_STALL=<ms> (server and its backup process): the server sees the backup process's exit while the end message and the
// channel's close still wait unread in the channel's socket, and its thread is then busy for <ms> (a stalled host). The backup process
// asks before it sends its end; the server stops reading the channel and answers; the end, the close and the exit then happen for real.
// After the exit the server is held synchronously for <ms> in the check phase and reads the channel again: the end is read by the real
// poll phase, after the timers that came due during the stall. MURAGE_TEST_EXIT_LATE=1: the thread is never held; the channel is read
// again <ms> after the exit while timers and immediates run freely (the end's read completion queued behind other I/O, ASTRA :15244).
const stall = Number(process.env.MURAGE_TEST_EXIT_STALL || 0);
if (stall && process.argv.includes("--backup-run-child")) {
  const { send, disconnect } = process; let held = null;
  process.send = function (m, ...rest) {
    if (m?.type !== "end" || held) return send.call(this, m, ...rest);
    held = { m, rest, go: false, disconnect: false };
    process.once("message", () => { held.go = true; send.call(process, held.m, ...held.rest); if (held.disconnect) disconnect.call(process); });
    return send.call(this, { type: "test-exit-stall" });
  };
  process.disconnect = function () { if (held && !held.go) { held.disconnect = true; return; } return disconnect.call(this); };
} else if (stall) {
  const { ChildProcess } = await import("node:child_process"), { emit, spawn } = ChildProcess.prototype;
  const { Pipe } = process.binding("pipe_wrap"), { readStart } = Pipe.prototype; let opening = null;
  // The channel's own pipe (the one setupChannel starts reading while fork runs): the only way to leave bytes unread in its socket.
  Pipe.prototype.readStart = function () { if (opening && "pendingHandle" in this) opening.ipcPipe = this; return readStart.call(this); };
  ChildProcess.prototype.spawn = function (...args) { opening = this; try { return spawn.apply(this, args); } finally { opening = null; } };
  ChildProcess.prototype.emit = function (event, ...args) {
    if (!this.spawnargs?.includes("--backup-run-child") || !this.ipcPipe) return emit.call(this, event, ...args);
    if (event === "message" && args[0]?.type === "test-exit-stall") { this.ipcPipe.readStop(); this.stalled = true; this.send({ type: "test-go" }); return true; }
    const r = emit.call(this, event, ...args);
    if (event === "exit" && this.stalled && process.env.MURAGE_TEST_EXIT_LATE === "1") setTimeout(() => this.ipcPipe.readStart(), stall);
    else if (event === "exit" && this.stalled) setImmediate(() => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, stall); this.ipcPipe.readStart(); });
    return r;
  };
}

// The rows below act in the backup process only (fork passes this preload to it); the server is never changed.
const inChild = process.argv.includes("--backup-run-child");
// MURAGE_TEST_LATE_SCRATCH=<dir>: the backup process's removal of its whole scratch folder <dir> is slow: it waits until a next run's
// first database copy is in that folder (at most 10 s), then removes the folder (what a slow disk does to a late cleanup).
const late = process.env.MURAGE_TEST_LATE_SCRATCH ? resolve(process.env.MURAGE_TEST_LATE_SCRATCH) : "";
if (inChild && late) {
  const { rmSync, existsSync } = fs;
  fs.rmSync = function (p, opts) {
    if (typeof p === "string" && resolve(p) === late && opts?.recursive) {
      const until = Date.now() + 10_000;
      while (Date.now() < until && !existsSync(`${late}${sep}db-0.sqlite`)) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    }
    return rmSync.call(this, p, opts);
  };
  syncBuiltinESMExports();
}
// MURAGE_TEST_HEADER_FAULT=<file>: the backup process's first open of that file through fs fails once with EIO (a one-time read error); the
// failure is noted in MURAGE_TEST_HEADER_FAULT_LOG, so every later open, also in the next run's process, works.
const fault = process.env.MURAGE_TEST_HEADER_FAULT ? resolve(process.env.MURAGE_TEST_HEADER_FAULT) : "";
if (inChild && fault) {
  const { openSync } = fs, log = process.env.MURAGE_TEST_HEADER_FAULT_LOG;
  fs.openSync = function (p, ...rest) {
    if (typeof p === "string" && resolve(p) === fault && !fs.existsSync(log)) { fs.writeFileSync(log, "EIO\n"); throw Object.assign(new Error("EIO: i/o error, open"), { code: "EIO" }); }
    return openSync.call(this, p, ...rest);
  };
  syncBuiltinESMExports();
}
const { DatabaseSync, StatementSync } = inChild ? await import("node:sqlite") : {};
// MURAGE_TEST_BROKEN_SNAPSHOT=1: every database copy but the first (messages.db) comes out of VACUUM INTO without its database header.
if (inChild && process.env.MURAGE_TEST_BROKEN_SNAPSHOT === "1") {
  const { run } = StatementSync.prototype;
  StatementSync.prototype.run = function (...args) {
    const out = run.apply(this, args);
    if (this.sourceSQL === "VACUUM INTO ?" && !args[0].endsWith(`${sep}db-0.sqlite`)) {
      const fd = fs.openSync(args[0], "r+");
      try { fs.writeSync(fd, Buffer.alloc(16), 0, 16, 0); } finally { fs.closeSync(fd); }
    }
    return out;
  };
}
// MURAGE_TEST_GUNZIP_SPLIT=1: the proof's gunzip hands its output on in pieces cut 7 bytes into every 512-byte tar block, so every
// entry's first 16 bytes arrive split; MURAGE_TEST_QUICK_CHECK_DAMAGE=1: quick_check reports damage for every database it opens.
if (inChild && process.env.MURAGE_TEST_GUNZIP_SPLIT === "1") {
  const { Gunzip } = await import("node:zlib"), iterate = Gunzip.prototype[Symbol.asyncIterator];
  Gunzip.prototype[Symbol.asyncIterator] = async function* () {
    let pos = 0;
    for await (const chunk of iterate.call(this))
      for (let off = 0; off < chunk.length;) { const take = Math.min(chunk.length - off, 512 - (((pos - 7) % 512) + 512) % 512); yield chunk.subarray(off, off + take); off += take; pos += take; }
  };
}
if (inChild && process.env.MURAGE_TEST_QUICK_CHECK_DAMAGE === "1") {
  const { prepare } = DatabaseSync.prototype;
  DatabaseSync.prototype.prepare = function (sql) {
    return sql === "PRAGMA quick_check" ? { get: () => ({ quick_check: "*** in database main *** fixture damage" }) } : prepare.call(this, sql);
  };
}

// Pause the server after the first real package replacement and the backup fork just before it reads.
const fence = process.env.MURAGE_TEST_PACKAGE_RACE;
if (fence) {
  const wait = suffix => {
    const until = Date.now() + 30_000;
    while (!fs.existsSync(fence + suffix)) {
      if (Date.now() > until) throw Error("package race timed out at " + suffix);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
    }
  };
  if (inChild) {
    const send = process.send;
    let elapsed = 0;
    process.send = function (message, ...args) {
      if (message.type === "step" || message.type === "end") {
        fs.appendFileSync(fence + ".steps", (message.outcome ?? message.step) + "\n");
        if (message.step === process.env.MURAGE_TEST_PACKAGE_STEP) wait(".go");
        if (message.step === "package-import" && process.env.MURAGE_TEST_PACKAGE_DEADLINE === "1") {
          // Advance only this child's monotonic wait clock by the requested delays.
          const now = performance.now(), timeout = globalThis.setTimeout;
          performance.now = () => now + elapsed;
          globalThis.setTimeout = (fn, ms, ...args) => {
            if (ms > 0 && ms <= 1000) { elapsed += ms; return timeout(fn, 0, ...args); }
            return timeout(fn, ms, ...args);
          };
        }
        if (message.type === "end" || message.step === "copying") {
          fs.writeFileSync(fence + ".elapsed", String(elapsed));
          wait(".finish"); // let the server drain the real IPC pipe before disconnect
        }
      }
      return send.call(this, message, ...args);
    };
  } else {
    const rename = fs.renameSync;
    fs.renameSync = function (from, to) {
      rename(from, to);
      if (String(from).includes("bots.json.package-")) {
        fs.writeFileSync(fence + ".replaced", "");
        wait(".finish");
      }
    };
    syncBuiltinESMExports();
  }
}

// Keep the real IPC pipe full briefly, well below the watchdog's six seconds.
if (!inChild && process.env.MURAGE_TEST_BUSY_READER === "1") {
  const { ChildProcess } = await import("node:child_process");
  const { emit } = ChildProcess.prototype;
  ChildProcess.prototype.emit = function (event, ...args) {
    if (event === "message" && args[0]?.type === "step" && args[0].step === "listing")
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500);
    return emit.call(this, event, ...args);
  };
}
