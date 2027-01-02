// H124: the release check every bundled Fuigo passes (verifyFuigoExecutable: staging and after-pack on the packaged app) must
// refuse a build without the release stamp, which trusts every folder behind the same --version. Opt-in, real binaries,
// network-disabled Linux container: FUIGO_GATE_PUBLISHED = the pinned linux-x64 bytes, FUIGO_GATE_UNSTAMPED = a plain build,
// FUIGO_GATE_FIXTURE = fuigo-folder-trust-fixture.cjs built as a Node single executable (build steps in its header).
// FUIGO_GATE_TARGET=darwin-x64 on an Apple silicon Mac: the same rows for the Intel engine through Rosetta, the way the
// release checks the x64 Mac app on its arm64 runner (FUIGO_GATE_PUBLISHED = the pinned darwin-x64 bytes, fixture built x64).
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { assertFuigoAsksFolderTrust } from "./fuigo-folder-trust-gate.mjs";
import { FUIGO_ASSETS, FUIGO_VERSION, verifyFuigoExecutable } from "./prepare-fuigo.mjs";

const published = process.env.FUIGO_GATE_PUBLISHED;
const unstamped = process.env.FUIGO_GATE_UNSTAMPED;
const fixture = process.env.FUIGO_GATE_FIXTURE;
const HERE = dirname(fileURLToPath(import.meta.url));
const CONTROL = "control, folder trusted: session=true question=false ran=mcp,mcpjson,hook -> ok";
const RUNS_ALL = ["mcp", "mcpjson", "hook"];
const target = process.env.FUIGO_GATE_TARGET ?? "linux-x64";
const hostRuns = target === "linux-x64" ? process.platform === "linux" && process.arch === "x64"
  : target === "darwin-x64" && process.platform === "darwin" && process.arch === "arm64";

// The only way a wrong build reaches a package: a pin bump to its bytes. Same prepare-fuigo.mjs, pin moved to that build.
async function refusalWithPinOn(binary) {
  const digest = createHash("sha256").update(readFileSync(binary)).digest("hex");
  const copy = join(HERE, `.h124-pin-${process.pid}-${digest.slice(0, 8)}.mjs`);
  writeFileSync(copy, readFileSync(join(HERE, "prepare-fuigo.mjs"), "utf8").replace(FUIGO_ASSETS[target].binarySha256, digest));
  try {
    const bumped = await import(pathToFileURL(copy).href);
    try { bumped.verifyFuigoExecutable(binary, target); } catch (error) { return String(error.message); }
    return "";
  } finally {
    rmSync(copy, { force: true });
  }
}

describe.skipIf(!hostRuns || !published)("H124 folder-trust gate on the release check", () => {
  it("passes the published pinned build, whose trusted folder does run", () => {
    expect(() => verifyFuigoExecutable(published, target)).not.toThrow();
  }, 300_000);

  it.skipIf(!unstamped)("refuses a build without the release stamp even when the pin names its bytes", async () => {
    const refusal = await refusalWithPinOn(unstamped);
    expect(refusal).toMatch(/folder-trust gate refused/);
    expect(refusal).toMatch(/environment key: session=true question=false ran=(?!nothing)\S+ -> FAIL/);
    expect(refusal).toContain(CONTROL);
  }, 300_000);
});

// MAIN-RULING FUIGO 1052 GATE WITNESS (1): each clause of the untrusted-row verdict refuses on its own. The fixture's control
// runs all three programs, so every refusal below comes from the quadrant alone.
describe.skipIf(!hostRuns || !fixture)("H124 folder-trust gate, one wrong quadrant at a time (fixture engine)", () => {
  async function quadrant(name) {
    const dir = mkdtempSync(join(tmpdir(), "h124-fixture-"));
    const binary = join(dir, `fuigo-${name}-${FUIGO_VERSION}`);
    copyFileSync(fixture, binary);
    chmodSync(binary, 0o755);
    try { return await refusalWithPinOn(binary); } finally { rmSync(dir, { recursive: true, force: true }); }
  }

  it("refuses an engine that opens the session without the question, even though nothing ran", async () => {
    const refusal = await quadrant("noask");
    expect(refusal).toMatch(/environment key: session=true question=false ran=nothing -> FAIL: no folder-trust question was asked stderr: \(empty\)\n.*saved key: session=true question=false ran=nothing -> FAIL: no folder-trust question was asked stderr: \(empty\)/);
    expect(refusal).toContain(CONTROL);
  }, 300_000);

  it("refuses an engine that asks the question and runs the folder's program anyway", async () => {
    const refusal = await quadrant("ran");
    expect(refusal).toMatch(/environment key: session=true question=true ran=hook -> FAIL: the folder's own commands ran: hook stderr: \(empty\)\n.*saved key: session=true question=true ran=hook -> FAIL: the folder's own commands ran: hook stderr: \(empty\)/);
    expect(refusal).toContain(CONTROL);
  }, 300_000);
});

