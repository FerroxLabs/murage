// Windows update recovery reads the process list without PowerShell (MISSING-1026 row 21, H224 class): the staged-setup check
// (windows-stage.mjs) asks the engine-exclusion addon for the processes, never a script host. Every child-process launcher is
// replaced before the updater modules load, so a PowerShell start on the real download path is seen, not just matched as text.
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const launches = [];
for (const name of ["exec", "execFile", "execFileSync", "execSync", "fork", "spawn", "spawnSync"]) {
  childProcess[name] = (command, ...rest) => {
    launches.push(`${name} ${command}`);
    const callback = rest.findLast(arg => typeof arg === "function");
    const error = Object.assign(new Error(`fixture: ${name} ${command} refused`), { code: "ENOENT" });
    if (callback) { setImmediate(() => callback(error, "", "")); return new EventEmitter(); }
    throw error;
  };
}
syncBuiltinESMExports();
const { createUpdaterCoordinator } = await import("./updater-coordinator.mjs");
const { windowsProcessOutput, windowsStageClear } = await import("./windows-stage.mjs");

const SETUP = "C:\\Users\\Public\\AppData\\Local\\murage-updater\\pending\\Murage-Setup.exe";
const dir = mkdtempSync(join(tmpdir(), "stage-native-"));
test.after(() => rmSync(dir, { recursive: true, force: true }));
let n = 0;
function record(lines) {
  const sub = join(dir, String(++n));
  mkdirSync(sub);
  const file = join(sub, "staged.pid");
  writeFileSync(file, lines.join("\n"));
  return file;
}
const addon = (rows) => ({ processes: () => rows });
const row = (pid, comm, exe) => ({ pid, ppid: 4, mine: true, start: 1, exe, argv: null, comm, seq: pid });
const OTHERS = [row(4, "System", null), row(900, "explorer.exe", "C:\\Windows\\explorer.exe"), row(901, "Murage.exe", "C:\\Users\\Public\\AppData\\Local\\Programs\\Murage\\Murage.exe")];

test("the download door checks a staged setup without starting any program (no PowerShell)", async () => {
  launches.length = 0;
  const file = record([SETUP, "4242", ""]);
  const updater = new EventEmitter();
  let downloads = 0;
  updater.logger = { warn() {}, error() {}, info() {} };
  updater.downloadUpdate = async () => { downloads++; return []; };
  const states = [];
  const coordinator = createUpdaterCoordinator(updater, patch => states.push(patch), { windowsStageFile: file });
  await coordinator.download().catch(() => {});
  assert.deepEqual(launches, [], "the staged-setup check started a program");
  // No addon here (Linux): the list is unreadable, so the stage stays in place and nothing downloads over it.
  // Windows with the addon built: the real list shows that setup is not running, so its stage goes and the download starts.
  const readable = await windowsProcessOutput().then(() => true, () => false);
  assert.equal(downloads, readable ? 1 : 0);
  assert.equal(existsSync(file), !readable);
});

test("the native list clears a stage whose setup has exited", async () => {
  launches.length = 0;
  const file = record([SETUP, "4242", ""]);
  assert.equal(await windowsStageClear(file, () => windowsProcessOutput(addon(OTHERS))), true);
  assert.equal(existsSync(file), false);
  assert.deepEqual(launches, []);
});

test("the native list keeps a stage while its setup runs (path in any case, pid, or name when the path is unreadable)", async () => {
  launches.length = 0;
  const cases = [
    [[SETUP, "4242", ""], [...OTHERS, row(5000, "Murage-Setup.exe", SETUP.toUpperCase())]],
    [[SETUP, "4242", ""], [...OTHERS, row(4242, "Murage-Setup.exe", null)]],
    [[SETUP], [...OTHERS, row(5001, "Murage-Setup.exe", null)]],
    [[SETUP], [...OTHERS, row(5002, "MURAGE-SETUP.EXE", "")]],
  ];
  for (const [lines, rows] of cases) {
    const file = record(lines);
    assert.equal(await windowsStageClear(file, () => windowsProcessOutput(addon(rows))), false, JSON.stringify(rows.at(-1)));
    assert.equal(existsSync(file), true);
  }
  assert.deepEqual(launches, []);
});

test("an unreadable native list keeps the stage", async () => {
  launches.length = 0;
  const unreadable = [null, {}, addon(null), addon([]), { processes: () => { throw new Error("EIO"); } }, addon([...OTHERS, row(77, null, null)])];
  for (const native of unreadable) {
    const file = record([SETUP, "4242", ""]);
    assert.equal(await windowsStageClear(file, () => windowsProcessOutput(native)), false);
    assert.equal(existsSync(file), true);
  }
  assert.deepEqual(launches, []);
});
