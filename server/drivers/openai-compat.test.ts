// control: legacy cases retain their original assertions unless individually labelled red-at-4df086541 below.
import { useOutsideStoreFixture } from "../testing/outside-store-fixture.ts";
import { fixtureBotFolder } from "../testing/bot-folder-fixture.ts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { recordEvents } from "../testing/events.ts";
import { OpenAICompatDriver as rawDriver } from "./openai-compat.ts";
import { bindOpenAIFixture } from "../testing/bound-openai-fixture.ts";
// control: preserve driver configuration and assertions; admit isolated turns.
const OpenAICompatDriver = { ...rawDriver, create: async (...args: Parameters<typeof rawDriver.create>) => bindOpenAIFixture(await rawDriver.create(...args)) };

describe("OpenAICompatDriver", () => {
  const savedUrl = process.env.OPENAI_COMPAT_URL;
  const savedKey = process.env.OPENAI_COMPAT_API_KEY;

  beforeEach(() => {
    delete process.env.OPENAI_COMPAT_URL;
    delete process.env.OPENAI_COMPAT_API_KEY;
  });

  afterEach(() => {
    if (savedUrl === undefined) delete process.env.OPENAI_COMPAT_URL;
    else process.env.OPENAI_COMPAT_URL = savedUrl;
    if (savedKey === undefined) delete process.env.OPENAI_COMPAT_API_KEY;
    else process.env.OPENAI_COMPAT_API_KEY = savedKey;
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it.each([false, true])("keyless catalog keeps only local choices with Ollama %s", async running => {
    vi.stubGlobal("fetch", async (url: string) => {
      if (!running || !String(url).includes(":11434")) throw new TypeError("refused");
      return Response.json({ data: [{ id: "fixture" }] });
    });
    const instance = await OpenAICompatDriver.create({ instanceId: "keyless", displayName: "Compatible", enabled: true,
      config: OpenAICompatDriver.defaultConfig(), environment: { MURAGE_PROBE_LOCAL_INJECT: "1" } });
    try {
      await instance.refreshModels?.();
      expect.soft((await instance.snapshot()).authenticated).not.toBe(true);
      expect(instance.models.options.map(row => row.id)).toEqual(running ? ["ollama::fixture"] : []);
      expect(instance.models.default).toBe(running ? "ollama::fixture" : "");
      expect((await instance.snapshot()).state).toBe(running ? "available" : "unavailable");
    } finally { await instance.dispose(); }
  });

  it("registers with the openai-compat kind and a display name", () => {
    expect(OpenAICompatDriver.driverKind).toBe("openai-compat");
    expect(OpenAICompatDriver.metadata.displayName).toMatch(/OpenRouter|Groq/);
  });

  it("falls back to the OpenRouter endpoint by default", () => {
    const cfg = OpenAICompatDriver.defaultConfig();
    expect(cfg.url).toBe("https://openrouter.ai/api/v1");
    expect(cfg.apiKeyEnv).toBe("OPENAI_COMPAT_API_KEY");
  });

  it("honours an explicit url and apiKeyEnv override", () => {
    const cfg = OpenAICompatDriver.decodeConfig({
      url: "https://api.groq.com/openai/v1/",
      apiKeyEnv: "GROQ_KEY",
    });
    expect(cfg.url).toBe("https://api.groq.com/openai/v1");
    expect(cfg.apiKeyEnv).toBe("GROQ_KEY");
  });

  it("reports unavailable without an API key", async () => {
    const inst = await OpenAICompatDriver.create({
      instanceId: "test-1",
      displayName: "Free",
      enabled: true,
      config: { url: "https://openrouter.ai/api/v1", apiKeyEnv: "OPENAI_COMPAT_API_KEY" },
      environment: {},
    });
    const snap = await inst.snapshot();
    expect(snap.state).toBe("unavailable");
    await inst.dispose();
  });

  // 0.1.52 spec E4: a keyless server on this machine no longer needs a fake
  // key. Only loopback qualifies; a LAN or hosted endpoint still needs one.
  it("accepts a keyless loopback endpoint and presents only a placeholder to it", async () => {
    const seen: Array<{ url: string; auth: string | null }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string | URL, init?: RequestInit) => {
        seen.push({ url: String(url), auth: new Headers(init?.headers).get("authorization") });
        return new Response(JSON.stringify({ data: [{ id: "qwen3:8b" }] }), { status: 200 });
      }),
    );
    const inst = await OpenAICompatDriver.create({
      instanceId: "local-1",
      displayName: "Local",
      enabled: true,
      config: { url: "http://127.0.0.1:11434/v1", apiKeyEnv: "OPENAI_COMPAT_API_KEY" },
      environment: {},
    });
    expect((await inst.snapshot()).state).not.toBe("unavailable");
    await vi.waitFor(() => expect(seen.length).toBeGreaterThan(0));
    expect(seen[0]).toEqual({ url: "http://127.0.0.1:11434/v1/models", auth: "Bearer local" });
    await inst.dispose();

    const lan = await OpenAICompatDriver.create({
      instanceId: "lan-1",
      displayName: "LAN",
      enabled: true,
      config: { url: "http://192.168.1.20:8000/v1", apiKeyEnv: "OPENAI_COMPAT_API_KEY" },
      environment: {},
    });
    expect((await lan.snapshot()).state).toBe("unavailable");
    await lan.dispose();
  });

  // A model that failed the Local models tools test (e.g. a role-play model)
  // can still chat here: this driver lists Local models rows, answers for
  // them without an endpoint key, and sends them to that server. No tool
  // server is mounted on this turn, so the body carries no tools; the turn
  // with a mounted server is in openai-chat-tools.test.ts.
  it("chats with a Local models server model without a key (no tool server mounted, so no tools in the body)", async () => {
    const chats: Array<{ url: string; auth: string | null; body: Record<string, unknown> }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        if (url === "http://127.0.0.1:11434/v1/models") {
          return new Response(JSON.stringify({ data: [{ id: "companion:latest" }] }), { status: 200 });
        }
        if (url === "http://127.0.0.1:11434/v1/chat/completions") {
          chats.push({ url, auth: new Headers(init?.headers).get("authorization"), body: JSON.parse(String(init?.body)) });
          return new Response('data: {"choices":[{"delta":{"content":"hi there"}}]}\n' + "data: [DONE]\n", {
            status: 200,
            headers: { "content-type": "text/event-stream" },
          });
        }
        if (url.startsWith("https://openrouter.ai")) throw new Error(`unexpected cloud request: ${url}`);
        return new Response("", { status: 404 });
      }),
    );
    const inst = await OpenAICompatDriver.create({
      instanceId: "companion",
      displayName: "Companion",
      enabled: true,
      config: { url: "https://openrouter.ai/api/v1", apiKeyEnv: "OPENAI_COMPAT_API_KEY" },
      environment: { MURAGE_PROBE_LOCAL_INJECT: "1" },
    });
    await vi.waitFor(() => expect(inst.models.options.map((option) => option.id)).toContain("ollama::companion:latest"));
    expect(inst.models.default).toBe("ollama::companion:latest");
    expect((await inst.snapshot()).state).toBe("available");

    const recorder = recordEvents(inst.adapter);
    await inst.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "thread", text: "hello", model: "ollama::companion:latest" });
    const completed = await recorder.until((event) => event.type === "turn.completed");
    expect(completed).toMatchObject({ ok: true });
    expect(chats).toHaveLength(1);
    expect(chats[0]!.auth).toBe("Bearer ollama");
    expect(chats[0]!.body.model).toBe("companion:latest");
    expect(chats[0]!.body).not.toHaveProperty("tools");
    expect(chats[0]!.body).not.toHaveProperty("tool_choice");
    recorder.stop();
    await inst.dispose();
  });

  it("exposes a refreshed model catalog", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(
          JSON.stringify({
            data: [
              { id: "vendor/model-a", name: "Model A" },
              { id: "vendor/model-b" },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      ),
    );
    const inst = await OpenAICompatDriver.create({
      instanceId: "test-models",
      displayName: "Models",
      enabled: true,
      config: { url: "https://example.test/v1", apiKeyEnv: "TEST_KEY" },
      environment: { TEST_KEY: "secret" },
    });

    await inst.refreshModels?.();

    // Every option carries `custom: true`: this engine advertises
    // `access: "custom"`, and the picker renders only custom-flagged options
    // for such engines — an unflagged one is invisible in its own picker.
    expect(inst.models).toEqual({
      default: "vendor/model-a",
      options: [
        { id: "vendor/model-a", label: "Model A", custom: true },
        { id: "vendor/model-b", label: "vendor/model-b", custom: true },
      ],
    });
    await inst.dispose();
  });

  it("includes streamed token totals and bounds the cancellable stream", async () => {
    const anySignal = vi.spyOn(AbortSignal, "any");
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request) => {
        const url = String(input);
        if (url.endsWith("/models")) return new Response(JSON.stringify({ data: [] }), { status: 200 });
        return new Response(
          'data: {"choices":[{"delta":{"content":"hello"}}]}\n' +
            'data: {"choices":[],"usage":{"prompt_tokens":12,"completion_tokens":3}}\n' +
            "data: [DONE]\n",
          { status: 200, headers: { "content-type": "text/event-stream" } },
        );
      }),
    );
    const inst = await OpenAICompatDriver.create({
      instanceId: "test-turn",
      displayName: "Turn",
      enabled: true,
      config: { url: "https://example.test/v1", apiKeyEnv: "TEST_KEY" },
      environment: { TEST_KEY: "secret" },
    });
    const recorder = recordEvents(inst.adapter);

    await inst.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "thread", text: "private prompt", model: "vendor/model" });
    const completed = await recorder.until((event) => event.type === "turn.completed");

    expect(completed).toMatchObject({ ok: true, usage: { input: 12, output: 3 } });
    expect(anySignal).toHaveBeenCalledTimes(1);
    recorder.stop();
    await inst.dispose();
  });

  it("streams reasoning separately and completes only actual assistant text", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request) => {
        if (String(input).endsWith("/models")) {
          return new Response(JSON.stringify({ data: [] }), { status: 200 });
        }
        return new Response(
          'data: {"choices":[{"delta":{"reasoning_content":"thinking"}}]}\n' +
            'data: {"choices":[{"delta":{"content":"answer"}}]}\n' +
            "data: [DONE]\n",
          { status: 200, headers: { "content-type": "text/event-stream" } },
        );
      }),
    );
    const inst = await OpenAICompatDriver.create({
      instanceId: "test-reasoning-stream",
      displayName: "Reasoning",
      enabled: true,
      config: { url: "https://example.test/v1", apiKeyEnv: "TEST_KEY" },
      environment: { TEST_KEY: "secret" },
    });
    const recorder = recordEvents(inst.adapter);

    await inst.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "reasoning-thread", text: "question", model: "vendor/model" });
    await recorder.until((event) => event.type === "turn.completed");

    expect(recorder.events).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: "content.delta", streamKind: "reasoning_text", delta: "thinking" }),
      expect.objectContaining({ type: "content.delta", streamKind: "assistant_text", delta: "answer" }),
      expect.objectContaining({ type: "item.completed", itemType: "assistant_text", text: "answer" }),
    ]));
    expect(recorder.events).not.toContainEqual(
      expect.objectContaining({ type: "item.completed", itemType: "assistant_text", text: "thinking" }),
    );
    recorder.stop();
    await inst.dispose();
  });

  it("uses reasoning as a helper-model fallback when normal content is whitespace", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request) => {
        if (String(input).endsWith("/models")) {
          return new Response(JSON.stringify({ data: [] }), { status: 200 });
        }
        return new Response(JSON.stringify({
          choices: [{ message: { content: "  ", reasoning_content: "usable result" } }],
        }), { status: 200, headers: { "content-type": "application/json" } });
      }),
    );
    const inst = await OpenAICompatDriver.create({
      instanceId: "test-reasoning-helper",
      displayName: "Reasoning helper",
      enabled: true,
      config: { url: "https://example.test/v1", apiKeyEnv: "TEST_KEY" },
      environment: { TEST_KEY: "secret" },
    });

    await expect(inst.generateText?.("question")).resolves.toBe("usable result");
    await inst.dispose();
  });

  it("falls back to reasoning_content when content is empty (streaming)", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request) => {
        if (String(input).endsWith("/models")) {
          return new Response(JSON.stringify({ data: [] }), { status: 200 });
        }
        return new Response(
          'data: {"choices":[{"delta":{"reasoning_content":"thinking through the problem"}}]}\n' +
            'data: {"choices":[{"delta":{"content":""}}]}\n' +
            'data: {"choices":[],"usage":{"prompt_tokens":10,"completion_tokens":5}}\n' +
            "data: [DONE]\n",
          { status: 200, headers: { "content-type": "text/event-stream" } },
        );
      }),
    );
    const inst = await OpenAICompatDriver.create({
      instanceId: "test-reasoning-fallback-stream",
      displayName: "Reasoning Fallback",
      enabled: true,
      config: { url: "https://example.test/v1", apiKeyEnv: "TEST_KEY" },
      environment: { TEST_KEY: "secret" },
    });
    const recorder = recordEvents(inst.adapter);

    await inst.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "thread-rf", text: "prompt", model: "vendor/model" });
    const item = await recorder.until((e) => e.type === "item.completed");
    const completed = await recorder.until((e) => e.type === "turn.completed");

    expect(item).toMatchObject({
      type: "item.completed",
      itemType: "assistant_text",
      text: "thinking through the problem",
    });
    expect(completed).toMatchObject({ ok: true, usage: { input: 10, output: 5 } });

    const deltas = recorder.events.filter((e) => e.type === "content.delta");
    expect(deltas.some((d: any) => d.streamKind === "reasoning_text" && d.delta === "thinking through the problem")).toBe(true);

    recorder.stop();
    await inst.dispose();
  });

  it("fails a turn on an in-band stream error and keeps the partial reply (A3)", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request) => {
        if (String(input).endsWith("/models")) {
          return new Response(JSON.stringify({ data: [] }), { status: 200 });
        }
        // OpenRouter's mid-stream failure shape: HTTP 200 was already sent,
        // so the error arrives as an envelope with finish_reason "error"
        return new Response(
          'data: {"choices":[{"delta":{"content":"partial"}}]}\n' +
            'data: {"error":{"message":"Provider returned error","code":502},"choices":[{"delta":{"content":""},"finish_reason":"error"}]}\n' +
            "data: [DONE]\n",
          { status: 200, headers: { "content-type": "text/event-stream" } },
        );
      }),
    );
    const inst = await OpenAICompatDriver.create({
      instanceId: "test-inband-error",
      displayName: "In-band error",
      enabled: true,
      config: { url: "https://example.test/v1", apiKeyEnv: "TEST_KEY" },
      environment: { TEST_KEY: "secret" },
    });
    const recorder = recordEvents(inst.adapter);

    await inst.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "thread-inband", text: "prompt", model: "vendor/model" });
    const completed = await recorder.until((event) => event.type === "turn.completed");

    expect(completed).toMatchObject({ ok: false, stopReason: "provider_error" });
    expect(recorder.events).toContainEqual(
      expect.objectContaining({ type: "item.completed", itemType: "assistant_text", text: "partial" }),
    );
    expect(recorder.events).toContainEqual(expect.objectContaining({
      type: "runtime.error",
      message: "The model server reported an error part-way through the answer.",
      details: "upstream stream error: Provider returned error, code 502",
    }));
    recorder.stop();
    await inst.dispose();
  });

  it("decodes a default model and provider from config", () => {
    const cfg = OpenAICompatDriver.decodeConfig({
      model: "deepseek/deepseek-v4-flash-0731",
      provider: "fireworks",
    });
    expect(cfg.model).toBe("deepseek/deepseek-v4-flash-0731");
    expect(cfg.provider).toBe("fireworks");
  });

  it("seeds the picker with the configured default model", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({ data: [] }), { status: 200 })),
    );
    const inst = await OpenAICompatDriver.create({
      instanceId: "test-default-model",
      displayName: "Default model",
      enabled: true,
      config: {
        url: "https://openrouter.ai/api/v1",
        apiKeyEnv: "TEST_KEY",
        model: "deepseek/deepseek-v4-flash-0731",
      },
      environment: { TEST_KEY: "secret" },
    });
    expect(inst.models.default).toBe("deepseek/deepseek-v4-flash-0731");
    expect(inst.models.options.some((o) => o.id === "deepseek/deepseek-v4-flash-0731")).toBe(true);
    await inst.dispose();
  });

  it("pins the OpenRouter upstream provider in the request body", async () => {
    let sentBody: any = null;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith("/models")) return new Response(JSON.stringify({ data: [] }), { status: 200 });
        sentBody = JSON.parse(String(init?.body));
        return new Response(
          'data: {"choices":[{"delta":{"content":"hi"}}]}\n' + "data: [DONE]\n",
          { status: 200, headers: { "content-type": "text/event-stream" } },
        );
      }),
    );
    const inst = await OpenAICompatDriver.create({
      instanceId: "test-provider-route",
      displayName: "Provider route",
      enabled: true,
      config: {
        url: "https://openrouter.ai/api/v1",
        apiKeyEnv: "TEST_KEY",
        provider: "fireworks",
      },
      environment: { TEST_KEY: "secret" },
    });
    const recorder = recordEvents(inst.adapter);

    await inst.adapter.sendTurn({ cwd: fixtureBotFolder(),
      threadId: "thread-p",
      text: "prompt",
      model: "deepseek/deepseek-v4-flash-0731",
    });
    await recorder.until((e) => e.type === "turn.completed");

    expect(sentBody?.model).toBe("deepseek/deepseek-v4-flash-0731");
    expect(sentBody?.provider).toEqual({ order: ["fireworks"], allow_fallbacks: false });
    recorder.stop();
    await inst.dispose();
  });

  it("omits provider routing on non-OpenRouter endpoints even when configured", async () => {
    let sentBody: any = null;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith("/models")) return new Response(JSON.stringify({ data: [] }), { status: 200 });
        sentBody = JSON.parse(String(init?.body));
        return new Response(
          'data: {"choices":[{"delta":{"content":"hi"}}]}\n' + "data: [DONE]\n",
          { status: 200, headers: { "content-type": "text/event-stream" } },
        );
      }),
    );
    const inst = await OpenAICompatDriver.create({
      instanceId: "test-groq-no-provider",
      displayName: "Groq strict",
      enabled: true,
      config: {
        url: "https://api.groq.com/openai/v1",
        apiKeyEnv: "TEST_KEY",
        provider: "fireworks",
      },
      environment: { TEST_KEY: "secret" },
    });
    const recorder = recordEvents(inst.adapter);

    await inst.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "thread-g", text: "prompt", model: "vendor/model" });
    await recorder.until((e) => e.type === "turn.completed");

    // Strict OpenAI-compatible endpoints (Groq et al.) reject unknown
    // top-level fields — `provider` is OpenRouter-only routing.
    expect(sentBody).not.toBeNull();
    expect("provider" in sentBody).toBe(false);
    recorder.stop();
    await inst.dispose();
  });

  it("does not treat a lookalike host as OpenRouter", async () => {
    let sentBody: any = null;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith("/models")) return new Response(JSON.stringify({ data: [] }), { status: 200 });
        sentBody = JSON.parse(String(init?.body));
        return new Response(
          'data: {"choices":[{"delta":{"content":"hi"}}]}\n' + "data: [DONE]\n",
          { status: 200, headers: { "content-type": "text/event-stream" } },
        );
      }),
    );
    const inst = await OpenAICompatDriver.create({
      instanceId: "test-lookalike",
      displayName: "Lookalike host",
      enabled: true,
      config: {
        // hostname is NOT openrouter.ai — substring matching on the whole
        // URL would be fooled by a lookalike domain or a path segment
        url: "https://notopenrouter.ai/api/v1",
        apiKeyEnv: "TEST_KEY",
        provider: "fireworks",
      },
      environment: { TEST_KEY: "secret" },
    });
    const recorder = recordEvents(inst.adapter);

    await inst.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "thread-l", text: "prompt", model: "vendor/model" });
    await recorder.until((e) => e.type === "turn.completed");

    expect(sentBody).not.toBeNull();
    expect("provider" in sentBody).toBe(false);
    recorder.stop();
    await inst.dispose();
  });

  it("pins the provider on an OpenRouter subdomain", async () => {
    let sentBody: any = null;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith("/models")) return new Response(JSON.stringify({ data: [] }), { status: 200 });
        sentBody = JSON.parse(String(init?.body));
        return new Response(
          'data: {"choices":[{"delta":{"content":"hi"}}]}\n' + "data: [DONE]\n",
          { status: 200, headers: { "content-type": "text/event-stream" } },
        );
      }),
    );
    const inst = await OpenAICompatDriver.create({
      instanceId: "test-subdomain",
      displayName: "OpenRouter subdomain",
      enabled: true,
      config: {
        url: "https://gateway.openrouter.ai/api/v1",
        apiKeyEnv: "TEST_KEY",
        provider: "fireworks",
      },
      environment: { TEST_KEY: "secret" },
    });
    const recorder = recordEvents(inst.adapter);

    await inst.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "thread-s", text: "prompt", model: "vendor/model" });
    await recorder.until((e) => e.type === "turn.completed");

    expect(sentBody?.provider).toEqual({ order: ["fireworks"], allow_fallbacks: false });
    recorder.stop();
    await inst.dispose();
  });

  describe("renewable idle budget (U02)", () => {
    const encoder = new TextEncoder();
    const chunk = (text: string) => encoder.encode(`data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\n`);

    /** A held SSE body the test feeds by hand, plus the provider request count. */
    const heldStream = () => {
      let controller!: ReadableStreamDefaultController<Uint8Array>;
      const body = new ReadableStream<Uint8Array>({ start: (c) => { controller = c; } });
      const state = { requests: 0 };
      vi.stubGlobal(
        "fetch",
        vi.fn(async (input: string | URL | Request) => {
          if (String(input).endsWith("/models")) return new Response(JSON.stringify({ data: [] }), { status: 200 });
          state.requests++;
          return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
        }),
      );
      return { controller: () => controller, state };
    };

    const createDriver = (instanceId: string) => OpenAICompatDriver.create({
      instanceId,
      displayName: "Idle budget",
      enabled: true,
      config: { url: "https://example.test/v1", apiKeyEnv: "TEST_KEY" },
      environment: { TEST_KEY: "secret" },
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it("completes a progressing stream that runs far past the former 120s total budget", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
      const { controller, state } = heldStream();
      const inst = await createDriver("test-idle-renew");
      const recorder = recordEvents(inst.adapter);
      try {
        await inst.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "thread-idle-renew", text: "prompt", model: "vendor/model" });
        controller().enqueue(chunk("start "));
        await vi.advanceTimersByTimeAsync(100_000);
        controller().enqueue(chunk("middle "));
        await vi.advanceTimersByTimeAsync(100_000);
        controller().enqueue(chunk("end"));
        await vi.advanceTimersByTimeAsync(100_000);
        expect(recorder.events.some((event) => event.type === "turn.completed")).toBe(false);
        controller().enqueue(encoder.encode("data: [DONE]\n\n"));
        controller().close();

        const completed = await recorder.until((event) => event.type === "turn.completed");
        expect(completed).toMatchObject({ ok: true, stopReason: null });
        expect(recorder.events.find((event) => event.type === "item.completed")).toMatchObject({ text: "start middle end" });
        expect(state.requests).toBe(1);
        // the idle timer and its abort listener are gone once the turn settles
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        recorder.stop();
        await inst.dispose();
      }
    });

    // 0.1.61: a turn stops only on silence (the thread's watch, on the
    // owner's setting), Stop or a budget. This engine used to cut a stream
    // quiet for 180 s itself; a quiet stream now stays open for the watch.
    it("leaves a stream quiet for far longer than 180 s open, with no cut of its own", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
      const { controller, state } = heldStream();
      const inst = await createDriver("test-idle-stall");
      const recorder = recordEvents(inst.adapter);
      try {
        await inst.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "thread-idle-stall", text: "prompt", model: "vendor/model" });
        controller().enqueue(chunk("part 1 "));
        await vi.advanceTimersByTimeAsync(30 * 60_000);
        expect(recorder.events.some((event) => event.type === "turn.completed")).toBe(false);
        expect(recorder.events.some((event) => event.type === "runtime.error")).toBe(false);
        controller().enqueue(chunk("part 2"));
        controller().enqueue(encoder.encode("data: [DONE]\n\n"));
        controller().close();

        const completed = await recorder.until((event) => event.type === "turn.completed");
        expect(completed).toMatchObject({ ok: true, stopReason: null });
        expect(recorder.events.find((event) => event.type === "item.completed")).toMatchObject({ text: "part 1 part 2" });
        expect(state.requests).toBe(1);
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        recorder.stop();
        await inst.dispose();
      }
    });
  });

  it("sends every provider request through the dispatcher with no transport clock", async () => {
    const provider = await import("../provider-dispatcher.ts");
    const dispatch = vi.spyOn(provider, "providerDispatcher");
    let dispatcher: unknown;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request, init?: RequestInit & { dispatcher?: unknown }) => {
        if (String(input).endsWith("/models")) return new Response(JSON.stringify({ data: [] }), { status: 200 });
        dispatcher = init?.dispatcher;
        return new Response('data: {"choices":[{"delta":{"content":"hi"}}]}\n' + "data: [DONE]\n", { status: 200, headers: { "content-type": "text/event-stream" } });
      }),
    );
    const inst = await OpenAICompatDriver.create({ instanceId: "test-dispatcher", displayName: "Dispatcher", enabled: true, config: { url: "https://example.test/v1", apiKeyEnv: "TEST_KEY" }, environment: { TEST_KEY: "secret" } });
    const recorder = recordEvents(inst.adapter);
    try {
      await inst.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "thread-dispatcher", text: "prompt", model: "vendor/model" });
      await recorder.until((event) => event.type === "turn.completed");
      expect(dispatcher).toBeDefined();
      // MAIN RULING INT-CONFLICT-DEFAULT 6b08d27b6a3 / fd73c3a05c: consuming sockets use a request-owned fence, retaining dispatcher identity and the zero-clock contract.
      const consuming = dispatch.mock.calls.findIndex(args => typeof args[1] === "function");
      expect(consuming).toBeGreaterThanOrEqual(0);
      expect(dispatch.mock.calls[consuming][0]).toBe("https://example.test/v1/chat/completions");
      expect(dispatcher).toBe(dispatch.mock.results[consuming].value);
      expect(dispatcher).not.toBe(provider.providerDispatcher());
    } finally {
      recorder.stop();
      await inst.dispose();
    }
  });

  it("omits provider routing when none is configured", async () => {
    let sentBody: any = null;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith("/models")) return new Response(JSON.stringify({ data: [] }), { status: 200 });
        sentBody = JSON.parse(String(init?.body));
        return new Response(
          'data: {"choices":[{"delta":{"content":"hi"}}]}\n' + "data: [DONE]\n",
          { status: 200, headers: { "content-type": "text/event-stream" } },
        );
      }),
    );
    const inst = await OpenAICompatDriver.create({
      instanceId: "test-no-provider",
      displayName: "No provider",
      enabled: true,
      config: { url: "https://openrouter.ai/api/v1", apiKeyEnv: "TEST_KEY" },
      environment: { TEST_KEY: "secret" },
    });
    const recorder = recordEvents(inst.adapter);

    await inst.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "thread-np", text: "prompt", model: "vendor/model" });
    await recorder.until((e) => e.type === "turn.completed");

    expect(sentBody).not.toBeNull();
    expect("provider" in sentBody).toBe(false);
    recorder.stop();
    await inst.dispose();
  });

  it("asks for usage totals on a streamed turn and never on a plain call", async () => {
    // Several OpenAI-compatible servers only report token usage in a stream
    // when stream_options.include_usage is requested, and OpenAI rejects
    // stream_options on a request that does not stream.
    const bodies: any[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith("/models")) return new Response(JSON.stringify({ data: [] }), { status: 200 });
        const body = JSON.parse(String(init?.body));
        bodies.push(body);
        if (!body.stream) {
          return new Response(JSON.stringify({ choices: [{ message: { content: "a title" } }] }), { status: 200 });
        }
        return new Response(
          'data: {"choices":[{"delta":{"content":"hi"},"finish_reason":"stop"}]}\n' +
            'data: {"choices":[],"usage":{"prompt_tokens":7,"completion_tokens":3}}\n' + "data: [DONE]\n",
          { status: 200, headers: { "content-type": "text/event-stream" } },
        );
      }),
    );
    const inst = await OpenAICompatDriver.create({
      instanceId: "test-include-usage",
      displayName: "Include usage",
      enabled: true,
      config: { url: "http://127.0.0.1:9090/v1", apiKeyEnv: "TEST_KEY" },
      environment: { TEST_KEY: "secret" },
    });
    const recorder = recordEvents(inst.adapter);

    await inst.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "thread-usage", text: "prompt", model: "local/model" });
    await recorder.until((e) => e.type === "turn.completed");
    await expect(inst.generateText?.("name this")).resolves.toBe("a title");

    const streamed = bodies.find((body) => body.stream === true);
    const plain = bodies.find((body) => body.stream === false);
    expect(streamed?.stream_options).toEqual({ include_usage: true });
    expect(plain).toBeDefined();
    expect("stream_options" in plain).toBe(false);
    expect(recorder.events).toContainEqual(
      expect.objectContaining({ type: "thread.token-usage.updated", input: 7, output: 3 }),
    );
    recorder.stop();
    await inst.dispose();
  });
});

