// SPDX-License-Identifier: AGPL-3.0-or-later
// FIRSTRUN-1019 slice E: the update screen and the memory-upgrade restyle (tests E2, E4, E5, E7).
// E1 (the update layout) and E6 (closing during an upgrade still quits) are pinned in startup-splash.node-test.mjs and
// memory-upgrade-status.node-test.mjs / update-start-gate.node-test.mjs; E3 (What's new delivery) is src/lib/whats-new-startup.test.ts.

import test from "node:test";
import { readFileSync } from "node:fs";
import { EventEmitter } from "node:events";
import vm from "node:vm";
import assert from "node:assert/strict";
import { STARTUP_TEXT, splashPage, createStartupSplash } from "./startup-splash.mjs";
import { UPGRADE_TEXT, createUpgradeScreen } from "./upgrade-screen.mjs";
import { sampleState } from "../shared/upgrade-contract.mjs";
import { EMBER_DEFAULT_SVG, lockupSvg } from "../shared/murage-lockup.mjs";

const page = (options) => decodeURIComponent(splashPage(options).split(",").slice(1).join(","));
const LANGUAGES = ["en", "de", "es", "fr", "hi", "ja", "pt", "zh"];

test("E2 the note is in all 8 shipped languages and never on a brand-new install", () => {
  assert.deepEqual(Object.keys(STARTUP_TEXT).sort(), [...LANGUAGES].sort());
  for (const language of LANGUAGES) {
    const words = STARTUP_TEXT[language];
    assert.ok(typeof words.note === "string" && words.note.length > 0, `${language} has the note`);
    assert.ok(page({ mode: "update", version: "1.0.19", language }).includes(words.note), `${language} update screen says it`);
    if (language !== "en") assert.notEqual(words.note, STARTUP_TEXT.en.note, `${language} is translated`);
    for (const mode of ["first", "tip"]) {
      assert.ok(!page({ mode, language, note: "", version: "1.0.19" }).includes(`>${words.note}<`), `${language} ${mode} start never carries the update note`);
    }
  }
});

test("E4 every word of the upgrade view comes from upgrade-screen.mjs, and the page has the approved layout (UPDATESCREEN-1027)", () => {
  // every word on the memory-upgrade screen stays in upgrade-screen.mjs; the splash page defines none of them
  const html = page({ mode: "update", picture: null, version: "1.0.19", language: "en" });
  for (const key of ["working.title", "finishing.title", "quit"]) {
    assert.ok(UPGRADE_TEXT.en[key] && html.includes(UPGRADE_TEXT.en[key]), `the startup view reuses ${key}`);
  }
  for (const key of ["title", "left.many", "minimize", "quit.note", "quit.note.indexing"]) {
    assert.ok(typeof UPGRADE_TEXT.en[key] === "string" && UPGRADE_TEXT.en[key].length > 0, `UPGRADE_TEXT.en.${key} is still there`);
    assert.ok(!html.includes(UPGRADE_TEXT.en[key]), `the splash page does not restate "${key}"`);
  }
  for (const id of ["t", "bar", "pb", "p", "pc", "q", "min", "quit"]) assert.match(html, new RegExp(`id="${id}"`), `#${id} exists`);
  // the big mark cut off at the top right, one left-aligned column on the bottom edge, Minimize a button and Quit plain text
  assert.match(html, /body\[data-layout=upgrade\] \.big\{[^}]*position:fixed;[^}]*top:calc\(var\(--g\)\*-\.38\);right:calc\(var\(--g\)\*-\.11\)/);
  assert.match(html, /body\[data-layout=upgrade\]\{[^}]*justify-content:flex-end;[^}]*text-align:left/);
  assert.match(html, /\.ctl button\{[^}]*border-radius:8px/);
  assert.match(html, /\.ctl #quit\{background:none/);
});

test("E5 finishing mode hides the controls (pinned)", () => {
  const html = page({ mode: "update", version: "1.0.19", language: "en" });
  assert.ok(html.includes("body[data-mode=finishing] .ctl,body[data-mode=finishing] .q{visibility:hidden}"));
});

test("E7 default lockup when no picture exists (the 1.0.18 to 1.0.19 update)", () => {
  const html = page({ mode: "update", picture: null, version: "1.0.19", language: "en" });
  assert.ok(html.includes(lockupSvg({ size: 30, light: true, ember: "none" })));
  assert.ok(!html.includes("ember-default-0"));
  assert.ok(EMBER_DEFAULT_SVG.includes("ember-default-0"));
  assert.ok(!html.includes("<image "), "no saved face is drawn");
});

