// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later

/** Murage's exit cleanups share ONE process "exit" listener. Each module adding its own (a dozen, several only once a turn of
 *  that engine ran, some again whenever their temp folder had gone) passed Node's limit of 10 and logged
 *  MaxListenersExceededWarning. A cleanup is kept once however often it is added; each runs even when an earlier one throws. */
const cleanups = new Set<() => void>();

export function atProcessExit(cleanup: () => void): void {
  if (cleanups.size === 0) process.once("exit", () => { for (const run of cleanups) { try { run(); } catch { /* exiting: nothing left to report to */ } } });
  cleanups.add(cleanup);
}
