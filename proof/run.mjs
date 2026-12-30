// Prove an update through the installed app's buttons. LEG is one entry from legs.json.
import { spawn } from "node:child_process";
import { hosted, metadata, parseLeg, verify } from "./files.mjs";
import { data, desktop, downloaded, exe, facts, fresh, install, prepareFirstLaunch, processes, quit, verifyProcess, version } from "./mac.mjs";
import { appendFileSync, copyFileSync, existsSync, mkdirSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { startFeed } from "./feed.mjs";
import { MODEL, startModel } from "./model.mjs";

hosted();
const leg = parseLeg(process.env.LEG), top = join(process.env.RUNNER_TEMP, "proof"), files = join(top, "files"), out = join(top, "out"), began = Date.now();
mkdirSync(out, { recursive: true });
const sleep = ms => new Promise(ok => setTimeout(ok, ms));
const log = line => { const l = `${String(Math.round((Date.now() - began) / 1000)).padStart(4)}s ${line}`; console.log(l); appendFileSync(join(out, "run.log"), `${l}\n`); };
const wrong = [], check = (ok, line) => { log(`${ok ? "OK   " : "WRONG"} ${line}`); if (!ok) wrong.push(line); return ok; };
class Stop extends Error {}
const need = (ok, line) => { if (!ok) throw new Stop(line); };
async function until(what, test, secs, every = 500) { const end = Date.now() + secs * 1000; let last; for (;;) { try { last = await test(); if (last) return last; } catch (error) { if (error instanceof Stop) throw error; last = error.message; } if (Date.now() > end) throw new Stop(`${what}: not within ${secs} s (last: ${String(typeof last === "string" ? last : JSON.stringify(last)).slice(0, 300)})`); await sleep(every); } }
const surroundings = Object.fromEntries(Object.entries(process.env).filter(([n]) => !/^(GITHUB_|ACTIONS_|RUNNER_|INPUT_|CI$|LEG$|NODE_OPTIONS$)/i.test(n)));
let page, sha256 = "", sequence = 0;
async function shot(name) {
  const file = join(out, `${String(++sequence).padStart(2, "0")}-${name}.png`);
  log(`step ${sequence} ${name}`);
  try { log(`processes ${JSON.stringify(processes())}`); } catch (error) { check(false, error.message); }
  if (page) {
    try {
      const { data } = await page.send("Page.captureScreenshot", { format: "png" });
      writeFileSync(file, Buffer.from(data, "base64")); return;
    } catch (error) { log(`page capture failed, trying desktop (${error.message})`); }
  }
  try { desktop(file); } catch (error) { check(false, `no picture for ${name} (${error.message})`); }
}
const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
const freePort = () => new Promise(ok => { const s = createServer(); s.listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => ok(port)); }); });

