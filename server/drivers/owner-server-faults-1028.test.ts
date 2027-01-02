// One of the owner's own MCP servers is slow, odd or broken: the reply still runs with every other tool, that server is used when it
// can be, the owner and the bot are told which one is missing and why, and the next reply tries it again.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ProviderInstance } from "../contracts.ts";
import { SPAWNED_PROXIES } from "../proxy-paths.ts";
import * as procs from "../procs.ts";
import { removeTempDir } from "../testing/cleanup.ts";
import { recordEvents, type EventRecorder } from "../testing/events.ts";
import { fixtureMountTurn } from "../testing/mcp-admission-fixture.ts";
import { ClaudeDriver, resetClaudeMcpReadinessForTests } from "./claude.ts";
import { CliMountRelay, resetToldDownServersForTests } from "./cli-mount-relay.ts";
import { CodexDriver } from "./codex.ts";

vi.mock("../procs.ts", async original => ({ ...await original<typeof import("../procs.ts")>() }));

const SERVER = fileURLToPath(new URL("../testing/owner-server-1028.mjs", import.meta.url));
const wiped = (name: string, command: string, args: string[]) => ({ command: process.execPath,
  args: [SPAWNED_PROXIES.wipeMcp, name, JSON.stringify({ command, args })], env: {} });
const owner = (name: string, mode: string, ...rest: string[]) => wiped(name, process.execPath, [SERVER, mode, ...rest]);

