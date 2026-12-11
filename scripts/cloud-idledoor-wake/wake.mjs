// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// q1026-idledoor wake witness (ASTRA pass-2 High, electron/main.mjs powerMonitor "resume" listener; MAIN option A): boots the REAL
// app (electron/main.mjs, unpackaged, Cloud force-on) in real Electron with a real Secret Service (gnome-keyring under
// dbus-run-session; the app's own configureLinuxPasswordStore picks it), pairs this computer with the real home (home.mjs) so the
// sealed record is written by the real store, lets the home count it idle, then fires the real powerMonitor "resume" listeners.
// Asserts: the Connect panel is never shown, the record is kept, and no page opens (D1: only the Open button opens one;
// electron/cloud-home-idledoor.test.mjs W-OPEN/W-D2 press it, since main pins the real control plane's key, not this fixture home's). The system browser
// (shell.openExternal) is the only fixture on the desktop side. Run through docker-run.sh (needs the keyring image).
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, createPublicKey } from "node:crypto";
import { mkdirSync } from "node:fs";
import { _electron } from "@playwright/test";

const [electronPath, appDir, origin, tmp] = process.argv.slice(2);
const SITE = "https://murage-site-preview.vercel.app"; // the staging site main.mjs pins (CLOUD_HOME_CP.staging), as the record's cpEnvironment
const until = async (what, fn, ms = 60_000) => { const end = Date.now() + ms; for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) throw new Error("SETUP timeout: " + what); await new Promise(r => setTimeout(r, 250)); } };
const control = async (path) => (await fetch("http://127.0.0.1:7070" + path)).json();

const homeProc = spawn(process.execPath, [appDir + "/scripts/cloud-idledoor-wake/home.mjs", origin, tmp + "/home.crt", tmp + "/home.key", tmp + "/home.db"], { stdio: ["ignore", "pipe", "inherit"], env: { ...process.env, MURAGE_CLOUD_ROLE: "home" } });
const homeInfo = await new Promise((resolve, reject) => { let out = ""; homeProc.stdout.on("data", (c) => { out += c; const m = /HOME READY (.*)\n/.exec(out); if (m) resolve(JSON.parse(m[1])); }); homeProc.on("exit", (c) => reject(new Error("SETUP home exited " + c))); });

const userData = tmp + "/user-data", data = tmp + "/data"; mkdirSync(userData, { recursive: true }); mkdirSync(data, { recursive: true });
const env = { PATH: process.env.PATH, HOME: process.env.HOME, DISPLAY: process.env.DISPLAY, XAUTHORITY: process.env.XAUTHORITY ?? "", DBUS_SESSION_BUS_ADDRESS: process.env.DBUS_SESSION_BUS_ADDRESS,
  NODE_EXTRA_CA_CERTS: tmp + "/home.crt", MURAGE_DESKTOP_CLOUD: "1", MURAGE_USER_DATA: userData, MURAGE_DATA_DIR: data, MURAGE_DEV_DATA_DIR: tmp + "/dev-data", LANG: "en_US.UTF-8" };
