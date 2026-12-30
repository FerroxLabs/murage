// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The desktop sign-in through the real server, with the real runner from electron/ and a stand-in CLI: the routes answer
// the desktop alone, the child gets the recipe's environment, and nothing the child prints reaches the window.
import { POWER_BLOCK_UNWRAP_SOURCE, powerBlockTestEnv } from "./testing/power-block-test.ts";
import { removeTempDir } from "./testing/cleanup.ts";
import { EventEmitter } from "node:events";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { createLocalEngineLogin } from "../electron/engine-login-local.mjs";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const CODE = "ZX9Q-48KT";
let fixture: VerificationServer;
let headers: Record<string, string> = {};
const scratch = mkdtempSync(join(tmpdir(), "signin-api-"));
const seenEnv = join(scratch, "env.txt");
const configuredKey = join(scratch, "api-key-configured");
const accountFile = join(scratch, "account.cjs");
const accountCli = `"${process.execPath}" "${accountFile}"`;
writeFileSync(accountFile, `
  const account = process.platform === "win32" ? process.env.USERNAME : process.env.USER;
  const own = account === require("node:os").userInfo().username;
  if (process.argv[2] === "update") process.exit(own ? 0 : 1);
  if (process.argv[2] === "--version") console.log(own ? "2.1.358 (Claude Code)" : "wrong account");
  else console.log(JSON.stringify({ loggedIn: own }));
`);
const cliFile = join(scratch, "fake-codex.cjs");
const cli = `"${process.execPath}" "${cliFile}"`;
writeFileSync(cliFile, `
const fs = require('node:fs');
const command = process.argv.slice(2).join(' ');
if (command === '--version') {
  process.stdout.write('codex-cli 0.169.1\\n');
  process.exit(0);
}
if (command === 'login status' && fs.existsSync(${JSON.stringify(configuredKey)})) {
  process.stderr.write('API key configured - fixture\\n');
  process.exit(0);
}
if (command !== 'login') process.exit(0);
fs.writeFileSync(${JSON.stringify(seenEnv)}, Object.entries(process.env).map(([key, value]) => key + '=' + value).join('\\n'));
console.log('1. Open this link\\nhttps://auth.openai.com/codex/device\\n2. Enter this one-time code\\n${CODE}');
setInterval(() => {}, 1000);
`);

