// Witnesses for the canary driver's own path (canary-driver.mjs ownerTask: turn slicing, grade(), the tasks.json row). Owners: this test and the
// scripted app below = lane q1025-friction-canary; the driver under test = lane q1025-friction-canary; the real app it stands in for = the
// release canary seat (REL), which runs the driver against the packaged build.
// The real driver script is spawned unchanged against a scripted app: a CDP endpoint on loopback whose Runtime.evaluate runs the driver's
// expressions with fetch() answered by the app's thread/bot API shapes. Nothing in the driver or canary-proof.mjs is stubbed.
// Assertions tagged "// T:<id>" are the mutant targets.
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import vm from "node:vm";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";

const DRIVER = path.join(path.dirname(fileURLToPath(import.meta.url)), "canary-driver.mjs");
const TITLE = 'The page title is "Example Domain".';
const tool = (name, ok, extra = {}) => ({ role: "bot", kind: "activity", tool: { name, ok }, ...extra });
const bot = (text, extra = {}) => ({ role: "bot", kind: "text", text, ...extra });
const OPEN = "mcp__browser__agent_browser_open";

// What the bot does for each owner prompt (rows written with the reply, and optional { now, late } where late rows land 1.5 s after the reply,
// inside the driver's settle window). A scenario overrides some of them.
const BASE = [
  [/single word READY/, () => [bot("READY")]],
  [/notes\.txt in the work folder and quote/, () => [tool("Read", true), bot("line: canary-7311")]],
  [/shell command: ls/, () => [tool("Bash", true), bot("notes.txt")]],
  [/^Append one line/, () => [tool("Edit", true), bot('Appended "edited: friction canary".')]],
  [/list_bots/, () => [tool("mcp__murage__list_bots", true), bot("Friction claude, Friction second")]],
  [/in the browser and tell/, () => [tool(OPEN, true), bot(TITLE)]],
  [/in the browser again/, () => [tool(OPEN, true), bot(TITLE)]],
  [/60-word checklist/, () => [bot("1. Clear the inbox. 2. Review the calendar.")]],
  [/remember this about me/, () => [tool("Read", true), tool("Approved 2 steps (Full access)", true, { murageLine: true }), tool("Edit", true), bot("I saved that your canary colour is teal.")]],
];

