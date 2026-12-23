// rows.mjs <messages.db copy>   (q1026-rehearse2 canary kit, owner: q1026-rehearse2; runner: MAIN)
// Prints one line "ROWS messages=<n> lines=<sha256 of every saved chat line> memory=<n>" for W5b/L5b: the chat lines (thread, id, role,
// text) in a stable order and the memory record count, so a step back and a reinstall can be shown to keep both. Reads a COPY the kit
// made (never the live data folder) read-only. Runs under the app's own Electron as Node (node:sqlite). Exit 2 = the read failed.
import { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";

const [file] = process.argv.slice(2);
try {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const messages = db.prepare("SELECT thread_id, id, role, text FROM messages ORDER BY thread_id, id").all();
    const h = createHash("sha256");
    for (const m of messages) h.update(JSON.stringify([m.thread_id, m.id, m.role, m.text ?? null]) + "\n");
    const memory = db.prepare("SELECT count(*) AS n FROM memory_records").get().n;
    console.log(`ROWS messages=${messages.length} lines=${h.digest("hex")} memory=${memory}`);
  } finally { db.close(); }
} catch (e) { console.error(`ROWS-ERROR ${e?.message ?? e}`); process.exit(2); }
