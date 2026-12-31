// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The account an ordinary chat turn runs on, recorded from the child process itself. The `chat` column was measured on
// 1.0.27 and is a promise to people who are signed in: a change here moves somebody to another account or payer.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
// @ts-expect-error the desktop shell is plain JavaScript without declarations
import { macCommandFile, terminalEnv } from "../electron/engine-login-terminal.mjs";
import { BUILT_IN_DRIVERS } from "./drivers/builtIn.ts";
import { captureOwnerEnv, invalidateEnvCapture, resetPathCacheForTests } from "./env-path.ts";
import { accountCommand, buildEngineSigninRecipe } from "./engine-signin-recipe.ts";
import { startupCatalogPath, writeStartupModelCatalog } from "./startup-model-catalog.ts";
import { recordAdmittedEvents } from "./testing/admitted-events.ts";
import { fixtureBotFolder } from "./testing/bot-folder-fixture.ts";
import { removeTempDir } from "./testing/cleanup.ts";

// Windows is entered by the platform value only, around the step that settles the account; what a chat, a status check and a
// sign-in then do with it runs on this host as it is.
let platform: NodeJS.Platform = process.platform;
vi.mock("./engine-env.ts", async (importOriginal) => {
  const real = await importOriginal<typeof import("./engine-env.ts")>();
  return { ...real, chatAccountEnv: (...args: Parameters<typeof real.chatAccountEnv>) => {
    const saved = Object.getOwnPropertyDescriptor(process, "platform")!;
    Object.defineProperty(process, "platform", { ...saved, value: platform });
    try { return real.chatAccountEnv(...args); } finally { Object.defineProperty(process, "platform", saved); }
  } };
});

const base = realpathSync.native(mkdtempSync(join(tmpdir(), "chat-account-")));
afterAll(async () => { await removeTempDir(base); });

const engines = {
  claudeAgent: { folder: "CLAUDE_CONFIG_DIR", dir: ".claude", file: "auth.json", fake: "fake-claude-cli" },
  codex: { folder: "CODEX_HOME", dir: ".codex", file: "auth.json", fake: "fake-codex-app-server" },
  grokAgent: { folder: "GROK_HOME", dir: ".grok", file: "auth.json", loginFile: "GROK_AUTH_PATH", fake: "fake-acp-cli" },
  geminiAgent: { folder: "GEMINI_CLI_HOME", dir: "", file: ".gemini/oauth_creds.json", fake: "fake-acp-cli" },
  fuigoAgent: { folder: "FUIGO_HOME", dir: ".fuigo", file: "auth.json", loginFile: "FUIGO_AUTH_PATH", fake: "fake-acp-cli" },
  kimiAgent: { folder: "KIMI_CODE_HOME", dir: ".kimi-code", file: "credentials/kimi-code.json", fake: "fake-acp-cli" },
  copilotAgent: { folder: "COPILOT_HOME", dir: ".copilot", file: "config.json", fake: "fake-acp-cli" },
  cursorAgent: { folder: "CURSOR_CONFIG_DIR", dir: ".cursor", file: "cli-config.json", fake: "fake-acp-cli" },
  opencodeGo: { folder: "XDG_DATA_HOME", dir: ".local/share", file: "opencode/auth.json", fake: "fake-acp-cli" },
  clineAgent: { folder: "CLINE_DIR", dir: ".cline", file: "data/settings/providers.json", fake: "fake-acp-cli" },
  hermesAgent: { folder: "HERMES_HOME", dir: ".hermes", file: "auth.json", fake: "fake-acp-cli" },
  droidAgent: { folder: "FACTORY_HOME_OVERRIDE", dir: "", file: ".factory/auth.v2.file", fake: "fake-acp-cli" },
} as const;
type Engine = keyof typeof engines;
const stores = ["home", "desktop", "shell", "saved", "other"] as const;
type Store = typeof stores[number];

/** A value of `@name` is that store's folder, `@name/file` the login file in it, `~other` a second home with the engine's own default folder in it. */
type Layer = Record<string, string>;
interface Row { engine: Engine; name: string; desktop?: Layer; shell?: Layer; saved?: Layer; noLimits?: true; chat: Record<string, string | null> }
const folderCases = ["desktop only", "shell only", "both different", "saved instance", "empty selector", "another home in the shell", "another home and folder in the shell", "another home in the shell, desktop folder", "a saved home"] as const;
const folders = (engine: Engine, account: Record<typeof folderCases[number], Store>): Row[] => {
  const name = engines[engine].folder;
  return [
    { engine, name: "nothing set", chat: { login: "home" } },
    { engine, name: "desktop only", desktop: { [name]: "@desktop" }, chat: { login: account["desktop only"] } },
    { engine, name: "shell only", shell: { [name]: "@shell" }, chat: { login: account["shell only"] } },
    { engine, name: "both different", desktop: { [name]: "@desktop" }, shell: { [name]: "@shell" }, chat: { login: account["both different"] } },
    { engine, name: "saved instance", desktop: { [name]: "@desktop" }, shell: { [name]: "@shell" }, saved: { [name]: "@saved" }, chat: { login: account["saved instance"] } },
    { engine, name: "empty selector", desktop: { [name]: "@desktop" }, shell: { [name]: "@shell" }, saved: { [name]: "" }, chat: { login: account["empty selector"] } },
    { engine, name: "another home in the shell", shell: { HOME: "~other" }, chat: { login: account["another home in the shell"] } },
    { engine, name: "another home and folder in the shell", shell: { HOME: "~other", [name]: "@shell" }, chat: { login: account["another home and folder in the shell"] } },
    { engine, name: "another home in the shell, desktop folder", desktop: { [name]: "@desktop" }, shell: { HOME: "~other" }, chat: { login: account["another home in the shell, desktop folder"] } },
    { engine, name: "a saved home", saved: { HOME: "~other" }, chat: { login: account["a saved home"] } },
  ];
};
const beforeShell = { "desktop only": "desktop", "shell only": "home", "both different": "desktop", "saved instance": "saved", "empty selector": "home",
  "another home in the shell": "home", "another home and folder in the shell": "home", "another home in the shell, desktop folder": "desktop", "a saved home": "other" } as const;
