"use strict";

// Electron 45 client certificates through the app's own start (1.0.24 Electron 45 bump; owner q1024-bumpelectron).
// Preloaded with `electron -r <this file> <repo root>`: Electron then loads the app the way `electron .` (dev:desktop)
// and the packaged app do, from package.json "main" (electron/main.mjs) with the repo root as the app path, so main.mjs
// and every module it imports evaluate as at a real start. This file only watches: it adds no certificate handling of
// its own. HOME points at a scratch NSS store holding one client certificate issued by a scratch CA. Once main.mjs's
// window has loaded, a main-process net.fetch (what updater.mjs and cloud-home-window.mjs call) asks a local HTTPS
// server that requests a certificate from that CA what it received. Each result is one line: `RESULT <name> <json>`.
// Run by electron44-client-cert.node-test.mjs under xvfb-run; never touches a person's session.

const https = require("node:https");
const { readFileSync } = require("node:fs");
const path = require("node:path");
const { app, dialog, Menu, net, session } = require("electron");

const dir = process.env.FIXTURE_TLS_DIR;
const say = (name, value) => process.stdout.write(`RESULT ${name} ${JSON.stringify(value)}\n`);
// A failed start ends in main.mjs's native error box, which would hold this process until the test's timeout: the box is
// reported instead, and the app then leaves through its own startup-failure path.
let errorBoxes = 0;
dialog.showErrorBox = (title, content) => { errorBoxes += 1; say("error-box", { title, content }); };
const loaded = new Promise((resolve) => app.on("browser-window-created", (_event, win) => {
  win.webContents.once("did-finish-load", () => resolve(win));
}));

async function main() {
  await Promise.race([loaded, new Promise((_, reject) => setTimeout(() => reject(new Error("no window loaded")), 90_000))]);
  // The application menu main.mjs set: every quit entry must be its own owner-quit item (no "quit" role left), and the
  // Server menu is appended.
  const walk = (menu) => menu.items.flatMap((item) => [{ label: item.label, role: item.role ?? null }, ...(item.submenu ? walk(item.submenu) : [])]);
  const entries = walk(Menu.getApplicationMenu());
  say("app", { path: app.getAppPath(), quitRoles: entries.filter((entry) => entry.role === "quit").length,
    quitItems: entries.filter((entry) => /^quit/i.test(entry.label ?? "")).length, server: entries.some((entry) => entry.label === "Server"), errorBoxes });
  const read = (name) => readFileSync(path.join(dir, name));
  const server = https.createServer({ key: read("server.key"), cert: read("server.crt"), ca: read("ca.crt"), requestCert: true, rejectUnauthorized: false },
    (req, res) => { const peer = req.socket.getPeerCertificate(); res.end(JSON.stringify({ subject: peer?.subject?.CN ?? null })); });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  // The scratch server certificate is trusted for this fixture's own origin only.
  session.defaultSession.setCertificateVerifyProc((request, callback) => callback(request.hostname === "127.0.0.1" ? 0 : -3));
  const response = await net.fetch(`https://127.0.0.1:${server.address().port}/`).then((r) => r.json(), (error) => ({ error: String(error?.message ?? error) }));
  say("app-net-fetch", response);
  server.close();
}

app.whenReady().then(main).then(
  () => { say("done", true); app.exit(0); },
  (error) => { say("fatal", String(error?.stack ?? error)); app.exit(1); },
);
