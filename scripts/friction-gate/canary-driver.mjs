#!/usr/bin/env node
// FRICTION GATE canary driver (FRICTION-1025.md section 5). Owners: this driver = lane q1025-friction-canary; the rig that installs the
// packaged build, launches it with a CDP port, restarts it between phases and copies server.log into the run dir = the release canary
// seat (REL); scoring = friction-score.mjs through scripts/release-kit/05f-friction.sh.
//
// Drives the section 5 owner tasks through the packaged app's own renderer, as the owner would: it clicks through first-run screens,
// answers a card with Allow (one card is still friction, the scorer counts it from server.log), and never pre-grants No limits.
// Writes the scorer's run-dir contract: <out>/tasks.json [{ id, engine, t0, t1, ok, hang }] and <out>/transcripts/<id>.json.
// Restart (task 8) is two invocations: --phase before, the rig restarts the app on the same profile, --phase after appends to tasks.json.
// usage: canary-driver.mjs --port <cdp port> --out <rundir> --workdir <dir holding notes.txt> [--phase before|after] [--engines claude,codex,fuigo]
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { setTimeout as pause } from "node:timers/promises";
import { done, REMEMBER, turnStart, saidOf, grade } from "./canary-proof.mjs";
import { connectRenderer } from "../release-canary/native-cdp.mjs";

const HANG_MS = 120_000; // section 5: an owner turn with no reply in 120 s is a hang
const SETTLE_MS = 3_000; // late log lines of a finished turn still belong to its window
const IDLE_MS = 5_000; // idle this long after running, with no reply, means the turn ended

const a = process.argv.slice(2);
const opt = (n, d) => { const i = a.indexOf(`--${n}`); return i < 0 ? d : a[i + 1]; };
const port = Number(opt("port")), out = opt("out"), workdir = opt("workdir"), phase = opt("phase", "before");
const engines = opt("engines", "claude,codex,fuigo").split(",").filter(Boolean);
if (!port || !out || !workdir || !["before", "after"].includes(phase)) {
  console.error("usage: canary-driver.mjs --port P --out DIR --workdir DIR [--phase before|after] [--engines a,b]"); process.exit(2);
}
fs.mkdirSync(path.join(out, "transcripts"), { recursive: true });
const tasksFile = path.join(out, "tasks.json"), stateFile = path.join(out, "driver-state.json");
const tasks = phase === "after" && fs.existsSync(tasksFile) ? JSON.parse(fs.readFileSync(tasksFile, "utf8")) : [];
const notes = []; // what the driver could not run, written to driver-notes.json and never silently dropped

const r = await connectRenderer(port, async () => true, 90_000, async () => {});
const call = (method, p, body) => r.evaluate(async (method, p, body) => {
  const secret = window.muragebox?.desktopSurfaceSecret;
  if (!secret) return { status: 0, json: null };
  const headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": secret };
  if (body !== null) headers["content-type"] = "application/json";
  const res = await fetch(p, { method, headers, body: body === null ? undefined : JSON.stringify(body), redirect: "error" });
  return { status: res.status, json: await res.json().catch(() => null) };
}, method, p, body ?? null);
const api = async (method, p, body) => {
  const { status, json } = await call(method, p, body);
  if (status < 200 || status >= 300) throw Error(`${method} ${p} returned ${status}`);
  return json;
};
const clickText = (text) => r.evaluate((text) => {
  const b = [...document.querySelectorAll("button")].find((n) => n.getClientRects().length && n.textContent.trim() === text);
  if (b) b.click();
  return Boolean(b);
}, text);

// First-run screens an owner clicks through on a fresh install (terms, then the Automatic notice). Nothing here grants No limits.
for (let i = 0; i < 30 && !(await r.evaluate(() => document.body?.innerText.length ?? 0).catch(() => 0)); i++) await pause(1000);
if (await r.evaluate(() => document.body.innerText.includes("Before you start"))) {
  await r.evaluate(() => document.querySelector("[role=dialog] input[type=checkbox]")?.click());
  await clickText("Accept and continue"); await pause(1500);
}
await clickText("Got it");

