// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// The sign-in recipe: fixed per driver, and an environment that passes nothing by default (ENGINE-SIGNIN-SIMPLE-1014, Part A).
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { createLocalEngineLogin, LOCAL_ENGINE_LOGIN_CHANNELS } from "../electron/engine-login-local.mjs";
import { AntigravityDriver } from "./drivers/antigravity.ts";
import { ClaudeDriver } from "./drivers/claude.ts";
import { checkEngineReply } from "./engine-reply-check.ts";
import { augmentedPath, captureOwnerEnv, invalidateEnvCapture } from "./env-path.ts";
import { resolveCli } from "./procs.ts";
import { removeTempDir } from "./testing/cleanup.ts";
import { admittedFixtureInstance } from "./testing/mcp-admission-fixture.ts";
import { recordEvents } from "./testing/events.ts";
import { describe, expect, it, vi } from "vitest";
import { BUILT_IN_DRIVERS } from "./drivers/builtIn.ts";
import { accountCommand, buildEngineSigninRecipe, buildSigninEnv, ENGINE_SIGNIN_TABLE, resolveSigninArgv, SIGNIN_ACCOUNT_ROOT_KEYS, SIGNIN_OPENER_ENV } from "./engine-signin-recipe.ts";

const HOSTILE: Record<string, string> = {
  ANTHROPIC_API_KEY: "x", ANTHROPIC_AUTH_TOKEN: "x", ANTHROPIC_BASE_URL: "https://evil.example", CLAUDE_CODE_OAUTH_TOKEN: "x", CLAUDE_CODE_OAUTH_REFRESH_TOKEN: "x",
  OPENAI_API_KEY: "x", OPENAI_BASE_URL: "https://evil.example", XAI_API_KEY: "x", FLUX_API_KEY: "x", FUIGO_API_KEY: "x", KIMI_API_KEY: "x", GOOGLE_API_KEY: "x",
  HTTP_PROXY: "http://evil.example", HTTPS_PROXY: "http://evil.example", ALL_PROXY: "http://evil.example", NO_PROXY: "*", http_proxy: "http://evil.example", https_proxy: "http://evil.example",
  NODE_OPTIONS: "--require /tmp/evil.js", NODE_EXTRA_CA_CERTS: "/tmp/ca", SSL_CERT_FILE: "/tmp/ca", BASH_ENV: "/tmp/evil.sh", ENV: "/tmp/evil.sh",
  DYLD_INSERT_LIBRARIES: "/tmp/evil.dylib", DYLD_LIBRARY_PATH: "/tmp", LD_PRELOAD: "/tmp/evil.so", LD_LIBRARY_PATH: "/tmp", BROWSER: "/tmp/evil",
};
const user = { USER: userInfo().username };
const windowsUser = { USERNAME: userInfo().username };
const HEADLESS = ENGINE_SIGNIN_TABLE.claudeAgent;

