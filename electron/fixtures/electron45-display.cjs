"use strict";

// Electron 45 screen capture (1.0.24 bump; owner q1024-bumpelectron). Electron 45 reports getDisplayMedia to the
// permission request handler as "display-capture" (Electron 43 sent "media" with an empty list). The handlers here are
// the exact main.mjs default-session decisions bound to an owned window, plus screen-preview's one-shot intent guard.
// The capture target is this fixture's own frame, never a screen; Chromium's fake device stands in for the microphone.

const http = require("node:http");
const { app, BrowserWindow, session } = require("electron");

app.commandLine.appendSwitch("use-fake-device-for-media-stream");
const say = (name, value) => process.stdout.write(`RESULT ${name} ${JSON.stringify(value)}\n`);

async function main() {
  const { mainAppPermissionCheckAllowed, mainAppPermissionRequestAllowed } = await import("../app-permissions.mjs");
  const screenPreview = require("../screen-preview.cjs");
  const server = http.createServer((_req, res) => { res.setHeader("content-type", "text/html"); res.end("<!doctype html><title>fixture</title>"); });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const win = new BrowserWindow({ show: false, webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false } });
  const owned = () => (win.isDestroyed() ? null : win.webContents);
  const permissions = [];
  session.defaultSession.setPermissionCheckHandler((contents, permission, requestingOrigin, details) =>
    mainAppPermissionCheckAllowed({ contents, permission, requestingOrigin, details, ownedContents: owned(), origin }));
  session.defaultSession.setPermissionRequestHandler((contents, permission, callback, details) => {
    const allowed = mainAppPermissionRequestAllowed({ contents, permission, details, ownedContents: owned(), origin });
    permissions.push([permission, details.mediaTypes ?? null, allowed]);
    callback(allowed);
  });
  const guard = screenPreview.createDisplayMediaGuard();
  session.defaultSession.setDisplayMediaRequestHandler((request, callback) => {
    const allowed = guard.consume(request, origin);
    screenPreview.invokeDisplayMediaCallback(callback, allowed ? { video: request.frame } : {});
  });
  const capture = (expression) => win.webContents.executeJavaScript(`(${expression}).then(stream => {
    const tracks = stream.getTracks().map(track => track.kind); stream.getTracks().forEach(track => track.stop()); return { tracks };
  }).catch(error => ({ error: error.name }))`, true);
  await win.loadURL(origin);

  guard.begin(win.webContents.mainFrame);
  say("display-with-intent", await capture("navigator.mediaDevices.getDisplayMedia({video:true,audio:false})"));
  say("display-without-intent", await capture("navigator.mediaDevices.getDisplayMedia({video:true,audio:false})"));
  guard.begin(win.webContents.mainFrame);
  say("display-with-audio", await capture("navigator.mediaDevices.getDisplayMedia({video:true,audio:true})"));
  say("microphone", await capture("navigator.mediaDevices.getUserMedia({audio:true})"));
  say("camera", await capture("navigator.mediaDevices.getUserMedia({video:true})"));
  say("permissions", permissions);
  server.close();
}

app.whenReady().then(main).then(
  () => {
    say("done", true);
    app.murageShutdownCause = "automatic";
    app.quit();
  },
  (error) => { say("fatal", String(error?.stack ?? error)); app.exit(1); },
);
