// The engines whose tools Murage runs itself (Grok, MiniMax, OpenAI-compatible): one odd or broken server of the owner costs only itself,
// as on Claude and Codex (owner-server-faults-1028.test.ts). Real driver, real wrapper, real server; only the model's answers are scripted.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { ProviderInstance } from "../contracts.ts";
import { ensureDirs } from "../config.ts";
import { SPAWNED_PROXIES } from "../proxy-paths.ts";
import { fixtureBotFolder } from "../testing/bot-folder-fixture.ts";
import { recordEvents } from "../testing/events.ts";
import { fixtureMountTurn } from "../testing/mcp-admission-fixture.ts";
import { resetToldDownServersForTests } from "./cli-mount-relay.ts";
import { GrokDriver } from "./grok.ts";
import { MinimaxDriver } from "./minimax.ts";
import { OpenAICompatDriver } from "./openai-compat.ts";

const SERVER = fileURLToPath(new URL("../testing/owner-server-1028.mjs", import.meta.url));
const owner = (name: string, mode: string) => ({ command: process.execPath, env: {},
  args: [SPAWNED_PROXIES.wipeMcp, name, JSON.stringify({ command: process.execPath, args: [SERVER, mode, join(tmpdir(), "murage-asked-1028")] })] });
const KEY = "fixture-only";
const DRIVERS = {
  grok: () => GrokDriver.create({ instanceId: "grok-1028", displayName: "Fixture", environment: { XAI_API_KEY: KEY }, enabled: true,
    config: { url: "https://grok.invalid/v1", apiKeyEnv: "XAI_API_KEY" } }),
  minimax: () => MinimaxDriver.create({ instanceId: "minimax-1028", displayName: "Fixture", environment: { MINIMAX_API_KEY: KEY }, enabled: true,
    config: MinimaxDriver.decodeConfig({ url: "https://minimax.invalid/v1" }) }),
  "openai-compat": () => OpenAICompatDriver.create({ instanceId: "compat-1028", displayName: "Fixture", environment: {}, enabled: true,
    config: OpenAICompatDriver.decodeConfig({ url: "https://compat.invalid/v1", key: KEY, model: "test-model" }) }),
};
const stream = (delta: unknown, finish: string) => new Response([{ delta }, { delta: {}, finish_reason: finish }]
  .map(choice => `data: ${JSON.stringify({ choices: [choice] })}\n\n`).join("") + "data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });

describe.each(["grok", "minimax", "openai-compat"] as const)("%s", engine => {
  let instance: ProviderInstance, bodies: Array<Record<string, any>>, calls: string[];
  beforeEach(async () => {
    resetToldDownServersForTests();
    ensureDirs();
    vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
      if (!String(input instanceof Request ? input.url : input).endsWith("/chat/completions")) return new Response("", { status: 404 });
      bodies.push(JSON.parse(String(init?.body)));
      return bodies.length > 1 ? stream({ content: "done" }, "stop") : stream({ tool_calls: calls.map((name, index) =>
        ({ index, id: `call-${index}`, type: "function", function: { name, arguments: "{}" } })) }, "tool_calls");
    });
    instance = await DRIVERS[engine]();
  });
  afterEach(async () => { await instance.dispose(); vi.unstubAllGlobals(); });
  /** One reply in which the model calls these tools and then answers. */
  const reply = async (mode: string, wanted: string[]) => {
    bodies = []; calls = wanted;
    const refused = vi.fn(), recorder = recordEvents(instance.adapter);
    const off = instance.adapter.onEvent(event => {
      if (event.type === "request.opened") setImmediate(() => void instance.adapter.respondToRequest(event.threadId, (event as unknown as { requestId: string }).requestId, { behavior: "allow" }));
    });
    try {
      const { turnId } = await instance.adapter.sendTurn(fixtureMountTurn({ threadId: `chat-1028-${engine}`, text: "fixture", cwd: fixtureBotFolder(), hostPowerOwnerTurn: true,
        integrations: { custom: { healthy: owner("healthy", "ok"), notes: owner("notes", mode) } } } as never, refused, { ownerTurn: true }));
      const done = await recorder.until(event => event.type === "turn.completed" && event.turnId === turnId, 20_000) as { ok: boolean };
      return { ok: done.ok, refused: refused.mock.calls.length,
        results: (bodies[1]?.messages ?? []).filter((message: any) => message.role === "tool").map((message: any) => JSON.parse(message.content).ok),
        notices: recorder.events.filter(event => event.type === "runtime.error").map(event => (event as { message: string }).message) };
    } finally { off(); recorder.stop(); }
  };

  it.each(["ok", "repeat-id", "reuse-id"])("a server with %s is used like any other", async mode => {
    expect(await reply(mode, ["notes_lookup", "healthy_lookup"])).toEqual({ ok: true, refused: 0, results: [true, true], notices: [] });
  }, 40_000);

  it.each(["bad-param", "dated-param"])("a call refused with a list of what is supported (%s) leaves the server answering the next call", async mode => {
    expect(await reply(mode, ["notes_lookup", "notes_lookup"])).toEqual({ ok: true, refused: 0, results: [false, true], notices: [] });
  }, 40_000);

  it.each(["init-other-code", "init-format-list"])("a start refused for another reason (%s) is not read as a newer protocol", async mode => {
    expect(await reply(mode, ["healthy_lookup"])).toEqual({ ok: true, refused: 0, results: [true],
      notices: ["The notes tools could not start (it answered with an error), so this turn runs without them."] });
  }, 40_000);

  it.each([["exit", "its program closed by itself"], ["bad-answer", "it sent an answer Murage could not read"],
    ["modern-only", "it needs a newer kind of tool connection than Murage has"], ["silent-list", "it did not answer"],
  ])("a server that fails at its start (%s) is left out, and the owner reads why", async (mode, why) => {
    expect(await reply(mode, ["healthy_lookup"])).toEqual({ ok: true, refused: 0, results: [true],
      notices: [`The notes tools could not start (${why}), so this turn runs without them.`] });
  }, 40_000);

  it("two failed calls still show two failed steps but name the lost server only once", async () => {
    const events = recordEvents(instance.adapter);
    try {
      const first = await reply("exit-on-call", ["notes_lookup"]);
      const second = await reply("exit-on-call", ["notes_lookup"]);
      expect(events.events.filter(event => event.type === "item.completed" && event.itemType === "tool" && event.ok === false)).toHaveLength(2);
      expect(first.notices).toEqual(["Murage couldn't use the notes (its program closed by itself) for this reply."]);
      expect(second.notices).toEqual([]);
    } finally { events.stop(); }
  }, 40_000);

  it.each([["exit-on-call", "its program closed by itself"], ["bad-call", "it sent an answer Murage could not read"],
  ])("a server that fails in the middle of the reply (%s) costs only its own call, and the owner reads why", async (mode, why) => {
    expect(await reply(mode, ["notes_lookup", "healthy_lookup"])).toEqual({ ok: true, refused: 0, results: [false, true],
      notices: [`Murage couldn't use the notes (${why}) for this reply.`] });
  }, 40_000);
});
