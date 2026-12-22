// SPDX-License-Identifier: AGPL-3.0-or-later
// Test only (M14w, q1026-memforget). lstat of the memory index file set reports a file number above 2^53, as Node does for NTFS file ids
// on Windows: exact as a bigint (signed 64-bit, as Node's bigint stat is), rounded as a number (unsigned). Only names beginning
// memory-index.db in `dir` are touched; nothing else changes.
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { basename, dirname, resolve } from "node:path";

export const NTFS_OFFSET = 1n << 60n;
/** An NTFS file number whose sequence number has the top bit set: Node's bigint stat reads it negative. */
export const NTFS_TOP_BIT_OFFSET = (1n << 63n) + NTFS_OFFSET;

export function reportNtfsFileNumbers(dir: string, offset = NTFS_OFFSET): () => void {
  const real = fs.lstatSync, root = resolve(dir);
  const shifted = ((path: fs.PathLike, options?: fs.StatSyncOptions) => {
    const stat = real(path, options) as fs.Stats | fs.BigIntStats | undefined;
    if (stat && resolve(dirname(String(path))) === root && basename(String(path)).startsWith("memory-index.db")) {
      if (typeof stat.ino === "bigint") (stat as fs.BigIntStats).ino = BigInt.asIntN(64, stat.ino + offset);
      else (stat as fs.Stats).ino = Number(BigInt.asUintN(64, BigInt(stat.ino) + offset));
    }
    return stat;
  }) as typeof fs.lstatSync;
  fs.lstatSync = shifted; syncBuiltinESMExports();
  return () => { fs.lstatSync = real; syncBuiltinESMExports(); };
}
