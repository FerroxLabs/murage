// SPDX-License-Identifier: AGPL-3.0-or-later
//
// MCP-LINK T15: a server added by pasting a link, end to end, through the real
// harness and main's real sign-in code, against the fake remote MCP server and
// its fake authorization server (testing/fake-remote-mcp.ts).
//
// The harness runs as the desktop app runs it (testing/desktop-shell.ts):
// node server/index.ts with Electron's private parent port, MURAGE_MCP_SERVER_SECRETS
// at every start, and main's own MCP service (electron/mcp-signin/service.mjs,
// the T11 code main.mjs builds) over an in-memory credentials.bin. Electron
// itself is not started: nothing in the sign-in needs it beyond shell.openExternal
// and safeStorage, which the fake browser and the in-memory store stand in for.
//
// Steps (spec 8/T15):
//   1. inspect a link: needs-sign-in
//   2. sign in through main (DCR, PKCE, loopback) with the fake browser
//   3. Test ok
//   4. Turn on
//   5. Claude, Codex and ACP call the first tool through the proxy; Pi refuses
//      consuming mounts and completes a separate native turn.
//      MAIN RULING 1115-C4D2-FOUR retains Pi isolation and all four launch witnesses.
//   6. the access token expires mid-turn: refresh, and the call succeeds
//   +  a tool that needs more access: card, step-up sign-in asks for it, resume
//   +  a restart while a card waits: the token main hands over again resumes nothing
//   7. the refresh token is revoked: the chat card, sign in, the turn resumes
//   8. remove: revoke hit, secrets gone
// plus an API key run and a legacy SSE run, and the grep: no token of the fake
// anywhere under the run's temp directory, in the engines' launch env or argv.
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { withTurnSecrets } from "./testing/fixture-dump.ts";
import { removeTempDir } from "./testing/cleanup.ts";
import { startDesktopShell, PARENT_PORT_PRELUDE, type DesktopShell } from "./testing/desktop-shell.ts";
import { startFakeRemoteMcp, type FakeRemoteMcp } from "./testing/fake-remote-mcp.ts";
import { mcpSignInToolText } from "./mcp-signin-card.ts";
import { PiDriver } from "./drivers/pi.ts";
import * as procs from "./procs.ts";
import { bindFixtureAdapter } from "./testing/mcp-admission-fixture.ts";
import { fixtureBotFolder } from "./testing/bot-folder-fixture.ts";
import { recordEvents } from "./testing/events.ts";
import { customIntegrations } from "./custom-mcp-mounts.ts";
import { SPAWNED_PROXIES } from "./proxy-paths.ts";
import { ensureDirs } from "./config.ts";
import { raiseLevel } from "./testing/raise-level.ts";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const FAKES = {
  claude: join(SERVER_DIR, "testing", "fake-claude-cli.ts"),
  codex: join(SERVER_DIR, "testing", "fake-codex-app-server.ts"),
  acp: join(SERVER_DIR, "testing", "fake-acp-cli.ts"),
  pi: join(SERVER_DIR, "testing", "fake-pi-cli.ts"),
};
const ENGINES = [
  { engine: "claude", instanceId: "claude", model: "claude-sonnet-5" },
  { engine: "codex", instanceId: "codex", model: "gpt-fake-default" },
  { engine: "acp", instanceId: "acp", model: "fake-model" },
  { engine: "pi", instanceId: "pi", model: "ollama-cloud/glm-5.2" },
] as const;
const posixOnly = describe.skipIf(process.platform === "win32");

interface ToolLine {
  engine: string; server: string; tools: string[]; tool?: string; text: string; isError: boolean; prompt: string;
  launch: { argv: string[]; env: Record<string, string>; turnSecrets?: Record<string, string> }; engineArgv: string[];
  ownerLaunch?: { argv: string[]; env: Record<string, string> };
}

let home = "";
let toolLog = "";
let shell: DesktopShell;
let oauth: FakeRemoteMcp;
let keyed: FakeRemoteMcp;
let lax: FakeRemoteMcp;
let legacy: FakeRemoteMcp;
const API_KEY = "fake-key-e2e-5c1f0a9b7d3e";
const LEGACY_KEY = "fake-key-legacy-0e9d8c7b";
const LAX_KEY = "fake-key-lax-4b8e2d6a1c";
const bots = new Map<string, { id: string; threadId: string }>();
// MAIN RULING 1115-C4D2-FOUR: native Pi is an independent, real launch witness.
const nativeLaunches: Array<Pick<ToolLine, "engine" | "launch" | "engineArgv">> = [];

const toolLines = (): ToolLine[] => existsSync(toolLog) ? readFileSync(toolLog, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as ToolLine) : [];
const messages = async (threadId: string) => (await shell.desktop("GET", `/api/threads/${threadId}/messages?limit=200`)).body.messages as Array<Record<string, any>>;
const cards = async (threadId: string) => (await messages(threadId)).filter((message) => message.kind === "mcpSignIn");
const busy = async (botId: string) => Boolean(((await shell.desktop("GET", "/api/bots?messages=0")).body.bots as Array<{ id: string; busy?: boolean }>).find((bot) => bot.id === botId)?.busy);
const listing = async () => (await shell.desktop("GET", "/api/mcp/servers")).body.servers as Array<Record<string, any>>;

async function botFor(engine: string, instanceId: string, model: string) {
  const known = bots.get(engine);
  if (known) return known;
  const created = await shell.desktop("POST", "/api/bots", { name: `Link ${engine}`, modelSelection: { instanceId, model } });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  const bot = created.body.bot as { id: string; threadId: string };
  expect((await shell.desktop("PATCH", `/api/bots/${bot.id}`, { computer: "off" })).status).toBe(200);
  bots.set(engine, bot);
  return bot;
}

/** One owner turn; resolves the custom-tool line(s) it wrote once the bot is idle again. */
async function turn(bot: { id: string; threadId: string }, text: string, { lines = 1, timeout = 60_000 } = {}): Promise<ToolLine[]> {
  const before = toolLines().length;
  const sent = await shell.desktop("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text });
  expect(sent.status, JSON.stringify(sent.body)).toBe(202);
  await expect.poll(() => toolLines().length - before, { timeout }).toBeGreaterThanOrEqual(lines);
  await expect.poll(() => busy(bot.id), { timeout }).toBe(false);
  return toolLines().slice(before);
}

const lastBearer = (fake: FakeRemoteMcp, tool = "echo") => {
  const call = [...fake.requests].reverse().find((request) => request.method === "POST" && request.path === "/mcp" && request.body.includes(`"name":"${tool}"`));
  return /^Bearer (.+)$/.exec(String(call?.headers.authorization ?? ""))?.[1];
};

/** Every file under `dir`, as raw bytes in latin1 so a binary file is searched too. */
function everyFile(dir: string): Array<{ path: string; text: string }> {
  const out: Array<{ path: string; text: string }> = [];
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry);
    let stat;
    try { stat = statSync(path); } catch { continue; }
    if (stat.isDirectory()) out.push(...everyFile(path));
    else if (stat.isFile()) out.push({ path, text: readFileSync(path).toString("latin1") });
  }
  return out;
}

