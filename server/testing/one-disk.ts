// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import type { PathPort, PathStat } from "../wipe/types.ts";

/** The real disk, read as if every folder were on one disk, for rows that mean an ordinary /tmp. The wipe reader asks the disk
 * whether a folder is a mount of its own, and a runner may keep /tmp on a separate disk. What a mounted folder does is tested in
 * wipe/mount-v2.test.ts and wipe/roots-mounts.test.ts. Take `port` from the same module load as the reader under test. */
export function oneDisk(port: PathPort): PathPort {
  const flat = (stat: PathStat | null): PathStat | null => stat && { ino: stat.ino, dev: 1, isSymbolicLink: () => stat.isSymbolicLink?.() ?? false };
  return {
    realpath: (path) => port.realpath(path),
    isBlockDevice: (path) => port.isBlockDevice(path),
    stat: (path) => flat(port.stat!(path)),
    lstat: (path) => flat(port.lstat!(path)),
    mountId: () => "one",
    confirmMount: () => false,
  };
}
