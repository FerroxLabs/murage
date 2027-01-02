// SPDX-License-Identifier: AGPL-3.0-or-later
// The bytes of SQLite files this process has open, read by ANOTHER process. POSIX drops every lock a process holds on a file when it closes any
// descriptor of it, so a readFileSync here takes SQLite's own locks away: the memory helper then opens the -shm as if it were the first, cuts it
// short under this process's map, and the test process dies (SIGBUS, seen on a Mac). The app keeps such a descriptor open for the same reason.
import { execFileSync } from "node:child_process";

const READ = `const fs = require("node:fs");
const idle = new Int32Array(new SharedArrayBuffer(4));
for (const file of process.argv.slice(1)) {
  let bytes = null;
  // A Windows checkpoint can briefly hold an exclusive byte-range lock.
  const until = performance.now() + 250;
  for (;;) {
    try { bytes = fs.readFileSync(file); break; }
    catch (error) {
      if (error.code === "ENOENT") break;
      if (error.code !== "EBUSY" || performance.now() >= until) throw error;
      Atomics.wait(idle, 0, 0, 10);
    }
  }
  const head = Buffer.alloc(8); head.writeDoubleLE(bytes ? bytes.length : -1);
  fs.writeSync(1, head); for (let at = 0; bytes && at < bytes.length;) at += fs.writeSync(1, bytes, at);
}`;

/** The bytes of each file as they are now, in the order asked; null for a file that is not there. Any other failure throws. */
export function readApart(files: readonly string[]): Array<Buffer | null> {
  if (!files.length) return [];
  const out = execFileSync(process.execPath, ["-e", READ, ...files], { env: { ...process.env, NODE_OPTIONS: "" }, maxBuffer: Infinity, stdio: ["ignore", "pipe", "inherit"] });
  let at = 0;
  return files.map(() => {
    const length = out.readDoubleLE(at); at += 8;
    if (length < 0) return null;
    at += length;
    return out.subarray(at - length, at);
  });
}

/** Which of these files hold any of the words. */
export function holdingApart(files: readonly string[], ...words: string[]): string[] {
  const bytes = readApart(files);
  return files.filter((_, k) => words.some(word => bytes[k]?.includes(word)));
}
