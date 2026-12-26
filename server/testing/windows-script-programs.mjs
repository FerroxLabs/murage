// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// A fixture's stand-in program (a fake browser engine, a fake screen driver) is an executable script, which Mac and Linux start by
// its path. Windows starts only a real .exe, so there the same launch runs the script under the program its first line names: this
// node, or Git for Windows' sh (a Murage that runs a Claude turn needs Git Bash). Everything else about the launch (arguments,
// environment, pipes, stop, exit code) stays what the app asked for. The scripts/control-murage.ts fixture server loads this file
// first; it changes nothing on Mac and Linux, and never touches a launch of a real program.
// A fixture Cloud home's proxy door is a named pipe on Windows (control-murage.ts), which has no file mode to set.
import childProcess from "node:child_process";
import fs, { closeSync, existsSync, openSync, readSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { dirname, join } from "node:path";

/** The first line's program of the script at `file`, or undefined when it is not one of this fixture's scripts. */
export function scriptProgram(file, env = process.env) {
  let fd;
  try { fd = openSync(file, "r"); } catch { return undefined; }
  let head;
  try { const bytes = Buffer.alloc(1024); head = bytes.toString("utf8", 0, readSync(fd, bytes)); } finally { closeSync(fd); }
  const named = /^#!([^\r\n]*)/.exec(head)?.[1].trim();
  if (named === process.execPath) return named;
  if (named !== "/bin/sh") return undefined;
  const bash = env.CLAUDE_CODE_GIT_BASH_PATH, bin = bash ? dirname(bash) : join(env.ProgramFiles ?? "C:\\Program Files", "Git", "bin");
  const shell = [join(bin, "..", "usr", "bin", "sh.exe"), join(bin, "sh.exe")].find(candidate => existsSync(candidate));
  if (!shell) throw new Error("Git for Windows' sh.exe was not found for a #!/bin/sh stand-in");
  return shell;
}

if (process.platform === "win32") {
  const prototype = childProcess.ChildProcess.prototype, start = prototype.spawn;
  prototype.spawn = function (options) {
    const program = typeof options?.file === "string" ? scriptProgram(options.file) : undefined;
    if (program) {
      options.args = [program, options.file, ...options.args.slice(1)];
      options.file = program;
    }
    return Reflect.apply(start, this, [options]);
  };
  const chmod = fs.chmodSync;
  fs.chmodSync = (path, mode) => { if (!String(path).startsWith("\\\\.\\pipe\\murage-verification-proxy-")) chmod(path, mode); };
  syncBuiltinESMExports();
}
