// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Boot tolerance (docs/designs/boot-tolerance/ACCEPTANCE.md row A5): the look a read-only start takes at its database file, on one read-only
// connection right after the start mode is decided, before anything else in the start writes (the lease, the roots, the stores, the upgrade note).
// A file it cannot read ends the start here. A missing turn index does not (1.0.27): the open path leaves it to the next start with room
// (memory/optional-index.ts deferIndexForReadOnlyStart) and turns are read without it; ending here left the owner of a full disk with no app.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { openSqlite } from "./sqlite-open.ts";
import { isReadOnly } from "./read-only-start.ts";

export function assertReadableForReadOnlyStart(dataDir: string): void {
  if (!isReadOnly()) return;
  const file = join(dataDir, "messages.db");
  if (!existsSync(file)) return; // a first start has no file to look at: the open path decides
  // the look's own error ends the start: going on would let the lease, the roots and the stores write first
  const db = openSqlite(file, { readOnly: true });
  try { db.prepare("SELECT 1 FROM sqlite_schema LIMIT 1").get(); } finally { db.close(); }
}
