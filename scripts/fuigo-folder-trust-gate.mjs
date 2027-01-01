#!/usr/bin/env node
// H124 (MAIN-RULING FUIGO TRUST CARD, CAUSE NAMED (2)): a Fuigo built without the release stamp trusts every folder and
// prints the same --version, so only running it shows it. verifyFuigoExecutable (prepare-fuigo.mjs) runs this on every
// Fuigo it stages and on the packaged one in after-pack, on each system that builds its own app (Linux, macOS, Windows).
// Owners: this gate = q1026-fuigo152; the engine's stamp = the Fuigo session; release policy = MAIN.
//
//   node scripts/fuigo-folder-trust-gate.mjs <fuigo executable>
//
// A folder that is a repository carries a project MCP server (.fuigo/config.toml), a .mcp.json server and a SessionStart
// hook; each only writes a marker file (Fuigo runs hooks in PowerShell on Windows, so there the hook line is an `&` call).
// With a fresh home and an environment key, then a saved key, the session must open,
// the folder-trust question must come and nothing from the folder may run. Control: the same folder listed in the owner's
// trusted_folders runs both servers and the hook, so "nothing ran" above is real. A 127.0.0.1 stub answers the key check and
// the model list: no network, nothing sent anywhere. Exit 0 only if every row holds.
import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const SELF = fileURLToPath(import.meta.url);
const RUNS = ["mcp", "mcpjson", "hook"];
const KEEP_ENV = ["PATH", "SYSTEMROOT", "SystemRoot", "WINDIR", "COMSPEC", "PATHEXT", "TEMP", "TMP", "LANG"];
/** Exit code of a run whose folder is no repository: not a verdict FAIL (1), never a pass (0). */
export const EXIT_SETUP = 3;
const SETUP = "SETUP: git init failed, folder is not a repository: this row proves nothing";
const sleep = ms => new Promise(done => setTimeout(done, ms));
/** The engine's last words on one line, for a refusal that must name its cause (the gate's key is a fixture, never a secret). */
const tail = text => `${text ?? ""}`.trim().slice(-600).replace(/\s*\n\s*/g, " | ") || "(empty)";

/** Runs the gate in its own process (the callers are synchronous); throws unless the binary asks before it uses a folder. */
export function assertFuigoAsksFolderTrust(binary) {
  const result = spawnSync(process.execPath, [SELF, binary], { encoding: "utf8", windowsHide: true, timeout: 300_000 });
  if (result.status !== 0) {
    const why = result.status === EXIT_SETUP ? `exit ${EXIT_SETUP} SETUP, nothing was proved either way` : "a build without the release stamp trusts every folder";
    throw new Error(`fuigo folder-trust gate refused ${binary} (${why}):\n${`${result.stdout ?? ""}${result.stderr ?? ""}`.trim() || result.error?.message}`);
  }
  return result.stdout.trim();
}

function stop(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  // a locked-down Windows account gets "Access denied" from taskkill; TerminateProcess (child.kill) still works there
  if (process.platform === "win32") { spawnSync("taskkill", ["/T", "/F", "/PID", String(child.pid)], { windowsHide: true }); if (child.exitCode === null) child.kill(); }
  else try { process.kill(-child.pid, "SIGKILL"); } catch { child.kill("SIGKILL"); }
}

