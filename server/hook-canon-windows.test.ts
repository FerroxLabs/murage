import { afterEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { basename, dirname, join, win32 } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { dropCanon, ensureCanon, registerCanon, reparseTag, type CanonFile, type CanonOptions } from "./hook-canon.ts";
import { removeTempDir } from "./testing/cleanup.ts";

// A portable regression for the review's excluded Windows gate. The actual
// native cases below must run on Windows; injected tags do not qualify them.
it("T25 native Windows cases are selected by the Windows gate", () => {
  const rows = fs.readFileSync(new URL("../ci/gate-tests.txt", import.meta.url), "utf8").split(/\r?\n/);
  const row = rows.find(line => line.startsWith("server/hook-canon-windows.test.ts\t"));
  expect(row, "native T25 must be a blocking Windows gate").toBeDefined();
  expect(row!.split("\t")[1].split("+")).toContain("windows");
});

const bytes = Buffer.from("module.exports = 'canonical';\n");
const roots: string[] = [];
const system32 = (exe: string) => win32.join(process.env.SystemRoot ?? "C:\\Windows", "System32", exe);
function command(exe: string, args: string[]) {
  return execFileSync(system32(exe), args, { encoding: "utf8", timeout: 10000, windowsHide: true, shell: false });
}
function fixture() {
  const dir = fs.mkdtempSync(join(tmpdir(), "murage-t25-")); roots.push(dir);
  const root = join(dir, "native"); fs.mkdirSync(root);
  const path = join(root, "hook.cjs"); fs.writeFileSync(path, bytes);
  return { dir, root, path };
}
function canonical(path: string, root: string): CanonFile {
  return { path, root, bytes, sha256: createHash("sha256").update(bytes).digest("hex"), engine: "codex", kind: "script" };
}
/** Marks our own file with a private reparse tag through the system call a cloud program uses. No rights and no account are needed. */
function setReparseTag(path: string) {
  const script = `$ErrorActionPreference='Stop'
Add-Type -TypeDefinition @'
using System; using System.ComponentModel; using System.Runtime.InteropServices; using Microsoft.Win32.SafeHandles;
public static class T25Tag {
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)] static extern SafeFileHandle CreateFileW(string name, uint access, uint share, IntPtr security, uint how, uint flags, IntPtr template);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool DeviceIoControl(SafeFileHandle file, uint code, byte[] input, int size, IntPtr output, int outputSize, out int returned, IntPtr overlapped);
  public static void Set(string path) {
    using (var file = CreateFileW(path, 0x40000000, 0, IntPtr.Zero, 3, 0x02200000, IntPtr.Zero)) {
      if (file.IsInvalid) throw new Win32Exception();
      var data = new byte[28]; BitConverter.GetBytes(0x00000C0D).CopyTo(data, 0); BitConverter.GetBytes((ushort)4).CopyTo(data, 4);
      new Guid("6d0f3a0e-51c8-4a5e-9d55-0b7a1f0c2e11").ToByteArray().CopyTo(data, 8);
      int returned; if (!DeviceIoControl(file, 0x000900A4, data, data.Length, IntPtr.Zero, 0, out returned, IntPtr.Zero)) throw new Win32Exception();
    }
  }
}
'@
[T25Tag]::Set($env:T25_FILE)`;
  execFileSync(system32("WindowsPowerShell\\v1.0\\powershell.exe"), ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")],
    { env: { ...process.env, T25_FILE: path }, timeout: 30_000, windowsHide: true, stdio: "pipe" });
}
function spies() {
  return { rename: vi.fn(fs.renameSync), open: vi.fn(fs.openSync), chmod: vi.fn(fs.fchmodSync), unlink: vi.fn(fs.unlinkSync) };
}
function unchanged(ops: ReturnType<typeof spies>) {
  expect(ops.rename).not.toHaveBeenCalled();
  expect(ops.open.mock.calls.filter(call => call[1] === "wx")).toHaveLength(0);
  expect(ops.chmod).not.toHaveBeenCalled(); expect(ops.unlink).not.toHaveBeenCalled();
}
function ensure(path: string, root: string, options: CanonOptions = {}) {
  const set = registerCanon([canonical(path, root)]);
  try { return ensureCanon(set, "V-C1", options); } finally { dropCanon(set); }
}
// Record the real utility output without substituting its classification.
const recordedExec: NonNullable<CanonOptions["exec"]> = (exe, args, options) => {
  try { const output = execFileSync(exe, args, options); console.info(JSON.stringify({ exe, args, output })); return output; }
  catch (error) {
    const e = error as { stdout?: string; stderr?: string; status?: number; code?: string };
    console.info(JSON.stringify({ exe, args, stdout: String(e.stdout ?? ""), stderr: String(e.stderr ?? ""), status: e.status, code: e.code }));
    throw error;
  }
};
afterEach(async () => { for (const dir of roots.splice(0)) await removeTempDir(dir); });

// GitHub's Windows account is an elevated administrator whose processes read past every access list. The two rows that need an ordinary
// user run there as the standard user of ci.yml (scripts/ci-windows-standard-user.ps1), and anywhere else whenever the account allows it.
const standardUserRun = process.env.MURAGE_TEST_STANDARD_USER_RT === "1";
const readsPastAcls = process.platform === "win32" && !standardUserRun
  && /^"?SeBackupPrivilege\b.*\bEnabled"?\s*$/m.test(execFileSync(system32("whoami.exe"), ["/priv", "/fo", "csv", "/nh"], { encoding: "utf8", windowsHide: true }));

describe.skipIf(process.platform !== "win32")("T25 native Windows (non-elevated)", () => {
  it.runIf(standardUserRun)("runs as a non-elevated user", () => {
    const groups = command("whoami.exe", ["/groups", "/fo", "csv", "/nh"]);
    expect(groups.includes("S-1-16-8192"), "medium integrity").toBe(true);
    expect(/S-1-16-(?:12288|16384)/.test(groups), "high or system integrity").toBe(false);
  });
  it("ordinary file and folder are clean and unchanged", () => {
    const { root, path } = fixture(); const before = fs.statSync(path); const ops = spies();
    expect(reparseTag(root, { exec: recordedExec })).toEqual({ state: "clean" });
    expect(reparseTag(path, { exec: recordedExec })).toEqual({ state: "clean" });
    expect(ensure(path, root, { ...ops, exec: recordedExec })).toEqual({ ok: true, restored: [] });
    unchanged(ops); expect(fs.statSync(path).ino).toBe(before.ino); expect(fs.readFileSync(path)).toEqual(bytes);
  });
  it("junction is moved aside and restored without changing its target", () => {
    const { dir, root } = fixture(); const outside = join(dir, "outside"); fs.mkdirSync(outside);
    const target = join(outside, "hook.cjs"); fs.writeFileSync(target, bytes);
    const before = fs.statSync(target); const scope = join(root, "scope"); fs.symlinkSync(outside, scope, "junction");
    expect(reparseTag(scope, { exec: recordedExec })).toMatchObject({ state: "link", tag: "0xa0000003" });
    expect(ensure(join(scope, "hook.cjs"), root, { exec: recordedExec })).toMatchObject({ ok: true });
    expect(fs.lstatSync(scope).isSymbolicLink()).toBe(false);
    expect(fs.readdirSync(outside)).toEqual(["hook.cjs"]); expect(fs.statSync(target).ino).toBe(before.ino);
    expect(fs.readFileSync(target)).toEqual(bytes);
    const moved = fs.readdirSync(root).find(name => name.startsWith(".murage-moved-scope-"));
    expect(moved).toBeDefined(); expect(fs.lstatSync(join(root, moved!)).isSymbolicLink()).toBe(true);
  });
  it("a cloud-style file whose program is gone is left alone, never rewritten, and is clean again without the mark", () => {
    // Windows itself refuses to look at a marked file when no program answers for the mark. What happens with a mark that can be read
    // (moved aside, put back) is covered in hook-canon.test.ts.
    const { root, path } = fixture(); const ops = spies();
    setReparseTag(path);
    expect(command("fsutil.exe", ["reparsepoint", "query", path])).toMatch(/0x0*c0d\b/i);
    expect(() => fs.lstatSync(path)).toThrow();
    expect(reparseTag(path, { exec: recordedExec })).toMatchObject({ state: "unknown" });
    expect(ensure(path, root, { ...ops, exec: recordedExec })).toMatchObject({ ok: false });
    unchanged(ops); expect(fs.readdirSync(root)).toEqual([basename(path)]);
    command("fsutil.exe", ["reparsepoint", "delete", path]);
    expect(reparseTag(path, { exec: recordedExec })).toEqual({ state: "clean" });
    expect(fs.readFileSync(path)).toEqual(bytes);
  });
  it("cloud non-junction reparse file is moved aside and restored", () => {
    const external = process.env.MURAGE_T25_CLOUD_FILE;
    const syncRoot = external ? undefined : fs.mkdtempSync(join(tmpdir(), "murage-t25-sync-"));
    const path = external ?? join(syncRoot!, "murage-t25-cloud-fixture", "murage-t25-cloud.cjs");
    const root = dirname(path);
    const script = fileURLToPath(new URL("./testing/cloud-file-placeholder.ps1", import.meta.url));
    const manage = (...args: string[]) => command("WindowsPowerShell\\v1.0\\powershell.exe", [
      "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", script, "-Root", syncRoot!, ...args,
    ]);
    let registered = false;
    const cloudTag = /^0x9000[0-9a-f]01a$/i;
    try {
      if (syncRoot) {
        roots.push(syncRoot);
        manage();
        registered = true;
      }
      expect(basename(path)).toBe("murage-t25-cloud.cjs");
      expect(basename(root)).toMatch(/^murage-t25-cloud-/);
      const before = fs.lstatSync(path, { bigint: true });
      expect(before.isSymbolicLink()).toBe(false);
      expect(before.ino).toBeGreaterThan(0n);
      const inspection = reparseTag(path, { exec: recordedExec });
      expect(inspection).toMatchObject({ state: "link", tag: cloudTag });
      expect(ensure(path, root, { exec: recordedExec })).toMatchObject({ ok: true, restored: [{ why: "link" }] });
      expect(reparseTag(path, { exec: recordedExec })).toEqual({ state: "clean" });
      expect(fs.readFileSync(path)).toEqual(bytes);
      const moved = fs.readdirSync(root).find(name => name.startsWith(".murage-moved-murage-t25-cloud.cjs-"));
      expect(moved).toBeDefined();
      const movedPath = join(root, moved!);
      // Windows can change the Cloud Files tag variant when it renames a placeholder.
      expect(reparseTag(movedPath, { exec: recordedExec })).toMatchObject({ state: "link", tag: cloudTag });
      expect(fs.lstatSync(movedPath, { bigint: true }).ino).toBe(before.ino);
    } finally {
      if (registered) manage("-Unregister");
    }
  });
  it.skipIf(readsPastAcls)("ACL read-attributes denial is unknown and permits no repair mutation", () => {
    const { root, path } = fixture(); const ops = spies();
    fs.writeFileSync(path, "changed");
    const sid = /S-1-5-[0-9-]+/.exec(command("whoami.exe", ["/user", "/fo", "csv", "/nh"]))?.[0];
    expect(sid).toBeDefined();
    try {
      command("icacls.exe", [path, "/deny", `*${sid}:(RA,RD)`]);
      // Whoever may list a folder may also read the attributes of what is in it, so that right is denied too.
      command("icacls.exe", [root, "/deny", `*${sid}:(RD)`]);
      // lstat itself may be denied, so record the real utility result even
      // when reparseTag correctly stops before reaching its utility call.
      try { recordedExec(system32("fsutil.exe"), ["reparsepoint", "query", path],
        { encoding: "utf8", timeout: 5000, windowsHide: true, shell: false }); } catch { /* recorded above */ }
      expect(() => fs.readdirSync(root)).toThrow(/EACCES|EPERM/);
      expect(() => fs.readFileSync(path)).toThrow(/EACCES|EPERM/);
      expect(reparseTag(path, { exec: recordedExec })).toMatchObject({ state: "unknown" });
      expect(ensure(path, root, { ...ops, exec: recordedExec })).toMatchObject({ ok: false });
      unchanged(ops);
    } finally {
      command("icacls.exe", [root, "/remove:d", `*${sid}`]);
      command("icacls.exe", [path, "/remove:d", `*${sid}`]);
    }
    expect(fs.readFileSync(path, "utf8")).toBe("changed");
  });
  it.each([false, true])("timeout is unknown with zero mutation (changed %s)", changed => {
    const { root, path } = fixture(); if (changed) fs.writeFileSync(path, "changed");
    const exec = vi.fn(() => { throw Object.assign(new Error("timeout"), { code: "ETIMEDOUT" }); });
    const ops = spies();
    expect(reparseTag(path, { exec })).toMatchObject({ state: "unknown" });
    expect(ensure(path, root, { ...ops, exec })).toMatchObject({ ok: !changed }); unchanged(ops);
    expect(exec).toHaveBeenCalled();
  });
});
