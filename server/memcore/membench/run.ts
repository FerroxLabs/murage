// One-command MEMBENCH hard gate (see hard-gate.ts). Prints the result JSON and one PASS/FAIL line; exit 0 on PASS, 1 on FAIL.
// The core opens the installation's message store (door.ts openMemcore -> database()), so the gate runs on its own empty data folder, never the user's.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
// always its own folder: an inherited MURAGE_DATA_DIR would point the core's message-store open at a real installation
const own=mkdtempSync(join(tmpdir(),"membench-data-"));
process.env.MURAGE_DATA_DIR=own;
try {
  const { runProductionGate, gateLine } = await import("./hard-gate.ts");
  const r=await runProductionGate();
  console.log(JSON.stringify(r));
  console.log(gateLine(r));
  process.exitCode=r.pass?0:1;
} finally { rmSync(own,{recursive:true,force:true}); }
process.exit();
