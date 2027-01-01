// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { closeSync, fstatSync, linkSync, lstatSync, openSync, renameSync, unlinkSync } from "node:fs";
import { linkMoves } from "./link-removal.ts";

/** Errors a filesystem without hard links answers link() with: exFAT and
 * FAT32 (USB sticks and SD cards) on macOS and Linux, many network shares.
 * Windows reports ERROR_INVALID_FUNCTION, which Node surfaces as EISDIR or
 * UNKNOWN. */
const NO_HARD_LINKS = new Set(["EPERM", "ENOTSUP", "EOPNOTSUPP", "ENOSYS", "EINVAL", "EMLINK", "EXDEV", "EISDIR", "UNKNOWN"]);

const collision = () => Object.assign(new Error("EEXIST: file already exists"), { code: "EEXIST" });

/** Prefer an atomic claim. On drives without either operation, reserve the
 * name and keep the descriptor open so a replacement cannot reuse its inode. */
export function publishNoReplace(source: string, target: string, options: { link?: typeof linkSync; afterReserve?: () => void; atomic?: boolean } = {}): void {
  try { (options.link ?? linkSync)(source, target); return; }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (!code || !NO_HARD_LINKS.has(code)) throw error;
    const moved = linkMoves.moveNoReplace(source, target);
    if (moved === "exists") throw collision();
    if (moved !== "unsupported") return;
    if (options.atomic) throw Object.assign(new Error("This drive can't prevent files from being replaced."), { code: "ENOTSUP" });
  }

  const fd = openSync(target, "wx", 0o600);
  const held = fstatSync(fd, { bigint: true });
  let open = true;
  const release = () => { if (open) { open = false; closeSync(fd); } };
  const ours = () => {
    const now = lstatSync(target, { bigint: true, throwIfNoEntry: false });
    return now?.isFile() && now.dev === held.dev && now.ino === held.ino && now.size === 0n;
  };
  try {
    options.afterReserve?.();
    if (!ours()) throw collision();
    // Windows refuses to rename over a name whose file is still open.
    if (process.platform === "win32") release();
    renameSync(source, target);
  } catch (error) {
    if (ours()) unlinkSync(target);
    throw error;
  } finally { release(); }
}
