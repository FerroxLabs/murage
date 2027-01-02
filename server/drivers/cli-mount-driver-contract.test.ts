import { relayHoldReleased, resetToldDownServersForTests } from "./cli-mount-relay.ts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { ChildProcess } from "node:child_process";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { ClaudeDriver, observeClaudeWarmKeyForTests, resetClaudeMcpReadinessForTests } from "./claude.ts";
import { FuigoAgentDriver } from "./acp/fuigo.ts";
import { diffWarmKey, type WarmKey } from "./warm-key.ts";
import { CodexDriver } from "./codex.ts";
import { AntigravityDriver } from "./antigravity.ts";
import type { ProviderInstance, SendTurnInput } from "../contracts.ts";
import { bindFixtureAdapter, fixtureBoundTurn, fixtureMountTurn } from "../testing/mcp-admission-fixture.ts";
import { recordEvents, type EventRecorder } from "../testing/events.ts";
import { removeTempDir } from "../testing/cleanup.ts";
import { SPAWNED_PROXIES } from "../proxy-paths.ts";
import { EngineInputRevoked } from "./engine-input.ts";
import { createLedgerLease, LEDGER_REFUSAL_LINE } from "../ledger-refusal.ts";
import { consumingFixture } from "../testing/consuming-fixture.ts";
import * as procs from "../procs.ts";
import * as chatMcp from "./chat-mcp-client.ts";
import { gate } from "../testing/exec-check-spy.ts";
import { setWarmAcpReuseSource } from "./warm-acp-reuse-flag.ts";
import { setWarmS2rSource } from "./warm-s2r-flag.ts";
const relayApi = existsSync(new URL("./cli-mount-relay.ts", import.meta.url)) ? await import("./cli-mount-relay.ts") : undefined;

// Observe the actual spawn boundary, not a subsequent prompt-time dump. The
// fake CLI still speaks the engine protocol and the real relay owns children.
const observed = vi.hoisted(() => ({
  paths: [] as string[],
  spawns: [] as Array<{ pid?: number; files: Record<string, any> }>,
  threadStarts: [] as Array<Record<string, any>>,
}));
vi.mock("./turn-credentials.ts", async original => {
  const actual = await original<typeof import("./turn-credentials.ts")>();
  return { ...actual, createTurnCredentialStore: () => {
    const store = actual.createTurnCredentialStore();
    observed.paths.push(store.path);
    return store;
  } };
});
vi.mock("../procs.ts", async original => {
  const actual = await original<typeof import("../procs.ts")>();
  return { ...actual, spawnCli: (...args: Parameters<typeof actual.spawnCli>) => {
    const snapshot = () => Object.fromEntries(observed.paths.filter(existsSync)
      .map(path => [path, JSON.parse(readFileSync(path, "utf8"))]));
    const engine = /fake-(claude-cli|codex-app-server)\.ts$/.test(args[0]) && !args[1].includes("--version");
    const files = engine ? snapshot() : {};
    const child = actual.spawnCli(...args);
    if (engine) {
      observed.spawns.push({ pid: child.pid, files });
      const write = child.stdin.write.bind(child.stdin);
      vi.spyOn(child.stdin, "write").mockImplementation((...input: Parameters<typeof child.stdin.write>) => {
        if (String(input[0]).includes('"method":"thread/start"')) observed.threadStarts.push(snapshot());
        return write(...input);
      });
    }
    return child;
  } };
});

const source = (file: string) => readFileSync(new URL(file, import.meta.url), "utf8");
/** q1026-mountdown: an owner's MCP server behind the wipe proxy. It marks `received` when the engine sends initialize; "silent" never
 * answers, "answering" answers at once (one tool), "late" holds every answer until `release` exists, "crash" exits (code 7) instead. */
const ownerNotes = (received: string, mode: "silent" | "answering" | "late" | "crash", release = "") => ({ notes: { command: process.execPath,
  args: [SPAWNED_PROXIES.wipeMcp, "notes", JSON.stringify({ command: process.execPath, args: ["-e", `
    const fs = require("node:fs");
    const held = [];
    const answer = line => {
      const { id, method } = JSON.parse(line);
      if (id === undefined) return;
      const result = method === "tools/list" ? { tools: [{ name: "lookup", inputSchema: { type: "object", properties: {} } }] }
        : method === "tools/call" ? { content: [{ type: "text", text: "noted" }] }
        : { protocolVersion: "2024-11-05", capabilities: {}, serverInfo: { name: "notes", version: "1" } };
      console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));
    };
    require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
      if (JSON.parse(line).method === "initialize") fs.writeFileSync(process.argv[1], "1");
      if (process.argv[2] === "crash") process.exit(7);
      if (process.argv[2] === "silent") return;
      if (process.argv[2] === "late" && !fs.existsSync(process.argv[3])) held.push(line); else answer(line);
    });
    setInterval(() => { if (process.argv[3] && fs.existsSync(process.argv[3])) held.splice(0).forEach(answer); }, 25);`, received, mode, release] })], env: {} } });
const noticesOf = (recorder: EventRecorder, turnId: string) =>
  recorder.events.filter(event => event.type === "item.started" && event.itemType === "tool" && event.toolKind === "notice" && event.turnId === turnId);
