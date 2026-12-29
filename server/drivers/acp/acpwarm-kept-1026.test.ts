// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import type { ChildProcess } from "node:child_process";
import { subscribe, unsubscribe } from "node:diagnostics_channel";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { copyFileSync, chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { ensureDirs, NATIVE_DIR } from "../../config.ts";
import type { ProviderInstance, RuntimeEvent, SendTurnInput } from "../../contracts.ts";
import { pidAlive } from "../../procs.ts";
import { SPAWNED_PROXIES } from "../../proxy-paths.ts";
import { fixtureBotFolder } from "../../testing/bot-folder-fixture.ts";
import { removeTempDir } from "../../testing/cleanup.ts";
import { recordEvents } from "../../testing/events.ts";
import { fixtureMountTurn } from "../../testing/mcp-admission-fixture.ts";
import { PHONE_TOOLS_ENV } from "../phone-tool-schemas.ts";
import { setWarmAcpReuseSource } from "../warm-acp-reuse-flag.ts";
import { setWarmS2rSource } from "../warm-s2r-flag.ts";
import { CliMountRelay } from "../cli-mount-relay.ts";
import { createAcpDriver, ENGINE_STDERR_CAPTURE_CHARS, type AcpSupport } from "./core.ts";
import { fuigoPolicyErrorText } from "./fuigo-policy.ts";

const Driver = createAcpDriver({
  driverKind: "fuigoAgent", displayName: "Kept relay fixture", defaultCli: "fixture", nativeSource: "kept.acp",
  fluxReach: () => "elsewhere" as const, models: { default: "fixture", options: [{ id: "fixture", label: "Fixture" }] },
  spawnArgs: () => ["agent", "stdio"], pickAuthMethod: () => null, authFailure: "continue", loginNote: "Fixture",
  isAuthenticated: () => true, pooledSessions: true, mcpReadyNotification: "_fuigo/mcp_initialized", mcpListMethod: "_fuigo/mcp/list",
  exitNote: fuigoPolicyErrorText,
} satisfies AcpSupport);
const SESSION = "fixture-session";
const threadId = "fixture-kept";
const memoryScript = fileURLToPath(new URL("../../testing/fake-idle-mcp.mjs", import.meta.url));

type Prompt = { pid: number; names: string[]; tools: string[]; reply: string | null };
type Shim = { pid: number; endpoint: string };
type TurnOpts = { text?: string; phone?: true; silent?: true; resetAlias?: true; mode?: string };

describe.skipIf(process.platform === "win32")("kept owner shims across real ACP dispatches", () => {
  let scratch: string | undefined;
  let instance: ProviderInstance | undefined;
  let harness: ReturnType<typeof createServer> | undefined;
  afterEach(async () => {
    await instance?.dispose();
    instance = undefined;
    harness?.closeAllConnections();
    if (harness?.listening) await new Promise<void>(resolve => harness!.close(() => resolve()));
    if (scratch) await removeTempDir(scratch);
    harness = undefined;
    scratch = undefined;
    vi.unstubAllEnvs();
    setWarmAcpReuseSource(() => undefined);
    setWarmS2rSource(() => undefined);
  });

  async function start() {
    ensureDirs();
    scratch = mkdtempSync(join(tmpdir(), "kept-relay-fixture-"));
    const root = scratch;
    const cli = join(root, "fixture.mjs");
    copyFileSync(new URL("../../testing/kept-acp-fixture.mjs", import.meta.url), cli);
    chmodSync(cli, 0o700);
    const spawned: ChildProcess[] = [];
    const recordChild = (message: unknown) => spawned.push((message as { process: ChildProcess }).process);
    const agents = () => spawned.filter(child => child.spawnargs?.includes(SPAWNED_PROXIES.agents));
    subscribe("child_process", recordChild);
    onTestFinished(() => { unsubscribe("child_process", recordChild); });
    const calls: Array<{ generation: string | undefined; route: string | undefined }> = [];
    harness = createServer((req, res) => {
      const generation = req.headers.authorization?.match(/^Bearer fixture-(\d+)$/)?.[1];
      calls.push({ generation, route: req.url });
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify(req.url?.startsWith("/api/internal/phone/") ? { status: "fixture-answer" } : { bots: [] }));
    });
    await new Promise<void>(resolve => harness!.listen(0, "127.0.0.1", resolve));
    const harnessUrl = `http://127.0.0.1:${(harness.address() as AddressInfo).port}`;
    setWarmAcpReuseSource(() => ({ warmAcpReuse: true }));
    setWarmS2rSource(() => ({ warmS2r: true }));
    vi.stubEnv("MURAGE_ACP_POOL", "1");
    instance = await Driver.create({ instanceId: "kept-fixture", displayName: "Kept relay fixture", enabled: true,
      environment: { FIXTURE_SCRATCH: root, FUIGO_HOME: root }, config: { cli, fullAuto: false } });
    const adapter = instance.adapter;
    const events = recordEvents(adapter);
    let generation = 0;
    const rows = <T>(file: string): T[] => {
      const path = join(root, file);
      return existsSync(path) ? readFileSync(path, "utf8").trim().split("\n").filter(Boolean).map(row => JSON.parse(row)) : [];
    };
    const mode = (value: string) => writeFileSync(join(root, "mode"), value);
    const send = async (options: TurnOpts = {}) => {
      generation++;
      mode(options.mode ?? "");
      const integrations: SendTurnInput["integrations"] = {
        agents: { command: process.execPath, args: [SPAWNED_PROXIES.agents], serverName: "agents", env: {
          MURAGE_HARNESS_URL: harnessUrl, MURAGE_COMMS_TOKEN: `fixture-${generation}`, ...(options.phone ? { [PHONE_TOOLS_ENV]: "1" } : {}),
        } },
        memory: { command: process.execPath, args: [memoryScript, "fixture-memory-tools", join(root, "memory-calls")],
          env: options.silent ? { FIXTURE_TOOLS_LIST_HOLD: "1" } : {} },
      };
      const turn = fixtureMountTurn({ cwd: fixtureBotFolder(), threadId, text: options.text ?? "Answer the fixture.",
        hostPowerOwnerTurn: true, warmIdentity: { botId: threadId, audience: "owner", decidedOwner: true }, integrations,
        ...(generation > 1 ? { resumeCursor: SESSION } : {}), ...(options.resetAlias ? { memoryAliasReset: true } : {}),
      }, undefined, { ownerTurn: true });
      const began = performance.now();
      const { turnId } = await adapter.sendTurn(turn);
      const completed = await events.until(e => e.type === "turn.completed" && e.turnId === turnId) as Extract<RuntimeEvent, { type: "turn.completed" }>;
      if (!completed.ok) console.info("Fixture turn failed", events.events.filter(e => e.turnId === turnId && e.type === "runtime.error"));
      const ms = performance.now() - began;
      await adapter.awaitTurnTeardown?.(threadId, turnId);
      return { ok: completed.ok, ms, completed, errors: events.events.filter(e => e.turnId === turnId && e.type === "runtime.error") };
    };
    const engineChild = () => spawned.find(child => child.spawnargs?.includes("stdio"));
    return { send, mode, calls, rows, agents, engineChild, engines: () => rows<number>("engines"), shims: () => rows<Shim>("shims"), prompts: () => rows<Prompt>("prompts") };
  }

  it("MCP budget changes retire a warm engine before the next prompt", async () => {
    const test = await start();
    const config = join(scratch!, "config.toml");
    for (const window of [262144, 262144, 32768]) {
      writeFileSync(config, `[models]\ndefault = "fixture"\n[model.fixture]\ncontext_window = ${window}\n`);
      expect((await test.send()).ok).toBe(true);
    }
    expect(test.rows("budgets")).toEqual(["131072", "24576"]);
    const [first, second] = test.engines();
    expect(test.prompts().map(prompt => prompt.pid)).toEqual([first, first, second]);
  });

  it("W2 the reused engine's tool reaches the harness with the current generation", async () => {
    const test = await start();
    await test.send();
    await test.send({ text: "call-agents" });
    expect(test.engines(), "W2 both prompts use one engine").toHaveLength(1);
    const prior = test.agents()[0];
    expect(prior && (prior.exitCode !== null || prior.signalCode !== null), "W2 prior backing process is gone").toBe(true);
    expect(test.calls, "W2 only generation 2 reaches the harness").toEqual([{ generation: "2", route: "/api/internal/agents?self=" }]);
    expect(test.prompts()[1]?.reply).toContain("No other bots");
  });

  it.each([
    { site: "previous turn", prior: "api_" + "key=\n" },
    { site: "partial value", prior: "api_" + "key=sample" },
    { site: "parked process", prior: "api_" + "key=", parked: true },
    { site: "capture cap", capped: true },
  ])("crash diagnostics keep private text out at the $site", async ({ prior, parked, capped }) => {
    const test = await start();
    const value = capped ? [4111, 1111, 1111].join(" ") : "partvalue17";
    const reason = "fatal: fixture stream ended";
    const cappedLine = `fatal ${value}\n`;
    writeFileSync(join(scratch!, "stderr-exit"), capped
      ? `${" ".repeat(256 * 1024 - cappedLine.length)}${cappedLine}${1111}\n`
      : `${value}\n${reason}\n`);
    if (prior) {
      writeFileSync(join(scratch!, "stderr-prior"), prior);
      expect((await test.send({ mode: parked ? "" : "stderr-reply" })).ok).toBe(true);
    }
    if (parked) {
      test.mode("stderr-parked");
      await expect.poll(() => test.rows("stderr-parked")).toEqual(test.engines());
    }
    const { completed, errors } = await test.send({ mode: "stderr-exit" });
    expect(completed).toMatchObject({ ok: false, stopReason: "exit_before_result" });
    expect(test.engines()).toHaveLength(1);
    expect(test.prompts().map(prompt => prompt.pid)).toEqual(prior ? [test.engines()[0], test.engines()[0]] : test.engines());
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({ message: expect.stringContaining("closed (exit code 1) before it finished its reply") });
    expect(JSON.stringify(errors)).not.toContain(value);
    if (capped) expect(errors[0]).toMatchObject({ message: "Kept relay fixture closed (exit code 1) before it finished its reply: [Stderr capture truncated; later output omitted]" });
    else expect(errors[0]).toMatchObject({ message: expect.stringContaining(reason) });
    const trace = readFileSync(join(NATIVE_DIR, `${threadId}.ndjson`), "utf8");
    expect(trace).toContain('"type":"engine_stderr"');
    expect(trace).not.toContain(value);
  });

  it.each([
    { site: "an unknown code", code: "partvalueword", why: "Fuigo did not accept your approval settings" },
    { site: "an unknown code past the capture cap", code: "partvalueword", why: "Fuigo did not accept your approval settings", capped: true },
    { site: "an inherited property name", code: "constructor", why: "Fuigo did not accept your approval settings" },
    { site: "a known code", code: "hash_mismatch", why: "the policy file changed before Fuigo read it" },
  ])("a policy refusal is quoted in fixed words only: $site", async ({ code, why, capped }) => {
    const test = await start();
    writeFileSync(join(scratch!, "stderr-exit"), `${JSON.stringify({ policy_error: code })}\n`);
    if (capped) {
      writeFileSync(join(scratch!, "stderr-prior"), " ".repeat(ENGINE_STDERR_CAPTURE_CHARS + 1));
      expect((await test.send({ mode: "stderr-reply" })).ok).toBe(true);
    }
    const { completed, errors } = await test.send({ mode: "stderr-exit" });
    expect(completed).toMatchObject({ ok: false, stopReason: "exit_before_result" });
    expect(test.engines()).toHaveLength(1);
    expect(errors.map(error => (error as { message?: string }).message)).toEqual([
      `Fuigo did not start this turn (${why}). Nothing ran. Try again, or update Fuigo from Settings.`,
    ]);
  });

  it("error text written while a kept engine is being adopted is not the new turn's reason", async () => {
    const test = await start();
    await test.send();
    writeFileSync(join(scratch!, "stderr-prior"), "fixture stale detail\n");
    writeFileSync(join(scratch!, "stderr-exit"), "\n");
    const adopt = CliMountRelay.prototype.adopt;
    const spy = vi.spyOn(CliMountRelay.prototype, "adopt").mockImplementation(async function (this: CliMountRelay, ...args) {
      const seen = new Promise(resolve => test.engineChild()!.stderr!.once("data", resolve));
      test.mode("stderr-parked");
      await seen;
      test.mode("stderr-exit");
      return adopt.apply(this, args);
    });
    onTestFinished(() => spy.mockRestore());
    const { completed, errors } = await test.send();
    expect(spy).toHaveBeenCalledTimes(1);
    expect(completed).toMatchObject({ ok: false, stopReason: "exit_before_result" });
    expect(test.engines(), "the kept engine took the turn").toHaveLength(1);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({ message: expect.stringContaining("closed (exit code 1) before it finished its reply") });
    expect(JSON.stringify(errors)).not.toContain("stale detail");
  });

  it("W3 a changed agents catalog starts a fresh engine that can use the added tool", async () => {
    const test = await start();
    await test.send();
    await test.send();
    expect(test.engines(), "W3 unchanged catalog reused the first engine").toHaveLength(1);
    const changed = await test.send({ phone: true, text: "call-phone" });
    expect(test.prompts().at(-1)?.tools, "W3 new phone tool is listed at the prompt").toContain("phone_call_result");
    expect(test.calls, "W3 added tool reached the fixture harness").toEqual([{ generation: "3", route: "/api/internal/phone/phone_call_result" }]);
    expect(test.prompts().at(-1)?.reply).toContain("fixture-answer");
    expect(test.agents(), "W3 the cold engine uses the already-started backing process").toHaveLength(3);
    expect(test.engines()).toHaveLength(2);
    expect(changed.ok).toBe(true);
  });

  it("H1 a memory alias change starts cold on a fresh endpoint and still answers", async () => {
    const test = await start();
    await test.send();
    await test.send();
    expect(test.prompts().map(prompt => prompt.pid), "the unchanged alias reached both prompts").toEqual([test.engines()[0], test.engines()[0]]);
    const earlier = test.shims().at(-1)!.endpoint;
    const changed = await test.send({ resetAlias: true, text: "call-agents" });
    expect(changed.ok, "the owner turn completes after memory alias rotation").toBe(true);
    expect(test.prompts()[2]?.names).not.toEqual(test.prompts()[1]?.names);
    expect(test.shims().at(-1)?.endpoint).not.toBe(earlier);
    expect(test.calls.map(call => call.generation)).toEqual(["3"]);
    expect(test.engines()).toHaveLength(2);
  });

  it.each(["parked line", "engine crash"] as const)("W4/W8 %s closes shims and listener, then the next turn answers", async cause => {
    const test = await start();
    await test.send();
    await test.send();
    expect(test.engines(), "W4/W8 reused the engine before exercising the parked case").toHaveLength(1);
    const [engine] = test.engines();
    const shims = test.shims();
    expect(shims).toHaveLength(2);
    expect(shims.every(shim => existsSync(shim.endpoint) && pidAlive(shim.pid))).toBe(true);
    if (cause === "parked line") {
      test.mode("parked-call");
      await expect.poll(() => test.rows("parked")).toEqual(["sent"]);
    } else process.kill(engine!, "SIGKILL");
    await expect.poll(() => shims.filter(shim => existsSync(shim.endpoint) || pidAlive(shim.pid)).length,
      { message: "W4/W8 no kept endpoints or shims survive", timeout: 4_000 }).toBe(0);
    expect(pidAlive(engine!)).toBe(false);
    expect(test.calls).toEqual([]);
    expect((await test.send({ text: "call-agents" })).ok).toBe(true);
    expect(test.engines()).toHaveLength(2);
    expect(test.calls.map(call => call.generation)).toEqual(["3"]);
  });

  it.each(["new-before-prompt", "new-during-prompt"] as const)("W5 %s on an adopted listener retires the engine", async mode => {
    const test = await start();
    await test.send();
    await test.send();
    expect(test.engines(), "W5 reused the engine before attempting a new shim").toHaveLength(1);
    const [engine] = test.engines();
    const endpoint = test.shims().at(-1)!.endpoint;
    const turn = await test.send({ mode, text: mode === "new-before-prompt" ? "call-agents" : undefined });
    expect(turn.ok).toBe(true);
    if (mode === "new-before-prompt") {
      expect(test.prompts().at(-1)?.pid, "W5 a new connection before the prompt requires a fresh engine").not.toBe(engine);
      expect(test.shims().at(-1)?.endpoint).not.toBe(endpoint);
      const requests = test.rows<number>("requests");
      expect(requests.length).toBeGreaterThan(1);
      expect(new Set(requests).size, "a timer from the old engine could remove a new request").toBe(requests.length);
      expect(test.calls.map(call => call.generation)).toEqual(["3"]);
      expect(test.agents(), "W5 the replacement uses the already-started backing process").toHaveLength(3);
    } else {
      await expect.poll(() => pidAlive(engine!), { message: "W5 a new connection during the prompt makes the engine unfit" }).toBe(false);
      expect((await test.send()).ok).toBe(true);
      expect(test.engines()).toHaveLength(2);
    }
  });

  it("W6 a silent backing child uses one deadline from the owner send", async () => {
    vi.stubEnv("MURAGE_ACP_MCP_READY_MS", "3000");
    vi.stubEnv("MURAGE_ACP_MCP_OWN_READY_MS", "1500");
    vi.stubEnv("MURAGE_MCP_RECOVERY_MS", "3000");
    vi.stubEnv("MURAGE_MCP_RECONNECT_WAIT_MS", "3000");
    const test = await start();
    await test.send();
    await test.send();
    expect(test.engines(), "W6 reused the engine before a backing child went silent").toHaveLength(1);
    const fallback = await test.send({ silent: true, text: "call-agents" });
    setWarmAcpReuseSource(() => ({ warmAcpReuse: false }));
    const cold = await test.send({ silent: true, text: "call-agents" });
    console.info("W6 milliseconds from send", { fallback: Math.round(fallback.ms), cold: Math.round(cold.ms) });
    expect(fallback.ms, "W6 elapsed from send stays within one cold mount wait plus 1 s").toBeLessThanOrEqual(cold.ms + 1_000);
    expect([fallback.ok, cold.ok]).toEqual([true, true]);
    expect(test.calls.map(call => call.generation), "W6 silence on memory must leave the ready agents tool callable").toEqual(["3", "4"]);
  }, 20_000);
});
