// cdp.mjs <port> wait|state|accept-terms|shot <png>|eval <expr>|text|has <regex>|menu <label>   (q1026-rehearse2 canary kit, owner: q1026-rehearse2; runner: MAIN)
// Exit codes: 0 = ok / text present, 1 = text MISSING (has only) or not the expected state (accept-terms), 2 = the check itself failed
// (no page, eval error, crash). Callers must treat 2 (and anything but 0/1) as FAIL, never as "absent".
// wait and state print one named result "CDP-STATE <name>": app | terms | recovery | refusal-newer-data | data-page | blank.
// A data: page is a page (1.0.25 shows its newer-data refusal as one, electron/newer-data-window.mjs:12,41): it is named, never "no window".
// Minimal Chrome DevTools client for the canaries. Runs under Node >= 22 or under the app's own Electron:
//   ELECTRON_RUN_AS_NODE=1 "<Murage binary>" cdp.mjs 9333 shot step.png
// Talks only to 127.0.0.1:<port>. Reads are DOM evals; the only input is accept-terms, a real mouse click (Input.dispatchMouseEvent)
// at the centre of the element the DOM names, never a fixed screen coordinate.
import { writeFileSync } from "node:fs";

const [port, cmd, arg] = process.argv.slice(2);
if (!/^\d+$/.test(port ?? "") || !cmd) { console.error("usage: cdp.mjs <port> wait|state|accept-terms|shot <png>|eval <expr>|text|has <regex>"); process.exit(2); }
const sleep = ms => new Promise(r => setTimeout(r, ms));

// One expression names what the window shows. The refusal page is recognised by its heading (the title is only "Murage"). The heading is
// localized: every title of the shipped 1.0.25 (685e4130ed electron/newer-data-window.mjs:12-19), so a non-English UI is not read as data-page.
const REFUSAL_TITLES = ["Murage needs a newer version", "Murage braucht eine neuere Version", "Murage necesita una versión más reciente",
  "Murage a besoin d'une version plus récente", "Murage का नया संस्करण चाहिए", "新しいバージョンの Murage が必要です",
  "O Murage precisa de uma versão mais nova", "需要更新版本的 Murage"];
const STATE = `(() => {
  const text = document.body ? document.body.innerText : "";
  if (location.protocol === "data:") return ${JSON.stringify(REFUSAL_TITLES)}.some(t => text.toLowerCase().includes(t.toLowerCase())) ? "refusal-newer-data" : "data-page";
  if (document.querySelector("[data-terms-card]")) return "terms";
  if (/recovery|can.t start|startup error/i.test(text)) return "recovery";
  return text.trim() ? "app" : "blank";
})()`;

// Every target the port lists, kept for the timeout message: type and URL head only (no query, no page text).
let seen = "none", lastError = "";
async function pages() {
  const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
  seen = list.map(t => `${t.type}:${String(t.url).split(/[?#]/)[0].slice(0, 40)}`).join(" | ") || "empty";
  return list.filter(t => t.type === "page" && /^(https?|file|app|data):/.test(t.url) && !/devtools/.test(t.url));
}

// The app page if there is one, else any page (a data: page). A data: page only wins once the deadline passes or it is the refusal.
async function page(deadlineMs) {
  const end = Date.now() + deadlineMs;
  for (;;) {
    try {
      const list = await pages();
      const app = list.find(t => !t.url.startsWith("data:"));
      if (app) return app;
      const data = list[0];
      if (data && (Date.now() > end || await stateOf(data) === "refusal-newer-data")) return data;
    } catch (e) { lastError = String(e?.cause?.code ?? e?.message ?? e); }
    if (Date.now() > end) throw new Error(`CDP-TIMEOUT no page on port ${port}; targets seen: ${seen}; last error: ${lastError || "none"}`);
    await sleep(1000);
  }
}

async function session(p) {
  const ws = new WebSocket(p.webSocketDebuggerUrl);
  await new Promise((ok, bad) => { ws.onopen = ok; ws.onerror = bad; });
  let id = 0; const waiting = new Map();
  ws.onmessage = ev => { const m = JSON.parse(ev.data); if (waiting.has(m.id)) { waiting.get(m.id)(m); waiting.delete(m.id); } };
  const send = (method, params = {}) => new Promise(ok => { const n = ++id; waiting.set(n, ok); ws.send(JSON.stringify({ id: n, method, params })); });
  return { send, close: () => ws.close() };
}