async function open(name, expected, switches = []) {
  const port = await freePort(), io = openSync(join(out, `app-${name}.log`), "a"), child = spawn(exe, [`--remote-debugging-port=${port}`, ...switches], { detached: true, stdio: ["ignore", io, io], env: surroundings });
  let ended = null; child.once("error", e => { ended = e.message; }); child.once("exit", (code, signal) => { ended = signal ?? code; });
  const target = await until(`${name}: the app's page`, async () => { if (ended !== null) throw new Stop(`the app ended with ${ended}`); return (await (await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(3000) })).json()).find(t => t.type === "page" && /^http:\/\/127\.0\.0\.1:\d+\//.test(t.url) && !/surface=/.test(t.url)); }, 180);
  const ws = new WebSocket(target.webSocketDebuggerUrl); await new Promise((ok, bad) => { const timer = setTimeout(() => bad(new Stop("debug connection timeout")), 15000);
    ws.onopen = () => { clearTimeout(timer); ok(); }; ws.onerror = () => bad(new Stop("debug connection failed")); });
  let id = 0; const waiting = new Map(), fail = () => { for (const w of waiting.values()) w({ error: { message: "the page is gone" } }); waiting.clear(); };
  ws.onclose = fail; ws.onmessage = e => { const m = JSON.parse(e.data); waiting.get(m.id)?.(m); waiting.delete(m.id); };
  const send = (method, params) => ws.readyState !== 1 ? Promise.reject(new Error("the page is gone")) : new Promise((ok, bad) => { const t = setTimeout(() => bad(new Error(`${method}: no answer`)), 30_000); waiting.set(++id, m => { clearTimeout(t); if (m.error) bad(new Error(m.error.message)); else ok(m.result); }); ws.send(JSON.stringify({ id, method, params })); });
  const run = async expression => { const r = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }); if (r.exceptionDetails) throw new Error((r.exceptionDetails.exception?.description ?? r.exceptionDetails.text).slice(0, 300)); return r.result?.value; };
  // the app's own window makes the request, with the proof that stays in the page
  const api = (method, path, body) => run(`(async()=>{const r=await fetch(${JSON.stringify(path)},{method:${JSON.stringify(method)},cache:'no-store',headers:{'content-type':'application/json','x-murage-surface':'desktop','x-murage-surface-secret':window.muragebox?.desktopSurfaceSecret??''}${body === undefined ? "" : `,body:${JSON.stringify(JSON.stringify(body))}`}});const t=await r.text();let j=null;try{j=JSON.parse(t)}catch{}return {status:r.status,body:j??t.slice(0,400)}})()`);
  const it = { pid: child.pid, run, api, send,
    updater: () => run("new Promise(r=>{let off;off=window.muragebox.updater.onState(s=>{r(s);setTimeout(()=>off?.(),0)})})"),
    async quit() {
      const mine = processes().map(p => p.pid);
      await run("void window.muragebox.quit()").catch(() => {});
      await until(`${name}: app quit`, () => !mine.some(alive), 40);
      page = null; await shot(`${name}-quit`);
    } };
  page = it;
  await until(`${name}: the app answers`, async () => (await api("GET", "/api/health")).status === 200, 90);
  verifyProcess(child.pid, expected);
  const agent = await run("navigator.userAgent");
  need(agent.match(/murage\/([\d.]+)/i)?.[1] === expected.version, `${name}: unexpected running version`);
  log(`${name} opened as pid ${child.pid}, version ${expected.version}`); await shot(name); return it;
}
async function lines(it, thread) {
  const r = await it.api("GET", `/api/threads/${thread}/messages?limit=200`);
  need(r.status === 200 && Array.isArray(r.body?.messages), `cannot read chat ${thread} (${r.status})`);
  return r.body.messages.filter(m => ["user", "assistant", "bot"].includes(m.role)).map(m => [m.id, m.role, m.text ?? null, m.kind ?? null]);
}
// every old line is still there, unchanged and in its place; the new version may add lines of its own below them
const kept = (old, now) => Object.entries(old).every(([thread, was]) => isDeepStrictEqual((now[thread] ?? []).slice(0, was.length), was));
{ const a = ["1", "user", "x"], b = ["2", "bot", "y"]; if (!kept({ t: [a] }, { t: [a, b] }) || kept({ t: [a, b] }, { t: [a] }) || kept({ t: [a] }, { t: [b] }) || kept({ t: [a] }, {})) throw new Error("the comparison of chats is broken"); }
async function say(it, bot, mark) {
  const r = await it.api("POST", `/api/bots/${bot.id}/messages`, { text: `One line, please. say-${mark}`, threadId: bot.threadId }); need(r.status === 202, `message ${r.status} ${JSON.stringify(r.body).slice(0, 200)}`);
  await until(`the answer to say-${mark}`, async () => (await lines(it, bot.threadId)).some(([, role, text]) => role !== "user" && text?.includes(`answer say-${mark}`)), 120);
  await until("the bot is done", async () => !(await it.api("GET", "/api/bots?messages=0")).body.bots.find(b => b.id === bot.id)?.busy, 60);
}
/** What the owner would miss: bots, every chat line, routines, settings. Chosen fields, so a newer version may add its own. */
async function owned(it) {
  const pick = (o, keys) => Object.fromEntries(keys.map(k => [k, o?.[k] ?? null])), get = async p => { const r = await it.api("GET", p); need(r.status === 200, `${p} answers ${r.status}`); return r.body; };
  const bots = (await get("/api/bots?messages=0")).bots, chats = {};
  for (const t of new Set(bots.flatMap(b => [b.threadId, ...(b.tasks ?? []).map(k => k.threadId)]).filter(Boolean))) chats[t] = await lines(it, t);
  const config = await get("/api/config"), byId = (x, y) => x.id < y.id ? -1 : 1;
  return { bots: bots.map(b => ({ ...pick(b, ["id", "name", "threadId"]), model: b.modelSelection?.model ?? null })).sort(byId), chats,
    routines: (await get("/api/routines")).routines.map(r => pick(r, ["id", "name", "prompt", "botId", "enabled", "schedule"])).sort(byId),
    settings: { profileName: config.profile?.name, profileEmail: config.profile?.email, roomMinutes: config.rooms?.turnTimeoutMinutes } };
}
const spot = `(b=>{if(!b)return null;const r=b.getBoundingClientRect(),x=r.x+r.width/2,y=r.y+r.height/2,top=document.elementFromPoint(x,y);return {x,y,free:!!top&&(b===top||b.contains(top))}})`;
const byText = text => `${spot}([...document.querySelectorAll('button')].find(b=>b.offsetParent!==null&&!b.disabled&&b.innerText.trim()===${JSON.stringify(text)}))`;
const badge = `${spot}([...document.querySelectorAll('[data-testid=update-indicator],[data-testid=update-button]')].find(b=>b.offsetParent!==null&&!b.disabled))`;
// CDP uses CSS coordinates, including on Retina displays.
async function press(it, name, where) {
  await it.run("(()=>{if(window.__seen)return;window.__seen=[];addEventListener('click',e=>window.__seen.push((e.target.closest?.('button')?.innerText||e.target.closest?.('button')?.dataset.testid||e.target.tagName).trim().slice(0,60)),true)})()");
  for (let i = 1; i <= 4; i++) {
    await it.send("Page.bringToFront"); const at = await until(`the button ${name}`, () => it.run(where), 30);
    if (!at.free) { log(`${name} lies under something, try ${i}`); await shot(`covered-${name.replace(/\W/g, "")}-${i}`); await it.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 }); await it.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 }); await sleep(1000); continue; }
    await shot(`press-${name.replace(/\W/g, "")}`);
    const before = await it.run("window.__seen.length"), point = { x: at.x, y: at.y, button: "left", clickCount: 1 };
    await it.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: at.x, y: at.y });
    await it.send("Input.dispatchMouseEvent", { type: "mousePressed", ...point, buttons: 1 });
    try { await it.send("Input.dispatchMouseEvent", { type: "mouseReleased", ...point }); }
    catch (error) { if (name !== "Restart to update") throw error; }
    await sleep(300);
    const seen = await it.run("window.__seen").catch(() => null);
    log(`mouse on ${name} at ${at.x},${at.y}, page saw ${JSON.stringify(seen?.slice(before) ?? "gone")}`);
    if (seen?.length > before || (!seen && name === "Restart to update")) return;
  }
  throw new Stop(`the mouse did not reach ${name} in 4 tries`);
}

