// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// app.mjs: one packaged Murage on its own made-up home, driven through its real window (CDP, real mouse and keyboard events).
// It starts, ends and kills only the process it started itself. It never touches a home that was there before: `home` must be new or ours.
import { execFileSync, spawn } from "node:child_process";
import { createWriteStream, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { chromium } from "@playwright/test";
import { SIGNIN_ACCOUNT_ROOT_KEYS } from "../../server/engine-signin-recipe.ts";
import { MODEL } from "./model.mjs";

export const sleep = ms => new Promise(ok => setTimeout(ok, ms));
export async function until(what, check, ms = 30_000, every = 200) {
  const end = Date.now() + ms; let last;
  for (;;) {
    try { last = await check(); if (last) return last; } catch (error) { last = error; }
    if (Date.now() > end) throw new Error(`${what}: not within ${Math.round(ms / 1000)} s (last: ${String(last?.message ?? JSON.stringify(last)).slice(0, 300)})`);
    await sleep(every);
  }
}
/** The page of the app that came back by itself after a restart it made (same debug ports, a new process): adopted, so it can be driven and ended. */
export async function adopt(before, out, name) {
  const { port, inspect } = before; await sleep(3000); before.main.close(); await before.gone;   // an open debugger line would keep the old process waiting
  const browser = await until("the app comes back", () => chromium.connectOverCDP(`http://127.0.0.1:${port}`), 120_000, 500), main = await mainProcess(inspect), pid = await main.run("process.pid");
  const page = await until("its window", () => browser.contexts().flatMap(c => c.pages()).find(p => !/^(about|devtools|data):/.test(p.url())), 60_000);
  await ordinarySize(page, before.note);
  const alive = () => { try { process.kill(pid, 0); return true; } catch { return false; } }, gone = (async () => { while (alive()) await sleep(200); return { code: 0 }; })();
  return { port, inspect, page, browser, main, gone, pid, alive, home: before.home, shot: label => page.screenshot({ path: join(out, `${name}-${label}.png`) }).catch(() => {}),
    async quit() { await browser.close().catch(() => {}); await main.quit(); main.close(); if (!await Promise.race([gone, sleep(40_000)])) { process.kill(pid, "SIGKILL"); throw new Error("the app that came back did not end within 40 s"); } } };
}
/** Whether a page opened too small for its screen: under 1200 x 700 although the screen had room for that and the window's own frame. */
export const tooSmall = s => (s.width < 1200 && s.screenWidth >= 1200 + s.frameWidth) || (s.height < 700 && s.screenHeight >= 700 + s.frameHeight);
/** On a small screen the app hides the bot list; the page then gets the size of an ordinary window. The session stays open, the size ends with it.
 *  The real size goes to the notes first, and an app that opened small on a screen with room is a fault. */
async function ordinarySize(page, note) {
  const s = await page.evaluate(() => ({ width: innerWidth, height: innerHeight, frameWidth: Math.max(0, outerWidth - innerWidth), frameHeight: Math.max(0, outerHeight - innerHeight), screenWidth: screen.availWidth, screenHeight: screen.availHeight }));
  note(`page opened at ${s.width} x ${s.height}, screen ${s.screenWidth} x ${s.screenHeight}`);
  if (tooSmall(s)) throw new Error(`the app opened at ${s.width} x ${s.height} on a screen with room for 1200 x 700`);
  if (s.width >= 1200 && s.height >= 700) return;
  note("page set to 1440 x 900 for this run"); await (await page.context().newCDPSession(page)).send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 0, mobile: false });
}
const freePort = () => new Promise(ok => { const s = createServer(); s.listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => ok(port)); }); });
const OURS = ".journey-home";

