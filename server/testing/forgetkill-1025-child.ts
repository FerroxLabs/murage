// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// q1025-forgetkill fixture (owner: q1025-forgetkill; spawned only by server/memory/forgetkill-1025.test.ts, with MURAGE_DATA_DIR set to its
// temporary directory and --import ./forgetkill-1025-preload.mjs, which kills it at a numbered COMMIT).
// Usage: forgetkill-1025-child.ts <kind> <id>   the owner's Forget through the memory route (settings.ts memoryOwnerRoute, the handler of
//                                                POST /api/memory/action), then the revocation runner until idle. The restart after it is
//                                                the real server (index.ts), started by the test.
const [kind = "record", id = ""] = process.argv.slice(2);
const { MURAGE_DATA_DIR, FORGETKILL_1025_CHILD, FORGETKILL_BOT, FORGETKILL_THREAD } = process.env;
if (!MURAGE_DATA_DIR || !FORGETKILL_1025_CHILD || !FORGETKILL_BOT || !FORGETKILL_THREAD) { process.stderr.write("refusing: not started by the forgetkill test\n"); process.exit(2); }

const { closeDatabase, database } = await import("../database.ts");
const { ownerMemoryTicket } = await import("../memory/authority.ts");
const { memoryOwnerRoute } = await import("../memory/settings.ts");
const { INLINE_REVOCATION, memoryRevocationIdle, stopMemoryRevocation, wakeMemoryRevocation } = await import("../memory/memory-revocation.ts");

const roster = { bots: [{ id: FORGETKILL_BOT, threadId: FORGETKILL_THREAD }], groups: [] };
const runner = { retryMs: 5, pauseMs: 5, busyPauseMs: 5, busy: () => false };
database();
// the field state on a busy machine (forget-atomic-1021.test.ts `busy`): the Forget's inline job slice is spent before its first step,
// so every step after the Forget's commit is the runner's and each is a kill point
Object.assign(INLINE_REVOCATION, { rows: 0, ms: 0 });
wakeMemoryRevocation(() => database(), runner);
// the preload arms at the Forget's first tombstone, so commit 0 is the Forget's own (the forget stamp commits just before it, forget-stamp.ts)
await memoryOwnerRoute("/api/memory/action", { action: "forget", kind, id }, ownerMemoryTicket(), roster);
wakeMemoryRevocation(() => database(), runner);
await memoryRevocationIdle();
stopMemoryRevocation();
closeDatabase();
process.exit(0);