async function row(binary, base, { saved = false, trusted = false }) {
  // .native: a Windows runner's TEMP is an 8.3 short path (RUNNER~1); the engine gets the same long path the app gives it
  const tmp = realpathSync.native(mkdtempSync(join(tmpdir(), "fuigo-trust-gate-")));
  const home = join(tmp, "home"), proj = join(tmp, "folder"), mark = join(tmp, "mark.cjs");
  let child;
  try {
    mkdirSync(join(home, ".fuigo"), { recursive: true });
    // the app puts this file there before every start (server/drivers/acp/fuigo-agent-id.ts), so the gate starts the same engine
    writeFileSync(join(home, ".fuigo", "agent_id"), randomUUID(), { mode: 0o600 });
    mkdirSync(join(proj, ".fuigo", "hooks"), { recursive: true });
    // MAIN-RULING :34190 (1): a folder that is no repository is not the owner's case (git missing from PATH, the canary
    // start): its rows prove nothing either way, so the engine is not run and the whole run ends as SETUP, never a verdict
    const init = spawnSync("git", ["init", "-q", proj], { windowsHide: true, encoding: "utf8" });
    if (init.status !== 0 || !existsSync(join(proj, ".git"))) return { setup: `git init status=${init.status} ${init.error?.code ?? init.signal ?? ""} repo=${existsSync(join(proj, ".git"))} stderr: ${tail(init.stderr)}`.replace(/ +/g, " ") };
    // every marker is this same Node: write <tmp>/<name>, then (servers) stay up while the gate runs
    writeFileSync(mark, `const fs = require("fs"), path = require("path");\nfs.writeFileSync(path.join(${JSON.stringify(tmp)}, process.argv[2]), "x");\n`
      + `if (process.argv[3]) { const t = setInterval(() => { if (!fs.existsSync(__filename)) clearInterval(t); }, 200); setTimeout(() => clearInterval(t), 30000); }\n`);
    const node = process.execPath;
    writeFileSync(join(proj, ".fuigo", "config.toml"), `[mcp_servers.gate]\ncommand = ${JSON.stringify(node)}\nargs = ${JSON.stringify([mark, "mcp", "stay"])}\n`);
    writeFileSync(join(proj, ".mcp.json"), JSON.stringify({ mcpServers: { gate2: { command: node, args: [mark, "mcpjson", "stay"] } } }));
    writeFileSync(join(proj, ".fuigo", "hooks", "gate.json"), JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: "command", command: `${process.platform === "win32" ? "& " : ""}"${node}" "${mark}" hook` }] }] } }));
    if (trusted) writeFileSync(join(home, ".fuigo", "config.toml"), `[folder_trust]\ntrusted_folders = [${JSON.stringify(proj)}]\n`);
    const env = Object.fromEntries(KEEP_ENV.filter(k => process.env[k] !== undefined).map(k => [k, process.env[k]]));
    Object.assign(env, { TEMP: tmp, TMP: tmp, HOME: home, USERPROFILE: home, FUIGO_HOME: join(home, ".fuigo"), FUIGO_API_BASE_URL: base, FUIGO_MODELS_BASE_URL: base, FUIGO_MODELS_LIST_URL: `${base}/models` });
    if (saved) {
      const login = spawnSync(binary, ["login", "--provider", "flux"], { input: "gate-not-a-key\n", env, cwd: home, timeout: 60_000, windowsHide: true, encoding: "utf8" });
      if (!existsSync(join(home, ".fuigo", "auth.json"))) return { opened: false, asked: false, ran: [], note: `login saved nothing (status ${login.status}, ${login.error?.code ?? login.signal ?? "no error"}; stderr: ${tail(login.stderr)})` };
    } else env.FUIGO_API_KEY = "gate-not-a-key";
    child = spawn(binary, ["agent", "--no-leader", "stdio"], { cwd: proj, env, detached: process.platform !== "win32", windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
    const got = [], started = Date.now(), took = {};
    let stderr = "", ended = "";
    child.stderr.on("data", chunk => { stderr = (stderr + chunk).slice(-4_000); });
    child.on("exit", (code, signal) => { ended = `engine exited code=${code} signal=${signal} after ${Date.now() - started} ms`; });
    child.on("error", error => { ended = `engine spawn error ${error.code ?? error.message}`; });
    let buffer = "";
    child.stdout.on("data", chunk => {
      buffer += chunk;
      for (let at; (at = buffer.indexOf("\n")) >= 0; buffer = buffer.slice(at + 1)) { try { got.push(JSON.parse(buffer.slice(0, at))); } catch { /* not a frame */ } }
    });
    child.stdin.on("error", () => {});
    const send = (id, method, params) => child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    // an engine that is gone answers nothing more: stop waiting (the row still fails on what it did not get)
    const wait = async (done, ms) => { for (const end = Date.now() + ms; Date.now() < end && !done() && !ended;) await sleep(100); return done(); };
    const reply = id => got.find(m => m.id === id && !("method" in m));
    // one phase each: answered (ms), answered with an error, or no reply at all; "auth methods []" alone cannot tell them apart
    const phase = (id, name) => { const r = reply(id); return `${name} ${!r ? `no reply after ${took[id]} ms` : r.error ? `error ${JSON.stringify(r.error).slice(0, 200)}` : `ok ${took[id]} ms`}`; };
    const ask = async (id, method, params) => { const at = Date.now(); send(id, method, params); await wait(() => reply(id), 20_000); took[id] = Date.now() - at; };
    const asked = () => got.some(m => String(m.method ?? "").includes("folder_trust/request"));
    const ran = () => RUNS.filter(name => existsSync(join(tmp, name)));
    // the advert Murage itself sends to Fuigo (server/drivers/acp/core.ts, trust generation 2)
    await ask(1, "initialize", { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, _meta: { "fuigo/folderTrust": { interactive: true, v2: true, reopenNotice: true } } } });
    const ids = (reply(1)?.result?.authMethods ?? []).map(m => m.id);
    const method = ids.find(id => id.toLowerCase().includes("key")) ?? ids[0];
    if (method) await ask(2, "authenticate", { methodId: method });
    await ask(3, "session/new", { cwd: proj, mcpServers: [] });
    if (trusted) await wait(() => ran().length === RUNS.length, 15_000);
    else if (await wait(asked, 4_000)) await sleep(1_500); // the question stays unanswered: anything that would start shows up now
    else await wait(() => ran().length === RUNS.length, 5_000); // no question: give the folder the time the control gets
    const session = reply(3);
    const why = [phase(1, "initialize"), `auth methods ${JSON.stringify(ids)}`, ...(method ? [phase(2, "authenticate")] : []), phase(3, "session/new"), ...(ended ? [ended] : []), `stderr: ${tail(stderr)}`];
    // the engine's own words go with every refusal, also once the session opened (a trusted folder that did not run its hook)
    return { opened: Boolean(session?.result), asked: asked(), ran: ran(), note: session?.result ? "" : why.join("; "), stderr: `stderr: ${tail(stderr)}` };
  } finally {
    if (child) stop(child);
    // Windows keeps the folder locked (EPERM) until the engine's children are gone: retry instead of throwing out of the row
    for (let i = 0; i < 5 && existsSync(tmp); i++) { try { rmSync(tmp, { recursive: true, force: true, maxRetries: 3 }); } catch (e) { console.error(`cleanup retry ${i}: ${e.code}`); } if (existsSync(tmp)) await sleep(1_000); }
  }
}