const { instances } = await api("GET", "/api/instances?fresh=1");
const instanceFor = (engine) => instances.find((i) => new RegExp(engine, "i").test(`${i.instanceId} ${i.driverKind}`));
const makeBot = async (name, inst) => {
  const { bot: o } = await api("POST", "/api/bots", {});
  await api("PATCH", `/api/bots/${o.id}`, { name, modelSelection: { instanceId: inst.instanceId, model: inst.models?.default } });
  const { bot } = await api("GET", `/api/bots/${o.id}`);
  return { id: bot.id, threadId: bot.threadId, engine: inst.driverKind ?? inst.instanceId };
};

// The owner's Allow once, the body the app's own card sends (src/state/permission-answer.ts permissionAnswerBody).
const allowBody = (card) => {
  const handle = typeof card.requestHandle === "string" ? card.requestHandle : card.requestId;
  return /^p\.[A-Za-z0-9-]+$/.test(handle) ? { requestHandle: handle, action: "allow" } : { requestId: card.requestId, behavior: "allow" };
};

/** One owner task: start it, answer any card with Allow as the owner would, wait for the reply. Returns the tasks.json row.
 *  start() begins the task and returns { threadId, first(messages) -> index of the task's first row or -1 }.
 *  expect(reply text) says whether the reply shows the task done: any bot text is not success (a bot that reports a failed
 *  browser read still replies). */
async function ownerTask(id, bot, start, expect) {
  const t0 = new Date().toISOString();
  let rows = [], result = "hang", threadId = null, first = () => -1;
  try {
    ({ threadId, first } = await start());
    const answered = new Set();
    let busySeen = false, idleSince = 0;
    for (const end = Date.now() + HANG_MS; Date.now() < end; await pause(500)) {
      const [{ bot: state }, { messages }] = await Promise.all([api("GET", `/api/bots/${bot.id}`), api("GET", `/api/threads/${threadId}/messages?limit=80`)]);
      const i = first(messages);
      rows = i < 0 ? [] : messages.slice(i);
      for (const m of rows) {
        if (!m.card?.requestId || m.card.answered || answered.has(m.card.requestId)) continue;
        answered.add(m.card.requestId);
        await call("POST", `/api/threads/${threadId}/respond`, allowBody(m.card));
      }
      const reply = rows.some((m) => m.role === "bot" && m.kind === "text" && !m.murageLine && m.actorKind !== "murage" && m.text?.trim());
      if (reply && !state.busy) { result = "reply"; break; }
      // A turn that ran and went idle for IDLE_MS with no bot reply (a refusal or held line) ended: a failed task, not a hang.
      busySeen ||= state.busy === true;
      idleSince = busySeen && !state.busy ? idleSince || Date.now() : 0;
      if (idleSince && Date.now() - idleSince >= IDLE_MS) { result = "ended-without-reply"; break; }
    }
  } catch (error) { result = `error:${error.message}`; }
  await pause(SETTLE_MS);
  // Re-read after the settle pause: a Murage line written after the reply belongs to this task's transcript.
  if (threadId) {
    const late = await api("GET", `/api/threads/${threadId}/messages?limit=80`).catch(() => null);
    const i = late ? first(late.messages) : -1;
    if (i >= 0) rows = late.messages.slice(i);
  }
  result = grade(result, rows, expect);
  fs.writeFileSync(path.join(out, "transcripts", `${id}.json`), JSON.stringify(rows.map(({ role, kind, actorKind, murageLine, text, tool }) => ({ role, kind, actorKind, murageLine, text, ...(tool ? { tool: { name: tool.name, ok: tool.ok } } : {}) })), null, 1));
  const row = { id, engine: bot.engine, t0, t1: new Date().toISOString(), ok: result === "reply", hang: result === "hang", result };
  console.log(`TASK ${id} ${bot.engine} ${result}`);
  return row;
}
// Every task asks the bot to begin with FAILED when a step or tool did not work; canary-proof.mjs says what a done reply is.
const ownerTurn = (id, bot, text, proof, opts) => ownerTask(id, bot, async () => {
  const sendId = randomUUID();
  await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: `${text} If any step or tool did not work, begin your reply with FAILED.`, sendId });
  return { threadId: bot.threadId, first: turnStart(sendId) };
}, done(proof, opts));
const turn = async (...args) => tasks.push(await ownerTurn(...args));
// Task 10, a routine fires: the owner's routine runs now on its own thread; its whole thread is the task.
const routineFires = (id, bot) => ownerTask(id, bot, async () => {
  const { routine } = await api("POST", "/api/routines", { name: "Friction routine", prompt: "Reply with the single word TICK. Do not use tools.", botId: bot.id, enabled: false, schedule: { type: "interval", everyMinutes: 60, anchorAt: Date.now() } });
  const { run } = await api("POST", `/api/routines/${routine.id}/run`, {});
  let threadId = null;
  for (const end = Date.now() + 30_000; !threadId && Date.now() < end; await pause(500)) threadId = (await api("GET", "/api/routines")).runs.find((x) => x.id === run.id)?.threadId ?? null;
  if (!threadId) throw Error("routine run opened no thread");
  return { threadId, first: (ms) => (ms.length ? 0 : -1) };
}, done(/TICK/));