const afterShell = { "desktop only": "desktop", "shell only": "shell", "both different": "shell", "saved instance": "saved", "empty selector": "home",
  "another home in the shell": "other", "another home and folder in the shell": "shell", "another home in the shell, desktop folder": "desktop", "a saved home": "other" } as const;
const folderRow = (row: Row) => ["nothing set", ...folderCases].includes(row.name);
const flux = (name: string) => ["sk", "flux", name].join("-");
const secure = "CLAUDE_SECURESTORAGE_CONFIG_DIR";
const rows: Row[] = [
  ...folders("claudeAgent", afterShell),
  { engine: "claudeAgent", name: "shell folder with the default secure store", shell: { CLAUDE_CONFIG_DIR: "@shell", [secure]: "" }, chat: { login: "shell", [secure]: "" } },
  { engine: "claudeAgent", name: "secure store from the shell", desktop: { [secure]: "@desktop" }, shell: { [secure]: "@shell" }, chat: { login: "home", [secure]: "shell" } },
  { engine: "claudeAgent", name: "saved empty secure store", shell: { [secure]: "@shell" }, saved: { [secure]: "" }, chat: { login: "home", [secure]: "" } },
  ...folders("codex", beforeShell),
  { engine: "codex", name: "relative folder in the shell", shell: { CODEX_HOME: "relative" }, chat: { login: "home" } },
  ...folders("grokAgent", beforeShell),
  { engine: "grokAgent", name: "login file from the shell", shell: { GROK_AUTH_PATH: "@shell/file" }, chat: { login: "shell" } },
  { engine: "grokAgent", name: "saved folder and a login file from the shell", shell: { GROK_AUTH_PATH: "@shell/file" }, saved: { GROK_HOME: "@saved" }, chat: { login: "shell" } },
  ...folders("geminiAgent", beforeShell),
  { engine: "geminiAgent", name: "key only in the shell", shell: { GEMINI_API_KEY: "shell" }, chat: { login: "home", GEMINI_API_KEY: "shell" } },
  { engine: "geminiAgent", name: "other key only in the shell", shell: { GOOGLE_API_KEY: "shell" }, chat: { login: "home", GOOGLE_API_KEY: "shell" } },
  { engine: "geminiAgent", name: "different keys", desktop: { GEMINI_API_KEY: "desktop" }, shell: { GEMINI_API_KEY: "shell" }, chat: { login: "home", GEMINI_API_KEY: "shell" } },
  { engine: "geminiAgent", name: "saved key", shell: { GEMINI_API_KEY: "shell" }, saved: { GEMINI_API_KEY: "saved" }, chat: { login: "home", GEMINI_API_KEY: "saved" } },
  { engine: "geminiAgent", name: "saved empty key", shell: { GEMINI_API_KEY: "shell" }, saved: { GEMINI_API_KEY: "" }, chat: { login: "home", GEMINI_API_KEY: "" } },
  ...folders("fuigoAgent", afterShell),
  { engine: "fuigoAgent", name: "login file from the shell", shell: { FUIGO_AUTH_PATH: "@shell/file" }, chat: { login: "shell" } },
  { engine: "fuigoAgent", name: "key only in the shell", shell: { FUIGO_API_KEY: flux("shell") }, chat: { login: "home", FUIGO_API_KEY: null } },
  { engine: "fuigoAgent", name: "different keys", desktop: { FUIGO_API_KEY: flux("desktop") }, shell: { FUIGO_API_KEY: flux("shell") }, chat: { login: "home", FUIGO_API_KEY: flux("desktop") } },
  // A turn with no limits runs on a private home that Murage fills from the folder it knew before the shell was read.
  ...folders("fuigoAgent", beforeShell).map(row => ({ ...row, name: `${row.name}, no limits`, noLimits: true as const })),
  { engine: "fuigoAgent", name: "login file from the shell, no limits", shell: { FUIGO_AUTH_PATH: "@shell/file" }, noLimits: true, chat: { login: "home" } },
  ...(["kimiAgent", "copilotAgent", "cursorAgent", "opencodeGo", "clineAgent", "hermesAgent"] as const).flatMap(engine => folders(engine, afterShell)),
  ...folders("droidAgent", beforeShell),
];
const windows = process.platform === "win32";
/** Windows has no login shell to merge, and an engine there looks in USERPROFILE: a saved HOME has rows of its own below. */
const rowsHere = rows.filter(row => !windows || !row.shell && row.name !== "a saved home" && !row.name.startsWith("a saved home,"));
const homeOf = (system: NodeJS.Platform) => system === "win32" ? "USERPROFILE" : "HOME";