/** The app's main process through its inspector: only to answer the native dialogs a script can not press, to read what they said, and to quit. */
async function mainProcess(port) {
  const target = await until("the main process", async () => (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()).find(t => t.type === "node"), 30_000);
  const ws = new WebSocket(target.webSocketDebuggerUrl); await new Promise((ok, bad) => { ws.onopen = ok; ws.onerror = bad; });
  let id = 0; const waiting = new Map(); ws.onmessage = e => { const m = JSON.parse(e.data); waiting.get(m.id)?.(m); waiting.delete(m.id); };
  ws.onclose = () => { for (const done of waiting.values()) done({ closed: true }); waiting.clear(); };
  const run = expression => new Promise(ok => { waiting.set(++id, ok); ws.send(JSON.stringify({ id, method: "Runtime.evaluate", params: { expression, awaitPromise: true, returnByValue: true, includeCommandLineAPI: true } })); })
    .then(m => { if (m.result?.exceptionDetails) throw new Error(`main process: ${m.result.exceptionDetails.exception?.description ?? m.result.exceptionDetails.text}`.slice(0, 400)); return m.result?.result?.value; });
  return { run, close: () => ws.close(),
    /** From now on every native question is answered by the first of `presses` that is one of its buttons, else with its Cancel; a file dialog answers the path of the first [part of its title, path] that fits. All words are kept. */
    answer: (presses, paths = []) => run(`(() => { const { dialog } = require("electron"), said = globalThis.__said ??= [], presses = ${JSON.stringify(presses)}, paths = ${JSON.stringify(paths)}, pick = o => paths.find(([part]) => (o.title ?? o.message ?? '').includes(part))?.[1] ?? null;
      dialog.showMessageBox = async (...a) => { const o = a.at(-1), at = presses.map(p => (o.buttons ?? []).indexOf(p)).find(i => i >= 0) ?? o.cancelId ?? 0; said.push({ message: o.message, detail: o.detail, buttons: o.buttons, pressed: (o.buttons ?? [])[at] }); await new Promise(ok => setTimeout(ok, 700)); return { response: at, checkboxChecked: false }; };
      dialog.showOpenDialog = async (...a) => { const o = a.at(-1), path = pick(o); said.push({ open: o.title ?? o.message ?? "", pressed: path }); return path ? { canceled: false, filePaths: [path] } : { canceled: true, filePaths: [] }; };
      dialog.showSaveDialog = async (...a) => { const o = a.at(-1), path = pick(o); said.push({ save: o.title ?? o.message ?? "", pressed: path }); return path ? { canceled: false, filePath: path } : { canceled: true }; }; return true; })()`),
    said: () => run("globalThis.__said ?? []"),
    quit: () => Promise.race([run('(() => { const { app } = require("electron"); setTimeout(() => app.quit(), 0); return true; })()').catch(() => {}), sleep(2000)]) };
}

/** A new made-up home. */
export function newHome(dir) {
  if (existsSync(dir)) throw new Error(`${dir} is already there`);
  for (const sub of ["home/.fuigo", "data", "ud"]) mkdirSync(join(dir, sub), { recursive: true });
  writeFileSync(join(dir, OURS), ""); writeFileSync(join(dir, "home/.fuigo/auth.json"), "{}");
  // the Mac app waits for a keychain before it starts its server: the made-up home gets one of its own, the real one is never touched
  if (process.platform === "darwin") {
    const own = join(dir, "home"), file = join(own, "Library/Keychains/login.keychain-db"), security = (...args) => execFileSync("security", args, { env: { PATH: process.env.PATH, HOME: own }, encoding: "utf8" });
    for (const sub of ["Library/Keychains", "Library/Preferences"]) mkdirSync(join(own, sub), { recursive: true });
    security("create-keychain", "-p", "", file); security("list-keychains", "-d", "user", "-s", file); security("default-keychain", "-d", "user", "-s", file); security("unlock-keychain", "-p", "", file); security("set-keychain-settings", file);
  }
  return dir;
}

/** The caller's surroundings without the variables that lead an engine or the desktop past the made-up home to somebody's real sign-ins and settings:
 *  the product's own list of sign-in folders, Codex's second one, and all of XDG. Windows writes their names in any case.
 *  A Mac app asks the system for its home and its logs folder, not HOME; CFFIXED_USER_HOME answers that too. */
