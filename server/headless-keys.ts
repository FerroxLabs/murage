// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// H110b, the 1.0.26 part (DESIGN-H110B-1217.md). Headless and Docker installs have no desktop parent to hold the keys:
// they start with the keys in the server's environment (docker -e, a unit file) and keep saved keys in config.json.
// A command a bot runs is the same OS user, and the drivers' strips only keep the names out of the child's own
// environment. On Linux the boot's protectPasswordProcess (index.ts) makes the server non-dumpable (PR_SET_DUMPABLE 0),
// so the kernel refuses /proc/<server>/environ and /proc/<server>/mem to every process without CAP_SYS_PTRACE, the same
// user's included. Where that did not happen (not Linux, the addon would not load, a diagnostic flag kept it off) and for
// config.json, which stays readable by the same user until bots run as a separate user (1.0.27), the boot says so.
// Cloud homes (their supervisor) and the packaged desktop (keys over the parent port) are not here.

export interface HeadlessKeysDeps {
  platform: NodeJS.Platform;
  warn: (line: string) => void;
}

/** `headless` is false for a cloud home and for a server whose keys came over the desktop parent port; `processProtected`
 * is what protectPasswordProcess answered. */
export function guardHeadlessKeys(headless: boolean, processProtected: boolean, deps: HeadlessKeysDeps = { platform: process.platform, warn: line => console.warn(line) }): { environHidden: boolean } {
  if (!headless) return { environHidden: false };
  const environHidden = deps.platform === "linux" && processProtected;
  // Owner-facing log lines: wording sent to MAIN for Sean (DESIGN-H110B-1217.md, COPY).
  if (!environHidden) deps.warn("[keys] Commands your bots run can read the keys in this server's environment. Run bots under a separate user to keep them out.");
  deps.warn("[keys] Commands your bots run can read keys saved in this data folder (config.json). Run bots under a separate user to keep them out.");
  return { environHidden };
}
