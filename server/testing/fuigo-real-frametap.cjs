#!/usr/bin/env node
// Test fixture for server/drivers/acp/fuigo-warm-real-1026.test.ts (P15, owner q1026-acpwarm): runs the real engine (argv[2]) with argv[3..], pipes stdio through,
// logs every engine->client notification without _meta.promptId to $TAP_LOG, and when $TAP_INJECT_AT=<n> writes ONE frame
// of method $TAP_INJECT_METHOD with no promptId just before the n-th session/prompt response (the "one wrong frame" row).
const { spawn } = require("child_process");
const fs = require("fs");
const [bin, ...args] = process.argv.slice(2);
const child = spawn(bin, args, { stdio: ["pipe", "pipe", "inherit"] });
const log = process.env.TAP_LOG, at = Number(process.env.TAP_INJECT_AT || 0), method = process.env.TAP_INJECT_METHOD || "_fuigo/unlisted/changed";
const counter = process.env.TAP_COUNTER;
const prompts = new Map();
let inBuf = "", outBuf = "", sessionId = null;
const wire = process.env.WIRE_LOG; const wl = (dir, l) => { if (wire) fs.appendFileSync(wire, JSON.stringify({ t: Date.now(), pid: child.pid, dir, line: l.slice(0, 6000) }) + "\n"); };
let wIn = "";
process.stdin.on("data", d => {
  child.stdin.write(d);
  wIn += d; { let k; while ((k = wIn.indexOf("\n")) >= 0) { wl("c2e", wIn.slice(0, k)); wIn = wIn.slice(k + 1); } }
  inBuf += d;
  let i;
  while ((i = inBuf.indexOf("\n")) >= 0) {
    const line = inBuf.slice(0, i); inBuf = inBuf.slice(i + 1);
    try { const m = JSON.parse(line); if (m.method === "session/prompt") { prompts.set(m.id, true); sessionId = m.params?.sessionId ?? sessionId; } } catch { /* not json */ }
  }
});
process.stdin.on("end", () => child.stdin.end());
child.stdout.on("data", d => {
  outBuf += d;
  let i;
  while ((i = outBuf.indexOf("\n")) >= 0) {
    const line = outBuf.slice(0, i); outBuf = outBuf.slice(i + 1);
    wl("e2c", line);
    let m; try { m = JSON.parse(line); } catch { process.stdout.write(line + "\n"); continue; }
    if (log && m.method && m.id === undefined && !(m.params?._meta && typeof m.params._meta.promptId === "string")) {
      fs.appendFileSync(log, JSON.stringify({ t: Date.now(), pid: child.pid, method: m.method, meta: m.params?._meta ?? null, kind: m.params?.update?.sessionUpdate ?? m.params?.update?.kind ?? m.params?.kind ?? null, keys: Object.keys(m.params ?? {}), ...(m.method === "_fuigo/queue/changed" ? { q: JSON.stringify(m.params ?? null).slice(0, 500) } : {}), ...(m.method === "_fuigo/mcp/server_status" ? { ss: { name: m.params?.name, status: m.params?.status, reason: m.params?.reason, source: m.params?.source, tools: m.params?.tools === null ? null : Array.isArray(m.params?.tools) ? m.params.tools.length : typeof m.params?.tools, detail: m.params?.detail === undefined ? undefined : JSON.stringify(m.params.detail).slice(0, 200) } } : {}), ...(m.method === "session/update" ? { update: JSON.stringify(m.params?.update ?? null).slice(0, 300) } : {}) }) + "\n");
    }
    const u = m.params?.update, mt = m.params?._meta;
    if (log && m.method && m.id === undefined && (u?.sessionUpdate === "turn_completed" || u?.kind === "turn_completed" || (mt && typeof mt.originPromptId === "string" && mt.originPromptId !== mt.promptId))) {
      fs.appendFileSync(log, JSON.stringify({ t: Date.now(), pid: child.pid, scoped: true, method: m.method, meta: mt ?? null, update: JSON.stringify(u ?? null).slice(0, 400) }) + "\n");
    }
    if (at && m.id !== undefined && prompts.has(m.id) && (m.result || m.error)) {
      prompts.delete(m.id);
      let n = 0;
      if (counter) { n = Number(fs.existsSync(counter) ? fs.readFileSync(counter, "utf8") : "0") + 1; fs.writeFileSync(counter, String(n)); }
      // before the prompt's own response, so the dispatch that owns the process reads it
      if (n === at) process.stdout.write(JSON.stringify({ jsonrpc: "2.0", method, params: { sessionId, update: { kind: "proof_wrong_frame" } } }) + "\n");
    }
    process.stdout.write(line + "\n");
  }
});
for (const s of ["SIGTERM", "SIGINT", "SIGHUP"]) process.on(s, () => { try { child.kill(s); } catch { /* gone */ } });
child.on("exit", (code, signal) => { if (signal) process.kill(process.pid, signal); else process.exit(code ?? 0); });
