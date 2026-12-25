// SPDX-License-Identifier: AGPL-3.0-or-later
// readApart: a test may look at the bytes of a SQLite file it has open without taking SQLite's own locks away from this process.
import { mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { removeTempDirSync } from "./cleanup.ts";
import { holdingApart, readApart } from "./read-apart.ts";

/** The POSIX locks this process holds on a file (Linux only: macOS has the same rule but no /proc). */
const locks = (ino: number) => readFileSync("/proc/locks", "utf8").split("\n").map(line => line.trim().split(/\s+/)).filter(f => f[1] === "POSIX" && f[4] === String(process.pid) && f[5]?.endsWith(`:${ino}`)).length;

it("gives every file's bytes, null for a missing one, and leaves this process's SQLite locks in place", () => {
  const root = mkdtempSync(join(tmpdir(), "read-apart-")), path = join(root, "fixture.db"), shm = `${path}-shm`;
  const db = new DatabaseSync(path);
  try {
    db.exec("PRAGMA journal_mode=WAL; CREATE TABLE t(v); INSERT INTO t VALUES('orchid fixture')");
    writeFileSync(join(root, "plain"), "");
    const held = () => process.platform === "linux" ? { db: locks(statSync(path).ino), shm: locks(statSync(shm).ino) } : null;
    const before = held();
    if (before) expect(before.db > 0 && before.shm > 0, "fixture: SQLite holds its locks").toBe(true);
    const [main, log, map, missing, empty] = readApart([path, `${path}-wal`, shm, join(root, "missing"), join(root, "plain")]);
    expect(held()).toEqual(before);
    expect({ main: main!.length, map: map!.length, missing, empty: empty!.length }).toEqual({ main: statSync(path).size, map: statSync(shm).size, missing: null, empty: 0 });
    expect(log!.includes("orchid fixture")).toBe(true);
    expect(holdingApart([path, `${path}-wal`, shm], "nowhere", "orchid fixture")).toEqual([`${path}-wal`]);
    if (process.platform !== "win32") expect(() => readApart([root])).toThrow();
  } finally { db.close(); removeTempDirSync(root); }
});