const app = await _electron.launch({ executablePath: electronPath, args: ["--no-sandbox", appDir], cwd: appDir, env, timeout: 120_000 });
const stdout = []; app.process().stdout.on("data", (c) => stdout.push(String(c))); app.process().stderr.on("data", (c) => stdout.push(String(c)));
let exitCode = 0;
try {
  // SETUP: a real Secret Service, and main.mjs has reached its powerMonitor wiring (the Cloud resume listener is the last "resume" one).
  const backend = await app.evaluate(({ safeStorage }) => safeStorage.getSelectedStorageBackend());
  if (backend !== "gnome_libsecret") throw new Error("SETUP safeStorage backend " + backend);
  // main.mjs registers its suspend listeners in one synchronous block with the Cloud resume one: wait until that count is up and steady.
  let seen = -1, steadySince = Date.now();
  const listeners = await until("main.mjs power listeners registered", async () => {
    const n = await app.evaluate(({ powerMonitor }) => ({ suspend: powerMonitor.listenerCount("suspend"), resume: powerMonitor.listenerCount("resume") }));
    if (n.suspend !== seen) { seen = n.suspend; steadySince = Date.now(); }
    return n.suspend >= 3 && Date.now() - steadySince > 3000 ? n : null;
  }, 180_000);
  // The system browser and the Connect panel, observed (the browser is the fixture; nothing else on the desktop is replaced).
  await app.evaluate(({ shell, BrowserWindow }) => {
    globalThis.__wake = { opened: [], showConnect: 0 };
    shell.openExternal = async (url) => { globalThis.__wake.opened.push(url); };
    for (const win of BrowserWindow.getAllWindows()) { const send = win.webContents.send.bind(win.webContents); win.webContents.send = (channel, ...a) => { if (channel === "cloud-home:show-connect") globalThis.__wake.showConnect++; return send(channel, ...a); }; }
  });
  // Pair this computer with the real home through the real client and store (real safeStorage), into the folder main.mjs reads
  // (per control plane since BCAPP2: cloudHomesDirectoryName("staging"); "cloud-homes" on trees before it).
  const keys = await app.evaluate(async ({ app: a }, dir) => {
    const { generateDeviceKeys } = process.getBuiltinModule("node:module").createRequire(dir + "/")("./electron/cloud-home-store.mjs");
    globalThis.__keys = generateDeviceKeys(); return { sessionPublicKey: globalThis.__keys.sessionPublicKey, assertionPublicKey: globalThis.__keys.assertionPublicKey };
  }, "file://" + appDir);
  const { code } = await control(`/mint?publicKey=${encodeURIComponent(keys.sessionPublicKey)}&assertionKey=${encodeURIComponent(keys.assertionPublicKey)}`);
  const paired = await app.evaluate(async ({ app: a, safeStorage }, { dir, origin, code, jwk, site, homeId, account }) => {
    const { createCloudHomeStore, cloudHomesDirectoryName } = process.getBuiltinModule("node:module").createRequire(dir + "/")("./electron/cloud-home-store.mjs");
    const homes = a.getPath("userData") + "/" + (cloudHomesDirectoryName?.("staging") ?? "cloud-homes");
    const { createCloudHomeClient } = process.getBuiltinModule("node:module").createRequire(dir + "/")("./electron/cloud-home-client.mjs");
    const store = createCloudHomeStore({ safeStorage, directory: homes, environment: "staging" });
    const pairer = createCloudHomeClient({ store, appVersion: a.getVersion(), confirmStepUp: async () => true, cp: { staging: { baseUrl: "https://cp.invalid", siteOrigin: site, jwk } }, cpEnvironment: "staging" });
    await pairer.pairWithDeviceCode({ homeId, homeOrigin: origin, code, account, cpEnvironment: "staging", keys: globalThis.__keys });
    return { list: await store.list(), sealed: process.getBuiltinModule("node:fs").readdirSync(homes) };
  }, { dir: "file://" + appDir, origin, code, jwk: homeInfo.jwk, site: SITE, homeId: homeInfo.homeId, account: homeInfo.account });
  if (!paired.list.includes(homeInfo.homeId)) throw new Error("SETUP pairing " + JSON.stringify(paired));
  const recordBefore = await app.evaluate(async ({ app: a, safeStorage }, { dir, homeId }) => {
    const { createCloudHomeStore, cloudHomesDirectoryName } = process.getBuiltinModule("node:module").createRequire(dir + "/")("./electron/cloud-home-store.mjs");
    const homes = a.getPath("userData") + "/" + (cloudHomesDirectoryName?.("staging") ?? "cloud-homes");
    return JSON.stringify(await createCloudHomeStore({ safeStorage, directory: homes, environment: "staging" }).load(homeId));
  }, { dir: "file://" + appDir, homeId: homeInfo.homeId });
  const idled = await control("/idle"); if (idled.changes !== 1) throw new Error("SETUP idle " + JSON.stringify(idled));
  const callsBefore = (await control("/calls")).length;

  // The wake: every real "resume" listener main.mjs registered, the Cloud one among them.
  // idlecanon2 item 8: the home refuses an idle device at /api/cloud/challenge (403 idle), so the client never reaches
  // /api/cloud/refresh; the wake settles on that challenge answer (or on a page, which fails below).
  const idleAtChallenge = (c) => c.path === "/api/cloud/challenge" && c.status === 403 && c.reason === "idle";
  await app.evaluate(({ powerMonitor }) => { powerMonitor.emit("resume"); });
  await until("the wake settles", async () => (await app.evaluate(() => globalThis.__wake.opened.length)) > 0
    || (await control("/calls")).slice(callsBefore).some(idleAtChallenge), 20_000).catch(() => null);
  await new Promise((r) => setTimeout(r, 3000));
  const wake = await app.evaluate(() => globalThis.__wake);
  const recordAfter = await app.evaluate(async ({ app: a, safeStorage }, { dir, homeId }) => {
    const { createCloudHomeStore, cloudHomesDirectoryName } = process.getBuiltinModule("node:module").createRequire(dir + "/")("./electron/cloud-home-store.mjs");
    const homes = a.getPath("userData") + "/" + (cloudHomesDirectoryName?.("staging") ?? "cloud-homes");
    return JSON.stringify(await createCloudHomeStore({ safeStorage, directory: homes, environment: "staging" }).load(homeId));
  }, { dir: "file://" + appDir, homeId: homeInfo.homeId });
  const calls = (await control("/calls")).slice(callsBefore), log = stdout.join("");
  console.log("WAKE " + JSON.stringify({ backend, listeners, opened: wake.opened, showConnect: wake.showConnect, recordKept: recordAfter === recordBefore, homeCalls: calls }));

  assert.equal(wake.showConnect, 0, "an idle computer is never sent back to the Connect panel");
  assert.ok(!log.includes("[cloud] door: revoked"), "no revoked path on wake");
  assert.equal(recordAfter, recordBefore, "the sealed record is kept, unchanged");
  const bind = createHash("sha256").update(createPublicKey(keys.sessionPublicKey).export({ type: "spki", format: "der" })).digest("hex");
  // canonical (d) D1 (MC63): sleep-resume never opens a page; only the Open button does. `bind` names the page it must not open.
  assert.deepEqual(wake.opened, [], `the wake opens no page (not ${SITE}/home/cloud/connect-app?k=${bind})`);
  // canonical (c), item 8: the real home said idle at the challenge (403 idle), and the client stopped there: no refresh was sent.
  assert.ok(calls.some(idleAtChallenge), "the scenario: the real home said 403 idle at /api/cloud/challenge");
  assert.deepEqual(calls.filter((c) => c.path === "/api/cloud/refresh"), [], "the client stops at the idle challenge: no refresh is sent");
  console.log("WITNESS GREEN");
} catch (error) {
  exitCode = 1;
  const at = /wake\.mjs:(\d+)/.exec(error?.stack ?? "");
  console.log(`WITNESS ${error?.name === "AssertionError" ? "RED" : "SETUP-FAIL"} ${error?.name} scripts/cloud-idledoor-wake/wake.mjs:${at?.[1] ?? "?"} ${error?.message}`);
  console.log("APPLOG-TAIL " + stdout.join("").split("\n").filter((l) => !l.includes("dbus/")).slice(-40).join("\n"));
} finally {
  await app.close().catch(() => {}); homeProc.kill();
}
process.exit(exitCode);
