// One signed Murage, installed on a new runner, filled with data through its own window, updated by its own buttons (real mouse), compared.
// Ends 0 only when every check held; the last line names what did not. LEG: see legs.json.
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { appendFileSync, copyFileSync, createReadStream, existsSync, mkdirSync, openSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { startFeed } from "./feed.mjs";
import { MODEL, startModel } from "./model.mjs";

if (process.env.RUNNER_ENVIRONMENT !== "github-hosted" || process.platform !== "win32") throw new Error("only on a GitHub-hosted Windows runner: this installs Murage and changes trusted certificates");
const leg = { installer: "", feedfile: "", ring: "", sabotage: "none", ...JSON.parse(process.env.LEG) }, top = join(process.env.RUNNER_TEMP, "proof"), files = join(top, "files"), out = join(top, "out"), began = Date.now();
if (!["none", "withhold", "data", "mislabel"].includes(leg.sabotage)) throw new Error(`not a sabotage: ${leg.sabotage}`);
if (["withhold", "mislabel"].includes(leg.sabotage) && leg.road !== "stub") throw new Error("this sabotage needs the stub road");
if (!["", "internal"].includes(leg.ring)) throw new Error(`not a ring: ${leg.ring}`);
mkdirSync(out, { recursive: true });
const { LOCALAPPDATA, APPDATA } = process.env, exe = join(LOCALAPPDATA, "Programs", "Murage", "Murage.exe"), data = join(APPDATA, "Murage");
const setup = v => join(files, `v${v}`, `Murage-${v}-setup.exe`), sleep = ms => new Promise(ok => setTimeout(ok, ms));
const log = line => { const l = `${String(Math.round((Date.now() - began) / 1000)).padStart(4)}s ${line}`; console.log(l); appendFileSync(join(out, "run.log"), `${l}\n`); };
const wrong = [], check = (ok, line) => { log(`${ok ? "OK   " : "WRONG"} ${line}`); if (!ok) wrong.push(line); return ok; };
class Stop extends Error {}
const need = (ok, line) => { if (!ok) throw new Stop(line); };
async function until(what, test, secs, every = 500) { const end = Date.now() + secs * 1000; let last; for (;;) { try { last = await test(); if (last) return last; } catch (error) { if (error instanceof Stop) throw error; last = error.message; } if (Date.now() > end) throw new Stop(`${what}: not within ${secs} s (last: ${String(typeof last === "string" ? last : JSON.stringify(last)).slice(0, 300)})`); await sleep(every); } }
// the app and Windows PowerShell get a person's surroundings, not the runner's
const surroundings = Object.fromEntries(Object.entries(process.env).filter(([n]) => !/^(GITHUB_|ACTIONS_|RUNNER_|INPUT_|CI$|LEG$|NODE_OPTIONS$|PSModulePath$)/i.test(n)));
const win = (verb, ...args) => JSON.parse(execFileSync("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", join(import.meta.dirname, "win.ps1"), verb, ...args.map(String)], { encoding: "utf8", env: { ...surroundings, PROOF_PASS: pass }, timeout: 120_000 }).trim());
const pass = randomUUID(), shot = name => { try { win("shot", join(out, `${name}.png`)); } catch (error) { log(`no picture ${name}: ${error.message.slice(0, 200)}`); } };
const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
const sum = async (file, kind, form) => { const h = createHash(kind); for await (const part of createReadStream(file)) h.update(part); return h.digest(form); }; let sha256 = "";
const freePort = () => new Promise(ok => { const s = createServer(); s.listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => ok(port)); }); });