let count = 0;
function fixture(row: Row, signedIn: readonly Store[] = stores, system: NodeJS.Platform = process.platform) {
  const { folder, dir, file, fake } = engines[row.engine];
  const root = join(base, String(++count)), seen = join(root, "chat.json");
  const home = join(root, "home");
  const place = (store: Store) => store === "home" ? join(home, dir) : store === "other" ? join(root, store, dir) : join(root, store);
  for (const store of stores) {
    const path = join(place(store), file);
    mkdirSync(join(path, ".."), { recursive: true });
    if (signedIn.includes(store)) writeFileSync(path, JSON.stringify({ version: 1, lastUsedProvider: "anthropic", providers: { anthropic: { settings: { provider: "anthropic", model: "fixture", apiKey: "fixture" } } }, access_token: "fixture", account: { key: "fixture" }, "https://accounts.x.ai/sign-in": { key: "fixture" }, store }));
  }
  const values = (layer: Layer = {}) => Object.fromEntries(Object.entries(layer).map(([name, value]) => {
    if (value === "~other") return [name, join(root, "other")];
    if (value === "~home") return [name, home];
    const [, store, login] = /^@(\w+)(\/file)?$/.exec(value) ?? [];
    return [name, !store ? value : login ? join(place(store as Store), file) : place(store as Store)];
  }));
  const names = Object.keys(row.chat).filter(name => name !== "login");
  const cli = join(root, "cli.mjs");
  writeFileSync(cli, `
    import { readFileSync, writeFileSync } from "node:fs";
    import { join, basename } from "node:path";
    const env = process.env, args = process.argv.slice(2);
    const read = path => { try { return JSON.parse(readFileSync(path, "utf8")).store; } catch { return null; } };
    const login = ${"loginFile" in engines[row.engine] ? `env[${JSON.stringify((engines[row.engine] as { loginFile: string }).loginFile)}] || ` : ""}join(env[${JSON.stringify(folder)}] || join(env.${homeOf(system)}, ${JSON.stringify(dir)}), ${JSON.stringify(file)});
    const report = { login: read(login) };
    for (const name of ${JSON.stringify(names)}) report[name] = env[name] === undefined ? null : env[name].startsWith(${JSON.stringify(root)}) ? basename(env[name]) : env[name];
    if (args.join(" ") === "login status") { console.log(report.login ? "Logged in using ChatGPT" : "Not logged in"); process.exit(report.login ? 0 : 1); }
    if (args.includes("auth") && args.includes("status")) { console.log(JSON.stringify({ loggedIn: !!report.login, authMethod: "claude.ai" })); process.exit(report.login ? 0 : 1); }
    if (!args.includes("--version") && !args.includes("models") && !(args.length === 1 && args[0] === "app-server")) writeFileSync(${JSON.stringify(seen)}, JSON.stringify(report));
    await import(${JSON.stringify(new URL("./testing/", import.meta.url).href)} + ${JSON.stringify(fake + ".ts")});
  `);
  const shell = join(root, "startup.sh");
  writeFileSync(shell, ["#!/bin/sh", ...Object.entries(values(row.shell)).map(([name, value]) => `export ${name}='${value}'`), 'exec /bin/sh -c "$4"', ""].join("\n"), { mode: 0o700 });
  return { root, home, place, seen, shell, cli, exported: values(row.shell), desktop: values(row.desktop), saved: values(row.saved) };
}

const ambient = ["CLAUDE_CONFIG_DIR", secure, "CODEX_HOME", "GROK_HOME", "GROK_AUTH_PATH", "GEMINI_CLI_HOME", "GEMINI_API_KEY", "GOOGLE_API_KEY", "FUIGO_HOME", "FUIGO_AUTH_PATH", "FUIGO_API_KEY",
  ...Object.values(engines).map(engine => engine.folder)];
