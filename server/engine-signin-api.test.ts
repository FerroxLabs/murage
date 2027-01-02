// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The desktop sign-in through the real server, with the real runner from electron/ and a stand-in CLI: the routes answer
// the desktop alone, the child gets the recipe's environment, and nothing the child prints reaches the window.
import { fixtureOwnerShellSource } from "./testing/owner-shell-fixture.ts";
import { POWER_BLOCK_UNWRAP_SOURCE, powerBlockTestEnv } from "./testing/power-block-test.ts";
import { ENGINE_SIGNIN_TABLE, scopedShellCommand } from "./engine-signin-recipe.ts";
import { removeTempDir } from "./testing/cleanup.ts";
import { EventEmitter, once } from "node:events";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, unlinkSync, watch, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { createLocalEngineLogin } from "../electron/engine-login-local.mjs";
import { withHideInherit } from "../shared/win-hide-child-process.mjs";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const CODE = "ZX9Q-48KT";
const fixtureDomain = "fixture-domain";
let fixture: VerificationServer;
let headers: Record<string, string> = {};
const scratch = mkdtempSync(join(tmpdir(), "signin-api-"));
mkdirSync(join(scratch, "named"));
const seenEnv = join(scratch, "env.txt");
const configuredKey = join(scratch, "api-key-configured");
const accountFile = join(scratch, "account.cjs");
const accountCli = `"${process.execPath}" "${accountFile}"`;
writeFileSync(accountFile, `
  const account = process.platform === "win32" ? process.env.USERNAME : process.env.USER;
  const osAccount = require("node:os").userInfo().username;
  // Windows account names ignore case: the session and the account database may spell one account two ways.
  const own = account === osAccount || process.platform === "win32" && account?.toLowerCase() === osAccount.toLowerCase();
  if (process.argv[2] === "update") process.exit(own ? 0 : 1);
  if (process.argv[2] === "--version") console.log(own ? "2.1.358 (Claude Code)" : !account
    ? "account missing" : account.toLowerCase() === osAccount.toLowerCase() ? "account spelling differs by case" : "wrong account");
  else console.log(JSON.stringify({ loggedIn: own }));
`);
const legacy = join(scratch, "legacy");
const changed = join(scratch, "changed");
const loggedOut = join(scratch, "logged-out");
const competing = join(scratch, "competing.cjs");
const otherCli = `"${process.execPath}" "${competing}"`;
writeFileSync(competing, `
  const fs = require("node:fs");
  const work = process.env.CLAUDE_SECURESTORAGE_CONFIG_DIR === ${JSON.stringify(scratch)} || process.env.CLAUDE_CODE_FORCE_WINDOWS_CREDMAN === "1";
  const email = !work || fs.existsSync(${JSON.stringify(changed)}) ? "personal@example.org" : "work@example.org";
  if (process.argv.at(-1) === "logout") fs.writeFileSync(${JSON.stringify(loggedOut)}, email);
  else if (process.argv.slice(2).join(" ") === "auth status --json") console.log(JSON.stringify({ loggedIn: true, email }));
  else if (process.argv.slice(2).join(" ") === "status --format json") console.log(JSON.stringify({ isAuthenticated: true, email }));
  else if (["login status", "whoami"].includes(process.argv.slice(2).join(" "))) console.log("Email: " + email);
  else if (process.argv.at(-1) === "--version") console.log("2.1.358 (Claude Code)");
`);
const cliFile = join(scratch, "fake-codex.cjs");
const cli = `"${process.execPath}" "${cliFile}"`;
writeFileSync(cliFile, `
const fs = require('node:fs');
const command = process.argv.slice(2).join(' ');
if (command === 'login --help') {
  console.log(fs.existsSync(${JSON.stringify(legacy)}) ? "codex login --with-api-key" : "codex login --device-auth");
  process.exit(0);
}
if (command === '--version') {
  process.stdout.write('codex-cli 0.169.1\\n');
  process.exit(0);
}
if (command === 'login status' && fs.existsSync(${JSON.stringify(configuredKey)})) {
  process.stderr.write('API key configured - fixture\\n');
  process.exit(0);
}
if (command === 'login status') console.log('Logged in as two@example.org');
if (command.endsWith('auth status --json')) {
  console.log(JSON.stringify({ loggedIn: true, email: 'work@example.org', authMethod: 'claude.ai', orgId: 'private' }));
  process.exit(0);
}
if (command === 'auth logout') {
  process.stderr.write('private command error');
  process.exit(1);
}
if (command === 'logout') fs.writeFileSync(${JSON.stringify(join(scratch, "out"))}, JSON.stringify([process.env.CODEX_HOME, process.env.SSL_CERT_FILE, process.env.FLUX_API_KEY]));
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

const hints = ["openclawAgent", "ompAgent", "hermesAgent", "piAgent", "customAcp",
  "qwenAgent", "droidAgent", "geminiAgent", "devinAgent", "kiroAgent"];

/** Every engine Murage ships, next to a personal login of the same program: the key a turn of it works with, or a key its turns never get. */
const KEY = "fixture-private-value";
const keyed: [driver: string, name: string, used: boolean][] = [
  ["claudeAgent", "CLAUDE_CODE_OAUTH_TOKEN", true], ["claudeAgent", "ANTHROPIC_API_KEY", false],
  ["cursorAgent", "CURSOR_API_KEY", true], ["cursorAgent", "CURSOR_AUTH_TOKEN", true],
  ["codex", "OPENAI_API_KEY", false], ["kiroAgent", "KIRO_API_KEY", true],
  ["commandCodeAgent", "COMMAND_CODE_API_KEY", true], ["devinAgent", "WINDSURF_API_KEY", true],
  ["droidAgent", "FACTORY_API_KEY", true], ["deepseekAgent", "DEEPSEEK_API_KEY", true],
  ["clineAgent", "CLINE_API_KEY", true], ["opencodeGo", "OPENCODE_API_KEY", true],
  ["copilotAgent", "COPILOT_GITHUB_TOKEN", true], ["copilotAgent", "GH_TOKEN", false],
  ["geminiAgent", "GEMINI_API_KEY", true], ["geminiAgent", "GOOGLE_API_KEY", true],
  ["museCode", "META_API_KEY", true], ["ompAgent", "MISTRAL_API_KEY", true], ["ompAgent", "KIRO_API_KEY", false],
  ["minimax", "MINIMAX_API_KEY", true], ["grok", "XAI_API_KEY", true], ["openai-compat", "OPENAI_COMPAT_API_KEY", true],
  ["grokAgent", "XAI_API_KEY", false], ["kimiAgent", "KIMI_API_KEY", false], ["qwenAgent", "OPENAI_API_KEY", false],
  ["antigravityAgent", "GEMINI_API_KEY", false], ["hermesAgent", "OPENAI_API_KEY", false], ["openclawAgent", "OPENAI_API_KEY", false],
  ["fuigoAgent", "XAI_API_KEY", false], ["piAgent", "OPENAI_API_KEY", false], ["customAcp", "OPENAI_API_KEY", false], ["boxAgent", "OPENAI_API_KEY", false],
];

describe("desktop engine sign-in, real server", () => {
  beforeAll(async () => {
    fixture = await launchVerificationServer(process.env, undefined, { env: { ...powerBlockTestEnv(), ...(process.platform === "win32" ? { USERDOMAIN: fixtureDomain } : {}) }, instrumentationSource: `${POWER_BLOCK_UNWRAP_SOURCE}
      process.env.VITEST = 'true';
      // Windows gives every child the session's own spelling of the name, so a session without one has to be made here.
      if (process.platform === 'win32') for (const key of Object.keys(process.env)) if (key.toUpperCase() === 'USERNAME') delete process.env[key];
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
      cfg.instances.scoped={driver:'grokAgent',config:{cli:${JSON.stringify(cli)}},environment:{GROK_HOME:${JSON.stringify(scratch)}}};
      cfg.instances.claude={driver:"claudeAgent",config:{cli:${JSON.stringify(otherCli)}},environment:{CLAUDE_SECURESTORAGE_CONFIG_DIR:${JSON.stringify(scratch)}}};
      cfg.instances.credman={driver:"claudeAgent",config:{cli:${JSON.stringify(otherCli)}},environment:{CLAUDE_CODE_FORCE_WINDOWS_CREDMAN:"1"}};
      cfg.instances.unkeyed={driver:"cursorAgent",config:{cli:${JSON.stringify(otherCli)}},environment:{CURSOR_API_KEY:" "}};
      for(const [driver,name] of ${JSON.stringify(keyed)}) cfg.instances["key-"+driver+"-"+name]={driver,config:{cli:${JSON.stringify(otherCli)}},environment:{[name]:${JSON.stringify(KEY)}}};
      cfg.instances.alternate={driver:"grokAgent",config:{cli:${JSON.stringify(otherCli)}},environment:{GROK_AUTH_PATH:${JSON.stringify(join(scratch,"alternate.json"))}}};
      cfg.instances.staging={driver:"commandCodeAgent",config:{cli:${JSON.stringify(otherCli)}},environment:{COMMANDCODE_API_ENV:"staging"}};
      cfg.instances.status={driver:'claudeAgent',displayName:'Studio',config:{cli:${JSON.stringify(cli)}}};
      cfg.instances.text={driver:'fakeAsk',displayName:'Text only',environment:{FAKE_ASK_DIR:askDir}};
      cfg.instances.account={driver:'claudeAgent',displayName:'Fixture',config:{cli:${JSON.stringify(accountCli)}},environment:{USER:'other',Username:'other'}};
      cfg.instances.named={driver:'claudeAgent',displayName:'Named',config:{cli:${JSON.stringify(accountCli)},configDir:${JSON.stringify(join(scratch, "named"))}}};
      cfg.instances.plain={driver:'codex',displayName:'Codex',config:{cli:${JSON.stringify(cli)}}};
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
    const handed = recipe.body.env[user];
    const osAccount = userInfo().username;
    const mismatch = typeof handed !== "string" ? "account missing"
      : handed.toLowerCase() === osAccount.toLowerCase() ? "account spelling differs by case" : "wrong account";
    // Windows account names ignore case; elsewhere another spelling is another account.
    expect(process.platform === "win32" ? handed?.toLowerCase() === osAccount.toLowerCase() : handed === osAccount, mismatch).toBe(true);
    const expectedKeys = ["CODEX_HOME", "HOME", "PATH", user];
    if (process.platform === "win32") {
      expect(recipe.body.env.USERDOMAIN).toBe(fixtureDomain);
      expectedKeys.push("USERDOMAIN", "USERPROFILE", "SystemRoot", "PATHEXT", "ComSpec", "windir", "APPDATA", "LOCALAPPDATA", "TEMP", "TMP");
    }
    // The verification launcher supplies a deterministic environment; every allowed OS value is accounted for.
    expect(Object.keys(recipe.body.env).sort()).toEqual(expectedKeys.sort());
  });

  it("a named Claude account signs in to the folder its chats use, in the program and in the copied command", async () => {
    const named = realpathSync.native(join(scratch, "named"));
    const recipe = await api("POST", "/api/engine-signin-recipe", { instanceId: "named" });
    expect(recipe.status).toBe(200);
    expect([recipe.body.accountRoot, recipe.body.env.CLAUDE_CONFIG_DIR, recipe.body.accountEnv.CLAUDE_CONFIG_DIR].map(path => path && existsSync(path) ? realpathSync.native(path) : path)).toEqual([named, named, named]);
    expect(recipe.body.accountCommand).toContain(named);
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
    const { snapshot } = (body.instances ?? body).find((row: { instanceId: string }) => row.instanceId === instanceId);
    expect(snapshot).toMatchObject({ state: "available", signInAnswerIsLocalHint: true, authUnverified: true });
    expect(snapshot.authenticated).toBeUndefined();
  });

  it("uses device auth in Terminal even when the browser callback port is occupied", async () => {
    const { createServer } = await import("node:net");
    const listener = createServer();
    await new Promise<void>((resolve, reject) => {
      listener.once("error", error => (error as NodeJS.ErrnoException).code === "EADDRINUSE" ? resolve() : reject(error));
      listener.listen(1455, "127.0.0.1", resolve);
    });
    const launched: string[][] = [];
    let stops = 0;
    const runner = createLocalEngineLogin({
      api: (path: string, body: unknown) => api("POST", path, body), spawn, killTree: () => {},
      launchTerminal: async ({ argv }: { argv: string[] }) => {
        launched.push(argv);
        return { ok: true, supervisor: { alive: () => true, stop: async () => { stops++; } } };
      },
    });
    try {
      const sender = { send: () => {} };
      const request = { sender, instanceId: "signin" };
      const expected = [realpathSync.native(process.execPath), cliFile, "login", "--device-auth"];
      for (let attempt = 0; attempt < 2; attempt++) {
        const started = await runner.openTerminal(request);
        expect(started.ok).toBe(true);
        expect(launched[attempt]).toEqual(expected);
        if (started.ok) expect(await runner.stop({ sender, id: started.id })).toEqual({ ok: true });
        expect(stops).toBe(attempt + 1);
      }
      expect(await runner.openRecipeTerminal({ instanceId: "signin" })).toBe(true);
      expect(launched[2]).toEqual(expected);
    } finally { listener.close(); await runner.shutdown(); }
  });

  it("keeps ordinary Terminal login if this Codex lacks device codes", async () => {
    writeFileSync(legacy, "");
    const launched: string[][] = [];
    const runner = createLocalEngineLogin({
      api: (path: string, body: unknown) => api("POST", path, body), spawn, killTree: () => {},
      launchTerminal: async ({ argv }: { argv: string[] }) => {
        launched.push(argv);
        return { ok: true, supervisor: { alive: () => true, stop: async () => {} } };
      },
    });
    try {
      const command = await api("POST", "/api/engine-setup-command", { instanceId: "plain", action: "connect" });
      expect(command.body.command).toBe("codex login");
      const scoped = await api("POST", "/api/engine-setup-command", { instanceId: "signin", action: "connect" });
      expect(scoped.body.command).toBe(scopedShellCommand("codex login", [], [["CODEX_HOME", join(scratch, "codex-home")]]));
      expect(scoped.body.command).toContain("CODEX_HOME");
      expect(scoped.body.command).not.toContain("--device-auth");
      const list = await api("GET", "/api/instances");
      const instance = list.body.instances.find((row: { instanceId: string }) => row.instanceId === "signin");
      expect(instance.install.signInCommand).toBe("codex login");
      expect(await runner.openRecipeTerminal({ instanceId: "signin" })).toBe(true);
      expect(launched).toEqual([[realpathSync.native(process.execPath), cliFile, "login"]]);
    } finally { unlinkSync(legacy); await runner.shutdown(); }
  });

  it("uses the OS account for the CLI check and protects the owner wrapper when the session has no name", async () => {
    const probe = await api("POST", "/api/cli-test", { cli: accountCli, driver: "claudeAgent" });
    const update = await api("POST", "/api/instances/account/claude-update", {});
    expect.soft(probe.body).toMatchObject({ ok: true, version: "2.1.358 (Claude Code)" });
    expect(update.status).toBe(500);
    expect(update.body.error).toContain("original installer");
  });

  it.each([
    ["claude", "CLAUDE_SECURESTORAGE_CONFIG_DIR", scratch],
    ["alternate", "GROK_AUTH_PATH", join(scratch, "alternate.json")],
    ["staging", "COMMANDCODE_API_ENV", "staging"],
  ])("keeps the selected %s login instead of the personal default", async (instanceId, key, value) => {
    const { body } = await api("POST", "/api/engine-signin-recipe", { instanceId });
    expect(body.env?.[key]).toBe(value);
  });

  it.each(["alternate", "staging", "claude"])("refuses an unidentified %s logout", async instanceId => {
    if (existsSync(loggedOut)) unlinkSync(loggedOut);
    const result = await api("POST", "/api/engine-signin-recipe", { instanceId, action: "signOut" });
    expect([result.status, existsSync(loggedOut)]).toEqual([409, false]);
  });

  it("refuses a login changed after the account was displayed", async () => {
    const path = "/api/engine-signin-recipe", instanceId = "claude";
    const shown = (await api("POST", path, { instanceId, action: "account" })).body;
    if (existsSync(loggedOut)) unlinkSync(loggedOut);
    writeFileSync(changed, "");
    try {
      const result = await api("POST", path, { instanceId, action: "signOut", account: shown.account });
      expect([shown.name, result.status, existsSync(loggedOut)]).toEqual(["work@example.org", 409, false]);
    } finally { unlinkSync(changed); }
    const result = await api("POST", path, { instanceId, action: "signOut", account: shown.account });
    expect([result.status, existsSync(loggedOut) && readFileSync(loggedOut, "utf8")]).toEqual([200, "work@example.org"]);
  });

  it("reads and signs out the login in the store the chat uses", async () => {
    const path = "/api/engine-signin-recipe", instanceId = "credman";
    if (existsSync(loggedOut)) unlinkSync(loggedOut);
    const recipe = (await api("POST", path, { instanceId })).body;
    const shown = (await api("POST", path, { instanceId, action: "account" })).body;
    const result = await api("POST", path, { instanceId, action: "signOut", account: shown.account });
    expect([shown.name, result.status, existsSync(loggedOut) && readFileSync(loggedOut, "utf8")]).toEqual(["work@example.org", 200, "work@example.org"]);
    expect(recipe.env.CLAUDE_CODE_FORCE_WINDOWS_CREDMAN).toBe("1");
  });

  it("the key table names every engine", () => {
    expect([...new Set(keyed.map(([driver]) => driver))].sort()).toEqual(Object.keys(ENGINE_SIGNIN_TABLE).sort());
  });

  it.each(keyed)("%s with %s: key in use %s, never another login of the same program", async (driver, name, used) => {
    const path = "/api/engine-signin-recipe", instanceId = `key-${driver}-${name}`;
    if (existsSync(loggedOut)) unlinkSync(loggedOut);
    const shown = await api("POST", path, { instanceId, action: "account" });
    expect(shown.body.key === true).toBe(used);
    expect(JSON.stringify(shown.body)).not.toContain(KEY);
    if (!used) return;
    expect(shown).toEqual({ status: 200, body: { key: true } });
    const personal = (await api("POST", path, { instanceId: "unkeyed", action: "account" })).body;
    expect(personal.name).toBe("personal@example.org");
    expect((await api("POST", path, { instanceId, action: "signOut", account: personal.account })).status).toBe(409);
    expect(existsSync(loggedOut)).toBe(false);
  });

  it("shares the known account name only with the local desktop", async () => {
    const body = { instanceId: "status", action: "account" };
    const path = "/api/engine-signin-recipe";
    expect((await api("POST", path, body, false)).status).toBe(404);
    expect(await api("POST", path, body)).toEqual({ status: 200, body: { name: "work@example.org", account: expect.stringMatching(/^[a-f0-9]{64}$/) } });
    expect(JSON.stringify((await api("GET", "/api/instances")).body)).not.toContain("work@example.org");
  });

  it("signs out only the selected account with the fixed desktop command", async () => {
    const shown = await api("POST", "/api/engine-signin-recipe", { instanceId: "signin", action: "account" });
    const body = { instanceId: "signin", action: "signOut", account: shown.body.account };
    const path = "/api/engine-signin-recipe";
    expect((await api("POST", path, body, false)).status).toBe(404);
    expect((await api("POST", path, { ...body, argv: ["login"] })).status).toBe(400);
    expect((await api("POST", path, { ...body, account: "0".repeat(64) })).status).toBe(409);
    const other = await api("POST", path, { instanceId: "plain", action: "account" });
    expect(other.body.name).toBe(shown.body.name);
    expect((await api("POST", path, { ...body, account: other.body.account })).status).toBe(409);
    expect(existsSync(join(scratch, "out"))).toBe(false);
    expect(await api("POST", path, body)).toEqual({ status: 200, body: { ok: true } });
    expect(existsSync(join(scratch, "out"))).toBe(true);
    // Was [.., null, null]. Sign out runs with exactly the environment of a chat, so the owner's own certificate file goes along and the Flux key still does not.
    expect(JSON.parse(readFileSync(join(scratch, "out"), "utf8"))).toEqual([join(scratch, "codex-home"), "/tmp/planted", null]);
    expect((await api("POST", path, { ...body, instanceId: "text" })).status).toBe(409);
    const status = await api("POST", path, { instanceId: "status", action: "account" });
    expect(await api("POST", path, { ...body, instanceId: "status", account: status.body.account })).toEqual({ status: 409, body: { ok: false } });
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
    for (const name of ["SSL_CERT_FILE", "MURAGE_DATA_DIR", "OPENAI_API_KEY"]) expect(seen).not.toContain(`${name}=`);
    const hide = withHideInherit({ env: {} as NodeJS.ProcessEnv }).env.NODE_OPTIONS;
    expect(seen.split("\n").filter(line => /^NODE_OPTIONS=/i.test(line))).toEqual(hide ? [`NODE_OPTIONS=${hide}`] : []);
    await runner.shutdown();
    expect(JSON.stringify(heard)).not.toContain(CODE);
    expect(JSON.stringify(heard)).not.toContain("auth.openai.com");
  }, 60_000);

  it.each(["{}", ""])("Grok leaves the window open for twenty-five minutes with an unfinished file %j", async contents => {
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
      await vi.advanceTimersByTimeAsync(600_000);
      expect.soft(closed).toEqual([]);
      await vi.advanceTimersByTimeAsync(1);
      expect(closed).toEqual(["timeout"]);
      expect(killTree).toHaveBeenCalledOnce();
    } finally { await runner.shutdown(); vi.useRealTimers(); }
  });
});

