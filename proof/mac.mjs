import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { hosted, zip } from "./files.mjs";

hosted();
const app = "/Applications/Murage.app", library = join(process.env.HOME, "Library");
export const exe = join(app, "Contents/MacOS/Murage"), data = join(library, "Application Support/Murage");
const cache = join(library, "Caches/murage-updater");
const cmd = (tool, ...args) => execFileSync(tool, args, { encoding: "utf8", timeout: 120_000, maxBuffer: 8 << 20 }).trim();
export function fresh() {
  // Squirrel relaunches without our switches. Use the same empty default locations on every launch.
  for (const dir of [app, data, cache, join(process.env.HOME, ".murage")])
    if (existsSync(dir)) throw new Error("A fresh runner is required");
}
export function install(files, version) {
  const stage = join(files, "install");
  mkdirSync(stage);
  cmd("ditto", "-x", "-k", join(files, `v${version}`, zip(version)), stage);
  fresh();
  cmd("mv", join(stage, "Murage.app"), app);
}
export function prepareFirstLaunch() {
  // Only after signature and Gatekeeper checks, remove quarantine from FROM if present.
  // This avoids a first-open prompt or translocation. The updater, TO and system policy stay untouched.
  if (cmd("xattr", app).split("\n").includes("com.apple.quarantine")) cmd("xattr", "-dr", "com.apple.quarantine", app);
  if (cmd("xattr", app).split("\n").includes("com.apple.quarantine")) throw new Error("quarantine remains");
}
export const version = () => cmd("plutil", "-extract", "CFBundleShortVersionString", "raw", "-o", "-", join(app, "Contents/Info.plist"));
export function facts(files, v) {
  if (version() !== v) throw new Error(`expected ${v}, installed ${version()}`);
  cmd("codesign", "--verify", "--deep", "--strict", app);
  cmd("spctl", "--assess", "--type", "execute", app);
  // Read the public ZIP's executable as data. Its code directory also seals the bundle metadata.
  const reference = join(files, `v${v}`, "reference");
  writeFileSync(reference, execFileSync("unzip", ["-p", join(files, `v${v}`, zip(v)), "Murage.app/Contents/MacOS/Murage"], { timeout: 60000, maxBuffer: 32 << 20 }), { mode: 0o600 });
  const info = spawnSync("codesign", ["-dvvv", reference], { encoding: "utf8", timeout: 30000 });
  const hash = info.stderr?.match(/^CDHash=([a-f0-9]{40})$/m)?.[1];
  if (info.status !== 0 || !hash || !/^TeamIdentifier=PX6SP9GPWJ$/m.test(info.stderr)) throw new Error("unexpected release signature");
  const requirement = `-R=identifier "com.murage.app" and cdhash H"${hash}"`;
  cmd("codesign", "--verify", requirement, app);
  return { version: v, hash, requirement, signature: "valid", assessment: "accepted" };
}
export function verifyProcess(pid, expected) {
  // A decimal PID asks codesign to validate the live process against the release, even without a debug port.
  cmd("codesign", "--verify", expected.requirement, String(pid));
  if (!processes().some(p => p.pid === pid && p.main)) throw new Error(`pid ${pid} is not the installed app`);
}
export function processes() {
  const rows = cmd("ps", "-axww", "-o", "pid=,ppid=,command=").split("\n").map(line => line.trim().match(/^(\d+)\s+(\d+)\s+(.+)$/));
  const ours = rows.filter(r => r?.[3].startsWith(app + "/Contents/"));
  const ids = new Set(ours.map(r => r[1]));
  return ours.map(([, pid, parent, line]) => ({
    pid: Number(pid), parent: Number(parent),
    main: !ids.has(parent) && (line === exe || line.startsWith(exe + " ")) && !/ --type=| --[\w-]*scan\b/.test(line)
  }));
}
export function quit(pid) {
  // Ask the exact running instance to terminate normally, without sending keystrokes.
  cmd("osascript", "-l", "JavaScript", "-e", `ObjC.import('AppKit'); if (!$.NSRunningApplication.runningApplicationWithProcessIdentifier(${pid}).terminate) throw Error("quit request failed")`);
}
export function downloaded() {
  const dir = join(cache, "pending");
  const files = existsSync(dir) ? readdirSync(dir).filter(n => n.endsWith(".zip")).map(n => join(dir, n)) : [];
  if (!files.length && existsSync(join(cache, "update.zip"))) files.push(join(cache, "update.zip"));
  if (files.length !== 1) throw new Error(`expected one downloaded ZIP, found ${files.length}`);
  return files[0];
}
export const desktop = file => cmd("screencapture", "-x", "-m", file);
