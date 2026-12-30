// SPDX-License-Identifier: AGPL-3.0-or-later
//
// P04b (MAIN-RULING :41623 (3)): the place of the copy the 1.0.26 project update takes before its first row change (project-updates.ts
// backupProjects), and the ONE helper that removes it. Owners: this file = q1026-p04backup; its callers = the owner Forget routes
// (memory/settings.ts memoryOwnerRoute, memory/routes.ts) and the owner deletes (store.ts deleteGroup, deleteGroupTask, deleteThread, deleteBot).
// The copy holds no owner or bot words, but nothing outside the home remembers a Forget or a delete, so it never outlives one.
import { accessSync, constants, renameSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { DATA_DIR } from "./config.ts";
import { requireWindowsAddon } from "./engine-exclusion.ts";

export const projectUpdateCopyDir = (dir: string = DATA_DIR) => join(dir, "backups", "projects-before-1.0.26");
/** The copy, its unfinished side folder and a removal cut short: the places a Forget lists while they are there (memory/forget-one.ts rescueReport). */
export const projectUpdateCopyPlaces = (dir: string = DATA_DIR) => [projectUpdateCopyDir(dir), `${projectUpdateCopyDir(dir)}.partial`, `${projectUpdateCopyDir(dir)}.removing`];
/** No such place: nothing there, or no backups folder at all (a file of that name). Any other error is a place that may still be there. */
export const copyPlaceAbsent = (error: unknown) => ["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "");
function writableCopyFolder(path: string): boolean {
  accessSync(path, constants.W_OK | constants.X_OK);
  if (process.platform !== "win32") return true;
  // Windows accessSync checks attributes, even when a writer cannot open this directory.
  const addon = requireWindowsAddon();
  const handle = addon.openFile!(path, 4);
  if (!handle) return false;
  addon.handleClose!(handle);
  return true;
}
/** Probe before an owner delete tears down any state. A later removal failure is reported after the erase commits. */
export function copyRemovable(dir: string = DATA_DIR): boolean {
  for (const place of projectUpdateCopyPlaces(dir)) {
    try { if (!writableCopyFolder(place)) return false; }
    catch (error) { if (copyPlaceAbsent(error)) continue; return false; }
    try { if (!writableCopyFolder(dirname(place))) return false; }
    catch { return false; }
  }
  return true;
}

/** Rename the copy aside before removing it so a failed rename leaves it whole. */
export function removeProjectUpdateCopy(dir: string = DATA_DIR): void {
  const [copy, partial, removing] = projectUpdateCopyPlaces(dir);
  try { rmSync(removing, { recursive: true, force: true }); } catch (error) { if (!copyPlaceAbsent(error)) throw error; }
  for (const place of [copy, partial]) {
    try { renameSync(place, removing); } catch (error) { if (copyPlaceAbsent(error)) continue; throw error; }
    rmSync(removing, { recursive: true, force: true });
  }
}
