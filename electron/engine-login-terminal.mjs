import { withHideInherit } from "../shared/win-hide-child-process.mjs";
// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Opens a server recipe in a real terminal (1.0.14, ENGINE-SIGNIN-SIMPLE, Terminal fallback), for the engines whose sign-in
// needs one and for any engine whose browser did not open. Runs in Electron MAIN only. Takes a recipe from the local server,
// never text from a renderer. It runs the recipe's argv on the owner's own environment (userTerminalEnv), so a proxy works
// there, with only the recipe's account keys pinned on top. Each launcher keeps a supervisor pid so quitting ends the sign-in.
//   Mac      a generated .command in a private folder, which writes its own pid first. Terminal gives it the owner's
//            environment, so the file names the account keys alone. It holds no secret and is removed.
//   Windows  cmd's `start`, the same way terminal-launch.mjs opens a window: it gives the executable a console of its own with real
//            input and output, which a spawned child with ignored stdio never has. Quoted word by word, and any word cmd would read
//            refuses the launch. No PowerShell.
//   Linux    the first emulator from a fixed absolute list, else the plain "Finish in your terminal" line.
import { spawnOwnFds as spawn } from "./spawn-own-fds.mjs";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { posix, win32 } from "node:path";

import { systemRootOf, userTerminalEnv } from "./terminal-launch.mjs";

/** Fixed and absolute (G4). `wait` keeps an emulator that hands off to a server in the foreground, so its pid is the supervisor. */
export const LINUX_TERMINALS = Object.freeze([
  { file: "/usr/bin/x-terminal-emulator", args: ["-e"] },
  { file: "/usr/bin/gnome-terminal", args: ["--wait", "--"] },
  // Ptyxis, the only terminal Fedora Workstation ships (SP13); --standalone keeps it in the foreground as the supervisor.
  { file: "/usr/bin/ptyxis", args: ["--standalone", "--"] },
  { file: "/usr/bin/konsole", args: ["-e"] },
  { file: "/usr/bin/xfce4-terminal", args: ["--disable-server", "-x"] },
  { file: "/usr/bin/xterm", args: ["-e"] },
  // GNOME Console last: it can hand the window to a running Console and exit, ending the supervisor early. No
  // xdg-terminal-exec here for the same reason (it hands off by design); Open terminal, which keeps no supervisor, uses it.
  { file: "/usr/bin/kgx", args: ["--"] },
]);
const VALID_ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const shellQuote = (value) => `'${String(value).replaceAll("'", `'"'"'`)}'`;
const printable = (value) => typeof value === "string" && value.length > 0 && !/[\u0000\r\n]/.test(value);

const validArgv = (recipe) => Array.isArray(recipe?.argv) && recipe.argv.length > 0 && recipe.argv.every(printable);
/** The account keys as NAME=value words, or null when any would not be a single word. */
function accountWords(recipe) {
  const names = Object.keys(recipe?.accountEnv ?? {});
  // Set and empty is kept: Claude reads an empty secure store name as its default one.
  if (!names.every((name) => VALID_ENV_NAME.test(name) && (recipe.accountEnv[name] === "" || printable(recipe.accountEnv[name])))) return null;
  return names.map((name) => `${name}=${recipe.accountEnv[name]}`);
}

/** Names of the owner's terminal that would sign another account in than the one this engine's chats use. */
const dropped = (recipe) => (recipe?.accountUnset ?? []).filter((name) => VALID_ENV_NAME.test(name));

/** The owner's environment for a terminal, with the recipe's account keys on top. */
export function terminalEnv(recipe, env = process.env) {
  const drop = new Set(dropped(recipe).map((name) => name.toUpperCase()));
  return { ...Object.fromEntries(Object.entries(userTerminalEnv(env)).filter(([name]) => !drop.has(name.toUpperCase()))), ...(recipe?.accountEnv ?? {}) };
}

