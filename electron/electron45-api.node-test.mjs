// Electron 45 API changes on the real Electron runtime (1.0.24 bump; owner q1024-bumpelectron). The fixtures run
// paste-menu-item.mjs, the cloud-home:connect-paste handler and the main-window permission policy inside a real Electron
// process on Chromium's headless Ozone platform.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const cached = new Map();
function results(name = "clipboard") {
  if (cached.has(name)) return cached.get(name);
  const fixture = fileURLToPath(new URL(`./fixtures/electron45-${name}.cjs`, import.meta.url));
  const run = spawnSync(require("electron"), ["--ozone-platform=headless", "--no-sandbox", "--disable-gpu", fixture],
    { encoding: "utf8", timeout: 90_000, env: { ...process.env, ELECTRON_ENABLE_LOGGING: "" } });
  const found = {};
  for (const [, name, json] of (run.stdout ?? "").matchAll(/^RESULT (\S+) (.*)$/gm)) found[name] = JSON.parse(json);
  assert.equal(found.done, true, `fixture did not finish:\n${run.stdout}\n${run.stderr}`);
  cached.set(name, found);
  return found;
}
const linux = { skip: process.platform !== "linux" && "headless Ozone is Linux only", timeout: 120_000 };

test("a copied file enables Paste when Chromium reports canPaste=false", linux, () => {
  assert.deepEqual(results()["paste-file"], { enabled: true, role: null });
});

test("a copied image enables Paste when Chromium reports canPaste=false", linux, () => {
  assert.deepEqual(results()["paste-image"], { enabled: true, role: null });
});

test("plain text alone keeps the attachment Paste off", linux, () => {
  assert.deepEqual(results()["paste-text"], { enabled: false, role: "paste" });
});

test("Use copied link hands the copied door link itself to the client", linux, () => {
  assert.deepEqual(results()["connect-paste"].pasted, ["murage://door?h=home-1&o=x#t=FIXTURE.TICKET"]);
});

test("screen preview with its one-shot intent captures video through Electron 45's display-capture request", linux, () => {
  assert.deepEqual(results("display")["display-with-intent"], { tracks: ["video"] });
});

test("display-capture stays behind the intent guard, video only; the microphone alone keeps media", linux, () => {
  const found = results("display");
  assert.ok(found["display-without-intent"].error, "screen capture needs an intent");
  assert.ok(found["display-with-audio"].error, "display audio is refused");
  assert.deepEqual(found.microphone, { tracks: ["audio"] });
  assert.ok(found.camera.error, "camera is refused");
  assert.deepEqual(found.permissions.filter(([name]) => name === "display-capture").map(([, types, allowed]) => [types, allowed]),
    [[["video"], true], [["video"], true], [["audio", "video"], false]]);
});