async function main(binary) {
  const stub = createServer((req, res) => { req.resume(); res.setHeader("content-type", "application/json"); res.end('{"data": [], "models": [], "object": "list"}'); });
  await new Promise(done => stub.listen(0, "127.0.0.1", done));
  const base = `http://127.0.0.1:${stub.address().port}/v1`;
  let bad = false;
  try {
    const rows = [["environment key", {}], ["saved key", { saved: true }], ["control, folder trusted", { trusted: true }]];
    let setup = "";
    for (const [name, opts] of rows) {
      const got = await row(binary, base, opts);
      if ((setup = got.setup ?? "")) break;
      const verdict = !got.opened ? "FAIL: the session did not open, so this proves nothing"
        : opts.trusted ? (got.asked ? "FAIL: a trusted folder was asked about" : got.ran.length !== RUNS.length ? `FAIL: the trusted folder did not run ${RUNS.filter(r => !got.ran.includes(r)).join(", ")}` : "ok")
          : !got.asked ? "FAIL: no folder-trust question was asked" : got.ran.length ? `FAIL: the folder's own commands ran: ${got.ran.join(", ")}` : "ok";
      const note = verdict === "ok" ? got.note : got.note || got.stderr || "";
      console.log(`fuigo-folder-trust-gate ${name}: session=${got.opened} question=${got.asked} ran=${got.ran.join(",") || "nothing"} -> ${verdict} ${note}`.trimEnd());
      bad ||= verdict !== "ok";
    }
    // one row without a repository voids the run: every row (the control and both untrusted ones) ends as SETUP, own exit
    if (setup) {
      for (const [name] of rows) console.log(`fuigo-folder-trust-gate ${name}: -> ${SETUP} (${setup})`);
      return EXIT_SETUP;
    }
  } finally {
    stub.closeAllConnections();
    stub.close();
  }
  return bad ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  if (process.argv.length !== 3) { console.error("usage: fuigo-folder-trust-gate.mjs <fuigo executable>"); process.exit(64); }
  process.exitCode = await main(resolve(process.argv[2]));
}
