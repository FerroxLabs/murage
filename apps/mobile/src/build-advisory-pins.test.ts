// q1026-deps: the phone app's own build tools (@capacitor/cli, @ionic/utils-subprocess, glob) load no tar, cross-spawn
// or minimatch in a high/critical advisory range; the pnpm.overrides in package.json pin them (the root tree is
// scripts/build-advisory-pins.test.mjs). tar 8 is a major, so every @capacitor/cli call into tar (dist/util/template.js
// extractTemplate, dist/util/spm.js extractSPMPackageDirectory) is driven through the cap command that reaches it, and the
// tar that process really loaded is read back from its require cache.
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const HERE = fileURLToPath(new URL("..", import.meta.url));
const PNPM = join(HERE, "node_modules", ".pnpm");
const CAP = join(HERE, "node_modules", "@capacitor", "cli", "bin", "capacitor");

// [first affected, first fixed) per dependency, from the GitHub advisories (osv) on 2026-12-07.
const ADVISORIES: Record<string, [string, string][]> = {
  tar: [["0.0.0", "8.0.2"]],
  "cross-spawn": [["7.0.0", "7.1.1"]],
  minimatch: [["7.4.0", "11.0.8"]],
};
// The consumers the 1.0.25 deps sweep named in this lockfile; each must still be found, or the scan proves nothing.
const KNOWN = [["@capacitor/cli", "tar"], ["@ionic/utils-subprocess", "cross-spawn"], ["glob", "minimatch"]];

const nums = (v: string) => v.split("-")[0].split(".").map(Number);
const cmp = (a: string, b: string) => { const x = nums(a), y = nums(b); for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] - y[i]; return 0; };
const affected = (dep: string, version: string) => ADVISORIES[dep].some(([lo, fixed]) => cmp(version, lo) >= 0 && cmp(version, fixed) < 0);
// "@capacitor+cli@8.5.2" -> "@capacitor/cli"; "glob@13.0.6" -> "glob"
const consumerName = (dir: string) => dir.slice(0, dir.indexOf("@", 1)).replace("+", "/");

function resolvedVersion(consumerPkgJson: string, dep: string) {
  let p = dirname(createRequire(consumerPkgJson).resolve(dep));
  for (;;) {
    const pj = join(p, "package.json");
    if (existsSync(pj)) { const j = JSON.parse(readFileSync(pj, "utf8")); if (j.name === dep) return j.version as string; }
    const up = dirname(p); if (up === p) throw new Error(`no package.json for ${dep} above ${consumerPkgJson}`); p = up;
  }
}

function scan() {
  const rows: { consumer: string; dep: string; version: string }[] = [];
  for (const dir of readdirSync(PNPM)) {
    const nm = join(PNPM, dir, "node_modules");
    const consumer = consumerName(dir);
    const pj = join(nm, consumer, "package.json");
    if (!existsSync(pj)) continue;
    for (const dep of Object.keys(ADVISORIES)) {
      if (consumer !== dep && existsSync(join(nm, dep))) rows.push({ consumer, dep, version: resolvedVersion(pj, dep) });
    }
  }
  return rows;
}

// Preloaded into every node process of the command (pnpm, cap): on exit it writes the version of each tar it loaded.
const HOOK = `const fs = require("node:fs"), path = require("node:path");
process.on("exit", () => {
  const dirs = new Set(Object.keys(require.cache).map((k) => /^(.*[\\\\/]node_modules[\\\\/]tar)[\\\\/]/.exec(k)?.[1]).filter(Boolean));
  for (const d of dirs) fs.appendFileSync(process.env.ADVPIN_TAR_LOG, JSON.parse(fs.readFileSync(path.join(d, "package.json"), "utf8")).version + "\\n");
});
`;

let dirs: string[] = [];
afterEach(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); dirs = []; });