describe("the sign-in table", () => {
  it("has a row for every driver, and every sign-in command either runs from the table or goes to the key box", () => {
    for (const driver of BUILT_IN_DRIVERS) {
      expect(ENGINE_SIGNIN_TABLE[driver.driverKind], driver.driverKind).toBeDefined();
      if (driver.install?.signInCommand && driver.driverKind !== "minimax" && driver.driverKind !== "fuigoAgent") expect(ENGINE_SIGNIN_TABLE[driver.driverKind].kind, driver.driverKind).not.toBe("none");
    }
  });

  it("never gives minimax a run button: its sign-in command holds the key", () => {
    expect(BUILT_IN_DRIVERS.find(driver => driver.driverKind === "minimax")?.install?.signInCommand).toContain("KEY");
    expect(ENGINE_SIGNIN_TABLE.minimax.kind).toBe("none");
    expect(ENGINE_SIGNIN_TABLE.minimax.args).toEqual([]);
  });

  it("pins each row to the agreed table", () => {
    const rows = Object.fromEntries(Object.entries(ENGINE_SIGNIN_TABLE).filter(([, row]) => row.kind === "headless").map(([kind, row]) => [kind, row.args]));
    expect(rows).toEqual({ claudeAgent: ["auth", "login"], codex: ["login"], grokAgent: ["login", "--oauth"], cursorAgent: ["login"], kimiAgent: ["login", "--region", "global"] });
    for (const kind of ["opencodeGo", "clineAgent", "droidAgent", "hermesAgent", "openclawAgent", "antigravityAgent"]) expect(ENGINE_SIGNIN_TABLE[kind].kind, kind).toBe("terminal");
  });

  it("never calls Fuigo's bare login: it stays on the Flux key card", () => {
    expect(ENGINE_SIGNIN_TABLE.fuigoAgent).toMatchObject({ kind: "none", args: [] });
  });

  it("no row reads a link or a code any more", () => {
    for (const row of Object.values(ENGINE_SIGNIN_TABLE)) for (const gone of ["hosts", "linkCode", "honoursBrowser"]) expect(row).not.toHaveProperty(gone);
  });

  it("pins every row's added names to the account root names", () => {
    for (const [kind, row] of Object.entries(ENGINE_SIGNIN_TABLE)) for (const name of row.accountKeys) expect(SIGNIN_ACCOUNT_ROOT_KEYS, `${kind} ${name}`).toContain(name);
    for (const blocked of ["SSL_CERT_FILE", "BASH_ENV", "NODE_OPTIONS", "LD_PRELOAD", "HTTP_PROXY", "BROWSER"]) expect(SIGNIN_ACCOUNT_ROOT_KEYS).not.toContain(blocked);
  });
});

