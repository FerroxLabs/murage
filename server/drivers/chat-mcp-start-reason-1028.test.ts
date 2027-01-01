// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Ferrox Labs
//
// A bot on an OpenAI-compatible model whose tool server did not start read "The X tools could not start, so this turn runs without them."
// and nothing about why. The notice now names the reason in fixed words. Nothing the server said, no key and no path of this computer is
// in it. The servers here are real children, the last group inside the wrapper an owner's own server gets in a chat.
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import { engineJob, spawnCli } from "../procs.ts";
import { SPAWNED_PROXIES } from "../proxy-paths.ts";
import { fixtureBotFolder } from "../testing/bot-folder-fixture.ts";
import { removeTempDirSync } from "../testing/cleanup.ts";
import { fixtureMcpServers, fixtureMountTurn } from "../testing/mcp-admission-fixture.ts";
import { bindOpenAIFixture } from "../testing/bound-openai-fixture.ts";
import { recordEvents } from "../testing/events.ts";
import type { ChildTeardown } from "./child-teardown.ts";
import { openChatMcpServers } from "./chat-mcp-client.ts";
import { MCP_START_REASONS, mountLossReason } from "./mcp-start-reason.ts";
import { OpenAICompatDriver } from "./openai-compat.ts";

/** A stand-in for a saved key, put together here so that no key-like text is in the source. */
const FIXTURE_KEY = ["fixture", "entry", "value", "77"].join("-");
let dir = "";
let program = "";
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "start-reason-1028-"));
  program = join(dir, "server.mjs");
  writeFileSync(program, `const mode = process.env.START_MODE ?? process.argv[2];
const secret = process.env.ENTRY_TOKEN + " in " + process.cwd();
process.stderr.write("cannot read " + secret + "\\n");
if (mode === "exit") process.exit(3);
process.stdin.setEncoding("utf8");
process.stdin.on("end", () => process.exit(0));
process.stdin.on("data", (text) => { for (const line of text.split("\\n").filter(Boolean)) {
  const { id, method } = JSON.parse(line);
  if (method !== "initialize" || mode === "hang") continue;
  if (mode === "refuse") process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32000, message: "no access with " + secret } }) + "\\n");
} });
`);
});
const teardowns: ChildTeardown[] = [];
afterEach(async () => { for (const teardown of teardowns.splice(0)) await teardown.wait({ closeMs: 3_000, maxMs: 8_000 }); });
afterAll(() => removeTempDirSync(dir));

const entry = (mode: string) => ({ command: process.execPath, args: [program], env: { START_MODE: mode, ENTRY_TOKEN: FIXTURE_KEY } });
/** The owner's own command as a chat runs it: inside Murage's wrapper. */
const wrapped = (command: string, args: string[]) => ({
  command: process.execPath, args: [SPAWNED_PROXIES.wipeMcp, "owned", JSON.stringify({ command, args })],
  env: { ELECTRON_RUN_AS_NODE: "1", MURAGE_HARNESS_URL: "http://127.0.0.1:1", MURAGE_MCP_TOKEN: "fixture-only", ENTRY_TOKEN: FIXTURE_KEY },
});
const reasonOf = async (server: Record<string, unknown>, startupMs?: number, ownerTurn = true) => {
  const opened = await openChatMcpServers(fixtureMcpServers({ notes: server }), {
    // A routine can start a contained wrapper now. Without its IPC channel the real launcher still refuses it.
    spawn: ownerTurn ? undefined : (command, args, env, cwd) =>
      spawnCli(command, args, { cwd, env, stdio: ["pipe", "pipe", "pipe"] }, engineJob({ ownerTurn }), { serverTool: "mcp" }),
    cwd: fixtureBotFolder(), ownerTurn, ...(startupMs ? { startupMs } : {}), onSpawn: (_name, teardown) => { teardowns.push(teardown); },
  });
  expect(opened.failed).toEqual(["notes"]);
  return (opened as { why?: ReadonlyMap<string, string> }).why?.get("notes");
};