export function madeUpEnv(home, from = process.env, platform = process.platform) {
  const named = new Set([...SIGNIN_ACCOUNT_ROOT_KEYS, "CODEX_SQLITE_HOME", "HOME", "USERPROFILE", "CFFIXED_USER_HOME"]), real = name => named.has(name.toUpperCase()) || /^XDG_/i.test(name), own = join(home, "home");
  const windows = platform === "win32" ? { LOCALAPPDATA: join(own, "AppData", "Local"), APPDATA: join(own, "AppData", "Roaming") } : {};
  for (const dir of Object.values(windows)) mkdirSync(dir, { recursive: true });
  return { ...Object.fromEntries(Object.entries(from).filter(([name]) => !real(name))), HOME: own, USERPROFILE: own, ...(platform === "darwin" ? { CFFIXED_USER_HOME: own } : {}), ...windows, MURAGE_DATA_DIR: join(home, "data"), MURAGE_USER_DATA: join(home, "ud") };
}

export async function launch({ app, home, out, name, env = {}, terms = true, windowMs = 90_000, args = [], anyPage = false, note = () => {} }) {
  if (!existsSync(join(home, OURS))) throw new Error(`${home} was not made by newHome`);
  const port = await freePort(), inspect = await freePort(), log = createWriteStream(join(out, `app-${name}.log`));
  const child = spawn(app, [...(process.platform === "linux" ? ["--no-sandbox"] : []), `--inspect=127.0.0.1:${inspect}`, `--remote-debugging-port=${port}`, ...args], { stdio: ["ignore", "pipe", "pipe"],
    env: { ...madeUpEnv(home), ...env } });
  child.stdout.pipe(log, { end: false }); child.stderr.pipe(log, { end: false });
  // an app that quits waits for an open inspector: let go of it
  child.stderr.on("data", d => { if (String(d).includes("Waiting for the debugger to disconnect")) it?.main.close(); }); let it;
  const gone = new Promise(ok => child.once("exit", (code, signal) => { log.write(`\nJOURNEY-EXIT code=${code} signal=${signal}\n`); ok({ code, signal }); }));
  child.once("close", () => log.end()); // the exit line comes before the last output is through
  const died = gone.then(end => { throw new Error(`the app ended by itself (${JSON.stringify(end)})`); }); died.catch(() => {});
  const started = Date.now();
  const browser = await until("the debug port", () => chromium.connectOverCDP(`http://127.0.0.1:${port}`), windowMs, 500);
  const findPage = () => browser.contexts().flatMap(c => c.pages()).find(p => anyPage ? !/^(about|devtools|data):/.test(p.url()) : /^http:\/\/127\.0\.0\.1:/.test(p.url()));
  // no window of the app itself: say what stands there instead
  const page = await until("the window", findPage, windowMs).catch(async error => {
    const shown = []; for (const p of browser.contexts().flatMap(c => c.pages())) { shown.push(await p.evaluate(() => document.body.innerText).catch(() => p.url())); await p.screenshot({ path: join(out, `${name}-no-window.png`), timeout: 5000 }).catch(() => {}); }
    child.kill("SIGKILL"); throw new Error(`${error.message}; on the screen: ${JSON.stringify(shown).slice(0, 600)}`);
  });
  await ordinarySize(page, note).catch(error => { child.kill("SIGKILL"); throw error; });
  it = { note, port, inspect, child, page, browser, gone, home, startedMs: 0, main: await mainProcess(inspect),
    /** the owner's own window makes the request, with the proof that never leaves the page */
    api: (method, path, body) => Promise.race([died, page.evaluate(async ([method, path, body]) => {
      const proof = globalThis.muragebox?.desktopSurfaceSecret; if (!proof) throw new Error("no desktop bridge");
      const r = await fetch(path, { method, headers: { "content-type": "application/json", "x-murage-surface": "desktop", "x-murage-surface-secret": proof }, body: body === undefined ? undefined : JSON.stringify(body) });
      const text = await r.text(); let json = null; try { json = JSON.parse(text); } catch { /* text */ } return { status: r.status, body: json ?? text };
    }, [method, path, body])]),
    shot: label => page.screenshot({ path: join(out, `${name}-${label}.png`) }).catch(() => {}),
    /** the app's own quit; it closes its data itself */
    async quit(ms = 40_000) { await browser.close().catch(() => {}); await it.main.quit(); it.main.close(); const end = await Promise.race([gone, sleep(ms).then(() => null)]); if (!end) { child.kill("SIGKILL"); throw new Error(`the app did not end within ${ms / 1000} s`); } return end; },
    /** a crash: the main process is killed outright. Its helpers must end by themselves, that is part of what is tested. */
    async crash() { child.kill("SIGKILL"); await gone; await browser.close().catch(() => {}); } };
  if (terms) {
    await until("Terms or the app", async () => (await page.locator("[data-terms-card]").count()) || (await page.locator("[data-chat-header], textarea, nav").count()), windowMs);
    if (await page.locator("[data-terms-card]").count()) {
      await page.locator("[data-terms-checkbox]").click(); await page.locator("[data-terms-accept]").click();
      await page.locator("[data-terms-card]").waitFor({ state: "detached", timeout: 30_000 });
    }
    await until("the server's answer", async () => (await it.api("GET", "/api/bots?messages=0")).status === 200, windowMs);
  }
  it.startedMs = Date.now() - started;
  return it;
}

