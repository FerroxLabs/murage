/**
 * Electron 44 emits app "select-client-certificate" for main-process `net` requests too, with webContents null, and when
 * nothing handles it Chromium presents the first matching platform client certificate (Electron 43 failed those requests
 * with ERR_SSL_CLIENT_AUTH_CERT_NEEDED). The app's own requests (updater, Cloud Home) never authenticate with a client
 * certificate, so they continue without one; requests from a WebContents keep their own handlers and defaults.
 * main.mjs imports this module for its side effect, ahead of every module that can make a request.
 * Owner: q1024-bumpelectron44.
 */
import { app } from "electron";

app.on("select-client-certificate", (event, webContents, _url, _list, callback) => {
  if (webContents) return;
  event.preventDefault();
  callback();
});
