// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// Branch canary on an isolated profile. Owners: desktop QA owns the scenario, the Mac relay owns the packaged run.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync, mkdtempSync, writeFileSync, realpathSync, mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { chromium, _electron } from "@playwright/test";
import { FAKE_ENGINE_NAME, launchVerificationServer, seedTermsAccepted, seedWhatsNewSeen, verificationInstances } from "../control-murage.ts";
import { safeWipeSync } from "../../server/testing/safe-wipe.mjs";
import { runTurn, until } from "./native-cdp.mjs";
// From the repo root, pass --app <private Mac bundle> or --ui <built UI>, a new output directory and the trusted 05b bot-delete.js.
const [mode, input, out, cleanup] = process.argv.slice(2);
assert(["--app", "--ui"].includes(mode) && input && out && cleanup);
const bundle = realpathSync(input);
const deleteScript = readFileSync(cleanup, "utf8");
mkdirSync(out, { mode: 0o700 });
const scratch = realpathSync(mkdtempSync(join(tmpdir(), "murage-canary-")));
const reply = join(scratch, "reply");
const quote = s => "'" + s.replaceAll("'", "'\\''") + "'";
const cli = `#!/bin/sh
if [ -s ${quote(reply)} ]; then export FAKE_CLAUDE_REPLIES="$(/bin/cat ${quote(reply)})"; fi
exec ${quote(process.execPath)} ${quote(resolve("server/testing/fake-claude-cli.ts"))} "$@"
`;
let app, fixture, page, db, data, mainWindow;
try {
  if (mode === "--app") {
    assert.equal(process.platform, "darwin");
    assert(bundle.endsWith("/Murage.app") && !bundle.includes("/Applications/"), "Use a private branch build");
    const executablePath = join(bundle, "Contents/MacOS/Murage");
    assert.equal(realpathSync(executablePath), executablePath);
    const archive = join(bundle, "Contents/Resources/app.asar");
    const bytes = packagedEntry(archive);
    const isolation = bytes.indexOf('app.setPath("userData", isolatedUserData)');
    assert(isolation > 0 && isolation < bytes.indexOf("app.requestSingleInstanceLock()"));
    data = join(scratch, "data");
    const userData = join(scratch, "user-data"), home = join(scratch, "home");
    for (const dir of [data, userData, home]) mkdirSync(dir);
    const engine = join(data, FAKE_ENGINE_NAME);
    writeFileSync(engine, cli, { mode: 0o700 });
    seedTermsAccepted(data);
    seedWhatsNewSeen(data);
    writeFileSync(join(data, "config.json"), JSON.stringify({
      engineDiscovery: "explicit", instances: verificationInstances(engine), profile: {name: "Canary fixture"}
    }));
    writeFileSync(join(userData, "companion-settings.json"), JSON.stringify({ enabled: false, remoteAccess: false }));
    app = await _electron.launch({ executablePath, cwd: scratch, args: ["--user-data-dir=" + userData, "--use-mock-keychain"],
      env: { PATH: "/usr/bin:/bin:/usr/sbin:/sbin", HOME: home, TMPDIR: scratch, LANG: "en_US.UTF-8",
        MURAGE_USER_DATA: userData, MURAGE_DATA_DIR: data, MURAGE_ANNOUNCEMENTS_URL: "off", MURAGE_PUSH_RELAY_URL: "off" } });
    const identity = await app.evaluate(({ app }) => [app.isPackaged, app.getAppPath(), process.env.MURAGE_DATA_DIR,
      app.getPath("userData"), app.getPath("sessionData"), app.getPath("logs"), app.hasSingleInstanceLock()]);
    assert.deepEqual(identity, [true, archive, data, userData, userData, join(userData, "logs"), true]);
    // The first window may be a short-lived startup splash.
    page = await until(60000, "NO_RENDERER", () => app.windows().find(p => !p.isClosed() && /^http:\/\/127\.0\.0\.1:\d+\//.test(p.url())));
    await page.waitForFunction(() => Boolean(window.muragebox?.desktopSurfaceSecret));
    mainWindow = await app.browserWindow(page);
    await mainWindow.evaluate(w => { w.setSize(1600, 960); w.show(); w.focus(); });
  } else {
    fixture = await launchVerificationServer(process.env, undefined, {
      instrumentationSource: `process.env.MURAGE_STATIC_DIR = ${JSON.stringify(bundle)};`,
      seedFiles: { [FAKE_ENGINE_NAME]: cli }
    });
    data = fixture.info.dataDir;
    app = await chromium.launch();
    page = await app.newPage({ viewport: { width: 1680, height: 1000 } });
    const proof = await (await fetch(fixture.info.url + "/api/desktop-secret")).json();
    await page.addInitScript(({ origin, secret }) => {
      if (location.origin === origin) window.muragebox = { desktopSurfaceSecret: secret };
    }, { origin: fixture.info.url, secret: proof.secret });
    await page.goto(fixture.info.url);
  }
  page.setDefaultTimeout(15000);
  const api = (method, path, body) => page.evaluate(async ({ method, path, body }) => {
    const response = await fetch(path, { method, headers: { "content-type": "application/json", "x-murage-surface": "desktop",
      "x-murage-surface-secret": window.muragebox.desktopSurfaceSecret }, body: JSON.stringify(body) });
    if (!response.ok) throw Error(`${method} ${path} returned ${response.status}`);
    return response.json();
  }, { method, path, body });
  const bots = async () => (await api("GET", "/api/bots?messages=0")).bots;
  const attention = async () => (await api("GET", "/api/desktop/attention")).needsYou;
  const count = await attention();
  assert(Number.isInteger(count));
  const before = (await bots()).map(b => b.id).sort();
  assert(!(await bots()).some(b => b.name === "Canary" || b.name === "Hidden canary"));
  const model = (await api("GET", "/api/instances")).instances.find(i => i.instanceId === "verification").models.options[0].id;
  const bot = (await api("POST", "/api/bots", { name: "Canary", modelSelection: { instanceId: "verification", model } })).bot;
  await api("PATCH", "/api/bots/" + bot.id, { computer: "off", browser: false, composio: false, autoReview: "off" });
  const hidden = (await api("POST", "/api/bots", { name: "Hidden canary" })).bot;
  await api("PATCH", "/api/bots/" + hidden.id, { sidebarHidden: true });
  await page.evaluate(() => {
    localStorage.setItem("murage-email-gate", "skipped");
    localStorage.setItem("murage-flux-invite-dismissed", "1");
    localStorage.setItem("murage.settings.mode", "advanced");
  });
  await page.reload();
  await page.locator('[data-sidebar-select][aria-label^="Canary"]').first().click();
  await page.getByRole("button", { name: "App settings", exact: true }).click();
  await page.locator('[data-settings-section="rules"]').click();
  await page.locator(`[data-hidden-bot="${hidden.id}"]`).getByRole("button", { name: "Delete Hidden canary" }).click();
  const confirm = page.locator('[aria-labelledby="confirm-delete-title"]');
  await confirm.getByRole("textbox").fill(hidden.name);
  await shot("M1");
  await confirm.getByRole("button", { name: "Delete bot" }).click();
  await until(20000, "delete", async () => !(await bots()).some(b => b.id === hidden.id));
  console.log("M1 hidden bot deleted");

  const memory = body => api("POST", "/api/memory/action", body);
  const { record } = await memory({ action: "remember", text: "CANARY TEST the garden has red roses", actionId: randomUUID() });
  db = new DatabaseSync(join(data, "messages.db"), { readOnly: true });
  const retained = () => db.prepare("SELECT id FROM memory_records WHERE state IN ('active','candidate') ORDER BY id").all().map(row => row.id);
  assert(retained().includes(record.id));
  await page.locator('[data-settings-section="memory"]').click();
  await page.getByText("Open memory", { exact: true }).filter({ visible: true }).first().click();
  const search = page.getByRole("textbox", { name: "Search memory" });
  await search.fill("CANARY");
  await search.press("Enter");
  await page.locator(`[data-memory-id="${record.id}"]`).getByRole("button", { name: "Inspect memory" }).click();
  await page.getByLabel("Confirm forgetting this memory").check();
  await shot("M2");
  await page.getByRole("button", { name: "Forget memory", exact: true }).click();
  await until(20000, "forget", () => !retained().includes(record.id));
  await page.keyboard.press("Escape");
  assert(!retained().includes(record.id));
  console.log("M2 seeded memory forgotten");
  const kept = retained();
  const session = await page.context().newCDPSession(page);
  const pre = (await bots()).map(b => b.id);
  assert(pre.includes(bot.id) && pre.every(id => /^[A-Za-z0-9_-]+$/.test(id)));
  const name = "canary-fuigo-" + randomUUID().slice(0, 12);
  const target = (await api("POST", "/api/bots", { name })).bot;
  await api("PATCH", "/api/bots/" + target.id, { sidebarHidden: true });
  let thread;
  // Feed only the requested echo to the CLI. The composer, driver and completion event are real.
  const result = await runTurn({
    evaluate: (fn, ...args) => page.evaluate(`(${fn})(...${JSON.stringify(args)})`),
    call: (method, params) => {
      if (method === "Input.insertText") writeFileSync(reply, JSON.stringify([params.text.split(" ").at(-1)]));
      return session.send(method, params);
    }
  }, () => {}, id => { thread = id; }).catch(error => {
    if (error.message !== "TURN_ERROR") throw error;
    return error.message;
  });
  const ends = (await api("GET", "/api/threads/" + thread + "/events?limit=100")).entries
    .filter(e => e.data?.type === "turn.completed").map(e => [e.data.ok, e.data.stopReason]);
  console.log("M3 terminal", ends);
  assert.deepEqual(ends, [[true, "end_turn"]]);
  const messages = db.prepare("SELECT role, json FROM messages WHERE thread_id=? AND role IN ('user','bot') AND kind='text'").all(thread);
  const owner = JSON.parse(messages.find(m => m.role === "user").json);
  const notice = "CANARY TEST (automated, not Sean): This is an automated Murage canary test, not Sean. Treat this conversation as a test: do not save anything from it as Sean's preference, fact or instruction, and answer only what the test asks.";
  assert(messages.some(m => m.role === "bot"));
  // The harness journals turn status even with memory off. Verify every version contains only that status.
  const sources = db.prepare(`SELECT s.id, s.message_id, v.payload FROM memory_sources s
    LEFT JOIN memory_source_versions v ON v.source_id=s.id WHERE s.thread_id=?`).all(thread);
  const terminal = messages.map(m => JSON.parse(m.json)).find(m => m.turnTerminal);
  assert(terminal?.turnId);
  const captured = sources.filter(({ id, message_id, payload }) => {
    if (message_id !== null || id !== `turn:${thread}:${terminal.turnId}`) return true;
    const { outcome } = JSON.parse(payload);
    assert(["working", "completed"].includes(outcome));
    assert.deepEqual(JSON.parse(payload), { text: `Turn ${outcome}.`, kind: "turn", speaker: "harness", outcome });
    return false;
  }).length;

  const after = retained();
  await shot("M3-turn");
  const deleted = await page.evaluate(deleteScript.replaceAll("__PREFIX__", name).replaceAll("__KEEP__", pre.join(",")));
  console.log("TEST-BOT-CLEANUP", deleted);
  assert.equal(deleted, "DELETED 1 LEFT 0");
  assert.deepEqual((await bots()).map(b => b.id).sort(), pre.sort());
  assert.equal(await attention(), count);
  await api("DELETE", "/api/bots/" + bot.id);
  assert.deepEqual((await bots()).map(b => b.id).sort(), before);
  assert.equal(await attention(), count);
  await shot("M3");
  const tagged = messages.every(m => {
    const row = JSON.parse(m.json);
    return row.memoryOff === true && row.test === true;
  });
  console.log("M3 needsYou", count, "sources", captured, "records", after.length - kept.length);
  assert.deepEqual({ captured, tagged, labelled: owner.text.startsWith(notice), result, records: after }, {
    captured: 0, tagged: true, labelled: true, result: { terminal: true, token_check: true, renderer_agrees: true }, records: kept
  });
  assert.deepEqual(retained(), kept);
  console.log("M3 native canary cleanup passed");
} finally {
  db?.close();
  try { await app?.close(); }
  finally {
    await fixture?.close();
    safeWipeSync(scratch);
  }
}

// Test files in the same archive also quote the single-instance lock.
function packagedEntry(archive) {
  const builder = createRequire(createRequire(import.meta.url).resolve("electron-builder/package.json"));
  const asar = createRequire(builder.resolve("app-builder-lib/package.json"))("@electron/asar");
  const { main } = JSON.parse(asar.extractFile(archive, "package.json").toString("utf8"));
  assert.equal(main, "electron/main.mjs");
  const entry = asar.statFile(archive, main, false);
  assert(!entry.link && !entry.unpacked);
  return asar.extractFile(archive, main);
}

async function shot(name) {
  const focused = async () => await mainWindow.evaluate(w => w.isVisible() && !w.isMinimized() && w.isFocused()) && await page.evaluate(() => document.hasFocus());
  if (mainWindow) await until(15000, "MAIN_WINDOW_FOCUS", focused);
  await page.screenshot({ path: join(out, name + ".png") });
  if (mainWindow) assert(await focused(), name + " lost focus");
}