describe("why a tool server did not start", () => {
  it.each([
    ["exit", "the connection to it was lost"],
    ["refuse", "it answered with an error"],
  ])("%s: %s", async (mode, words) => { expect(await reasonOf(entry(mode))).toBe(words); });

  it("the wrapper's own word for an answer it could not read, and no reason for a stop by one of Murage's own checks", () => {
    expect(MCP_START_REASONS[mountLossReason("server", "unreadable")!]).toBe("it sent an answer Murage could not read");
    expect(mountLossReason("ipc", "verdict-failed")).toBeUndefined();
  });

  it("a server that never answers", async () => { expect(await reasonOf(entry("hang"), 1_500)).toBe("it did not answer"); });

  it("the owner's own server whose program closed by itself", async () => {
    expect(await reasonOf(wrapped(process.execPath, [program, "exit"]))).toBe("its program closed by itself");
  });

  it("the owner's own server whose program is not on this computer", async () => {
    expect(await reasonOf(wrapped(join(dir, "no-such-program"), []))).toBe("its program was not found on this computer");
  });

  it.skipIf(process.platform === "win32")("the owner's own server in a turn the owner did not send", async () => {
    expect(await reasonOf(wrapped(process.execPath, [program, "hang"]), undefined, false)).toBe("on this computer it starts only when the owner sends the message");
  });
});

it("the chat notice names the reason, and holds no key, no path and none of the server's own words", async () => {
  const instance = await OpenAICompatDriver.create({
    instanceId: "start-reason", displayName: "Start reason", environment: {}, enabled: true,
    config: OpenAICompatDriver.decodeConfig({ url: "https://compat.invalid/v1", key: FIXTURE_KEY, model: "test-model" }),
  });
  bindOpenAIFixture(instance);
  const real = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => String(input instanceof Request ? input.url : input).startsWith("https://compat.invalid")
    ? new Response(`data: ${JSON.stringify({ choices: [{ delta: { content: "hello" }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } })
    : real(input, init)) as typeof fetch;
  const recorder = recordEvents(instance.adapter);
  try {
    await instance.adapter.sendTurn(fixtureMountTurn({ threadId: "start-reason-1028", text: "go", cwd: fixtureBotFolder(),
      integrations: { custom: { notes: entry("refuse"), mail: entry("exit") } } as never }, undefined, { ownerTurn: true }));
    await recorder.until((event) => event.type === "turn.completed");
    const notices = recorder.events.filter((event) => event.type === "runtime.error").map((event) => (event as { message: string }).message);
    expect(notices).toEqual([
      "The notes tools could not start (it answered with an error), so this turn runs without them.",
      "The mail tools could not start (the connection to it was lost), so this turn runs without them.",
    ]);
    expect(JSON.stringify(recorder.events)).not.toContain(FIXTURE_KEY);
    expect(notices.join(" ")).not.toContain(dir);
  } finally {
    recorder.stop();
    globalThis.fetch = real;
    await instance.dispose();
  }
});

// OWNSERVERNOTICE-1028: the built-in chat engine named a server of the owner that stayed off under every reply.
it("an owner server that stays off is named once per chat, and again after it worked", async () => {
  const instance = await OpenAICompatDriver.create({
    instanceId: "once-per-chat", displayName: "Once per chat", environment: {}, enabled: true,
    config: OpenAICompatDriver.decodeConfig({ url: "https://compat.invalid/v1", key: FIXTURE_KEY, model: "test-model" }),
  });
  bindOpenAIFixture(instance);
  const real = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => String(input instanceof Request ? input.url : input).startsWith("https://compat.invalid")
    ? new Response(`data: ${JSON.stringify({ choices: [{ delta: { content: "hello" }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } })
    : real(input, init)) as typeof fetch;
  const recorder = recordEvents(instance.adapter);
  const working = { command: process.execPath, args: [fileURLToPath(new URL("../testing/owner-server-1028.mjs", import.meta.url)), "ok"], env: {} };
  const reply = async (threadId: string, mode: string) => {
    const sent = await instance.adapter.sendTurn(fixtureMountTurn({ threadId, text: "go", cwd: fixtureBotFolder(),
      integrations: { custom: { notes: mode === "ok" ? working : entry(mode) } } as never }, undefined, { ownerTurn: true }));
    await recorder.until((event) => event.type === "turn.completed" && event.turnId === sent.turnId);
    return recorder.events.filter((event) => event.type === "runtime.error" && event.turnId === sent.turnId).length;
  };
  try {
    expect([await reply("once", "exit"), await reply("once", "exit"), await reply("once-other", "exit"),
      await reply("once", "ok"), await reply("once", "exit")]).toEqual([1, 0, 1, 0, 1]);
  } finally {
    recorder.stop();
    globalThis.fetch = real;
    await instance.dispose();
  }
}, 40_000);