beforeAll(() => { for (const name of ambient) vi.stubEnv(name, undefined); });
async function open(row: Row, place: ReturnType<typeof fixture>, capture: true | (() => Promise<unknown>) = true) {
  resetPathCacheForTests();
  invalidateEnvCapture("fixture");
  vi.stubEnv("HOME", windows ? undefined : place.home);
  if (windows) vi.stubEnv("USERPROFILE", place.home);
  for (const [name, value] of Object.entries(place.desktop)) vi.stubEnv(name, value);
  return create(row, place, capture);
}
async function create(row: Row, place: ReturnType<typeof fixture>, capture: true | (() => Promise<unknown>) = true) {
  if (capture !== true) void capture();
  else if (platform === "win32") await captureOwnerEnv();
  else expect((await captureOwnerEnv({ shell: place.shell })).capture).toBe("session");
  const driver = BUILT_IN_DRIVERS.find(candidate => candidate.driverKind === row.engine)!;
  return driver.create({ instanceId: "fixture", displayName: "Fixture", enabled: true,
    environment: { ...place.saved, FAKE_ACP_VERSION: row.engine === "hermesAgent" ? "Hermes Agent v0.21.3 (2026.9.14)" : "1.0.106", FAKE_CODEX_VERSION: "codex-cli 0.177.3", FAKE_CODEX_COMPLETE_BEFORE_SESSION: "1" },
    config: driver.decodeConfig({ cli: JSON.stringify(process.execPath) + " " + JSON.stringify(place.cli) }) });
}
afterEach(() => { vi.unstubAllEnvs(); for (const name of ambient) vi.stubEnv(name, undefined); invalidateEnvCapture("fixture"); resetPathCacheForTests(); });

async function chatAccount(instance: Awaited<ReturnType<typeof open>>, seen: string, noLimits?: true, noOutcome = false) {
  const recorder = recordAdmittedEvents(instance.adapter);
  try {
    rmSync(seen, { force: true });
    await instance.adapter.sendTurn({ threadId: "chat", text: "hello", cwd: fixtureBotFolder(), noLimits });
    const done = await recorder.until(event => event.type === "turn.completed");
    // Hermes ends this scripted turn at its tool guard, an engine without a login at its own check: both after the launch.
    if (!noOutcome) expect(done.type === "turn.completed" && done.ok, JSON.stringify(recorder.events.filter(event => event.type === "runtime.error"))).toBe(true);
    expect(existsSync(seen), "the engine was started").toBe(true);
    return JSON.parse(readFileSync(seen, "utf8"));
  } finally { recorder.stop(); }
}

describe("the account of a chat is the one 1.0.27 used", () => {
  it.each(rowsHere)("$engine, $name", async row => {
    const place = fixture(row), instance = await open(row, place);
    try { expect(await chatAccount(instance, place.seen, row.noLimits, row.engine === "hermesAgent")).toEqual(row.chat); } finally { await instance.dispose(); }
  }, 20_000);
});

/** The engines whose own check reads the login in a folder without a network answer. Copilot, Cursor and Hermes have no such check. */
const checked = rowsHere.filter(row => !row.noLimits && !["copilotAgent", "cursorAgent", "hermesAgent"].includes(row.engine)
  && !Object.keys(row.chat).some(name => name !== "login"));
