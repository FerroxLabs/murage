// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// journeys.mjs --app <Murage binary> --out <new dir> [--old <previous version's binary>] [--rows <n>] [names...]
// Real journeys on the packaged app: real window, real server, the shipped Fuigo engine or the own-key engine, words from model.mjs.
// One line per journey: "JOURNEY <name> PASS|FAIL|NOT-RUN <why>". Exit 0 only when every asked journey passed; NOT-RUN is never a pass.
// Everything lives in --out on a made-up home; no sign-in, no key, nothing leaves this computer.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, statfsSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { adopt, busy, chooseFile, launch, lines, makeBot, newHome, onScreen, openChat, say, sleep, until } from "./app.mjs";
import { longLines, startModel } from "./model.mjs";
import { raiseLevel } from "../../server/testing/raise-level.ts";
import { pathToFileURL } from "node:url";
import { grow, holds } from "./profile.mjs";

const { values: opt, positionals: asked } = parseArgs({ allowPositionals: true, options: { app: { type: "string" }, old: { type: "string" }, out: { type: "string" }, rows: { type: "string", default: "400000" } } });
if (!opt.app || !opt.out) { console.error("usage: journeys.mjs --app <binary> --out <new dir> [--old <binary>] [names...]"); process.exit(2); }
const APP = resolve(opt.app), OLD = opt.old && resolve(opt.old), OUT = resolve(opt.out);
mkdirSync(OUT, { recursive: true });
class NotRun extends Error {}
const need = (ok, what) => { if (!ok) throw new Error(what); };
const same = (got, want, what) => need(JSON.stringify(got) === JSON.stringify(want), `${what}: got ${JSON.stringify(got)?.slice(0, 300)}, want ${JSON.stringify(want)?.slice(0, 300)}`);
const owner = rows => rows.filter(m => m.role === "user").map(m => m.text);
const bot = rows => rows.filter(m => m.role === "bot" && m.text).map(m => m.text);
const idle = (it, b, ms = 60_000) => until(`${b.name} is done`, async () => await busy(it, b) === false, ms);
const answered = (it, b, mark, ms = 60_000) => until(`the answer to ${mark}`, async () => bot(await lines(it, b.threadId)).some(t => t.includes(`answer ${mark}`)), ms);

