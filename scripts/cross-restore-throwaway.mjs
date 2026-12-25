// Throwaway: an archive made by the new build from a folder with a foreign table, restored by the new build and by the shipped one. Made-up data only.
import { spawn, spawnSync, execFileSync } from "node:child_process"; import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs"; import { createServer } from "node:net"; import { tmpdir } from "node:os"; import { join, resolve } from "node:path"; import { pathToFileURL } from "node:url"; import { DatabaseSync } from "node:sqlite";
const TREES = { tip: resolve(process.argv[2]), shipped: resolve(process.argv[3]) }, root = mkdtempSync(join(tmpdir(), "xr-")), age = process.env.MURAGE_BACKUP_TEST_AGE_DIR;
const say = (...x) => console.log("XR", ...x), wait = ms => new Promise(r => setTimeout(r, ms));
const { backupSkippedLines } = await import(pathToFileURL(join(TREES.tip, "shared/backup-skipped.mjs")).href);
const identity = execFileSync(join(age, "age-keygen"), [], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }), recipient = execFileSync(join(age, "age-keygen"), ["-y"], { input: identity, encoding: "utf8" }).trim();
const freePort = () => new Promise((ok, no) => { const p = createServer(); p.once("error", no); p.listen(0, "127.0.0.1", () => { const { port } = p.address(); p.close(() => ok(port)); }); });
let bad = 0; const check = (name, ok, extra = "") => { if (!ok) bad++; say(ok ? "ok  " : "RED ", name, extra); };
async function start(which, home, config) {
  const tree = TREES[which], data = join(home, ".murage"), port = await freePort(), hook = await freePort();
  mkdirSync(join(home, ".fuigo"), { recursive: true }); writeFileSync(join(home, ".fuigo", "auth.json"), "{}"); mkdirSync(data, { recursive: true });
  if (config) writeFileSync(join(data, "config.json"), JSON.stringify({ engineDiscovery: "explicit", defaultModel: { instanceId: "fixture", model: "fake-acp-model" }, instances: { fixture: { driver: "fuigoAgent", environment: { FAKE_ACP_VERSION: "1.0.62", FAKE_ACP_MODE: "happy", FAKE_ACP_MCP_READY: "1" }, config: { cli: join(tree, "server/testing/fake-acp-cli.ts"), fullAuto: false } } } }));
  const pre = join(tree, "server/testing/fake-engine-server-preload.mjs"), child = spawn(process.execPath, [...(existsSync(pre) ? ["--import", pathToFileURL(pre).href] : []), join(tree, "server/index.ts")], { cwd: tree, stdio: ["ignore", "pipe", "pipe"],
    env: { PATH: process.env.PATH, HOME: home, USERPROFILE: home, NODE_ENV: "test", MURAGE_DATA_DIR: data, MURAGE_PORT: String(port), MURAGE_WEBHOOK_PORT: String(hook), MURAGE_ALLOW_DEV_DESKTOP_SECRET: "1" } });
  let log = "", ended = false, secret; child.stdout.on("data", x => log += x); child.stderr.on("data", x => log += x); const exit = new Promise(r => child.once("exit", () => { ended = true; r(); }));
  for (const end = Date.now() + 120_000; !ended && !secret && Date.now() < end; await wait(150)) try { const r = await fetch(`http://127.0.0.1:${port}/api/desktop-secret`); if (r.ok) secret = (await r.json()).secret; } catch {}
  const api = async (method, path, body) => { const r = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers: { "x-murage-surface": "desktop", "x-murage-surface-secret": secret, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) }); return { status: r.status, body: await r.json().catch(() => null) }; };
  if (!secret) { say(which, "server did not open", log.slice(-2500)); throw Error("no server"); }
  return { api, log: () => log, close: async () => { if (!ended) { child.kill("SIGTERM"); const t = setTimeout(() => child.kill("SIGKILL"), 30_000); await exit; clearTimeout(t); } } };
}
/** The door the desktop uses for every backup and restore: scripts/installation-recovery-worker.ts of that version. */
function worker(which, args, key) {
  const r = spawnSync(process.execPath, [join(TREES[which], "scripts/installation-recovery-worker.ts"), ...args], { encoding: "utf8", input: key ? identity : undefined, maxBuffer: 1 << 28, env: { ...process.env, HOME: join(root, "worker-home") } });
  try { return JSON.parse(r.stdout.trim().split("\n").pop()); } catch { return { ok: false, error: "NO_ANSWER", text: (r.stdout + r.stderr).slice(-1500) }; }
}
const hash = x => createHash("sha256").update(JSON.stringify(x)).digest("hex").slice(0, 12);
function inFile(data) {
  const db = new DatabaseSync(join(data, "messages.db"), { readOnly: true });
  try {
    const all = sql => { try { return db.prepare(sql).all(); } catch (e) { return [{ error: String(e.message) }]; } }, rows = all("SELECT thread_id,id,at,role,kind,text,json FROM messages ORDER BY thread_id,id");
    const items = all("SELECT thread_id,message_id,status,kind_segment,title FROM inbox_items ORDER BY thread_id,message_id");
    const absent = Boolean(items[0]?.error);
    return { chats: new Set(rows.map(r => r.thread_id)).size, messages: rows.length, messagesHash: hash(rows), idsHash: hash(rows.map(r => [r.thread_id, r.id])), rows, inbox: absent ? "not built yet" : items.length, inboxHash: hash(items), inboxBy: items.map(i => i.status).sort().join(","),
      marks: all("SELECT count(*) n FROM inbox_item_state")[0].n, notes: all("SELECT count(*) n FROM memory_records")[0].n, foreign: all("SELECT type||' '||name x FROM sqlite_schema WHERE name GLOB 'repair_*' OR name GLOB 'lost_and_found*' ORDER BY 1").map(r => r.x), check: all("PRAGMA quick_check")[0].quick_check };
  } finally { db.close(); }
}
async function inApp(s) {
  const bots = (await s.api("GET", "/api/bots?messages=0")).body.bots, chats = {};
  for (const b of bots) { const m = await s.api("GET", `/api/threads/${b.threadId}/messages?limit=100`); chats[b.name] = m.body.messages.length + "/" + hash(m.body.messages.map(x => [x.id, x.text ?? null])); }
  // both versions answer { preparing: true, total: 0 } while the Inbox is still being filled from the messages
  const from = Date.now(); let last, page, same = 0; while (Date.now() - from < 180_000) { page = (await s.api("GET", "/api/inbox?view=all&pageSize=50")).body; const now = JSON.stringify([page.total, page.decisions, page.preparing ?? false]); same = !page.preparing && now === last ? same + 1 : 0; if (same >= 6) break; last = now; await wait(500); }
  const read = (await s.api("GET", "/api/inbox?view=to-read&pageSize=50")).body;
  const settled = page.items.filter(i => !/^(ask|question)-/.test(i.link?.messageId ?? ""));
  return { preparing: page.preparing ?? false, filledMs: Date.now() - from, settled: settled.length, settledHash: hash(settled.map(i => [i.title, i.status, i.link?.threadId, i.link?.messageId]).sort()), bots: bots.length, chats: JSON.stringify(chats), inboxAll: page.total, needsYou: page.decisions, toRead: read.total, list: hash(page.items.map(i => [i.title, i.status, i.link?.threadId, i.link?.messageId])), titles: page.items.map(i => `${i.title}:${i.status}`).sort().join("; ") };
}
const show = v => { const { rows, ...rest } = v; return JSON.stringify(rest); };
try {
  mkdirSync(join(root, "worker-home"));
  // a used folder, by the new build's own server
  const base = join(root, "base"); let s = await start("tip", base, true); const threads = [];
  await s.api("POST", "/api/memory/action", { action: "configure", mode: "active" });
  for (const name of ["Alder", "Birch", "Cedar"]) {
    const { bot } = (await s.api("POST", "/api/bots", { name, modelSelection: { instanceId: "fixture", model: "fake-acp-model" } })).body; threads.push(bot.threadId);
    for (let i = 1; i <= 4; i++) { const text = `question ${i} for ${name}`; await s.api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text });
      for (const end = Date.now() + 60_000; Date.now() < end; await wait(200)) { const m = (await s.api("GET", `/api/threads/${bot.threadId}/messages?limit=100`)).body.messages, at = m.findIndex(x => x.text === text); if (at >= 0 && m.slice(at + 1).some(x => x.role === "bot" && x.text)) break; } }
    const r = await s.api("POST", "/api/routines", { name: `Tick ${name}`, prompt: "Log the time", botId: bot.id, enabled: false, schedule: { type: "interval", everyMinutes: 30, anchorAt: Date.now() }, timeoutMinutes: 20, permissionMode: "ask" });
    const ran = await s.api("POST", `/api/routines/${r.body.routine.id}/run`); for (const end = Date.now() + 60_000; Date.now() < end; await wait(200)) if ((await s.api("GET", "/api/routines")).body.runs.find(x => x.id === ran.body?.run?.id)?.status === "completed") break;
  }
  await wait(2000); await s.close();
  { const db = new DatabaseSync(join(base, ".murage", "messages.db")), put = (thread, m) => db.prepare("INSERT INTO messages(thread_id,id,at,role,kind,text,json) VALUES(?,?,?,?,?,?,?)").run(thread, m.id, m.at, "bot", m.kind, null, JSON.stringify({ role: "bot", ...m }));
    const at = Date.now(); threads.forEach((t, n) => {
      put(t, { id: `ask-${n}`, at: at + 1, kind: "options", card: { requestId: `req-${n}`, title: "Run a command", subtitle: "made-up", options: ["Allow", "Deny"], tool: "Bash" } });
      put(t, { id: `question-${n}`, at: at + 2, kind: "options", card: { requestId: `q-${n}`, title: "Which one?", question: "Which one?", options: ["One", "Two"] } });
      put(t, { id: `signin-${n}`, at: at + 3, kind: "activity", tool: { name: "Sign in needed", ok: false, authRequired: true } });
      put(t, { id: `digest-${n}`, at: at + 4, kind: "activity", actorKind: "murage", murage: { kind: "status", digestDay: "2026-12-24" }, tool: { name: "Daily digest", ok: true } }); });
    db.close(); }
  s = await start("tip", base); await wait(3000); await s.close(); s = await start("tip", base); const appSource = await inApp(s); await s.close();
  say("SOURCE file", show(inFile(join(base, ".murage")))); say("SOURCE app ", JSON.stringify(appSource));
  const variants = { control: "", foreign: `CREATE TABLE repair_notes(id INTEGER PRIMARY KEY, note TEXT); INSERT INTO repair_notes(note) VALUES('made-up one'),('made-up two'); CREATE INDEX repair_notes_by ON repair_notes(note); CREATE VIEW repair_view AS SELECT note FROM repair_notes; CREATE TRIGGER repair_trigger AFTER INSERT ON messages BEGIN INSERT INTO repair_notes(note) VALUES('seen'); END;`,
    recovered: `CREATE TABLE repair_notes(id INTEGER PRIMARY KEY, note TEXT); INSERT INTO repair_notes(note) VALUES('made-up'); CREATE TABLE lost_and_found(rootpgno INTEGER, pgno INTEGER, nfield INTEGER, id INTEGER, c0, c1, c2); INSERT INTO lost_and_found VALUES(0,7,3,1,'made-up fragment',NULL,NULL),(2,8,3,-1,25,0.25,'made-up fragment');`,
    unreadable: `CREATE TABLE repair_notes(id INTEGER PRIMARY KEY, note TEXT); INSERT INTO messages(thread_id,id,at,role,kind,text,json) SELECT thread_id,'unreadable-1',5,'user','text','t','not json' FROM messages LIMIT 1;` };
  const report = []; let baseline;
  for (const [variant, sql] of Object.entries(variants)) {
    const home = join(root, variant); cpSync(base, home, { recursive: true }); const data = join(home, ".murage");
    if (sql) { const db = new DatabaseSync(join(data, "messages.db")); db.exec(sql); db.exec("PRAGMA wal_checkpoint(TRUNCATE)"); db.close(); }
    const src = inFile(data); say(`--- ${variant} | source`, show(src));
    const old = worker("shipped", ["backup", "--data-dir", data, "--output", join(root, `${variant}-old.zip`)]);
    say(`${variant} | 1.0.26 asked to back up the same folder:`, JSON.stringify({ ok: old.ok, error: old.error, object: old.object, says: backupSkippedLines(old.skipped) }));
    for (const form of variant === "control" ? ["1.0.26 zip", "encrypted", "zip"] : ["encrypted", "zip"]) {
      const archive = form === "1.0.26 zip" ? join(root, `${variant}-old.zip`) : join(root, `${variant}.${form}`), made = form === "1.0.26 zip" ? old : form === "encrypted" ? worker("tip", ["backup-encrypted", "--data-dir", data, "--output", archive, "--age-tool", join(age, "age"), "--recipient", recipient, "--credential-policy", "preserve-in-encrypted-fidelity"], true) : worker("tip", ["backup", "--data-dir", data, "--output", archive]);
      check(`${variant} ${form} | new build makes the backup`, made.ok, JSON.stringify({ error: made.error, object: made.object, text: made.text })); say(`${variant} ${form} | new build says:`, JSON.stringify(backupSkippedLines(made.skipped)), "raw", JSON.stringify(made.skipped ?? null)); if (!made.ok) continue;
      const after = inFile(data); check(`${variant} ${form} | the source is untouched`, after.messagesHash === src.messagesHash && after.foreign.join() === src.foreign.join() && after.inboxHash === src.inboxHash);
      for (const which of ["shipped", "tip"]) {
        const name = `${variant} ${form} -> ${which === "tip" ? "475e" : "1.0.26"}`, target = join(root, `${variant}-${form.replace(" ", "-")}-${which}`), into = join(target, ".murage"); mkdirSync(target);
        const got = form === "encrypted" ? worker(which, ["restore-encrypted-new", "--data-dir", into, "--archive", archive, "--sha256", made.sha256, "--age-tool", join(age, "age")], true) : worker(which, ["restore", "--data-dir", into, "--archive", archive, "--sha256", made.sha256]);
        check(`${name} | restores`, got.ok, JSON.stringify({ error: got.error, object: got.object, path: got.path, text: got.text, status: got.status })); if (!got.ok) { report.push([name, "REFUSED " + got.error]); continue; }
        const f = inFile(into); say(`${name} | file`, show(f));
        const review = worker(which, ["review", "--data-dir", into]), on = review.ok ? worker(which, ["activate", "--data-dir", into, "--review-hash", review.reviewHash, "--acknowledge-notice", "yes"]) : review; check(`${name} | review and approve`, on.ok, JSON.stringify({ error: on.error, status: on.status }));
        let app = null; try { const r = await start(which, target); app = await inApp(r); await r.close(); } catch (e) { check(`${name} | server opens`, false, String(e)); }
        const end = inFile(into); say(`${name} | app `, JSON.stringify(app)); say(`${name} | file after the first start`, show(end));
        const readable = new Set(f.rows.map(r => r.thread_id + " " + r.id)), lost = src.rows.filter(r => !readable.has(r.thread_id + " " + r.id)).map(r => r.id), changed = f.rows.filter(r => src.rows.some(x => x.thread_id === r.thread_id && x.id === r.id && x.json !== r.json)).map(r => r.id);
        check(`${name} | every readable message is there`, lost.filter(i => i !== "unreadable-1").length === 0, `lost ${JSON.stringify(lost)} changed ${JSON.stringify(changed)}`);
        check(`${name} | no foreign object came along`, f.foreign.length === 0, f.foreign.join());
        if (app && !baseline) baseline = app; // 1.0.26's own backup of the healthy folder, restored by 1.0.26
        check(`${name} | app: the Inbox was filled`, app && !app.preparing);
        check(`${name} | app: same bots and chats as the source`, app && app.bots === appSource.bots && app.chats === appSource.chats);
        check(`${name} | app: every settled Inbox row as in the source`, app && app.settled === appSource.settled && app.settledHash === appSource.settledHash);
        check(`${name} | app: whole Inbox as 1.0.26 gives for its own backup`, app && baseline && app.inboxAll === baseline.inboxAll && app.needsYou === baseline.needsYou && app.toRead === baseline.toRead && app.list === baseline.list);
        report.push([name, `chats ${f.chats}/${src.chats}`, `messages ${f.messages}/${src.messages}`, `inbox file ${end.inbox}/${src.inbox}`, `app inbox ${app?.inboxAll}/${appSource.inboxAll}`, `settled rows ${app?.settled}/${appSource.settled}`, `needs you ${app?.needsYou}/${appSource.needsYou}`, `to read ${app?.toRead}/${appSource.toRead}`]);
      }
    }
  }
  say("=== TABLE (restored/source)"); for (const r of report) say(r.join(" | ")); say("reds", bad);
} catch (e) { say("STOPPED", e?.stack ?? e); bad++; }
process.exit(bad ? 1 : 0);
