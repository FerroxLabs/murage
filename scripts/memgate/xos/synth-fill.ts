// q1024-memgate-xos: synthetic large-store filler (copied beside the memgate rig by xos-memgate.sh; never part of the product).
// Shape of the reported store (counts only, no content): ~200k message rows over ~700 threads, one thread holding ~12k, mostly
// activity rows (small tool json), a minority of bot text (~1 KB) and owner text (~2 KB), seq ascending per thread. Every sentence is generated here.
import { DatabaseSync } from "node:sqlite";
import { createHash, randomUUID } from "node:crypto";

const WORDS = "amber basil cobalt delta ember fjord garnet harbor indigo juniper kelp lumen marble nectar onyx pebble quartz russet sable tundra umber velvet willow xenon yarrow zephyr".split(" ");
let s = 0x9e3779b9;
const rnd = () => { s ^= s << 13; s >>>= 0; s ^= s >>> 17; s ^= s << 5; s >>>= 0; return s / 4294967296; };
const sentence = (n: number) => Array.from({ length: n }, () => WORDS[Math.floor(rnd() * WORDS.length)] + Math.floor(rnd() * 90 + 10)).join(" ");

export function fillSynthStore(file: string, hotThread: string, rows = Number(process.env.MG_SYNTH_ROWS ?? 200_000)): { rows: number; threads: number; hot: number; backlog: number } {
  const db = new DatabaseSync(file);
  const threads = 700;
  const quota = Array.from({ length: threads }, (_, i) => (i === 0 ? 12_000 : Math.max(20, Math.floor(1 / (i + 1) ** 0.9 * 60_000))));
  const total = quota.reduce((a, b) => a + b, 0), scale = rows / total;
  let at = 1_789_000_000_000, written = 0, hot = 0, backlog = 0;
  try {
    db.exec("PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; BEGIN");
    // memory side: what a store that has run memory for months looks like, written with the product's own column shapes (capture.ts:119-154):
    // (every insert names its columns: a product column rename or reorder fails loudly at prepare, never writes a wrongly shaped store)
    // every tool row already captured (source + version + complete job), every text row still owed (pending capture job) = the backlog.
    const meta = db.prepare("SELECT policy_revision AS p, deletion_epoch AS d FROM memory_meta WHERE id=1").get() as { p: number; d: number };
    const scopeId = randomUUID();
    db.prepare("INSERT INTO memory_scopes(id,kind,owner_key,audience,revision) VALUES(?,?,?,?,0)").run(scopeId, "conversation", "synth-scope", "[]");
    const insSrc = db.prepare("INSERT OR IGNORE INTO memory_sources(id,scope_id,thread_id,message_id,turn_id,revision,content_hash,kind,speaker,outcome,branch_id,state) VALUES(?,?,?,?,?,1,?,?,?,?,?,'active')");
    const insVer = db.prepare("INSERT OR IGNORE INTO memory_source_versions(source_id,revision,content_hash,payload,created_at) VALUES(?,1,?,?,?)");
    const insJob = db.prepare("INSERT OR IGNORE INTO memory_jobs(id,source_id,source_revision,stage,stage_version,status,cursor,coverage,policy_revision,deletion_epoch) VALUES(?,?,1,'capture','1',?,?,?,?,?)");
    const ins = db.prepare("INSERT OR IGNORE INTO messages(thread_id,id,at,role,kind,text,json,seq,turn_id) VALUES(?,?,?,?,?,?,?,?,?)");
    for (let t = 0; t < threads && written < rows; t++) {
      const thread = t === 0 ? hotThread : `synth-thread-${t}`;
      const n = t === 0 ? 12_000 : Math.max(8, Math.floor(quota[t]! * scale));
      let parent: string | null = null;
      for (let i = 0; i < n && written < rows; i++) {
        const r = rnd();
        const kind = i === 0 ? "text" : r < 0.85 ? "activity" : r < 0.97 ? "text" : "options";
        const role = i === 0 || (kind === "text" && r > 0.95) ? "user" : "bot";
        const id = createHash("sha256").update(`${thread}:${i}`).digest("hex").slice(0, 24);
        at += 1000 + Math.floor(rnd() * 5000);
        const text = kind === "text" ? sentence(role === "user" ? 330 : 150) : kind === "options" ? null : null;
        const body: Record<string, unknown> = { id, at, parentId: parent ?? "", role, kind };
        if (text !== null) body.text = text;
        if (kind === "activity") body.tool = { name: "synth_tool", status: "completed", input: sentence(20), output: sentence(25) };
        ins.run(thread, id, at, role, kind, text, JSON.stringify(body), i + 1, null);
        const pending = kind === "text", srcKind = kind === "text" ? "text" : kind === "options" ? "options" : "tool-outcome";
        const content = { text: text ?? `synth_tool completed ${i}`, kind: srcKind, speaker: role === "user" ? "owner" : "bot", outcome: kind === "activity" ? "completed" : "recorded" };
        const srcId = `message:${thread}:${id}`, hash = createHash("sha256").update(JSON.stringify(content)).digest("hex");
        insSrc.run(srcId, scopeId, thread, id, null, hash, content.kind, content.speaker, content.outcome, null);
        insVer.run(srcId, hash, JSON.stringify(content), at);
        const bytes = Buffer.byteLength(content.text);
        insJob.run(randomUUID(), srcId, pending ? "pending" : "complete", pending ? 0 : bytes, pending ? "[]" : JSON.stringify({ throughByte: bytes, totalBytes: bytes }), meta.p, meta.d);
        if (pending) backlog++;
        parent = id; written++; if (t === 0) hot++;
      }
    }
    db.exec("COMMIT");
  } finally { db.close(); }
  return { rows: written, threads, hot, backlog };
}
