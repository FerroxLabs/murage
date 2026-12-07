// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// q1025-forgetblank fixture (owner: q1025-forgetblank; spawned only by server/memory/forgetblank-1025.test.ts, with MURAGE_DATA_DIR set to its
// temporary directory and --import ./forgetblank-1025-preload.mjs, which kills it right after a numbered COMMIT).
// Usage: forgetblank-1025-child.ts <source id> [<revision>]   the owner's Forget of a source (or of one revision) through the memory route (settings.ts memoryOwnerRoute, the
//                                                handler of POST /api/memory/action), then the revocation runner until idle. The restart
//                                                is the test's: the real server (index.ts).
const [id = "", revision] = process.argv.slice(2);
if (!process.env.MURAGE_DATA_DIR || !process.env.FORGETBLANK_1025_CHILD) { process.stderr.write("refusing: not started by the forgetblank test\n"); process.exit(2); }

const { closeDatabase, database } = await import("../database.ts");
const { ownerMemoryTicket } = await import("../memory/authority.ts");
const { memoryOwnerRoute } = await import("../memory/settings.ts");
const { INLINE_REVOCATION, memoryRevocationIdle, stopMemoryRevocation, wakeMemoryRevocation } = await import("../memory/memory-revocation.ts");

const roster = { bots: [{ id: "a", threadId: "thread-a" }], groups: [] };
const runner = { retryMs: 5, pauseMs: 5, busyPauseMs: 5, busy: () => false };
database();
// a busy machine (forget-atomic-1021.test.ts `busy`): the Forget's inline job slice is spent before its first step, so every step after
// the Forget's commit is the runner's and each is a kill point
Object.assign(INLINE_REVOCATION, { rows: 0, ms: 0 });
(globalThis as { __forgetblankArmed?: boolean }).__forgetblankArmed = true;
await memoryOwnerRoute("/api/memory/action", { action: "forget", kind: "source", id, ...(revision === undefined ? {} : { revision: Number(revision) }) }, ownerMemoryTicket(), roster);
wakeMemoryRevocation(() => database(), runner);
await memoryRevocationIdle();
stopMemoryRevocation();
closeDatabase();
process.exit(0);