/** The generated .command, or null. Removes itself as its first act and writes its pid so main can end it on quit. */
export function macCommandFile(recipe, pidFile) {
  const words = accountWords(recipe);
  if (!words || !validArgv(recipe) || !printable(pidFile)) return null;
  return ["#!/bin/bash", `/bin/rm -f -- "$0"`, `echo $$ > ${shellQuote(pidFile)}`, `exec ${["/usr/bin/env", ...dropped(recipe).flatMap((name) => ["-u", name]), ...words, ...recipe.argv].map(shellQuote).join(" ")}`, ""].join("\n");
}

export function linuxTerminalLaunch(recipe, { exists = existsSync, env = process.env } = {}) {
  if (!validArgv(recipe) || !accountWords(recipe)) return null;
  // Each emulator at its fixed path, else in an absolute PATH folder (a distro or user install outside /usr/bin); never a relative one.
  const folders = String(env.PATH ?? "").split(":").filter((folder) => posix.isAbsolute(folder));
  const terminal = LINUX_TERMINALS.map((candidate) => ({ ...candidate, file: [candidate.file, ...folders.map((folder) => posix.join(folder, posix.basename(candidate.file)))].find((file) => exists(file)) }))
    .find((candidate) => candidate.file);
  if (!terminal) return null;
  return { file: terminal.file, args: [...terminal.args, ...recipe.argv], options: { env: terminalEnv(recipe, env), stdio: "ignore", detached: true } };
}