// A restored or hand-edited config can hold another provider's key on a
// named provider's endpoint. Its own prefix says where it belongs, so it is
// never sent to the endpoint, Google's included, padded or not.
describe("OpenAICompatDriver key issuer guard", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });
  const GOOGLE = `AIza${"g".repeat(35)}`;
  it.each([
    ["https://openrouter.ai/api/v1", GOOGLE],
    ["https://openrouter.ai/api/v1", `  ${GOOGLE}  `],
    ["https://api.groq.com/openai/v1", "sk-or-v1-fixture-key-private"],
    ["https://api.x.ai/v1", GOOGLE],
    ["https://generativelanguage.googleapis.com/v1beta/openai", "xai-fixture-key-private-0000"],
    ["https://API.OpenAI.com./v1", GOOGLE],
    ["https://eu.openrouter.ai/api/v1", "sk-proj-fixture-key-private"],
  ])("sends no key to %s when the key names another provider", async (url, key) => {
    const seen: Array<string | null> = [];
    vi.stubGlobal("fetch", vi.fn(async (_url: string | URL, init?: RequestInit) => {
      seen.push(new Headers(init?.headers).get("authorization"));
      return new Response(JSON.stringify({ data: [] }), { status: 200 });
    }));
    const inst = await OpenAICompatDriver.create({ instanceId: "guard-1", displayName: "Guard", enabled: true, config: { url, key, apiKeyEnv: "OPENAI_COMPAT_API_KEY" }, environment: {} });
    const snap = await inst.snapshot();
    expect(snap).toMatchObject({ state: "unavailable", reason: expect.stringContaining("does not match") });
    expect(seen.filter(auth => auth?.includes(key.trim()))).toEqual([]);
    await inst.dispose();
  });
  it("keeps an opaque key, and the provider's own key, on its endpoint", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ data: [] }), { status: 200 })));
    for (const [url, key] of [["https://openrouter.ai/api/v1", "opaque-fixture-key"], ["https://generativelanguage.googleapis.com/v1beta/openai", GOOGLE], ["https://api.groq.com/openai/v1", "gsk_fixture-key-private"], ["https://api.fluxrouter.ai/v1", "sk-flux-fixture-key-private"], ["https://api.openai.com.example.test/v1", GOOGLE]] as const) {
      const inst = await OpenAICompatDriver.create({ instanceId: "guard-2", displayName: "Guard", enabled: true, config: { url, key, apiKeyEnv: "OPENAI_COMPAT_API_KEY" }, environment: {} });
      expect((await inst.snapshot()).state).not.toBe("unavailable");
      await inst.dispose();
    }
  });
});

