// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// H104, MAIN-RULING :32051. A routed Fuigo chat empties its engine home every turn (provider-routing.ts), so every turn opens a
// NEW native session, and H104 opens it under the chat's one pinned id (core.ts session/new _meta.sessionId). Fuigo's system
// stack is sent once per native session (core.ts systemDelivered), keyed by that id: the same id must not make a new session
// skip the stack. Real server, fake Fuigo CLI that opens under the pinned id and keeps its sessions in the emptied home, a
// fixture Connection (catalog via an instrumented fetch, no network). Each turn's new session gets the same id AND the whole
// approved stack: the owner's House Rules, the bot's persona and its tool instructions.
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { removeTempDir, waitForExit } from "./testing/cleanup.ts";
import { fakeEngineServerArgs } from "./testing/fake-engine-server.ts";
import { freePortBlock } from "./testing/ports.ts";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const FAKE_ACP = join(SERVER_DIR, "testing", "fake-acp-cli.ts");
const FIXTURE_KEY = "sk-ant-FAKE_ROUTED_STACK_KEY_ONLY";
const HOUSE_RULE = "Fixture house rule: answer in plain words only.";
const PERSONA = "Keeps the fixture greenhouse log.";
const posixOnly = describe.skipIf(process.platform === "win32");

let base = "";
let headers: Record<string, string> = {};
let child: ChildProcess | undefined;
let home = "";
let rpcLog = "";
let output = "";