/** Points the app at the scripted model and makes a bot on it. engine "own" = the own-key engine, "fuigo" = the shipped Fuigo with this local model. */
export async function makeBot(it, model, name, engine = "own") {
  if (engine === "own") { const r = await it.api("PUT", "/api/config", { openaiCompat: { url: model.url, model: MODEL } }); if (r.status !== 200) throw new Error(`config ${r.status}`); }
  const chosen = await until(`${engine} offers the model`, async () => (await it.api("GET", "/api/instances")).body.instances
    .find(i => (engine === "own" ? (i.instanceId ?? i.id) === "openaiCompat" : /fuigo/i.test(i.driverKind ?? i.driver ?? i.instanceId ?? "")) && JSON.stringify(i.models ?? {}).includes(MODEL)), 60_000, 1000);
  const id = JSON.stringify(chosen.models).match(new RegExp(`"([^"]*${MODEL.replace(/[.]/g, "\\.")})"`))[1];
  const made = await it.api("POST", "/api/bots", { name, modelSelection: { instanceId: chosen.instanceId ?? chosen.id, model: id } });
  if (made.status !== 201) throw new Error(`bot ${made.status} ${JSON.stringify(made.body).slice(0, 200)}`);
  const bot = made.body.bot, set = await it.api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false });
  if (set.status !== 200) throw new Error(`bot settings ${set.status}`);
  return bot;
}
export const lines = async (it, thread) => (await it.api("GET", `/api/threads/${thread}/messages?limit=200`)).body?.messages ?? [];
export const busy = async (it, bot) => (await it.api("GET", `/api/bots/${bot.id}`)).body?.bot?.busy;

/** Opens the bot's chat by a click on its name in the sidebar and closes the What's New card if it lies over it. */
export async function openChat(it, bot) {
  const { page } = it, close = page.locator("[data-whats-new-card] button").last();
  if (await page.locator("[data-whats-new-card]").count()) { await page.keyboard.press("Escape"); await close.click({ timeout: 1000 }).catch(() => {}); }
  const box = page.getByRole("textbox", { name: `Message ${bot.name}`, exact: true });
  if (!await box.isVisible().catch(() => false)) await page.getByText(bot.name, { exact: true }).first().click();
  await box.waitFor({ timeout: 20_000 });
  return box;
}
/** Types a line in the real composer and presses Send. */
export async function say(it, bot, text) {
  const box = await openChat(it, bot); await box.fill(text); await it.page.getByRole("button", { name: /^(Send message|Queue message|Send into the running turn)$/ }).click();
}
/** The answer on the screen, not only in the data. */
export const onScreen = (it, text, ms = 30_000) => it.page.getByText(text).last().waitFor({ state: "visible", timeout: ms });
/** Puts a file of this computer in a file field, path and all, as the system's own file window does (setInputFiles hands over bytes without a path). */
export async function chooseFile(page, selector, path) {
  const cdp = await page.context().newCDPSession(page), { result } = await cdp.send("Runtime.evaluate", { expression: `document.querySelector(${JSON.stringify(selector)})` });
  await cdp.send("DOM.setFileInputFiles", { files: [path], objectId: result.objectId }); await cdp.detach();
}