describe("everything else follows the chat", () => {
  it.each(checked)("$engine, $name: checks only the chat's login, a Fuigo file is unverified", async row => {
    const instance = await open(row, fixture(row, [row.chat.login as Store]));
    try {
      const status = await instance.snapshot();
      if (row.engine === "fuigoAgent") {
        expect(status.authenticated).toBeUndefined();
        expect(status).toMatchObject({ state: "available", authUnverified: true });
      } else expect(status.authenticated).toBe(true);
    } finally { await instance.dispose(); }
  }, 20_000);

  it.each(checked)("$engine, $name: not signed in when only other logins exist", async row => {
    const instance = await open(row, fixture(row, stores.filter(store => store !== row.chat.login)));
    try { expect((await instance.snapshot()).authenticated).not.toBe(true); } finally { await instance.dispose(); }
  }, 20_000);

  it.each(rowsHere.filter(row => row.engine === "geminiAgent" && Object.keys(row.chat).length > 1))("$engine, $name: a key counts only when the chat gets it", async row => {
    const instance = await open(row, fixture(row, []));
    try { expect((await instance.snapshot()).authenticated).toBe(Object.entries(row.chat).some(([name, value]) => name !== "login" && !!value)); } finally { await instance.dispose(); }
  }, 20_000);

  it.skipIf(windows)("a key only in the shell does not sign Fuigo in", async () => {
    const row = rows.find(row => row.engine === "fuigoAgent" && row.name === "key only in the shell")!;
    const instance = await open(row, fixture(row, []));
    try { expect((await instance.snapshot()).authenticated).toBe(false); } finally { await instance.dispose(); }
  });

  const recipeOf = async (instance: Awaited<ReturnType<typeof open>>, saved: Record<string, string> = {}, config: unknown = {}) => buildEngineSigninRecipe({
    driverKind: instance.driverKind, label: "Fixture", cli: process.execPath, config, source: process.env, instanceEnvironment: saved,
    account: await instance.accountEnvironment!(), searchPath: process.env.PATH ?? "", platform: process.platform,
    resolve: (command, args) => ({ command, args }), candidates: () => [], realpath: path => path,
  });
  const asked = rowsHere.filter(row => !row.noLimits && !["geminiAgent", "fuigoAgent"].includes(row.engine));
  it.each(asked)("$engine, $name: sign-in, Terminal and the copied command reach the chat's account", async row => {
    const place = fixture(row), instance = await open(row, place);
    try {
      const recipe = await recipeOf(instance, place.saved);
      const { folder, dir, file } = engines[row.engine], loginFile = (engines[row.engine] as { loginFile?: string }).loginFile;
      const names = Object.keys(row.chat).filter(name => name !== "login");
      const seen = (env: Record<string, string | undefined>) => {
        const path = loginFile && env[loginFile] || join(env[folder] || join(env[homeOf(process.platform)]!, dir), file);
        const login = path.startsWith(place.home) ? "home" : path.slice(place.root.length + 1).split(/[\\/]/)[0];
        return { login, ...Object.fromEntries(names.map(name => [name, env[name] === undefined ? null : env[name] && basename(env[name])])) };
      };
      // The owner's own terminal: this process with what its start file exports.
      const owner = { ...process.env, ...place.exported } as Record<string, string>;
      expect(seen(recipe.env)).toEqual(row.chat);
      expect(seen(terminalEnv(recipe, owner))).toEqual(row.chat);
      if (windows) return; // the files below are run by a POSIX shell
      const print = `'${process.execPath}' -p 'JSON.stringify(process.env)'`;
      expect(seen(JSON.parse(execFileSync("/bin/sh", ["-c", accountCommand(print, recipe, owner)], { env: owner, encoding: "utf8" })))).toEqual(row.chat);
      const script = join(place.root, "open.command");
      writeFileSync(script, macCommandFile({ ...recipe, argv: [process.execPath, "-p", "JSON.stringify(process.env)"] }, join(place.root, "pid"))!, { mode: 0o700 });
      expect(seen(JSON.parse(execFileSync(script, { env: owner, encoding: "utf8" })))).toEqual(row.chat);
    } finally { await instance.dispose(); }
  }, 20_000);

  it.skipIf(windows)("an instance with a home of its own keeps that home in the Terminal and in the copied command", async () => {
    const row = rows.find(row => row.engine === "grokAgent" && row.name === "nothing set")!;
    const place = fixture(row), work = join(place.root, "work");
    place.saved.HOME = work;
    const instance = await open(row, place);
    try {
      const recipe = await recipeOf(instance, place.saved);
      expect([recipe.env.HOME, recipe.accountRoot, terminalEnv(recipe, process.env).HOME]).toEqual([work, join(work, ".grok"), work]);
      expect(execFileSync("/bin/sh", ["-c", accountCommand('echo "$HOME"', recipe, process.env)], { encoding: "utf8" }).trim()).toBe(work);
    } finally { await instance.dispose(); }
  });

  it("the Terminal drops a login the chat does not get", async () => {
    const row = rows.find(row => row.engine === "claudeAgent" && row.name === "nothing set")!;
    const instance = await open(row, fixture(row));
    try {
      const env = terminalEnv(await recipeOf(instance), { ...process.env, ANTHROPIC_API_KEY: "other", CLAUDE_CONFIG_DIR: "/other", HTTPS_PROXY: "proxy" });
      expect([env.ANTHROPIC_API_KEY, env.CLAUDE_CONFIG_DIR, env.HTTPS_PROXY]).toEqual([undefined, undefined, "proxy"]);
    } finally { await instance.dispose(); }
  });

  it("the plain command stays plain when the owner's terminal already reaches the account", async () => {
    const row = rows.find(row => row.engine === "codex" && row.name === "nothing set")!;
    const instance = await open(row, fixture(row));
    try { expect(accountCommand("codex login", await recipeOf(instance), process.env)).toBe("codex login"); } finally { await instance.dispose(); }
  });

  const listed = { claudeAgent: ["settings.json", JSON.stringify({ env: {}, model: "fixture-model", customModels: ["fixture-model"] })], grokAgent: ["config.toml", '[model.fixture-model]\nname = "Fixture"\n'] } as const;
  it.each(rowsHere.filter(row => row.engine in listed && folderRow(row)))("$engine, $name: the model list is the chat account's", async row => {
    const place = fixture(row), [name, text] = listed[row.engine as keyof typeof listed];
    const write = (store: Store) => writeFileSync(join(place.place(store), name), text);
    write(row.chat.login as Store);
    const instance = await open(row, place);
    try {
      expect(instance.models.options.some(option => option.id === "fixture-model")).toBe(true);
    } finally { await instance.dispose(); }
    const other = fixture(row);
    for (const store of stores) if (store !== row.chat.login) writeFileSync(join(other.place(store), name), text);
    const second = await open(row, other);
    try { expect(second.models.options.some(option => option.id === "fixture-model")).toBe(false); } finally { await second.dispose(); }
  }, 20_000);
});

