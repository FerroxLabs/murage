// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// secret-scan: fixture (fake owner paths such as /Users/o/tmp, a comment-only marker; no test change)
//
// ENGINE-CHECK-FOLDER-1018: the set-up check runs in one private folder outside the owner's home, validated before every check.
// A temp root exercises the host filesystem. Simulated Windows ownership covers both elevation orders on every host.
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, win32 } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { removeTempDirSync } from "./testing/cleanup.ts";
import * as procs from "./procs.ts";
import * as exclusion from "./engine-exclusion.ts";
import { checkEngineReply, sddlWritersOutside, ENGINE_CHECK_FOLDER_FAILURE, engineCheckBasePath, engineCheckFolder, engineCheckHost, EngineCheckFolderError, isEngineCheckFolder, type EngineCheckFs } from "./engine-reply-check.ts";

const uid = typeof process.getuid === "function" ? process.getuid() : 1000;
const posixOnly = process.platform === "win32" ? describe.skip : describe;
const posixIt = process.platform === "win32" ? it.skip : it;
let scratch = "";
let root = "";
let home = "";
let dataDir = "";
const opts = (extra: Record<string, unknown> = {}) => ({ platform: "linux" as const, root, user: uid, home, dataDir, ...extra });
const baseOf = () => engineCheckBasePath("linux", uid, root);

beforeEach(() => {
  scratch = realpathSync(mkdtempSync(join(tmpdir(), "engchk-")));
  root = join(scratch, "sys-tmp"); home = join(scratch, "home"); dataDir = join(home, ".murage");
  for (const dir of [root, home, dataDir]) mkdirSync(dir, { recursive: true });
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); removeTempDirSync(scratch); });

describe("Windows owner fixed probe", () => {
  const sid = "S-1-5-21-7";
  const success = () => ({ pid: 123, output: [], stdout: Buffer.from(`${sid}\r\n`), stderr: Buffer.alloc(0), status: 0, signal: null });
  const withModule = (fileOwnerSid?: (path: string) => string | null) =>
    vi.spyOn(exclusion, "loadExclusionAddon").mockReturnValue(fileOwnerSid ? { fileOwnerSid } as unknown as exclusion.ExclusionAddon : null);
  beforeEach(() => { withModule(); });

  it.each([[sid, sid], [null, null], ["PC\\x S-1-5-18", null]])("Murage's own module answers %j, and no program is started", (answer, owner) => {
    const asked = vi.fn(() => answer), run = vi.spyOn(procs, "execCliSync");
    withModule(asked);
    expect(engineCheckHost.owner("C:\\folder")).toBe(owner);
    expect(asked).toHaveBeenCalledExactlyOnceWith("C:\\folder");
    expect(run).not.toHaveBeenCalled();
  });

  it.each([
    "C:\\ProgramData\\Murage\\engine-check\\run",
    "C:\\owner's folder\\[literal]",
    'C:\\owner"; Write-Output INJECTED; #',
    "C:\\owner$(Write-Output INJECTED)`\nnext",
  ])("passes %j only through the environment, with fixed command text", (folder) => {
    vi.stubEnv("SystemRoot", "C:\\Windows");
    const run = vi.spyOn(procs, "execCliSync").mockReturnValue(success());
    expect(engineCheckHost.owner(folder)).toBe(sid);
    expect(run).toHaveBeenCalledExactlyOnceWith(
      "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command", "[System.IO.Directory]::GetAccessControl($env:MURAGE_CHECK_PATH).GetOwner([System.Security.Principal.SecurityIdentifier]).Value"],
      { windowsHide: true, timeout: 20_000, maxBuffer: 1024 * 1024, env: { ...process.env, MURAGE_CHECK_PATH: folder } },
    );
  });

  it.each([
    { status: 1 },
    { status: null },
    { error: Object.assign(new Error("timeout"), { code: "ETIMEDOUT" }) },
    { stdout: Buffer.from("not a SID") },
    { stdout: Buffer.from(`${sid}\nINJECTED`) },
  ])("refuses an unsuccessful or malformed owner probe: %j", (failure) => {
    vi.stubEnv("SystemRoot", "C:\\Windows");
    vi.spyOn(procs, "execCliSync").mockReturnValue({ ...success(), ...failure });
    expect(engineCheckHost.owner("C:\\folder")).toBeNull();
  });

  // PowerShell 7 puts its own module folders first in PSModulePath, and every program started from its window inherits that.
  it.runIf(process.platform === "win32")("without that module reads the owner when Murage was started from PowerShell 7", () => {
    const name = "Microsoft.PowerShell.Security", modules = join(scratch, "modules"), folder = join(scratch, "owned");
    mkdirSync(join(modules, name), { recursive: true });
    mkdirSync(folder);
    writeFileSync(join(modules, name, `${name}.psd1`),
      `@{ ModuleVersion='7.0.0.0'; CompatiblePSEditions=@('Core'); PowerShellVersion='7.0'; CmdletsToExport=@('Get-Acl','Set-Acl'); NestedModules='${name}.dll' }`);
    vi.stubEnv("PSModulePath", `${modules};${process.env.PSModulePath ?? ""}`);
    expect(engineCheckHost.owner(folder)).toMatch(/^S-1-5-\d/);
  }, 30_000);

  it("refuses an unpinned executable without launching a probe", () => {
    vi.stubEnv("SystemRoot", "relative");
    const run = vi.spyOn(procs, "execCliSync");
    expect(engineCheckHost.owner("C:\\folder")).toBeNull();
    expect(run).not.toHaveBeenCalled();
  });

  it("treats a thrown launch failure as unreadable ownership", () => {
    vi.stubEnv("SystemRoot", "C:\\Windows");
    vi.spyOn(procs, "execCliSync").mockImplementation(() => { throw new Error("launch failed"); });
    expect(engineCheckHost.owner("C:\\folder")).toBeNull();
  });
});