posixOnly("MCP-LINK T15: a link server end to end", () => {
  afterEach(() => {
    // A failed scenario must not change the next scenario's fake server.
    if (oauth) {
      oauth.options.refreshMode = "rotate";
      oauth.options.expireOnToolsList = false;
      oauth.options.requireScopeForTool = undefined;
    }
  });
  beforeAll(async () => {
    for (const cli of Object.values(FAKES)) chmodSync(cli, 0o755);
    home = mkdtempSync(join(tmpdir(), "murage-mcp-link-e2e-"));
    toolLog = join(home, "custom-tool.jsonl");
    mkdirSync(join(home, ".murage"), { recursive: true });
    // grok's ACP support needs a sign-in marker
    mkdirSync(join(home, ".grok"), { recursive: true });
    writeFileSync(join(home, ".grok", "auth.json"), "{}");
    const environment = { FAKE_CUSTOM_TOOL_SERVER: "comfy", FAKE_CUSTOM_TOOL_LOG: toolLog };
    writeFileSync(join(home, ".murage", "config.json"), JSON.stringify({
      engineDiscovery: "explicit",
      instances: {
        claude: { driver: "claudeAgent", environment, config: { cli: FAKES.claude } },
        codex: { driver: "codex", environment, config: { cli: FAKES.codex, fullAuto: true } },
        acp: { driver: "grokAgent", environment: { ...environment, FAKE_ACP_MCP_READY: "1", FAKE_ACP_MCP_READY_METHOD: "_x.ai/mcp_initialized" }, config: { cli: FAKES.acp, fullAuto: false } },
        pi: { driver: "piAgent", environment, config: { cli: FAKES.pi, fullAuto: false } },
      },
    }));
    // ComfyUI's shape (spec 2.4): a 401 naming the PRM and a scope; sign-in by DCR + PKCE.
    oauth = await startFakeRemoteMcp({ auth: "bearer", unauthorized: "comfy" });
    keyed = await startFakeRemoteMcp({ auth: "api-key", apiKey: API_KEY, apiKeyHeader: "x-api-key", unauthorized: "api-key-only", prm: false });
    legacy = await startFakeRemoteMcp({ auth: "api-key", apiKey: LEGACY_KEY, apiKeyHeader: "x-api-key", unauthorized: "api-key-only", prm: false, transport: "sse" });
    // Streamable HTTP that accepts a notification with 200 text/plain and labels its JSON answers text/plain:
    // Settings Test takes both, so a turn must too (1.0.20 owner report: Test passed, every turn sealed the mount).
    lax = await startFakeRemoteMcp({ auth: "api-key", apiKey: LAX_KEY, apiKeyHeader: "x-api-key", unauthorized: "api-key-only", prm: false, notificationAnswer: "200-text", answerContentType: "text/plain" });
    shell = await startDesktopShell({ home });
  }, 60_000);

  afterAll(async () => {
    await shell?.stop();
    await Promise.all([oauth?.close(), keyed?.close(), legacy?.close(), lax?.close()]);
    if (home) await removeTempDir(home);
  });

  it("1. a pasted link that asks for sign-in is needs-sign-in, and inspecting saves nothing", async () => {
    const inspected = await shell.desktop("POST", "/api/mcp/inspect", { input: oauth.mcpUrl, confirmLocal: "this-computer" });
    expect(inspected.status, JSON.stringify(inspected.body)).toBe(200);
    expect(inspected.body.drafts[0]).toMatchObject({ kind: "remote", probe: { ok: false, reason: "needs-sign-in" } });
    expect(await listing()).toEqual([]);
  });

  it("2. sign-in runs in main: DCR, PKCE, the fake browser, and main pushes only the access token", async () => {
    const created = await shell.desktop("POST", "/api/mcp/servers", { name: "comfy", url: oauth.mcpUrl, confirmLocal: "this-computer", auth: "oauth" });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect(await shell.service.signIn("comfy")).toEqual({ ok: true });
    expect(oauth.registrations).toHaveLength(1);
    expect(oauth.authorizeRequests[0]).toMatchObject({ code_challenge_method: "S256", resource: oauth.mcpUrl, scope: "comfy-mcp:tools:call" });
    const doc = (shell.credentials().mcpServerSecrets as Record<string, any>).comfy;
    expect(doc.oauth.accessToken).toBe(oauth.issuedAccessTokens().at(-1));
    expect(doc.oauth.refreshToken).toBe(oauth.issuedRefreshTokens().at(-1));
    expect((await listing()).find((entry) => entry.name === "comfy")).toMatchObject({ kind: "remote", auth: "oauth", status: "ready", enabled: false });
  });

  it("3 and 4. Test is ok with the pushed token, then the server is turned on", async () => {
    const tested = await shell.desktop("POST", "/api/mcp/servers/comfy/test", {});
    expect(tested.body).toMatchObject({ ok: true, tools: [{ name: "echo" }, { name: "sum" }] });
    const held = (shell.credentials().mcpServerSecrets as Record<string, any>).comfy.oauth.accessToken;
    expect(oauth.requests.filter((request) => request.method === "POST" && request.path === "/mcp").at(-1)?.headers.authorization).toBe(`Bearer ${held}`);
    expect((await shell.desktop("PATCH", "/api/mcp/servers/comfy", { enabled: true })).status).toBe(200);
  });

  for (const { engine, instanceId, model } of ENGINES) {
    it(`5. a ${engine} turn calls the first tool through the proxy`, async () => {
      const bot = await botFor(engine, instanceId, model);
      // MAIN RULING 1115-C4D2-FOUR: Pi must refuse mounted consumption before calling any tool.
      if (engine === "pi") {
        const before = toolLines().length;
        const callsBefore = oauth.toolCalls.length;
        // Hold the consuming premise at the driver boundary: dispatch recovery may
        // otherwise drop every integration and run a native last-resort turn.
        const custom = customIntegrations(JSON.parse(readFileSync(join(home, ".murage", "config.json"), "utf8")), {
          execPath: process.execPath, proxyPath: SPAWNED_PROXIES.remoteMcp, wipeProxyPath: SPAWNED_PROXIES.wipeMcp,
          harnessUrl: shell.base, token: () => "unlaunched",
        });
        expect(custom).toHaveProperty("comfy");
        ensureDirs();
        const driver = await PiDriver.create({ instanceId: "pi-native", displayName: "Pi native", enabled: true,
          environment: { HOME: home }, config: { cli: FAKES.pi, fullAuto: false } });
        bindFixtureAdapter(driver.adapter);
        const recorder = recordEvents(driver.adapter);
        const spawn = procs.spawnCli;
        const launchesBefore = nativeLaunches.length;
        const observed = vi.spyOn(procs, "spawnCli").mockImplementation((cli, args, options, ...rest) => {
          const child = spawn(cli, args, options, ...rest);
          if (cli === FAKES.pi && args.includes("--mode") && args.includes("rpc")) {
            nativeLaunches.push({ engine: "pi", launch: { argv: [cli, ...args], env: { ...options.env } as Record<string, string> }, engineArgv: [...args] });
          }
          return child;
        });
        try {
          const refused = await driver.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: bot.threadId, text: "use my comfy tools", model,
            integrations: { custom } }).then(() => undefined, (error: Error) => error);
          expect(refused).toBeInstanceOf(Error);
          expect(refused!.message).toBe("Murage keeps this bot's memory out of Pi's tools.");
          expect(recorder.events).toEqual([]);
          expect(nativeLaunches).toHaveLength(launchesBefore);
          expect(toolLines()).toHaveLength(before);
          expect(oauth.toolCalls).toHaveLength(callsBefore);

          // MAIN RULING 1115-C4D2-FOUR: a separate native Pi turn still launches and completes.
          await driver.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "pi-native", text: "hello", model });
          expect(await recorder.until(event => event.type === "turn.completed")).toMatchObject({ ok: true, stopReason: "end_turn" });
          expect(recorder.events).toContainEqual(expect.objectContaining({ type: "item.completed", itemType: "assistant_text", text: "Hello from pi" }));
          expect(nativeLaunches).toHaveLength(launchesBefore + 1);
          expect(nativeLaunches.at(-1)!.launch.env.MURAGE_MCP_CONFIG).toBeUndefined();
          expect(toolLines()).toHaveLength(before);
          expect(oauth.toolCalls).toHaveLength(callsBefore);
        } finally { recorder.stop(); await driver.dispose(); observed.mockRestore(); }
        return;
      }
      const [line] = await turn(bot, "use my comfy tools");
      expect(line).toMatchObject({ engine, server: "comfy", tools: ["echo", "sum"], tool: "echo", text: `hello from ${engine}`, isError: false });
      // the engine was handed the proxy, by name in argv, and a turn token: no link, no credential
      // MAIN RULING 2026-11-14 INT-CONFLICT-DEFAULT 8d27ebcf26 c542c40722: retain the real owned-I/O launcher and assert its exact underlying native shim, without an arbitrary argv-prefix exemption.
      const metered = /io-proxy-launcher\.(ts|js)$/.test(line!.launch.argv[1] ?? "");
      const shimArgv = metered ? [line!.launch.argv[0], ...line!.launch.argv.slice(2)] : line!.launch.argv;
      if (metered) expect(line!.launch.env).toMatchObject({ MURAGE_IO_PROXY_PORT: expect.stringMatching(/^\d+$/), MURAGE_IO_PROXY_KEY: expect.stringMatching(/^[0-9a-f-]{36}$/) });
      // MAIN RULING 2026-11-14 INT-CONFLICT-DEFAULT 8d27ebcf26 eb01447e7d: the native wire holds the shim; retain the exact proxy/token checks against the independently observed admitted server.
      expect(shimArgv[1]).toMatch(/cli-mount-shim\.(ts|js)$/);
      expect(line!.ownerLaunch!.argv[1]).toMatch(/remote-mcp-proxy\.(ts|js)$/);
      // MAIN RULING 2026-11-14 INT-CONFLICT-DEFAULT 8d27ebcf26 c542c40722: the same exact server arguments follow the metered shim.
      expect(shimArgv.slice(2)).toEqual(["--server", "comfy"]);
      // claude and codex carry it in the per-process credential file, the others in env
      // MAIN RULING 2026-11-14 INT-CONFLICT-DEFAULT 8d27ebcf26 eb01447e7d: the native wire no longer inlines this token; retain its original exact shape in admitted-server evidence.
      expect(line!.ownerLaunch!.env.MURAGE_MCP_TOKEN).toMatch(/^[a-f0-9]{48}$/);
      expect(line!.launch.env.MURAGE_MCP_TOKEN).toBeUndefined();
      expect(JSON.stringify(line!.launch)).not.toContain(oauth.mcpUrl);
      expect(oauth.toolCalls.at(-1)).toEqual({ name: "echo", arguments: { text: `hello from ${engine}` } });
      expect(lastBearer(oauth)).toBe((shell.credentials().mcpServerSecrets as Record<string, any>).comfy.oauth.accessToken);
    }, 90_000);
  }

  it("6. an access token that expired mid-turn is refreshed by main and the call succeeds", async () => {
    const before = (shell.credentials().mcpServerSecrets as Record<string, any>).comfy.oauth;
    // initialize and tools/list pass, then the token expires before the tool call
    oauth.options.expireOnToolsList = true;
    const [line] = await turn(bots.get("claude")!, "use comfy again");
    expect(line).toMatchObject({ text: "hello from claude", isError: false });
    expect(shell.privateMessages).toContainEqual({ type: "murage:mcp-token-rejected", name: "comfy" });
    expect(oauth.tokenRequests.at(-1)).toMatchObject({ grant_type: "refresh_token", refresh_token: before.refreshToken, resource: oauth.mcpUrl });
    const after = (shell.credentials().mcpServerSecrets as Record<string, any>).comfy.oauth;
    expect(after.accessToken).not.toBe(before.accessToken);
    expect(after.refreshToken).not.toBe(before.refreshToken);
    expect(lastBearer(oauth)).toBe(after.accessToken);
  }, 90_000);

  it("step-up: a tool refused for scope puts a card up, and the next sign-in asks for that scope and resumes", async () => {
    oauth.options.requireScopeForTool = { tool: "echo", scope: "tools:write" };
    const bot = bots.get("codex")!;
    const [refused] = await turn(bot, "use comfy with more access");
    expect(refused!.isError).toBe(true);
    const [card] = await cards(bot.threadId);
    expect(card!.mcpSignIn).toMatchObject({ name: "comfy", reason: "needs-more-access", scope: "tools:write", status: "required", botId: bot.id });
    // the engine read the end-the-turn sentence, never the scope or a token
    expect(refused!.text).toContain(mcpSignInToolText("comfy", "127.0.0.1"));
    // T13 -> T11: the sign-in target carries the scope, main asks for the union
    const target = await shell.commit("GET", "/api/mcp/servers/comfy/oauth-target");
    expect(target.body.scopeHint.split(" ")).toEqual(expect.arrayContaining(["comfy-mcp:tools:call", "tools:write"]));
    const linesBefore = toolLines().length;
    expect(await shell.service.signIn("comfy")).toEqual({ ok: true });
    expect(oauth.authorizeRequests.at(-1)!.scope.split(" ")).toEqual(expect.arrayContaining(["comfy-mcp:tools:call", "tools:write"]));
    await expect.poll(async () => (await cards(bot.threadId))[0]?.mcpSignIn.status, { timeout: 20_000 }).toBe("signed-in");
    await expect.poll(() => toolLines().length - linesBefore, { timeout: 60_000 }).toBeGreaterThanOrEqual(1);
    const after = toolLines().slice(linesBefore);
    expect(after[0]).toMatchObject({ engine: "codex", text: "hello from codex", isError: false });
    expect(after[0]!.prompt).toContain("signed in");
    await expect.poll(() => busy(bot.id), { timeout: 60_000 }).toBe(false);
    oauth.options.requireScopeForTool = undefined;
  }, 120_000);

  // SE18 (MAIN-RULING :21995 term 2): at No limits the relay answers "needs more access ... Press Sign in on its row and allow what it asks
  // for" and posts no card, so no waiting card carries the refused scope. The row's Sign in must still ask for it, or the owner signs in
  // again with what was already granted and the next call is refused the same way.
  it("SE18 step-up at No limits: no card is posted, and the row's sign-in target asks for the refused scope", async () => {
    oauth.options.requireScopeForTool = { tool: "echo", scope: "tools:files" };
    const created = await shell.desktop("POST", "/api/bots", { name: "Link codex no limits", modelSelection: { instanceId: "codex", model: ENGINES.find((e) => e.instanceId === "codex")!.model } });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const bot = created.body.bot as { id: string; threadId: string };
    expect((await shell.desktop("PATCH", `/api/bots/${bot.id}`, { computer: "off" })).status).toBe(200);
    const raised = await raiseLevel((method, path, body) => shell.desktop(method, path, body), bot.id, { noLimits: true, acknowledgeNoLimits: true });
    expect(raised.status, JSON.stringify(raised.body)).toBe(200);
    const [refused] = await turn(bot, "use comfy with more access");
    expect({ isError: refused!.isError, line: refused!.text.includes("comfy needs more access."), cards: (await cards(bot.threadId)).length }).toEqual({ isError: true, line: true, cards: 0 });
    const target = await shell.commit("GET", "/api/mcp/servers/comfy/oauth-target");
    expect(String(target.body.scopeHint ?? "").split(" "), JSON.stringify(target.body)).toContain("tools:files");
    // the row's Sign in (main's flow) asks the provider for it; once signed in again the carried scope goes
    expect(await shell.service.signIn("comfy")).toEqual({ ok: true });
    expect(oauth.authorizeRequests.at(-1)!.scope.split(" ")).toContain("tools:files");
    const after = await shell.commit("GET", "/api/mcp/servers/comfy/oauth-target");
    expect(String(after.body.scopeHint ?? "").split(" "), JSON.stringify(after.body)).not.toContain("tools:files");
    oauth.options.requireScopeForTool = undefined;
  }, 120_000);

  // SE18 (Astra pass 1 race): the owner signs in WHILE a No-limits call is out with the old token. The refusal that comes back belongs to the
  // old token: the carry is stamped with the token and time the call went out with, so a sign-in since then that grants the scope settles it.
  it("SE18 in-flight sign-in: a refusal for the old token, answered after a granting sign-in, is settled by that sign-in", async () => {
    const created = await shell.desktop("POST", "/api/bots", { name: "Link codex no limits inflight", modelSelection: { instanceId: "codex", model: ENGINES.find((e) => e.instanceId === "codex")!.model } });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const bot = created.body.bot as { id: string; threadId: string };
    expect((await shell.desktop("PATCH", `/api/bots/${bot.id}`, { computer: "off" })).status).toBe(200);
    expect((await raiseLevel((method, path, body) => shell.desktop(method, path, body), bot.id, { noLimits: true, acknowledgeNoLimits: true })).status).toBe(200);
    oauth.options.requireScopeForTool = { tool: "echo", scope: "tools:inflight" };
    expect((await turn(bot, "use comfy in flight"))[0]!.isError).toBe(true);
    const carried = await shell.commit("GET", "/api/mcp/servers/comfy/oauth-target");
    expect(String(carried.body.scopeHint ?? "").split(" "), JSON.stringify(carried.body)).toContain("tools:inflight");
    // the next call goes out with the old token and is held at the server until the owner has signed in (asking for the carried scope)
    let arrived!: () => void, release!: () => void;
    const atServer = new Promise<void>((resolve) => { arrived = resolve; });
    const released = new Promise<void>((resolve) => { release = resolve; });
    oauth.options.holdToolCall = () => { arrived(); return released; };
    const pending = turn(bot, "use comfy in flight again");
    await atServer;
    oauth.options.holdToolCall = undefined;
    expect(await shell.service.signIn("comfy")).toEqual({ ok: true });
    expect(oauth.authorizeRequests.at(-1)!.scope.split(" ")).toContain("tools:inflight");
    release();
    expect((await pending)[0]!.isError).toBe(true);
    const settled = await shell.commit("GET", "/api/mcp/servers/comfy/oauth-target");
    expect(String(settled.body.scopeHint ?? "").split(" "), JSON.stringify(settled.body)).not.toContain("tools:inflight");
    oauth.options.requireScopeForTool = undefined;
  }, 180_000);

  // SE18 (Astra r7 pass 2): a late answer for the OLD token (sent before the sign-in) lands after a refusal under the NEW token. It must
  // neither push the new refused scope out of the 20-scope carry nor stamp the carry with the old token, which would settle it.
  it("SE18 late old-token refusal: a refusal under the new token keeps its scope after an older answer lands", async () => {
    const wide = Array.from({ length: 20 }, (_, index) => `late:${String(index).padStart(2, "0")}`).join(" ");
    const noLimitsBot = async (label: string) => {
      const made = await shell.desktop("POST", "/api/bots", { name: label, modelSelection: { instanceId: "codex", model: ENGINES.find((e) => e.instanceId === "codex")!.model } });
      expect(made.status, JSON.stringify(made.body)).toBe(201);
      const bot = made.body.bot as { id: string; threadId: string };
      expect((await shell.desktop("PATCH", `/api/bots/${bot.id}`, { computer: "off" })).status).toBe(200);
      expect((await raiseLevel((method, path, body) => shell.desktop(method, path, body), bot.id, { noLimits: true, acknowledgeNoLimits: true })).status).toBe(200);
      return bot;
    };
    const early = await noLimitsBot("Link codex no limits late");
    const fresh = await noLimitsBot("Link codex no limits fresh");
    oauth.options.requireScopeForTool = { tool: "echo", scope: wide };
    expect((await turn(early, "use comfy wide"))[0]!.isError).toBe(true);
    // the next wide call goes out with the old token and is held; the owner signs in (granting the 20 carried scopes)
    let arrived!: () => void, release!: () => void;
    const atServer = new Promise<void>((resolve) => { arrived = resolve; });
    const released = new Promise<void>((resolve) => { release = resolve; });
    oauth.options.holdToolCall = () => { arrived(); return released; };
    const pending = turn(early, "use comfy wide again");
    await atServer;
    oauth.options.holdToolCall = undefined;
    expect(await shell.service.signIn("comfy")).toEqual({ ok: true });
    // under the new token a call is refused for one more scope; then the old answer lands
    oauth.options.requireScopeForTool = { tool: "echo", scope: "tools:late" };
    expect((await turn(fresh, "use comfy after the sign-in"))[0]!.isError).toBe(true);
    release();
    expect((await pending)[0]!.isError).toBe(true);
    const target = await shell.commit("GET", "/api/mcp/servers/comfy/oauth-target");
    expect(String(target.body.scopeHint ?? "").split(" "), JSON.stringify(target.body)).toContain("tools:late");
    oauth.options.requireScopeForTool = undefined;
  }, 180_000);

  // SE18 (Astra r7 pass 3): a call whose first attempt meets an expired token is retried with the token the owner signed in for. Its
  // refusal belongs to that retry: stamped with the first attempt's time it ranks behind a 20-scope refusal made since, and is cut.
  it("SE18 401 retry: a refusal of the retry with the new token keeps its scope ahead of a refusal made since the first attempt", async () => {
    const wide = Array.from({ length: 20 }, (_, index) => `retry:${String(index).padStart(2, "0")}`).join(" ");
    const noLimitsBot = async (label: string) => {
      const made = await shell.desktop("POST", "/api/bots", { name: label, modelSelection: { instanceId: "codex", model: ENGINES.find((e) => e.instanceId === "codex")!.model } });
      expect(made.status, JSON.stringify(made.body)).toBe(201);
      const bot = made.body.bot as { id: string; threadId: string };
      expect((await shell.desktop("PATCH", `/api/bots/${bot.id}`, { computer: "off" })).status).toBe(200);
      expect((await raiseLevel((method, path, body) => shell.desktop(method, path, body), bot.id, { noLimits: true, acknowledgeNoLimits: true })).status).toBe(200);
      return bot;
    };
    const first = await noLimitsBot("Link codex no limits retry");
    const other = await noLimitsBot("Link codex no limits since");
    // the token expires once the tools are listed, so the call's first attempt is answered 401, held at the server
    let arrived!: () => void, release!: () => void;
    const atServer = new Promise<void>((resolve) => { arrived = resolve; });
    const released = new Promise<void>((resolve) => { release = resolve; });
    oauth.options.expireOnToolsList = true;
    oauth.options.holdUnauthorizedToolCall = () => { arrived(); return released; };
    const pending = turn(first, "use comfy after the token expired");
    await atServer;
    oauth.options.holdUnauthorizedToolCall = undefined;
    // the owner signs in; under the new token another call is refused for 20 scopes
    expect(await shell.service.signIn("comfy")).toEqual({ ok: true });
    oauth.options.requireScopeForTool = { tool: "echo", scope: wide };
    expect((await turn(other, "use comfy wide since"))[0]!.isError).toBe(true);
    // the 401 lands; the retry goes out with the new token and is refused for one more scope
    oauth.options.requireScopeForTool = { tool: "echo", scope: "tools:retry" };
    release();
    const [answered] = await pending;
    expect(answered!.text.includes("comfy needs more access."), answered!.text).toBe(true);
    const target = await shell.commit("GET", "/api/mcp/servers/comfy/oauth-target");
    expect(String(target.body.scopeHint ?? "").split(" "), JSON.stringify(target.body)).toContain("tools:retry");
    oauth.options.requireScopeForTool = undefined;
  }, 180_000);

  // SE18 (Astra pass 2 on ceb2d24c21): the carry and the sign-in target keep at most 20 scopes, so the newest refused scope must come first
  // in both, or a refusal after a wide one (or beside a wide waiting card) is cut and the owner signs in without it.
  it("SE18 bounded union: after a 20-scope refusal, beside a 20-scope waiting card and a 20-scope server hint, the target still asks for the newest refused scope", async () => {
    const wide = (prefix: string) => Array.from({ length: 20 }, (_, index) => `${prefix}${String(index).padStart(2, "0")}`).join(" ");
    const created = await shell.desktop("POST", "/api/bots", { name: "Link codex no limits wide", modelSelection: { instanceId: "codex", model: ENGINES.find((e) => e.instanceId === "codex")!.model } });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const bot = created.body.bot as { id: string; threadId: string };
    expect((await shell.desktop("PATCH", `/api/bots/${bot.id}`, { computer: "off" })).status).toBe(200);
    expect((await raiseLevel((method, path, body) => shell.desktop(method, path, body), bot.id, { noLimits: true, acknowledgeNoLimits: true })).status).toBe(200);
    oauth.options.requireScopeForTool = { tool: "echo", scope: wide("wide:") };
    expect((await turn(bot, "use comfy with wide access"))[0]!.isError).toBe(true);
    oauth.options.requireScopeForTool = { tool: "echo", scope: "tools:newest" };
    expect((await turn(bot, "use comfy with the newest access"))[0]!.isError).toBe(true);
    const target = await shell.commit("GET", "/api/mcp/servers/comfy/oauth-target");
    expect(String(target.body.scopeHint ?? "").split(" "), JSON.stringify(target.body)).toContain("tools:newest");
    // a waiting card of a bot below No limits with 20 scopes of its own: the carried refusal still goes first at the target
    oauth.options.requireScopeForTool = { tool: "echo", scope: wide("card:") };
    const madeCardBot = await shell.desktop("POST", "/api/bots", { name: "Link codex wide card", modelSelection: { instanceId: "codex", model: ENGINES.find((e) => e.instanceId === "codex")!.model } });
    expect(madeCardBot.status, JSON.stringify(madeCardBot.body)).toBe(201);
    const cardBot = madeCardBot.body.bot as { id: string; threadId: string };
    expect((await shell.desktop("PATCH", `/api/bots/${cardBot.id}`, { computer: "off" })).status).toBe(200);
    expect((await turn(cardBot, "use comfy with card access"))[0]!.isError).toBe(true);
    expect((await cards(cardBot.threadId)).at(-1)!.mcpSignIn).toMatchObject({ reason: "needs-more-access", status: "required" });
    const beside = await shell.commit("GET", "/api/mcp/servers/comfy/oauth-target");
    expect(String(beside.body.scopeHint ?? "").split(" "), JSON.stringify(beside.body)).toContain("tools:newest");
    // and a server whose own 401 hint names 20 scopes: the refused scope still goes before it
    oauth.options.challengeScope = wide("hint:");
    const hinted = await shell.commit("GET", "/api/mcp/servers/comfy/oauth-target");
    oauth.options.challengeScope = undefined;
    expect(String(hinted.body.scopeHint ?? "").split(" "), JSON.stringify(hinted.body)).toContain("tools:newest");
    // close the card: with 20 carried scopes first, one sign-in cannot also grant its 20 (the existing 20-scope cap), and a later
    // case's sign-in must not resume this bot
    oauth.options.requireScopeForTool = undefined;
    const [wideCard] = (await cards(cardBot.threadId)).slice(-1);
    expect((await shell.desktop("POST", `/api/bots/${cardBot.id}/mcp-sign-in-cards/${wideCard!.id}/dismiss`, { threadId: cardBot.threadId })).status).toBe(200);
  }, 180_000);

  it("restart while a card waits: the token main hands over again at start-up resumes nothing; a new sign-in does", async () => {
    // MAIN RULING 1115-C4D2-FOUR: use admitted ACP in its own conversation, keeping later card scenarios independent.
    const bot = await botFor("restart-acp", "acp", "fake-model");
    // the authorization server is down, so main keeps the token it has; the relay gives up after its wait
    oauth.options.refreshMode = "unavailable";
    oauth.options.expireOnToolsList = true;
    const [ended] = await turn(bot, "use comfy while the sign-in server is down", { timeout: 90_000 });
    expect(ended!.isError).toBe(true);
    const [card] = await cards(bot.threadId);
    expect(card!.mcpSignIn).toMatchObject({ reason: "sign-in-ended", status: "required" });
    const stale = (shell.credentials().mcpServerSecrets as Record<string, any>).comfy.oauth;
    expect(stale.accessToken).toBeTruthy();
    expect(stale.signedInAt).toBeLessThan(card!.at);

    await shell.restart();
    // the boot env and the resume push both carried the stale token: still waiting
    expect((await cards(bot.threadId))[0]!.mcpSignIn.status).toBe("required");
    const early = await shell.desktop("POST", `/api/bots/${bot.id}/mcp-sign-in-cards/${card!.id}/resume`, { threadId: bot.threadId });
    expect(early.status).toBe(409);
    expect(await busy(bot.id)).toBe(false);

    oauth.options.refreshMode = "rotate";
    const linesBefore = toolLines().length;
    expect(await shell.service.signIn("comfy")).toEqual({ ok: true });
    await expect.poll(async () => (await cards(bot.threadId))[0]?.mcpSignIn.status, { timeout: 20_000 }).toBe("signed-in");
    await expect.poll(() => toolLines().length - linesBefore, { timeout: 60_000 }).toBeGreaterThanOrEqual(1);
    // MAIN RULING 1115-C4D2-FOUR: ACP owns this consuming call; native Pi was proved separately.
    expect(toolLines()[linesBefore]).toMatchObject({ engine: "acp", text: "hello from acp", isError: false });
    await expect.poll(() => busy(bot.id), { timeout: 60_000 }).toBe(false);
  }, 180_000);

  it("7. a revoked refresh token puts the sign-in card in the chat and the Inbox; signing in resumes the turn", async () => {
    // main's reactive refresh cool-down (30 s) from step 6 has passed: the restart run waited out the relay
    const bot = bots.get("acp")!;
    oauth.revokeRefreshTokens();
    oauth.expireAccessTokens();
    const [ended] = await turn(bot, "use comfy once more");
    expect(ended!.isError).toBe(true);
    expect(ended!.text).toContain(mcpSignInToolText("comfy", "127.0.0.1"));
    const [card] = await cards(bot.threadId);
    expect(card!.mcpSignIn).toMatchObject({ name: "comfy", reason: "sign-in-ended", status: "required" });
    // main cleared the dead tokens and kept the client
    const doc = (shell.credentials().mcpServerSecrets as Record<string, any>).comfy;
    expect(doc.oauth.accessToken).toBeUndefined();
    expect(doc.oauth.clientId).toBeTruthy();
    // the owner's Inbox owes it too
    const inbox = await shell.desktop("GET", "/api/inbox?view=connections");
    expect(inbox.body.items).toEqual(expect.arrayContaining([expect.objectContaining({ title: "Sign in to 127.0.0.1", status: "pending", dismissVia: "mcp-sign-in", link: expect.objectContaining({ messageId: card!.id }) })]));
    const linesBefore = toolLines().length;
    expect(await shell.service.signIn("comfy")).toEqual({ ok: true });
    await expect.poll(async () => (await cards(bot.threadId))[0]?.mcpSignIn.status, { timeout: 20_000 }).toBe("signed-in");
    await expect.poll(() => toolLines().length - linesBefore, { timeout: 60_000 }).toBeGreaterThanOrEqual(1);
    expect(toolLines()[linesBefore]).toMatchObject({ engine: "acp", text: "hello from acp", isError: false });
    expect(toolLines()[linesBefore]!.prompt).toContain("signed in");
    await expect.poll(() => busy(bot.id), { timeout: 60_000 }).toBe(false);
    expect((await shell.desktop("GET", "/api/inbox?view=connections")).body.items.some((item: { link: { messageId: string } }) => item.link.messageId === card!.id)).toBe(false);
  }, 120_000);

  it("T11-1: a turn whose very first call (initialize) meets a rejected token while the sign-in server is down still gets the card", async () => {
    const bot = bots.get("claude")!;
    const cardsBefore = (await cards(bot.threadId)).length;
    // every token is dead and main cannot refresh: the relay's token wait has to end
    // before the proxy's 30 s initialize limit, or the card is dropped with the turn
    oauth.options.refreshMode = "unavailable";
    oauth.expireAccessTokens();
    const [ended] = await turn(bot, "use comfy while the sign-in server is down, first call", { timeout: 90_000 });
    expect(ended!.isError).toBe(true);
    expect(ended!.text).toContain(mcpSignInToolText("comfy", "127.0.0.1"));
    const all = await cards(bot.threadId);
    expect(all).toHaveLength(cardsBefore + 1);
    expect(all.at(-1)!.mcpSignIn).toMatchObject({ name: "comfy", reason: "sign-in-ended", status: "required", botId: bot.id });
    // leave the run as it was: the server is back, sign in, the turn resumes
    oauth.options.refreshMode = "rotate";
    const linesBefore = toolLines().length;
    expect(await shell.service.signIn("comfy")).toEqual({ ok: true });
    await expect.poll(async () => (await cards(bot.threadId)).at(-1)?.mcpSignIn.status, { timeout: 20_000 }).toBe("signed-in");
    await expect.poll(() => toolLines().length - linesBefore, { timeout: 60_000 }).toBeGreaterThanOrEqual(1);
    await expect.poll(() => busy(bot.id), { timeout: 60_000 }).toBe(false);
  }, 180_000);

  it("8. remove revokes first, then the entry and every secret are gone", async () => {
    const held = (shell.credentials().mcpServerSecrets as Record<string, any>).comfy.oauth;
    const removed = await shell.service.remove("comfy");
    expect(removed).toEqual({ ok: true, revoked: true, message: "Removed. Murage also signed you out of 127.0.0.1." });
    expect(oauth.revocationRequests.slice(-2).map((row) => row.token)).toEqual([held.refreshToken, held.accessToken]);
    expect((await listing()).some((entry) => entry.name === "comfy")).toBe(false);
    expect((shell.credentials().mcpServerSecrets as Record<string, unknown> | undefined)?.comfy).toBeUndefined();
    // the harness copy is gone too: a push for it now has no entry to land on
    expect((await shell.commit("PUT", "/api/mcp/servers/comfy/secrets", { origin: oauth.origin, oauth: { accessToken: "x" } })).status).toBe(404);
  });

  // SE18 (FABLE :22437 Medium): the scope a No limits call was refused for goes with the link, as its waiting cards do, so a new
  // server that takes the name never asks its provider for the old one.
  it("SE18 remove: a refused scope goes with the link, and a same-name re-add asks without it", async () => {
    const add = async () => {
      const created = await shell.desktop("POST", "/api/mcp/servers", { name: "comfy", url: oauth.mcpUrl, confirmLocal: "this-computer", auth: "oauth" });
      expect(created.status, JSON.stringify(created.body)).toBe(201);
    };
    await add();
    expect(await shell.service.signIn("comfy")).toEqual({ ok: true });
    expect((await shell.desktop("PATCH", "/api/mcp/servers/comfy", { enabled: true })).status).toBe(200);
    const made = await shell.desktop("POST", "/api/bots", { name: "Link codex no limits remove", modelSelection: { instanceId: "codex", model: ENGINES.find((e) => e.instanceId === "codex")!.model } });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    const bot = made.body.bot as { id: string; threadId: string };
    expect((await shell.desktop("PATCH", `/api/bots/${bot.id}`, { computer: "off" })).status).toBe(200);
    expect((await raiseLevel((method, path, body) => shell.desktop(method, path, body), bot.id, { noLimits: true, acknowledgeNoLimits: true })).status).toBe(200);
    oauth.options.requireScopeForTool = { tool: "echo", scope: "tools:gone" };
    const [refused] = await turn(bot, "use comfy before it is removed");
    oauth.options.requireScopeForTool = undefined;
    expect(refused!.text.includes("comfy needs more access."), refused!.text).toBe(true);
    const carried = await shell.commit("GET", "/api/mcp/servers/comfy/oauth-target");
    expect(String(carried.body.scopeHint ?? "").split(" "), JSON.stringify(carried.body)).toContain("tools:gone");
    expect((await shell.service.remove("comfy")).ok).toBe(true);
    await add();
    const readded = await shell.commit("GET", "/api/mcp/servers/comfy/oauth-target");
    expect(readded.status, JSON.stringify(readded.body)).toBe(200);
    expect(String(readded.body.scopeHint ?? "").split(" "), JSON.stringify(readded.body)).not.toContain("tools:gone");
    expect((await shell.service.remove("comfy")).ok).toBe(true);
  }, 120_000);

  // SE18 (Astra :22855): a call refused by the old link whose answer lands only after the link was removed and re-added under the
  // same name must not set the new link's carry.
  it("SE18 late refusal after remove + re-add: a refusal still in flight from the removed link never reaches the new link's sign-in", async () => {
    const add = async () => {
      const created = await shell.desktop("POST", "/api/mcp/servers", { name: "comfy", url: oauth.mcpUrl, confirmLocal: "this-computer", auth: "oauth" });
      expect(created.status, JSON.stringify(created.body)).toBe(201);
    };
    await add();
    expect(await shell.service.signIn("comfy")).toEqual({ ok: true });
    expect((await shell.desktop("PATCH", "/api/mcp/servers/comfy", { enabled: true })).status).toBe(200);
    const made = await shell.desktop("POST", "/api/bots", { name: "Link codex no limits late remove", modelSelection: { instanceId: "codex", model: ENGINES.find((e) => e.instanceId === "codex")!.model } });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    const bot = made.body.bot as { id: string; threadId: string };
    expect((await shell.desktop("PATCH", `/api/bots/${bot.id}`, { computer: "off" })).status).toBe(200);
    expect((await raiseLevel((method, path, body) => shell.desktop(method, path, body), bot.id, { noLimits: true, acknowledgeNoLimits: true })).status).toBe(200);
    // the old link refuses the call for one scope, and its answer is held at the server
    let arrived!: () => void, release!: () => void;
    const atServer = new Promise<void>((resolve) => { arrived = resolve; });
    const released = new Promise<void>((resolve) => { release = resolve; });
    oauth.options.requireScopeForTool = { tool: "echo", scope: "tools:stale" };
    oauth.options.holdToolCall = () => { arrived(); return released; };
    const pending = turn(bot, "use comfy while it is removed");
    await atServer;
    oauth.options.holdToolCall = undefined;
    oauth.options.requireScopeForTool = undefined;
    // the link is removed and re-added under the same name; only then does the old refusal land
    expect((await shell.service.remove("comfy")).ok).toBe(true);
    await add();
    release();
    const [refused] = await pending;
    expect(refused!.text.includes("comfy needs more access."), refused!.text).toBe(true);
    const readded = await shell.commit("GET", "/api/mcp/servers/comfy/oauth-target");
    expect(readded.status, JSON.stringify(readded.body)).toBe(200);
    expect(String(readded.body.scopeHint ?? "").split(" "), JSON.stringify(readded.body)).not.toContain("tools:stale");
    expect((await shell.service.remove("comfy")).ok).toBe(true);
  }, 120_000);

  it("SE18 the latest waiting card survives a full sign-in scope list from an earlier turn", async () => {
    expect((await shell.desktop("POST", "/api/mcp/servers", { name: "comfy", url: oauth.mcpUrl, confirmLocal: "this-computer", auth: "oauth" })).status).toBe(201);
    try {
      expect(await shell.service.signIn("comfy")).toEqual({ ok: true });
      expect((await shell.desktop("PATCH", "/api/mcp/servers/comfy", { enabled: true })).status).toBe(200);
      const bot = await botFor("codex", "codex", ENGINES[1].model);
      const before = (await cards(bot.threadId)).length;
      const scopes = Array.from({ length: 20 }, (_, i) => `read:${i}`);
      for (const scope of [scopes.join(" "), "tools:latest"]) {
        oauth.options.requireScopeForTool = { tool: "echo", scope };
        expect((await turn(bot, "use comfy with more access"))[0]!.isError).toBe(true);
      }
      const waiting = (await cards(bot.threadId)).slice(before);
      expect(waiting.map((card) => card.mcpSignIn.scope)).toEqual([scopes.join(" "), "tools:latest"]);
      const target = await shell.commit("GET", "/api/mcp/servers/comfy/oauth-target");
      expect(target.status).toBe(200);
      expect(target.body.scopeHint).toBe(["tools:latest", ...scopes.slice(0, 19)].join(" "));
    } finally {
      expect((await shell.service.remove("comfy")).ok).toBe(true);
    }
  }, 120_000);

  it("an API key run: the key goes renderer -> main -> harness, Test, Turn on, and a turn's call", async () => {
    expect((await shell.desktop("POST", "/api/mcp/inspect", { input: keyed.mcpUrl, confirmLocal: "this-computer" })).body.drafts[0].probe).toMatchObject({ ok: false, reason: "needs-key" });
    // a value in the body is refused: the desktop shell holds values
    expect((await shell.desktop("POST", "/api/mcp/servers", { name: "keyed", url: keyed.mcpUrl, confirmLocal: "this-computer", auth: "header", headers: { "x-api-key": API_KEY } })).status).toBe(400);
    expect((await shell.desktop("POST", "/api/mcp/servers", { name: "keyed", url: keyed.mcpUrl, confirmLocal: "this-computer", auth: "header", headers: { "x-api-key": true } })).status).toBe(201);
    expect(await shell.service.saveSecrets("keyed", { headers: { "x-api-key": API_KEY } })).toEqual({ ok: true });
    expect((await shell.desktop("POST", "/api/mcp/servers/keyed/test", {})).body).toMatchObject({ ok: true });
    expect((await shell.desktop("PATCH", "/api/mcp/servers/keyed", { enabled: true })).status).toBe(200);
    const [line] = await turn(bots.get("claude")!, "__custom_tool__:keyed");
    expect(line).toMatchObject({ engine: "claude", server: "keyed", text: "hello from claude", isError: false });
    expect(keyed.requests.filter((request) => request.method === "POST").at(-1)!.headers["x-api-key"]).toBe(API_KEY);
    expect(JSON.stringify(await listing())).not.toContain(API_KEY);
  }, 90_000);

  it("a server that passes Test with a 200 or 204 notification answer and text/plain JSON mounts in a claude turn", async () => {
    expect((await shell.desktop("POST", "/api/mcp/servers", { name: "lax", url: lax.mcpUrl, confirmLocal: "this-computer", auth: "header", headers: { "x-api-key": true } })).status).toBe(201);
    expect(await shell.service.saveSecrets("lax", { headers: { "x-api-key": LAX_KEY } })).toEqual({ ok: true });
    expect((await shell.desktop("POST", "/api/mcp/servers/lax/test", {})).body).toMatchObject({ ok: true, transport: "http" });
    expect((await shell.desktop("PATCH", "/api/mcp/servers/lax", { enabled: true })).status).toBe(200);
    for (const answer of ["200-text", "204"] as const) {
      lax.options.notificationAnswer = answer;
      const before = lax.toolCalls.length, sent = lax.requests.length;
      const [line] = await turn(bots.get("claude")!, "__custom_tool__:lax");
      expect(line, answer).toMatchObject({ engine: "claude", server: "lax", text: "hello from claude", isError: false });
      expect(lax.toolCalls.slice(before), answer).toEqual([{ name: "echo", arguments: { text: "hello from claude" } }]);
      // the notification really took the non-202 path upstream, and the key reached only the server
      expect(lax.requests.slice(sent).filter((request) => request.method === "POST" && request.body.includes('"notifications/initialized"')).length, answer).toBeGreaterThan(0);
      expect(lax.requests.filter((request) => request.method === "POST").at(-1)!.headers["x-api-key"]).toBe(LAX_KEY);
    }
    expect(JSON.stringify(await listing())).not.toContain(LAX_KEY);
  }, 120_000);

  // 1.0.21 cause6: on an owner's computer the server never connected in any turn (mount unavailable, transport-lost).
  // One call the server failed sealed the whole server for the turn; every fake answered every call well.
  it("cause6: a server that fails one call of a turn (a 500 to the notification) still mounts, lists and runs in that claude turn", async () => {
    lax.options.notificationAnswer = "500";
    try {
      const before = lax.toolCalls.length, sent = lax.requests.length;
      const [line] = await turn(bots.get("claude")!, "__custom_tool__:lax");
      expect(line).toMatchObject({ engine: "claude", server: "lax", tools: ["echo", "sum"], text: "hello from claude", isError: false });
      expect(lax.toolCalls.slice(before)).toEqual([{ name: "echo", arguments: { text: "hello from claude" } }]);
      // the failing call really went upstream in this turn, and nothing the server said in its error reached the engine
      expect(lax.requests.slice(sent).filter((request) => request.method === "POST" && request.body.includes('"notifications/initialized"')).length).toBeGreaterThan(0);
      expect(JSON.stringify(line)).not.toContain("UPSTREAM-ERROR-TEXT");
    } finally { lax.options.notificationAnswer = "200-text"; }
  }, 120_000);

  it("a legacy SSE run: Test falls back to HTTP+SSE, saves the transport, and a turn's call rides the stream", async () => {
    expect((await shell.desktop("POST", "/api/mcp/servers", { name: "legacy", url: legacy.mcpUrl, confirmLocal: "this-computer", auth: "header", headers: { "x-api-key": true } })).status).toBe(201);
    expect(await shell.service.saveSecrets("legacy", { headers: { "x-api-key": LEGACY_KEY } })).toEqual({ ok: true });
    expect((await shell.desktop("POST", "/api/mcp/servers/legacy/test", {})).body).toMatchObject({ ok: true, transport: "sse" });
    expect((await listing()).find((entry) => entry.name === "legacy")).toMatchObject({ transport: "sse" });
    expect((await shell.desktop("PATCH", "/api/mcp/servers/legacy", { enabled: true })).status).toBe(200);
    const [line] = await turn(bots.get("codex")!, "__custom_tool__:legacy");
    expect(line).toMatchObject({ engine: "codex", server: "legacy", text: "hello from codex", isError: false });
    expect(legacy.toolCalls.at(-1)).toEqual({ name: "echo", arguments: { text: "hello from codex" } });
    expect(legacy.requests.some((request) => request.method === "GET" && request.path === "/mcp")).toBe(true);
  }, 90_000);

  it("no token of the fakes is anywhere under the run's temp directory, nor in any engine's launch env or argv", async () => {
    const secrets = [...oauth.issuedAccessTokens(), ...oauth.issuedRefreshTokens(), API_KEY, LEGACY_KEY];
    expect(secrets.length).toBeGreaterThan(6);
    const files = everyFile(home);
    expect(files.some((file) => file.path === toolLog)).toBe(true);
    expect(files.some((file) => file.path.endsWith("config.json"))).toBe(true);
    const leaks = files.flatMap((file) => secrets.filter((secret) => file.text.includes(secret)).map((secret) => `${file.path}: ${secret.slice(0, 6)}…`));
    expect(leaks).toEqual([]);
    // MAIN RULING 1115-C4D2-FOUR: retain all four real engines and every credential-negative check.
    const lines = [...toolLines(), ...nativeLaunches];
    expect(nativeLaunches).toHaveLength(1);
    expect(new Set(lines.map((line) => line.engine))).toEqual(new Set(["claude", "codex", "acp", "pi"]));
    for (const line of lines) {
      const launch = JSON.stringify([line.launch, line.engineArgv]);
      for (const secret of secrets) expect(launch.includes(secret), `${line.engine} launch`).toBe(false);
    }
    for (const secret of secrets) expect(shell.stderr().includes(secret)).toBe(false);
    for (const line of shell.log) for (const secret of secrets) expect(line.includes(secret)).toBe(false);
  });
});


