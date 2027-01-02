// SPDX-License-Identifier: AGPL-3.0-or-later
// How a process that a Forget crash helper (forgetkill-1025-preload.mjs, forgetblank-1025-preload.mjs) stopped is seen by its parent.
/** The signal it died of. Windows has no signals: a process that kills itself there ends with exit code 1 and no signal, so its own POINT line
 *  (written just before) says it was the helper's kill. */
export function crashSignal(signal: NodeJS.Signals | null | undefined, code: number | null | undefined, out: string): NodeJS.Signals | null {
  if (process.platform === "win32" && !signal && code === 1 && /FORGET(KILL|BLANK)-POINT (before|after):\d+|FORGETSTART-STOPPED (saved|notebook)\b/.test(out)) return "SIGKILL";
  return signal ?? null;
}