// Copilot is asked by starting its program, which has 8 s for each answer. It gets a server of its own, so that start does not share the
// computer with the check of every engine listed above.
describe("Copilot sign-in, real server", () => {
  let own: VerificationServer;
  beforeAll(async () => {
    own = await launchVerificationServer(process.env, undefined, { env: powerBlockTestEnv(), instrumentationSource: `${POWER_BLOCK_UNWRAP_SOURCE}
      ${fixtureOwnerShellSource}
      const fs=await import('node:fs');const path=await import('node:path');
      const home=process.env.MURAGE_DATA_DIR, file=path.join(home,'config.json'), cfg=JSON.parse(fs.readFileSync(file,'utf8'));
      cfg.instances["hint-copilotAgent"]={driver:"copilotAgent",environment:{COPILOT_HOME:home,FAKE_CUSTOM_ACP_DIRECTORY:home},
        config:{cli:${JSON.stringify('"'+process.execPath+'" --experimental-strip-types "'+join(SERVER_DIR,"testing","fake-custom-acp-models.ts")+'"')}}};
      fs.writeFileSync(file,JSON.stringify(cfg));
    ` });
  }, 80_000); // a server on a fresh home: measured median 10 s, slowest 69 s of 30 starts on Linux, 38 s of 30 on Windows
  afterAll(async () => { await own?.close(); });

  it("local evidence alone never confirms copilotAgent", async ({ signal }) => {
    const { secret } = await (await fetch(`${own.info.url}/api/desktop-secret`)).json() as { secret: string };
    const desktop = { "content-type": "application/json", "x-murage-surface": "desktop", "x-murage-surface-secret": secret };
    const probe = await fetch(`${own.info.url}/api/engine-signin-probe`, { method: "POST", headers: desktop, body: JSON.stringify({ instanceId: "hint-copilotAgent", signedIn: true }) });
    expect({ status: probe.status, body: await probe.json() }).toEqual({ status: 200, body: { authenticated: null } });
    const row = async (query = "") => {
      const body = await (await fetch(`${own.info.url}/api/instances${query}`, { headers: desktop })).json() as any;
      return (body.instances ?? body).find((row: { instanceId: string }) => row.instanceId === "hint-copilotAgent");
    };
    expect((await row("?fresh=1")).snapshot.authenticated).toBeUndefined();
    // The list can answer before Copilot negotiates its model catalogue.
    const receipt = join(own.info.dataDir, "receipts.jsonl");
    const watcher = watch(own.info.dataDir);
    try {
      while (!existsSync(receipt) || !readFileSync(receipt, "utf8").includes('"method":"session/new"')) {
        await once(watcher, "change", { signal });
      }
    } finally { watcher.close(); }
    await expect.poll(async () => (await row()).snapshot).toMatchObject({ state: "available", signInAnswerIsLocalHint: true, authUnverified: true });
    const { snapshot, models } = await row();
    expect(snapshot.authenticated).toBeUndefined();
    expect(models.options.some((model: { id: string }) => model.id === "glm-5.3")).toBe(true);
  });
});