it("the desktop fixture parent port keeps independent listeners and removes only the requested one", () => {
  const script = `
    import assert from 'node:assert/strict';
    const port=process.parentPort,seen=[];
    const a=event=>seen.push('a:'+event.data),b=event=>seen.push('b:'+event.data);
    port.on('message',a);port.on('message',b);
    process.emit('message',1);
    assert.deepEqual(seen,['a:1','b:1']);
    port.removeListener('message',b);process.emit('message',2);
    assert.deepEqual(seen,['a:1','b:1','a:2']);
    const sent=[];process.send=message=>sent.push(message);port.postMessage({type:'fixture'});
    assert.deepEqual(sent,[{type:'fixture'}]);
  `;
  const result=spawnSync(process.execPath,["--import",PARENT_PORT_PRELUDE,"--input-type=module","-e",script],{encoding:"utf8",timeout:10_000});
  expect(result.error).toBeUndefined();
  expect(result.status,result.stderr).toBe(0);
});

it.each([true, false])("renewal retries only for a live turn (Stop=%s)", async stop => {
  const root = mkdtempSync(join(tmpdir(), "relay-stop-")), dump = join(root, "launch.json");
  mkdirSync(join(root, ".murage"));
  writeFileSync(join(root, ".murage", "config.json"), JSON.stringify({
    engineDiscovery: "explicit", instances: { claude: { driver: "claudeAgent", config: { cli: FAKES.claude },
      environment: { FAKE_CLAUDE_DUMP: dump, FAKE_CLAUDE_MODE: "hang" } } },
  }));
  const desktop = await startDesktopShell({ home: root });
  // Only the call under test should ask the desktop for renewal, never the engine's readiness probe.
  const peer = await startFakeRemoteMcp({ auth: "bearer", listsWithoutSignIn: true });
  const calls = () => peer.requests.filter(row => row.body.includes('"method":"tools/call"')).length;
  try {
    const path = "/api/mcp/servers/notes";
    expect((await desktop.desktop("POST", "/api/mcp/servers", { name: "notes", url: peer.mcpUrl, confirmLocal: "this-computer", auth: "oauth" })).status).toBe(201);
    expect((await desktop.desktop("PATCH", path, { enabled: true })).status).toBe(200);
    const renew = (accessToken: string) => desktop.commit("PUT", path + "/secrets", { origin: peer.origin, oauth: { signedInAt: 1, accessToken } });
    expect((await renew("expired")).status).toBe(200);
    const { bot } = (await desktop.desktop("POST", "/api/bots", { name: "Relay fixture", modelSelection: { instanceId: "claude", model: "claude-sonnet-5" } })).body;
    const chat = "/api/bots/" + bot.id;
    expect((await desktop.desktop("POST", chat + "/messages", { threadId: bot.threadId, text: "__fixture_hold_authority__" })).status).toBe(202);
    await expect.poll(() => existsSync(dump), { timeout: 15_000 }).toBe(true);
    const env = withTurnSecrets(JSON.parse(readFileSync(dump, "utf8"))).mcpConfig.mcpServers.notes.env;
    const pending = fetch(desktop.base + "/api/internal/mcp-remote/notes", {
      method: "POST", headers: { authorization: `Bearer ${env.MURAGE_MCP_TOKEN}`, "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "echo", arguments: {} } }),
    });
    await expect.poll(() => desktop.privateMessages.some(row => row.type === "murage:mcp-token-rejected" && row.name === "notes")).toBe(true);
    expect(calls()).toBe(1);
    if (stop) expect((await desktop.desktop("POST", chat + "/interrupt", { threadId: bot.threadId })).status).toBe(200);
    expect((await renew(peer.mintAccessToken())).status).toBe(200);
    const answer = await pending;
    expect(calls()).toBe(stop ? 1 : 2);
    expect(answer.ok).toBe(!stop);
  } finally { await desktop.stop(); await peer.close(); await removeTempDir(root); }
});