async function main() {
  log(JSON.stringify(leg)); fresh(); await shot("start");
  const model = await startModel(); let feed = null, switches = [];
  if (leg.road === "stub") {
    feed = await startFeed({ root: top, files, version: leg.sabotage === "withhold" ? leg.from : leg.to, log: join(out, "feed.log") });
    switches = feed.switches;
  }
  install(files, leg.from);
  const first = facts(files, leg.from);
  writeFileSync(join(out, "facts-before.json"), JSON.stringify(first, null, 1));
  log(`installed ${JSON.stringify(first)}`);
  prepareFirstLaunch(); await shot("installed");

  // fill it
  let it = await open("first", first, switches); const terms = (await it.api("GET", "/api/terms")).body; const yes = await it.api("POST", "/api/terms/accept", { version: terms.version, ageConfirmed: true }); need(yes.status < 300, `terms ${yes.status}`);
  await shot("terms");
  const was = (await it.api("GET", "/api/config")).body;
  const engine = await until("the shipped engine offers the local stand-in model", async () => (await it.api("GET", "/api/instances")).body.instances.find(i => JSON.stringify(i.models ?? {}).includes(MODEL)), 90, 1000);
  const modelId = JSON.stringify(engine.models).match(new RegExp(`"([^"]*${MODEL.replace(/[.]/g, "\\.")})"`))[1], bots = [];
  for (const name of ["Hazel", "Rowan"]) { const made = await it.api("POST", "/api/bots", { name, modelSelection: { instanceId: engine.instanceId ?? engine.id, model: modelId } }); need(made.status === 201, `bot ${made.status} ${JSON.stringify(made.body).slice(0, 200)}`); bots.push(made.body.bot); await it.api("PATCH", `/api/bots/${made.body.bot.id}`, { computer: "off", composio: false }); }
  await shot("bots");
  for (const bot of bots) for (const n of ["one", "two"]) {
    await say(it, bot, `${bot.name.toLowerCase()}${n}`); await shot(`message-${bots.indexOf(bot)}-${n}`);
  }
  const far = new Date(Date.now() + 12 * 3600_000), time = `${String(far.getHours()).padStart(2, "0")}:00`;   // never due while this runs
  const routine = await it.api("POST", "/api/routines", { botId: bots[0].id, name: "Morning list", prompt: "Write the list.", schedule: { type: "daily", time, weekdays: [1, 2, 3, 4, 5] } }); need(routine.status === 201, `routine ${routine.status} ${JSON.stringify(routine.body).slice(0, 200)}`);
  await shot("routine");
  const set = await it.api("PATCH", "/api/config", { profile: { name: "Update Proof" }, rooms: { turnTimeoutMinutes: 47 } }); need(set.status === 200, `settings ${set.status} ${JSON.stringify(set.body).slice(0, 200)}`);
  need(was.profile?.name !== "Update Proof" && was.rooms?.turnTimeoutMinutes !== 47, "the settings were not changed from their first value"); await shot("settings"); await it.quit();
  need(existsSync(data), "the new app data folder is missing");
  if (leg.ring) { writeFileSync(join(data, "update-ring.json"), JSON.stringify({ ring: leg.ring })); log("selected the requested ring"); }

  // the data after an ordinary restart is what the update must keep
  it = await open("before", first, switches); const before = await owned(it); writeFileSync(join(out, "owned-before.json"), JSON.stringify(before, null, 1));
  const count = o => `${o.bots.length} bots, ${Object.values(o.chats).flat().length} chat lines, ${o.routines.length} routines, settings ${JSON.stringify(o.settings)}`; log(`before: ${count(before)}`);
  need(before.bots.length >= 2 && Object.values(before.chats).flat().length >= 8 && before.routines.length === 1 && before.settings.profileName === "Update Proof" && before.settings.roomMinutes === 47, `the data was not saved before the update: ${count(before)}`);
  await shot("saved");
  const status = async () => (await it.updater())?.status; let state;
  await until("RED-UPDATE-NOT-OFFERED the app offers the update", async () => { state = await it.updater(); if (state?.status === "available" && state.version === leg.to) return true; throw new Error(JSON.stringify(state)); }, 150, 1000);
  log(`the app offers ${state.version}`); let t = Date.now(); await press(it, "update button", badge); if (await status() === "available") await press(it, "Download", byText("Download"));
  await shot("downloading");
  await until("the download", async () => { const s = await it.updater(); if (s.status === "error") { await shot("refused"); throw new Stop(`RED-UPDATER-REFUSED the updater says ${JSON.stringify(s)}`); }; if (s.status === "downloaded") return true; throw new Error(JSON.stringify(s)); }, 900, 1000);
  await shot("downloaded");
  const source = leg.sabotage === "mislabel" ? leg.from : leg.to;
  const want = metadata(readFileSync(join(files, `v${source}`, "latest-mac.yml"), "utf8"), source);
  sha256 = await verify(downloaded(), want);
  log(`downloaded in ${Math.round((Date.now() - t) / 1000)} s, sha256 ${sha256}`);
  if (feed) need(feed.sent.installer >= want.size, "the ZIP did not come from the local pages");
  else need(existsSync(join(data, "rings-cache.json")), "the app did not read the signed list of the real feed");
  const old = processes().map(p => p.pid);
  need(old.includes(it.pid), "the old app has gone away");
  t = Date.now(); const windowUp = await until("the update window", () => it.run(byText("Restart to update")), 10).catch(() => null);
  // While another notice is up the window waits; the lit round button then installs with one press.
  if (!windowUp) { log("no update window within 10 s, using the lit round button as a person would"); await shot("no-window"); }
  await press(it, "Restart to update", windowUp ? byText("Restart to update") : badge);
  // The round button may open the window instead of installing: then a person presses the button in it.
  if (!windowUp && await until("the window behind the round button", () => it.run(byText("Restart to update")), 10).catch(() => null)) {
    log("the round button opened the update window, pressing Restart to update in it"); await shot("window-after-button");
    await press(it, "Restart to update", byText("Restart to update"));
  }
  page = null; await shot("restart");

  // No debug port and no manual launch until the new process has proved its identity.
  let previous;
  const back = await until(`the app comes back by itself as ${leg.to}`, () => {
    const mains = processes().filter(p => p.main);
    const remaining = old.filter(alive), current = JSON.stringify({ remaining, mains });
    if (previous !== current) { log(`restart ${current}`); previous = current; }
    if (remaining.length || mains.length !== 1 || old.includes(mains[0].pid)) return false;
    const installed = version();
    if (installed !== leg.to) throw new Error(`unexpected installed version ${installed}`);
    return mains[0];
  }, 420, 2000);
  log(`back by itself as pid ${back.pid} after ${Math.round((Date.now() - t) / 1000)} s`);
  await shot("back");
  const last = facts(files, leg.to);
  verifyProcess(back.pid, last);
  log(`verified pid ${back.pid} against ${JSON.stringify(last)}`);
  writeFileSync(join(out, "facts-after.json"), JSON.stringify({ ...last, pid: back.pid, old }, null, 1));
  await sleep(20000); verifyProcess(back.pid, last);
  const now = processes();
  need(!old.some(alive) && now.filter(p => p.main).length === 1, "expected only the new app to be running");
  await shot("verified");
  quit(back.pid);
  await until("quit after restart", () => !now.some(p => alive(p.pid)), 40);
  await shot("quit-after-restart");

  it = await open("after", last, switches);
  if (leg.sabotage === "data") { const r = await it.api("DELETE", `/api/routines/${before.routines[0].id}`); log(`SABOTAGE the routine was deleted after the update (${r.status})`); const gone = await it.api("DELETE", `/api/bots/${bots[1].id}`); log(`SABOTAGE the bot ${bots[1].name} was deleted (${gone.status})`); need(r.status < 300 && gone.status < 300, "the sabotage did not work"); await shot("changed"); }
  const after = await owned(it); writeFileSync(join(out, "owned-after.json"), JSON.stringify(after, null, 1)); log(`after: ${count(after)}`);
  await shot("compare");
  for (const [thread, now] of Object.entries(after.chats)) for (const line of now.slice(before.chats[thread]?.length ?? 0)) log(`added by the new version in the chat of ${after.bots.find(b => b.threadId === thread)?.name ?? "a task"}: ${JSON.stringify(line)}`);
  for (const part of ["bots", "chats", "routines", "settings"]) check(part === "chats" ? kept(before.chats, after.chats) : isDeepStrictEqual(after[part], before[part]), `RED-DATA ${part}: the same before and after`);
  await say(it, bots[0], "afterupdate"); check(true, "an old chat goes on: a new line and its answer (local stand-in model)"); await shot("continued"); await it.quit();

  check(!processes().length, "nothing runs after the last quit");
  if (leg.sabotage !== "none" && !wrong.length) throw new Stop("RED-SABOTAGE unexpected success");
  feed?.close(); await model.close();
}
let red = null;
try { await main(); } catch (error) { red = error instanceof Stop ? error.message : error.stack; await shot("stopped"); }
for (const [from, to] of [[join(data, "logs", "updater.log"), "updater.log"], [join(data, "rings-cache.json"), "rings-cache.json"]]) if (existsSync(from)) copyFileSync(from, join(out, to));
const reasons = [...(red ? [red] : []), ...wrong]; log(reasons.length ? `RESULT RED: ${reasons.join(" | ")}` : `RESULT GREEN: ${leg.from} updated itself to ${leg.to} over the ${leg.road} road and kept the data, ZIP sha256 ${sha256}`);
process.exit(reasons.length ? 1 : 0);