async function open(name, switches = []) {
  const port = await freePort(), io = openSync(join(out, `app-${name}.log`), "a"), child = spawn(exe, [`--remote-debugging-port=${port}`, ...switches], { detached: true, stdio: ["ignore", io, io], env: surroundings });
  let ended = null; child.once("exit", code => { ended = code; });
  const target = await until(`${name}: the app's page`, async () => { if (ended !== null) throw new Error(`the app ended with ${ended}`); return (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()).find(t => t.type === "page" && /^http:\/\/127\.0\.0\.1:\d+\//.test(t.url) && !/surface=/.test(t.url)); }, 180);
  const ws = new WebSocket(target.webSocketDebuggerUrl); await new Promise((ok, bad) => { ws.onopen = ok; ws.onerror = bad; });
  let id = 0; const waiting = new Map(), fail = () => { for (const w of waiting.values()) w({ error: { message: "the page is gone" } }); waiting.clear(); };
  ws.onclose = fail; ws.onmessage = e => { const m = JSON.parse(e.data); waiting.get(m.id)?.(m); waiting.delete(m.id); };
  const send = (method, params) => ws.readyState !== 1 ? Promise.reject(new Error("the page is gone")) : new Promise((ok, bad) => { const t = setTimeout(() => bad(new Error(`${method}: no answer`)), 30_000); waiting.set(++id, m => { clearTimeout(t); if (m.error) bad(new Error(m.error.message)); else ok(m.result); }); ws.send(JSON.stringify({ id, method, params })); });
  const run = async expression => { const r = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }); if (r.exceptionDetails) throw new Error((r.exceptionDetails.exception?.description ?? r.exceptionDetails.text).slice(0, 300)); return r.result?.value; };
  // the app's own window makes the request, with the proof that stays in the page
  const api = (method, path, body) => run(`(async()=>{const r=await fetch(${JSON.stringify(path)},{method:${JSON.stringify(method)},cache:'no-store',headers:{'content-type':'application/json','x-murage-surface':'desktop','x-murage-surface-secret':window.muragebox?.desktopSurfaceSecret??''}${body === undefined ? "" : `,body:${JSON.stringify(JSON.stringify(body))}`}});const t=await r.text();let j=null;try{j=JSON.parse(t)}catch{}return {status:r.status,body:j??t.slice(0,400)}})()`);
  const it = { pid: child.pid, run, api, send,
    updater: () => run("new Promise(r=>{let off;off=window.muragebox.updater.onState(s=>{r(s);setTimeout(()=>off?.(),0)})})"),
    async quit() { const mine = win("procs").filter(p => !p.background).map(p => p.pid); await run("void window.muragebox.quit()").catch(() => {}); await until(`${name}: every process of the app ends after its own quit`, () => !mine.some(alive), 40); log(`${name}: quit, ${mine.length} processes ended`); } };
  await until(`${name}: the app answers`, async () => (await api("GET", "/api/health")).status === 200, 90);
  log(`${name}: open, pid ${child.pid}, ${await run("navigator.userAgent.match(/murage\\/[\\d.]+/i)?.[0]")}`); return it;
}
const lines = async (it, thread) => ((await it.api("GET", `/api/threads/${thread}/messages?limit=200`)).body?.messages ?? []).filter(m => ["user", "assistant", "bot"].includes(m.role)).map(m => [m.id, m.role, m.text ?? null, m.kind ?? null]);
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
const spot = `(b=>{if(!b)return null;const r=b.getBoundingClientRect(),x=r.x+r.width/2,y=r.y+r.height/2,top=document.elementFromPoint(x,y),k=devicePixelRatio;return {x:Math.round((screenX+(outerWidth-innerWidth)/2+x)*k),y:Math.round((screenY+(outerHeight-innerHeight)+y)*k),free:!!top&&(b===top||b.contains(top))}})`;
const byText = text => `${spot}([...document.querySelectorAll('button')].find(b=>b.offsetParent!==null&&!b.disabled&&b.innerText.trim()===${JSON.stringify(text)}))`;
const badge = `${spot}([...document.querySelectorAll('[data-testid=update-indicator],[data-testid=update-button]')].find(b=>b.offsetParent!==null&&!b.disabled))`;
/** A real mouse click on a place in the window; it counts only when the page itself saw it. */
async function press(it, name, where) {
  await it.run("(()=>{if(window.__seen)return;window.__seen=[];addEventListener('click',e=>window.__seen.push((e.target.closest?.('button')?.innerText||e.target.closest?.('button')?.dataset.testid||e.target.tagName).trim().slice(0,60)),true)})()");
  for (let i = 1; i <= 4; i++) {
    win("front", it.pid); const at = await until(`the button ${name}`, () => it.run(where), 30);
    if (!at.free) { log(`${name} lies under something, try ${i}`); shot(`covered-${name.replace(/\W/g, "")}-${i}`); await it.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 }); await it.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 }); await sleep(1000); continue; }
    shot(`press-${name.replace(/\W/g, "")}`); const before = await it.run("window.__seen.length"), under = win("click", at.x, at.y); await sleep(300);
    const seen = await it.run("window.__seen").catch(() => null); log(`mouse on ${name} at ${at.x},${at.y}; the window there is ${under.name}; the page saw ${JSON.stringify(seen?.slice(before) ?? "gone")}`);
    if (!seen || seen.length > before) return;
  }
  throw new Stop(`the mouse did not reach ${name} in 4 tries`);
}
const publisher = /(^|, )O="Ferrox Labs, LLC"/, setups = () => { const dir = join(LOCALAPPDATA, "murage-updater", "pending"); return existsSync(dir) ? readdirSync(dir).filter(n => /^Murage.*\.exe$/i.test(n)).map(n => join(dir, n)) : []; };

