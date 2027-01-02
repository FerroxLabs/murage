// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// Test-only fault fixture for a booted server (node --import): no product flag reads it.
// q1025-forgetcopies (ASTRA :17110, MAIN :17166 (2)): a notebook's memory/ folder on a separate disk short of room.
// - FC_DISK=memory in the env (from the first line of boot) or IPC {kind:"fc-disk", mode:"memory"}: statfs of a folder named memory
//   reads 1 byte below the 1 GiB floor, any other path 64 GiB; mode "" = the real disk.
// - IPC {kind:"fc-writer", file, text}: another writer holds `file` open; right after the server renames over it, the writer appends `text`
//   and the disk is then full (a write to an open file fails ENOSPC) until {kind:"fc-writer-close"}, which appends `text` if no rename
//   came, then closes. Every message is answered {kind:"fc-ack"}.
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { basename } from "node:path";

const FLOOR = 1024 * 1024 * 1024;
const blockedRemovals = new Set(JSON.parse(process.env.FC_BLOCKED_REMOVALS ?? "[]"));
const rmSync = fs.rmSync;
const real = { statfsSync: fs.statfsSync, renameSync: fs.renameSync, writeFileSync: fs.writeFileSync, writeSync: fs.writeSync };
let mode = process.env.FC_DISK ?? "";
let writer = null;
let fullDisk = false;

fs.rmSync = (path, ...rest) => {
  if (blockedRemovals.has(String(path))) throw Object.assign(new Error("Fixture file is busy"), { code: "EBUSY" });
  return rmSync(path, ...rest);
};
fs.statfsSync = (path, ...rest) => {
  const stat = real.statfsSync(path, ...rest);
  return mode === "memory" ? { ...stat, bsize: 1, bavail: basename(String(path)) === "memory" ? FLOOR - 1 : 64 * FLOOR } : stat;
};
fs.renameSync = (from, to) => {
  real.renameSync(from, to);
  if (writer && !writer.wrote && fs.realpathSync(String(to)) === writer.file) { writer.wrote = true; real.writeSync(writer.fd, writer.text); fullDisk = true; }
};
fs.writeFileSync = (file, ...rest) => {
  if (fullDisk && typeof file === "number") throw Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" });
  return real.writeFileSync(file, ...rest);
};
syncBuiltinESMExports();

if (typeof process.send === "function") {
  // The health route can answer before the startup copy check finishes.
  process.on("worker", worker => {
    if (worker.threadName !== "project-copy") return;
    if (process.env.FC_QUIET_PROJECT_COPY === "1") {
      // The clean-copy row needs a snapshot without unrelated startup writes.
      const emit = worker.emit;
      worker.emit = function (event, ...args) {
        if (event !== "message") return emit.call(this, event, ...args);
        worker.emit = emit;
        void import("../after-listen.ts").then(({ bootSettled }) => bootSettled()).then(() => {
          if (worker.threadId !== -1) emit.call(worker, event, ...args);
        }, error => emit.call(worker, "error", error));
        return true;
      };
    }
    process.send("copy-start");
    worker.once("exit", () => setImmediate(() => { if (process.connected) process.send("copy-end"); }));
  });
  process.on("message", (message) => {
    if (message?.kind === "fc-disk") mode = message.mode;
    else if (message?.kind === "fc-writer") writer = { fd: fs.openSync(message.file, "a"), file: fs.realpathSync(message.file), text: message.text, wrote: false };
    else if (message?.kind === "fc-writer-close" && writer) {
      try { if (!writer.wrote) real.writeSync(writer.fd, writer.text); } finally { fs.closeSync(writer.fd); writer = null; fullDisk = false; }
    } else return;
    process.send({ kind: "fc-ack" });
  });
  // no server outlives its test worker
  process.once("disconnect", () => process.exit(0));
}
