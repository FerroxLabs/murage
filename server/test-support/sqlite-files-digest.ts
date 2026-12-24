// SPDX-License-Identifier: AGPL-3.0-or-later
// One digest over a SQLite file and the sidecars that hold its committed pages (-wal) or an unfinished write (-journal), so a check that a step
// "changed nothing" also sees a write that is still in the WAL.
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";

export function sqliteFilesDigest(file: string): string {
  const hash = createHash("sha256");
  for (const suffix of ["", "-wal", "-journal"]) {
    hash.update(`${suffix}:`);
    if (existsSync(file + suffix)) hash.update(readFileSync(file + suffix));
    else hash.update("absent;");
  }
  return hash.digest("hex");
}
