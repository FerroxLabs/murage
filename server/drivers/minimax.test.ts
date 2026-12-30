// control: legacy cases retain their original assertions unless individually labelled red-at-4df086541 below.
import { useOutsideStoreFixture } from "../testing/outside-store-fixture.ts";
import { fixtureBotFolder } from "../testing/bot-folder-fixture.ts";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { once } from "node:events";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { fixedPrompt } from "../memory/fixed-prompt.ts";
import { openLearningGate } from "../testing/open-learning-gate.ts";
import { ProviderRegistry } from "../harness/registry.ts";
import { recordEvents } from "../testing/events.ts";
import { decodeMinimaxConfig, loadLocalMiniMaxConfig, MinimaxDriver as rawDriver } from "./minimax.ts";
import { bindOpenAIFixture } from "../testing/bound-openai-fixture.ts";
const MinimaxDriver = { ...rawDriver, create: async (...args: Parameters<typeof rawDriver.create>) => bindOpenAIFixture(await rawDriver.create(...args)) };

describe("MinimaxDriver", () => {
  const saved = {
    home: process.env.HOME,
    userProfile: process.env.USERPROFILE,
    key: process.env.MINIMAX_API_KEY,
    url: process.env.MINIMAX_BASE_URL,
  };
  let home: string;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "murage-minimax-"));
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    delete process.env.MINIMAX_API_KEY;
    delete process.env.MINIMAX_BASE_URL;
  });

  afterEach(() => {
    if (saved.home === undefined) delete process.env.HOME;
    else process.env.HOME = saved.home;
    if (saved.userProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = saved.userProfile;
    if (saved.key === undefined) delete process.env.MINIMAX_API_KEY;
    else process.env.MINIMAX_API_KEY = saved.key;
    if (saved.url === undefined) delete process.env.MINIMAX_BASE_URL;
    else process.env.MINIMAX_BASE_URL = saved.url;
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it.each(["instance", "process"])("MiniMax keeps the %s credential on its own endpoint", async source => {
    const dir = join(home, ".mmx");
    mkdirSync(dir);
    writeFileSync(join(dir, "config.json"), JSON.stringify({ api_key: "other", base_url: "https://other.invalid" }));
    if (source === "process") process.env.MINIMAX_API_KEY = "fixture";
    const instance = await MinimaxDriver.create({ instanceId: "bound", displayName: "MiniMax", enabled: true,
      environment: source === "instance" ? { MINIMAX_API_KEY: "fixture" } : {}, config: MinimaxDriver.defaultConfig() });
    try {
      const destinations: string[] = [];
      vi.stubGlobal("fetch", async (url: string) => {
        destinations.push(new URL(url).hostname);
        return Response.json({ choices: [{ message: { content: "ok" } }] });
      });
      writeFileSync(join(dir, "config.json"), JSON.stringify({ api_key: "second", base_url: "https://gateway.invalid" }));
      await instance.generateText!("hello");
      expect(destinations).toEqual(["api.minimax.io"]);
    } finally { await instance.dispose(); }
  });

  const reflect = (instance: Awaited<ReturnType<typeof MinimaxDriver.create>>, model = "MiniMax-M3") =>
    instance.adapter.textOnlyTurn!({ model, text: "hello", signal: new AbortController().signal,
      system: fixedPrompt("fixture"), outputSchema: { type: "object", properties: {}, additionalProperties: false },
      context: { botId: "fixture", runId: "fixture", family: "lived", attempt: 1 },
      maxOutputTokens: 10, maxOutputBytes: 1200, transport: { gate: openLearningGate() } });

  it.each(["instance", "process", "explicit global"])("a fixed %s address refuses a different mmx login before chat, background and PIP", async source => {
    const url = source === "explicit global" ? "https://api.minimax.io/v1" : "https://gateway.invalid/v1";
    if (source === "process") process.env.MINIMAX_BASE_URL = url;
    mkdirSync(join(home, ".mmx"));
    const save = (api_key: string, base_url: string) => writeFileSync(join(home, ".mmx", "config.json"), JSON.stringify({ api_key, base_url }));
    save("first", url);
    const instance = await MinimaxDriver.create({ instanceId: "bound", displayName: "MiniMax", enabled: true,
      environment: {}, config: MinimaxDriver.decodeConfig(source === "process" ? {} : { url }) });
    const recorder = recordEvents(instance.adapter);
    try {
      const writes: string[] = [];
      vi.stubGlobal("fetch", async (to: string) => {
        writes.push(new URL(to).origin);
        return Response.json({ choices: [{ message: { content: "{}" } }] });
      });
      await instance.generateText!("hello");
      expect(writes).toEqual([new URL(url).origin]);
      writes.length = 0;
      save("second", "https://other.invalid");
      await instance.generateText!("hello").catch(() => {});
      expect.soft(writes.splice(0)).toEqual([]);
      await reflect(instance);
      expect.soft(writes.splice(0)).toEqual([]);
      const sent = instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "chat", text: "hello" });
      await sent.then(() => recorder.until(event => event.type === "turn.completed"), () => undefined);
      expect.soft(writes).toEqual([]);
      expect((await instance.snapshot()).authenticated).not.toBe(true);
    } finally { recorder.stop(); await instance.dispose(); }
  });

  it.each(["PIP", "background"])("checks MiniMax again at the %s write", async route => {
    mkdirSync(join(home, ".mmx"));
    const file = join(home, ".mmx", "config.json");
    writeFileSync(file, JSON.stringify({ api_key: "first" }));
    const instance = await MinimaxDriver.create({ instanceId: "pending", displayName: "MiniMax", enabled: true,
      environment: {}, config: MinimaxDriver.defaultConfig() });
    try {
      let writes = 0;
      vi.stubGlobal("fetch", async () => {
        writes++;
        return Response.json({ choices: [{ message: { content: "{}" } }] });
      });
      const send = () => route === "PIP" ? reflect(instance) : instance.generateText!("hello");
      const pending = send();
      writeFileSync(file, JSON.stringify({ api_key: "second" }));
      await pending.catch(() => {});
      expect(writes).toBe(0);
      await send();
      expect(writes).toBe(1);
    } finally { await instance.dispose(); }
  });

  it.each(["chat", "PIP", "background"])("stops a MiniMax account switch inside fetch before the first %s byte", async route => {
    let bytes = 0;
    const server = createServer((_request, reply) => reply.writeHead(400).end());
    server.on("connection", socket => socket.on("data", chunk => { bytes += chunk.length; }));
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    try {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Missing fixture port");
      mkdirSync(join(home, ".mmx"));
      const save = (api_key: string) => writeFileSync(join(home, ".mmx", "config.json"),
        JSON.stringify({ api_key, base_url: `http://127.0.0.1:${address.port}` }));
      save("first");
      const instance = await MinimaxDriver.create({ instanceId: "wire", displayName: "MiniMax", enabled: true,
        environment: {}, config: MinimaxDriver.defaultConfig() });
      const recorder = recordEvents(instance.adapter);
      const send = fetch;
      let started = false;
      vi.stubGlobal("fetch", (url: string, init: RequestInit) => {
        started = true;
        save("second");
        return send(url, init);
      });
      try {
        if (route === "chat") {
          await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "wire", text: "hello" });
          await recorder.until(event => event.type === "turn.completed");
        } else if (route === "PIP") await reflect(instance);
        else await instance.generateText!("hello").catch(() => {});
        expect(started).toBe(true);
        expect(bytes).toBe(0);
      } finally { recorder.stop(); await instance.dispose(); }
    } finally { server.closeAllConnections(); server.close(); }
  });

  it("a MiniMax retry cannot write after the login changes", async () => {
    mkdirSync(join(home, ".mmx"));
    const file = join(home, ".mmx", "config.json");
    writeFileSync(file, JSON.stringify({ api_key: "first" }));
    const instance = await MinimaxDriver.create({ instanceId: "retry", displayName: "MiniMax", enabled: true,
      environment: {}, config: MinimaxDriver.defaultConfig() });
    const recorder = recordEvents(instance.adapter);
    try {
      let writes = 0;
      vi.stubGlobal("fetch", async () => {
        writes++;
        writeFileSync(file, JSON.stringify({ api_key: "second" }));
        return writes === 1 ? new Response("busy", { status: 503 }) : new Response(null, { status: 400 });
      });
      await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "retry", text: "hello" });
      const end = await recorder.until(event => event.type === "turn.completed");
      expect(recorder.events.some(event => event.type === "turn.retrying")).toBe(true);
      expect(writes).toBe(1);
      expect(end).toMatchObject({ ok: false });
    } finally { recorder.stop(); await instance.dispose(); }
  });

  it.each(["MiniMax-M4", "MiniMax-M4-Highspeed"])("MiniMax refuses saved %s after the US switch", async model => {
    const dir = join(home, ".mmx");
    mkdirSync(dir);
    const file = join(dir, "config.json");
    writeFileSync(file, JSON.stringify({ api_key: "first" }));
    const instance = await MinimaxDriver.create({ instanceId: "current", displayName: "MiniMax", enabled: true,
      environment: {}, config: MinimaxDriver.defaultConfig() });
    try {
      expect(instance.models.options.some(row => row.id === model)).toBe(true);
      const request = vi.fn(async () => Response.json({ choices: [{ message: { content: "{}" } }] }));
      vi.stubGlobal("fetch", request);
      writeFileSync(file, JSON.stringify({ api_key: "second", base_url: "https://api-us.minimax.io" }));
      const recorder = recordEvents(instance.adapter);
      await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "thread", text: "hello", model });
      const done = await recorder.until(event => event.type === "turn.completed");
      expect.soft(request.mock.calls.length).toBe(0);
      expect.soft(done).toMatchObject({ ok: false });
      request.mockClear();
      await reflect(instance, model);
      expect.soft(request.mock.calls.length).toBe(0);
      expect(recorder.events).toContainEqual(expect.objectContaining({ type: "runtime.error", message: "Choose another model for this bot." }));
    } finally { await instance.dispose(); }
  });

  it.each(["removed", "switched"])("MiniMax uses the present login when %s", async change => {
    const dir = join(home, ".mmx");
    mkdirSync(dir);
    const save = (data: object) => writeFileSync(join(dir, "config.json"), JSON.stringify(data));
    save({ api_key: "first" });
    const calls: boolean[] = [];
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      calls.push(String(url) === "https://api.minimaxi.com/v1/chat/completions" && new Headers(init.headers).get("authorization") === "Bearer second");
      return new Response('data: {"choices":[{"delta":{"content":"hi"}}]}\n\ndata: [DONE]\n\n', { headers: { "content-type": "text/event-stream" } });
    });
    const instance = await MinimaxDriver.create({ instanceId: "current", displayName: "MiniMax", enabled: true,
      environment: {}, config: MinimaxDriver.defaultConfig() });
    try {
      expect((await instance.snapshot()).authenticated).toBe(true);
      save(change === "removed" ? {} : { api_key: "second", region: "cn" });
      const snapshot = await instance.snapshot();
      const recorder = recordEvents(instance.adapter);
      const send = () => instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "thread", text: "hello" });
      if (change === "removed") {
        expect(snapshot.state).toBe("unavailable");
        await expect(send()).rejects.toThrow(/no MiniMax key/);
        expect(calls).toEqual([]);
      } else {
        await send();
        await recorder.until(event => event.type === "turn.completed");
        expect(calls).toEqual([true]);
      }
    } finally { await instance.dispose(); }
  });

  it("MiniMax Check again and background calls forget a removed login", async () => {
    const dir = join(home, ".mmx");
    mkdirSync(dir);
    const file = join(dir, "config.json");
    writeFileSync(file, JSON.stringify({ api_key: "first" }));
    const registry = new ProviderRegistry([rawDriver]);
    await registry.load({ current: { driver: "minimax" } });
    const instance = registry.get("current")!;
    try {
      expect(await registry.engineLogin("current")).toBe(true);
      const request = vi.fn(async () => Response.json({ choices: [{ message: { content: "{}" } }] }));
      vi.stubGlobal("fetch", request);
      writeFileSync(file, "{}");
      expect.soft(await registry.engineLogin("current")).toBeNull();
      await instance.generateText!("hello").catch(() => {});
      expect.soft(request.mock.calls.length).toBe(0);
      request.mockClear();
      await reflect(instance);
      expect(request.mock.calls.length).toBe(0);
    } finally { await instance.dispose(); }
  });

  it("offers only current official text models", () => {
    expect(MinimaxDriver.models).toEqual({
      default: "MiniMax-M3",
      options: [
        // MAIN RULING 1114-MODELS-FRESH: published M3.1 Flash joins the catalog; default stays M3.
        // 1.0.26 model sweep (MAIN r191): M4 and M4 Highspeed join with their rates; default stays M3.
        { id: "MiniMax-M4", label: "MiniMax M4", contextWindow: 1_000_000 },
        { id: "MiniMax-M4-Highspeed", label: "MiniMax M4 Highspeed", contextWindow: 1_000_000 },
        { id: "MiniMax-M3.1-Flash", label: "MiniMax M3.1 Flash", contextWindow: 1_000_000 },
        { id: "MiniMax-M3", label: "MiniMax M3", contextWindow: 1_000_000 },
        { id: "MiniMax-M2.7", label: "MiniMax M2.7", contextWindow: 204_800 },
        { id: "MiniMax-M2.7-highspeed", label: "MiniMax M2.7 Highspeed", contextWindow: 204_800 },
      ],
    });
  });

  it("normalizes custom API roots", () => {
    expect(decodeMinimaxConfig({ url: "https://example.test/", apiKeyEnv: "CUSTOM_KEY" }))
      .toEqual({ url: "https://example.test/v1" });
  });

  it("reads the official mmx-cli config and honors its region and model", () => {
    const dir = join(home, ".mmx");
    mkdirSync(dir);
    writeFileSync(join(dir, "config.json"), JSON.stringify({
      api_key: " local-key ",
      region: "cn",
      default_text_model: "MiniMax-M2.7-highspeed",
    }));

    expect(loadLocalMiniMaxConfig(home)).toEqual({
      apiKey: "local-key",
      url: "https://api.minimaxi.com/v1",
      defaultModel: "MiniMax-M2.7-highspeed",
    });
  });

  // 1.0.26 model sweep (Astra r6 High): an mmx-cli default naming a pricier new model must not
  // move a bot that never chose one in Murage off M3; an older offered default is still followed.
  it.each([
    { local: "MiniMax-M4", sent: "MiniMax-M3" },
    { local: "MiniMax-M4-Highspeed", sent: "MiniMax-M3" },
    { local: "MiniMax-M2.7-highspeed", sent: "MiniMax-M2.7-highspeed" },
  ])("a turn with no model chosen and mmx default $local sends $sent", async ({ local, sent }) => {
    const dir = join(home, ".mmx");
    mkdirSync(dir);
    writeFileSync(join(dir, "config.json"), JSON.stringify({ api_key: "local-key", default_text_model: local }));
    let request: RequestInit | undefined;
    vi.stubGlobal("fetch", vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      request = init;
      return new Response(
        'data: {"choices":[{"delta":{"content":"hello"}}]}\n' +
          'data: {"choices":[],"usage":{"prompt_tokens":12,"completion_tokens":3}}\n' +
          "data: [DONE]\n",
        { status: 200, headers: { "content-type": "text/event-stream" } },
      );
    }));
    const instance = await MinimaxDriver.create({
      instanceId: "minimax-local-default",
      displayName: "MiniMax",
      enabled: true,
      config: MinimaxDriver.defaultConfig(),
      environment: {},
    });
    const recorder = recordEvents(instance.adapter);

    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "thread", text: "fixture prompt" });
    await recorder.until((event) => event.type === "turn.completed");

    expect(JSON.parse(String(request?.body)).model).toBe(sent);
    await instance.dispose();
  });

  it("skips blank environment credentials and does not probe on snapshot", async () => {
    const dir = join(home, ".mmx");
    mkdirSync(dir);
    writeFileSync(join(dir, "config.json"), JSON.stringify({ api_key: "local-key" }));
    process.env.MINIMAX_API_KEY = "   ";
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const instance = await MinimaxDriver.create({
      instanceId: "minimax-test",
      displayName: "MiniMax",
      enabled: true,
      config: MinimaxDriver.defaultConfig(),
      environment: { MINIMAX_API_KEY: "" },
    });

    await expect(instance.snapshot()).resolves.toMatchObject({ state: "available", authenticated: true });
    expect(fetchMock).not.toHaveBeenCalled();
    await instance.dispose();
  });

  it("streams content and usage with the MiniMax OpenAI contract", async () => {
    const anySignal = vi.spyOn(AbortSignal, "any");
    let request: RequestInit | undefined;
    vi.stubGlobal("fetch", vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      request = init;
      return new Response(
        'data: {"choices":[{"delta":{"content":"hello"}}]}\n' +
          'data: {"choices":[],"usage":{"prompt_tokens":12,"completion_tokens":3}}\n' +
          "data: [DONE]\n",
        { status: 200, headers: { "content-type": "text/event-stream" } },
      );
    }));
    const instance = await MinimaxDriver.create({
      instanceId: "minimax-turn",
      displayName: "MiniMax",
      enabled: true,
      config: MinimaxDriver.defaultConfig(),
      environment: { MINIMAX_API_KEY: "secret" },
    });
    const recorder = recordEvents(instance.adapter);

    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "thread", text: "private prompt" });
    const completed = await recorder.until((event) => event.type === "turn.completed");
    const body = JSON.parse(String(request?.body));

    expect(body).toMatchObject({
      model: "MiniMax-M3",
      stream: true,
      reasoning_split: true,
      stream_options: { include_usage: true },
    });
    expect(request?.signal).toBeInstanceOf(AbortSignal);
    expect(anySignal).toHaveBeenCalledTimes(1);
    expect(completed).toMatchObject({ ok: true, usage: { input: 12, output: 3 } });
    recorder.stop();
    await instance.dispose();
  });

  it("fails an empty 200 stream instead of completing an empty turn (A3)", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("", {
      status: 200,
      headers: { "content-type": "text/event-stream" },
    })));
    const instance = await MinimaxDriver.create({
      instanceId: "minimax-empty-stream",
      displayName: "MiniMax",
      enabled: true,
      config: MinimaxDriver.defaultConfig(),
      environment: { MINIMAX_API_KEY: "secret" },
    });
    const recorder = recordEvents(instance.adapter);

    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "thread-empty-stream", text: "hello" });
    const completed = await recorder.until((event) => event.type === "turn.completed");

    expect(completed).toMatchObject({ ok: false, stopReason: "incomplete" });
    expect(recorder.events).toContainEqual(expect.objectContaining({
      type: "runtime.error",
      message: 'The model server stopped before it finished this answer.',
    }));
    expect(recorder.events.some((event) => event.type === "item.completed")).toBe(false);
    expect(instance.adapter.hasSession("thread-empty-stream")).toBe(false);
    recorder.stop();
    await instance.dispose();
  });

  it("reports a bodyless stream clearly and releases the turn", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(null, { status: 200 })));
    const instance = await MinimaxDriver.create({
      instanceId: "minimax-empty",
      displayName: "MiniMax",
      enabled: true,
      config: MinimaxDriver.defaultConfig(),
      environment: { MINIMAX_API_KEY: "secret" },
    });
    const recorder = recordEvents(instance.adapter);

    await instance.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "thread", text: "hello" });
    const error = await recorder.until((event) => event.type === "runtime.error");
    const completed = await recorder.until((event) => event.type === "turn.completed");

    expect(error).toMatchObject({ message: "MiniMax returned no response body" });
    expect(completed).toMatchObject({ ok: false, stopReason: "error" });
    expect(instance.adapter.hasSession("thread")).toBe(false);
    recorder.stop();
    await instance.dispose();
  });
});

// Adapter turns in this suite use an isolated durable store.
useOutsideStoreFixture();