describe.skipIf(process.platform === "win32")("a login shell that is slow or fails", () => {
  const row = (engine: Engine) => rows.find(row => row.engine === engine && row.name === "shell only")!;

  it("does not hold up loading, and the list is read again once the shell has answered", async () => {
    const place = fixture(row("claudeAgent"));
    writeFileSync(join(place.place("shell"), "settings.json"), JSON.stringify({ customModels: ["fixture-model"] }));
    const gate = join(place.root, "gate");
    writeFileSync(place.shell, readFileSync(place.shell, "utf8").replace("#!/bin/sh\n", `#!/bin/sh\nwhile [ ! -e '${gate}' ]; do sleep 0.05; done\n`));
    let read = false;
    const instance = await open(row("claudeAgent"), place, () => captureOwnerEnv({ shell: place.shell }).then(result => { read = true; return result; }));
    try {
      expect([read, instance.models.options.some(option => option.id === "fixture-model")]).toEqual([false, false]);
      writeFileSync(gate, "");
      await expect.poll(() => instance.models.options.some(option => option.id === "fixture-model"), { timeout: 5_000 }).toBe(true);
    } finally { writeFileSync(gate, ""); await instance.dispose(); }
  }, 20_000);

  it.each((["claudeAgent", "codex", "grokAgent", "geminiAgent", "fuigoAgent", "clineAgent"] as const).flatMap(engine => [[engine, ["shell"]], [engine, stores]] as const))("%s with a login in %j: a failed shell says neither signed in nor out, and is read again only on the next launch or Check again", async (engine, logins) => {
    const place = fixture(row(engine), logins);
    const calls = join(place.root, "calls"), working = readFileSync(place.shell, "utf8");
    writeFileSync(place.shell, `#!/bin/sh\necho x >> '${calls}'\nexit 1\n`);
    const instance = await open(row(engine), place, () => captureOwnerEnv({ shell: place.shell }).then(result => { expect(result.capture).toBe("fallback"); }));
    try {
      await instance.snapshot();
      const failed = await instance.snapshot();
      expect([failed.authenticated, failed.authUnverified, readFileSync(calls, "utf8").trim().split("\n").length]).toEqual([undefined, true, 1]);
      writeFileSync(place.shell, working);
      invalidateEnvCapture("check again");
      await captureOwnerEnv({ shell: place.shell });
      const again = logins === stores || row(engine).chat.login === "shell";
      const status = await instance.snapshot();
      expect(status.authenticated).toBe(engine === "fuigoAgent" ? undefined : again);
      if (engine === "fuigoAgent") expect(status.authUnverified).toBe(true);
    } finally { await instance.dispose(); }
  }, 20_000);

  it.each(["clineAgent", "opencodeGo"] as const)("%s: a chat is not refused as signed out while the shell is not read", async engine => {
    const place = fixture(row(engine), ["shell"]);
    writeFileSync(place.shell, "#!/bin/sh\nexit 1\n");
    const instance = await open(row(engine), place, () => captureOwnerEnv({ shell: place.shell }));
    try {
      await instance.snapshot();
      // The engine is started, and says itself what is missing.
      expect((await chatAccount(instance, place.seen, undefined, true)).login).toBeNull();
    } finally { await instance.dispose(); }
  }, 20_000);

  it.each(["grokAgent", "geminiAgent", "fuigoAgent", "droidAgent", "clineAgent", "opencodeGo"] as const)("%s: a login file that cannot be read says nothing about being signed out", async engine => {
    const row = rows.find(row => row.engine === engine && row.name === "nothing set")!;
    const place = fixture(row, []);
    const path = join(place.place("home"), engines[engine].file);
    symlinkSync(path, path); // a loop: neither there nor missing
    const instance = await open(row, place);
    try { expect(await instance.snapshot()).toMatchObject({ authUnverified: true }); } finally { await instance.dispose(); }
  });

  it.each([
    ["another issuer", JSON.stringify({ "https://login.example.test/": { key: "fixture" } })],
    ["an empty login beside another issuer's", JSON.stringify({ "https://accounts.x.ai/sign-in": {}, "https://login.example.test/": { key: "fixture" } })],
    ["no issuer", "{}"],
    ["no readable content", "not json"],
    ["a login with an empty key", JSON.stringify({ "https://accounts.x.ai/sign-in": { key: "", email: "fixture" } }), false],
    ["an empty object", JSON.stringify({ "https://auth.x.ai::fixture": {} }), false],
    ["no login", JSON.stringify({ "https://accounts.x.ai/sign-in": null }), false],
    ["a value that is no login", JSON.stringify({ "https://accounts.x.ai/sign-in": true }), false],
    ["a login", JSON.stringify({ "https://auth.x.ai::fixture": { key: "fixture" } }), true],
  ] as [string, string, boolean?][])("a Grok login file the owner names with %s is read as what it is", async (_name, text, answer) => {
    const row = rows.find(row => row.engine === "grokAgent" && row.name === "login file from the shell")!;
    const place = fixture(row);
    writeFileSync(join(place.place("shell"), "auth.json"), text);
    const instance = await open(row, place);
    try {
      const { authenticated, authUnverified } = await instance.snapshot();
      expect([authenticated, authUnverified]).toEqual([answer, answer === undefined ? true : undefined]);
    } finally { await instance.dispose(); }
  });
});