describe.each(["claude", "codex"])("S1 %s launch contract", engine => {
  let scratch: string;
  let instance: ProviderInstance;
  let recorder: EventRecorder;
  const input = (): SendTurnInput => ({ threadId: `s1-${engine}`, text: "fixture", cwd: scratch, warmIdentity: { botId: `s1-${engine}`, audience: "owner" },
    integrations: { agents: { command: process.execPath, args: ["-e", "process.stdin.resume()"], env: { MURAGE_COMMS_TOKEN: "s1-secret", MURAGE_BOT_ID: `s1-${engine}` } } } });
  const run = async (extra: Partial<SendTurnInput> = {}) => {
    const sent = await instance.adapter.sendTurn({ ...input(), ...extra });
    const done = await recorder.until(event => event.type === "turn.completed" && event.turnId === sent.turnId);
    expect(done).toMatchObject({ ok: true });
    return JSON.parse(readFileSync(join(scratch, "dump.json"), "utf8"));
  };
  beforeEach(async () => {
    scratch = mkdtempSync(join(tmpdir(), "murage-s1-driver-"));
    observed.paths.length = 0; observed.spawns.length = 0; observed.threadStarts.length = 0;
    vi.stubEnv("CLAUDE_CONFIG_DIR", join(scratch, "claude"));
    vi.stubEnv("FAKE_CLAUDE_DUMP", join(scratch, "dump.json"));
    vi.stubEnv("FAKE_CLAUDE_DUMP_EACH_TURN", "1");
    // S2:29: this contract exercises the unsupported-build S1 cold path.
    vi.stubEnv("FAKE_CLAUDE_MCP_STATUS", "error");
    vi.stubEnv("FAKE_CODEX_DUMP", join(scratch, "dump.json"));
    vi.stubEnv("FAKE_CODEX_WARM", "1");
    vi.stubEnv("FAKE_CODEX_MODE", "resume");
    const cli = fileURLToPath(new URL(engine === "claude" ? "../testing/fake-claude-cli.ts" : "../testing/fake-codex-app-server.ts", import.meta.url));
    chmodSync(cli, 0o755);
    instance = await (engine === "claude" ? ClaudeDriver : CodexDriver).create({
      instanceId: `s1-${engine}`, displayName: "S1 fixture", enabled: true, environment: { FIELD_REPLAY_MAILBOX: scratch },
      config: (engine === "claude" ? { cli, permissionMode: "acceptEdits" } : { cli, fullAuto: false }) as never,
    });
    bindFixtureAdapter(instance.adapter); recorder = recordEvents(instance.adapter);
    // Catalog probes are not turns.
    observed.spawns.length = 0;
  });
  afterEach(async () => {
    resetToldDownServersForTests(); recorder?.stop(); await instance?.dispose();
    vi.unstubAllEnvs(); vi.restoreAllMocks();
    await removeTempDir(scratch);
  });
  it("T-NO-SPARE: mounted intent-prewarm and direct prewarm create no process or credentials", async () => {
    await run();
    const count = observed.spawns.length, files = observed.paths.length;
    expect(await instance.adapter.prewarm!(input().threadId)).toBe(false);
    await expect(instance.adapter.sendTurn({ ...input(), prewarm: true })).rejects.toThrow("MOUNTED_PREWARM_REFUSED");
    expect(observed.spawns).toHaveLength(count);
    expect(observed.paths).toHaveLength(files);
    await run({ resumeCursor: engine === "claude" ? "fake-session" : "codex-thread-1" });
    expect(observed.spawns).toHaveLength(count + 1);
  });
  it("T-S1-SINGLE-USE: mounted turns get distinct processes and dispose credentials at settle", async () => {
    const first = await run();
    expect(observed.spawns).toHaveLength(1);
    for (const path of observed.paths) expect(existsSync(path)).toBe(false);
    const second = await run({ resumeCursor: engine === "claude" ? "fake-session" : "codex-thread-1" });
    expect(second.pid).not.toBe(first.pid);
    expect(observed.spawns).toHaveLength(2);
    for (const path of observed.paths) expect(existsSync(path)).toBe(false);
  });
  it.each(engine === "claude" ? ["sign-in first", "Flux first"] : [])("T-FLUX-UP-FRONT: only a Flux launch marks Murage's own small servers, and a switch starts a new process (%s)", async order => {
    vi.stubEnv("FLUX_API_KEY", "sk-flux-fixture-only");
    const stub = { command: process.execPath, args: ["-e", "process.stdin.resume()"], env: {} };
    const integrations = { ...input().integrations, memory: stub, composio: stub, browser: stub, custom: { notes: stub } };
    const keys: WarmKey[] = [];
    observeClaudeWarmKeyForTests(key => { keys.push(key); });
    const launches: Record<string, { pid: number; mcpConfig: { mcpServers: Record<string, any> } }> = {};
    try {
      for (const route of order === "Flux first" ? ["flux", "signin"] : ["signin", "flux"])
        launches[route] = await run({ integrations, ...(route === "flux" ? { model: "flux-auto" } : {}), ...(keys.length ? { resumeCursor: "fake-session" } : {}) });
    } finally { observeClaudeWarmKeyForTests(null); }
    const { flux, signin } = launches;
    // the config a sign-in launch gets: the relay's own stanza for each server, with no key beyond these
    for (const [name, server] of Object.entries(signin!.mcpConfig.mcpServers))
      expect(Object.keys(server).sort(), name).toEqual(name === "muragebox" ? ["args", "command", "env", "timeout"] : ["args", "command", "env"]);
    const marked = Object.entries(flux!.mcpConfig.mcpServers).filter(([, server]) => server.alwaysLoad === true).map(([name]) => name).sort();
    expect(marked).toEqual(["murage-memory", "muragebox"]);
    // apart from the mark both routes get the same servers; env differs only in each launch's own ticket and paths
    const shape = (servers: Record<string, any>) => Object.fromEntries(Object.entries(servers).map(([name, { alwaysLoad: _mark, env, ...rest }]) => [name, { ...rest, env: Object.keys(env).sort() }]));
    expect(shape(flux!.mcpConfig.mcpServers)).toEqual(shape(signin!.mcpConfig.mcpServers));
    expect(Object.keys(signin!.mcpConfig.mcpServers).sort()).toEqual(["agents", "browser", "murage-memory", "murage_connectors", "muragebox", "notes"]);
    expect(keys).toHaveLength(2);
    expect(diffWarmKey(keys[0]!, keys[1]!)).not.toBeNull();
    // the route alone is enough: with the model equal in both, the base URL is a field that still differs
    const [one, two] = keys.map((key): WarmKey => ({ ...key, parts: { ...key.parts, model: "same" } }));
    expect(one!.parts.baseUrl).not.toBe(two!.parts.baseUrl);
    expect(diffWarmKey(one!, two!)).toBe("baseUrl");
    expect(flux!.pid).not.toBe(signin!.pid);
  });
  it.each(engine === "claude" ? [true, false] : [])("T-BROWSER-UP-FRONT: a turn that is about the browser offers its tools from the first request (%s)", async preloadBrowserTools => {
    const { mcpConfig } = await run({ preloadBrowserTools, integrations: { ...input().integrations, browser: { command: process.execPath, args: ["-e", "process.stdin.resume()"], env: {} } } });
    const marked = Object.entries(mcpConfig.mcpServers as Record<string, any>).filter(([, server]) => server.alwaysLoad === true).map(([name]) => name);
    expect(marked).toEqual(preloadBrowserTools ? ["browser"] : []);
  });
  it("T-S1-NO-ADOPTION: a mounted turn cannot take the process used by an unmounted draft", async () => {
    const first = await run({ draftOnly: true, integrations: {} });
    const second = await run({ resumeCursor: engine === "claude" ? "fake-session" : "codex-thread-1" });
    expect(second.pid).not.toBe(first.pid);
    expect(observed.spawns).toHaveLength(2);
    for (const path of observed.paths) expect(existsSync(path)).toBe(false);
  });
  // q1024-relayquar (MAIN: a held mount never blocks a turn): the relay has no refusing guard left to spy on; a draft and a mounted
  // send both run.
  it("T-S1-UNMOUNTED: relay quarantine does not change a mount-free draft", async () => {
    expect(relayApi?.relayHeld, "relay quarantine contract must exist").toBeTypeOf("function");
    await run({ draftOnly: true, integrations: {} });
    await expect(instance.adapter.sendTurn(input())).resolves.toMatchObject({ turnId: expect.any(String) });
  });
  it("R1 Stop retires mounted ingress without a memory refusal", async () => {
    const refused = vi.fn();
    vi.stubEnv(engine === "claude" ? "FAKE_CLAUDE_MODE" : "FAKE_CODEX_MODE", engine === "claude" ? "hang" : "tool-hold");
    const sent = await instance.adapter.sendTurn(fixtureMountTurn(input(), refused));
    await recorder.until(event => event.type === "session.started" && event.turnId === sent.turnId);
    if (engine === "claude") await expect.poll(() => existsSync(join(scratch, "dump.json"))).toBe(true);
    else await recorder.until(event => event.type === "item.started" && event.turnId === sent.turnId && event.itemId === "quiet-1");
    await instance.adapter.interruptTurn(input().threadId, sent.turnId);
    const done = await recorder.until(event => event.type === "turn.completed" && event.turnId === sent.turnId);
    expect(done).toMatchObject({ ok: true, stopReason: "cancelled" });
    expect(refused).not.toHaveBeenCalled();
  });
  it.each(engine === "claude" ? ["browser", "computer", "wipe", "non-owner"] : [])("T-MOUNT-FAILURE: %s", async kind => {
    vi.stubEnv("FAKE_CLAUDE_START_DELAY_MS", "700");
    const exits = { command: process.execPath, args: ["-e", "setTimeout(() => process.exit(7), 300)"], env: {} };
    const integrations = kind === "browser" || kind === "non-owner" ? { browser: exits } : kind === "computer" ?
      { localComputer: { command: join(scratch, "missing-computer"), args: [], env: {} } } :
      { custom: { notes: { command: process.execPath, args: [SPAWNED_PROXIES.wipeMcp, "notes",
        JSON.stringify({ command: process.execPath, args: ["-e", "process.stdin.resume()"] })], env: {} } } };
    if (kind === "wipe") {
      const launch = procs.spawnCli;
      vi.spyOn(procs, "spawnCli").mockImplementation((...args) => {
        const child = launch(...args);
        if (args[1][0] === SPAWNED_PROXIES.wipeMcp) setTimeout(() => child.kill("SIGKILL"), 300).unref();
        return child;
      });
    }
    const turn = input();
    const { threadId } = turn;
    if (kind === "non-owner") turn.warmIdentity = { ...turn.warmIdentity!, audience: "non-owner" };
    const sent = await instance.adapter.sendTurn({ ...turn, integrations });
    const done = await recorder.until(event => event.type === "turn.completed" && event.turnId === sent.turnId);
    const notices = recorder.events.filter(event => event.type === "item.started" && event.itemType === "tool" && event.toolKind === "notice");
    const dump = join(scratch, "dump.json");
    // MAIN 11:08Z allows transport loss on both audiences and drops tools whose wipe wrapper died.
    const name = kind === "wipe" ? "notes (the connection to it was lost)" : kind === "non-owner" ? "browser" : kind;
    expect(done).toMatchObject({ ok: true });
    expect(existsSync(dump)).toBe(true);
    expect(notices).toEqual([expect.objectContaining({ threadId, title: `Murage couldn't use the ${name} for this reply.` })]);
  }, 15_000);
  it.each(engine === "claude" ? ["browser", "computer"] : [])("T-MOUNT-PROXY-TERMINAL: %s backend failure", async kind => {
    const replyGate = join(scratch, "allow-reply");
    const dump = join(scratch, "dump.json");
    vi.stubEnv("FAKE_CLAUDE_MODE", "slow");
    vi.stubEnv("FAKE_CLAUDE_REPLY_GATE", replyGate);
    resetClaudeMcpReadinessForTests();
    const warning = vi.spyOn(console, "warn");
    const requests: string[] = [];
    const endpoint = createServer((req, res) => {
      requests.push(req.url!);
      res.writeHead(503).end();
    });
    await new Promise<void>(resolve => endpoint.listen(0, "127.0.0.1", resolve));
    const url = `http://127.0.0.1:${(endpoint.address() as AddressInfo).port}`;
    const stopEndpoint = () => new Promise<void>((resolve, reject) => endpoint.close(error => error ? reject(error) : resolve()));
    if (kind === "computer") await stopEndpoint();
    try {
      const turn = input();
      const mount = { command: process.execPath, args: [kind === "browser" ? SPAWNED_PROXIES.unifiedBrowser : SPAWNED_PROXIES.hostComputer],
        env: { MURAGE_CONTROL_URL: url, MURAGE_CONTROL_TOKEN: "fixture-control", MURAGE_BOT_ID: turn.warmIdentity!.botId, MURAGE_THREAD_ID: turn.threadId } };
      const sent = await instance.adapter.sendTurn({ ...turn, integrations: kind === "browser" ? { browser: mount } : { localComputer: mount } });
      await expect.poll(() => existsSync(dump), { timeout: 5_000 }).toBe(true);
      const { pid } = JSON.parse(readFileSync(dump, "utf8")) as { pid: number };
      const request = join(scratch, "proxy-request.pending");
      writeFileSync(request, JSON.stringify({ id: "backend", server: kind, name: "unused", args: {} }));
      renameSync(request, join(scratch, `${pid}-request.json`));
      await expect.poll(() => warning.mock.calls.some(([line]) => {
        const message = String(line);
        return message.includes(`mount="${kind}" cause=ipc`) || message.includes("seals the relay type=turn-release-terminal");
      }), { timeout: 6_000 }).toBe(true);
      if (kind === "browser") expect(requests).toEqual([expect.stringContaining("/api/internal/unified-browser?")]);
      writeFileSync(replyGate, "1");
      expect(await recorder.until(event => event.type === "turn.completed" && event.turnId === sent.turnId)).toMatchObject({ ok: true });
      expect(recorder.events.filter(event => event.type === "item.started" && event.itemType === "tool" && event.toolKind === "notice"))
        .toEqual([expect.objectContaining({ title: `Murage couldn't use the ${kind} for this reply.` })]);
    } finally { if (endpoint.listening) await stopEndpoint(); }
  }, 15_000);
  it.each(engine === "claude" ? ["silent", "initialized"] : [])("T-MOUNT-DOWNSTREAM: %s owner server", async mode => {
    const replyGate = join(scratch, "allow-reply");
    const exitGate = join(scratch, "exit-server");
    const listing = join(scratch, "listed");
    const received = join(scratch, "received");
    resetClaudeMcpReadinessForTests();
    vi.stubEnv("FAKE_CLAUDE_MCP_STATUS", "");
    vi.stubEnv("FAKE_CLAUDE_MODE", "slow");
    vi.stubEnv("FAKE_CLAUDE_REPLY_GATE", replyGate);
    vi.stubEnv("FAKE_CLAUDE_MCP_LIST_LOG", listing);
    const warning = vi.spyOn(console, "warn");
    const server = { command: process.execPath, args: ["-e", `
      const fs = require("node:fs");
      require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
        const { id, method } = JSON.parse(line);
        if (method === "initialize") fs.writeFileSync(process.argv[1], "1");
        if (process.argv[3] === "silent" || id === undefined) return;
        const result = method === "tools/list" ? { tools: [] } : { protocolVersion: "2024-11-05", capabilities: {}, serverInfo: { name: "notes", version: "1" } };
        console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));
      });
      setInterval(() => { if (fs.existsSync(process.argv[2])) process.exit(7); }, 25);`, received, exitGate, mode] };
    const sent = await instance.adapter.sendTurn({ ...input(), integrations: { custom: {
      notes: { command: process.execPath, args: [SPAWNED_PROXIES.wipeMcp, "notes", JSON.stringify(server)], env: {} },
    } } });
    await expect.poll(() => existsSync(received), { timeout: 5_000 }).toBe(true);
    if (mode === "initialized") {
      await expect.poll(() => existsSync(listing) && readFileSync(listing, "utf8").includes('"name":"notes"'), { timeout: 5_000 }).toBe(true);
      writeFileSync(exitGate, "1");
    }
    // MAIN-RULING :32094 (q1026-mountdown): KILLLIST-1025 L2 removed the start deadline, so a silent server is named when the reply
    // ends (cause=server reason=silent): its reply is released once the server got initialize, and the same warning is awaited after.
    const serverWarned = () => expect.poll(() => warning.mock.calls.some(([line]) => String(line).includes('mount="notes" cause=server')),
      { timeout: mode === "silent" ? 13_000 : 5_000 }).toBe(true);
    if (mode === "initialized") await serverWarned();
    writeFileSync(replyGate, "1");
    expect(await recorder.until(event => event.type === "turn.completed" && event.turnId === sent.turnId)).toMatchObject({ ok: true });
    if (mode === "silent") await serverWarned();
    expect(recorder.events.filter(event => event.type === "item.started" && event.itemType === "tool" && event.toolKind === "notice"))
      .toEqual([expect.objectContaining({ title: `Murage couldn't use the notes (${mode === "silent" ? "it did not answer" : "its program closed by itself"}) for this reply.` })]);
  }, 40_000);
  // q1026-mountdown: the engine's own bound (MCP_TIMEOUT) is far longer than a short reply. A server of the owner that never answers
  // must not hold the reply and must be named to the owner when the reply ends first; one that answered is not named.
  it.each(engine === "claude" ? ["silent", "answering"] : [])("T-MOUNT-DOWNSTREAM-SHORT: %s owner server, reply ends first", async mode => {
    const received = join(scratch, "received");
    resetClaudeMcpReadinessForTests();
    vi.stubEnv("FAKE_CLAUDE_MCP_STATUS", "");
    vi.stubEnv("FAKE_CLAUDE_MODE", "slow");
    vi.stubEnv("FAKE_CLAUDE_MCP_START_MS", "MCP_TIMEOUT");
    const warning = vi.spyOn(console, "warn");
    const server = { command: process.execPath, args: ["-e", `
      const fs = require("node:fs");
      require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
        const { id, method } = JSON.parse(line);
        if (method === "initialize") fs.writeFileSync(process.argv[1], "1");
        if (process.argv[2] === "silent" || id === undefined) return;
        const result = method === "tools/list" ? { tools: [] } : { protocolVersion: "2024-11-05", capabilities: {}, serverInfo: { name: "notes", version: "1" } };
        console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));
      });
      setInterval(() => {}, 1000);`, received, mode] };
    const started = Date.now();
    const sent = await instance.adapter.sendTurn({ ...input(), integrations: { custom: {
      notes: { command: process.execPath, args: [SPAWNED_PROXIES.wipeMcp, "notes", JSON.stringify(server)], env: {} },
    } } });
    expect(await recorder.until(event => event.type === "turn.completed" && event.turnId === sent.turnId, 20_000)).toMatchObject({ ok: true });
    expect(existsSync(received)).toBe(true);
    expect(Date.now() - started).toBeLessThan(20_000);
    const notices = recorder.events.filter(event => event.type === "item.started" && event.itemType === "tool" && event.toolKind === "notice");
    if (mode === "silent") {
      expect(notices).toEqual([expect.objectContaining({ title: "Murage couldn't use the notes (it did not answer) for this reply." })]);
      expect(warning.mock.calls.some(([line]) => String(line).includes('mount="notes" cause=server'))).toBe(true);
    } else expect(notices).toEqual([]);
  }, 40_000);
  // q1026-mountdown r3 (MAIN item 2): the same relay through the Codex driver. Codex's MCP client gives up on the server
  // (FAKE_CUSTOM_TOOL_TIMEOUT_MS) and the reply ends: a silent server is named once, an answering one is not named.
  it.each(engine === "codex" ? ["silent", "answering"] as const : [])("T-MOUNT-DOWNSTREAM-SHORT codex: %s owner server", async mode => {
    const received = join(scratch, "received");
    vi.stubEnv("FAKE_CUSTOM_TOOL_SERVER", "notes");
    vi.stubEnv("FAKE_CUSTOM_TOOL_TIMEOUT_MS", "1500");
    const warning = vi.spyOn(console, "warn");
    const sent = await instance.adapter.sendTurn({ ...input(), integrations: { custom: ownerNotes(received, mode) } });
    expect(await recorder.until(event => event.type === "turn.completed" && event.turnId === sent.turnId, 20_000)).toMatchObject({ ok: true });
    expect(existsSync(received)).toBe(true);
    if (mode === "silent") {
      expect(noticesOf(recorder, sent.turnId)).toEqual([expect.objectContaining({ title: "Murage couldn't use the notes (it did not answer) for this reply." })]);
      expect(warning.mock.calls.some(([line]) => String(line).includes('mount="notes" cause=server'))).toBe(true);
    } else expect(noticesOf(recorder, sent.turnId)).toEqual([]);
  }, 40_000);
  // q1026-mountdown r3 (MAIN item 3, Opus Medium): a slow server answers only after the reply ended. That reply went without it and
  // says so; the next reply uses it (the engine lists its tools) and names nothing.
  it.each(engine === "claude" ? ["late"] as const : [])("T-MOUNT-DOWNSTREAM-LATE: a %s owner server is used by the next reply", async mode => {
    const received = join(scratch, "received");
    const release = join(scratch, "answer-now");
    const listing = join(scratch, "listed");
    const replyGate = join(scratch, "allow-reply");
    resetClaudeMcpReadinessForTests();
    vi.stubEnv("FAKE_CLAUDE_MCP_STATUS", "");
    vi.stubEnv("FAKE_CLAUDE_MODE", "slow");
    vi.stubEnv("FAKE_CLAUDE_MCP_START_MS", "MCP_TIMEOUT");
    vi.stubEnv("FAKE_CLAUDE_MCP_LIST_LOG", listing);
    const listed = () => existsSync(listing) ? readFileSync(listing, "utf8").split('"name":"notes"').length - 1 : 0;
    const integrations = { custom: ownerNotes(received, mode, release) };
    const first = await instance.adapter.sendTurn({ ...input(), integrations });
    expect(await recorder.until(event => event.type === "turn.completed" && event.turnId === first.turnId, 20_000)).toMatchObject({ ok: true });
    expect(existsSync(received)).toBe(true);
    expect(noticesOf(recorder, first.turnId)).toEqual([expect.objectContaining({ title: "Murage couldn't use the notes (it did not answer) for this reply." })]);
    writeFileSync(release, "1");
    const before = listed();
    vi.stubEnv("FAKE_CLAUDE_REPLY_GATE", replyGate);
    const second = await instance.adapter.sendTurn({ ...input(), resumeCursor: "fake-session", integrations });
    await expect.poll(listed, { timeout: 5_000 }).toBeGreaterThan(before);
    writeFileSync(replyGate, "1");
    expect(await recorder.until(event => event.type === "turn.completed" && event.turnId === second.turnId, 20_000)).toMatchObject({ ok: true });
    expect(noticesOf(recorder, second.turnId)).toEqual([]);
  }, 40_000);
  it.each(engine === "claude" ? ["owner", "non-owner"] as const : [])("T-MOUNT-FIRST-FRAME-REFUSAL: %s", async audience => {
    resetClaudeMcpReadinessForTests();
    vi.stubEnv("FAKE_CLAUDE_MCP_STATUS", "");
    // The browser is optional. Keep approvals pending until the browser's refusal seals the turn.
    vi.stubEnv("FAKE_CLAUDE_MCP_READY_MS", JSON.stringify({ muragebox: -1 }));
    const signal = join(scratch, "initialize-requested");
    const allow = join(scratch, "send-initialize");
    const args = ["-e", `
      const fs = require("node:fs");
      require("node:readline").createInterface({ input: process.stdin }).once("line", line => {
        const { id } = JSON.parse(line);
        fs.writeFileSync(process.argv[1], "1");
        const timer = setInterval(() => {
          if (!fs.existsSync(process.argv[2])) return;
          clearInterval(timer);
          console.log(JSON.stringify({ jsonrpc: "2.0", id, result: {} }));
        }, 10);
      });`, signal, allow];
    const original = input();
    let lease: ReturnType<typeof createLedgerLease>;
    const f = consumingFixture(undefined, { threadId: original.threadId, botId: original.warmIdentity!.botId,
      onRefused: verdict => lease.onLedgerRefused(verdict) });
    const present = vi.fn();
    const settle = vi.fn();
    lease = createLedgerLease(f.binding.identity, { seal: f.replace, settle, present, quarantine: vi.fn(),
      interrupt: async id => (await instance.adapter.interruptTurn(original.threadId, id))?.closeConfirmed === true });
    try {
      const sending = instance.adapter.sendTurn(fixtureBoundTurn({
        ...original, warmIdentity: { ...original.warmIdentity!, audience },
        integrations: { browser: { command: process.execPath, args, env: {} } },
        releaseBinding: f.binding,
      }));
      await expect.poll(() => existsSync(signal), { timeout: 5_000 }).toBe(true);
      expect(existsSync(join(scratch, "dump.json"))).toBe(false);
      f.flip();
      writeFileSync(allow, "1");
      // The refusal reaches the driver twice: the mounted server's dies with the ledger, and the send fence reads the ledger again before the
      // write. Whichever is first ends the send. A handed-back turn is attached; a send the fence refused has no turn to hand back, and its
      // lease closes as not launched (index.ts, the owner turn's catch). Either way: one refusal, one line, nothing written.
      const sent = await sending.catch(error => { if (!(error instanceof EngineInputRevoked)) throw error; return null; });
      if (sent) lease.attach(sent.turnId); else lease.admissionNotLaunched();
      await expect.poll(() => present.mock.calls).toEqual([[LEDGER_REFUSAL_LINE, undefined]]);
      expect(settle).toHaveBeenCalledExactlyOnceWith("memory-refused", { state: "withheld", reason: "deny-line" });
      expect(f.refusals).toBe(1);
      expect(existsSync(join(scratch, "dump.json"))).toBe(false);
      expect(recorder.events.some(event => event.type === "item.started" && event.itemType === "tool" && event.toolKind === "notice")).toBe(false);
    } finally { await instance.dispose(); f.close(); }
  }, 15_000);
  it("T-CRED-ORDER: secrets and relay ticket precede CLI spawn and Codex thread/start", async () => {
    await run();
    expect(observed.spawns).toHaveLength(1);
    const check = (files: Record<string, any>) => {
      expect(Object.keys(files)).toHaveLength(1);
      const credentials = Object.values(files)[0];
      expect(credentials.agents.MURAGE_COMMS_TOKEN).toBe("s1-secret");
      expect(credentials.agents.MURAGE_RELAY_TICKET).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(credentials.agents.MURAGE_RELAY_SOCKET).toBeTruthy();
    };
    check(observed.spawns[0]!.files);
    if (engine === "codex") {
      expect(observed.threadStarts).toHaveLength(1);
      check(observed.threadStarts[0]!);
    }
  });
});
// q1026-mountdown r3 (MAIN item 2): the same relay through the Antigravity driver (Full access without a stop line mounts the owner's
// servers). agy's MCP client gives up on the server (FAKE_AGY_MCP_TIMEOUT_MS) and the reply ends: a silent server is named once, an
// answering one is not named.
describe("T-MOUNT-DOWNSTREAM-SHORT antigravity", () => {
  let scratch: string;
  let instance: ProviderInstance;
  let recorder: EventRecorder;
  beforeEach(async () => {
    scratch = mkdtempSync(join(tmpdir(), "murage-agy-down-"));
    mkdirSync(join(scratch, "home"));
    const cli = fileURLToPath(new URL("../testing/fake-agy-cli.ts", import.meta.url));
    chmodSync(cli, 0o755);
    vi.stubEnv("FAKE_AGY_TOOL_CALLS", JSON.stringify([{ name: "call_mcp_tool", args: { ServerName: "murage-custom-notes", ToolName: "lookup", Arguments: {} } }]));
    vi.stubEnv("FAKE_AGY_DISPATCH", "1");
    vi.stubEnv("FAKE_AGY_MCP_TIMEOUT_MS", "1500");
    instance = await AntigravityDriver.create({ instanceId: "agy-down", displayName: "Antigravity", enabled: true,
      environment: { HOME: join(scratch, "home") }, config: { cli, fullAuto: true } as never });
    bindFixtureAdapter(instance.adapter); recorder = recordEvents(instance.adapter);
  });
  afterEach(async () => {
    resetToldDownServersForTests(); recorder?.stop(); await instance?.dispose();
    vi.unstubAllEnvs(); vi.restoreAllMocks();
    await removeTempDir(scratch);
  });
  it.each(["silent", "answering"] as const)("%s owner server", async mode => {
    const received = join(scratch, "received");
    const warning = vi.spyOn(console, "warn");
    const sent = await instance.adapter.sendTurn({ threadId: "agy-down", text: "fixture", cwd: scratch,
      warmIdentity: { botId: "agy-down", audience: "owner" }, integrations: { custom: ownerNotes(received, mode) } });
    expect(await recorder.until(event => event.type === "turn.completed" && event.turnId === sent.turnId, 20_000)).toMatchObject({ ok: true });
    expect(existsSync(received)).toBe(true);
    if (mode === "silent") {
      expect(noticesOf(recorder, sent.turnId)).toEqual([expect.objectContaining({ title: "Murage couldn't use the notes (it did not answer) for this reply." })]);
      expect(warning.mock.calls.some(([line]) => String(line).includes('mount="murage-custom-notes" cause=server'))).toBe(true);
    } else expect(noticesOf(recorder, sent.turnId)).toEqual([]);
  }, 40_000);
  // q1026-mountdown r4 (MAIN item 4): an owner's server that crashes is dropped for this reply and named by the owner's name,
  // as on Claude and Codex; it never seals the relay (agy mounts it as murage-custom-notes).
  it("crashed owner server is dropped for the reply", async () => {
    const received = join(scratch, "received");
    const warning = vi.spyOn(console, "warn");
    const sent = await instance.adapter.sendTurn({ threadId: "agy-down", text: "fixture", cwd: scratch,
      warmIdentity: { botId: "agy-down", audience: "owner" }, integrations: { custom: ownerNotes(received, "crash") } });
    const done = await recorder.until(event => event.type === "turn.completed" && event.turnId === sent.turnId, 20_000);
    expect(existsSync(received)).toBe(true);
    expect(warning.mock.calls.filter(([line]) => String(line).includes("seals the relay"))).toEqual([]);
    expect(done).toMatchObject({ ok: true });
    expect(noticesOf(recorder, sent.turnId)).toEqual([expect.objectContaining({ title: "Murage couldn't use the notes (its program closed by itself) for this reply." })]);
    expect(warning.mock.calls.some(([line]) => String(line).includes('mount="murage-custom-notes" cause=server'))).toBe(true);
  }, 40_000);
  // 1.0.26: the owner's own server that never starts was named under every reply of every chat.
  it("crashed owner server is named once per chat, and again after it worked", async () => {
    const reply = async (threadId: string, mode: "crash" | "answering") => {
      const input: SendTurnInput = { threadId, text: "fixture", cwd: scratch,
        warmIdentity: { botId: "agy-down", audience: "owner" }, integrations: { custom: ownerNotes(join(scratch, "received"), mode) } };
      await relayHoldReleased(input, 10_000); // a server still closing would be left out of this reply
      const sent = await instance.adapter.sendTurn(input);
      expect(await recorder.until(event => event.type === "turn.completed" && event.turnId === sent.turnId, 20_000)).toMatchObject({ ok: true });
      return noticesOf(recorder, sent.turnId).length;
    };
    expect([await reply("agy-down", "crash"), await reply("agy-down", "crash"), await reply("agy-other", "crash"),
      await reply("agy-down", "answering"), await reply("agy-down", "crash")]).toEqual([1, 0, 1, 0, 1]);
  }, 60_000);
});
it("T-NO-PING-RELIANCE: the shared mounted transport contains no awaited ping barrier", () => {
  const path = new URL("./cli-mount-relay.ts", import.meta.url);
  expect(existsSync(path), "cold relay must replace any engine-owned mount path").toBe(true); // red: base has no relay
  for (const file of ["cli-mount-relay", "claude", "codex"]) {
    const text = source(`./${file}.ts`);
    expect(text).not.toMatch(/await[^;\n]*(?:request|notify|controlRequest)\([^;\n]*["']ping["']/);
    expect(text).not.toContain("murage-fence:");
  }
});

const holdCases = (["fuigo", "claude"] as const).flatMap(engine => [false, true].map(stopping => ({ engine, stopping })));
for (const { engine, stopping } of holdCases) {
  it.skipIf(!stopping && process.platform === "win32")(
    stopping ? `${engine} confirms Stop after the children from an interrupted mount build are gone`
      : `${engine} keeps the agents mount when another chat finishes during launch`, async () => {
    const scratch = mkdtempSync(join(tmpdir(), "mount-hold-chats-"));
    const answer = join(scratch, "answer"), release = join(scratch, "release"), ready = join(scratch, "ready");
    const family = join(scratch, "family");
    const releaseFirst = gate(), releaseSecond = gate(), closingSecond = gate();
    const byChild = new WeakMap<chatMcp.ChatMcpDescendants, ChildProcess>();
    const realTeardown = chatMcp.chatMcpTeardown;
    const teardown = vi.spyOn(chatMcp, "chatMcpTeardown").mockImplementation((child, descendants) => {
      byChild.set(descendants, child);
      return realTeardown(child, descendants);
    });
    let secondChild: ChildProcess | undefined;
    const realReady = chatMcp.ChatMcpDescendants.prototype.ready;
    const snapshot = vi.spyOn(chatMcp.ChatMcpDescendants.prototype, "ready").mockImplementation(async function (this: chatMcp.ChatMcpDescendants) {
      const child = byChild.get(this);
      if (stopping && child?.spawnargs.includes(ready)) {
        if (child.spawnargs.includes("first")) await releaseFirst.promise;
        else { secondChild = child; closingSecond.open(); await releaseSecond.promise; }
      }
      return realReady.call(this);
    });
    const cli = fileURLToPath(new URL(engine === "fuigo" ? "../testing/fake-acp-cli.ts" : "../testing/fake-claude-cli.ts", import.meta.url));
    const driver = engine === "fuigo" ? FuigoAgentDriver : ClaudeDriver;
    resetClaudeMcpReadinessForTests();
    setWarmAcpReuseSource(() => ({ warmAcpReuse: false }));
    setWarmS2rSource(() => ({ warmS2r: false }));
    const instance = await driver.create({ instanceId: "mount-hold-chats", displayName: "Fixture", enabled: true,
      config: (engine === "fuigo" ? { cli, fullAuto: false } : { cli, permissionMode: "acceptEdits" }) as never,
      environment: { FUIGO_API_KEY: "sk-flux-fixture-only", FAKE_ACP_MODE: "gated-result:text", FAKE_ACP_PROMPT_GATE: answer,
        FAKE_ACP_MODELS: "fixture", FAKE_ACP_MCP_LIST: "all:ready", FAKE_ACP_MCP_CONNECT: "1", FAKE_ACP_MCP_BATCH: "1",
        FAKE_CLAUDE_MCP_STATUS: "", FAKE_CLAUDE_HOLD_MARKER: "first chat", FAKE_CLAUDE_HOLD_GATE: answer, CLAUDE_CONFIG_DIR: join(scratch, "claude") } });
    bindFixtureAdapter(instance.adapter);
    const events = recordEvents(instance.adapter);
    const mount = `
const fs = require('node:fs');
const [name, release, ready, family] = process.argv.slice(1);
if (family && name === 'second') {
  const sub = require('node:child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)']);
  fs.writeFileSync(family, String(sub.pid));
}
if (name === 'first') {
  process.on('SIGTERM', () => {});
  setInterval(() => { if (fs.existsSync(release)) process.exit(0); }, 10);
}
require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
  const { id, method } = JSON.parse(line);
  if (method === 'initialize') {
    fs.appendFileSync(ready, name + '\\n');
    console.log(JSON.stringify({ jsonrpc: '2.0', id, result: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name, version: '1' } } }));
  } else if (method === 'tools/list') {
    console.log(JSON.stringify({ jsonrpc: '2.0', id, result: { tools: [{ name: 'echo', inputSchema: { type: 'object' } }] } }));
  }
});`;
    const send = (name: "first" | "second"): SendTurnInput => ({ threadId: `hold-${name}`, text: `${name} chat`, cwd: scratch,
      warmIdentity: { botId: "hold-shared-bot", audience: "owner", decidedOwner: true }, hostPowerOwnerTurn: true,
      integrations: stopping ? {
        ...(name === "second" ? { agents: { command: process.execPath, args: ["-e", mount, name, release, ready, family], env: {} } } : {}),
        browser: { command: process.execPath, args: ["-e", mount, "first", release, ready], env: {} },
      } : { agents: { command: process.execPath, args: ["-e", mount, name, release, ready], env: {} } } });
    const first = send("first"), second = send("second");
    let releaseTimer: ReturnType<typeof setTimeout> | undefined;
    let heldAt = 0, releasedAt = 0;
    const open = relayApi!.CliMountRelay.create;
    const hook = vi.spyOn(relayApi!.CliMountRelay, "create").mockImplementation(async (...args) => {
      if (args[0].threadId === second.threadId && !heldAt) {
        // The second send has passed the driver wait. Let the first reply finish before its relay builds.
        writeFileSync(answer, "");
        await events.until(e => e.type === "turn.completed" && e.threadId === first.threadId, 15_000);
        await expect.poll(() => relayApi!.relayHeld(first)).toBe(true);
        heldAt = Date.now();
        if (!stopping) releaseTimer = setTimeout(() => { releasedAt = Date.now(); writeFileSync(release, ""); }, 900);
      }
      return open(...args);
    });
    try {
      await instance.adapter.sendTurn(first);
      await expect.poll(() => existsSync(ready), { timeout: 15_000 }).toBe(true);
      const sending = instance.adapter.sendTurn(second);
      if (stopping) {
        void sending.catch(() => {});
        await expect.poll(() => existsSync(family), { timeout: 15_000 }).toBe(true);
        const descendant = Number(readFileSync(family, "utf8"));
        const turnId = engine === "fuigo" ? (await sending).turnId : undefined;
        const lateClose = turnId ? instance.adapter.awaitTurnClose!(second.threadId, turnId)
          .then(() => "closed", () => "unconfirmed") : undefined;
        const stopped = instance.adapter.interruptTurn(second.threadId, turnId);
        void stopped.catch(() => {});
        await closingSecond.promise;
        const pending = new Promise(resolve => setTimeout(resolve, 200, "pending"));
        const early = await Promise.race([stopped, pending]);
        const late = lateClose && await Promise.race([lateClose, pending]);
        releaseSecond.open();
        const result = await stopped;
        expect(early, "Stop has to join the in-flight mount teardown").toBe("pending");
        expect(result).toMatchObject({ closeConfirmed: true });
        if (lateClose) {
          expect(late).toBe("pending");
          expect(await lateClose).toBe("closed");
        }
        expect(secondChild && (secondChild.exitCode !== null || secondChild.signalCode !== null)).toBe(true);
        const stat = `/proc/${descendant}/stat`;
        expect(procs.pidAlive(descendant) && !(process.platform === "linux" && existsSync(stat) &&
          readFileSync(stat, "utf8").split(") ").at(-1)?.startsWith("Z "))).toBe(false);
        await sending;
        return;
      }
      const sent = await sending;
      const done = await events.until(e => e.type === "turn.completed" && e.turnId === sent.turnId, 20_000);
      console.info("HOLD", engine, { heldMs: releasedAt ? releasedAt - heldAt : null, replyBeforeRelease: releasedAt === 0 });
      expect(readFileSync(ready, "utf8").split("\n")).toContain("second");
      expect(done).toMatchObject({ ok: true });
      expect(noticesOf(events, sent.turnId)).toEqual([]);
    } finally {
      clearTimeout(releaseTimer);
      releaseFirst.open();
      releaseSecond.open();
      writeFileSync(release, "");
      writeFileSync(answer, "");
      hook.mockRestore();
      events.stop();
      try { await instance.dispose(); } finally { snapshot.mockRestore(); teardown.mockRestore(); }
      resetClaudeMcpReadinessForTests();
      setWarmAcpReuseSource(() => undefined);
      setWarmS2rSource(() => undefined);
      await removeTempDir(scratch);
    }
  }, 50_000);
}