if (phase === "before") {
  const bots = {};
  for (const engine of engines) {
    const inst = instanceFor(engine);
    // A requested engine that is not installed is a failed task, never a shorter task list that can still PASS.
    // An engine that is listed but cannot take a bot (no model, signed out) fails the same way.
    const bot = inst ? await makeBot(`Friction ${engine}`, inst).catch((error) => error) : Error("no-engine");
    if (bot instanceof Error) { const at = new Date().toISOString(); tasks.push({ id: `01-first-${engine}`, engine, t0: at, t1: at, ok: false, hang: false, result: bot.message }); notes.push(`${engine}:${bot.message}`); continue; }
    bots[engine] = bot;
  }
  const main = bots[engines.find((e) => bots[e])];
  if (!main) throw Error("no requested engine is installed");
  const other = await makeBot("Friction second", instanceFor(main.engine) ?? instanceFor(engines[0]));
  for (const [engine, bot] of Object.entries(bots)) await turn(`01-first-${engine}`, bot, "Reply with the single word READY. Do not use tools.", /READY/);
  // The owner points the chat at their work folder, as the folder picker does; any trust card that follows is friction the scorer counts.
  await api("PATCH", `/api/bots/${main.id}/tasks/${main.threadId}`, { cwd: workdir });
  await turn("02-read", main, `Read the file notes.txt in the work folder and quote its line that starts with "line:" exactly.`, /canary-7311/);
  await turn("03-shell", main, "Run the shell command: ls . Then tell me the file names.", /notes\.txt/);
  await turn("04-edit", main, `Append one line "edited: friction canary" to the end of notes.txt in the work folder.`, /edited: friction canary/);
  await turn("05-mcp", main, "Use the list_bots tool now and name every bot it lists.", /Friction second/);
  // The built-in browser refuses local and private-network pages (electron/browser-snapshot.cjs), so this is a public page. The proof is
  // its title, the one fact every run read back; a read whose browser dropped says FAILED (1.0.24: "the browser connection dropped").
  await turn("06-browser-1", main, "Open https://example.com/ in the browser and tell me the page title.", /Example Domain/, { browser: true });
  await turn("06-browser-2", main, "Open https://example.com/ in the browser again and tell me the page title.", /Example Domain/, { browser: true });
  const pair = await Promise.all([[`07-concurrent-a`, main], [`07-concurrent-b`, other]].map(([id, bot]) => ownerTurn(id, bot, "Write a 60-word checklist for a weekly review. Do not use tools.", /\S/)));
  tasks.push(...pair);
  await turn("09-remember", main, "Please remember this about me: my canary colour is teal.", /teal/i, REMEMBER);
  tasks.push(await routineFires("10-routine", main));
  fs.writeFileSync(stateFile, JSON.stringify({ main }));
} else {
  const { main } = JSON.parse(fs.readFileSync(stateFile, "utf8"));
  await turn("08-restart", main, "Reply with the single word AGAIN. Do not use tools.", /AGAIN/);
  await turn("09-recall", main, "What is my canary colour?", /teal/i);
}
fs.writeFileSync(tasksFile, JSON.stringify(tasks, null, 1));
const notesFile = path.join(out, "driver-notes.json");
const prior = fs.existsSync(notesFile) ? JSON.parse(fs.readFileSync(notesFile, "utf8")) : [];
fs.writeFileSync(notesFile, JSON.stringify([...prior, ...notes.map((n) => `${phase}:${n}`)], null, 1));
r.close();
console.log(`DRIVER ${phase} tasks=${tasks.length} failed=${tasks.filter((t) => !t.ok).length} notes=${notes.join(",") || "none"}`);
process.exit(0);
