"use strict";

// Electron 44 client certificates on main-process `net` requests (1.0.24 fallback bump; owner q1024-bumpelectron44).
// HOME points at a scratch NSS store holding one client certificate issued by a scratch CA; a local HTTPS server asks
// for a certificate from that CA and reports what it received. Each result is one line: `RESULT <name> <json>`.

const https = require("node:https");
const { readFileSync } = require("node:fs");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { app, net, session } = require("electron");

const dir = process.env.FIXTURE_TLS_DIR;
const say = (name, value) => process.stdout.write(`RESULT ${name} ${JSON.stringify(value)}\n`);

async function main() {
  // main.mjs's startup side effects, as main.mjs runs them: every bare `import "<module>";` it makes, in its order (none of
  // them starts the app; the Sentinel and memory clean-up entries act only on their own argv). The handler is installed only
  // if main.mjs imports it, so a main.mjs without that import (or a build without the module, rc13) runs with no handler.
  const main = path.join(__dirname, "../main.mjs");
  for (const [, spec] of readFileSync(main, "utf8").matchAll(/^import\s+"([^"]+)";/gm)) await import(pathToFileURL(path.resolve(path.dirname(main), spec)).href);
  const read = (name) => readFileSync(path.join(dir, name));
  const server = https.createServer({ key: read("server.key"), cert: read("server.crt"), ca: read("ca.crt"), requestCert: true, rejectUnauthorized: false },
    (req, res) => { const peer = req.socket.getPeerCertificate(); res.end(JSON.stringify({ subject: peer?.subject?.CN ?? null })); });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  // The scratch server certificate is trusted for this fixture's own origin only.
  session.defaultSession.setCertificateVerifyProc((request, callback) => callback(request.hostname === "127.0.0.1" ? 0 : -3));
  const response = await net.fetch(`https://127.0.0.1:${server.address().port}/`).then((r) => r.json(), (error) => ({ error: String(error?.message ?? error) }));
  say("net-fetch", response);
  server.close();
}

app.whenReady().then(main).then(
  () => { say("done", true); app.murageShutdownCause = "automatic"; app.quit(); },
  (error) => { say("fatal", String(error?.stack ?? error)); app.exit(1); },
);