describe("where the check folder is", () => {
  it("is a fixed system path per platform and never follows TMPDIR or TEMP", () => {
    const saved = { TMPDIR: process.env.TMPDIR, TEMP: process.env.TEMP, TMP: process.env.TMP, SystemDrive: process.env.SystemDrive };
    try {
      process.env.TMPDIR = "/Users/o/tmp"; process.env.TEMP = "C:\\Users\\o\\AppData\\Local\\Temp"; process.env.TMP = process.env.TEMP; delete process.env.SystemDrive;
      expect(engineCheckBasePath("darwin", 501)).toBe("/private/tmp/murage-engine-check-501");
      expect(engineCheckBasePath("linux", 1000)).toBe("/tmp/murage-engine-check-1000");
      expect(engineCheckBasePath("win32", "S-1-5-21-7")).toBe("C:\\ProgramData\\Murage\\engine-check\\S-1-5-21-7");
    } finally {
      for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    }
  });
});

it("proves the native owner and private permissions on both new levels", async () => {
  vi.spyOn(engineCheckHost, "systemRoot").mockReturnValue(root);
  const checkReply = vi.fn(async (_signal: AbortSignal, _cwd?: string) => "ready");
  expect(await checkEngineReply({ instanceId: "native", checkReply })).toEqual({ result: "ready" });
  const run = checkReply.mock.calls[0]![1]!;
  for (const dir of [dirname(run), run]) {
    if (process.platform === "win32") {
      const sid = engineCheckHost.windowsUser()!.sid;
      expect(engineCheckHost.owner(dir)).toBe(sid);
      const acl = engineCheckHost.aclSddl(dir);
      // Windows writes its built-in Administrator (number 500) as LA
      expect(acl).toContain(`(A;OICI;FA;;;${sid.endsWith("-500") ? "LA" : sid})`);
      expect(acl).toContain("(A;OICI;FA;;;SY)");
      expect(sddlWritersOutside(acl, [sid, "S-1-5-18"], sid)).toEqual([]);
    } else {
      expect(lstatSync(dir).uid).toBe(uid);
      expect(lstatSync(dir).mode & 0o777).toBe(0o700);
    }
  }
});

posixOnly("the folder is prepared and proven before every check", () => {
  it("is created 0700, empty, canonical, and reused as it is", () => {
    const run = engineCheckFolder(opts());
    expect(run).toBe(join(realpathSync(baseOf()), "run"));
    expect(lstatSync(baseOf()).mode & 0o777).toBe(0o700);
    expect(lstatSync(run).mode & 0o777).toBe(0o700);
    expect(readdirSync(run)).toEqual([]);
    expect(engineCheckFolder(opts())).toBe(run);
  });

  it("refuses a base that is a link, and a run that is a link", () => {
    const elsewhere = join(scratch, "elsewhere"); mkdirSync(elsewhere, { mode: 0o700 });
    symlinkSync(elsewhere, baseOf(), "dir");
    expect(() => engineCheckFolder(opts())).toThrow(EngineCheckFolderError);
    expect(readdirSync(elsewhere)).toEqual([]);
  });
  it("refuses a run that is a link at any level", () => {
    mkdirSync(baseOf(), { mode: 0o700 });
    const elsewhere = join(scratch, "elsewhere"); mkdirSync(elsewhere, { mode: 0o700 });
    symlinkSync(elsewhere, join(baseOf(), "run"), "dir");
    expect(() => engineCheckFolder(opts())).toThrow(EngineCheckFolderError);
  });
  it("refuses a folder this user does not own", () => {
    expect(() => engineCheckFolder(opts())).not.toThrow();
    // the same folder under a different expected user: not owned by them
    const other = uid + 1;
    mkdirSync(engineCheckBasePath("linux", other, root), { mode: 0o700 });
    expect(() => engineCheckFolder(opts({ user: other }))).toThrow(EngineCheckFolderError);
  });
  it("refuses a folder inside the home folder or the data folder, as written or through a link", () => {
    expect(() => engineCheckFolder(opts({ home: root }))).toThrow(EngineCheckFolderError);
    expect(() => engineCheckFolder(opts({ dataDir: root }))).toThrow(EngineCheckFolderError);
    expect(() => engineCheckFolder(opts({ dataDir: baseOf() }))).toThrow(EngineCheckFolderError);
    const alias = join(scratch, "home-alias");
    symlinkSync(root, alias, "dir");
    expect(() => engineCheckFolder(opts({ home: alias }))).toThrow(EngineCheckFolderError);
    // and the real home next to it is fine
    expect(() => engineCheckFolder(opts())).not.toThrow();
  });
  it("refuses a run that is not empty, and any file beside run in the base", () => {
    const run = engineCheckFolder(opts());
    writeFileSync(join(run, "left-behind"), "x");
    expect(() => engineCheckFolder(opts())).toThrow(EngineCheckFolderError);
    expect(existsSync(join(run, "left-behind"))).toBe(true); // never deleted by Murage
    unlinkSync(join(run, "left-behind"));
    expect(() => engineCheckFolder(opts())).not.toThrow();
    writeFileSync(join(baseOf(), "stray"), "x");
    expect(() => engineCheckFolder(opts())).toThrow(EngineCheckFolderError);
  });
  it("refuses a base or run that is group- or world-writable", () => {
    const run = engineCheckFolder(opts());
    chmodSync(run, 0o770);
    expect(() => engineCheckFolder(opts())).toThrow(EngineCheckFolderError);
    chmodSync(run, 0o700); chmodSync(baseOf(), 0o757);
    expect(() => engineCheckFolder(opts())).toThrow(EngineCheckFolderError);
    chmodSync(baseOf(), 0o700);
    expect(() => engineCheckFolder(opts())).not.toThrow();
  });
  it("refuses when the system root is missing, rather than falling back to a home folder", () => {
    expect(() => engineCheckFolder(opts({ root: join(scratch, "no-such-root") }))).toThrow(EngineCheckFolderError);
    expect(existsSync(join(home, "engine-check")) || existsSync(join(dataDir, "engine-check"))).toBe(false);
  });
});

