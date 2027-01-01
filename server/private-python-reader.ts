// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import "../shared/win-hide-child-process.mjs";
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { parentPort, workerData } from "node:worker_threads";

const limit = 512 * 1024 * 1024;

export function readPythonFiles(root: string, paths: string[], state: Int32Array): Buffer {
  const hash = createHash("sha256");
  const buffer = Buffer.allocUnsafe(65536);
  for (const path of paths) {
    const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | (constants.O_NOFOLLOW ?? 0));
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.nlink !== 1 || stat.size > limit || Atomics.add(state, 0, stat.size) + stat.size > limit) throw new Error("Incomplete Python file");
      hash.update(JSON.stringify([path.slice(root.length + 1), stat.size]));
      let left = stat.size;
      while (left) {
        const n = readSync(fd, buffer, 0, Math.min(left, buffer.length), null);
        if (!n) throw new Error("Short Python file");
        hash.update(buffer.subarray(0, n));
        left -= n;
      }
      const after = fstatSync(fd);
      if (after.size !== stat.size || after.ctimeMs !== stat.ctimeMs) throw new Error("Python file changed");
    } finally { closeSync(fd); }
  }
  return hash.digest();
}

if (parentPort && workerData === "private-python") {
  parentPort.on("message", ({ root, paths, state, output, index }: {
    root: string; paths: string[]; state: Int32Array; output: Uint8Array; index: number;
  }) => {
    try {
      output.set(readPythonFiles(root, paths, state), index * 32);
      Atomics.store(state, index + 1, 1);
    } catch { Atomics.store(state, index + 1, -1); }
    Atomics.notify(state, index + 1);
  });
}