/** A scripted app on loopback: /json/list + one CDP page socket, and the app API the driver calls through the renderer's fetch. */
async function scriptedApp(overrides) {
  const script = [...overrides, ...BASE];
  const threads = new Map(), bots = new Map(), routines = new Map(), runs = [];
  let n = 0;
  const thread = () => { const id = `th${++n}`; threads.set(id, []); return id; };
  const routes = (method, p, body) => {
    let m;
    if (method === "GET" && p === "/api/instances?fresh=1") return { instances: [{ instanceId: "claude-1", driverKind: "claude", models: { default: "m1" } }] };
    if (method === "POST" && p === "/api/bots") { const id = `b${++n}`; bots.set(id, { id, threadId: thread(), busy: false }); return { bot: { id } }; }
    if ((m = p.match(/^\/api\/bots\/(\w+)$/))) return method === "GET" ? { bot: bots.get(m[1]) } : {};
    if (method === "PATCH" && /^\/api\/bots\/\w+\/tasks\/\w+$/.test(p)) return {};
    if (method === "POST" && (m = p.match(/^\/api\/bots\/(\w+)\/messages$/))) {
      const rows = threads.get(body.threadId);
      rows.push({ role: "user", kind: "text", sendId: body.sendId, text: body.text });
      const made = script.find(([re]) => re.test(body.text))?.[1]() ?? [bot("unscripted")];
      rows.push(...(Array.isArray(made) ? made : made.now));
      if (made.late) setTimeout(() => rows.push(...made.late), 1500);
      return {};
    }
    if (method === "GET" && (m = p.match(/^\/api\/threads\/(\w+)\/messages\?limit=80$/))) return { messages: threads.get(m[1]).slice(-80) };
    if (method === "POST" && /^\/api\/threads\/\w+\/respond$/.test(p)) return {};
    if (method === "POST" && p === "/api/routines") { const id = `r${++n}`; routines.set(id, body); return { routine: { id } }; }
    if (method === "POST" && (m = p.match(/^\/api\/routines\/(\w+)\/run$/))) {
      const threadId = thread(), run = { id: `run${++n}`, threadId };
      threads.get(threadId).push(bot("TICK"));
      runs.push(run);
      return { run: { id: run.id } };
    }
    if (method === "GET" && p === "/api/routines") return { runs };
    return undefined;
  };
  const secret = "surface-secret";
  const fetchApi = async (p, init = {}) => {
    const ok = init.headers?.["x-murage-surface-secret"] === secret;
    const json = ok ? routes(init.method ?? "GET", p, init.body ? JSON.parse(init.body) : undefined) : undefined;
    return { status: json === undefined ? (ok ? 404 : 403) : 200, json: async () => json ?? null };
  };
  const server = http.createServer((req, res) => {
    const { port } = server.address();
    if (req.url !== "/json/list") { res.writeHead(404).end(); return; }
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify([{ type: "page", url: `http://127.0.0.1:${port}/`, webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/page/canary` }]));
  });
  server.on("upgrade", (req, socket) => {
    const { port } = server.address();
    const ctx = vm.createContext({
      location: { origin: `http://127.0.0.1:${port}` },
      window: { muragebox: { desktopSurfaceSecret: secret } },
      document: { body: { innerText: "Murage" }, querySelector: () => null, querySelectorAll: () => [] },
      fetch: fetchApi,
    });
    const accept = createHash("sha1").update(`${req.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    const send = (obj) => {
      const data = Buffer.from(JSON.stringify(obj));
      const head = data.length < 126 ? Buffer.from([0x81, data.length])
        : data.length < 65536 ? Buffer.from([0x81, 126, data.length >> 8, data.length & 255])
          : Buffer.concat([Buffer.from([0x81, 127]), (() => { const b = Buffer.alloc(8); b.writeBigUInt64BE(BigInt(data.length)); return b; })()]);
      socket.write(Buffer.concat([head, data]));
    };
    const onCall = async ({ id, method, params }) => {
      if (method !== "Runtime.evaluate") { send({ id, error: { message: "unsupported" } }); return; }
      try {
        const value = await vm.runInContext(params.expression, ctx);
        send({ id, result: { result: { value: value === undefined ? undefined : JSON.parse(JSON.stringify(value)) } } });
      } catch (error) { send({ id, result: { result: {}, exceptionDetails: { text: String(error) } } }); }
    };
    let buf = Buffer.alloc(0);
    socket.on("data", (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      for (;;) {
        if (buf.length < 2) return;
        const op = buf[0] & 15;
        let len = buf[1] & 127, at = 2;
        if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); at = 4; } else if (len === 127) { if (buf.length < 10) return; len = Number(buf.readBigUInt64BE(2)); at = 10; }
        if (buf.length < at + 4 + len) return;
        const mask = buf.subarray(at, at + 4), payload = Buffer.from(buf.subarray(at + 4, at + 4 + len));
        for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
        buf = buf.subarray(at + 4 + len);
        if (op === 8) { socket.end(); return; }
        if (op === 1) onCall(JSON.parse(payload.toString()));
      }
    });
    socket.on("error", () => {});
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { port: server.address().port, close: () => { server.closeAllConnections?.(); server.close(); } };
}

/** Runs the real driver (phase before, one engine) against a scripted app; returns its tasks.json rows by id and its transcripts. */
async function driverRun(overrides) {
  const app = await scriptedApp(overrides);
  const out = fs.mkdtempSync(path.join(os.tmpdir(), "canary-driver-"));
  try {
    const stdout = await new Promise((resolve, reject) => execFile(process.execPath, [DRIVER, "--port", String(app.port), "--out", out, "--workdir", out, "--engines", "claude"], { timeout: 240_000 }, (error, so, se) => (error ? reject(Error(`driver failed: ${error.message}\n${so}\n${se}`)) : resolve(so))));
    const rows = JSON.parse(fs.readFileSync(path.join(out, "tasks.json"), "utf8"));
    const transcripts = Object.fromEntries(rows.map((t) => [t.id, path.join(out, "transcripts", `${t.id}.json`)]).filter(([, f]) => fs.existsSync(f)).map(([id, f]) => [id, JSON.parse(fs.readFileSync(f, "utf8"))]));
    return { stdout, task: Object.fromEntries(rows.map((t) => [t.id, t])), transcript: (id) => transcripts[id] };
  } finally { app.close(); fs.rmSync(out, { recursive: true, force: true }); }
}

// Scenario A: turn 1 opens the page; turn 2 only snapshots it and repeats the title that is already in the thread.
// Scenario B: the app's own rows (browser-unavailable note, review-approved line, a Murage line quoting the proof) and a memory_save beside the reply.
// Scenario C: a browser call that failed is recorded after the reply (late log lines of a finished turn belong to it).
const [A, B, C] = await Promise.all([
  driverRun([[/in the browser again/, () => [tool("mcp__browser__agent_browser_snapshot", true), bot(TITLE)]]]),
  driverRun([
    [/notes\.txt in the work folder and quote/, () => [tool("Read", true), bot("line: canary-7311", { murageLine: true }), bot("I read the file.")]],
    // The note's reason is free text (an error message); this one names "open", so only the note rules keep it from proving an open.
    [/in the browser and tell/, () => [tool("browser unavailable: the browser window did not open (timed out)", true, { murageLine: true }), bot(TITLE)]],
    [/in the browser again/, () => [tool(`review approved ${OPEN}: low risk`, true, { murageLine: true }), bot(TITLE)]],
    [/remember this about me/, () => [tool("Edit", true), tool("memory_save", true), bot("I saved that your canary colour is teal.")]],
  ]),
  driverRun([[/in the browser and tell/, () => ({ now: [tool(OPEN, true), bot(TITLE)], late: [tool(OPEN, false)] })]]),
]);

test("driver: tasks with their proof are done (the scripted app is not a skip-all)", () => {
  assert.deepEqual([A.task["01-first-claude"].ok, A.task["02-read"].ok, A.task["05-mcp"].ok, A.task["10-routine"].ok], [true, true, true, true]); // T:A-plain
  assert.equal(A.task["06-browser-1"].result, "reply"); // T:A-open (a worked open plus the title is done)
  assert.equal(A.task["09-remember"].ok, true); // T:A-write (a worked Edit beside the app's Approved row is done)
  assert.equal(B.task["03-shell"].ok, true); // T:B-plain
});
test("driver: a second browser turn that only snapshots is not done, though turn 1's open and the title are in the thread", () => {
  assert.deepEqual([A.task["06-browser-2"].ok, A.task["06-browser-2"].result], [false, "reply-not-done"]); // T:A-snapshot
});
test("driver: the transcript of a turn holds only its own rows", () => {
  const rows = A.transcript("06-browser-2");
  assert.deepEqual(rows.map((m) => m.tool?.name ?? m.role), ["user", "mcp__browser__agent_browser_snapshot", "bot"]); // T:A-slice
});
test("driver: the app's browser-unavailable note is not a browser call", () => {
  assert.deepEqual([B.task["06-browser-1"].ok, B.task["06-browser-1"].result], [false, "reply-not-done"]); // T:B-notice
});
test("driver: the app's review-approved line quoting the open tool is not a browser call", () => {
  assert.deepEqual([B.task["06-browser-2"].ok, B.task["06-browser-2"].result], [false, "reply-not-done"]); // T:B-review
});
test("driver: a Murage line quoting the proof is not the bot's reply", () => {
  assert.deepEqual([B.task["02-read"].ok, B.task["02-read"].result], [false, "reply-not-done"]); // T:B-murageReply
});
test("driver: a memory_save (a note pending review is ok:true) beside an unrelated worked Edit is not done", () => {
  assert.deepEqual([B.task["09-remember"].ok, B.task["09-remember"].result], [false, "reply-not-done"]); // T:B-memsave
});
test("driver: a failed browser call recorded after the reply still fails the turn", () => {
  assert.deepEqual([C.task["06-browser-1"].ok, C.task["06-browser-1"].result], [false, "reply-not-done"]); // T:C-late
});
