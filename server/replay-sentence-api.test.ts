// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// A booted server dispatches to two scripted ACP engines that cannot load a stored session.
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";

let fixture: VerificationServer;
let headers: Record<string, string>;
const api = async (method: string, path: string, body?: unknown) => {
  const r = await fetch(fixture.info.url + path, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const value = await r.json() as any;
  expect(r.ok, `${method} ${path}: ${JSON.stringify(value)}`).toBe(true);
  return value;
};

beforeAll(async () => {
  const root = resolve(".");
  fixture = await launchVerificationServer(process.env, undefined, {
    portRange: { from: 45880, span: 90 },
    instrumentationSource: `
      import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
      import { join } from 'node:path';
      process.env.NODE_ENV = 'test';
      globalThis[Symbol.for('murage.hostPower.testUnwrapped')] = true;
      process.env.MURAGE_ENGINE_EXCLUSION_PATH = ${JSON.stringify(join(root, "server/testing/engine-exclusion-stub.cjs"))};
      const data = process.env.MURAGE_DATA_DIR;
      const cli = (name) => {
        const file = join(data, name + '-fuigo.mjs');
        writeFileSync(file, [
          '#!' + process.execPath,
          'Object.assign(process.env, ' + JSON.stringify({ FAKE_ACP_LOAD_NULL: '1', FAKE_ACP_UNIQUE_SESSIONS: '1', FAKE_ACP_MCP_LIST: 'all:ready', FAKE_ACP_MCP_READY: '1', FAKE_ACP_RPC_FULL_LOG: join(data, 'sentence-rpc.jsonl') }) + ');',
          'await import(' + JSON.stringify(${JSON.stringify(new URL("./testing/fake-acp-cli.ts", import.meta.url).href)}) + ');',
        ].join('\\n'), {mode: 0o755});
        return file;
      };
      mkdirSync(join(process.env.HOME, '.fuigo'), {recursive:true});
      writeFileSync(join(process.env.HOME, '.fuigo', 'auth.json'), '{}');
      const file = join(data, 'config.json');
      const cfg = JSON.parse(readFileSync(file, 'utf8'));
      cfg.features = { ...cfg.features, warmAcpReuse: false };
      cfg.instances = { fuigo: { driver: 'fuigoAgent', config: { cli: cli('one') } }, other: { driver: 'fuigoAgent', config: { cli: cli('two') } } };
      writeFileSync(file, JSON.stringify(cfg));
    `,
  });
  const proof = await (await fetch(fixture.info.url + "/api/desktop-secret")).json() as { secret: string };
  headers = { "content-type": "application/json", "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
}, 120_000);

afterAll(async () => { await fixture?.close(); });

const SWITCHED = "[You are joining this conversation mid-thread: this bot was switched over to you. ";
const SAME = "[Replies written on other engines are part of this bot's record; do not restate, summarise, correct or disown them. Where your own limits differ, say your own limit and continue with what you can do. The conversation so far:]";
const RULES = "Replies written on other engines are part of this bot's record; do not restate, summarise, correct or disown them. Where your own limits differ, say your own limit and continue with what you can do.";
const count = (text: string, part: string) => text.split(part).length - 1;

describe("a replayed history says the bot was switched over only when the engine changed", () => {
  it("same engine on every Cloud message: one short true sentence, the same bytes; after an engine change the old sentence", async () => {
    const modelOf = async (instanceId: string) => {
      const instance = (await api("GET", "/api/instances")).instances.find((i: any) => i.instanceId === instanceId);
      expect(instance?.snapshot?.state).toBe("available");
      const first = instance.models.options[0];
      return instance.models.default || (typeof first === "string" ? first : first?.id || "default");
    };
    let { bot } = await api("POST", "/api/bots", {});
    await api("PATCH", `/api/bots/${bot.id}`, { modelSelection: { instanceId: "fuigo", model: await modelOf("fuigo") }, computer: "off", browser: false, composio: false });
    bot = (await api("GET", `/api/bots/${bot.id}`)).bot;
    const log = join(fixture.info.dataDir, "sentence-rpc.jsonl");
    const promptsRead = () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : []).map(line => JSON.parse(line) as { method: string; params: any })
      .filter(row => row.method === "session/prompt").map(row => (row.params?.prompt as any[] ?? []).map(part => typeof part?.text === "string" ? part.text : "").join("\n"));
    const replies = async () => ((await api("GET", `/api/threads/${bot.threadId}/messages?limit=200`)).messages as any[]).filter(m => m.role === "bot" && m.kind === "text").length;
    const send = async (text: string) => {
      const before = await replies();
      const promptsBefore = promptsRead().length;
      await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text });
      await expect.poll(replies, { timeout: 30_000 }).toBeGreaterThan(before);
      await expect.poll(async () => (await api("GET", `/api/bots/${bot.id}`)).bot.busy === true, { timeout: 30_000 }).toBe(false);
      const received = promptsRead().slice(promptsBefore);
      expect(received).toHaveLength(1);
      expect(received[0]).toContain(text);
    };
    for (const text of ["same-one", "same-two", "same-three"]) await send(text);
    await api("PATCH", `/api/bots/${bot.id}`, { modelSelection: { instanceId: "other", model: await modelOf("other") } });
    for (const text of ["moved-four", "moved-five"]) await send(text);
    const prompts = promptsRead();
    expect(prompts.length).toBe(5);
    // message 1 has no history; 2 and 3 replay it into a new session of the same engine
    expect(prompts[0]).not.toContain(SWITCHED);
    for (const p of prompts.slice(1, 3)) {
      expect(p).not.toContain(SWITCHED);
      expect(count(p, SAME)).toBe(1);
      expect(count(p, RULES)).toBe(1);
    }
    // the same bytes from message to message: the opening of message 3's replayed history equals message 2's (on the desktop line the
    // memory tool name before it is renewed every turn, so only the replay's own opening is compared)
    const opening = (p: string) => p.slice(p.indexOf("[Your previous session could not be restored."), p.indexOf("User: same-one"));
    expect(opening(prompts[1]!).length).toBeGreaterThan(SAME.length);
    expect(opening(prompts[2]!)).toBe(opening(prompts[1]!));
    // a real engine change: the replies in the history were written on another engine
    expect(prompts[3]).toContain(SWITCHED);
    expect(prompts[4]).not.toContain(SWITCHED);
    expect(count(prompts[4]!, SAME)).toBe(1);
  }, 240_000);
});
