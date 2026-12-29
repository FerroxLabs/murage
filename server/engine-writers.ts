// SPDX-License-Identifier: AGPL-3.0-or-later
//
// macOS: who has a file open for writing is asked of the kernel one process at a time, and for a program that is itself stuck in the kernel that
// question never comes back, whatever asks it. So a short-lived process asks. One that does not answer in time is left behind (nothing can end
// it either) and the caller hears "could not be read"; while it is still there, no second one is started. Each look has a folder of its own, so
// an answer that comes late is never read as the answer to another look.
import { withHideInherit } from "../shared/win-hide-child-process.mjs";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FileWriters } from "./engine-exclusion.ts";

const WAIT_MS = 5_000;
const SCAN = `const fs=require("node:fs"),[addon,dir]=process.argv.slice(1),put=(name,text)=>{fs.writeFileSync(dir+"/"+name+".part",text);fs.renameSync(dir+"/"+name+".part",dir+"/"+name)};
put("pid",String(process.pid));let answer;try{answer={seen:require(addon).writers(JSON.parse(fs.readFileSync(dir+"/paths","utf8")))}}catch(error){answer={failed:String(error&&error.message)}}
put("answer",JSON.stringify(answer));`;

/** Whether the process that looks for `dir` is still there. One that has not said who it is yet finds its folder gone when it starts, and ends. */
function alive(dir: string): boolean {
  let pid: string;
  try { pid = readFileSync(join(dir, "pid"), "utf8"); } catch { return false; }
  if (!/^[1-9]\d*$/.test(pid)) return false;
  try { process.kill(Number(pid), 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM"; }
}

export function writersInChild(addon: string, paths: readonly string[], waitMs = WAIT_MS): FileWriters {
  const own = `murage-writers-${process.pid}-`;
  for (const earlier of readdirSync(tmpdir()).filter((name) => name.startsWith(own)).map((name) => join(tmpdir(), name))) {
    if (!existsSync(join(earlier, "answer")) && alive(earlier)) throw new Error("an earlier look at the open files has not answered yet");
    rmSync(earlier, { recursive: true, force: true });
  }
  const dir = mkdtempSync(join(tmpdir(), own)), answer = join(dir, "answer");
  writeFileSync(join(dir, "paths"), JSON.stringify(paths), { mode: 0o600 });
  // started through a shell that ends at once: launchd owns it, so one left behind is never waited for
  spawnSync("/bin/sh", ["-c", '"$@" </dev/null >/dev/null 2>&1 &', "sh", process.execPath, "-e", SCAN, addon, dir], withHideInherit({ stdio: "ignore", env: { ...process.env, ELECTRON_RUN_AS_NODE: "1", NODE_OPTIONS: "" } }));
  const nap = new Int32Array(new SharedArrayBuffer(4));
  for (const end = Date.now() + waitMs; !existsSync(answer);) {
    if (Date.now() > end) throw new Error("the open files of the other programs could not be read in time");
    Atomics.wait(nap, 0, 0, 5);
  }
  const { seen, failed } = JSON.parse(readFileSync(answer, "utf8")) as { seen?: FileWriters; failed?: string };
  rmSync(dir, { recursive: true, force: true });
  if (!seen) throw new Error(failed);
  return { ...seen, writers: seen.writers.filter((item) => item.pid !== process.pid) };
}