posixOnly("a refused folder launches nothing; a timed-out check leaves the folder", () => {
  it("answers with the private-folder line and never touches the engine", async () => {
    mkdirSync(baseOf(), { mode: 0o700 });
    writeFileSync(join(baseOf(), "stray"), "x");
    const checkReply = vi.fn(async () => "ready");
    const generateText = vi.fn(async () => "ready");
    const folderFor = () => engineCheckFolder(opts());
    expect(await checkEngineReply({ instanceId: "p1", checkReply }, undefined, folderFor)).toEqual({ result: "refused", line: ENGINE_CHECK_FOLDER_FAILURE });
    expect(await checkEngineReply({ instanceId: "p2", generateText }, undefined, folderFor)).toEqual({ result: "refused", line: "Murage could not prepare a private folder for this check." });
    expect(checkReply).not.toHaveBeenCalled();
    expect(generateText).not.toHaveBeenCalled();
  });
  it("hands the proven folder to the engine, and leaves it in place after a timeout so the next check still runs", async () => {
    const folderFor = () => engineCheckFolder(opts());
    const seen: string[] = [];
    const stuck = { instanceId: "t1", displayName: "Pi", generateText: (_p: string, _b?: string, cwd?: string) => { seen.push(cwd!); return new Promise<string>(() => {}); } };
    expect(await checkEngineReply(stuck, 20, folderFor)).toEqual({ result: "refused", line: "Pi did not answer in time. Try again." });
    const run = seen[0]!;
    expect(run).toBe(join(realpathSync(baseOf()), "run"));
    expect(existsSync(run)).toBe(true);
    const next = vi.fn(async (_signal: AbortSignal, _cwd?: string) => "ready");
    expect(await checkEngineReply({ instanceId: "t2", checkReply: next }, undefined, folderFor)).toEqual({ result: "ready" });
    expect(next.mock.calls[0]![1]).toBe(run);
  });
});

describe("isEngineCheckFolder", () => {
  posixIt("is true for run and below,false for the base, sibling prefixes, escapes and other folders", () => {
    const run = engineCheckFolder(opts());
    const base = realpathSync(baseOf());
    const o = { platform: "linux" as const, root, user: uid };
    expect(isEngineCheckFolder(run, o)).toBe(true);
    expect(isEngineCheckFolder(join(run, "sub", "deeper"), o)).toBe(true);
    expect(isEngineCheckFolder(base, o)).toBe(false);
    expect(isEngineCheckFolder(`${base}x`, o)).toBe(false);
    expect(isEngineCheckFolder(join(`${base}x`, "run"), o)).toBe(false);
    expect(isEngineCheckFolder(join(run, "..", ".."), o)).toBe(false);
    expect(isEngineCheckFolder(join(run, "..", "..", "elsewhere"), o)).toBe(false);
    expect(isEngineCheckFolder(root, o)).toBe(false);
    expect(isEngineCheckFolder(home, o)).toBe(false);
    expect(isEngineCheckFolder("", o)).toBe(false);
  });
  posixIt("sees through symlink aliases of the run folder", () => {
    const run = engineCheckFolder(opts());
    const base = realpathSync(baseOf());
    const o = { platform: "linux" as const, root, user: uid };
    const toRun = join(scratch, "to-run"); symlinkSync(run, toRun, "dir");
    const toBase = join(scratch, "to-base"); symlinkSync(base, toBase, "dir");
    expect(isEngineCheckFolder(toRun, o)).toBe(true);
    expect(isEngineCheckFolder(join(toRun, "sub"), o)).toBe(true);
    expect(isEngineCheckFolder(join(toBase, "run"), o)).toBe(true);
    expect(isEngineCheckFolder(toBase, o)).toBe(false);
  });
  it("answers on Windows spellings: drive letter case, slashes, and not another user or drive", () => {
    const o = { platform: "win32" as const, user: "S-1-5-21-1", realpath: (path: string) => path };
    const run = "C:\\ProgramData\\Murage\\engine-check\\S-1-5-21-1\\run";
    expect(isEngineCheckFolder(run, o)).toBe(true);
    expect(isEngineCheckFolder(`${run}\\sub`, o)).toBe(true);
    const sibling = win32.dirname(run) + "-private";
    expect(isEngineCheckFolder(win32.join(sibling, "run", "sub"), o)).toBe(true);
    expect(isEngineCheckFolder(sibling, o)).toBe(false);
    expect(isEngineCheckFolder(win32.join(sibling + "x", "run"), o)).toBe(false);
    expect(isEngineCheckFolder("C:/ProgramData/Murage/engine-check/S-1-5-21-1/run", o)).toBe(true);
    expect(isEngineCheckFolder("c:\\programdata\\murage\\engine-check\\s-1-5-21-1\\run\\x", o)).toBe(true);
    expect(isEngineCheckFolder("C:\\ProgramData\\Murage\\engine-check\\S-1-5-21-1", o)).toBe(false);
    expect(isEngineCheckFolder("C:\\ProgramData\\Murage\\engine-check\\S-1-5-21-1x\\run", o)).toBe(false);
    expect(isEngineCheckFolder(`${run}\\..\\..\\other`, o)).toBe(false);
    expect(isEngineCheckFolder("D:\\ProgramData\\Murage\\engine-check\\S-1-5-21-1\\run", o)).toBe(false);
    expect(isEngineCheckFolder("C:\\Users\\o\\AppData\\Local\\Temp\\run", o)).toBe(false);
  });
  it("is false when the user cannot be identified (no check folder could have been made)", () => {
    vi.spyOn(engineCheckHost, "windowsUser").mockReturnValue(null);
    expect(isEngineCheckFolder("C:\\ProgramData\\Murage\\engine-check\\S-1-5-21-1\\run", { platform: "win32" })).toBe(false);
  });
});

