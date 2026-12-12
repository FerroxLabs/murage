// SPDX-License-Identifier: AGPL-3.0-or-later
import { constants, copyFileSync, cpSync, lstatSync, mkdirSync, readFileSync, readlinkSync, renameSync, statSync, symlinkSync, unlinkSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join, resolve } from "node:path";

/** Keep the same native sessions across a permission-level change. Permission
 * files are never among these state entries. Preserve an earlier scoped copy
 * before merging it, including any colliding native session files. */
export function linkNoLimitsState(scopedHome: string, stateHome: string, names: readonly string[]): void {
  for (const name of names) {
    const source = join(stateHome, name), scoped = join(scopedHome, name);
    let directory = true;
    try { directory = statSync(source).isDirectory(); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; mkdirSync(source, { recursive: true }); }
    // Only folders are shared (a junction on Windows needs no privilege). An owner FILE is never linked: a Windows account
    // with Developer Mode off cannot make a file symlink (ledger C01). The home gets its own copy (a turn home is made fresh
    // for every turn); a link an earlier build left at that name is removed first, the name only, never its target. A file the
    // home owns is never lost: one that differs from the owner's is kept under .before-state-share-* first, as below.
    if (!directory) {
      let stat: ReturnType<typeof lstatSync> | undefined;
      try { stat = lstatSync(scoped); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
      if (stat && !stat.isDirectory()) {
        const owner = statSync(source);
        const link = stat.isSymbolicLink() || (stat.ino === owner.ino && stat.dev === owner.dev);
        if (!link && readFileSync(scoped).equals(readFileSync(source))) continue; // already the owner's bytes
        if (!link) copyFileSync(scoped, `${scoped}.before-state-share-${randomUUID()}`, constants.COPYFILE_EXCL);
        unlinkSync(scoped);
      }
      copyFileSync(source, scoped);
      continue;
    }
    let existing = false;
    try {
      const stat = lstatSync(scoped);
      if (stat.isSymbolicLink() && resolve(scopedHome, readlinkSync(scoped)) === resolve(source)) continue;
      existing = true;
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    const saved = existing ? `${scoped}.before-state-share-${randomUUID()}` : undefined;
    if (saved) {
      renameSync(scoped, saved);
      cpSync(saved, source, { recursive: true, force: false, errorOnExist: false, dereference: true });
    }
    try { symlinkSync(source, scoped, process.platform === "win32" ? "junction" : "dir"); }
    catch (error) { if (saved) renameSync(saved, scoped); throw error; }
  }
}