const evalIn = async (s, expression, includeCommandLineAPI = false) => {
  const r = await s.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true, includeCommandLineAPI });
  if (r.result?.exceptionDetails) throw new Error(`EVAL-ERROR ${r.result.exceptionDetails.text}`);
  return r.result?.result?.value;
};
async function stateOf(p) { const s = await session(p); try { return await evalIn(s, STATE); } finally { s.close(); } }

// A real click: scroll the element into view, read its box, press and release the left button at its centre.
async function click(s, selector) {
  const box = await evalIn(s, `(() => { const e = document.querySelector(${JSON.stringify(selector)}); if (!e) return null;
    e.scrollIntoView({ block: "center" }); const r = e.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2, w: r.width, h: r.height }; })()`);
  if (!box || !box.w || !box.h) throw new Error(`NO-ELEMENT ${selector}`);
  for (const type of ["mouseMoved", "mousePressed", "mouseReleased"]) {
    await s.send("Input.dispatchMouseEvent", { type, x: box.x, y: box.y, button: type === "mouseMoved" ? "none" : "left", clickCount: type === "mouseMoved" ? 0 : 1 });
  }
}

// menu <label> (L5b, Linux): <port> is the MAIN process inspector (--inspect); finds the application menu item with exactly that label and
// runs its own click (MenuItem.click, the item's handler a mouse press runs). Prints MENU clicked|absent. The native dialogs it opens
// are answered by the caller with X input (xdotool), not here.
async function menu(label) {
  const t = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()).find(x => x.type === "node");
  if (!t) throw new Error("no main-process inspector target");
  const s = await session(t);
  try {
    const out = await evalIn(s, `(() => { const { Menu } = require("electron"); const want = ${JSON.stringify(label)};
      const find = items => { for (const i of items) { if (i.label === want) return i; const f = i.submenu && find(i.submenu.items); if (f) return f; } };
      const it = find(Menu.getApplicationMenu()?.items ?? []); if (!it) return "absent"; setTimeout(() => it.click(), 0); return "clicked"; })()`, true);
    console.log(`MENU ${out}`); return out === "clicked" ? 0 : 1;
  } finally { s.close(); }
}

async function main() {
  if (cmd === "menu") return menu(arg);
  const p = await page(cmd === "wait" ? 120_000 : 15_000);
  const s = await session(p);
  try {
    if (cmd === "wait" || cmd === "state") {
      console.log(`CDP-STATE ${await evalIn(s, STATE)} ${p.url.slice(0, 60)}`); return 0;
    } else if (cmd === "accept-terms") {
      // Through the window only: tick the box, press Accept, then wait for the gate to go. No profile file is written by hand.
      if (await evalIn(s, STATE) !== "terms") { console.log(`CDP-STATE ${await evalIn(s, STATE)} (no Terms screen)`); return 1; }
      await click(s, "[data-terms-checkbox]");
      if (await evalIn(s, `document.querySelector("[data-terms-checkbox]")?.checked === true`) !== true) throw new Error("the click did not tick the Terms box");
      await click(s, "[data-terms-accept]");
      for (let i = 0; i < 30; i++) { const st = await evalIn(s, STATE); if (st !== "terms") { console.log(`CDP-STATE ${st} (after Accept)`); return st === "app" ? 0 : 1; } await sleep(1000); }
      console.log("CDP-STATE terms (still up 30 s after Accept)"); return 1;
    } else if (cmd === "shot") {
      const r = await s.send("Page.captureScreenshot", { format: "png" });
      writeFileSync(arg, Buffer.from(r.result.data, "base64")); console.log(`SHOT ${arg}`); return 0;
    } else if (cmd === "eval") {
      console.log(JSON.stringify(await evalIn(s, arg))); return 0;
    } else if (cmd === "text") {
      console.log(await evalIn(s, "document.body.innerText")); return 0;
    } else if (cmd === "has") {
      const text = await evalIn(s, "document.body.innerText");
      if (typeof text !== "string" || !text.trim()) throw new Error("empty page text");
      const hit = new RegExp(arg, "i").test(text);
      console.log(hit ? `HAS ${arg}` : `MISSING ${arg}`); return hit ? 0 : 1;
    }
    console.error(`unknown command ${cmd}`); return 2;
  } finally { s.close(); }
}
// Any failure of the check itself (no page, eval error, crash, socket error) is 2, never the "missing" code 1.
process.on("uncaughtException", e => { console.error(`CDP-ERROR ${e?.message ?? e}`); process.exit(2); });
main().then(code => process.exit(code), e => { console.error(`CDP-ERROR ${e?.message ?? e}`); process.exit(2); });