describe("Windows ACL reading (by SID, icacls /save)", () => {
  const USER = "S-1-12-1-1";
  const allowed = [USER, "S-1-5-18"];
  const saved = (dacl: string) => `C:\\ProgramData\\Murage\\engine-check\\${USER}\r\nD:${dacl}\r\n`;
  it("accepts an owner-and-SYSTEM-only DACL, SYSTEM written as SY or as its SID", () => {
    expect(sddlWritersOutside(saved(`PAI(A;OICI;FA;;;${USER})(A;OICI;FA;;;SY)`), allowed, USER)).toEqual([]);
    expect(sddlWritersOutside(saved(`AI(A;OICIID;FA;;;${USER})(A;OICIID;FA;;;S-1-5-18)`), allowed, USER)).toEqual([]);
  });
  it("knows the computer's built-in Administrator by the short name Windows writes, for that person only", () => {
    const computer = ["S-1-5", 21, 1, 2, 3].join("-"), admin = `${computer}-500`, other = `${computer}-1001`, acl = saved("PAI(A;OICI;FA;;;LA)(A;OICI;FA;;;SY)");
    expect(sddlWritersOutside(acl, [admin, "S-1-5-18"], admin)).toEqual([]);
    expect(sddlWritersOutside(acl, [other, "S-1-5-18"], other)).toContain("LA");
    expect(sddlWritersOutside(saved(`PAI(A;OICI;FA;;;${other})(A;OICI;FA;;;LA)`), [other, "S-1-5-18"], other)).toEqual(["LA"]);
  });
  it("treats every right beyond read as write, an unknown right too, and an entry it cannot read as outside", () => {
    for (const rights of ["FA", "FW", "GA", "GW", "SD", "WD", "WO", "DC", "ZZ", "FRFW", "0x1301bf", "0x2", "0x10000", "F"]) {
      expect(sddlWritersOutside(saved(`PAI(A;OICI;FA;;;${USER})(A;;${rights};;;S-1-12-1-77)`), allowed, USER), rights).toEqual(["S-1-12-1-77"]);
    }
    expect(sddlWritersOutside(saved(`PAI(A;OICI;FA;;;${USER})(A;OICI;FRFX;;;BU)(A;;GRGX;;;WD)(A;;0x1200a9;;;AU)(A;;RC;;;S-1-12-1-77)`), allowed, USER)).toEqual([]);
    expect(sddlWritersOutside(saved(`PAI(A;OICI;FA;;;${USER})(XA;;FA;;;WD;(x))`), allowed, USER)).not.toEqual([]);
    expect(sddlWritersOutside(saved(`PAI(A;OICI;FA;;;${USER})(OA;;FA;;;WD)`), allowed, USER)).not.toEqual([]);
  });
  it("fails closed on a null DACL, empty output and unrecognized output, and needs an entry for the current user", () => {
    for (const text of [null, "", "\n\n", "Successfully processed 1 files; Failed processing 0 files\n", "something unexpected\n", saved("NO_ACCESS_CONTROL")]) {
      expect(sddlWritersOutside(text, allowed, USER), JSON.stringify(text)).not.toEqual([]);
    }
    expect(sddlWritersOutside(saved("PAI(A;OICI;FA;;;SY)"), allowed, USER)).not.toEqual([]);
    expect(sddlWritersOutside(saved(`PAI(A;OICI;0x0;;;${USER})(A;OICI;FA;;;SY)`), allowed, USER)).not.toEqual([]);
    expect(sddlWritersOutside(saved(`PAI(D;OICI;FA;;;${USER})(A;OICI;FA;;;SY)`), allowed, USER)).not.toEqual([]);
    // a drive letter in the name line is never read as the DACL
    expect(sddlWritersOutside(`D:\\x\r\nD:PAI(A;OICI;FA;;;${USER})\r\n`, allowed, USER)).toEqual([]);
  });
  it("names anyone else granted write, and ignores read-only and deny entries", () => {
    expect(sddlWritersOutside(saved(`PAI(A;OICI;FA;;;${USER})(A;OICI;0x1200a9;;;BU)(A;OICI;0x1301bf;;;WD)(D;;FW;;;S-1-12-1-5)(A;OICIID;0x6;;;BA)`), allowed, USER)).toEqual(["WD", "BA"]);
  });
});