function project(copy: string[]) {
  const root = mkdtempSync(join(tmpdir(), "mm-advpin-"));
  dirs.push(root);
  for (const f of ["package.json", "capacitor.config.ts", ...copy]) cpSync(join(HERE, f), join(root, f), { recursive: true });
  symlinkSync(join(HERE, "node_modules"), join(root, "node_modules"), "dir");
  mkdirSync(join(root, "dist"));
  writeFileSync(join(root, "dist", "index.html"), "<!doctype html>\n");
  writeFileSync(join(root, "tar-hook.cjs"), HOOK);
  return root;
}

function run(root: string, args: string[]) {
  const log = join(root, "tar-loaded.txt");
  writeFileSync(log, "");
  const r = spawnSync(process.execPath, args, {
    cwd: root, encoding: "utf8", timeout: 90_000,
    env: { ...process.env, ADVPIN_TAR_LOG: log, NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ""} --require ${join(root, "tar-hook.cjs")}`.trim() },
  });
  return { ...r, tars: readFileSync(log, "utf8").split("\n").filter(Boolean) };
}

describe("phone app build-time advisory pins (q1026-deps)", () => {
  const rows = scan();

  it.each(KNOWN)("the scan still reaches %s -> %s", (consumer, dep) => {
    expect(rows.some((r) => r.consumer === consumer && r.dep === dep), `${consumer} no longer installed with ${dep}`).toBe(true);
  });

  it.each(Object.keys(ADVISORIES))("no installed consumer resolves an advisory %s", (dep) => {
    expect(rows.filter((r) => r.dep === dep && affected(dep, r.version)).map((r) => `${r.consumer} -> ${dep}@${r.version}`)).toEqual([]);
  });

  // [command, project files copied in, run before the command, files the extracted template must leave behind, removed]
  const CLI: [string, string[], string[][], string[], string[]][] = [
    // pnpm sync = scripts/sync-native.mjs: cap sync -> android/update.js:292 + ios/update.js:597 (removePluginsNativeFiles)
    ["scripts/sync-native.mjs", ["android", "ios", "scripts"], [],
      ["android/capacitor-cordova-android-plugins/build.gradle", "ios/capacitor-cordova-ios-plugins/CordovaPluginsResources.podspec"],
      ["android/capacitor-cordova-android-plugins/STALE", "ios/capacitor-cordova-ios-plugins/STALE"]],
    ["cap add android", [], [], ["android/app/build.gradle", "android/capacitor-cordova-android-plugins/build.gradle"], []], // android/add.js:14
    ["cap add ios", [], [], ["ios/App/CapApp-SPM/Package.swift", "ios/App/App.xcodeproj/project.pbxproj"], []], // ios/add.js:10
    ["cap add ios --packagemanager CocoaPods", [], [], ["ios/App/Podfile"], []], // ios/add.js:10, pods template
    // cap spm-migration-assistant -> util/spm.js:68 (a CocoaPods project; pod deintegrate after the extract may be missing)
    ["cap spm-migration-assistant", [], [["add", "ios", "--packagemanager", "CocoaPods"]], ["ios/App/CapApp-SPM/Package.swift", "ios/debug.xcconfig"], []],
  ];
  it.each(CLI)("%s extracts Capacitor's template with a tar outside the advisory range", (command, copy, before, made, removed) => {
    const root = project(copy);
    for (const f of removed) { mkdirSync(dirname(join(root, f)), { recursive: true }); writeFileSync(join(root, f), "stale\n"); }
    for (const args of before) expect(run(root, [CAP, ...args]).status).toBe(0);
    const [bin, ...args] = command.split(" ");
    const r = run(root, bin === "cap" ? [CAP, ...args] : [bin, ...args]);
    expect(made.filter((f) => !existsSync(join(root, f))), r.stdout + r.stderr).toEqual([]);
    if (!command.includes("spm-migration")) expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(removed.filter((f) => existsSync(join(root, f)))).toEqual([]);
    expect(r.tars.length, "the command loaded no tar").toBeGreaterThan(0);
    expect(r.tars.filter((v) => affected("tar", v))).toEqual([]);
  }, 120_000);
});
