// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// First import of installation-recovery.ts, so it is evaluated before the server modules. server/procs.ts says at load on Windows when its
// engine addon is missing; this command starts no engine and its stderr carries only the one JSON error line its callers parse.
// Only in the command itself: the recovery worker and tests that import the command keep the note.
if (/[\\/]installation-recovery\.(?:ts|m?js)$/.test(process.argv[1] ?? "")) {
  const warn = console.warn;
  console.warn = (...args: unknown[]) => { if (!String(args[0]).startsWith("[procs] engine turns on this Windows build ")) warn(...args); };
}