describe.each(["claude", "codex"] as const)("%s", engine => {
  let scratch: string, listed: string, prompts: string, called: string;
  let instance: ProviderInstance, recorder: EventRecorder;
  let turns = 0;
  beforeEach(async () => {
    scratch = mkdtempSync(join(tmpdir(), "murage-owner-server-"));
    listed = join(scratch, "listed"); prompts = join(scratch, "prompts"); called = join(scratch, "called"); turns = 0;
    vi.stubEnv("CLAUDE_CONFIG_DIR", join(scratch, "claude"));
    vi.stubEnv("FAKE_CLAUDE_MODE", "slow");
    vi.stubEnv("FAKE_CLAUDE_MCP_STATUS", "");
    vi.stubEnv("FAKE_CLAUDE_MCP_DISCOVER", "healthy,odd");
    vi.stubEnv("FAKE_CLAUDE_MCP_LIST_LOG", listed);
    vi.stubEnv("FAKE_CLAUDE_INPUT_LOG", prompts);
    // The server is up before the engine reaches it, as on a computer where the engine starts slowly.
    vi.stubEnv("FAKE_CLAUDE_START_DELAY_MS", "700");
    vi.stubEnv("FAKE_CODEX_WARM", "1");
    vi.stubEnv("FAKE_CODEX_DUMP", join(scratch, "dump.json"));
    vi.stubEnv("FAKE_CODEX_MODE", "resume");
    vi.stubEnv("FAKE_CUSTOM_TOOL_SERVER", "healthy");
    vi.stubEnv("FAKE_CUSTOM_TOOL_LOG", called);
    resetClaudeMcpReadinessForTests(); resetToldDownServersForTests();
    const cli = fileURLToPath(new URL(engine === "claude" ? "../testing/fake-claude-cli.ts" : "../testing/fake-codex-app-server.ts", import.meta.url));
    chmodSync(cli, 0o755);
    instance = await (engine === "claude" ? ClaudeDriver : CodexDriver).create({
      instanceId: `owner-server-${engine}`, displayName: "fixture", enabled: true, environment: {},
      config: (engine === "claude" ? { cli, permissionMode: "acceptEdits" } : { cli, fullAuto: false }) as never });
    recorder = recordEvents(instance.adapter);
  });
  afterEach(async () => {
    recorder?.stop(); await instance?.dispose();
    vi.unstubAllEnvs(); vi.restoreAllMocks();
    await removeTempDir(scratch);
  });
  const has = (name: string) => existsSync(listed) && readFileSync(listed, "utf8").includes(`"name":"${name}","tools":["lookup"]`);
  /** The system refuses to start the process of the server "notes". */
  const refuseNotes = (code: string) => {
    const launch = procs.spawnCli;
    vi.spyOn(procs, "spawnCli").mockImplementation((...args) => {
      if (args[1][0] === SPAWNED_PROXIES.wipeMcp && args[1][1] === "notes") throw Object.assign(new Error(`spawn ${code}`), { code, syscall: "spawn" });
      return launch(...args);
    });
  };
  /** One reply with these servers; it is let go once every server in `uses` listed its tools to the engine (Claude). */
  const reply = async (custom: Record<string, unknown>, uses: string[] = ["healthy"], more: Record<string, unknown> = {},
    text = "fixture", ready: () => boolean = () => true) => {
    const gate = join(scratch, `reply-${++turns}`), refused = vi.fn();
    vi.stubEnv("FAKE_CLAUDE_REPLY_GATE", gate);
    // The Codex stand-in calls only the healthy tool. Keep its reply open until the other server actually fails.
    const unavailable = engine === "codex" && custom.notes && !uses.includes("notes") && process.env.FAKE_CUSTOM_TOOL_SERVER
      ? Object.keys(custom).filter(name => !uses.includes(name)) : [];
    const down = unavailable.length ? vi.spyOn(CliMountRelay.prototype, "ownerServersDown").mockClear() : undefined;
    vi.stubEnv("FAKE_CODEX_REPLY_GATE", down ? gate : undefined);
    writeFileSync(listed, ""); writeFileSync(prompts, "");
    const sent = await instance.adapter.sendTurn(fixtureMountTurn({ threadId: `owner-server-${engine}`, text, cwd: scratch,
      warmIdentity: { botId: `owner-server-${engine}`, audience: "owner" },
      ...(turns > 1 ? { resumeCursor: engine === "claude" ? "fake-session" : "codex-thread-1" } : {}),
      integrations: { agents: { command: process.execPath, args: [SERVER, "ok"], env: {} }, ...more, custom } } as never, refused));
    const ended = () => recorder.events.find(event => event.type === "turn.completed" && event.turnId === sent.turnId);
    if (engine === "claude") await vi.waitUntil(() => ended() || uses.every(has) && ready(), { timeout: 8_000 }).catch(() => {});
    if (down) await vi.waitUntil(() => {
      const relay = down.mock.contexts.at(-1);
      return relay instanceof CliMountRelay && unavailable.every(name => relay.mountUnavailable(name));
    }, { timeout: 8_000 });
    const reached = uses.filter(has);
    writeFileSync(gate, "1");
    const done = await recorder.until(event => event.type === "turn.completed" && event.turnId === sent.turnId, 15_000) as { ok: boolean };
    return { ok: done.ok, refused: refused.mock.calls.length, ...(engine === "claude" ? { reached } : {}),
      notices: recorder.events.filter(event => event.type === "item.started" && event.toolKind === "notice" && event.turnId === sent.turnId)
        .map(event => (event as { title?: string }).title) };
  };
  const whole = (uses: string[]) => ({ ok: true, refused: 0, ...(engine === "claude" ? { reached: uses } : {}), notices: [] });

  it.each(["ok", "early-log", "early-request", "unlisted-notification", "unlisted-request", "null-id", "stray-answer", "repeat-id", "banner", "log-line", "crlf",
    ...(engine === "claude" ? ["modern", "exit-on-discover"] : [])])("a server with %s is used like any other", async mode => {
    vi.stubEnv("FAKE_CUSTOM_TOOL_SERVER", "odd");
    expect(await reply({ healthy: owner("healthy", "ok"), odd: owner("odd", mode) }, ["healthy", "odd"])).toEqual(whole(["healthy", "odd"]));
    if (engine === "codex") expect(readFileSync(called, "utf8")).toContain("noted");
  }, 40_000);

  it.each([
    ["exit", () => owner("notes", "exit"), "its program closed by itself"],
    ["missing", () => wiped("notes", join(tmpdir(), "no such folder", "notes-server"), []), "its program was not found on this computer"],
    // Only the Claude stand-in opens every server; the Codex one opens the server it calls.
    ...(engine === "claude" ? [["bad-answer", () => owner("notes", "bad-answer"), "it sent an answer Murage could not read"] as const,
      ["modern-only", () => owner("notes", "modern-only"), "it needs a newer kind of tool connection than Murage has"] as const] : []),
  ] as const)("a broken server (%s) is left out, and the owner reads which one and why", async (_mode, broken, why) => {
    // The healthy Claude mount can list before notes has returned its failure.
    const observed = engine === "claude" ? vi.spyOn(CliMountRelay.prototype, "ownerServersDown") : undefined;
    const notesSettled = () => {
      const relay = observed?.mock.contexts.at(-1);
      return !observed || relay instanceof CliMountRelay && relay.mountUnavailable("notes");
    };
    expect(await reply({ healthy: owner("healthy", "ok"), notes: broken() }, ["healthy"], {}, "fixture", notesSettled))
      .toEqual({ ...whole(["healthy"]), notices: [`Murage couldn't use the notes (${why}) for this reply.`] });
  }, 40_000);

  it("an ordinary invalid-parameter error that lists what is supported leaves the server answering the next call", async () => {
    vi.stubEnv("FAKE_CUSTOM_TOOL_SERVER", "odd");
    vi.stubEnv("FAKE_CUSTOM_TOOL_REPEAT", "2");
    expect(await reply({ healthy: owner("healthy", "ok"), odd: owner("odd", "bad-param") }, ["healthy", "odd"])).toEqual(whole(["healthy", "odd"]));
    expect(readFileSync(called, "utf8").trim().split("\n").map(line => JSON.parse(line)).map(({ server, text, isError }) => ({ server, text, isError })))
      .toEqual([{ server: "odd", text: expect.stringContaining("unsupported format"), isError: true }, { server: "odd", text: "noted", isError: false }]);
  }, 40_000);

  // Only the Claude stand-in opens a server beside the one it calls.
  it.runIf(engine === "claude")("a server that starts and then never lists its tools is named with a short reply", async () => {
    const asked = join(scratch, "asked");
    expect(await reply({ healthy: owner("healthy", "ok"), notes: owner("notes", "silent-list", asked) }, ["healthy"], {}, "fixture", () => existsSync(asked)))
      .toEqual({ ...whole(["healthy"]), notices: ["Murage couldn't use the notes (it did not answer) for this reply."] });
  }, 40_000);

  it("two broken servers are each named with their own reason", async () => {
    const result = await reply({ healthy: owner("healthy", "ok"), notes: owner("notes", "exit"), maps: wiped("maps", join(scratch, "maps-server"), []) });
    expect(result).toEqual({ ...whole(["healthy"]), notices: [expect.stringMatching(/^Murage couldn't use the [^.]+ and [^.]+ for this reply\.$/)] });
    expect(result.notices[0]).toContain("notes (its program closed by itself)");
    expect(result.notices[0]).toContain("maps (its program was not found on this computer)");
  }, 40_000);

  it.each(["UNKNOWN", "EBUSY", "EMFILE"])("Windows refuses to start one server's process (%s): the reply runs without it", async code => {
    refuseNotes(code);
    expect(await reply({ healthy: owner("healthy", "ok"), notes: owner("notes", "ok") }))
      .toEqual({ ...whole(["healthy"]), notices: ["Murage couldn't use the notes (its program could not be started) for this reply."] });
  }, 40_000);

  it("a server that stays off is not named under the next reply", async () => {
    const custom = () => ({ healthy: owner("healthy", "ok"), notes: owner("notes", "exit") });
    expect((await reply(custom())).notices).toEqual(["Murage couldn't use the notes (its program closed by itself) for this reply."]);
    expect((await reply(custom())).notices).toEqual([]);
  }, 40_000);

  it("the next reply tries the broken server again by itself", async () => {
    const fixed = join(scratch, "fixed");
    const custom = () => ({ healthy: owner("healthy", "ok"), notes: owner("notes", "exit-until", fixed) });
    expect((await reply(custom())).notices).toEqual(["Murage couldn't use the notes (its program closed by itself) for this reply."]);
    writeFileSync(fixed, "1");
    expect(await reply(custom(), ["healthy", "notes"], {}, "__custom_tool__:notes")).toEqual(whole(["healthy", "notes"]));
    // The Codex stand-in opens only the server it calls: its log shows the recovered one answered.
    if (engine === "codex") expect(JSON.parse(readFileSync(called, "utf8").trim().split("\n").at(-1)!)).toMatchObject({ server: "notes", text: "noted", isError: false });
  }, 40_000);

  it.each(["not started", ...(engine === "claude" ? ["exit"] : [])])("the bot reads which server is missing and why: %s", async how => {
    if (how === "not started") refuseNotes("EBUSY");
    // The Codex stand-in writes its dump only when it calls no server of its own.
    vi.stubEnv("FAKE_CUSTOM_TOOL_SERVER", "");
    await reply({ healthy: owner("healthy", "ok"), notes: owner("notes", how) });
    const from = engine === "claude" ? prompts : join(scratch, "dump.json");
    await vi.waitUntil(() => existsSync(from), { timeout: 5_000 });
    const told = readFileSync(from, "utf8");
    expect(told).toContain(`[Murage: the tools for notes (${how === "exit" ? "its program closed by itself" : "its program could not be started"}) are missing from this turn, and Murage tries again with the next message.`);
    expect(told).not.toContain("healthy (");
  }, 40_000);

  it("one of Murage's optional tools that writes before the engine listens costs only itself", async () => {
    expect(await reply({ healthy: owner("healthy", "ok") }, ["healthy"], { browser: { command: process.execPath, args: [SERVER, "early-log"], env: {} } }))
      .toEqual({ ...whole(["healthy"]), notices: ["Murage couldn't use the browser for this reply."] });
  }, 40_000);
});