// Adapter turns in this suite use an isolated durable store.
useOutsideStoreFixture();
describe("OpenAICompatDriver Cloud home Flux key policy", () => {
  const HOME_KEY = `sk-flux-home-${"h".repeat(30)}`;
  const PRIMARY = `sk-flux-${"p".repeat(30)}`;
  beforeEach(() => { process.env.MURAGE_CLOUD_ROLE = "home"; });
  afterEach(() => { delete process.env.MURAGE_CLOUD_ROLE; vi.unstubAllGlobals(); vi.restoreAllMocks(); });
  async function sent(url: string, key: string) {
    const seen: Array<string | null> = [];
    vi.stubGlobal("fetch", vi.fn(async (_url: string | URL, init?: RequestInit) => {
      seen.push(new Headers(init?.headers).get("authorization"));
      return new Response(JSON.stringify({ data: [] }), { status: 200 });
    }));
    const inst = await OpenAICompatDriver.create({ instanceId: "flux-policy", displayName: "Policy", enabled: true, config: { url, key, apiKeyEnv: "OPENAI_COMPAT_API_KEY" }, environment: {} });
    const snap = await inst.snapshot();
    await inst.dispose();
    return { seen, snap };
  }
  it.each([
    "https://api.fluxrouter.ai/v1", "https://fluxrouter.ai/v1", "https://eu.fluxrouter.ai/v1", "https://API.FluxRouter.AI./v1",
    "https://user:pw@api.fluxrouter.ai/v1", "https://api.fluxrouter.ai:8443/v1", "http://api.fluxrouter.ai/v1", "https://api.fluxrouter.ai.evil.test/v1", "not a url fluxrouter.ai",
  ])("never sends a primary Flux key to %s", async (url) => {
    const { seen, snap } = await sent(url, PRIMARY);
    expect(seen.filter(auth => auth?.includes(PRIMARY))).toEqual([]);
    expect(snap).toMatchObject({ state: "unavailable", reason: expect.stringContaining("credits connection") });
  });
  // Findings 5 and 6: a Flux 402 on a home is worded by us (budget with its reset date, service hold, or the plain fallback for a shape we do not
  // know), and the event carries NO generic provider card, which would replace that wording with payment advice or the router's own sentence.
  async function refused(status: number, body: string, headers: Record<string, string> = {}) {
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => String(input).endsWith("/models")
      ? new Response(JSON.stringify({ data: [] }), { status: 200 })
      : new Response(body, { status, headers: { "content-type": "application/json", ...headers } })));
    const inst = await OpenAICompatDriver.create({ instanceId: "flux-402", displayName: "Flux", enabled: true, config: { url: "https://api.fluxrouter.ai/v1", key: HOME_KEY, apiKeyEnv: "OPENAI_COMPAT_API_KEY" }, environment: {} });
    const recorder = recordEvents(inst.adapter);
    await inst.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: `t-${status}-${Math.random()}`, text: "hello", model: "vendor/model" });
    await recorder.until((event) => event.type === "turn.completed");
    const events = [...recorder.events];
    recorder.stop();
    await inst.dispose();
    return { error: events.find((event) => event.type === "runtime.error"), all: JSON.stringify(events) };
  }
  it("402 budget used: shows the reset date and no generic card", async () => {
    const { error, all } = await refused(402, JSON.stringify({ error: { message: "Key fk_id_fake is over budget; manage at https://fluxrouter.ai/home/keys", provider_specific_fields: { error: "key_budget_reached", resets_at: "2030-03-05T00:00:00Z" } } }));
    expect(error?.message).toContain("They come back on March 5.");
    expect(error?.providerError).toBeUndefined();
    expect(all).not.toMatch(/fk_id_fake|fluxrouter\.ai|Flux Router|sk-flux/);
  });
  it("402 service hold: never says credits", async () => {
    const { error, all } = await refused(402, JSON.stringify({ error: { message: "Out of credits for fk_id_fake" } }), { "x-flux-hold-reason": "billing" });
    expect(error?.message).toBe("This one is on our side, not something you did. Please try again soon.");
    expect(error?.providerError).toBeUndefined();
    expect(all).not.toMatch(/credit|fk_id_fake|fluxrouter\.ai/i);
  });
  it.each([
    ["a body with a router sentence", JSON.stringify({ error: { message: "Key fk_id_fake rejected, manage it at https://fluxrouter.ai/home/keys/fk_id_fake" } })],
    ["no body", ""],
    ["an unfamiliar JSON shape", JSON.stringify({ detail: { code: "something_new", url: "https://fluxrouter.ai/x" } })],
  ])("an unclassified Flux 402 with %s shows no router text", async (_name, body) => {
    const { error, all } = await refused(402, body);
    expect(error?.message).toBe("Your Flux credit is still getting ready. Try again in a minute; if it keeps happening, we've been told and are on it.");
    expect(error?.providerError).toBeUndefined();
    expect(all).not.toMatch(/fk_id_fake|fluxrouter\.ai|Flux Router|manage/i);
  });
  // H95 (MAIN-RULING :22563, owner q1026-stopconfirm): a bare Flux 401/403 gave no reason; the home never made a key, so the row
  // names no key and no credit and says Try again. Only cloud_home_unfunded keeps the not-ready line.
  it.each([401, 403])("a bare Flux %s on a home says the service refused, Try again; no key, no credit", async (status) => {
    const { error, all } = await refused(status, "");
    expect(error?.message).toBe("The AI service refused this request and didn't say why. Your message is kept. Try again.");
    expect(error?.message).not.toMatch(/key|credit/i);
    expect(error?.providerError).toBeUndefined();
    expect(all).not.toMatch(/fluxrouter\.ai|Flux Router|sk-flux/);
  });
  it("a Flux 401 naming cloud_home_unfunded on a home keeps the not-ready line", async () => {
    const { error } = await refused(401, JSON.stringify({ error: { code: "cloud_home_unfunded" } }));
    expect(error?.message).toBe("Your Flux credit is still getting ready. Try again in a minute; if it keeps happening, we've been told and are on it.");
  });
  it("a customer's own provider keeps its own 402 wording on a home", async () => {
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => String(input).endsWith("/models")
      ? new Response(JSON.stringify({ data: [] }), { status: 200 })
      : new Response(JSON.stringify({ error: { message: "own provider says pay" } }), { status: 402 })));
    const inst = await OpenAICompatDriver.create({ instanceId: "own-402", displayName: "Own", enabled: true, config: { url: "https://example.test/v1", apiKeyEnv: "TEST_KEY" }, environment: { TEST_KEY: "secret" } });
    const recorder = recordEvents(inst.adapter);
    await inst.adapter.sendTurn({ cwd: fixtureBotFolder(), threadId: "t-own", text: "hello", model: "vendor/model" });
    await recorder.until((event) => event.type === "turn.completed");
    expect(recorder.events.find((event) => event.type === "runtime.error")?.providerError).toMatchObject({ kind: "payment" });
    recorder.stop();
    await inst.dispose();
  });
  it("sends the home key to Flux and nowhere else", async () => {
    const ok = await sent("https://api.fluxrouter.ai/v1", HOME_KEY);
    expect(ok.snap.state).not.toBe("unavailable");
    const elsewhere = await sent("https://openrouter.ai/api/v1", HOME_KEY);
    expect(elsewhere.seen.filter(auth => auth?.includes(HOME_KEY))).toEqual([]);
    expect(elsewhere.snap.state).toBe("unavailable");
  });
});