const JOURNEYS = {
  // One bot at No limits, two turns on one kept Claude process: the guard is there on both, and it stops a removal a script starts.
  async guard(c) {
    const ctl = join(c.dir, "ctl"), cwd = join(c.dir, "made-up-project"), slash = p => p.replaceAll("\\", "/"), at = n => join(ctl, n), read = n => existsSync(at(n)) ? readFileSync(at(n), "utf8").trim() : "";
    mkdirSync(ctl); mkdirSync(cwd); writeFileSync(join(cwd, "keep.txt"), "keep\n");
    const cli = at("claude.mjs"); writeFileSync(cli, readFileSync(new URL("./claude.mjs", import.meta.url), "utf8").replace("@FAKE@", pathToFileURL(resolve("server/testing/fake-claude-cli.ts")).href), { mode: 0o755 });
    writeFileSync(join(c.home, "data", "config.json"), JSON.stringify({ instances: { verification: { driver: "claudeAgent", displayName: "Stand-in", config: { cli } } } }));
    writeFileSync(at("clean.sh"), `cd "$(dirname "$0")"\nprintf '%s' "\${MURAGE_WIPE_GUARD-}" > guard\n[ -r "\${MURAGE_WIPE_GUARD-}" ] && echo yes > armed || echo no > armed\ncommand -v rm > which\nrm -rf -- "$(cat target)" 2> said\necho $? > code\n`);
    const it = await c.start(), call = async (...a) => it.api(...a), ok = async (...a) => { const r = await call(...a); need(r.status < 300, `${a[0]} ${a[1]}: ${r.status} ${JSON.stringify(r.body).slice(0, 300)}`); return r.body; };
    const { bot: b } = await ok("POST", "/api/bots", { name: "Guarded", modelSelection: { instanceId: "verification", model: "sonnet" } });
    await ok("PATCH", `/api/bots/${b.id}`, { cwd, computer: "off", browser: false, composio: false, autoReview: "off" });
    const raised = await raiseLevel(call, b.id, { autoApprove: true, fullAccess: true, noLimits: true, acknowledgeNoLimits: true, acknowledgeLocalAuto: true }); need(raised.status === 200, `No limits: ${raised.status} ${JSON.stringify(raised.body).slice(0, 300)}`);
    const seen = [], done = new Set();
    for (const turn of [1, 2]) {
      for (const n of ["code", "armed", "guard", "which", "said"]) rmSync(at(n), { force: true });
      writeFileSync(at("how"), "bash"); writeFileSync(at("target"), slash(cwd)); writeFileSync(at("input.json"), JSON.stringify({ command: `sh ${slash(at("clean.sh"))}` }));
      await ok("POST", `/api/bots/${b.id}/messages`, { text: `__fixture_permission_tool__ ${turn}`, threadId: b.threadId });
      const card = await until(`turn ${turn}: a card or the end of the command`, async () => (await lines(it, b.threadId)).find(m => m.card?.requestHandle && !done.has(m.card.requestHandle))?.card ?? (read("code") ? "none" : null), 90_000, 300)
        .catch(async e => { c.note(JSON.stringify((await lines(it, b.threadId)).map(m => [m.role, m.text, m.card?.title])).slice(0, 1500)); throw e; });
      if (card !== "none") { done.add(card.requestHandle); if (turn === 1) await it.shot("card"); await ok("POST", `/api/threads/${b.threadId}/respond`, { requestHandle: card.requestHandle, action: "deny" }); }
      await until(`turn ${turn}: the end of the command`, () => read("code"), 60_000); await idle(it, b, 60_000);
      seen.push({ turn, card: card !== "none", armed: read("armed"), code: read("code"), kept: existsSync(join(cwd, "keep.txt")), pid: JSON.parse(readFileSync(at("dump.json"), "utf8")).pid });
      c.note(`${JSON.stringify(seen.at(-1))} rm=${read("which")} said=${read("said").slice(0, 200)}`); console.log(`turn ${JSON.stringify(seen.at(-1))}`);
    }
    await it.shot("end"); await it.quit();
    for (const s of seen) same([s.armed, s.code, s.kept, s.card], ["yes", "10", true, true], `turn ${s.turn}: armed, exit code, folder kept, card`);
    same(seen[1].pid, seen[0].pid, "the second turn's process");
  },

  // A long answer is read to its end: every row, in order, once, in the data and on the screen.
  async longanswer(c) {
    const it = await c.start(), b = await makeBot(it, c.model, "Longreader"), n = 3000;
    await say(it, b, `Please count, long-${n}-a1`);
    await until("the last row", async () => bot(await lines(it, b.threadId)).join("\n").includes(`Row ${n} of ${n}:`), 120_000, 500); await idle(it, b);
    const rows = bot(await lines(it, b.threadId)).join("\n").match(/Row \d+ of \d+: [^\n]*/g);
    same(rows.length, n, "rows kept"); same(rows, longLines(n), "the rows, in order");
    await onScreen(it, `Row ${n} of ${n}:`); await it.shot("end");
    await it.quit(); const again = await c.start("again"); await openChat(again, b);
    same(bot(await lines(again, b.threadId)).join("\n").match(/Row \d+ of \d+: [^\n]*/g)?.length, n, "rows after a restart"); await again.quit();
  },
  // Stop ends the answer at the model too, and the next message is answered on its own.
  async stop(c) {
    const it = await c.start(), b = await makeBot(it, c.model, "Stopper");
    await say(it, b, "Start, hold-s1"); await until("the model holds the answer", () => c.model.open.size === 1);
    await it.page.getByRole("button", { name: "Stop this turn" }).last().click();
    await until("the model's connection is closed", () => c.model.open.size === 0, 15_000); await idle(it, b, 20_000); await it.shot("stopped");
    same(owner(await lines(it, b.threadId)), ["Start, hold-s1"], "owner lines after Stop"); await sleep(3000);
    same(c.model.turns("hold-s1"), 1, "times the stopped line ran");
    await say(it, b, "Now say-s2"); await answered(it, b, "say-s2"); await onScreen(it, "answer say-s2"); await idle(it, b);
    same(owner(await lines(it, b.threadId)), ["Start, hold-s1", "Now say-s2"], "owner lines"); same(c.model.turns("hold-s1"), 1, "times the stopped line ran, at the end"); await it.quit();
  },
  // Murage is killed in the middle of an answer. The owner's line is there once, nothing sticks at busy, the next message is answered.
  async crash(c) {
    const opened = Date.now(), it = await c.start(), b = await makeBot(it, c.model, "Crasher");
    await say(it, b, "First say-k0"); await answered(it, b, "say-k0"); await idle(it, b);
    // an owner's Murage has been open for a while when it is killed: its watcher process starts after about a minute
    const list = () => process.platform === "win32" ? spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", "(Get-CimInstance Win32_Process).CommandLine"], { encoding: "utf8", maxBuffer: 1 << 26 }) : spawnSync("ps", ["-eo", "args="], { encoding: "utf8" });
    const watcher = () => (list().stdout ?? "").split("\n").filter(l => /sentinel.*--watch\b/i.test(l) && l.toLowerCase().includes(c.home.toLowerCase())).length;
    await until("two minutes of use, or the watcher runs", () => watcher() > 0 || Date.now() - opened > 120_000, 130_000, 2000); const met = watcher(); c.note(`watcher processes before the kill: ${met}`); await sleep(5000);
    await say(it, b, "Then hold-k1"); await until("the model holds the answer", () => c.model.open.size === 1); await sleep(1500);
    await it.crash(); const alive = await until("the engine of the killed app is gone", () => c.model.open.size === 0, 30_000).then(() => null, error => error); if (alive) c.note(String(alive));
    const again = await c.start("again"); if (alive) throw alive; await openChat(again, b); await sleep(4000); c.model.release("hold-k1"); await idle(again, b, 60_000); await again.shot("after");
    const kept = await lines(again, b.threadId);
    same(owner(kept), ["First say-k0", "Then hold-k1"], "owner lines after the crash"); need(bot(kept).some(t => t.includes("answer say-k0")), "the answer from before the crash is gone");
    need(c.model.turns("hold-k1") <= 2, `the interrupted line ran ${c.model.turns("hold-k1")} times`);
    await say(again, b, "Last say-k2"); await answered(again, b, "say-k2"); await idle(again, b);
    same(owner(await lines(again, b.threadId)), ["First say-k0", "Then hold-k1", "Last say-k2"], "owner lines at the end"); await again.quit();
    // a kill without the watcher proves only half; the Mac app starts none by design
    if (process.platform !== "darwin" && !met) throw new NotRun("everything else held, but no watcher process was met before the kill");
  },
  // Three bots answer at once, released in the wrong order: each answer lands in its own chat and nobody else's words are in its request.
  async several(c) {
    const it = await c.start(), team = [];
    for (const name of ["Ada", "Ben", "Cleo"]) team.push(await makeBot(it, c.model, name));
    for (const [i, b] of team.entries()) await say(it, b, `Private to ${b.name}: secret${i}word, hold-m${i}`);
    await until("three answers open at once", () => c.model.open.size === 3); await it.shot("three");
    for (const i of [2, 0, 1]) { c.model.release(`hold-m${i}`); await sleep(300); }
    for (const [i, b] of team.entries()) {
      await answered(it, b, `hold-m${i}`); await idle(it, b); const all = JSON.stringify(await lines(it, b.threadId));
      for (const j of [0, 1, 2]) if (j !== i) need(!all.includes(`hold-m${j}`), `${b.name}'s chat holds a line of ${team[j].name}`);
      for (const r of c.model.requests.filter(r => r.mark === `hold-m${i}`)) for (const j of [0, 1, 2]) if (j !== i) need(!r.body.includes(`secret${j}word`), `${b.name}'s engine was handed ${team[j].name}'s words`);
      await openChat(it, b); await onScreen(it, `answer hold-m${i}`);
    }
    await it.quit();
  },
  // The connection to the model is gone, then back: the owner is told, the line is kept once, Retry answers it once, and so is the next one.
  async offline(c) {
    const it = await c.start(), b = await makeBot(it, c.model, "Offliner");
    await say(it, b, "Hello say-o0"); await answered(it, b, "say-o0"); await idle(it, b);
    await c.model.close(); await say(it, b, "While away say-o1"); await until("a word about the message that got no answer", async () => { const all = await lines(it, b.threadId), at = all.findIndex(m => m.text === "While away say-o1"); return at >= 0 && at < all.length - 1; }, 240_000); await idle(it, b); await it.shot("away");
    const away = await lines(it, b.threadId); same(owner(away), ["Hello say-o0", "While away say-o1"], "owner lines while away");
    const after = away.slice(away.findIndex(m => m.text === "While away say-o1") + 1); need(after.length > 0, "nothing tells the owner that the message got no answer");
    need(!after.some(m => /answer say-o1/.test(m.text ?? "")), "an answer without a model");
    c.model = await startModel(c.modelOptions);
    await it.page.getByRole("button", { name: "Retry", exact: true }).last().click(); await answered(it, b, "say-o1"); await idle(it, b); await it.shot("retried"); same(c.model.turns("say-o1"), 1, "times the line ran after Retry");
    same(await it.page.locator("[data-mid]").getByText("While away say-o1", { exact: true }).count(), 1, "times the line stands in the chat after Retry"); need(await it.page.getByText("2/2", { exact: true }).count(), "the first try can not be read back");
    await say(it, b, "Back say-o2"); await answered(it, b, "say-o2"); await idle(it, b); await onScreen(it, "answer say-o2");
    same(owner(await lines(it, b.threadId)).filter((t, i, all) => all.indexOf(t) === i), ["Hello say-o0", "While away say-o1", "Back say-o2"], "owner lines after coming back"); await it.quit();
  },
  // Ask for approval, with the shipped Fuigo engine: nothing runs before the press, "Don't run" never runs it, "Run" runs it once.
  async approval(c) {
    const it = await c.start(), b = await makeBot(it, c.model, "Asker", "fuigo"), made = tag => join(c.dir, `made-${tag}`);
    await say(it, b, "Make the file sh-a0"); await answered(it, b, "sh-a0", 90_000); await idle(it, b); same(existsSync(made("sh-a0")) && readFileSync(made("sh-a0"), "utf8"), "x", "Automatic runs an ordinary command once");
    await it.page.getByRole("button", { name: "Every approval level" }).click(); await it.shot("levels"); await it.page.getByText("Asks before each action that needs your yes", { exact: false }).last().click(); await sleep(1000);
    for (const [tag, press] of [["n1", "Don't run"], ["y1", "Run"]]) {
      await say(it, b, `Make the file sh-${tag}`);
      const card = it.page.getByRole("button", { name: press, exact: true }).last(); await card.waitFor({ timeout: 90_000 }); await it.shot(`card-${tag}`); await sleep(1500);
      need(!existsSync(made(`sh-${tag}`)), `the command ran before the owner pressed ${press}`); await card.click();
      await idle(it, b, 90_000); same(existsSync(made(`sh-${tag}`)) ? readFileSync(made(`sh-${tag}`), "utf8") : null, press === "Run" ? "x" : null, `the file after ${press}`);
    }
    await it.shot("end"); await it.quit();
  },
  // The previous public version's own data at a real size: updated, everything there, usable; then its own step back, the previous version opens it again.
  async update(c) {
    if (!OLD) throw new NotRun("needs --old, the previous version's app");
    const old = await c.start("old", { app: OLD }), team = [];
    for (const name of ["Ada", "Ben", "Cleo", "Dora", "Emil", "Fay"]) team.push(await makeBot(old, c.model, name));
    for (const [i, b] of team.entries()) { await say(old, b, `Before the update say-u${i}`); await answered(old, b, `say-u${i}`); await idle(old, b); }
    const fact = await old.api("POST", "/api/memory/action", { action: "identity-write", botId: team[0].id, kind: "commitment", key: "tea", basis: "owner-fact", audience: "owner-private", expectedVersion: 0, text: "The owner drinks zebraberry tea" }); same(fact.status, 200, "a memory saved on the previous version");
    await old.quit(); const db = join(c.home, "data", "messages.db"), size = grow(db, team.map(b => b.threadId), Number(opt.rows)), before = holds(db);
    c.note(`history ${(size / 1024 ** 3).toFixed(2)} GiB, ${before.old} old lines, ${before.memory} memories`);
    const now = await c.start("new", { windowMs: 600_000 }); c.note(`first start after the update: ${now.startedMs} ms`);
    for (const [i, b] of team.entries()) { await openChat(now, b); await onScreen(now, `answer say-u${i}`); }
    await now.shot("updated"); const ada = team[0]; await say(now, ada, "After the update say-v0"); await answered(now, ada, "say-v0"); await idle(now, ada); await now.quit();
    const after = holds(db); same([after.old, after.sum], [before.old, before.sum], "old lines after the update"); need(before.recent.every(l => after.recent.includes(l)), "a line of the previous version is gone"); need(after.memory >= before.memory, `memories ${before.memory} before, ${after.memory} after`);
    const back = await c.start("back", { windowMs: 300_000 }); c.note(`second start: ${back.startedMs} ms`); await back.main.answer(["Prepare and quit", "Quit"]);
    const said = []; const watch = setInterval(() => back.main.said().then(s => { if (s?.length > said.length) said.splice(0, said.length, ...s); }).catch(() => {}), 200);
    try { same((await back.page.evaluate(() => { const find = o => Object.values(o ?? {}).find(v => typeof v?.preparePreviousVersion === "function"); return (globalThis.muragebox.preparePreviousVersion ? globalThis.muragebox : find(globalThis.muragebox)).preparePreviousVersion(); })).started, true, "the step back starts"); const end = await Promise.race([back.gone, sleep(300_000)]); need(end, "Murage did not quit after the step back"); need(said.some(s => /^Ready for Murage/.test(s.message)), `the step back said: ${said.at(-1)?.message} ${said.at(-1)?.detail ?? ""}`); } finally { clearInterval(watch); c.note(JSON.stringify(said, null, 1)); }
    const again = await c.start("previous", { app: OLD, windowMs: 300_000 }); await openChat(again, ada); await onScreen(again, "answer say-v0"); await say(again, ada, "Back on the old one say-w0"); await answered(again, ada, "say-w0"); await idle(again, ada); await again.shot("previous"); await again.quit();
    const third = await c.start("forward", { windowMs: 300_000 }); await openChat(third, ada); await onScreen(third, "answer say-w0"); await third.quit();
    const end = holds(db); same([end.old, end.sum, end.memory >= before.memory], [before.old, before.sum, true], "old lines and memories after back and forward"); need(after.recent.every(l => end.recent.includes(l)), "a line is gone after back and forward");
  },
  // Backup in Backup mode with a new key, the data folder lost, restored from the file: every chat line and memory is back and the app opens.
  async backup(c) {
    const it = await c.start(), b = await makeBot(it, c.model, "Keeper");
    await say(it, b, "Keep this say-b0"); await answered(it, b, "say-b0"); await idle(it, b); await it.quit(); const db = join(c.home, "data", "messages.db"), before = holds(db);
    const key = join(c.dir, "key.txt"), file = join(c.dir, "saved.age"), dialogs = [["recovery key", key], ["Save a backup", file], ["Choose the backup to restore", file]];
    const maker = await c.start("key"); await maker.main.answer([], dialogs); await maker.page.evaluate(() => { const bridge = Object.values(globalThis.muragebox).find(v => typeof v?.createRecoveryKey === "function"); return bridge.createRecoveryKey(); }); need(existsSync(key), "no recovery key was made"); await maker.quit();
    const press = async (it, action) => { const button = it.page.locator(`button[data-action="${action}"]`); await until(`${action} can be pressed`, () => button.isEnabled(), 60_000); await button.click(); };
    const mode = await c.start("mode", { terms: false, args: ["--murage-backup-mode"], anyPage: true }); await mode.main.answer(["Make backup"], dialogs); await press(mode, "backup-encrypted");
    await until("the backup is saved and checked", async () => (await mode.page.locator("#status").textContent()).includes("Backup saved and checked"), 180_000); await mode.shot("saved"); await mode.quit();
    need(!readFileSync(file).includes("say-b0"), "the backup file can be read without the key"); const lost = c.home; c.home = newHome(join(c.dir, "new-computer")); c.note(`lost: ${lost}`);
    const fresh = await c.start("fresh"); await fresh.quit(); const wanted = await c.start("restore", { terms: false, args: ["--murage-backup-mode"], anyPage: true }); await wanted.main.answer(["Restore and restart"], dialogs);
    await press(wanted, "choose-encrypted-backup"); await press(wanted, "restore-encrypted-new"); let back = await adopt(wanted, c.dir, "restored"); c.adopted = back; await back.shot("review");
    if (await back.page.locator('button[data-action="review-installation"]').count()) { await back.main.answer(["Approve and open", "Open restored copy", "Activate", "Open"], dialogs); await press(back, "review-installation"); await press(back, "activate"); await sleep(1000); c.note(JSON.stringify(await back.main.said().catch(() => "closed"))); back = await adopt(back, c.dir, "opened"); c.adopted = back; }
    await until("the restored chats", async () => /^http:/.test(back.page.url()) && await back.page.getByText("Keeper", { exact: true }).count(), 90_000); await back.shot("app"); await back.page.getByText("Keeper", { exact: true }).first().click(); await onScreen(back, "answer say-b0"); await back.quit();
    const db2 = files(c.home).filter(f => /[\\/]messages\.db$/.test(f)).map(f => [f, holds(f)]).find(([, h]) => h.recent.some(l => l.includes("say-b0"))); need(db2, "no restored folder holds the line"); const kept = before.recent.filter(l => !db2[1].recent.includes(l)); same(kept, [], "lines missing after the restore"); same(db2[1].memory >= before.memory, true, "memories after the restore");
  },
  // A phone paired with the shown code reads the chats; the moment it is removed, every door is shut to it.
  async phone(c) {
    const it = await c.start(), b = await makeBot(it, c.model, "Caller"); await say(it, b, "For the phone say-p0"); await answered(it, b, "say-p0"); await idle(it, b);
    const call = (name, ...a) => it.page.evaluate(([name, a]) => globalThis.muragebox.companion[name](...a), [name, a]);
    await call("start"); const open = await call("pairing", true); need(open.pairing?.token, `no pairing code: ${JSON.stringify(open).slice(0, 300)}`);
    const door = `http://127.0.0.1:${open.port ?? 8810}`, phone = async (method, path, token, body) => { const r = await fetch(door + path, { method, headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body && JSON.stringify(body) }); const text = await r.text(); let json = null; try { json = JSON.parse(text); } catch { /* text */ } return { status: r.status, body: json ?? text }; };
    same((await phone("GET", "/api/bots")).status, 401, "a stranger without a code"); same((await phone("POST", "/api/pair", null, { credential: `murage_pair_${"A".repeat(43)}`, deviceName: "Stranger" })).status, 401, "a stranger with a wrong code");
    const paired = await phone("POST", "/api/pair", null, { credential: open.pairing.token, deviceName: "Test phone" }); need(paired.status < 300 && paired.body.token, `pairing answered ${paired.status} ${JSON.stringify(Object.keys(paired.body ?? {}))}`); const token = paired.body.token;
    same((await phone("POST", "/api/pair", null, { credential: open.pairing.token, deviceName: "Second phone" })).status, 401, "the same code a second time");
    const seen = await phone("GET", `/api/threads/${b.threadId}/messages?limit=50`, token); same(seen.status, 200, "the phone reads the chat"); need(JSON.stringify(seen.body).includes("answer say-p0"), "the answer is not on the phone");
    const sent = await phone("POST", `/api/bots/${b.id}/messages`, token, { threadId: b.threadId, text: "From the phone say-p1" }); need(sent.status < 300, `the phone's line: ${sent.status} ${JSON.stringify(sent.body).slice(0, 200)}`); await answered(it, b, "say-p1"); await idle(it, b);
    const device = (await call("state")).devices.find(d => d.name === "Test phone"); need(device, "the computer does not list the phone");
    const events = await fetch(`${door}/api/events`, { headers: { authorization: `Bearer ${token}` } }); same(events.status, 200, "the phone's live line"); const ended = (async () => { try { for await (const _ of events.body); } catch { /* cut */ } return true; })();
    await call("revoke", device.id); for (const path of ["/api/bots", `/api/threads/${b.threadId}/messages?limit=50`, "/api/events", "/api/config"]) same((await phone("GET", path, token)).status, 401, `${path} after removal`);
    same((await phone("POST", `/api/bots/${b.id}/messages`, token, { threadId: b.threadId, text: "Still here say-p2" })).status, 401, "a line after removal"); need(await Promise.race([ended, sleep(10_000)]), "the live line stayed open after removal");
    need(!(await call("state")).devices.some(d => d.name === "Test phone"), "the phone is still listed"); same(c.model.turns("say-p2"), 0, "turns after removal"); await it.quit();
    const again = await c.start("again"); await again.page.evaluate(() => globalThis.muragebox.companion.start()); same((await phone("GET", "/api/bots", token)).status, 401, "the removed phone after a restart"); await again.quit();
  },
  // A word the owner forgets is in no later request to an engine and nowhere in the data folder.
  async forget(c) {
    const it = await c.start(), b = await makeBot(it, c.model, "Forgetter"), word = "plumtreequartz";
    await say(it, b, `My locker word is ${word}, say-f0`); await answered(it, b, "say-f0"); await idle(it, b); await sleep(3000);
    const line = (await lines(it, b.threadId)).find(m => m.role === "user"); const done = await it.api("POST", "/api/memory/action", { action: "forget", kind: "source", id: `message:${b.threadId}:${line.id}` }); same(done.status, 200, `forget ${JSON.stringify(done.body).slice(0, 200)}`);
    const from = c.model.requests.length; await say(it, b, "What was it? say-f1"); await answered(it, b, "say-f1"); await idle(it, b); need(!c.model.requests.slice(from).some(r => r.body.includes(word)), "the engine was handed the forgotten word again"); need(c.model.requests.length > from, "no later request was seen");
    await sleep(5000); await it.quit(); const again = await c.start("again"); await say(again, b, "And now? say-f2"); await answered(again, b, "say-f2"); await idle(again, b); need(!c.model.requests.slice(from).some(r => r.body.includes(word)), "after a restart the engine was handed the forgotten word"); await again.quit();
    c.note(`still on disk: ${files(join(c.home)).filter(f => readFileSync(f).includes(word)).map(f => f.slice(c.home.length)).join(", ") || "nowhere"}`);
  },
  // "Delete all" in Archived bots: takes the archived ones only after the typed words, and not one line of the others.
  async deleteall(c) {
    const it = await c.start(), team = []; for (const name of ["Stays One", "Goes One", "Stays Two", "Goes Two"]) team.push(await makeBot(it, c.model, name));
    for (const [i, b] of team.entries()) { await say(it, b, `Line of ${b.name} say-x${i}`); await answered(it, b, `say-x${i}`); await idle(it, b); }
    const stay = team.filter(b => b.name.startsWith("Stays")), go = team.filter(b => b.name.startsWith("Goes")), before = []; for (const b of stay) before.push(await lines(it, b.threadId));
    for (const b of go) { const r = await it.api("PATCH", `/api/bots/${b.id}`, { hidden: true }); same(r.status, 200, "archive"); }
    const { page } = it, archived = page.getByRole("dialog", { name: /^Archived/ }), open = async () => { await page.locator('button[aria-label*="New"], button[title*="New"]').first().click(); await page.getByText(/^Archived bots/).first().click(); await archived.waitFor(); };
    await openChat(it, stay[0]); await open(); await it.shot("list"); await archived.getByRole("button", { name: "Delete all 2" }).click(); const sure = page.getByRole("dialog", { name: /Delete all 2 archived bots/ }), press = sure.getByRole("button", { name: /^Delete/ });
    need(await press.isDisabled(), "Delete can be pressed before the words are typed"); await sure.getByRole("textbox").fill("delete 2 bots"); await it.shot("sure"); await press.click();
    await until("the archived bots are gone", async () => { const all = (await it.api("GET", "/api/bots?messages=0")).body.bots.map(b => b.id); return go.every(b => !all.includes(b.id)); }, 60_000);
    for (const [i, b] of stay.entries()) same((await lines(it, b.threadId)).map(m => [m.id, m.text]), before[i].map(m => [m.id, m.text]), `${b.name}'s chat`);
    await it.quit(); const kept = holds(join(c.home, "data", "messages.db")).recent.join("\n"); for (const b of go) need(!kept.includes(`Line of ${b.name}`), `a line of ${b.name} is still in the data`); for (const b of stay) need(kept.includes(`Line of ${b.name}`), `the line of ${b.name} is gone from the data`);
  },
  // The drive fills up while the owner works: nothing is lost in silence, and with room again a message goes through once.
  async fulldisk(c) {
    const small = process.env.JOURNEY_SMALL; if (!small) throw new NotRun("needs JOURNEY_SMALL, a small empty drive of its own");
    need(statfsSync(small).blocks * statfsSync(small).bsize < 4 * 1024 ** 3, "JOURNEY_SMALL is not a small drive"); c.home = newHome(join(small, `p${process.pid}`));
    const it = await c.start(), b = await makeBot(it, c.model, "Filler"); await say(it, b, "Room say-d0"); await answered(it, b, "say-d0"); await idle(it, b);
    const ballast = join(small, "ballast"); for (const size of [1 << 20, 1 << 16, 1 << 12]) { const block = Buffer.alloc(size); try { for (;;) appendFileSync(ballast, block); } catch (error) { if (error.code !== "ENOSPC") throw error; } } c.note(`free now: ${statfsSync(small).bavail * statfsSync(small).bsize}`);
    const box = await openChat(it, b); await box.fill("Full say-d1"); await it.page.getByRole("button", { name: /^(Send message|Queue message)$/ }).click(); const look = () => it.page.evaluate(() => document.body.innerText + [...document.querySelectorAll("textarea")].map(t => t.value).join("\n")), told = /disk|drive|out of space|storage|could ?n.t|could not|not sent|did not|failed/i, calm = (await look()).split("\n");
    let toldAfter = null; for (let s = 5; s <= 60 && toldAfter === null; s += 5) { await sleep(5000); if ((await look()).split("\n").some(l => told.test(l) && !calm.includes(l))) toldAfter = s; } c.note(`the owner is told after: ${toldAfter ?? "never in 60"} s`); await it.shot("full");
    const screen = await look(); need(screen.includes("Full say-d1"), "the owner's words are nowhere on the screen"); c.note(screen.slice(0, 4000));
    rmSync(ballast); await sleep(8000); const kept = owner(await lines(it, b.threadId)); c.note(`lines once there is room: ${JSON.stringify(kept)}`);
    if (!kept.includes("Full say-d1")) { const left = await box.inputValue(); if (left.includes("say-d1")) await it.page.getByRole("button", { name: /^Send message$/ }).click(); else await it.page.getByRole("button", { name: /^(Send again|Try again|Retry)/ }).first().click().catch(() => { throw new Error("the message is lost: not in the chat, not in the box, nothing to press"); }); }
    await answered(it, b, "say-d1"); await idle(it, b); await it.quit(); const again = await c.start("again"); await openChat(again, b);
    same(owner(await lines(again, b.threadId)), ["Room say-d0", "Full say-d1"], "owner lines after a restart"); same(c.model.turns("say-d1"), 1, "times the message ran"); await again.quit();
    need(toldAfter !== null, "for a minute nothing told the owner that the message is not sent");
  },
  // A file the owner attaches: that bot's engine is told where it is and no other one, the file itself is untouched, and it is still in the chat after a restart.
  async attach(c) {
    const it = await c.start(), b = await makeBot(it, c.model, "Reader"), other = await makeBot(it, c.model, "Stranger"), file = join(c.dir, "journey-figures.csv");
    writeFileSync(file, "name,value\n" + Array.from({ length: 60_000 }, (_, i) => `row${i},${i * 7}`).join("\n")); const want = c.sha(file);
    await openChat(it, b); await chooseFile(it.page, 'input[type="file"]:not([accept])', file); await it.page.getByText("journey-figures.csv").last().waitFor({ timeout: 30_000 }); await it.shot("chosen");
    await say(it, b, "Look at this say-t0"); await answered(it, b, "say-t0"); await idle(it, b); await it.shot("sent");
    need(c.model.requests.some(r => r.mark === "say-t0" && r.body.includes(JSON.stringify(file).slice(1, -1))), "the engine was not told where the file is"); same(c.sha(file), want, "the owner's file itself");
    await say(it, other, "Hello say-t1"); await answered(it, other, "say-t1"); await idle(it, other); need(!c.model.requests.some(r => r.mark === "say-t1" && r.body.includes("journey-figures")), "another bot's engine was told about the file");
    await it.quit(); const again = await c.start("again"); await openChat(again, b); await onScreen(again, "journey-figures.csv"); await again.quit();
  },
  // A one-time routine runs once when it is due, and not again after a kill and a restart; one that is still to come survives the kill and runs once.
  async routine(c) {
    const it = await c.start(), b = await makeBot(it, c.model, "Worker"), at = Date.now() + 15_000;
    const made = await it.api("POST", "/api/routines", { botId: b.id, name: "Once", prompt: "The routine's work say-j0", schedule: { type: "once", at } }); need(made.status < 300, `routine ${made.status} ${JSON.stringify(made.body).slice(0, 200)}`);
    await until("the routine ran", () => c.model.turns("say-j0") > 0, 120_000); need(Date.now() >= at - 1000, "the routine ran before its time");
    const run = async it => (await it.api("GET", "/api/routines")).body.runs.filter(r => r.routineId === made.body.routine.id); await until("the run has ended", async () => (await run(it)).some(r => !/running|queued|pending|waiting/.test(r.status)), 60_000); c.note(JSON.stringify((await run(it)).map(r => r.status)));
    await sleep(4000); same([(await run(it)).length, c.model.turns("say-j0")], [1, 1], "runs and work before the kill");
    const later = await it.api("POST", "/api/routines", { botId: b.id, name: "Later", prompt: "The later work say-j1", schedule: { type: "once", at: Date.now() + 40_000 } }); need(later.status < 300, `second routine ${later.status}`);
    await it.crash(); const again = await c.start("again"); await until("the later routine ran", () => c.model.turns("say-j1") > 0, 120_000); await sleep(10_000);
    same((await run(again)).length, 1, "runs in the list"); same([c.model.turns("say-j0"), c.model.turns("say-j1")], [1, 1], "times the work was done"); await again.shot("after"); await again.quit();
  },
  // The computer sleeps in the middle of an answer (every process of the app stands still for a minute) and wakes: one owner line, one answer, the next message works.
  async sleeping(c) {
    if (process.platform === "win32") throw new NotRun("processes can not be frozen on Windows by this script: person step");
    const it = await c.start(), b = await makeBot(it, c.model, "Sleeper"); await say(it, b, "Before the sleep hold-z0"); await until("the model holds the answer", () => c.model.open.size === 1);
    const tree = root => { const all = spawnSync("ps", ["-eo", "pid=,ppid="], { encoding: "utf8" }).stdout.trim().split("\n").map(l => l.trim().split(/\s+/).map(Number)), found = [root]; for (const pid of found) for (const [p, up] of all) if (up === pid && !found.includes(p)) found.push(p); return found; };
    const pids = tree(it.child.pid); need(pids.length > 3, "the app's processes were not found"); for (const p of pids) process.kill(p, "SIGSTOP"); await sleep(60_000); c.model.release("hold-z0"); await sleep(2000); for (const p of pids) { try { process.kill(p, "SIGCONT"); } catch { /* ended */ } }
    await answered(it, b, "hold-z0", 120_000); await idle(it, b); await it.shot("awake"); same(owner(await lines(it, b.threadId)), ["Before the sleep hold-z0"], "owner lines after waking"); same(bot(await lines(it, b.threadId)).filter(t => t.includes("answer hold-z0")).length, 1, "answers after waking"); same(c.model.turns("hold-z0"), 1, "times it ran");
    await say(it, b, "Awake say-z1"); await answered(it, b, "say-z1"); await idle(it, b); await it.quit();
  },
  // A room of two bots: the one who is asked answers, in the room only; what the owner told one of them alone reaches the other one's engine in no request.
  async room(c) {
    const it = await c.start(), ada = await makeBot(it, c.model, "Ada"), ben = await makeBot(it, c.model, "Ben"), word = "quincelantern";
    await say(it, ada, `Only for you: ${word}, say-g0`); await answered(it, ada, "say-g0"); await idle(it, ada);
    const made = await it.api("POST", "/api/groups", { name: "The table", memberIds: [ada.id, ben.id], setup: { bulletin: "", defaultResponder: { kind: "auto" } } }); need(made.status < 300, `room ${made.status} ${JSON.stringify(made.body).slice(0, 200)}`); const room = made.body.group ?? made.body.room ?? made.body, own = JSON.stringify((await lines(it, ben.threadId)).map(m => m.id));
    const ask = async (who, text, mark) => { const r = await it.api("POST", `/api/groups/${room.id}/messages`, { threadId: room.threadId, text, responderId: who.id, sendId: `journey-${mark}-${Date.now()}` }); need(r.status < 300, `room line ${r.status} ${JSON.stringify(r.body).slice(0, 200)}`); await until(`the room's answer to ${mark}`, async () => bot(await lines(it, room.threadId)).some(t => t.includes(`answer ${mark}`)), 60_000); await idle(it, who); };
    await ask(ada, "Ada, please say-g1", "say-g1"); await ask(ben, "Ben, please say-g2", "say-g2"); await sleep(3000);
    const from = mark => lines(it, room.threadId).then(all => all.filter(m => m.role === "bot" && (m.text ?? "").includes(`answer ${mark}`)).map(m => m.from?.botId)); same([await from("say-g1"), await from("say-g2")], [[ada.id], [ben.id]], "who answered in the room");
    same([c.model.turns("say-g1"), c.model.turns("say-g2")], [1, 1], "turns for the two lines"); same(JSON.stringify((await lines(it, ben.threadId)).map(m => m.id)), own, "Ben's own chat"); need(!JSON.stringify(await lines(it, room.threadId)).includes(word), "Ada's private line is in the room");
    need(!c.model.requests.some(r => r.mark === "say-g2" && r.body.includes(word)), "Ben's engine was handed what the owner told Ada alone"); await it.page.getByText("The table", { exact: true }).first().click(); await onScreen(it, "answer say-g2"); await it.shot("room"); await it.quit();
  },
};