const request = async (method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> => {
  const res = await fetch(`${base}${path}`, { method, headers: { ...headers, ...(body ? { "content-type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const text = await res.text();
  try { return { status: res.status, body: JSON.parse(text) }; } catch { return { status: res.status, body: text }; }
};
const answers = async (threadId: string) => (((await request("GET", `/api/threads/${threadId}/messages?limit=200`)).body.messages ?? []) as any[]).filter((m) => m.role === "bot" && m.kind === "text" && m.turnId);
/** Every request the fake engine received, in order, across all of its processes. */
const rpc = (): Array<{ method: string; params: any }> => existsSync(rpcLog) ? readFileSync(rpcLog, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)) : [];

posixOnly("a routed Fuigo chat's new native sessions keep one id and get the whole system stack (H104, :32051)", () => {
  beforeAll(async () => {
    const port = await freePortBlock([0, 1]);
    base = `http://127.0.0.1:${port}`;
    home = mkdtempSync(join(tmpdir(), "murage-routed-stack-"));
    rpcLog = join(home, "fake-acp-rpc.jsonl");
    mkdirSync(join(home, ".murage"), { recursive: true });
    mkdirSync(join(home, ".fuigo"), { recursive: true });
    writeFileSync(join(home, ".fuigo", "auth.json"), "{}");
    writeFileSync(join(home, ".murage", "config.json"), JSON.stringify({ engineDiscovery: "explicit", instances: {
      // FAKE_ACP_HOME_SESSION: the engine keeps its sessions in its home, so the emptied routed home holds none and a stored
      // cursor no longer loads; FAKE_ACP_PINNED_SESSIONS: a session/new naming an id opens under it, as Fuigo does.
      fuigo: { driver: "fuigoAgent", environment: {
        FAKE_ACP_SESSION_MODELS: "murage_selected", FAKE_ACP_HOME_SESSION: "1", FAKE_ACP_PINNED_SESSIONS: "1", FAKE_ACP_UNIQUE_SESSIONS: "1",
        FAKE_ACP_RPC_FULL_LOG: rpcLog, FAKE_ACP_DUMP: join(home, "launch.json"),
        FAKE_ACP_MCP_CONNECT: "1", FAKE_ACP_MCP_READY: "1", FAKE_ACP_MCP_READY_AFTER_LIST: "1",
      }, config: { cli: FAKE_ACP, fullAuto: false } },
    } }));
    const instrumentation = join(home, ".routed-stack-instrumentation.mjs");
    writeFileSync(instrumentation, `
      const originalFetch = globalThis.fetch;
      globalThis.fetch = (input, init) => {
        const url = String(input);
        if (url.startsWith("https://api.anthropic.com/v1/models")) {
          if (init?.headers?.["x-api-key"] !== ${JSON.stringify(FIXTURE_KEY)}) throw new Error("Unexpected fixture key");
          return Promise.resolve(new Response(JSON.stringify({ data: [{ id: "claude-fixture-5", display_name: "Fixture five", type: "model", context_window: 32768 }], has_more: false })));
        }
        if (url.startsWith("https://")) return Promise.reject(new Error("External network blocked in routed-stack fixture: " + url));
        return originalFetch(input, init);
      };`, { mode: 0o600 });
    child = spawn(process.execPath, fakeEngineServerArgs("--import", pathToFileURL(instrumentation).href, join(SERVER_DIR, "index.ts")), {
      windowsHide: true,
      cwd: join(SERVER_DIR, ".."),
      env: {
        ...(process.env.PATH ? { PATH: process.env.PATH } : {}),
        HOME: home, USERPROFILE: home, TZ: "UTC", MURAGE_PORT: String(port), MURAGE_WEBHOOK_PORT: String(port + 1),
        MURAGE_ALLOW_DEV_DESKTOP_SECRET: "1", MURAGE_MODEL_PROVIDER_COMMIT_TOKEN: "",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    child.stderr!.on("data", (c) => (output += c));
    child.stdout!.on("data", (c) => (output += c));
    const deadline = Date.now() + 40_000;
    for (;;) {
      try { if ((await fetch(`${base}/api/health`)).ok) break; } catch { /* not up yet */ }
      if (Date.now() > deadline) throw new Error(`server never came up:\n${output.slice(-3000)}`);
      await new Promise((r) => setTimeout(r, 150));
    }
    const proof = (await fetch(`${base}/api/desktop-secret`).then((r) => r.json())) as { secret: string };
    headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
  }, 60_000);

  afterAll(async () => {
    if (child) await waitForExit(child, { signal: "SIGTERM" });
    if (home) await removeTempDir(home);
  });

  it("three routed turns: each opens a new session under the chat's one pinned id, and each carries House Rules, persona and tool instructions", async () => {
    expect((await request("PUT", "/api/house-rules", { text: HOUSE_RULE, enabled: true })).status).toBe(200);
    const created = await request("POST", "/api/provider-connections/mutate", { action: "create", preset: "anthropic", label: "Routed stack fixture", key: FIXTURE_KEY });
    expect(created.status, JSON.stringify(created.body)).toBe(200);
    const connectionId = (created.body.connections as any[]).find((row) => row.label === "Routed stack fixture").id as string;
    expect((await request("POST", `/api/provider-connections/${connectionId}/refresh`, {})).status).toBe(200);
    const made = await request("POST", "/api/bots", { name: "Fern", modelSelection: { instanceId: "fuigo", model: "claude-fixture-5", connectionId } });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    const bot = made.body.bot as { id: string; threadId: string };
    expect((await request("PATCH", `/api/bots/${bot.id}`, { autoApprove: true, autoReview: "off", computer: "off", browser: false, composio: false, description: PERSONA })).status).toBe(200);

    const turns: Array<{ opened: Array<{ method: string; params: any }>; prompt: string }> = [];
    for (const n of [1, 2, 3]) {
      const before = new Set((await answers(bot.threadId)).map((m) => m.id)), from = rpc().length;
      const sent = await request("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: `Routed stack turn ${n}` });
      expect(sent.status, JSON.stringify(sent.body)).toBe(202);
      await expect.poll(async () => (await answers(bot.threadId)).some((m) => !before.has(m.id)), { timeout: 30_000 }).toBe(true);
      await expect.poll(async () => ((await request("GET", "/api/bots?messages=0")).body.bots as any[]).some((b) => b.id === bot.id && b.busy), { timeout: 30_000 }).toBe(false);
      const frames = rpc().slice(from);
      const prompts = frames.filter((f) => f.method === "session/prompt");
      expect(prompts, `turn ${n}: one prompt\n${output.slice(-1500)}`).toHaveLength(1);
      turns.push({
        opened: frames.filter((f) => f.method === "session/new" || f.method === "session/load"),
        prompt: (prompts[0]!.params.prompt as Array<{ text?: string }>).map((part) => String(part.text ?? "")).join("\n"),
      });
    }

    // Stable identity: every turn's emptied home opens a NEW session (a stored cursor no longer loads there) under one id.
    const news = turns.map((turn) => turn.opened.filter((f) => f.method === "session/new"));
    for (const opened of news) expect(opened).toHaveLength(1);
    const pinned = news.map(([opened]) => opened!.params?._meta?.sessionId);
    expect(pinned[0]).toEqual(expect.stringMatching(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/));
    expect(pinned[0]).not.toContain(bot.threadId);
    expect(pinned).toEqual([pinned[0], pinned[0], pinned[0]]);
    expect(turns.slice(1).every((turn) => turn.opened.some((f) => f.method === "session/load")), "turns 2 and 3 tried their stored cursor first").toBe(true);

    // The whole approved stack rides every new session's prompt, first: the owner's House Rules, the bot's persona and its tool
    // instructions (Murage's capabilities block and the MCP tool notes). Turn 1's session got it on every build; turns 2 and 3
    // open new sessions too, so each starts with the same stack.
    const toolNotes = "Murage tools are MCP tools. Call use_tool";
    for (const [i, turn] of turns.entries()) {
      expect(turn.prompt.startsWith(`<house-rules>\n${HOUSE_RULE}\n</house-rules>`), `turn ${i + 1}: the new session opens with House Rules`).toBe(true);
      expect(turn.prompt, `turn ${i + 1}: the new session gets the persona`).toContain(`You are Fern, a personal bot in Murage. About: ${PERSONA}`);
      expect(turn.prompt, `turn ${i + 1}: the new session gets the tool instructions`).toContain("MURAGE CAPABILITIES: this block is from Murage itself and is true.");
      expect(turn.prompt, `turn ${i + 1}: the new session gets the tool notes`).toContain(toolNotes);
    }
    expect(JSON.parse(readFileSync(join(home, "launch.json"), "utf8")).env.FUIGO_MAX_MCP_OUTPUT_BYTES).toBe("24576");
    const stack = turns[0]!.prompt.slice(0, turns[0]!.prompt.indexOf("\n", turns[0]!.prompt.indexOf(toolNotes)));
    for (const turn of turns.slice(1)) expect(turn.prompt.slice(0, stack.length)).toBe(stack);
  }, 120_000);
});
