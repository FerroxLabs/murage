// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// SR12w: on Windows a data-folder lock record that cannot be read kept Murage from starting for good. Every owner and every start here
// is its own Node process running the real lock module; the owners are killed, never released. On Windows nothing is replaced: real
// share-none files, real access rights, and the real engine-exclusion addon when it is built (pnpm build:engine-exclusion); without it
// only the drive type is supplied. Elsewhere the worker
// reports win32 and only Windows' two answers are supplied: a share-none file another live process holds (EBUSY) and the drive type.
import { execFileSync, spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, truncateSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { safeWipeSync } from "../server/testing/safe-wipe.mjs";

const WINDOWS = process.platform === "win32";
const REAL_ADDON = WINDOWS && existsSync(new URL(`../dist-native/engine-exclusion/win32-${process.arch}/engine-exclusion.node`, import.meta.url));
const MODULE = process.env.MURAGE_LEASE_MODULE_UNDER_TEST ?? new URL("./data-dir-lease.mjs", import.meta.url).href;
const WORKER = `
import fs from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import path from "node:path";
const [moduleUrl, dataDir, resources, drive] = process.argv.slice(1);
if (process.platform !== "win32") {
  Object.defineProperty(process, "platform", { value: "win32" });
  const EX = 0x10000000, open = fs.openSync;
  const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
  fs.openSync = (file, flags, ...rest) => {
    if (typeof flags === "number" && flags & EX) {
      fs.writeFileSync(path.join(resources, path.basename(file)), String(process.pid)); return open(file, flags & ~EX, ...rest);
    }
    if (/[.]alive-[0-9a-f-]{36}$/.test(String(file))) {
      let pid = 0; try { pid = Number(fs.readFileSync(path.join(resources, path.basename(file)), "utf8")); } catch {}
      if (pid && pid !== process.pid && alive(pid)) throw Object.assign(new Error("sharing violation"), { code: "EBUSY" });
    }
    return open(file, flags, ...rest);
  };
}
if (process.env.NO_HELD_FILE) {
  const open = fs.openSync;
  fs.openSync = (file, flags, ...rest) => {
    if (typeof flags === "number" && flags & 0x10000000) throw Object.assign(new Error("denied"), { code: "EPERM" });
    return open(file, flags, ...rest);
  };
}
if (drive) {
  fs.writeFileSync(path.join(resources, "engine-exclusion.node"), "");
  process.env.MURAGE_RESOURCES_PATH = resources;
  const Module = createRequire(path.join(resources, "x.cjs"))("node:module");
  Module._extensions[".node"] = module => { module.exports = { version: () => 11, driveInfo: () => ({ type: drive, format: "NTFS" }) }; };
}
if (process.env.HOLD_SET_ASIDE) {
  const rename = fs.renameSync;
  fs.renameSync = (from, to) => {
    const after = process.env.HOLD_SET_ASIDE === "after";
    if (after) rename(from, to);
    fs.writeFileSync(path.join(resources, "about-to-set-aside"), "");
    while (!fs.existsSync(path.join(resources, "go-on"))) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
    if (!after) rename(from, to);
  };
}
if (process.env.HOLD_LEASE_READ) {
  const open = fs.openSync, fstat = fs.fstatSync;
  let recordFd, stats = 0;
  fs.openSync = (file, ...args) => {
    const fd = open(file, ...args);
    if (file === process.env.HOLD_LEASE_READ) recordFd = fd;
    return fd;
  };
  fs.fstatSync = (fd, ...args) => {
    const stat = fstat(fd, ...args);
    if (fd === recordFd && ++stats === 2) {
      fs.writeFileSync(path.join(resources, "read-old-record"), "");
      while (!fs.existsSync(path.join(resources, "finish-read"))) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
    }
    return stat;
  };
}
if (process.env.REFUSE_RENAME) fs.renameSync = () => { throw Object.assign(new Error("denied"), { code: "EPERM" }); };
syncBuiltinESMExports();
const lease = await import(moduleUrl);
let owner, child;
const act = {
  acquire: () => { owner = lease.acquireDataDirLease(dataDir); },
  child: () => { child = lease.acquireDataDirLeaseForProcess(dataDir, { ...owner.utilityServerLeaseEnvironment() }); },
  release: () => { child?.release(); owner.release(); },
};
process.on("message", command => {
  try { act[command](); process.send({ ok: true }); } catch (error) { process.send({ ok: false, code: error?.code ?? String(error) }); }
});
process.send({ ready: true });
`;
const roots = [], workers = [];
afterEach(async () => {
  for (const murage of workers.splice(0)) await murage.kill();
  for (const root of roots.splice(0)) {
    // safeWipeSync refuses a folder whose lock record it cannot read, rightly; these are this test's own, and their owners are ended.
    for (const name of readdirSync(root)) if (name.startsWith(".murage-data-owner-")) unlinkSync(join(root, name));
    safeWipeSync(root);
  }
});

function installation() {
  const root = realpathSync.native(mkdtempSync(join(tmpdir().toLowerCase() === tmpdir() || WINDOWS ? tmpdir() : "/tmp", "lease-scratch-")));
  // The module folds the folder's case as Windows does; a case-sensitive test host needs a name that is already folded.
  const folded = root.toLowerCase();
  if (folded !== root && !WINDOWS) renameSync(root, folded);
  roots.push(folded);
  const data = join(folded, "data"), resources = join(folded, "resources");
  mkdirSync(data); mkdirSync(resources);
  writeFileSync(join(data, "messages.db"), "owner data");
  const locks = () => readdirSync(folded).filter(name => name.startsWith(".murage-data-owner-")).sort();
  return { root: folded, data, resources, locks,
    record: () => join(folded, locks().find(name => name.endsWith(".lease"))),
    childRecord: () => join(folded, locks().find(name => name.endsWith(".lease.child"))),
    copies: () => locks().filter(name => name.includes(".unreadable-")),
    snapshot: () => Object.fromEntries(locks().map(name => { try { return [name, readFileSync(join(folded, name), "utf8")]; } catch (error) { return [name, error.code]; } })) };
}
async function murage(at, { drive = REAL_ADDON ? "" : "Fixed", env = {} } = {}) {
  const proc = spawn(process.execPath, ["--input-type=module", "-e", WORKER, MODULE, at.data, at.resources, drive], { stdio: ["ignore", "ignore", "inherit", "ipc"], env: { ...process.env, ...env }, windowsHide: true });
  const closed = new Promise(resolve => proc.once("close", resolve));
  const next = () => new Promise((resolve, reject) => { proc.once("message", resolve); proc.once("error", reject); void closed.then(() => reject(new Error("the process ended"))); });
  const self = { pid: proc.pid, async say(command) { const answer = next(); proc.send(command); return answer; }, async kill() { proc.kill("SIGKILL"); await closed; } };
  workers.push(self);
  await next();
  return self;
}
/** An account with administrator rights (a test machine, never the ordinary way Murage runs) opens files whatever their rights say,
 * through its backup and restore privileges. Switch both off in this one worker, so that the rights count as they do for its owner. */
function countRights(pid) {
  if (!WINDOWS) return;
  execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", `$ErrorActionPreference='Stop'; Add-Type -TypeDefinition @'
using System; using System.Runtime.InteropServices;
public static class Rights {
  [StructLayout(LayoutKind.Sequential, Pack=1)] struct One { public int Count; public long Luid; public int Attributes; }
  [DllImport("advapi32.dll", SetLastError=true)] static extern bool OpenProcessToken(IntPtr process, uint access, out IntPtr token);
  [DllImport("advapi32.dll", SetLastError=true, CharSet=CharSet.Unicode)] static extern bool LookupPrivilegeValueW(string system, string name, out long luid);
  [DllImport("advapi32.dll", SetLastError=true)] static extern bool AdjustTokenPrivileges(IntPtr token, bool all, ref One one, int size, IntPtr old, IntPtr length);
  public static void Off(IntPtr process, string name) {
    IntPtr token; One one = new One { Count = 1 };
    if (!OpenProcessToken(process, 0x28, out token) || !LookupPrivilegeValueW(null, name, out one.Luid) || !AdjustTokenPrivileges(token, false, ref one, 0, IntPtr.Zero, IntPtr.Zero)) throw new System.ComponentModel.Win32Exception();
  }
}
'@
$worker=(Get-Process -Id ${pid}).Handle; [Rights]::Off($worker,'SeBackupPrivilege'); [Rights]::Off($worker,'SeRestorePrivilege')`], { windowsHide: true });
}
const ok = { ok: true };
async function killedOwner(at, withChild = false) {
  const owner = await murage(at);
  expect(await owner.say("acquire")).toEqual(ok);
  if (withChild) expect(await owner.say("child")).toEqual(ok);
  await owner.kill();
}
const user = () => userInfo().username;
const damage = {
  damaged: file => writeFileSync(file, "\0\0 not a lock record"),
  empty: file => truncateSync(file, 0),
  "without rights": file => WINDOWS ? execFileSync("icacls", [file, "/deny", `${user()}:(RD)`], { windowsHide: true }) : chmodSync(file, 0o200),
  ...(WINDOWS ? { "with an empty rights list": file => execFileSync("icacls", [file, "/inheritance:r"], { windowsHide: true }) } : {}),
};

describe(`a data-folder lock record Windows cannot read${REAL_ADDON ? " (real addon)" : ""}`, () => {
  for (const [name, spoil] of Object.entries(damage)) {
    it(`${name}: the last Murage is gone, so the record is kept as a copy and Murage starts`, async () => {
      const at = installation();
      await killedOwner(at);
      const record = at.record(); spoil(record);
      const bytes = name.startsWith("with") ? null : readFileSync(record);
      const next = await murage(at);
      if (!bytes) countRights(next.pid);
      expect(await next.say("acquire")).toEqual(ok);
      expect(JSON.parse(readFileSync(record, "utf8")).version).toBe(1);
      expect(at.copies()).toHaveLength(1);
      if (bytes) expect(readFileSync(join(at.root, at.copies()[0]))).toEqual(bytes);
      expect(readFileSync(join(at.data, "messages.db"), "utf8")).toBe("owner data");
      // The start that followed owns the folder like any other.
      expect(await (await murage(at)).say("acquire")).toEqual({ ok: false, code: "LEASE_BUSY" });
      expect(await next.say("release")).toEqual(ok);
      expect(await (await murage(at)).say("acquire")).toEqual(ok);
    });

    it(`${name}: another Murage is really running, so nothing is touched until it ends`, async () => {
      const at = installation();
      const running = await murage(at);
      expect(await running.say("acquire")).toEqual(ok);
      spoil(at.record());
      const before = at.snapshot();
      expect(await (await murage(at)).say("acquire")).toEqual({ ok: false, code: "LEASE_BUSY" });
      expect(at.snapshot()).toEqual(before);
      await running.kill();
      expect(await (await murage(at)).say("acquire")).toEqual(ok);
    });
  }

  it("the server's record is damaged: the next start and its server both start", async () => {
    const at = installation();
    await killedOwner(at, true);
    damage.damaged(at.childRecord());
    const next = await murage(at);
    expect(await next.say("acquire")).toEqual(ok);
    expect(await next.say("child")).toEqual(ok);
    expect(at.copies()).toHaveLength(1);
  });

  it("both records are damaged while the app and its server run: refused", async () => {
    const at = installation();
    const running = await murage(at);
    expect(await running.say("acquire")).toEqual(ok);
    expect(await running.say("child")).toEqual(ok);
    damage.damaged(at.childRecord()); damage.empty(at.record());
    const before = at.snapshot();
    expect(await (await murage(at)).say("acquire")).toEqual({ ok: false, code: "LEASE_BUSY" });
    expect(at.snapshot()).toEqual(before);
  });

  it("two starts at once: one owns the folder, the other stays out", async () => {
    const at = installation();
    await killedOwner(at);
    damage.damaged(at.record());
    const both = [await murage(at), await murage(at)];
    const answers = await Promise.all(both.map(one => one.say("acquire")));
    expect(answers.filter(answer => answer.ok)).toHaveLength(1);
    expect(["LEASE_BUSY", "LEASE_RECOVERY_BUSY"]).toContain(answers.find(answer => !answer.ok).code);
    expect(at.copies()).toHaveLength(1);
  });

  it("a start finishing its read after the old record is set aside sees the current lease", async () => {
    const at = installation();
    await killedOwner(at);
    damage.damaged(at.record());
    const reader = await murage(at, { env: { HOLD_LEASE_READ: at.record() } });
    const recovered = reader.say("acquire");
    try {
      await expect.poll(() => existsSync(join(at.resources, "read-old-record"))).toBe(true);
      const reaper = await murage(at, { env: { HOLD_SET_ASIDE: "after" } });
      const retired = reaper.say("acquire");
      let readerAnswer;
      try {
        await expect.poll(() => existsSync(join(at.resources, "about-to-set-aside"))).toBe(true);
        writeFileSync(join(at.resources, "finish-read"), "");
        readerAnswer = await recovered;
      } finally { writeFileSync(join(at.resources, "go-on"), ""); }
      const reaperAnswer = await retired;
      expect(readerAnswer).toEqual(ok);
      expect(reaperAnswer).toEqual({ ok: false, code: "LEASE_BUSY" });
      expect(at.copies()).toHaveLength(1);
      expect(readFileSync(join(at.data, "messages.db"), "utf8")).toBe("owner data");
    } finally { writeFileSync(join(at.resources, "finish-read"), ""); }
  });

  it("a start that comes while another one sets the record aside stays out", async () => {
    const at = installation();
    await killedOwner(at);
    damage.damaged(at.record());
    const first = await murage(at, { env: { HOLD_SET_ASIDE: "1" } });
    const answer = first.say("acquire");
    await expect.poll(() => existsSync(join(at.resources, "about-to-set-aside"))).toBe(true);
    const second = await (await murage(at)).say("acquire");
    writeFileSync(join(at.resources, "go-on"), "");
    expect(await answer).toEqual(ok);
    expect(second).toEqual({ ok: false, code: "LEASE_RECOVERY_BUSY" });
    expect(at.copies()).toHaveLength(1);
  });

  it("nothing proves the owner is gone: refused, and every file stays", async () => {
    const proofs = {
      "no held file": at => unlinkSync(join(at.root, at.locks().find(name => name.includes(".alive-")))),
      // As a version before this one left it.
      "a held file that names no record": at => truncateSync(join(at.root, at.locks().find(name => name.includes(".alive-"))), 0),
      // The held file is an earlier owner's: this record was written after it, by someone who left no held file.
      "an earlier owner's held file": at => { const file = at.record(); writeFileSync(`${file}.new`, "not a record"); unlinkSync(file); renameSync(`${file}.new`, file); },
    };
    for (const [name, take] of Object.entries(proofs)) {
      const at = installation();
      await killedOwner(at);
      damage.damaged(at.record()); take(at);
      const before = at.snapshot();
      expect(await (await murage(at)).say("acquire"), name).toEqual({ ok: false, code: "LEASE_INVALID" });
      expect(at.snapshot(), name).toEqual(before);
    }
  });

  it("Windows refuses to set the record aside: refused, and the record stays", async () => {
    const at = installation();
    await killedOwner(at);
    damage.damaged(at.record());
    const before = readFileSync(at.record());
    const refused = await murage(at, { env: { REFUSE_RENAME: "1" } });
    expect(await refused.say("acquire")).toEqual({ ok: false, code: "LEASE_INVALID" });
    expect(readFileSync(at.record())).toEqual(before);
    expect(at.copies()).toEqual([]);
    // Nothing of the proof is used up: once this one has quit, the next start can still set it aside.
    await refused.kill();
    expect(await (await murage(at)).say("acquire")).toEqual(ok);
  });

  it("the folder is on a network drive: refused, and every file stays", async () => {
    const at = installation();
    await killedOwner(at);
    damage.damaged(at.record());
    const before = at.snapshot();
    expect(await (await murage(at, { drive: "Network" })).say("acquire")).toEqual({ ok: false, code: "LEASE_INVALID" });
    expect(at.snapshot()).toEqual(before);
  });

  it("a running owner that could not make its held file is never taken for gone", async () => {
    const at = installation();
    await killedOwner(at);
    const leftovers = Object.entries(at.snapshot()).filter(([name]) => name.includes(".alive-") || name.includes(".identity-"));
    const running = await murage(at, { env: { NO_HELD_FILE: "1" } });
    expect(await running.say("acquire")).toEqual(ok);
    // What the owner before it left behind proves nothing about this one, whatever the file dates say.
    for (const [name, text] of leftovers) writeFileSync(join(at.root, name), text);
    expect(leftovers).toHaveLength(2);
    damage.damaged(at.record());
    expect(await (await murage(at)).say("acquire")).toEqual({ ok: false, code: "LEASE_INVALID" });
    expect(at.copies()).toEqual([]);
  });
});