// q1026-relfixW1 (release run 49849414502, Windows): the gate refused with only "auth methods [], session/new null", which
// cannot tell an engine that never answered from one that answered with nothing. An engine that dies at startup must still
// be refused, and the refusal must name the phase, the exit and the engine's own words. Runs everywhere: no real engine.
describe.skipIf(process.platform === "win32")("folder-trust gate names why the session did not open", () => {
  it("starts the engine with its id in the fresh home, as the app does, in every row", () => {
    const dir = mkdtempSync(join(tmpdir(), "h124-id-"));
    const binary = join(dir, "fuigo"), log = join(dir, "ids");
    writeFileSync(binary, `#!${process.execPath}\nconst fs = require("fs");\nlet id = "none";\ntry { id = fs.readFileSync(process.env.FUIGO_HOME + "/agent_id", "utf8"); } catch {}\n`
      + `fs.appendFileSync(${JSON.stringify(log)}, id + "\\n");\nif (process.argv[2] === "login") fs.writeFileSync(process.env.FUIGO_HOME + "/auth.json", "{}");\n`);
    chmodSync(binary, 0o755);
    try {
      expect(() => assertFuigoAsksFolderTrust(binary)).toThrow(/folder-trust gate refused/);
      const ids = readFileSync(log, "utf8").trim().split("\n");
      expect(ids).toHaveLength(4); // three sessions and one saved sign-in
      for (const id of ids) expect(id).toMatch(/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }, 120_000);

  it("refuses an engine that exits before initialize, with its exit code and stderr", () => {
    const dir = mkdtempSync(join(tmpdir(), "h124-dead-"));
    const binary = join(dir, "fuigo");
    writeFileSync(binary, `#!${process.execPath}\nprocess.stderr.write("dead-engine: could not start\\n");\nprocess.exit(3);\n`);
    chmodSync(binary, 0o755);
    try {
      let refusal = "";
      try { assertFuigoAsksFolderTrust(binary); } catch (error) { refusal = String(error.message); }
      expect(refusal).toMatch(/folder-trust gate refused/);
      expect(refusal).toMatch(/environment key: session=false .*-> FAIL: the session did not open, so this proves nothing initialize no reply after \d+ ms; auth methods \[\]; session\/new no reply after \d+ ms; engine exited code=3 signal=null after \d+ ms; stderr: dead-engine: could not start/);
      expect(refusal).toMatch(/saved key: session=false .*-> FAIL: .*login saved nothing \(status 3, no error; stderr: dead-engine: could not start\)/);
      expect(refusal).toMatch(/control, folder trusted: session=false .*-> FAIL: .*engine exited code=3/);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }, 120_000);
});

// MAIN-RULING :34077 (H124w): the signed Windows fuigo.exe opened the trusted session, ran both servers and not the hook,
// and the refusal said nothing more. A FAIL row also carries the engine's stderr tail; the verdict stays the same. And the
// release job runs this gate on the SIGNED file (after-pack only ever saw the bytes before signing) and logs its sha256.
// Runs everywhere but Windows: a scripted engine that asks for an untrusted folder and, when trusted, runs the folder's
// servers and (unless hookless) its hook. Fixture key and paths only.
describe.skipIf(process.platform === "win32")("folder-trust gate on the signed engine, with the engine's words on a FAIL row", () => {
  function fakeEngine(dir, { hook, repoHook = false }) {
    const binary = join(dir, "fuigo", "fuigo.exe");
    mkdirSync(dirname(binary), { recursive: true });
    writeFileSync(binary, `#!${process.execPath}
const fs = require("fs"), path = require("path"), { spawnSync } = require("child_process");
const home = process.env.FUIGO_HOME;
if (process.argv[2] === "login") { fs.writeFileSync(path.join(home, "auth.json"), "{}"); process.exit(0); }
const say = m => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\\n");
let buf = "";
process.stdin.on("data", c => { buf += c; for (let at; (at = buf.indexOf("\\n")) >= 0; buf = buf.slice(at + 1)) {
  const m = JSON.parse(buf.slice(0, at));
  if (m.method === "initialize") say({ id: m.id, result: { protocolVersion: 1, authMethods: [] } });
  if (m.method !== "session/new") continue;
  const config = path.join(home, "config.toml");
  if (!(fs.existsSync(config) && fs.readFileSync(config, "utf8").includes("trusted_folders"))) say({ method: "fuigo/folder_trust/request", params: {} });
  else {
    const server = JSON.parse(fs.readFileSync(path.join(m.params.cwd, ".mcp.json"), "utf8")).mcpServers.gate2;
    // repoHook: like the box engine at :34129, the hook runs only in a folder that is a repository
    const hook = ${JSON.stringify(hook)} && (${JSON.stringify(!repoHook)} || fs.existsSync(path.join(m.params.cwd, ".git")));
    for (const name of hook ? ${JSON.stringify(RUNS_ALL)} : ["mcp", "mcpjson"]) spawnSync(server.command, [server.args[0], name]);
    if (!hook) process.stderr.write("fake-engine: SessionStart hook did not start: powershell.exe not found\\n");
  }
  say({ id: m.id, result: { sessionId: "fixture-session" } });
} });
`);
    chmodSync(binary, 0o755);
    return binary;
  }
  const gates = (resources, env = process.env) => spawnSync(process.execPath, [join(HERE, "windows-release-gates.mjs"), "fuigo", resources], { encoding: "utf8", timeout: 300_000, env });
  const sha = file => createHash("sha256").update(readFileSync(file)).digest("hex");

  it("a trusted folder that did not run its hook is refused with the engine's stderr tail", () => {
    const dir = mkdtempSync(join(tmpdir(), "h124w-nohook-"));
    try {
      let refusal = "";
      try { assertFuigoAsksFolderTrust(fakeEngine(dir, { hook: false })); } catch (error) { refusal = String(error.message); }
      expect(refusal).toMatch(/environment key: session=true question=true ran=nothing -> ok\n/);
      expect(refusal).toMatch(/control, folder trusted: session=true question=false ran=mcp,mcpjson -> FAIL: the trusted folder did not run hook stderr: fake-engine: SessionStart hook did not start: powershell\.exe not found/);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }, 120_000);

  it("the release job's Windows gate runs on the signed fuigo.exe in the packaged tree and logs its sha256", () => {
    const good = mkdtempSync(join(tmpdir(), "h124w-signed-")), bad = mkdtempSync(join(tmpdir(), "h124w-signed-bad-"));
    try {
      fakeEngine(good, { hook: true });
      const passing = gates(good);
      expect(passing.stdout).toContain(`signed fuigo.exe sha256 ${sha(join(good, "fuigo", "fuigo.exe"))} `);
      expect(passing.stdout).toContain(CONTROL);
      expect(passing.status).toBe(0);
      fakeEngine(bad, { hook: false });
      const refused = gates(bad);
      expect(refused.stdout).toContain(`signed fuigo.exe sha256 ${sha(join(bad, "fuigo", "fuigo.exe"))} `);
      expect(refused.stderr).toMatch(/::error::Windows fuigo gate failed: fuigo folder-trust gate refused .*\n[^]*did not run hook stderr: fake-engine/);
      expect(refused.status).toBe(1);
    } finally { for (const dir of [good, bad]) rmSync(dir, { recursive: true, force: true }); }
  }, 300_000);

  // MAIN-RULING :34190 (1): the canary start had no git on PATH, git init failed (ENOENT) and the gate still gave the hook
  // verdict for a folder that was no repository. Every row of such a run is SETUP, with its own exit, never a verdict.
  it("with no git on PATH every row is SETUP, not a hook verdict, and the release job refuses it", () => {
    const dir = mkdtempSync(join(tmpdir(), "h124w-nogit-"));
    const nogit = join(dir, "empty-path");
    mkdirSync(nogit);
    try {
      const binary = fakeEngine(dir, { hook: true, repoHook: true });
      const run = spawnSync(process.execPath, [join(HERE, "fuigo-folder-trust-gate.mjs"), binary], { encoding: "utf8", timeout: 300_000, env: { ...process.env, PATH: nogit } });
      expect(run.stdout).toMatch(/environment key: -> SETUP: git init failed, folder is not a repository: this row proves nothing \(git init status=null ENOENT repo=false/);
      expect(run.stdout).toMatch(/saved key: -> SETUP: git init failed, folder is not a repository: this row proves nothing \(/);
      expect(run.stdout).toMatch(/control, folder trusted: -> SETUP: git init failed, folder is not a repository: this row proves nothing \(/);
      expect(run.stdout).not.toMatch(/-> (ok|FAIL)/);
      expect(run.status).toBe(3);
      const resources = join(dir, "resources");
      mkdirSync(resources);
      fakeEngine(resources, { hook: true, repoHook: true });
      const refused = gates(resources, { ...process.env, PATH: nogit });
      expect(refused.stderr).toMatch(/::error::Windows fuigo gate failed: fuigo folder-trust gate refused .* \(exit 3 SETUP, nothing was proved either way\)/);
      expect(refused.status).toBe(1);
      // the same engine with git on PATH: the repository is real and every verdict is the hook's own
      const real = gates(resources);
      expect(real.stdout).toContain(CONTROL);
      expect(real.status).toBe(0);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }, 300_000);

  // both halves of the check on their own: a git that fails after making .git, and a git that "succeeds" without one
  it("a git init that exits non-zero, or leaves no .git, is SETUP too", () => {
    const dir = mkdtempSync(join(tmpdir(), "h124w-badgit-"));
    const bin = join(dir, "fake-git");
    mkdirSync(bin);
    writeFileSync(join(bin, "git"), `#!${process.execPath}
const fs = require("fs"), path = require("path"), proj = process.argv[process.argv.length - 1];
if (process.env.GATE_FAKE_GIT === "exit1") { fs.mkdirSync(path.join(proj, ".git"), { recursive: true }); process.stderr.write("fatal: fixture git\\n"); process.exit(1); }
`);
    chmodSync(join(bin, "git"), 0o755);
    try {
      const binary = fakeEngine(dir, { hook: true, repoHook: true });
      const gate = mode => spawnSync(process.execPath, [join(HERE, "fuigo-folder-trust-gate.mjs"), binary], { encoding: "utf8", timeout: 300_000, env: { ...process.env, PATH: bin, GATE_FAKE_GIT: mode } });
      const failed = gate("exit1");
      expect(failed.stdout).toMatch(/control, folder trusted: -> SETUP: git init failed, folder is not a repository: this row proves nothing \(git init status=1 repo=true stderr: fatal: fixture git\)/);
      expect(failed.status).toBe(3);
      const empty = gate("nodir");
      expect(empty.stdout).toMatch(/control, folder trusted: -> SETUP: git init failed, folder is not a repository: this row proves nothing \(git init status=0 repo=false stderr: \(empty\)\)/);
      expect(empty.status).toBe(3);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }, 300_000);

  it("release.yml runs that gate after the Windows build is signed and its signatures are checked", () => {
    const steps = parse(readFileSync(join(HERE, "..", ".github", "workflows", "release.yml"), "utf8")).jobs.windows.steps;
    const at = name => steps.findIndex(step => step.name === name);
    const gate = steps.findIndex(step => /node scripts\/windows-release-gates\.mjs fuigo "release\/win-unpacked\/resources"/.test(step.run ?? ""));
    expect(gate).toBeGreaterThan(at("Package (Azure Trusted Signing)"));
    expect(gate).toBeGreaterThan(at("Gate: the installer must actually be signed"));
    expect(at("Package (Azure Trusted Signing)")).toBeGreaterThan(-1);
  });
});
