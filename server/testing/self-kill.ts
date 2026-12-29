// SPDX-License-Identifier: AGPL-3.0-or-later
import type { ChildProcess } from "node:child_process";

// Only for a self-kill with a separate assertion proving the child reached the cut.
export const selfKillExit = process.platform === "win32"
  ? { code: 1, signal: null }
  : { code: null, signal: "SIGKILL" };

export function childExit(child: ChildProcess) {
  return { code: child.exitCode, signal: child.signalCode };
}