// ---- Windows preparation and reuse, on a fake file system and fake security calls ----
interface FakeEntry { kind: "dir" | "link"; target?: string; uid: number; mode: number }
function fakeWindowsFs(seed: Record<string, FakeEntry["kind"] | { link: string }>) {
  const key = (path: string) => win32.normalize(path).replace(/[\\/]+$/, "").toLowerCase();
  const names = new Map<string, string>();
  const entries = new Map<string, FakeEntry>();
  const put = (path: string, entry: FakeEntry) => { entries.set(key(path), entry); names.set(key(path), win32.basename(path)); };
  for (const [path, what] of Object.entries(seed)) put(path, typeof what === "string" ? { kind: what, uid: 0, mode: 0o777 } : { kind: "link", target: what.link, uid: 0, mode: 0o777 });
  const mkdir = (path: string, mode: number) => { if (!entries.has(key(win32.dirname(path)))) throw new Error("ENOENT"); if (entries.has(key(path))) throw new Error("EEXIST"); put(path, { kind: "dir", uid: 0, mode }); };
  const fs: EngineCheckFs = {
    lstat: (path) => { const e = entries.get(key(path)); return e ? { isDirectory: () => e.kind === "dir", isSymbolicLink: () => e.kind === "link", uid: e.uid, mode: e.mode } : null; },
    mkdir,
    mkdirWindowsPrivate: vi.fn((path: string) => mkdir(path, 0o700)),
    chmod: () => undefined,
    readdir: (path) => [...entries.keys()].filter((k) => win32.dirname(k) === key(path) && k !== key(path)).map((k) => names.get(k)!),
    realpath: (path) => {
      let at = win32.parse(win32.normalize(path)).root;
      for (const part of win32.normalize(path).slice(at.length).split("\\").filter(Boolean)) {
        at = win32.join(at, part);
        const e = entries.get(key(at));
        if (!e) throw new Error("ENOENT");
        if (e.kind === "link") at = e.target!;
      }
      return at;
    },
  };
  return { fs, put, entries, key };
}