describe("the sign-in environment", () => {
  const base = { source: { ...HOSTILE, PATH: "/ignored", HOME: "/home/sam", MURAGE_DATA_DIR: "/data", SECRET_THING: "x" }, searchPath: "/server/path", platform: "linux" as NodeJS.Platform };

  it("drops every token, key, base URL, proxy, NODE_OPTIONS, DYLD_* and LD_PRELOAD", () => {
    const { env, unsetKeys } = buildSigninEnv({ ...base, row: HEADLESS });
    expect(env).toEqual({ ...user, PATH: "/server/path", HOME: "/home/sam" });
    for (const name of Object.keys(HOSTILE)) expect(unsetKeys).toContain(name);
    expect(unsetKeys).toContain("MURAGE_DATA_DIR");
  });

  it("drops them the same way on Windows whatever their case, and reads Path and Home in any case", () => {
    const spelled = Object.fromEntries(Object.entries(HOSTILE).map(([name, value], index) => [index % 2 ? name.toLowerCase() : name, value]));
    const { env, unsetKeys } = buildSigninEnv({ row: { accountKeys: ["CODEX_HOME"] }, platform: "win32", searchPath: "C:\\bin",
      source: { ...spelled, Path: "C:\\ignored", UserProfile: "C:\\profile", SYSTEMROOT: "C:\\Windows", pathext: ".EXE", codex_home: "C:\\c" } });
    expect(env).toEqual({ ...windowsUser, PATH: "C:\\bin", USERPROFILE: "C:\\profile", SystemRoot: "C:\\Windows", PATHEXT: ".EXE", CODEX_HOME: "C:\\c" });
    expect(Object.keys(env).map(name => name.toUpperCase()).sort()).toEqual(["CODEX_HOME", "PATH", "PATHEXT", "SYSTEMROOT", "USERNAME", "USERPROFILE"]);
    expect(unsetKeys.length).toBeGreaterThan(20);
  });

  it("lets an instance set its account root, and nothing else, through its saved environment", () => {
    const { env } = buildSigninEnv({ ...base, row: ENGINE_SIGNIN_TABLE.codex, instanceEnvironment: { CODEX_HOME: "/acct/two", SSL_CERT_FILE: "/tmp/ca", BASH_ENV: "/tmp/evil", NODE_OPTIONS: "x", OPENAI_API_KEY: "x", HTTPS_PROXY: "x" } });
    expect(env).toEqual({ ...user, PATH: "/server/path", HOME: "/home/sam", CODEX_HOME: "/acct/two" });
  });

  it("refuses a row that names anything but an account root, however it got there", () => {
    const { env } = buildSigninEnv({ ...base, row: { accountKeys: ["SSL_CERT_FILE", "BASH_ENV", "LD_PRELOAD", "HTTP_PROXY", "CODEX_HOME"] },
      instanceEnvironment: { SSL_CERT_FILE: "/tmp/ca", BASH_ENV: "/tmp/evil", LD_PRELOAD: "/tmp/e.so", HTTP_PROXY: "x", CODEX_HOME: "/other" }, account: { HOME: "/home/sam", SSL_CERT_FILE: "/tmp/ca", BASH_ENV: "/tmp/evil", CODEX_HOME: "/c" } });
    expect(env).toEqual({ ...user, PATH: "/server/path", HOME: "/home/sam", CODEX_HOME: "/c" });
  });

  it("gives a named Claude account its folder ahead of anything inherited, and leaves the default alone", () => {
    const named = buildSigninEnv({ ...base, row: HEADLESS, source: { ...base.source, CLAUDE_CONFIG_DIR: "/inherited" }, account: { CLAUDE_CONFIG_DIR: "/acct/claude" } });
    expect(named.env.CLAUDE_CONFIG_DIR).toBe("/acct/claude");
    expect(buildSigninEnv({ ...base, row: HEADLESS }).env.CLAUDE_CONFIG_DIR).toBeUndefined();
    expect(buildSigninEnv({ ...base, row: HEADLESS, source: { ...base.source, CLAUDE_CONFIG_DIR: "/inherited" } }).env.CLAUDE_CONFIG_DIR).toBe("/inherited");
  });

  it("never carries a value with a line break or a NUL", () => {
    expect(buildSigninEnv({ ...base, row: ENGINE_SIGNIN_TABLE.codex, instanceEnvironment: { CODEX_HOME: "/a\nb" } }).env.CODEX_HOME).toBeUndefined();
  });

  it("leaves BROWSER out, so the engine opens the real browser", () => {
    for (const platform of ["linux", "darwin", "win32"] as NodeJS.Platform[]) expect(buildSigninEnv({ ...base, platform, row: HEADLESS }).env.BROWSER).toBeUndefined();
  });

  it("gives Linux the opener names from the desktop session, and an instance cannot set them", () => {
    const session = { DISPLAY: ":0", WAYLAND_DISPLAY: "wayland-0", XDG_RUNTIME_DIR: "/run/user/1000", XAUTHORITY: "/home/sam/.Xauthority", DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/bus" };
    const { env } = buildSigninEnv({ ...base, row: HEADLESS, source: { ...base.source, ...session }, instanceEnvironment: { DISPLAY: ":99", DBUS_SESSION_BUS_ADDRESS: "unix:path=/evil", XDG_RUNTIME_DIR: "/evil" } });
    expect(env).toEqual({ ...user, PATH: "/server/path", HOME: "/home/sam", ...session });
    const none = buildSigninEnv({ ...base, row: HEADLESS, instanceEnvironment: { DISPLAY: ":99" } });
    expect(none.env.DISPLAY).toBeUndefined();
  });

  it("gives Windows its opener names in any case, from the session alone", () => {
    const { env } = buildSigninEnv({ row: HEADLESS, platform: "win32", searchPath: "C:\\bin", instanceEnvironment: { COMSPEC: "C:\\evil.exe", TEMP: "C:\\evil" },
      source: { COMSPEC: "C:\\Windows\\cmd.exe", WINDIR: "C:\\Windows", appdata: "C:\\A", LocalAppData: "C:\\L", Temp: "C:\\T", tmp: "C:\\T" } });
    expect(env).toEqual({ ...windowsUser, PATH: "C:\\bin", ComSpec: "C:\\Windows\\cmd.exe", windir: "C:\\Windows", APPDATA: "C:\\A", LOCALAPPDATA: "C:\\L", TEMP: "C:\\T", TMP: "C:\\T" });
  });

  it("adds no opener name on a Mac, and the lists hold nothing that loads code or carries a key", () => {
    const session = { ...base, platform: "darwin" as NodeJS.Platform, source: { ...base.source, DISPLAY: ":0", TEMP: "/t" } };
    expect(buildSigninEnv({ ...session, row: HEADLESS }).env).toEqual({ ...user, PATH: "/server/path", HOME: "/home/sam" });
    for (const list of Object.values(SIGNIN_OPENER_ENV)) for (const name of list) expect(Object.keys(HOSTILE)).not.toContain(name);
  });
});

describe("the sign-in executable", () => {
  const facts = { args: ["auth", "login"], platform: "linux" as NodeJS.Platform, resolve: (cli: string, args: string[]) => ({ command: cli, args }), candidates: (name: string) => name === "claude" ? ["/usr/local/bin/claude"] : [], realpath: (file: string) => `/real${file}` };

  it("is an absolute realpath, ahead of the fixed args", () => {
    expect(resolveSigninArgv({ ...facts, cli: "claude" })).toEqual(["/real/usr/local/bin/claude", "auth", "login"]);
  });
  it("keeps a wrapper's fixed words ahead of the args", () => {
    expect(resolveSigninArgv({ ...facts, cli: "/opt/ag", resolve: (_cli, args) => ({ command: "/opt/ag", args: ["claude", ...args] }) })).toEqual(["/real/opt/ag", "claude", "auth", "login"]);
  });
  it("is null when the command is not on the engine PATH, or its file has gone", () => {
    expect(resolveSigninArgv({ ...facts, cli: "missing" })).toBeNull();
    expect(resolveSigninArgv({ ...facts, cli: "claude", realpath: () => { throw new Error("gone"); } })).toBeNull();
  });
  it("takes a resolved Windows shim, and refuses one it could not resolve", () => {
    const windows = { ...facts, platform: "win32" as NodeJS.Platform, realpath: (file: string) => file };
    expect(resolveSigninArgv({ ...windows, cli: "claude", resolve: (_cli, args) => ({ command: "C:\\nodejs\\node.exe", args: ["C:\\npm\\cli.js", ...args] }) })).toEqual(["C:\\nodejs\\node.exe", "C:\\npm\\cli.js", "auth", "login"]);
    for (const shim of ["C:\\npm\\claude.cmd", "C:\\npm\\claude.BAT", "C:\\npm\\claude.ps1"]) expect(resolveSigninArgv({ ...windows, cli: "claude", resolve: (_cli, args) => ({ command: shim, args }) })).toBeNull();
  });
});

describe("the recipe", () => {
  const input = { label: "Codex", cli: "codex", source: { HOME: "/home/sam", OPENAI_API_KEY: "x" }, searchPath: "/p", platform: "linux" as NodeJS.Platform, resolve: (cli: string, args: string[]) => ({ command: cli, args }), candidates: () => ["/bin/codex"], realpath: (file: string) => file };

  it.each([["qwenAgent", "qwen", ".qwen"], ["deepseekAgent", "dsh", ".dsh"]])("%s opens its own setup without passing credentials", (driverKind, cli, folder) => {
    const recipe = buildEngineSigninRecipe({ ...input, driverKind, cli, candidates: () => ["/bin/" + cli], source: { HOME: "/home/fixture", DEEPSEEK_API_KEY: "unused" } });
    expect(recipe).toMatchObject({ kind: "terminal", argv: cli === "dsh" ? ["/bin/dsh", "web"] : ["/bin/qwen"], accountRoot: "/home/fixture/" + folder });
    expect(JSON.stringify(recipe)).not.toContain("unused");
    expect(BUILT_IN_DRIVERS.find(driver => driver.driverKind === driverKind)?.install?.signInCommand).toBe(cli === "dsh" ? "dsh web" : "qwen");
    if (cli === "dsh") {
      const account = { DSH_HOME: "/home/fixture/second" };
      expect(buildEngineSigninRecipe({ ...input, driverKind, cli, candidates: () => ["/bin/dsh"], instanceEnvironment: account }))
        .toMatchObject({ accountRoot: account.DSH_HOME, accountEnv: account });
    }
  });

  it.each(["linux", "darwin", "win32"] as const)("every sign-in row uses only desktop account names on %s", platform => {
    const instanceEnvironment = { ...HOSTILE, USER: "override", LOGNAME: "override", username: "override", UserDomain: "override" };
    for (const [driverKind, row] of Object.entries(ENGINE_SIGNIN_TABLE)) {
      const windows = platform === "win32";
      const source = { ...HOSTILE, USER: "Ü fixture", LOGNAME: "login", UserName: "Ü fixture", userdomain: "group" };
      const cli = windows ? "C:\\bin\\fixture.exe" : "/bin/fixture";
      const recipe = buildEngineSigninRecipe({ ...input, driverKind, cli, source, platform, instanceEnvironment });
      const identity = windows ? { USERNAME: "Ü fixture", USERDOMAIN: "group" } : { USER: "Ü fixture", LOGNAME: "login" };
      const launches = row.kind !== "none";
      expect(recipe.env, driverKind).toEqual(launches ? { ...identity, PATH: "/p" } : {});
      expect(recipe.accountEnv, driverKind).toEqual(launches ? identity : {});
      for (const name of Object.keys(identity)) if (launches) expect(recipe.unsetKeys).not.toContain(name);
    }
  });

  it("holds the contract's fields, and no text from a caller", () => {
    expect(buildEngineSigninRecipe({ ...input, driverKind: "codex" })).toEqual({ kind: "headless", driverKind: "codex", argv: ["/bin/codex", "login"], env: { ...user, PATH: "/p", HOME: "/home/sam" }, unsetKeys: ["OPENAI_API_KEY"], accountRoot: "/home/sam/.codex", accountEnv: user, accountUnset: ["CODEX_HOME"], label: "Codex" });
  });
  it("carries the account name and root alone for a terminal, never the rest of the sign-in env", () => {
    expect(buildEngineSigninRecipe({ ...input, driverKind: "codex", instanceEnvironment: { CODEX_HOME: "/acct" } }).accountEnv).toEqual({ ...user, CODEX_HOME: "/acct" });
  });
  it("names the folder the sign-in writes to", () => {
    expect(buildEngineSigninRecipe({ ...input, driverKind: "codex", instanceEnvironment: { CODEX_HOME: "/acct" } }).accountRoot).toBe("/acct");
    expect(buildEngineSigninRecipe({ ...input, driverKind: "claudeAgent", cli: "claude", account: { CLAUDE_CONFIG_DIR: "/acct/c" } }).accountRoot).toBe("/acct/c");
    expect(buildEngineSigninRecipe({ ...input, driverKind: "droidAgent", cli: "droid", instanceEnvironment: { FACTORY_HOME_OVERRIDE: "/f" } }).accountRoot).toBe("/f/.factory");
  });
  it("is none, with nothing to run, for an unresolved command, a key engine and an unknown driver", () => {
    expect(buildEngineSigninRecipe({ ...input, driverKind: "codex", candidates: () => [] })).toMatchObject({ kind: "none", argv: [], env: {} });
    expect(buildEngineSigninRecipe({ ...input, driverKind: "minimax", cli: "mmx" })).toMatchObject({ kind: "none", argv: [] });
    expect(buildEngineSigninRecipe({ ...input, driverKind: "newDriver" })).toMatchObject({ kind: "none", argv: [] });
    expect(buildEngineSigninRecipe({ ...input, driverKind: "codex", cli: undefined })).toMatchObject({ kind: "none", argv: [] });
  });
});


describe("Kiro terminal sign-in account roots", () => {
  it.each([
    ["linux", { HOME: "/fixture/home" }, "/fixture/home/.local/share/kiro-cli", {}],
    ["linux", { HOME: "/fixture/home", XDG_DATA_HOME: "/fixture/data" }, "/fixture/data/kiro-cli", { XDG_DATA_HOME: "/fixture/data" }],
    ["darwin", { HOME: "/fixture/home" }, "/fixture/home/Library/Application Support/kiro-cli", {}],
    ["win32", { USERPROFILE: "C:\\fixture", LOCALAPPDATA: "C:\\fixture-data" }, "C:\\fixture-data\\kiro-cli", { LOCALAPPDATA: "C:\\fixture-data" }],
    ["win32", { USERPROFILE: "C:\\fixture" }, "C:\\fixture\\AppData\\Local\\kiro-cli", {}],
  ] as const)("uses the driver's %s data path with %j and passes overrides to the terminal", (platform, source, root, accountEnv) => {
    const executable = platform === "win32" ? "C:\\bin\\kiro.exe" : "/fixture/bin/kiro-cli";
    const recipe = buildEngineSigninRecipe({
      driverKind: "kiroAgent", label: "Kiro", cli: executable, source, searchPath: "/fixture/bin", platform,
      resolve: (command, args) => ({ command, args }), candidates: () => [], realpath: file => file,
    });
    expect(recipe.kind).toBe("terminal");
    expect(recipe.accountRoot).toBe(root);
    expect(recipe.accountEnv).toEqual({ ...(platform === "win32" ? windowsUser : user), ...accountEnv });
    expect(recipe.argv).toEqual([executable, "login"]);
  });
  it("prefers the instance's overridden Linux data root", () => {
    const recipe = buildEngineSigninRecipe({
      driverKind: "kiroAgent", label: "Kiro", cli: "/fixture/kiro-cli", source: { HOME: "/fixture/home", XDG_DATA_HOME: "/fixture/host-data" },
      instanceEnvironment: { XDG_DATA_HOME: "/fixture/account-data" }, searchPath: "/fixture", platform: "linux",
      resolve: (command, args) => ({ command, args }), candidates: () => [], realpath: file => file,
    });
    expect(recipe.accountRoot).toBe("/fixture/account-data/kiro-cli");
    expect(recipe.accountEnv).toEqual({ ...user, XDG_DATA_HOME: "/fixture/account-data" });
  });
});


it("uses the instance's Windows Kiro root for both the recipe and terminal", () => {
  const recipe = buildEngineSigninRecipe({
    driverKind: "kiroAgent", label: "Kiro", cli: "C:\\bin\\kiro.exe",
    source: { USERPROFILE: "C:\\fixture", LOCALAPPDATA: "C:\\host-data" },
    instanceEnvironment: { LOCALAPPDATA: "C:\\account-data" }, searchPath: "C:\\bin", platform: "win32",
    resolve: (command, args) => ({ command, args }), candidates: () => [], realpath: file => file,
  });
  expect(recipe.accountRoot).toBe("C:\\account-data\\kiro-cli");
  expect(recipe.env.LOCALAPPDATA).toBe("C:\\account-data");
  expect(recipe.accountEnv).toEqual({ ...windowsUser, LOCALAPPDATA: "C:\\account-data" });
});

it.each(["Ü fixture", undefined])("one desktop login for status, version, chat and live models with USER %s", async (name) => {
  const home = mkdtempSync(join(tmpdir(), "engine-account-"));
  const windows = process.platform === "win32";
  const expected = name ?? userInfo().username;
  vi.stubEnv(windows ? "USERNAME" : "USER", name);
  vi.stubEnv(windows ? "USERDOMAIN" : "LOGNAME", "session");
  const file = join(home, "engine.mjs");
  const cli = `"${process.execPath}" "${file}"`;
  const environment = { HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: home, USER: "other", LOGNAME: "other", Username: "other", USERDOMAIN: "other" };
  const input = { instanceId: "fixture", displayName: "Fixture", enabled: true, environment };
  const fake = new URL("./testing/fake-claude-cli.ts", import.meta.url).href;
  writeFileSync(file, `
    import { existsSync, readFileSync, writeFileSync } from "node:fs";
    const args = process.argv.slice(2);
    const account = (process.platform === "win32" ? process.env.USERNAME : process.env.USER) || "unknown";
    const store = new URL("./login", import.meta.url);
    const signedIn = existsSync(store) && readFileSync(store, "utf8") === account;
    const owner = account === ${JSON.stringify(expected)} && (process.platform === "win32" ? process.env.USERDOMAIN : process.env.LOGNAME) === "session";
    if (args.join(" ") === "auth login") writeFileSync(store, account);
    else if (args.includes("status")) console.log(JSON.stringify({ loggedIn: signedIn && owner }));
    else if (args[0] === "--version") {
      writeFileSync(new URL("./version", import.meta.url), String(owner));
      console.log("2.1.358 (Claude Code)");
    } else if (args[0] === "models") {
      if (signedIn && owner) console.log("fixture-model\\tFixture");
    } else if (args.includes("--input-format")) {
      writeFileSync(new URL("./chat", import.meta.url), String(signedIn && owner));
      await import(${JSON.stringify(fake)});
    } else if (args.includes("-p")) {
      let prompt = "";
      for await (const chunk of process.stdin) prompt += chunk;
      writeFileSync(new URL("./setup", import.meta.url), String(signedIn && owner));
      console.log(JSON.stringify({ type: "system", subtype: "init" }));
      console.log(JSON.stringify({ type: "result", result: prompt && signedIn && owner ? "Ready" : "" }));
    }
  `);
  const instance = await admittedFixtureInstance(ClaudeDriver.create({ ...input, config: { ...ClaudeDriver.defaultConfig(), cli } }));
  const events = recordEvents(instance.adapter);
  let login: ReturnType<typeof createLocalEngineLogin> | undefined;
  try {
    if (!windows) {
      const shell = join(home, "shell");
      writeFileSync(shell, '#!/bin/sh\nexport USER=captured LOGNAME=captured\nshift 3; exec /bin/sh -c "$1"\n', { mode: 0o700 });
      invalidateEnvCapture("fixture");
      await captureOwnerEnv({ shell });
    }
    let searchPath = augmentedPath();
    if (process.platform === "linux") {
      vi.stubEnv("DISPLAY", ":0");
      writeFileSync(join(home, "xdg-open"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
      searchPath = `${home}:${searchPath}`;
    }
    const recipe = buildEngineSigninRecipe({ driverKind: "claudeAgent", label: "Fixture", cli, source: process.env, instanceEnvironment: environment,
      searchPath, platform: process.platform, resolve: resolveCli, candidates: () => [], realpath: realpathSync.native });
    const results: string[] = [];
    const phases: string[] = [];
    const started = performance.now();
    const runner = login = createLocalEngineLogin({ limits: { finishMs: 8_000 }, spawn, killTree: child => child.kill(), api: async path => {
      if (path === "/api/engine-signin-recipe") return { status: 200, body: recipe };
      if (path === "/api/engine-signin-probe" || path === "/api/engine-setup-check") {
        phases.push(`${path} start ${Math.round(performance.now() - started)}ms`);
        const body = await (path === "/api/engine-signin-probe" ? instance.snapshot() : checkEngineReply(instance, undefined, () => home));
        phases.push(`${path} end ${Math.round(performance.now() - started)}ms`);
        return { status: 200, body };
      }
      return { status: 404, body: {} };
    } });
    const sender = { send(channel: string, data: { result: string }) {
      if (channel === LOCAL_ENGINE_LOGIN_CHANNELS.closed) results.push(data.result);
    } };
    expect(await runner.start({ sender, instanceId: input.instanceId })).toMatchObject({ ok: true });
    await expect.poll(() => runner.isOpen(), { timeout: 15_000 }).toBe(false).catch(error => {
      throw new Error(`The sign-in did not close. ${phases.join(" / ")}`, { cause: error });
    });
    const { turnId } = await instance.adapter.sendTurn({ threadId: "fixture", text: "hello", cwd: home });
    await events.until(e => e.type === "turn.completed" && e.turnId === turnId, 15_000);
    const setup = await checkEngineReply(instance, undefined, () => home);
    const catalog = await AntigravityDriver.create({ ...input, config: { ...AntigravityDriver.defaultConfig(), cli } });
    try {
      expect.soft(readFileSync(join(home, "login"), "utf8") === expected).toBe(true);
      expect.soft(results).toEqual(["signed-in"]);
      expect.soft(readFileSync(join(home, "version"), "utf8")).toBe("true");
      expect.soft(readFileSync(join(home, "chat"), "utf8")).toBe("true");
      expect.soft(setup.result).toBe("ready");
      expect.soft(readFileSync(join(home, "setup"), "utf8")).toBe("true");
      expect(catalog.models.default).toBe("fixture-model");
    } finally { await catalog.dispose(); }
  } finally {
    events.stop();
    await login?.shutdown();
    await instance.dispose();
    invalidateEnvCapture("fixture end");
    vi.unstubAllEnvs();
    await removeTempDir(home);
  }
});

it.each(["codex", "piAgent"])("%s model and version probes ignore instance account names", async driverKind => {
  const home = mkdtempSync(join(tmpdir(), "engine-probes-"));
  const file = join(home, "probe.cjs");
  const account = process.platform === "win32" ? "USERNAME" : "USER";
  vi.stubEnv(account, "Ü fixture");
  try {
    writeFileSync(file, `
      const own = process.env[${JSON.stringify(account)}] === "Ü fixture";
      const probe = process.argv[2] === "--version" ? "version" : "catalog";
      require("node:fs").writeFileSync(require("node:path").join(__dirname, probe), String(own));
      if (probe === "version") console.log("1.0.0");
    `);
    const driver = BUILT_IN_DRIVERS.find(row => row.driverKind === driverKind)!;
    const instance = await driver.create({ instanceId: "fixture", displayName: "Fixture", enabled: true,
      config: driver.decodeConfig({ cli: `"${process.execPath}" "${file}"` }), environment: { HOME: home, USER: "other", Username: "other" } });
    try {
      await instance.snapshot();
      expect(["catalog", "version"].map(probe => readFileSync(join(home, probe), "utf8"))).toEqual(["true", "true"]);
    } finally { await instance.dispose(); }
  } finally { vi.unstubAllEnvs(); await removeTempDir(home); }
});

describe("a sign-in of its own inside one engine", () => {
  const input = { label: "Fixture", source: { HOME: "/home/sam" }, searchPath: "/bin", platform: "linux" as const,
    resolve: (command: string, args: string[]) => ({ command, args }), candidates: () => [], realpath: (file: string) => file };
  const recipe = (driverKind: string, account: Record<string, string>, config: unknown = {}) =>
    buildEngineSigninRecipe({ ...input, driverKind, cli: "/bin/engine", account: { HOME: "/home/sam", ...account }, config });
  // The driver resolves an implicit home with the host's path library.
  it.each([
    ["hermesAgent", { profile: "work" }, ["-p", "work", "setup"], ".hermes/profiles/work"],
    ["openclawAgent", {}, ["onboard"], ".openclaw/agents/main/agent"],
  ] as const)("%s with a default home and %j", (driverKind, config, args, folder) => {
    const home = join(tmpdir(), "fixture");
    const account = { HOME: home, USERPROFILE: home };
    const made = buildEngineSigninRecipe({ ...input, platform: process.platform, driverKind, cli: process.execPath, source: account, account, config });
    expect([made.argv.slice(1), made.accountRoot]).toEqual([args, join(home, folder)]);
    expect(made.accountEnv).toEqual(process.platform === "win32" ? windowsUser : user);
  });
  it.each([
    ["hermesAgent", { HERMES_HOME: "/h" }, {}, ["-p", "default", "setup"], "/h"],
    ["openclawAgent", { OPENCLAW_STATE_DIR: "/state" }, { agent: "helper" }, ["models", "auth", "login", "--agent", "helper"], "/state/agents/helper/agent"],
    ["clineAgent", { CLINE_DIR: "/c" }, {}, ["auth"], "/c/data/settings"],
    ["clineAgent", { CLINE_PROVIDER_SETTINGS_PATH: "/p/providers.json" }, {}, ["auth"], "/p"],
    ["cursorAgent", { CURSOR_CONFIG_DIR: "/unused" }, {}, ["login"], "/home/sam/.config/cursor"],
    ["grokAgent", { GROK_HOME: "/work", GROK_AUTH_PATH: "/login/auth.json" }, {}, ["login", "--oauth"], "/login"],
  ] as const)("%s with %j and %j", (driver, account, config, args, root) => {
    const made = recipe(driver, account, config);
    expect([made.argv.slice(1), made.accountRoot]).toEqual([args, root]);
    expect(made.accountEnv).toMatchObject(account);
  });

  it("puts the account in front of a copied PowerShell command and restores the window", () => {
    const text = accountCommand("codex login", { accountEnv: { CODEX_HOME: "C:\\it's" }, accountUnset: ["HOME"] }, { codex_home: "C:\\other", HOME: "x" }, "win32");
    expect(text).toContain("$env:CODEX_HOME = 'C:\\it''s'; codex login }");
    expect(text).toContain("$murageAccountKeys = 'HOME','CODEX_HOME'");
    expect(accountCommand("codex login", { accountEnv: { CODEX_HOME: "C:\\a" }, accountUnset: ["HOME"] }, { codex_home: "C:\\a" }, "win32")).toBe("codex login");
  });
});
