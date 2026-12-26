import { withHideInherit } from "../shared/win-hide-child-process.mjs";
// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// spawn() and execFile() for Electron's main process, for a child that can outlive it: on Linux the child gets its own
// stdio and nothing else. Chromium keeps the main process's ends of its helper sockets open without close-on-exec (its own
// launcher closes them in each child) and Node's spawn passes every such descriptor on. A child that lives on then holds
// them: when the main process dies, the server, page and helpers never see their connection close, keep running and keep
// the data folder. A bash closes the inherited descriptors and becomes the program, so the pid, the process group, the
// environment and the IPC channel stay the child's own. macOS needs nothing here: libuv starts children there with
// POSIX_SPAWN_CLOEXEC_DEFAULT. Windows hands on only handles marked inheritable, which nothing here can change.
import { execFile, spawn } from "node:child_process";
import { accessSync, constants } from "node:fs";
import path from "node:path";

// $1 is how many descriptors are the child's own stdio. bash, because dash cannot name a descriptor above 9.
const OWN_FDS_SCRIPT =
  `for fd in /proc/$$/fd/*; do n=\${fd##*/}; case "$n" in *[!0-9]*) ;; *) [ "$n" -lt "$1" ] || exec {n}>&- ;; esac; done; shift; exec -- "$@"`;

function runnable(file, env) {
  const places = file.includes("/") ? [file] : String(env.PATH ?? "").split(":").filter(Boolean).map(dir => path.join(dir, file));
  return places.find(place => { try { accessSync(place, constants.X_OK); return true; } catch { return false; } });
}

/** The command that starts `file` with only its own stdio. A program that cannot be started is left as it is, so the
 * caller sees the same error; so is every program where there is no bash. */
function ownFds(file, args, options) {
  if (process.platform !== "linux") return [file, args];
  const bash = ["/bin/bash", "/usr/bin/bash", "bash"].map(name => runnable(name, process.env)).find(Boolean);
  if (!bash || !runnable(file, options?.env ?? process.env)) return [file, args];
  const count = Array.isArray(options?.stdio) ? Math.max(3, options.stdio.length) : 3;
  return [bash, ["-p", "-c", OWN_FDS_SCRIPT, "murage-own-fds", String(count), file, ...args]];
}

export function spawnOwnFds(file, args, options) {
  const [command, words] = ownFds(file, args, options);
  return spawn(command, [...words], withHideInherit(options));
}

export function execFileOwnFds(file, args, options, callback) {
  const [command, words] = ownFds(file, args, options);
  return execFile(command, [...words], withHideInherit(options), callback);
}

/** electron-updater's own start of the updated AppImage (BaseUpdater.spawnLog), without this process's descriptors. */
export async function startUpdatedApp(file, args = [], env = process.env, stdio = "ignore") {
  const child = spawnOwnFds(file, args, { stdio, env, detached: true });
  child.on("error", () => {}); // a failed start must not crash the quitting app
  child.unref();
  return child.pid !== undefined;
}
