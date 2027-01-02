import assert from "node:assert/strict";
import { safeWipeSync } from "../server/testing/safe-wipe.mjs";
import { EventEmitter } from "node:events";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { readFileSync, mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import vm from "node:vm";
import test from "node:test";
import { openInstallationRecoveryWindow } from "./installation-recovery-window.mjs";
import { updateRecoveryWords } from "./update-recovery-copy.mjs";

test("encrypted key selection and lazy reread await host verification", async () => {
  for (const failAt of [1, 2]) {
    const root = mkdtempSync(path.join(tmpdir(), "murage-key-order-"));
    try {
      const data = path.join(root, "data"), key = path.join(root, "key.txt"); mkdirSync(data);
      // The missing file in case one proves verification refuses before reading.
      if (failAt === 2) writeFileSync(key, "# public key: age1" + "q".repeat(58) + "\nAGE-SECRET-KEY-1" + "A".repeat(60) + "\n");
      let handler, verified = 0, ran = 0;
      class Window extends EventEmitter {
        constructor() { super(); this.webContents = new EventEmitter(); this.webContents.mainFrame = { url: "" }; this.webContents.setWindowOpenHandler = () => {}; }
        isDestroyed() { return false; }
        loadFile(file) { this.webContents.mainFrame.url = pathToFileURL(file).href; return Promise.resolve(); }
      }
      const opened = openInstallationRecoveryWindow({ BrowserWindow: Window,
        ipcMain: { handle: (_channel, fn) => { handler = fn; }, removeHandler() {} },
        baseDir: path.resolve("electron"), context: { dataDirectory: data }, isAvailable: () => true, encryptedAvailable: () => true,
        dialog: { showSaveDialog: async () => ({ canceled: false, filePath: path.join(root, "output.age") }),
          showOpenDialog: async () => ({ canceled: false, filePaths: [key] }), showMessageBox: async () => ({ response: 1 }) },
        verifyEncrypted: async () => { if (++verified === failAt) throw Object.assign(Error("unverified"), { code: "AGE_TOOL_UNVERIFIED" }); },
        run: async (_operation, parameters) => { ran++; await parameters.readIdentity(); throw Error("unexpected identity acceptance"); },
      });
      const wc = opened.window.webContents;
      const state = await handler({ sender: wc, senderFrame: wc.mainFrame }, { action: "backup-encrypted" });
      assert.equal(state.error, "AGE_TOOL_UNVERIFIED"); assert.equal(verified, failAt); assert.equal(ran, failAt - 1);
    } finally { safeWipeSync(root); }
  }
});

test("dedicated recovery window checks exact main frame and exposes only its narrow bridge", async () => {
  let options, handler, removed = false;
  class Window extends EventEmitter {
    constructor(input) { super(); options = input; this.webContents = new EventEmitter(); this.webContents.mainFrame = { url: "" }; this.webContents.setWindowOpenHandler = callback => { this.openWindow = callback; }; }
    isDestroyed() { return false; }
    loadFile(file) { this.webContents.mainFrame.url = pathToFileURL(file).href; return Promise.resolve(); }
  }
  const ipcMain = { handle: (_channel, callback) => { handler = callback; }, removeHandler: () => { removed = true; } };
  let confirmation, updates = 0;
  const opened = openInstallationRecoveryWindow({ BrowserWindow: Window, ipcMain, baseDir: path.resolve("electron"),
    dialog: { showMessageBox: async (_win, options) => { confirmation = options; return { response: 0 }; } },
    context: { skin: "dark", reason: "fixture", updateMessages: updateRecoveryWords("fr") }, isAvailable: () => true,
    updatePause: () => true, updateBackup: () => { updates++; } });
  const wc = opened.window.webContents;
  assert.deepEqual(options.webPreferences, { contextIsolation: true, sandbox: true, nodeIntegration: false, webviewTag: false, preload: path.resolve("electron/recovery/preload.cjs") });
  assert.equal((await handler({ sender: wc, senderFrame: wc.mainFrame }, { action: "state" })).context.reason, "fixture");
  await handler({ sender: wc, senderFrame: wc.mainFrame }, { action: "update-without-backup" });
  assert.equal(confirmation?.title, "Murage");
  assert.equal(confirmation.message, updateRecoveryWords("fr")["backup-confirm"]);
  assert.equal(confirmation.defaultId, 0);
  assert.equal(confirmation.cancelId, 0);
  assert.equal(updates, 0);
  await assert.rejects(handler({ sender: {}, senderFrame: wc.mainFrame }, { action: "state" }), /UNTRUSTED/);
  await assert.rejects(handler({ sender: wc, senderFrame: { url: wc.mainFrame.url } }, { action: "state" }), /UNTRUSTED/);
  wc.mainFrame.url += "?foreign";
  await assert.rejects(handler({ sender: wc, senderFrame: wc.mainFrame }, { action: "state" }), /UNTRUSTED/);
  let prevented = false;
  wc.emit("will-navigate", { preventDefault() { prevented = true; } });
  assert.equal(prevented, true);
  assert.deepEqual(opened.window.openWindow(), { action: "deny" });
  opened.window.emit("closed"); assert.equal(removed, true);

  let exposed;
  vm.runInNewContext(readFileSync(new URL("./recovery/preload.cjs", import.meta.url), "utf8"), { require: name => {
    assert.equal(name, "electron");
    return { contextBridge: { exposeInMainWorld: (key, value) => { exposed = { key, value }; } }, ipcRenderer: { invoke: (...args) => args } };
  } });
  assert.equal(exposed.key, "murageRecovery");
  assert.deepEqual(Object.keys(exposed.value), ["action"]);
  assert.equal(exposed.value.action("state")[0], "installation-recovery:action");
});

test("after Undo a restore of a separate copy, the page names the folder Murage opens next", async () => {
  let handler;
  class Window extends EventEmitter {
    constructor() { super(); this.webContents = new EventEmitter(); this.webContents.mainFrame = { url: "" }; this.webContents.setWindowOpenHandler = () => {}; }
    isDestroyed() { return false; }
    loadFile(file) { this.webContents.mainFrame.url = pathToFileURL(file).href; return Promise.resolve(); }
  }
  const restored = path.join(tmpdir(), "recovered-installations", "copy", "data"), original = path.join(tmpdir(), "original-data");
  const status = "rolled-back", opensNext = original;
  const opened = openInstallationRecoveryWindow({ BrowserWindow: Window,
    ipcMain: { handle: (_channel, fn) => { handler = fn; }, removeHandler() {} },
    baseDir: path.resolve("electron"), context: { dataDirectory: restored, backupMode: true }, isAvailable: () => true,
    dialog: { showMessageBox: async () => ({ response: 1 }) },
    run: async operation => { assert.equal(operation, "rollback"); return { status, receipt: "r", retainedCandidate: null, ...(opensNext ? { opensNext } : {}) }; },
  });
  const wc = opened.window.webContents, event = { sender: wc, senderFrame: wc.mainFrame };
  assert.equal((await handler(event, { action: "state" })).context.dataDirectory, restored);
  const undone = await handler(event, { action: "rollback" });
  assert.equal(undone.error, null);
  assert.equal(undone.result.status, "rolled-back");
  assert.equal(undone.context.dataDirectory, original);
  assert.equal((await handler(event, { action: "state" })).context.dataDirectory, original);
});

test("an Undo in the same folder keeps naming that folder", async () => {
  let handler;
  class Window extends EventEmitter {
    constructor() { super(); this.webContents = new EventEmitter(); this.webContents.mainFrame = { url: "" }; this.webContents.setWindowOpenHandler = () => {}; }
    isDestroyed() { return false; }
    loadFile(file) { this.webContents.mainFrame.url = pathToFileURL(file).href; return Promise.resolve(); }
  }
  const data = path.join(tmpdir(), "same-data");
  const opened = openInstallationRecoveryWindow({ BrowserWindow: Window,
    ipcMain: { handle: (_channel, fn) => { handler = fn; }, removeHandler() {} },
    baseDir: path.resolve("electron"), context: { dataDirectory: data }, isAvailable: () => true,
    dialog: { showMessageBox: async () => ({ response: 1 }) },
    run: async () => ({ status: "rolled-back", receipt: "r", retainedCandidate: null }),
  });
  const wc = opened.window.webContents;
  assert.equal((await handler({ sender: wc, senderFrame: wc.mainFrame }, { action: "rollback" })).context.dataDirectory, data);
});

test("T23 renderer hides every unavailable update-pause control even with stale selections",()=>{
 const elements=new Map(),actions=["retry","diagnostics","backup","restore","restore-separate","restore-encrypted-new","activate","capture-separate"],buttons=actions.map(action=>({dataset:{action},addEventListener(){}}));
 const context={document:{documentElement:{dataset:{}},querySelectorAll:()=>buttons,getElementById:id=>{if(!elements.has(id))elements.set(id,{dataset:{}});return elements.get(id);}},murageRecoveryMessages:{sentence:()=>"",skippedLines:()=>[]}};
 vm.createContext(context);const renderer=readFileSync(new URL("./recovery/renderer.js",import.meta.url),"utf8");vm.runInContext(renderer.slice(0,renderer.indexOf("async function action(")),context);
 context.state={allowedActions:["state","diagnostics"],available:true,encryptedAvailable:true,separateAvailable:true,captureAvailable:true,selection:{separate:true,encrypted:true},review:{files:1,bytes:2},context:{updatePause:true}};
 vm.runInContext("render(state)",context);
 for(const b of buttons)assert.equal(b.hidden,b.dataset.action!=="diagnostics");
 for(const id of ["preview","activation-review","capture-recovery","separate-recovery","encrypted-backup"])assert.equal(elements.get(id).hidden,true);
});
test("update recovery translations and source hashes cover every shipped locale",async()=>{
 const {createHash}=await import("node:crypto");const {updateRecoveryCopy,updateRecoveryWords}=await import("./update-recovery-copy.mjs");
 const hashes=JSON.parse(readFileSync(new URL("../src/locales/source-hashes.json",import.meta.url),"utf8"));
 const backupHashes=JSON.parse(readFileSync(new URL("../src/locales/lazy/backups/source-hashes.json",import.meta.url),"utf8"));
 for(const locale of ["en","de","es","fr","pt-br","ja","zh","hi"]){
  const words=updateRecoveryWords(locale),catalog=JSON.parse(readFileSync(new URL(`../src/locales/${locale}.json`,import.meta.url),"utf8"));
  const backups=JSON.parse(readFileSync(new URL(`../src/locales/lazy/backups/${locale}.json`,import.meta.url),"utf8"));
  for(const [key,english] of Object.entries(updateRecoveryCopy)){
   const backup=["remoteUnconfirmed","remoteWaiting","autoPaused"].includes(key);
   const id=backup?key:"updateRecovery."+key;
   assert.equal(words[key],(backup?backups:catalog)[id]);
   if(locale!=="en")assert.equal((backup?backupHashes:hashes).locales[locale][id],createHash("sha256").update(english).digest("hex"));
  }
 }
});

test('F9 update pause hides whole restore sections and uses update waiting copy',()=>{
 const elements=new Map(),html=readFileSync(new URL('./recovery/index.html',import.meta.url),'utf8');
 const context={document:{documentElement:{dataset:{}},querySelectorAll:()=>[],getElementById:id=>{if(!elements.has(id))elements.set(id,{dataset:{}});return elements.get(id);}},murageRecoveryMessages:{sentence:()=>'',skippedLines:()=>[]}};vm.createContext(context);
 const renderer=readFileSync(new URL('./recovery/renderer.js',import.meta.url),'utf8');vm.runInContext(renderer.slice(0,renderer.indexOf('async function action(')),context);
 context.state={busy:true,context:{updatePause:true,updateMessages:{'update-wait':'Please wait for this step.'}}};vm.runInContext('render(state)',context);
 for(const id of ['legacy-recovery','activation-section']){assert.match(html,new RegExp('<section id="'+id+'"'));assert.equal(elements.get(id)?.hidden,true);}
 assert.equal(elements.get('status').textContent,'Please wait for this step.');assert.doesNotMatch(elements.get('status').textContent,/large backup/);
});

// 1.0.19 stuck users (RECOVERY-STUCK-FABLE T2): the ownership box offers "This is my computer, continue" only when the host does.
test("foreign ownership shows the set-aside button only when offered, in the page's language", () => {
  const html = readFileSync(new URL("./recovery/index.html", import.meta.url), "utf8");
  assert.match(html, /<div id="set-aside" hidden>[\s\S]*<button data-action="set-aside-foreign" id="set-aside-foreign" class="primary">This is my computer, continue<\/button>/);
  const elements = new Map(), buttons = ["set-aside-foreign", "retry", "diagnostics"].map(action => ({ dataset: { action }, addEventListener() {} }));
  const context = { document: { documentElement: { dataset: {} }, querySelectorAll: () => buttons, getElementById: id => { if (!elements.has(id)) elements.set(id, { dataset: {} }); return elements.get(id); } }, murageRecoveryMessages: { sentence: () => "", skippedLines: () => [] } };
  vm.createContext(context);
  const renderer = readFileSync(new URL("./recovery/renderer.js", import.meta.url), "utf8");
  vm.runInContext(renderer.slice(0, renderer.indexOf("async function action(")), context);
  const ownership = { claimKind: "primary", recordedHost: "old-name", currentHost: "new-name" };
  const words = updateRecoveryWords("de");
  for (const [setAsideAvailable, shown] of [[false, false], [true, true]]) {
    context.state = { allowedActions: ["state", "diagnostics", "retry", "set-aside-foreign"], available: false, setAsideAvailable, context: { ownership, updateMessages: words } };
    vm.runInContext("render(state)", context);
    assert.equal(elements.get("set-aside").hidden, !shown);
    assert.equal(elements.get("ownership-leave").hidden, shown);
    assert.equal(buttons[0].disabled, !shown);
    assert.equal(elements.get("set-aside-foreign").textContent, words["set-aside-foreign"]);
    assert.equal(elements.get("set-aside-note").textContent.includes(words["set-aside-foreign"]), true);
  }
  context.state = { allowedActions: ["state", "diagnostics", "retry", "set-aside-foreign"], available: false, setAsideAvailable: true, context: { ownership: null, updateMessages: words } };
  vm.runInContext("render(state)", context);
  assert.equal(elements.get("set-aside").hidden, true);
});
test("lease refusals on the recovery page read as another copy open or a set-aside refused", () => {
  const context = {};
  vm.runInNewContext(readFileSync(new URL("./recovery/messages.js", import.meta.url), "utf8"), context);
  const { sentence } = context.murageRecoveryMessages;
  for (const code of ["LEASE_BUSY", "LEASE_CHILD_BUSY"]) assert.equal(sentence(code), updateRecoveryWords("en")["lease-busy"]);
  assert.equal(sentence("LEASE_TAKEOVER_REFUSED"), updateRecoveryWords("en").LEASE_TAKEOVER_REFUSED);
});

// MC63 n1c (rv-restoreforget1-n1b-opus note 2): an Undo that undid only a restore made inside the selected copy succeeded; the page says so
// plainly and tells the person how to go back to the original, instead of the usual hand-back line.
test("an Undo of a restore inside the selected copy reads as done, with the way back to the original", () => {
  const elements = new Map();
  const context = { document: { documentElement: { dataset: {} }, querySelectorAll: () => [], getElementById: id => { if (!elements.has(id)) elements.set(id, { dataset: {} }); return elements.get(id); } }, murageRecoveryMessages: { sentence: () => "", skippedLines: () => [] } };
  vm.createContext(context);
  const renderer = readFileSync(new URL("./recovery/renderer.js", import.meta.url), "utf8");
  vm.runInContext(renderer.slice(0, renderer.indexOf("async function action(")), context);
  context.state = { result: { ok: true, operation: "rollback", status: "rolled-back", selectionKept: true, retainedCandidate: "/fixture/kept" } };
  vm.runInContext("render(state)", context);
  assert.equal(elements.get("status").textContent, "The last restore into this copy is undone, and the copy is back as it was. Murage still opens this restored copy; to go back to your original data, choose Undo a restore again. The undone restore is kept at: /fixture/kept");
  context.state = { result: { ok: true, operation: "rollback", status: "rolled-back", retainedCandidate: "/fixture/kept" } };
  vm.runInContext("render(state)", context);
  assert.equal(elements.get("status").textContent, "Your previous data is back. The restored copy is kept at: /fixture/kept");
});