const api = async (method: string, path: string, body?: unknown, proven = true) => {
  const response = await fetch(`${fixture.info.url}${path}`, { method, headers: { "content-type": "application/json", ...(proven ? headers : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await response.text();
  return { status: response.status, body: (text ? JSON.parse(text) : {}) as any };
};
const askDir = () => join(fixture.info.dataDir, "ask");

const hints = ["copilotAgent", "openclawAgent", "ompAgent", "hermesAgent", "piAgent", "customAcp",
  "qwenAgent", "droidAgent", "geminiAgent", "devinAgent", "kiroAgent"];

describe("desktop engine sign-in, real server", () => {
  beforeAll(async () => {
    fixture = await launchVerificationServer(process.env, undefined, { env: powerBlockTestEnv(), instrumentationSource: `${POWER_BLOCK_UNWRAP_SOURCE}
      const fs=await import('node:fs');const path=await import('node:path');
      const dataDir=process.env.MURAGE_DATA_DIR;
      const askDir=path.join(dataDir,'ask');fs.mkdirSync(askDir,{recursive:true});
      const { BUILT_IN_DRIVERS } = await import(${JSON.stringify(pathToFileURL(join(SERVER_DIR, "drivers", "builtIn.ts")).href)});
      const { makeAskDriver } = await import(${JSON.stringify(pathToFileURL(join(SERVER_DIR, "testing", "fake-ask-driver.ts")).href)});
      BUILT_IN_DRIVERS.push(makeAskDriver());
      const file=path.join(dataDir,'config.json');const cfg=JSON.parse(fs.readFileSync(file,'utf8'));
      const home=dataDir;
      const fixture=(file, content="")=>{
        const target=path.join(home,file);
        fs.mkdirSync(path.dirname(target),{recursive:true});
        fs.writeFileSync(target,content);
      };
      fixture(".qwen/oauth_creds.json");
      fixture(".factory/auth.v2.file");
      fixture(".gemini/oauth_creds.json",JSON.stringify({access_token:"fixture",expiry_date:Date.now()+3600000}));
      fixture(process.platform==="win32"?"AppData/Roaming/devin/credentials.toml":".local/share/devin/credentials.toml");
      const {kiroDataDir}=await import(${JSON.stringify(pathToFileURL(join(SERVER_DIR, "drivers", "acp", "kiro.ts")).href)});
      const folder=kiroDataDir({HOME:home});
      fs.mkdirSync(folder,{recursive:true});
      const {DatabaseSync}=await import("node:sqlite");
      const db=new DatabaseSync(path.join(folder,"data.sqlite3"));
      db.exec("CREATE TABLE auth_kv (key TEXT, value TEXT); INSERT INTO auth_kv VALUES ('kirocli:social:token','fixture')");
      db.close();
      for(const driver of ${JSON.stringify(hints)}) cfg.instances["hint-"+driver]={driver,config:{cli:${JSON.stringify(cli)}}};
      cfg.instances["hint-copilotAgent"]={driver:"copilotAgent",environment:{COPILOT_HOME:home,FAKE_CUSTOM_ACP_DIRECTORY:home},
        config:{cli:${JSON.stringify('"'+process.execPath+'" --experimental-strip-types "'+join(SERVER_DIR,"testing","fake-custom-acp-models.ts")+'"')}}};
      cfg.instances.scoped={driver:'grokAgent',config:{cli:${JSON.stringify(cli)}},environment:{GROK_HOME:${JSON.stringify(scratch)}}};
      cfg.instances.text={driver:'fakeAsk',displayName:'Text only',environment:{FAKE_ASK_DIR:askDir}};
      cfg.instances.account={driver:'claudeAgent',displayName:'Fixture',config:{cli:${JSON.stringify(accountCli)}},environment:{USER:'other',Username:'other'}};
      cfg.instances.signin={driver:'codex',displayName:'Codex two',config:{cli:${JSON.stringify(cli)}},environment:{CODEX_HOME:${JSON.stringify(join(scratch, "codex-home"))},SSL_CERT_FILE:'/tmp/planted'}};
      fs.writeFileSync(file,JSON.stringify(cfg));
    ` });
    mkdirSync(askDir(), { recursive: true });
    const proof = await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string };
    headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
  });
  afterAll(async () => { await fixture?.close(); await removeTempDir(scratch); });

  it("answers the desktop alone, by instance id, with no text from the caller", async () => {
    expect((await api("POST", "/api/engine-signin-recipe", { instanceId: "signin" }, false)).status).toBe(404);
    expect((await api("POST", "/api/engine-signin-probe", { instanceId: "signin" }, false)).status).toBe(404);
    expect((await api("POST", "/api/engine-signin-recipe", { instanceId: "signin", argv: ["/bin/sh"] })).status).toBe(400);
    expect((await api("POST", "/api/engine-signin-probe", { instanceId: "signin", argv: ["/bin/sh"] })).status).toBe(400);
    expect((await api("POST", "/api/engine-signin-recipe", { instanceId: "nothing-here" })).status).toBe(404);
    expect((await api("POST", "/api/engine-signin-probe", { instanceId: "nothing-here" })).status).toBe(404);
    const recipe = await api("POST", "/api/engine-signin-recipe", { instanceId: "signin" });
    expect(recipe.status).toBe(200);
    expect(recipe.body).toMatchObject({ kind: "headless", accountRoot: join(scratch, "codex-home"), accountEnv: { CODEX_HOME: join(scratch, "codex-home") } });
    expect(recipe.body.argv).toEqual([realpathSync.native(process.execPath), cliFile, "login"]);
    expect(recipe.body.env).toMatchObject({ CODEX_HOME: join(scratch, "codex-home"), HOME: fixture.info.dataDir });
    const user = process.platform === "win32" ? "USERNAME" : "USER";
    expect(recipe.body.env[user] === userInfo().username).toBe(true);
    const expectedKeys = ["CODEX_HOME", "HOME", "PATH", user];
    if (process.platform === "win32") expectedKeys.push("USERPROFILE", "SystemRoot", "PATHEXT", "ComSpec", "windir", "APPDATA", "LOCALAPPDATA", "TEMP", "TMP");
    // The verification launcher supplies a deterministic environment; every allowed OS value is accounted for.
    expect(Object.keys(recipe.body.env).sort()).toEqual(expectedKeys.sort());
  });

  it("Grok cancellation leaves no usable login on Check again", async () => {
    const file = join(scratch, "auth.json");
    const probe = () => api("POST", "/api/engine-signin-probe", { instanceId: "scoped" });
    const scope = "https://auth.x.ai::fixture";
    for (const login of [{}, { key: " " }, { key: "fixture", expires_at: "2000-01-01T00:00:00Z" }]) {
      writeFileSync(file, JSON.stringify({ [scope]: login }));
      expect(await probe()).toEqual({ status: 200, body: { authenticated: false } });
    }
    writeFileSync(file, JSON.stringify({ [scope]: { key: "fixture", expires_at: "2099-01-01T00:00:00Z" } }));
    expect(await probe()).toEqual({ status: 200, body: { authenticated: true } });
    writeFileSync(file, "{");
    expect(await probe()).toEqual({ status: 200, body: { authenticated: null } });
    unlinkSync(file);
    expect(await probe()).toEqual({ status: 200, body: { authenticated: false } });
  });

  let listing: ReturnType<typeof api> | undefined;
  it.each(hints)("local evidence alone never confirms %s", async driver => {
    const instanceId = "hint-" + driver;
    const result = await api("POST", "/api/engine-signin-probe", { instanceId, signedIn: true });
    expect(result).toEqual({ status: 200, body: { authenticated: null } });
    const { body } = await (listing ??= api("GET", "/api/instances?fresh=1"));
    const { snapshot, models } = (body.instances ?? body).find((row: { instanceId: string }) => row.instanceId === instanceId);
    expect(snapshot).toMatchObject({ state: "available", signInAnswerIsLocalHint: true, authUnverified: true });
    expect(snapshot.authenticated).toBeUndefined();
    if (driver === "copilotAgent") expect(models.options.some((model: { id: string }) => model.id === "glm-5.3")).toBe(true);
  });

  it("uses the OS account for the CLI check and Claude update when the session has no name", async () => {
    const probe = await api("POST", "/api/cli-test", { cli: accountCli, driver: "claudeAgent" });
    const update = await api("POST", "/api/instances/account/claude-update", {});
    expect.soft(probe.body).toMatchObject({ ok: true, version: "2.1.358 (Claude Code)" });
    expect(update.status).toBe(200);
  });

  it("the old hold route is gone", async () => {
    expect((await api("POST", "/api/engine-signin-hold", { action: "begin", id: "a" })).status).toBe(404);
  });

  it("the probe reads one engine", async () => {
    const reply = await api("POST", "/api/engine-signin-probe", { instanceId: "signin" });
    expect(reply.status).toBe(200);
    expect([true, false, null]).toContain(reply.body.authenticated);
  });

  it("reports a configured API key from the real Codex probe without starting a login", async () => {
    writeFileSync(configuredKey, "");
    try {
      expect(await api("POST", "/api/engine-signin-probe", { instanceId: "signin" }))
        .toEqual({ status: 200, body: { authenticated: true, apiKeyConfigured: true } });
      expect(existsSync(seenEnv)).toBe(false);
    } finally { unlinkSync(configuredKey); }
  });

  it("runs the child on the recipe's environment alone, and nothing it prints reaches the window", async () => {
    const heard: any[] = [];
    const runner = createLocalEngineLogin({ platform: "darwin",
      api: (path: string, body?: unknown) => api(body === undefined ? "GET" : "POST", path, body), spawn, launchTerminal: async () => ({ ok: false }),
      killTree: (child: any, signal: string) => { try { process.kill(-child.pid, signal as NodeJS.Signals); } catch { child.kill(signal); } },
    });
    const sender = { send: (_channel: string, payload: any) => heard.push(payload) };
    const preview = await runner.preview({ instanceId: "signin" });
    expect(preview).toMatchObject({ ok: true, kind: "headless", label: "Codex two" });
    expect(existsSync(seenEnv)).toBe(false);
    expect(await runner.start({ sender, instanceId: "signin" })).toMatchObject({ ok: true });
    await expect.poll(() => existsSync(seenEnv) && readFileSync(seenEnv, "utf8").includes("PATH="), { timeout: 10_000 }).toBe(true);

    const seen = readFileSync(seenEnv, "utf8");
    expect(seen).toContain(`CODEX_HOME=${join(scratch, "codex-home")}`);
    for (const name of ["SSL_CERT_FILE", "MURAGE_DATA_DIR", "NODE_OPTIONS", "OPENAI_API_KEY"]) expect(seen).not.toContain(`${name}=`);
    await runner.shutdown();
    expect(JSON.stringify(heard)).not.toContain(CODE);
    expect(JSON.stringify(heard)).not.toContain("auth.openai.com");
  }, 60_000);

  it.each(["{}", ""])("Grok leaves the window open for fifteen minutes with an unfinished file %j", async contents => {
    const file = join(scratch, "auth.json"), instanceId = "scoped";
    const probe = () => api("POST", "/api/engine-signin-probe", { instanceId });
    const initial = await probe();
    writeFileSync(file, contents);
    const pending = await probe();
    unlinkSync(file);
    const child = new EventEmitter(), closed: string[] = [];
    const sender = { send: (_: string, value: { result?: string }) => { if (value.result) closed.push(value.result); } };
    const killTree = vi.fn(() => { queueMicrotask(() => child.emit("close", null)); });
    let reading = initial;
    vi.useFakeTimers();
    const runner = createLocalEngineLogin({
      platform: "darwin", spawn: () => child, killTree,
      api: async path => path.endsWith("recipe") ? { status: 200, body: { kind: "headless", argv: ["fixture"], env: {} } }
        : path.endsWith("probe") ? reading : { status: 200, body: { result: "refused" } },
    });
    try {
      expect(initial.body.authenticated).toBe(false);
      expect(await runner.start({ sender, instanceId })).toMatchObject({ ok: true });
      reading = pending;
      await vi.advanceTimersByTimeAsync(35_000);
      expect.soft(killTree).not.toHaveBeenCalled();
      expect.soft(pending.body.authenticated).toBe(contents ? false : null);
      await vi.advanceTimersByTimeAsync(864_999);
      expect.soft(closed).toEqual([]);
      await vi.advanceTimersByTimeAsync(1);
      expect(closed).toEqual(["timeout"]);
      expect(killTree).toHaveBeenCalledOnce();
    } finally { await runner.shutdown(); vi.useRealTimers(); }
  });
});
