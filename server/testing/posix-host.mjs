// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// Lets a test of Mac- or Linux-only code run its real body on a Windows runner. Windows has no uid and reports files as 0o666, so that
// code's owner and mode checks refuse every fixture there before the behaviour under test starts. On a Windows host this answers those
// checks as a private home of one ordinary account does (uid 1000, 0o700); on a Mac or Linux host it changes nothing, and the real checks run.
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";

const UID = 1000;
export function simulatePosixAccountOnWindows() {
  if (process.platform !== "win32") return;
  process.getuid = process.geteuid = () => UID;
  process.getgid = process.getegid = () => UID;
  const owned = (stat) => {
    if (!stat) return stat;
    const big = typeof stat.mode === "bigint", number = (value) => (big ? BigInt(value) : value);
    stat.uid = number(UID); stat.gid = number(UID);
    stat.mode = (stat.mode & ~number(0o777)) | number(0o700);
    return stat;
  };
  for (const name of ["lstatSync", "statSync", "fstatSync"]) {
    const real = fs[name];
    fs[name] = (...args) => owned(real(...args));
  }
  syncBuiltinESMExports();
}
