// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { closeSync, fstatSync, linkSync, lstatSync, openSync, renameSync, unlinkSync } from "node:fs";
import { linkMoves } from "./link-removal.ts";

/** Errors a filesystem without hard links answers link() with: exFAT and
 * FAT32 (USB sticks and SD cards) on macOS and Linux, many network shares.
 * Windows reports ERROR_INVALID_FUNCTION, which Node surfaces as EISDIR or
 * UNKNOWN. */
const NO_HARD_LINKS = new Set(["EPERM", "ENOTSUP", "EOPNOTSUPP", "ENOSYS", "EINVAL", "EMLINK", "EXDEV", "EISDIR", "UNKNOWN"]);

/** Uploads require atomic publication. Existing backup, export and Markdown writers
 * retain the exclusive reservation fallback on drives without hard links. */
export function publishNoReplace(source: string, target: string, options: { link?: typeof linkSync; afterReserve?: () => void; atomic?: boolean } = {}): void {
  try { (options.link ?? linkSync)(source, target); return; }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (!code || !NO_HARD_LINKS.has(code)) throw error;
  }
  if (options.atomic) {
    const moved = linkMoves.moveNoReplace(source, target);
    if (moved === "exists") throw Object.assign(new Error("EEXIST: file already exists"), { code: "EEXIST" });
    if (moved === "unsupported") throw Object.assign(new Error("This drive can't prevent files from being replaced."), { code: "ENOTSUP" });
    return;
  }
  const reservation = openSync(target, "wx", 0o600); // EEXIST if the name is taken
  let reserved: { dev: number; ino: number } | null;
  try { const stat = fstatSync(reservation); reserved = { dev: stat.dev, ino: stat.ino }; } finally { closeSync(reservation); }
  const ours = () => { try { const now = lstatSync(target); return now.isFile() && now.dev === reserved!.dev && now.ino === reserved!.ino && now.size === 0; } catch { return false; } };
  try {
    options.afterReserve?.();
    // Someone replaced the reservation: never rename over their file.
    if (!ours()) throw Object.assign(new Error("EEXIST: file already exists"), { code: "EEXIST" });
    renameSync(source, target);
    reserved = null;
  } finally {
    if (reserved && ours()) try { unlinkSync(target); } catch { /* left empty; never someone else's */ }
  }
}
