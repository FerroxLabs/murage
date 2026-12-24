// SPDX-License-Identifier: AGPL-3.0-or-later
// One site row of server/low-disk-sites.test.ts in a fresh process (read-only state is process-wide and never turns back). Repeats the start's own
// order (index.ts startMode -> bootBusyExit), fills /strict to 0 bytes, then makes the site's write through the production function, the driver being
// the caller that swallows. Prints one SITE-RESULT line. Usage: node low-disk-site-driver.ts <S-EXEC|S-STMT|S-REC|S-AFTER> <dir on /strict>
import { closeSync, existsSync, mkdirSync, openSync, statfsSync, writeSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { bootBusyExit } from "../boot-writer-wait.ts";
import { DataRoots } from "../data-roots.ts";
import { DiskFloorRefusal, isLowDisk } from "../db-busy.ts";
import { instrumentDatabase } from "../io-budget.ts";
import { assertFileWriteAdmission, diskLowStatus, isReadOnly, readOnlyState, startMode } from "../read-only-start.ts";

const [row, dir] = process.argv.slice(2);
const data = join(dir, "data"); mkdirSync(data, { recursive: true });
const result: Record<string, unknown> = { row };
// step 1: the start check with room free, and the database the SQL rows write to (made while there is room)
result.mode = startMode(data);
const db = new DatabaseSync(join(data, "messages.db"));
db.exec("PRAGMA journal_mode=WAL; CREATE TABLE IF NOT EXISTS t(b BLOB); PRAGMA wal_checkpoint(TRUNCATE)");
instrumentDatabase(db);
// step 2: the production opener of the start window
const endWindow = bootBusyExit();
if (row === "S-AFTER") endWindow();
result.readOnlyBefore = isReadOnly();
// step 3: /strict to 0 bytes free
const fd = openSync(join(dir, "ballast"), "a");
for (const size of [1024 * 1024, 4096, 1]) {
  const chunk = Buffer.alloc(size, 1);
  for (;;) { try { writeSync(fd, chunk); } catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOSPC") break; throw e; } }
}
closeSync(fd);
result.freeAtWrite = (({ bavail, bsize }) => bavail * bsize)(statfsSync(dir));
// step 4: the site write, the driver swallowing what the site rethrows
const sql = (how: "exec" | "run") => {
  try { if (how === "exec") db.exec("INSERT INTO t VALUES (zeroblob(1048576))"); else db.prepare("INSERT INTO t VALUES (zeroblob(?))").run(1048576); return "no-throw"; }
  catch (error) { return isLowDisk(error) ? "low-disk" : `other ${(error as Error).message}`; }
};
const record = () => {
  const lines: string[] = [];
  try { new DataRoots(data, line => lines.push(line)).boot(); } catch (error) { return `threw ${(error as Error).message}`; }
  return lines.includes("data-root-record write failed code=ENOSPC") && !existsSync(join(data, ".murage-root.json")) ? "logged-ENOSPC" : `lines ${JSON.stringify(lines)}`;
};
if (row === "S-EXEC") result.reached = sql("exec");
else if (row === "S-STMT") result.reached = sql("run");
else if (row === "S-REC") result.reached = record();
// S-AFTER: the record first (a process already read-only never writes it, so a switch that fired would hide the record write from A2)
else result.reached = [record(), sql("exec"), sql("run")].join(",");
// step 5: what health, the notice and the 503 read
result.readOnly = isReadOnly();
result.reason = readOnlyState()?.reason;
result.diskLow = diskLowStatus()?.mode;
try { assertFileWriteAdmission(join(data, "x")); result.admission = "admitted"; } catch (error) { result.admission = error instanceof DiskFloorRefusal ? "DiskFloorRefusal" : `other ${(error as Error).message}`; }
console.log(`SITE-RESULT ${JSON.stringify(result)}`);
process.exit(0);
