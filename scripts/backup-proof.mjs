// The nightly backup proof: one command on macOS, Windows and Linux.
//   node scripts/backup-proof.mjs [--minutes 30] [--table <file>]
// It ends with one line an owner can read. Every row is in the table file.
import { safeWipeSync } from "../server/testing/safe-wipe.mjs";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { nightly, RELEASES } from "../server/testing/backup-proof-plan.mjs";
import { ownerLine, tableOf } from "../server/testing/backup-proof-report.mjs";

// The commits 1.0.24 to 1.0.27 were released from.
const commits = { 24: "0b2ac81e519487352e4200c9a650bd47d6329b13", 25: "d352563cfbca72ad184584e4f97622e071c30883",
  26: "8a2a1c3b986b6105489aa93a3406da6cda7eae04", 27: "c4618ad4b8e08d819681d42350405989465fa922" };
const parts = ["package.json", "server", "electron", "shared", "src", "scripts", "native", "bot-library", "library", "skills", "skills-library", "brand", "public"];
const option = (name, standard) => process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] : standard;
const checkout = fileURLToPath(new URL("..", import.meta.url));
const minutes = Number(option("--minutes", "30"));
if (!(minutes > 1 && minutes <= 30)) throw Error("--minutes is 2 to 30");
// Leave time to stop the last rows, compare the disk and write the table.
const deadline = Date.now() + minutes * 60_000 - 60_000;
const place = fs.mkdtempSync(join(fs.realpathSync(tmpdir()), "backup-proof-run-"));
const table = resolve(option("--table", join(checkout, "..", "backup-proof-table.txt")));

/** Name, size and time of every file the proof could wrongly touch: the checkout, the owner's own Murage folders, the temp folder's top level. */
function disk() {
  const seen = new Map();
  const walk = (folder, deep) => {
    let entries;
    try { entries = fs.readdirSync(folder, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const file = join(folder, entry.name);
      if (file === place || file === table || entry.name === ".git") continue;
      if (entry.isDirectory()) {
        // Installed packages are only read. Their caches are where a test runner writes.
        if (entry.name === ".pnpm") continue;
        if (deep) walk(file, true); else if (/murage|backup-proof/i.test(entry.name)) { seen.set(file, "folder"); walk(file, true); }
      } else if (deep || /murage|backup-proof/i.test(entry.name)) {
        try { const stat = fs.lstatSync(file); seen.set(file, `${stat.size} ${stat.mtimeMs}`); } catch { /* gone meanwhile */ }
      }
    }
  };
  walk(checkout, true);
  // The app has reasons to use /tmp itself, also where the temp folder is another one.
  for (const folder of new Set([fs.realpathSync(tmpdir()), ...(process.platform === "win32" ? [] : [fs.realpathSync("/tmp")])])) walk(folder, false);
  const home = homedir(), roaming = process.env.APPDATA ?? join(home, "Library", "Application Support");
  for (const folder of [join(home, ".murage"), join(roaming, "Murage"), join(process.env.LOCALAPPDATA ?? join(home, ".config"), "Murage"), join(home, "Documents", "Murage")]) walk(folder, true);
  return seen;
}
const changes = (before, after) => [...new Set([...before.keys(), ...after.keys()])].filter(file => before.get(file) !== after.get(file)).sort()
  .map(file => `${!before.has(file) ? "new" : !after.has(file) ? "removed" : "changed"} ${file}`);

function releases() {
  const given = process.env.BACKUP_PROOF_RELEASES;
  if (given) return given;
  const root = join(place, "releases");
  for (const version of RELEASES) {
    const folder = join(root, version), pack = join(place, version + ".tar");
    fs.mkdirSync(folder, { recursive: true });
    const run = (command, args, cwd = checkout) => {
      const { status, stderr, error } = spawnSync(command, args, { cwd, windowsHide: true, encoding: "utf8" });
      if (status !== 0) throw Error(`NOT REACHED: the sources of 1.0.${version} are not here (${command}: ${String(stderr || error?.message).trim().split("\n")[0].slice(0, 200)}). Fetch the full history first.`);
    };
    run("git", ["archive", "--format=tar", "-o", pack, commits[version], ...parts]);
    // Relative: some tar programs on Windows read "C:" as the name of a computer.
    run("tar", ["-xf", `../../${version}.tar`], folder);
    fs.rmSync(pack);
    fs.symlinkSync(join(checkout, "node_modules"), join(folder, "node_modules"), "junction");
  }
  return root;
}

const cases = nightly(process.platform), results = join(place, "results.jsonl"), log = join(place, "log.txt");
fs.writeFileSync(results, "");
const before = disk();
let stopped = "", outside = [], failure, ended;
try {
  const owner = join(place, "home");
  fs.mkdirSync(owner);
  const env = { ...process.env, BACKUP_PROOF_CASES: JSON.stringify(cases), BACKUP_PROOF_RESULTS: results, BACKUP_PROOF_RELEASES: releases(),
    TMPDIR: place, TMP: place, TEMP: place, HOME: owner, USERPROFILE: owner, NODE_COMPILE_CACHE: join(place, "cache"), XDG_CACHE_HOME: join(place, "cache") };
  const out = fs.openSync(log, "w");
  const child = spawn(process.execPath, [join(checkout, "node_modules", "vitest", "vitest.mjs"), "run", "electron/backup-proof.test.mjs", "--reporter=verbose", "--no-cache", "--configLoader=runner",
    "--maxConcurrency=" + (process.platform === "win32" ? 1 : 4)], { cwd: checkout, env, windowsHide: true, detached: process.platform !== "win32", stdio: ["ignore", out, out] });
  const closed = new Promise(done => { child.once("close", done); child.once("error", done); });
  const timer = setTimeout(() => {
    stopped = `stopped after ${minutes} minutes`;
    // Only this run's own processes: its group, or on Windows the tree under its exact number.
    if (process.platform === "win32") spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true });
    else try { process.kill(-child.pid, "SIGKILL"); } catch { /* it ended by itself */ }
  }, Math.max(1000, deadline - Date.now()));
  ended = await closed;
  clearTimeout(timer);
  fs.closeSync(out);
} catch (error) { failure = error.message; }
const rows = fs.readFileSync(results, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line));
const said = fs.existsSync(log) ? fs.readFileSync(log, "utf8") : "";
// A red the rows do not carry: files a row left behind, a check after the last row, a runner that crashed.
if (!failure && !stopped && ended !== 0 && !rows.some(row => row.red || row.gaps?.length)) failure = `the test itself failed (${ended?.message ?? ended}), the table says how`;
try { safeWipeSync(place, { noLinks: true, maxRetries: 5, retryDelay: 200 }); } catch { /* listed below */ }
outside = changes(before, disk());
if (fs.existsSync(place)) outside.push("left " + place);
fs.writeFileSync(table, tableOf(cases, rows, { outside, failure, stopped, said }));
console.log("Table: " + table);
const { line, proven } = ownerLine(cases, rows, { outside, failure, stopped });
console.log(line);
process.exitCode = proven ? 0 : 1;