/** The cmd line that opens the recipe in its own console, or null when a word holds something cmd would read inside quotes. */
export function windowsConsoleLine(recipe) {
  if (!validArgv(recipe) || !accountWords(recipe) || recipe.argv.some((word) => /["%]/.test(word))) return null;
  return `/d /c start "Murage sign-in" /wait ${recipe.argv.map((word) => `"${word}"`).join(" ")}`;
}

const BROWSER = /^(?:(?:google-)?chrome(?:-stable|-beta|-unstable)?|chromium(?:-browser)?|msedge|microsoft-?edge(?:-stable|-beta|-dev)?|edge|brave(?:-browser)?|vivaldi|opera|firefox(?:-bin|-esr)?|librewolf|waterfox|iexplore|zen|thorium|floorp|palemoon|epiphany|konqueror|falkon|browser|arc)(?:\.exe)?$/i;
const OPENER = /^(?:xdg-open|gio(?:-launch-desktop)?|gnome-open|kde-open5?|kfmclient|exo-open|sensible-browser|x-www-browser|www-browser|wslview|(?:rundll32|explorer)\.exe)$/i;
// The OS reports the running image in exe. A script named like a browser still runs under its interpreter.
const isBrowser = (row) => row.exe && BROWSER.test(win32.basename(row.exe));
/** Linux: the state and session of a process, or null once it is gone. The sign-in leads a session of its own. */
function linuxStat(pid) {
  let text;
  try { text = readFileSync(`/proc/${pid}/stat`, "utf8"); } catch { return null; }
  const [state, , , session] = text.slice(text.lastIndexOf(")") + 2).split(" ");
  return { state, session: Number(session) };
}

/** Ends everything the sign-in started except the browser it opened and what that browser started. True only once all of it is seen gone. */
export async function stopLoginChild(child, recipe, native, platform) {
  if (!child.pid || child.exitCode != null || child.signalCode != null) return false;
  const windows = platform === "win32";
  const opensPage = (row) => (row.exe && OPENER.test(win32.basename(row.exe))) || row.argv?.some((word) => /^https?:/i.test(word) && !recipe.argv.includes(word));
  try {
    const own = windows ? Number(native.processStart(child.pid)) / 1e7 : native.processes().find((row) => row.pid === child.pid)?.start;
    if (!(own > 0)) return false;
    // Windows keeps a parent's id after it exits, Linux does not: there the session still names what an ended launcher left behind.
    if (windows) child.kill("SIGTERM");
    const started = new Map([[child.pid, own]]);
    for (let elapsed = 0; ; elapsed += 50) {
      const rows = native.processes();
      let live = 0, unknown = false;
      const known = new Map(), end = [];
      for (let size = -1; size !== known.size;) {
        size = known.size;
        for (const row of rows) {
          if (row.pid === child.pid || known.has(row.pid)) continue;
          // An ended process runs nothing. On Linux that is only a zombie or a missing entry: its program goes before its sockets do.
          const stat = windows ? undefined : linuxStat(row.pid);
          if (windows ? row.exe === "" : !stat || stat.state === "Z") continue;
          const since = started.get(row.pid) === row.start ? row.start : started.get(row.ppid) ?? known.get(row.ppid)?.start ?? (stat?.session === child.pid ? own : undefined);
          if (since !== undefined && !(row.start > 0 && row.start < since)) known.set(row.pid, row);
        }
      }
      for (const row of known.values()) {
        let above = row;
        while (above && !isBrowser(above) && !opensPage(above)) above = known.get(above.ppid);
        // An unknown program opening a page may be a browser: it and what it started stay, but it cannot be called gone.
        if (above) { unknown ||= !isBrowser(above); continue; }
        if (row.exe === "") { live++; continue; } // Linux: on its way out, its sockets may still be open
        // Unreadable or another user's: it is neither ended nor called gone.
        if (!row.exe || row.mine !== true || !(row.start > 0) || !(row.pid > 1)) { unknown = true; continue; }
        started.set(row.pid, row.start);
        end.push(row);
      }
      for (const row of end) {
        live++;
        if (windows) {
          if (native.processPresence(row.pid) === "absent") { live--; continue; }
          const ticks = native.processStart(row.pid);
          // The creation time is checked again on the handle that ends it. Another start: the id is someone else's now.
          if (ticks && (Number(ticks) / 1e7 !== row.start || native.terminateIfStart(row.pid, ticks) === "mismatch")) live--;
        } else {
          try { process.kill(row.pid, "SIGKILL"); } catch (error) { if (error.code === "ESRCH") live--; }
        }
      }
      // It may have started one more worker since the list was read, so the list is read again.
      if (!windows && !child.killed) { child.kill("SIGTERM"); live++; }
      if (!live) return !unknown;
      if (elapsed >= STOP_WAIT_MS) return false;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  } finally {
    if (!child.killed) child.kill("SIGTERM");
  }
}

const MAC_PID_WAIT_MS = 30_000;
const STOP_WAIT_MS = 3_000;
const MAC_PID_POLL_MS = 500;

/**
 * Starts the recipe. `{ ok: true, supervisor }` where supervisor is { alive(): boolean, stop(): Promise<void> }, or
 * `{ ok: false, code: "no-terminal" | "failed" }`. A launch that failed never reports a window.
 */
export async function launchRecipeTerminal(recipe, { platform = process.platform, native, start = spawn, exists = existsSync, env = process.env, wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms)), kill = process.kill.bind(process), fs = { chmod, mkdtemp, readFile, rm, writeFile }, temp = tmpdir() } = {}) {
  const waitForSpawn = (child) => new Promise((resolve) => { child.once("spawn", () => resolve(true)); child.once("error", () => resolve(false)); });
  const pidAlive = (pid) => { try { kill(pid, 0); return true; } catch { return false; } };
  if (platform === "linux") {
    const launch = linuxTerminalLaunch(recipe, { exists, env });
    if (!launch) return { ok: false, code: "no-terminal" };
    let child;
    try { child = start(launch.file, [...launch.args], withHideInherit(launch.options)); } catch { return { ok: false, code: "failed" }; }
    if (!(await waitForSpawn(child))) return { ok: false, code: "failed" };
    let closed = false;
    child.once("exit", () => { closed = true; });
    child.unref?.();
    return { ok: true, supervisor: { alive: () => !closed, stop: async () => {
      if (closed) return;
      try { kill(-child.pid, "SIGTERM"); } catch { return; }
      for (let elapsed = 0; !closed && elapsed < STOP_WAIT_MS; elapsed += 100) await wait(100);
      if (!closed) {
        try { kill(-child.pid, "SIGKILL"); } catch { return; }
        for (let elapsed = 0; !closed && elapsed < 1000; elapsed += 100) await wait(100);
      }
    } } };
  }
  if (platform === "win32") {
    const line = windowsConsoleLine(recipe);
    if (!line) return { ok: false, code: "failed" };
    let child;
    // `/wait` keeps cmd alive for as long as the console, so its pid is the supervisor.
    try { child = start(win32.join(systemRootOf(env), "System32", "cmd.exe"), [line], withHideInherit({ env: terminalEnv(recipe, env), stdio: "ignore", windowsHide: true, windowsVerbatimArguments: true, shell: false })); } catch { return { ok: false, code: "failed" }; }
    if (!(await waitForSpawn(child))) return { ok: false, code: "failed" };
    let closed = false;
    child.once("exit", () => { closed = true; });
    child.unref?.();
    return { ok: true, supervisor: { alive: () => !closed, stop: async () => {
      if (closed) return;
      if (!await stopLoginChild(child, recipe, native, platform)) throw new Error("Unconfirmed sign-in stop");
      for (let elapsed = 0; !closed && elapsed < STOP_WAIT_MS; elapsed += 100) await wait(100);
      if (!closed) throw new Error("Unconfirmed sign-in stop");
    } } };
  }
  if (platform === "darwin") {
    let folder;
    try { folder = await fs.mkdtemp(posix.join(temp, "murage-engine-signin-")); await fs.chmod(folder, 0o700); }
    catch { return { ok: false, code: "failed" }; }
    const removeFolder = () => fs.rm(folder, { recursive: true, force: true }).catch(() => {});
    const file = posix.join(folder, "Sign in.command");
    const pidFile = posix.join(folder, "pid");
    const text = macCommandFile(recipe, pidFile);
    if (!text) { await removeFolder(); return { ok: false, code: "failed" }; }
    try { await fs.writeFile(file, text, { mode: 0o700 }); } catch { await removeFolder(); return { ok: false, code: "failed" }; }
    const opened = await new Promise((resolve) => {
      let child;
      try { child = start("/usr/bin/open", ["-a", "Terminal", file], { stdio: "ignore" }); } catch { resolve(false); return; }
      child.once("error", () => resolve(false));
      child.once("exit", (code) => resolve(code === 0));
    });
    if (!opened) { await removeFolder(); return { ok: false, code: "failed" }; }
    let pid = null;
    for (let waited = 0; waited < MAC_PID_WAIT_MS && pid === null; waited += MAC_PID_POLL_MS) {
      await wait(MAC_PID_POLL_MS);
      const read = await fs.readFile(pidFile, "utf8").catch(() => "");
      if (/^\d{1,9}\s*$/.test(read)) pid = Number.parseInt(read, 10);
    }
    await removeFolder();
    if (pid === null || pid < 2) return { ok: false, code: "failed" };
    // The script execs the sign-in, so this pid is the sign-in. Stopping waits for it to leave, so the next attempt finds its port free.
    return { ok: true, supervisor: { alive: () => pidAlive(pid), stop: async () => {
      try { kill(pid, "SIGTERM"); } catch { return; }
      for (let waited = 0; waited < STOP_WAIT_MS && pidAlive(pid); waited += MAC_PID_POLL_MS) await wait(MAC_PID_POLL_MS);
      if (pidAlive(pid)) { try { kill(pid, "SIGKILL"); } catch { /* gone */ } }
    } } };
  }
  return { ok: false, code: "no-terminal" };
}
