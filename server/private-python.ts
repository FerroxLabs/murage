// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { withHideInherit } from "../shared/win-hide-child-process.mjs";
import { createHash } from "node:crypto";
import { lstatSync, readdirSync, readlinkSync, realpathSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { Worker } from "node:worker_threads";
import { SPAWNED_PROXIES } from "./proxy-paths.ts";
import { readPythonFiles } from "./private-python-reader.ts";

// Only readers are reused. Every decision has fresh counters and digest slots.
const readers: Worker[] = [];
function contents(root: string, paths: string[]): Uint8Array {
  const groups = paths.length < 512 ? 1 : 8;
  const state = new Int32Array(new SharedArrayBuffer((groups + 1) * 4));
  if (groups === 1) return readPythonFiles(root, paths, state);
  const output = new Uint8Array(new SharedArrayBuffer(groups * 32));
  const deadline = performance.now() + 5000;
  try {
    for (let index = 0; index < groups; index++) {
      if (!readers[index]) {
        const worker = new Worker(SPAWNED_PROXIES.privatePythonReader, withHideInherit({ workerData: "private-python", execArgv: [] }));
        worker.on("error", () => { if (readers[index] === worker) delete readers[index]; });
        worker.unref();
        readers[index] = worker;
      }
      const part = paths.slice(index * paths.length / groups, (index + 1) * paths.length / groups);
      readers[index]!.postMessage({ root, paths: part, state, output, index });
    }
    for (let slot = 1; slot <= groups; slot++) {
      Atomics.wait(state, slot, 0, Math.max(0, deadline - performance.now()));
      if (Atomics.load(state, slot) !== 1) throw new Error("Incomplete Python review");
    }
    return output;
  } catch (error) {
    for (const worker of readers.splice(0)) void worker?.terminate();
    throw error;
  }
}

// The engine owns Python's cache settings. Even bytecode with a matching source can run.
export function privatePythonDigest(cwd: string, runner: string): string {
  if (runner === "python/python.exe") runner = "python\\python.exe";
  const root = join(cwd, "python");
  const program = join(cwd, runner);
  const target = realpathSync.native(program);
  if (process.platform === "win32" ? runner !== "python\\python.exe" : runner !== "python/bin/python3")
    throw new Error("Wrong Python platform");
  if (target !== program) {
    const link = readlinkSync(program);
    if (process.platform === "win32" || dirname(target) !== dirname(program)
      || (link !== target && link !== basename(target))) throw new Error("Unverified Python link");
  }
  const hash = createHash("sha256").update(JSON.stringify(target));
  const paths: string[] = [];
  let entries = 0, found = false;
  function walk(dir: string) {
    if (realpathSync.native(dir) !== dir || !lstatSync(dir).isDirectory()) throw new Error("Unverified Python folder");
    const files = readdirSync(dir, { withFileTypes: true });
    files.sort((a, b) => a.name < b.name ? -1 : 1);
    for (const file of files) {
      if (++entries > 32768 || file.name.includes("\ufffd")) throw new Error("Incomplete Python folder");
      const path = join(dir, file.name);
      if (file.isDirectory()) { walk(path); continue; }
      if (file.isSymbolicLink() && path === program && target !== program) continue;
      if (!file.isFile()) throw new Error("Unverified Python file");
      if (path === target) found = true;
      paths.push(path);
    }
  }
  walk(root);
  hash.update(contents(root, paths));
  if (process.platform === "win32") {
    // A parent pyvenv.cfg makes Python load site files outside the reviewed tree.
    if (lstatSync(join(cwd, "pyvenv.cfg"), { throwIfNoEntry: false })) throw new Error("Unreviewed Python environment");
    const reviewed = new Set(paths);
    for (const name of readdirSync(root)) {
      if (/\._pth$/i.test(name) && !reviewed.has(join(root, name))) throw new Error("Unreviewed Python path");
    }
  }
  if (!found || realpathSync.native(program) !== target) throw new Error("Unverified Python executable");
  return hash.digest("hex");
}