describe.skipIf(process.platform === "win32")("a model list kept from an earlier start", () => {
  const row = (name: string) => rows.find(row => row.engine === "copilotAgent" && row.name === name)!;
  const list = (id: string) => ({ default: id, options: [{ id, label: id }] });
  const offered = (instance: Awaited<ReturnType<typeof open>>) => instance.models.options.map(option => option.id);
  /** The list the CLI offers is the fake's own; each saved list below is told apart by the folder it was read with. */
  const start = async (place: ReturnType<typeof fixture>, name: string) => open(row(name), place);

  it("is shown again for the same account and never for another one", async () => {
    const place = fixture(row("shell only"));
    writeFileSync(place.cli, `process.env.FAKE_ACP_MODELS = "auto,kept-model";\n${readFileSync(place.cli, "utf8")}`);
    const first = await start(place, "shell only");
    const before = offered(first);
    try { await first.refreshModels!({ manual: true }); } finally { await first.dispose(); }
    const kept = offered(first);
    expect(kept).not.toEqual(before);
    const same = await start(place, "shell only");
    try { expect(offered(same)).toEqual(kept); } finally { await same.dispose(); }
    const script = readFileSync(place.shell, "utf8");
    writeFileSync(place.shell, script.replace(/COPILOT_HOME='[^']*'/, `COPILOT_HOME='${place.place("saved")}'`));
    const other = await start(place, "shell only");
    try { expect(offered(other)).toEqual(before); } finally { await other.dispose(); }
  }, 60_000);

  it("does not hold up loading while the login shell is slow, and is there once it has answered", async () => {
    const place = fixture(row("shell only")), gate = join(place.root, "gate");
    writeFileSync(place.cli, `process.env.FAKE_ACP_MODELS = "auto,kept-model";\n${readFileSync(place.cli, "utf8")}`);
    const first = await start(place, "shell only");
    try { await first.refreshModels!({ manual: true }); } finally { await first.dispose(); }
    const kept = offered(first);
    writeFileSync(place.shell, readFileSync(place.shell, "utf8").replace("#!/bin/sh\n", `#!/bin/sh\nwhile [ ! -e '${gate}' ]; do sleep 0.05; done\n`));
    let read = false;
    const second = await open(row("shell only"), place, () => captureOwnerEnv({ shell: place.shell }).then(result => { read = true; return result; }));
    try {
      expect([read, offered(second)]).toEqual([false, ["auto"]]);
      writeFileSync(gate, "");
      await expect.poll(() => offered(second), { timeout: 5_000 }).toEqual(kept);
    } finally { writeFileSync(gate, ""); await second.dispose(); }
  }, 60_000);

  it("is looked up again once a login shell that failed can be read", async () => {
    const place = fixture(row("shell only"));
    writeFileSync(place.cli, `process.env.FAKE_ACP_MODELS = "auto,kept-model";\n${readFileSync(place.cli, "utf8")}`);
    const first = await start(place, "shell only");
    try { await first.refreshModels!({ manual: true }); } finally { await first.dispose(); }
    const kept = offered(first), working = readFileSync(place.shell, "utf8");
    writeFileSync(place.shell, "#!/bin/sh\nexit 1\n");
    const second = await open(row("shell only"), place, () => captureOwnerEnv({ shell: place.shell }));
    try {
      await second.snapshot();
      expect(offered(second)).not.toEqual(kept);
      writeFileSync(place.shell, working);
      invalidateEnvCapture("check again");
      await captureOwnerEnv({ shell: place.shell });
      await second.snapshot();
      await expect.poll(() => offered(second), { timeout: 5_000 }).toEqual(kept);
    } finally { await second.dispose(); }
  }, 60_000);

  it.each([
    ["nothing set", {}], ["desktop only", {}], ["shell only", {}],
    ["the desktop and the shell name one folder now", { desktop: { COPILOT_HOME: "@shell" }, shell: { COPILOT_HOME: "@shell" } }],
  ] as [string, Partial<Row>][])("%s: a list 1.0.27 saved is never shown, the engine is asked once instead", async (name, layers) => {
    const here = { ...row(layers.shell ? "shell only" : name), ...layers };
    const place = fixture(here), asked = join(place.root, "asked"), answers = join(place.root, "answers");
    writeFileSync(place.cli, `import { appendFileSync, existsSync } from "node:fs";
      if (!process.argv.includes("--version")) { appendFileSync(${JSON.stringify(asked)}, "x"); if (!existsSync(${JSON.stringify(answers)})) process.exit(1); }
      process.env.FAKE_ACP_MODELS = "auto,kept-model";\n${readFileSync(place.cli, "utf8")}`);
    const environment = { ...place.saved, FAKE_ACP_VERSION: "1.0.106", FAKE_CODEX_VERSION: "codex-cli 0.177.3", FAKE_CODEX_COMPLETE_BEFORE_SESSION: "1" };
    const config = BUILT_IN_DRIVERS.find(candidate => candidate.driverKind === "copilotAgent")!.decodeConfig({ cli: JSON.stringify(process.execPath) + " " + JSON.stringify(place.cli) });
    const saved = startupCatalogPath(["fixture", config, environment]);
    writeStartupModelCatalog(saved, list("saved-by-1-0-27"));
    const times = () => existsSync(asked) ? readFileSync(asked, "utf8").length : 0;
    // No answer: the default is offered, and the next start asks again.
    const silent = await open(here, place);
    try {
      await expect.poll(times, { timeout: 5_000 }).toBeGreaterThan(0);
      expect(offered(silent)).toEqual(["auto"]);
    } finally { await silent.dispose(); }
    expect(existsSync(saved)).toBe(true);
    writeFileSync(answers, "");
    const instance = await open(here, place);
    try {
      expect(offered(instance)).toEqual(["auto"]);
      await expect.poll(() => offered(instance), { timeout: 5_000 }).toContain("kept-model");
      await expect.poll(() => existsSync(saved), { timeout: 5_000 }).toBe(false);
    } finally { await instance.dispose(); }
    // Later starts show this account's own list and do not start the engine; an older list left behind changes nothing.
    const before = times();
    writeStartupModelCatalog(saved, list("older"));
    const again = await open(here, place);
    try { expect(offered(again)).toContain("kept-model"); expect(offered(again)).not.toContain("older"); } finally { await again.dispose(); }
    expect([times(), existsSync(saved)]).toEqual([before, false]);
  }, 60_000);
});

/** `other` is the instance's own home. On Windows the desktop has no HOME, and the engines' own sign-in looks in USERPROFILE only. */
interface NamedRow { system: NodeJS.Platform; engine: Engine; name: string; noHome?: true; shell?: Layer; saved: Layer; login: Store; named?: true }
const namedRows: NamedRow[] = (windows ? ["win32" as const] : [process.platform, "win32" as const]).flatMap(system => (["codex", "grokAgent", "droidAgent", "copilotAgent"] as const).flatMap((engine): NamedRow[] => {
  const folder = engines[engine].folder;
  return [
    { system, engine, name: "a named folder that is also HOME's", saved: { HOME: "~other", [folder]: "@other" }, login: "other", named: true },
    { system, engine, name: "a named folder that is not HOME's", saved: { HOME: "~other", [folder]: "@saved" }, login: "saved", named: true },
    { system, engine, name: "a named folder that is the desktop's own", saved: { [folder]: "@home" }, login: "home", named: true },
    { system, engine, name: "no HOME, a named folder that is also USERPROFILE's", noHome: true, ...(system === "win32" ? {} : { shell: { HOME: "~home" } }), saved: { USERPROFILE: "~other", [folder]: "@other" }, login: "other", named: true },
    // Copilot takes its folder itself: from USERPROFILE on Windows.
    { system, engine, name: "nobody named one, a saved HOME", saved: { HOME: "~other" }, login: system === "win32" && engine === "copilotAgent" ? "home" : "other" },
    ...(system === "win32" ? [{ system, engine, name: "nobody named one, a saved USERPROFILE", saved: { USERPROFILE: "~other" } as Layer, login: "other" as const }] : []),
    { system, engine, name: "nobody named one", saved: {}, login: "home" },
  ];
}));
describe("a chat, its status, its sign-in and a later start use one folder", () => {
  afterEach(() => { platform = process.platform; });
  const start = async (row: NamedRow, place: ReturnType<typeof fixture>) => {
    platform = row.system;
    resetPathCacheForTests();
    invalidateEnvCapture("fixture");
    vi.stubEnv("HOME", row.system === "win32" || row.noHome ? undefined : place.home);
    vi.stubEnv("USERPROFILE", row.system === "win32" ? place.home : undefined);
    return create({ ...row, chat: {} }, place);
  };
  it.each(namedRows)("$system, $engine: $name", async row => {
    const { folder, dir, file } = engines[row.engine];
    const only = (stores: readonly Store[]) => fixture({ ...row, chat: {} }, stores, row.system);
    const place = only([row.login]);
    const value = place.saved[folder];
    for (const time of ["first start", "after an update"]) {
      const instance = await start(row, place);
      try {
        expect((await chatAccount(instance, place.seen)).login, time).toBe(row.login);
        if (row.engine !== "copilotAgent") expect((await instance.snapshot()).authenticated, time).toBe(true);
        const recipe = buildEngineSigninRecipe({
          driverKind: instance.driverKind, label: "Fixture", cli: process.execPath, config: {}, source: process.env, instanceEnvironment: place.saved,
          account: await instance.accountEnvironment!(), searchPath: process.env.PATH ?? "", platform: row.system,
          resolve: (command, args) => ({ command, args }), candidates: () => [], realpath: path => path,
        });
        const reached = (env: Record<string, string | undefined>) => join(env[folder] || join(env[homeOf(row.system)]!, dir), file);
        const wanted = join(place.place(row.login), file);
        expect([reached(recipe.env), reached(terminalEnv(recipe, process.env))], time).toEqual([wanted, wanted]);
        expect(wanted.replaceAll("\\", "/").startsWith(recipe.accountRoot.replaceAll("\\", "/")), `${time}: ${recipe.accountRoot}`).toBe(true);
        if (row.named) {
          expect([recipe.env[folder], recipe.accountEnv[folder], terminalEnv(recipe, process.env)[folder]], time).toEqual([value, value, value]);
          expect(accountCommand("sign-in", recipe, process.env, row.system), time).toContain(value);
        }
      } finally { await instance.dispose(); }
    }
    if (row.engine === "copilotAgent") return;
    const others = await start(row, only(stores.filter(store => store !== row.login)));
    try { expect((await others.snapshot()).authenticated).not.toBe(true); } finally { await others.dispose(); }
  }, 30_000);
});