describe("Windows preparation and reuse (fake file system)", () => {
  const SID = "S-1-5-21-9";
  const ROOT = "C:\\ProgramData";
  const BASE = `${ROOT}\\Murage\\engine-check\\${SID}`;
  const RUN = `${BASE}\\run`;
  let owners: Record<string, string>;
  let acl: (dir: string) => string;
  let icacls: { mock: { calls: unknown[][] } };
  const goodAcl = (dir: string) => `${dir}\r\nD:PAI(A;OICI;FA;;;${SID})(A;OICI;FA;;;SY)\r\n`;
  beforeEach(() => {
    owners = {};
    acl = goodAcl;
    vi.spyOn(engineCheckHost, "windowsUser").mockReturnValue({ name: "PC\\owner", sid: SID });
    vi.spyOn(engineCheckHost, "owner").mockImplementation((dir: string) => owners[dir.toLowerCase()] ?? SID);
    icacls = vi.spyOn(engineCheckHost, "icacls").mockReturnValue("");
    vi.spyOn(engineCheckHost, "aclSddl").mockImplementation((dir: string) => acl(dir));
  });
  const win = (fs: EngineCheckFs, extra: Record<string, unknown> = {}) => ({ platform: "win32" as const, root: ROOT, user: SID, home: "C:\\Users\\owner", dataDir: "C:\\Users\\owner\\AppData\\Roaming\\Murage", fs, ...extra });

  const group = "S-1-5-32-544";
  const sibling = BASE + "-private";
  const freshRun = win32.join(sibling, "run");
  const check = (fs: EngineCheckFs, checkReply: (signal: AbortSignal, cwd?: string) => Promise<string>) =>
    checkEngineReply({ instanceId: "check", checkReply }, undefined, () => engineCheckFolder(win(fs)));

  it.each([
    ["elevated then ordinary", BASE, false],
    ["elevated run then ordinary", RUN, false],
    ["foreign world-writable base", BASE, true],
  ] as const)("reuses a private sibling after %s", async (_, foreign, writable) => {
    const { fs, entries, key } = fakeWindowsFs({ [ROOT]: "dir", [`${ROOT}\\Murage`]: "dir", [win32.dirname(BASE)]: "dir", [BASE]: "dir", [RUN]: "dir" });
    owners[key(foreign)] = writable ? "S-1-5-777" : group;
    if (writable) acl = dir => dir === foreign ? `D:P(A;;FA;;;${SID})(A;;FA;;;WD)` : goodAcl(dir);
    const original = entries.get(key(foreign));
    const called = vi.fn(async (_signal: AbortSignal, _cwd?: string) => "ready");
    for (let i = 0; i < 2; i++) {
      expect(await check(fs, called)).toEqual({ result: "ready" });
      expect(called.mock.calls[i]![1]).toBe(freshRun);
      expect(isEngineCheckFolder(freshRun, { ...win(fs), realpath: fs.realpath })).toBe(true);
      expect(entries.get(key(foreign))).toBe(original);
      expect(fs.readdir(win32.dirname(BASE))).toEqual([SID, SID + "-private"]);
    }
    expect(called).toHaveBeenCalledTimes(2);
    expect(icacls.mock.calls).toEqual([]);
    expect(fs.mkdirWindowsPrivate).toHaveBeenCalledTimes(2);
    expect(fs.mkdirWindowsPrivate).toHaveBeenCalledWith(sibling);
    expect(fs.mkdirWindowsPrivate).toHaveBeenCalledWith(freshRun);
    acl = dir => dir === freshRun ? `D:P(A;;FA;;;${SID})(A;;FA;;;WD)` : goodAcl(dir);
    expect(await check(fs, called)).toEqual({ result: "refused", line: ENGINE_CHECK_FOLDER_FAILURE });
    expect(called).toHaveBeenCalledTimes(2);
  });

  it.each(["elevated first", "ordinary then elevated"] as const)("creates user-owned levels when %s", async order => {
    const { fs, key } = fakeWindowsFs({ [ROOT]: "dir" });
    const mkdir = fs.mkdir;
    fs.mkdir = (dir, mode) => { mkdir(dir, mode); owners[key(dir)] = group; };
    if (order === "ordinary then elevated") {
      // A prior ordinary launch created the base but stopped before creating run.
      for (const dir of [`${ROOT}\\Murage`, win32.dirname(BASE), BASE]) mkdir(dir, 0o700);
    }
    const called = vi.fn(async (_signal: AbortSignal, _cwd?: string) => "ready");
    expect(await check(fs, called)).toEqual({ result: "ready" });
    expect(called.mock.calls[0]![1]).toBe(RUN);
    for (const dir of [BASE, RUN]) expect(engineCheckHost.owner(dir)).toBe(SID);
    expect(await check(fs, called)).toEqual({ result: "ready" });
    expect(called.mock.calls[1]![1]).toBe(RUN);
  });

  it.each([BASE, RUN, sibling, freshRun])("never launches through a junction at %s", async link => {
    const { fs } = fakeWindowsFs({ [ROOT]: "dir", [`${ROOT}\\Murage`]: "dir", [win32.dirname(BASE)]: "dir", [BASE]: "dir", [sibling]: "dir", [link]: { link: "C:\\Elsewhere" } });
    if (link === sibling || link === freshRun) owners[BASE.toLowerCase()] = group;
    const called = vi.fn(async () => "ready");
    expect(await check(fs, called)).toEqual({ result: "refused", line: ENGINE_CHECK_FOLDER_FAILURE });
    expect(called).not.toHaveBeenCalled();
    expect(engineCheckHost.owner).not.toHaveBeenCalledWith(link);
    expect(icacls.mock.calls).toEqual([]);
  });

  it("reuses a complete ordinary pair when elevated, but never a second foreign pair", async () => {
    const { fs, key } = fakeWindowsFs({ [ROOT]: "dir" });
    const generateText = vi.fn(async (_prompt: string, _bot?: string, _cwd?: string) => "ready");
    const launch = () => checkEngineReply({ instanceId: "text", generateText }, undefined, () => engineCheckFolder(win(fs)));
    expect(await launch()).toEqual({ result: "ready" });
    const mkdir = fs.mkdir;
    fs.mkdir = (dir, mode) => { mkdir(dir, mode); owners[key(dir)] = group; };
    expect(await launch()).toEqual({ result: "ready" });
    expect(generateText.mock.calls.map(call => call[2])).toEqual([RUN, RUN]);
    owners[key(BASE)] = group;
    expect(await launch()).toEqual({ result: "ready" });
    expect(generateText.mock.calls[2]![2]).toBe(freshRun);
    owners[key(freshRun)] = group;
    expect(await launch()).toEqual({ result: "refused", line: ENGINE_CHECK_FOLDER_FAILURE });
    expect(generateText).toHaveBeenCalledTimes(3);
    expect(fs.readdir(win32.dirname(BASE))).toEqual([SID, SID + "-private"]);
  });

  it("creates every level, puts an owner-only ACL on the base, and reuses the folder", () => {
    const { fs, entries, key } = fakeWindowsFs({ "C:\\ProgramData": "dir", "C:\\Users": "dir" });
    expect(engineCheckFolder(win(fs))).toBe(RUN);
    for (const level of [`${ROOT}\\Murage`, `${ROOT}\\Murage\\engine-check`, BASE, RUN]) expect(entries.get(key(level))?.kind).toBe("dir");
    expect(fs.mkdirWindowsPrivate).toHaveBeenCalledWith(BASE);
    expect(fs.mkdirWindowsPrivate).toHaveBeenCalledWith(RUN);
    expect(icacls.mock.calls).toEqual([]);
    expect(engineCheckFolder(win(fs))).toBe(RUN);
    expect(fs.mkdirWindowsPrivate).toHaveBeenCalledTimes(2);
  });
  it("refuses a link or junction at the Murage level and at the engine-check level, and launches nothing", async () => {
    for (const level of [`${ROOT}\\Murage`, `${ROOT}\\Murage\\engine-check`]) {
      const seed: Record<string, FakeEntry["kind"] | { link: string }> = { "C:\\ProgramData": "dir", "C:\\Elsewhere": "dir" };
      if (level.endsWith("engine-check")) seed[`${ROOT}\\Murage`] = "dir";
      seed[level] = { link: "C:\\Elsewhere" };
      const { fs } = fakeWindowsFs(seed);
      expect(() => engineCheckFolder(win(fs))).toThrow(EngineCheckFolderError);
      const checkReply = vi.fn(async () => "ready");
      expect(await checkEngineReply({ instanceId: `wl-${level}`, checkReply }, undefined, () => engineCheckFolder(win(fs)))).toEqual({ result: "refused", line: ENGINE_CHECK_FOLDER_FAILURE });
      expect(checkReply).not.toHaveBeenCalled();
    }
  });
  it("refuses a base or run that is a link", () => {
    for (const [base, run] of [[{ link: "C:\\Elsewhere" }, "dir"], ["dir", { link: "C:\\Elsewhere" }]] as const) {
      const { fs } = fakeWindowsFs({ "C:\\ProgramData": "dir", "C:\\Elsewhere": "dir", [`${ROOT}\\Murage`]: "dir", [`${ROOT}\\Murage\\engine-check`]: "dir", [BASE]: base, [RUN]: run });
      expect(() => engineCheckFolder(win(fs))).toThrow(EngineCheckFolderError);
    }
  });
  it("refuses a base or run owned by someone else, or whose owner cannot be read", () => {
    const { fs } = fakeWindowsFs({ "C:\\ProgramData": "dir" });
    expect(engineCheckFolder(win(fs))).toBe(RUN);
    owners[BASE.toLowerCase()] = "S-1-5-21-777";
    expect(() => engineCheckFolder(win(fs))).toThrow(EngineCheckFolderError);
    delete owners[BASE.toLowerCase()];
    owners[RUN.toLowerCase()] = "S-1-5-32-544";
    expect(() => engineCheckFolder(win(fs))).toThrow(EngineCheckFolderError);
    owners[RUN.toLowerCase()] = SID.toLowerCase();
    expect(() => engineCheckFolder(win(fs))).not.toThrow();
    vi.spyOn(engineCheckHost, "owner").mockReturnValue(null);
    expect(() => engineCheckFolder(win(fs))).toThrow(EngineCheckFolderError);
  });
  it("refuses when anyone but this user and SYSTEM may write, on the base or on run", async () => {
    const { fs } = fakeWindowsFs({ "C:\\ProgramData": "dir" });
    expect(engineCheckFolder(win(fs))).toBe(RUN);
    acl = (dir) => (dir === RUN ? `${dir}\r\nD:AI(A;OICIID;FA;;;${SID})(A;OICI;0x1301bf;;;WD)\r\n` : goodAcl(dir));
    expect(() => engineCheckFolder(win(fs))).toThrow(EngineCheckFolderError);
    acl = (dir) => (dir === BASE ? `${dir}\r\nD:PAI(A;OICI;FA;;;${SID})(A;OICI;0x6;;;BU)\r\n` : goodAcl(dir));
    expect(() => engineCheckFolder(win(fs))).toThrow(EngineCheckFolderError);
    for (const rights of ["0x100", "0x10", "0x110", "DC", "ZZ"]) {
      for (const target of [BASE, RUN]) {
        acl = (dir) => (dir === target ? `${dir}\r\nD:PAI(A;OICI;FA;;;${SID})(A;;${rights};;;S-1-12-1-501)\r\n` : goodAcl(dir));
        const checkReply = vi.fn(async () => "ready");
        const generateText = vi.fn(async () => "ready");
        const folderFor = () => engineCheckFolder(win(fs));
        expect(await checkEngineReply({ instanceId: `acl-a-${rights}-${target}`, checkReply }, undefined, folderFor)).toEqual({ result: "refused", line: ENGINE_CHECK_FOLDER_FAILURE });
        expect(await checkEngineReply({ instanceId: `acl-b-${rights}-${target}`, generateText }, undefined, folderFor)).toEqual({ result: "refused", line: ENGINE_CHECK_FOLDER_FAILURE });
        expect(checkReply).not.toHaveBeenCalled();
        expect(generateText).not.toHaveBeenCalled();
      }
    }
    acl = goodAcl;
    expect(() => engineCheckFolder(win(fs))).not.toThrow();
  });
  it("refuses a null DACL and empty or unrecognized ACL output, on base and run, through both reply paths", async () => {
    const { fs } = fakeWindowsFs({ "C:\\ProgramData": "dir" });
    expect(engineCheckFolder(win(fs))).toBe(RUN);
    const bad = [(dir: string) => `${dir}\r\nD:NO_ACCESS_CONTROL\r\n`, () => "", () => "\n", () => "Successfully processed 1 files; Failed processing 0 files\n", () => "unrecognized output"];
    for (const [i, listing] of bad.entries()) {
      for (const target of [BASE, RUN]) {
        acl = (dir) => (dir === target ? listing(dir) : goodAcl(dir));
        const checkReply = vi.fn(async () => "ready");
        const generateText = vi.fn(async () => "ready");
        const folderFor = () => engineCheckFolder(win(fs));
        expect(() => folderFor()).toThrow(EngineCheckFolderError);
        expect(await checkEngineReply({ instanceId: `null-a-${i}-${target}`, checkReply }, undefined, folderFor)).toEqual({ result: "refused", line: ENGINE_CHECK_FOLDER_FAILURE });
        expect(await checkEngineReply({ instanceId: `null-b-${i}-${target}`, generateText }, undefined, folderFor)).toEqual({ result: "refused", line: ENGINE_CHECK_FOLDER_FAILURE });
        expect(checkReply).not.toHaveBeenCalled();
        expect(generateText).not.toHaveBeenCalled();
      }
    }
    acl = goodAcl;
    expect(() => engineCheckFolder(win(fs))).not.toThrow();
  });
  it("refuses a non-empty run, a file beside run, a folder inside home, and a missing ProgramData", () => {
    const { fs, put } = fakeWindowsFs({ "C:\\ProgramData": "dir" });
    expect(engineCheckFolder(win(fs))).toBe(RUN);
    put(`${RUN}\\left`, { kind: "dir", uid: 0, mode: 0o700 });
    expect(() => engineCheckFolder(win(fs))).toThrow(EngineCheckFolderError);
    const second = fakeWindowsFs({ "C:\\ProgramData": "dir" });
    engineCheckFolder(win(second.fs));
    second.put(`${BASE}\\stray`, { kind: "dir", uid: 0, mode: 0o700 });
    expect(() => engineCheckFolder(win(second.fs))).toThrow(EngineCheckFolderError);
    const third = fakeWindowsFs({ "C:\\ProgramData": "dir" });
    expect(() => engineCheckFolder(win(third.fs, { home: `${ROOT}\\Murage` }))).toThrow(EngineCheckFolderError);
    expect(() => engineCheckFolder(win(fakeWindowsFs({}).fs))).toThrow(EngineCheckFolderError);
  });
  it("refuses when the Windows user cannot be identified", () => {
    vi.spyOn(engineCheckHost, "windowsUser").mockReturnValue(null);
    const { fs } = fakeWindowsFs({ "C:\\ProgramData": "dir" });
    expect(() => engineCheckFolder({ platform: "win32", root: ROOT, home: "C:\\Users\\o", dataDir: "C:\\Users\\o\\d", fs })).toThrow(EngineCheckFolderError);
  });
});