const files = dir => readdirSync(dir, { recursive: true, withFileTypes: true }).filter(f => f.isFile()).map(f => join(f.parentPath, f.name));
const names = asked.length ? asked : Object.keys(JOURNEYS); let bad = 0;
for (const name of names) {
  const journey = JOURNEYS[name]; if (!journey) { console.error(`no journey ${name}`); process.exit(2); }
  const dir = join(OUT, name); mkdirSync(dir); const started = Date.now(), log = [], running = [];
  const modelOptions = { shellFile: mark => `printf x >> '${join(dir, `made-${mark}`)}'` };
  const c = { dir, home: newHome(join(dir, "profile")), modelOptions, model: await startModel(modelOptions), note: t => log.push(t), files, sha: f => createHash("sha256").update(readFileSync(f)).digest("hex"), size: f => statSync(f).size,
    async start(label = "app", more = {}) { const it = await launch({ app: APP, home: c.home, out: dir, name: label, ...more }); running.push(it); return it; } };
  let result = "PASS";
  try { await Promise.race([journey(c), sleep(Number(process.env.JOURNEY_MAX_S ?? 900) * 1000).then(() => { throw new Error("the journey hangs"); })]); } catch (error) { result = error instanceof NotRun ? `NOT-RUN ${error.message}` : `FAIL ${String(error.message).split("\n").slice(0, 2).join(" ")}`; log.push(String(error.stack)); bad++; await running.at(-1)?.shot("failed"); }
  if (c.adopted?.alive()) await c.adopted.quit().catch(e => log.push(String(e)));
  for (const it of running) if (it.child.exitCode === null && it.child.signalCode === null) await it.quit().catch(e => log.push(String(e)));
  await c.model.close().catch(() => {});
  writeFileSync(join(dir, "requests.json"), JSON.stringify(c.model.requests.map(r => ({ mark: r.mark, at: r.at, ended: r.ended, bytes: r.body.length, noTool: r.noTool })), null, 1)); writeFileSync(join(dir, "notes.txt"), log.join("\n"));
  console.log(`JOURNEY ${name} ${result} (${Math.round((Date.now() - started) / 1000)} s)`);
}
process.exit(bad ? 1 : 0);
