// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// restart.mjs --app <binary> --dir <folder of the installed app> --out <new dir>: ends the packaged app outright, once soon after its start and
// once after it has been open for a while, then starts it again on the same data. Says which old processes are left and whether a window comes.
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { busy, launch, lines, makeBot, newHome, say, sleep, until } from "./app.mjs";
import { startModel } from "./model.mjs";

const { values: opt } = parseArgs({ options: { app: { type: "string" }, dir: { type: "string" }, out: { type: "string" } } });
const APP = resolve(opt.app), DIR = resolve(opt.dir).toLowerCase(), OUT = resolve(opt.out), WIN = process.platform === "win32", REAL_HOME = homedir();
mkdirSync(OUT, { recursive: true });
const note = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
/** Every running process of the installed app. */
function procs() {
  let rows;
  if (WIN) {
    const text = execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", "ConvertTo-Json -Compress @(Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,ExecutablePath,CommandLine)"], { encoding: "utf8", maxBuffer: 1 << 26 });
    rows = JSON.parse(text).map(p => ({ pid: p.ProcessId, ppid: p.ParentProcessId, exe: p.ExecutablePath ?? "", args: p.CommandLine ?? "" }));
  } else rows = spawnSync("ps", ["-axww", "-o", "pid=,ppid=,args="], { encoding: "utf8", maxBuffer: 1 << 26 }).stdout.split("\n").map(l => l.match(/^\s*(\d+)\s+(\d+)\s+(.*)$/)).filter(Boolean).map(m => ({ pid: +m[1], ppid: +m[2], exe: m[3], args: m[3] }));
  return rows.filter(p => p.exe.toLowerCase().startsWith(DIR) && p.pid !== process.pid);
}
const isWatcher = p => /--watch\b/.test(p.args) && /sentinel/i.test(p.args);
const kind = p => isWatcher(p) ? "watcher" : p.args.match(/--type=([a-z-]+)/)?.[1]?.concat(p.args.match(/--utility-sub-type=(\S+)/)?.[1]?.replace(/^/, ":") ?? "") ?? (p.args.match(/([\w.-]+\.(?:js|mjs|ts))(?!.*\.(?:js|mjs|ts))/)?.[1] ?? "main or other");
const show = list => list.map(p => `${p.pid}<${p.ppid} ${kind(p)}`).join(" | ") || "none";
const screen = file => { try {
  if (process.platform === "darwin") spawnSync("screencapture", ["-x", file]);
  else if (WIN) spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", `Add-Type -AssemblyName System.Windows.Forms,System.Drawing; $b=[System.Windows.Forms.SystemInformation]::VirtualScreen; $i=New-Object System.Drawing.Bitmap $b.Width,$b.Height; [System.Drawing.Graphics]::FromImage($i).CopyFromScreen($b.Left,$b.Top,0,0,$i.Size); $i.Save('${file}')`]);
} catch { /* a picture is only an extra */ } };
/** A small screen hides the list of bots: the page gets the size of an ordinary window. */
const wide = async it => { const cdp = await it.page.context().newCDPSession(it.page); await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false }); await sleep(1500); };
const pids = list => new Set(list.map(p => p.pid));

async function phase(name, waitForWatcher) {
  const out = join(OUT, name); mkdirSync(out); const model = await startModel(), home = newHome(join(out, "profile")), env = { HOME: REAL_HOME, USERPROFILE: REAL_HOME };
  const r = { phase: name, platform: `${process.platform}-${process.arch}`, watcherAfterS: null };
  try {
    const opened = Date.now(), it = await launch({ app: APP, home, out, name: "first", env }), bot = await makeBot(it, model, "Tester"); await wide(it);
    // the kill and the second start are measured with or without a message
    try {
      await say(it, bot, "First say-k0"); await until("the first answer", async () => JSON.stringify(await lines(it, bot.threadId)).includes("answer say-k0"), 60_000);
      await until("it is done", async () => await busy(it, bot) === false, 60_000); r.firstAnswer = true;
    } catch (error) { r.firstAnswer = false; r.sayError = String(error.message).slice(0, 300); await it.shot("no-answer"); }
    r.windowFirstS = Math.round(it.startedMs / 1000);
    if (waitForWatcher) { while (!procs().some(isWatcher) && Date.now() - opened < 240_000) await sleep(2000); if (procs().some(isWatcher)) r.watcherAfterS = Math.round((Date.now() - opened) / 1000); await sleep(5000); }
    if (r.firstAnswer) { await say(it, bot, "Then hold-k1"); await until("the answer is being written", () => model.open.size === 1, 60_000); await sleep(1500); }
    const before = procs(); r.before = before.length; r.watchersBefore = before.filter(isWatcher).length; note(name, "running:", show(before)); r.openForS = Math.round((Date.now() - opened) / 1000);
    await it.crash(); note(name, "main process ended"); await sleep(5000); note(name, "left after 5 s:", show(procs())); await sleep(29_000);
    const left = procs(); r.leftAfter34s = left.filter(p => !isWatcher(p)).map(kind); r.watchersLeft = left.filter(isWatcher).length; r.answerStillRunning = model.open.size; note(name, "left after 34 s:", show(left));
    const old = pids(left.filter(p => !isWatcher(p))); let again = null;
    try { again = await launch({ app: APP, home, out, name: "again", env, terms: false }); r.windowAgain = true; r.windowAgainS = Math.round(again.startedMs / 1000); }
    catch (error) { r.windowAgain = false; r.why = String(error.message).slice(0, 700); }
    screen(join(out, "screen-again.png"));
    if (again) {
      await again.shot("again"); await wide(again);
      try { await until("the server's answer", async () => (await again.api("GET", "/api/bots?messages=0")).status === 200, 60_000); r.ownerLines = (await lines(again, bot.threadId)).filter(m => m.role === "user").map(m => m.text); if (r.firstAnswer) await say(again, bot, "Last say-k2"); if (r.firstAnswer) await until("the last answer", async () => JSON.stringify(await lines(again, bot.threadId)).includes("answer say-k2"), 60_000); r.worksAgain = true; }
      catch (error) { r.worksAgain = false; r.why = String(error.message).slice(0, 700); }
      await again.shot("end");
    }
    const now = procs(); r.oldStillThere = now.filter(p => old.has(p.pid)).map(kind); note(name, "after the second start:", show(now));
    r.measured = true; if (again) await again.quit().catch(error => { r.quit = String(error.message).slice(0, 200); });
  } catch (error) { r.measured = false; r.error = String(error.stack ?? error).slice(0, 1500); screen(join(out, "screen-error.png")); }
  for (const file of ["app-first.log", "app-again.log"]) if (existsSync(join(out, file))) { const text = readFileSync(join(out, file), "utf8"); note(name, file, "last lines:\n" + text.split("\n").slice(-14).map(l => "   " + l.slice(0, 260)).join("\n")); }
  // this machine's own test app only: what is left of it goes, by its exact number, before the next part
  for (const p of procs()) { try { process.kill(p.pid, "SIGKILL"); } catch { /* already gone */ } }
  await model.close(); writeFileSync(join(out, "result.json"), JSON.stringify(r, null, 1)); console.log("RESULT", JSON.stringify(r)); return r;
}
const results = [await phase("early", false)]; await sleep(5000); results.push(await phase("late", true));
process.exit(results.every(r => r.measured) ? 0 : 1);
