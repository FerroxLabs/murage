// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// Grades one probe.ts row (lock-stress.sh). RED on: no summary, a fatal, a control turn that did not run, a server crash, a boot that
// failed or died under the lock, any bot or room a Stop does not free (restart-only), or a dropped message (accepted, then neither a reply nor an error line). Prints one line, exits 1 when RED.
import { readFileSync } from "node:fs";
const [row, file] = process.argv.slice(2);
const records = readFileSync(file, "utf8").split("\n").filter(l => l.startsWith("{")).map(l => { try { return JSON.parse(l); } catch { return { unparsed: l }; } });
const red = [];
const summary = records.find(r => r.summary)?.summary;
if (!summary) red.push("no summary");
for (const r of records) {
  if (r.fatal) red.push(`fatal: ${String(r.fatal).split("\n")[0]}`);
  if (r.control && r.control.ran !== true) red.push("control turn did not run");
  if (r.lockMs === undefined) continue;
  const at = `${r.lockMs}/${r.i}`;
  if (row === "markdisp" && r.markDispatchedUnderLock !== true) red.push(`dispatch did not hit the writer lock ${at}`);
  if (r.serverCrashed) red.push(`crash ${at}`);
  if (typeof r.restart === "string" && r.restart !== "ok") red.push(`boot failed ${at}: ${r.restart.slice(0, 120)}`);
  if (r.bootAlive === false) red.push(`boot died ${at}`);
  if (r.error) red.push(`try error ${at}: ${String(r.error).split("\n")[0]}`);
}
if (summary?.crashes) red.push(`crashes=${summary.crashes}`);
// a room a Stop frees is not restart-only stuck (MAIN-RULING :14889, 1.0.26 q1026-oneowner): noted, not RED; a missing answer stays RED
const tries = new Map(records.filter(r => r.lockMs !== undefined).map(r => [`${r.lockMs}/${r.i}`, r]));
if (row === "markdisp" && (!summary?.tries || tries.size !== summary.tries)) red.push("incomplete dispatch lock tries");
const stopFrees = [];
for (const key of summary?.stuck ?? []) {
  if (row === "room" && tries.get(key)?.roomRanAfterStop === true) stopFrees.push(key);
  else red.push(`stuck ${key} (needs a restart)`);
}
for (const key of summary?.dropped ?? []) red.push(`dropped ${key} (no reply, no error)`);
console.log(`${red.length ? "RED" : "GREEN"} ${row} tries=${summary?.tries ?? "?"}${red.length ? " " + [...new Set(red)].join("; ") : ""}${stopFrees.length ? ` stop-frees=${stopFrees.join(",")}` : ""}`);
process.exit(red.length ? 1 : 0);