async function main() {
  log(JSON.stringify(leg)); const model = await startModel(); let feed = null, switches = [];
  need(!existsSync(exe) && !existsSync(data), "Murage or its data is already on this runner");
  if (leg.road === "stub") {
    const pfx = join(top, "feed.pfx"); win("cert", pfx);
    feed = await startFeed({ pfx, passphrase: pass, files, version: leg.sabotage === "withhold" ? leg.from : leg.to, log: join(out, "feed.log") }); switches = feed.switches;
  }
  for (const v of new Set([leg.from, leg.sabotage === "mislabel" ? leg.from : leg.to])) { const s = win("signature", setup(v)); need(s.startsWith("Valid ") && publisher.test(s), `the setup of ${v} is not signed by the publisher: ${s}`); }
  let t = Date.now(); const installed = spawnSync(setup(leg.from), ["/S"], { env: surroundings, timeout: 600_000 }); const first = win("facts"); writeFileSync(join(out, "facts-before.json"), JSON.stringify(first, null, 1));
  need(installed.status === 0 && first.version?.startsWith(leg.from), `the install of ${leg.from} ended ${installed.status}, version ${first.version}`); log(`installed ${first.version} in ${Math.round((Date.now() - t) / 1000)} s, uninstall entries ${JSON.stringify(first.uninstall)}`);

  // fill it
  let it = await open("first", switches); const terms = (await it.api("GET", "/api/terms")).body; const yes = await it.api("POST", "/api/terms/accept", { version: terms.version, ageConfirmed: true }); need(yes.status < 300, `terms ${yes.status}`);
  const was = (await it.api("GET", "/api/config")).body;
  const engine = await until("the shipped engine offers the local stand-in model", async () => (await it.api("GET", "/api/instances")).body.instances.find(i => /fuigo/i.test(i.driverKind ?? i.driver ?? i.instanceId ?? "") && JSON.stringify(i.models ?? {}).includes(MODEL)), 90, 1000);
  const modelId = JSON.stringify(engine.models).match(new RegExp(`"([^"]*${MODEL.replace(/[.]/g, "\\.")})"`))[1], bots = [];
  for (const name of ["Hazel", "Rowan"]) { const made = await it.api("POST", "/api/bots", { name, modelSelection: { instanceId: engine.instanceId ?? engine.id, model: modelId } }); need(made.status === 201, `bot ${made.status} ${JSON.stringify(made.body).slice(0, 200)}`); bots.push(made.body.bot); await it.api("PATCH", `/api/bots/${made.body.bot.id}`, { computer: "off", composio: false }); }
  for (const bot of bots) for (const n of ["one", "two"]) await say(it, bot, `${bot.name.toLowerCase()}${n}`);
  const far = new Date(Date.now() + 12 * 3600_000), time = `${String(far.getHours()).padStart(2, "0")}:00`;   // never due while this runs
  const routine = await it.api("POST", "/api/routines", { botId: bots[0].id, name: "Morning list", prompt: "Write the list.", schedule: { type: "daily", time, weekdays: [1, 2, 3, 4, 5] } }); need(routine.status === 201, `routine ${routine.status} ${JSON.stringify(routine.body).slice(0, 200)}`);
  const set = await it.api("PATCH", "/api/config", { profile: { name: "Update Proof" }, rooms: { turnTimeoutMinutes: 47 } }); need(set.status === 200, `settings ${set.status} ${JSON.stringify(set.body).slice(0, 200)}`);
  need(was.profile?.name !== "Update Proof" && was.rooms?.turnTimeoutMinutes !== 47, "the settings were not changed from their first value"); await it.quit();
  if (leg.ring) { writeFileSync(join(data, "update-ring.json"), '{"ring":"internal"}'); log("joined the internal ring"); }

  // the data after an ordinary restart is what the update must keep
  it = await open("before", switches); const before = await owned(it); writeFileSync(join(out, "owned-before.json"), JSON.stringify(before, null, 1));
  const count = o => `${o.bots.length} bots, ${Object.values(o.chats).flat().length} chat lines, ${o.routines.length} routines, settings ${JSON.stringify(o.settings)}`; log(`before: ${count(before)}`);
  need(before.bots.length >= 2 && Object.values(before.chats).flat().length >= 8 && before.routines.length === 1 && before.settings.profileName === "Update Proof" && before.settings.roomMinutes === 47, `the data was not saved before the update: ${count(before)}`);
  const status = async () => (await it.updater())?.status; let state;
  await until("RED-UPDATE-NOT-OFFERED the app offers the update", async () => { state = await it.updater(); if (state?.status === "available" && state.version === leg.to) return true; throw new Error(JSON.stringify(state)); }, 150, 1000);
  log(`the app offers ${state.version}`); t = Date.now(); await press(it, "update button", badge); if (await status() === "available") await press(it, "Download", byText("Download"));
  await until("the download", async () => { const s = await it.updater(); if (s.status === "error") { shot("refused"); throw new Stop(`RED-UPDATER-REFUSED the updater says ${JSON.stringify(s)}`); }; if (s.status === "downloaded") return true; throw new Error(JSON.stringify(s)); }, 900, 1000);
  const got = setups(), want = readFileSync(join(files, `v${leg.to}`, "latest.yml"), "utf8").match(/^sha512: (.+)$/m)[1].trim(); log(`downloaded in ${Math.round((Date.now() - t) / 1000)} s: ${got.join(", ")}`);
  need(got.length === 1 && await sum(got[0], "sha512", "base64") === want, "the downloaded setup is not the signed file of this version; Restart was not pressed");
  sha256 = await sum(got[0], "sha256", "hex"); log(`its sha256 is ${sha256}`);
  if (feed) need(feed.sent.installer > 0, "the setup did not come from the local pages"); else need(existsSync(join(data, "rings-cache.json")), "the app did not read the signed list of the real feed");
  const old = win("procs").filter(p => !p.background).map(p => p.pid); t = Date.now(); const windowUp = await until("the update window", () => it.run(byText("Restart to update")), 10).catch(() => null);
  // While another notice is up the window waits; the lit round button then installs with one press (Sidebar.tsx, status "downloaded").
  if (!windowUp) { log("no update window within 10 s, using the lit round button as a person would"); shot("no-window"); }
  await (windowUp ? press(it, "Restart to update", byText("Restart to update")) : press(it, "lit update button", badge));

  // it must close, install and come back by itself
  const back = await until(`the app comes back by itself as ${leg.to}`, () => { const p = win("procs").find(p => p.main && !old.includes(p.pid)); const f = p && win("facts"); if (p && f.version?.startsWith(leg.to)) return p; throw new Error(`${p ? `running, version ${f.version}` : "no new main process"}`); }, 420, 2000);
  log(`back by itself as pid ${back.pid} after ${Math.round((Date.now() - t) / 1000)} s`); await sleep(20_000); shot("back"); check(alive(back.pid), "the app that came back is still running 20 s later");
  const now = win("procs"); for (const p of now.filter(p => !/--type=/.test(p.line))) log(`runs: pid ${p.pid} parent ${p.parent} main=${p.main} background=${p.background} ${p.line.slice(0, 260)}`);
  check(!old.some(alive), "no process of the old version is left"); check(!now.some(p => p.installer), `no installer is left running ${JSON.stringify(now.filter(p => p.installer))}`); check(now.filter(p => p.main).length === 1, `one app runs (${now.filter(p => p.main).length})`);
  // it has no debug port: end it as a person does, from the tray, then open it again to read the data
  const said = win("traypick", back.pid, "Quit Murage", join(out, "tray")); log(`tray: ${said}`); const mine = now.filter(p => !p.background).map(p => p.pid);
  const left = await until("quit from the tray", () => !alive(back.pid) && !mine.some(alive), 40).then(() => false, () => true);
  if (!check(!left, "the app that came back quits from its tray menu")) { shot("tray-failed"); spawnSync("taskkill", ["/F", "/T", "/PID", String(back.pid)]); await sleep(3000); }

  it = await open("after");
  if (leg.sabotage === "data") { const r = await it.api("DELETE", `/api/routines/${before.routines[0].id}`); log(`SABOTAGE the routine was deleted after the update (${r.status})`); const gone = await it.api("DELETE", `/api/bots/${bots[1].id}`); log(`SABOTAGE the bot ${bots[1].name} was deleted (${gone.status})`); need(r.status < 300 && gone.status < 300, "the sabotage did not work"); }
  const after = await owned(it); writeFileSync(join(out, "owned-after.json"), JSON.stringify(after, null, 1)); log(`after: ${count(after)}`);
  const agent = await it.run("navigator.userAgent"); check(new RegExp(`murage/${leg.to.replaceAll(".", "\\.")}\\b`, "i").test(agent), `the running app is ${leg.to}: ${agent.match(/murage\/\S+/i)?.[0]}`);
  for (const [thread, now] of Object.entries(after.chats)) for (const line of now.slice(before.chats[thread]?.length ?? 0)) log(`added by the new version in the chat of ${after.bots.find(b => b.threadId === thread)?.name ?? "a task"}: ${JSON.stringify(line)}`);
  for (const part of ["bots", "chats", "routines", "settings"]) check(part === "chats" ? kept(before.chats, after.chats) : isDeepStrictEqual(after[part], before[part]), `RED-DATA ${part}: the same before and after`);
  await say(it, bots[0], "afterupdate"); check(true, "an old chat goes on: a new line and its answer (local stand-in model)"); shot("after"); await it.quit();

  const last = win("facts"); writeFileSync(join(out, "facts-after.json"), JSON.stringify(last, null, 1));
  check(last.version?.startsWith(leg.to), `the installed file is ${last.version}`); check(last.signature === "Valid" && publisher.test(last.signer), `its signature is ${last.signature}, ${last.signer}`);
  check(last.uninstall.length === 1 && last.uninstall[0].version === leg.to, `one uninstall entry, ${JSON.stringify(last.uninstall)}`);
  check(last.copies.length === 1 && last.exes.length === 1, `one copy on the disk: ${last.copies.join(", ")}`); check(last.links.length === first.links.length, `shortcuts ${first.links.length} before, ${last.links.length} after`);
  const end = win("procs").filter(p => !p.background); check(!end.length, `nothing runs after the last quit ${JSON.stringify(end)}`);
  feed?.close(); await model.close();
}
let red = null;
try { await main(); } catch (error) { red = error instanceof Stop ? error.message : error.stack; shot("stopped"); }
for (const [from, to] of [[join(data, "logs", "updater.log"), "updater.log"], [join(APPDATA, "murage", "rings-cache.json"), "rings-cache.json"]]) if (existsSync(from)) copyFileSync(from, join(out, to));
const reasons = [...(red ? [red] : []), ...wrong]; log(reasons.length ? `RESULT RED: ${reasons.join(" | ")}` : `RESULT GREEN: ${leg.from} updated itself to ${leg.to} over the ${leg.road} road and kept the data, setup sha256 ${sha256}`);
process.exit(reasons.length ? 1 : 0);