// SWEEP-1210 SP02: Settings > Engines > Check on a German Windows, and for a user name with non-ASCII letters. icacls prints
// localized account names in the console code page (SYSTEM is NT-AUTORITÄT\SYSTEM; "Jörg" read as UTF-8 is "J\uFFFDrg"), so a
// check that compares names refused every time. The ACL proof is by SID. Only icacls itself is replaced: a listing prints the
// recorded names, and `/save <file>` writes the DACL by SID as UTF-16LE with a BOM, as icacls does; the reader is the real one.
describe("SP02 the engine check folder on a non-English Windows and a non-ASCII user name", () => {
  const SID = "S-1-12-1-4242";
  const ROOT = "C:\\ProgramData";
  const BASE = `${ROOT}\\Murage\\engine-check\\${SID}`;
  const icaclsAnswering = (listed: string, system: string, dacl: (dir: string) => string) => (args: string[]) => {
    if (args[1] === "/save") { writeFileSync(args[2]!, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(`${args[0]}\r\n${dacl(args[0]!)}\r\n`, "utf16le")])); return ""; }
    if (args.length !== 1) return "";
    return `${args[0]} ${listed}:(OI)(CI)(F)\n ${" ".repeat(args[0]!.length)}${system}:(OI)(CI)(F)\n\n1 Dateien erfolgreich verarbeitet, bei 0 Dateien ist ein Verarbeitungsfehler aufgetreten.\n`;
  };
  it("reads the private grants with the empty PATH of the setup API", async () => {
    vi.stubEnv("PATH", "");
    vi.stubEnv("SystemRoot", "D:\\Windows");
    vi.spyOn(engineCheckHost, "windowsUser").mockReturnValue({ name: "owner", sid: SID });
    vi.spyOn(engineCheckHost, "owner").mockReturnValue(SID);
    const save = icaclsAnswering("", "", () => `D:PAI(A;OICI;FA;;;${SID})(A;OICI;FA;;;SY)`);
    const probe = vi.spyOn(childProcess, "execFileSync").mockImplementation((file, args) => {
      if (file !== "D:\\Windows\\System32\\icacls.exe" || !Array.isArray(args)) throw new Error("ENOENT");
      return save(args);
    });
    syncBuiltinESMExports();
    try {
      const run = win32.join(BASE, "run");
      const { fs } = fakeWindowsFs({ [ROOT]: "dir", [win32.join(ROOT, "Murage")]: "dir", [win32.dirname(BASE)]: "dir", [BASE]: "dir", [run]: "dir" });
      const checkReply = vi.fn(async () => "ready");
      const folderFor = () => engineCheckFolder({ platform: "win32", root: ROOT, home: "C:\\home", dataDir: "C:\\data", fs });
      expect(await checkEngineReply({ instanceId: "empty-path", checkReply }, undefined, folderFor)).toEqual({ result: "ready" });
      expect(probe).toHaveBeenCalledTimes(2);
      expect(checkReply).toHaveBeenCalledWith(expect.any(AbortSignal), run);
    } finally { probe.mockRestore(); syncBuiltinESMExports(); }
  });

  const cases = [
    { name: "German Windows", whoami: "PC\\Joerg", listed: "PC\\Joerg", system: "NT-AUTORIT\uFFFDT\\SYSTEM" },
    { name: "non-ASCII user name", whoami: "PC\\Jörg", listed: "PC\\J\uFFFDrg", system: "NT AUTHORITY\\SYSTEM" },
  ];
  for (const recorded of cases) {
    it(`${recorded.name}: the check runs`, async () => {
      vi.spyOn(engineCheckHost, "windowsUser").mockReturnValue({ name: recorded.whoami, sid: SID });
      vi.spyOn(engineCheckHost, "owner").mockReturnValue(SID);
      vi.spyOn(engineCheckHost, "icacls").mockImplementation(icaclsAnswering(recorded.listed, recorded.system,
        (dir) => (dir === BASE ? `D:PAI(A;OICI;FA;;;${SID})(A;OICI;FA;;;SY)` : `D:AI(A;OICIID;FA;;;${SID})(A;OICIID;FA;;;SY)`)));
      const { fs } = fakeWindowsFs({ "C:\\ProgramData": "dir", "C:\\Users": "dir" });
      const checkReply = vi.fn(async () => "ready");
      const folderFor = () => engineCheckFolder({ platform: "win32", root: ROOT, user: SID, home: "C:\\Users\\Public", dataDir: "C:\\Users\\Public\\AppData\\Roaming\\Murage", fs });
      expect(await checkEngineReply({ instanceId: `sp02-${recorded.name}`, checkReply }, undefined, folderFor)).toEqual({ result: "ready" });
      expect(checkReply).toHaveBeenCalledTimes(1);
    });
  }
  it("still refuses an outside writer there", async () => {
    vi.spyOn(engineCheckHost, "windowsUser").mockReturnValue({ name: "PC\\Jörg", sid: SID });
    vi.spyOn(engineCheckHost, "owner").mockReturnValue(SID);
    vi.spyOn(engineCheckHost, "icacls").mockImplementation(icaclsAnswering("PC\\J\uFFFDrg", "NT AUTHORITY\\SYSTEM", () => `D:PAI(A;OICI;FA;;;${SID})(A;OICI;FA;;;SY)(A;OICI;0x1301bf;;;WD)`));
    const { fs } = fakeWindowsFs({ "C:\\ProgramData": "dir" });
    const checkReply = vi.fn(async () => "ready");
    const folderFor = () => engineCheckFolder({ platform: "win32", root: ROOT, user: SID, home: "C:\\Users\\Public", dataDir: "C:\\Users\\Public\\AppData\\Roaming\\Murage", fs });
    expect(await checkEngineReply({ instanceId: "sp02-outside", checkReply }, undefined, folderFor)).toEqual({ result: "refused", line: ENGINE_CHECK_FOLDER_FAILURE });
    expect(checkReply).not.toHaveBeenCalled();
  });
});
