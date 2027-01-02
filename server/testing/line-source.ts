// SPDX-License-Identifier: AGPL-3.0-or-later
// What stored lines rest on, on a running fixture server's own database: who may still read them once a source of theirs is gone?
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { refsLookup } from "../memory/deny-read.ts";
import { commitRevoke } from "../memory/revoke-commit.ts";

/** The state of each line of `threadId` for the owner and for a bot reading on, before and after `gone` is hidden or deleted. */
export function statesAround(dataDir: string, gone: Parameters<typeof commitRevoke>[1], threadId: string, messageIds: readonly string[]) {
  const database = new DatabaseSync(join(dataDir, "messages.db"));
  try {
    database.exec("PRAGMA busy_timeout=10000");
    const read = (audience: { owner: boolean; scopeIds: string[] } | null) => messageIds.map(messageId => refsLookup(database, [{ kind: "line", threadId, messageId }], { audience }).state);
    const states = () => ({ owner: read(null), bots: read({ owner: true, scopeIds: [] }) });
    const before = states();
    commitRevoke(database, gone);
    return { before, after: states() };
  } finally { database.close(); }
}
