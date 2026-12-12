// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// Test-only preload: a Windows account without the symlink privilege (Developer Mode off) on any OS. Windows grants such an
// account a folder link (a junction) and refuses a FILE symlink with EPERM; this module makes node:fs in the process that
// imports it do the same, synced into every ES import of node:fs. Nothing else is replaced. On Windows the OS decides itself.
// Owner: q1026-delegfail (C03 witness, fuigo-delegation-handoff-api.test.ts).
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";

if (process.platform !== "win32") {
  const realSymlinkSync = fs.symlinkSync;
  // Windows grants such an account only a junction. A typeless or "file" symlink is refused whatever its target (Windows makes a
  // typeless link to a folder a "dir" symlink, which needs the privilege too). "dir" is allowed: product code asks for it only in
  // its non-Windows branch, where Windows itself would get a junction (no-limits-state.ts:26, skills.ts:781).
  fs.symlinkSync = (target, at, type) => {
    if (type !== "junction" && type !== "dir") {
      throw Object.assign(new Error(`EPERM: operation not permitted, symlink '${String(target)}' -> '${String(at)}'`), { code: "EPERM", errno: -1, syscall: "symlink" });
    }
    return realSymlinkSync(target, at, type);
  };
  syncBuiltinESMExports();
  process.stderr.write("REFUSE_FILE_SYMLINKS preload active\n");
}
