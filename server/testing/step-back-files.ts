// SPDX-License-Identifier: AGPL-3.0-or-later
import { createHash } from "node:crypto";
import { copyFileSync, readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect } from "vitest";

// Only the lease is transient. On Windows the killed server's WAL is folded into messages.db on close.
export function stepBackFiles(data: string, before = false) {
  return Object.fromEntries(readdirSync(data, { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile() && !/lease/.test(entry.name) && !(process.platform === "win32" && entry.name.startsWith("messages.db")))
    .map(entry => {
      let file = join(entry.parentPath, entry.name);
      const name = relative(data, file);
      if (before && name === "messages.db") {
        // An older version cannot seal phone consent. Model exactly one deletion on a separate copy.
        const copy = join(data, "..", "expected.db");
        copyFileSync(file, copy);
        const db = new DatabaseSync(copy);
        try {
          expect(db.prepare("DELETE FROM transcript_index_state WHERE name='phone-alarm:!run'").run().changes).toBe(1);
        } finally { db.close(); }
        file = copy;
      }
      return [name, createHash("sha256").update(readFileSync(file)).digest("hex")];
    }));
}