test("the lockup accepts a saved photo face but the splash never draws a face", () => {
  const photo = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 96 96"><defs><clipPath id="c"><circle cx="48" cy="48" r="48"/></clipPath></defs><g clip-path="url(#c)"><image href="data:image/png;base64,AAAA" x="0" y="0" width="96" height="96" preserveAspectRatio="none"/></g></svg>`;
  const uri = `data:image/svg+xml;base64,${Buffer.from(photo).toString("base64")}`;
  assert.doesNotThrow(() => lockupSvg({ size: 30, face: uri, ember: "static" }));
  assert.ok(lockupSvg({ size: 30, face: uri, ember: "static" }).includes(`href="${uri}"`));
  const external = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 9 9"><image href="https://example.com/x.png" width="9" height="9"/></svg>`;
  assert.throws(() => lockupSvg({ size: 30, face: `data:image/svg+xml;base64,${Buffer.from(external).toString("base64")}`, ember: "static" }));
  const bad = { v: 1, tipNext: 1, faceA: external, faceB: external, at: 1, tip: { id: "search", head: "H", line: "l", try: "t" } };
  const html = page({ mode: "tip", picture: bad, language: "en" });
  assert.doesNotMatch(html, /ember-default|<image |example.com/);
});

// Execute main's actual creation branch, with the real splash and upgrade reducer.
// Login and unpackaged launches both reach this branch with startupSplash = null.
for (const launch of ["login", "unpackaged"]) {
  test(`G3 ${launch}: a memory upgrade with no splash shows the mark immediately`, () => {
    const main = readFileSync(new URL("./main.mjs", import.meta.url), "utf8");
    const source = main.slice(main.indexOf("function showMemoryUpgradeProgress("), main.indexOf("function closeMemoryUpgradeWindow("));
    const windows = [];
    const scheduled = [];
    class Window extends EventEmitter {
      constructor(options) {
        super(); this.options = options; windows.push(this);
        this.webContents = Object.assign(new EventEmitter(), {
          setWindowOpenHandler() {}, executeJavaScript: (code) => { this.code = code; return Promise.resolve(); },
        });
      }
      loadURL(url) { this.html = decodeURIComponent(url.split(",").slice(1).join(",")); return Promise.resolve(); }
      setSize(width, height) { this.size = [width, height]; }
      show() { this.shown = true; }
      getBounds() { return { x: 0, y: 0, width: 480, height: 270 }; }
      isDestroyed() { return false; }
    }
    const asked = [];
    const context = vm.createContext({
      // the login start is on a small screen: the window takes the room there is
      screen: { getDisplayMatching: (bounds) => { asked.push(bounds); return { workArea: { width: 1366, height: launch === "login" ? 432 : 728 } }; } },
      desktopShutdownStarted: false, startupSplash: null, upgradeScreen: null, lastUpgradeView: "",
      BrowserWindow: Window, nativeTheme: { shouldUseDarkColors: true }, APP_ICON: undefined,
      systemLanguage: () => "en", requestOwnerQuit() {}, desktopDataDir: null,
      createUpgradeScreen,
      createStartupSplash: (options) => createStartupSplash({ ...options, timers: {
        now: () => 0, setTimeout: (fn, ms) => { scheduled.push(ms); return 1; }, clearTimeout() {},
      } }),
    });
    vm.runInContext(source, context);
    context.showMemoryUpgradeProgress({ state: "upgrading", total: 10, done: 1 }, 10);
    assert.equal(windows.length, 1);
    assert.equal(windows[0].options.show, true, "no grace before the memory window appears");
    assert.match(windows[0].html, /<svg class="big"/);
    assert.doesNotMatch(windows[0].html, /ember-default-0/);
    assert.deepEqual(windows[0].size, [480, launch === "login" ? 432 : 470]);
    assert.deepEqual(asked, [{ x: 0, y: 0, width: 480, height: 270 }]);
    assert.equal(main.match(/createStartupSplash\(\{ [^\n]*workArea: \(w\) => screen\.getDisplayMatching\(w\.getBounds\(\)\)\.workArea/g).length, main.match(/createStartupSplash\(\{/g).length, "every start-up window knows its screen");
    assert.match(windows[0].code, /"kind":"upgrade"/);
    assert.deepEqual(scheduled, [], "no startup timers during an upgrade");
    context.showMemoryUpgradeProgress({ state: "upgrading", total: 10, done: 2 }, 20);
    assert.equal(windows.length, 1, "later progress reuses the same window");
  });
}

test("the shell hands the start's own milestones to the upgrade window, so its number goes on to the opening", () => {
  const main = readFileSync(new URL("./main.mjs", import.meta.url), "utf8");
  const from = main.indexOf('if (message?.type === "startup-stage") {'), source = main.slice(from, main.indexOf("if (receiveDesktopSurfaceSecret(message)) return;", from));
  const screen = createUpgradeScreen({ language: "en" }), shown = [];
  const state = sampleState({ stage: "starting", phase: "settling", overall: 0.7, complete: false, step: { awakeElapsedMs: 0, unit: "none" }, eta: { stable: false } });
  assert.equal(screen.update({ state: "upgrading", upgrade: { ok: true, state } }).percent, 70);
  const context = vm.createContext({ upgradeScreen: screen, startupSplash: { upgrading: true, set: (view) => shown.push([view.title, view.percent]), stage() {} }, lastUpgradeView: "", String, JSON });
  const hear = vm.runInContext(`(message) => { ${source} }`, context);
  for (const stage of ["module.loaded", "database.open", "store.ready", "skillSweep.done", "listen", "ready"]) hear({ type: "startup-stage", stage });
  assert.deepEqual(shown, [["Updating your memory", 80], ["Updating your memory", 85], ["Updating your memory", 95], ["Opening Murage", 95], ["Opening Murage", 100]]);
  // a wait that never had a number is given none by them
  const unknown = createUpgradeScreen({ language: "en" });
  unknown.update({ state: "upgrading", upgrade: { ok: true, state: { ...state, overall: "unknown" } } });
  assert.equal(unknown.stage("store.ready"), null);
  assert.equal(unknown.stage("listen").percent, null);
});
