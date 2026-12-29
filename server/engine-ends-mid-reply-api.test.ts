// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// What the owner sees when an engine process ends by itself in the middle of a reply (1.0.28). A booted server and stand-in engines
// (testing/fake-engine-end.ts) that end themselves with a signal after some text: Fuigo (kept warm), another ACP engine, Claude.
// In a chat, with a tool running, with a card open, in a room, and beside a second chat on the same engine: the text so far stays, one line says the reply
// stopped, the chat is free, no tool row or card stays open, the next message gets its answer without an app restart, and the engine
// is handed every message once. The driver's own exit rows are in drivers/acp/acp.test.ts, drivers/codex.test.ts and
// drivers/acp/acpwarm-kept-1026.test.ts; a message queued behind a turn that ends is in queued-send-ends-api.test.ts.
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { POWER_BLOCK_UNWRAP_SOURCE } from "./testing/power-block-test.ts";

const TESTING = join(dirname(fileURLToPath(import.meta.url)), "testing");
const FAKE_ACP = join(TESTING, "fake-acp-cli.ts");
const CUSTOM_HOST = new URL("./drivers/acp/custom.ts", import.meta.url).href;
const ENGINES = [
  { id: "fuigoend", name: "Fuigo" },
  { id: "acpend", name: "another ACP engine" },
  { id: "claudeend", name: "Claude" },
] as const;

const instrumentation = (dir: string) => `${POWER_BLOCK_UNWRAP_SOURCE}
process.env.NODE_ENV = 'test'; delete process.env.MURAGE_ACP_POOL;
const { customAcpSupport } = await import(${JSON.stringify(CUSTOM_HOST)}); customAcpSupport.fluxReach = () => "elsewhere";
const fs = await import('node:fs'); const path = await import('node:path');
fs.mkdirSync(path.join(process.env.HOME, '.fuigo'), { recursive: true }); fs.writeFileSync(path.join(process.env.HOME, '.fuigo', 'auth.json'), '{}');
const file = path.join(process.env.MURAGE_DATA_DIR, 'config.json'); const cfg = JSON.parse(fs.readFileSync(file, 'utf8'));
if (cfg.features) { delete cfg.features.warmAcpReuse; delete cfg.features.warmS2r; }
const end = { FAKE_ENGINE_END_DIR: ${JSON.stringify(dir)} };
const acp = { ...end, FAKE_ACP_MCP_READY: '1', FAKE_ACP_MCP_READY_METHOD: '_fuigo/mcp_initialized', FAKE_ACP_MCP_CONNECT: '1', FAKE_ACP_PROMPT_SCOPE: '1', FAKE_ACP_UNIQUE_SESSIONS: '1' };
cfg.instances.fuigoend = { driver: 'fuigoAgent', displayName: 'Fuigo end', config: { cli: ${JSON.stringify(FAKE_ACP)} }, environment: { ...acp, FAKE_ACP_RETRY_DISCARD: '1' } };
cfg.instances.acpend = { driver: 'customAcp', displayName: 'Other end', config: { cli: ${JSON.stringify(FAKE_ACP)}, fullAuto: false }, environment: acp };
const claude = Object.values(cfg.instances).find(entry => entry.driver === 'claudeAgent');
cfg.instances.claudeend = { ...claude, displayName: 'Claude end', environment: { ...claude.environment, ...end } };
fs.writeFileSync(file, JSON.stringify(cfg));
`;

interface Row { id: string; role: string; kind: string; text?: string; turnId?: string; tool?: { name: string; ok?: boolean; unrecorded?: boolean }; card?: { answered?: string | null; expired?: boolean; dismissed?: boolean; requestHandle?: string } }

describe.skipIf(process.platform === "win32")("an engine that ends by itself in the middle of a reply", () => {
  let fixture: VerificationServer;
  let headers: Record<string, string> = {};
  let dir: string;
  const api = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(fixture.info.url + path, { method, headers: { ...headers, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: response.status, body: (await response.json()) as any };
  };
  const rows = async (threadId: string): Promise<Row[]> => (await api("GET", `/api/threads/${threadId}/messages?limit=200`)).body.messages;
  const replies = async (threadId: string) => (await rows(threadId)).filter(row => row.role === "bot" && row.kind === "text").map(row => row.text ?? "");
  const errors = async (threadId: string) => (await rows(threadId)).filter(row => row.kind === "activity" && row.tool?.name.startsWith("error:")).map(row => row.tool!.name);
  /** every prompt any stand-in engine was handed that holds `text` */
  const handed = (text: string) => { try { return readFileSync(join(dir, "prompts.jsonl"), "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line) as { pid: number; text: string }).filter(row => row.text.includes(text)); } catch { return []; } };
  const end = (id: string, how: string) => writeFileSync(join(dir, id), how);
  const makeBot = async (instanceId: string, name: string) => {
    const instance = (await api("GET", "/api/instances")).body.instances.find((entry: any) => entry.instanceId === instanceId);
    expect(instance, instanceId).toBeTruthy();
    const created = await api("POST", "/api/bots", { name, modelSelection: { instanceId, model: instance.models?.default || instance.models?.options?.[0]?.id || "fixture-model" } });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect((await api("PATCH", `/api/bots/${created.body.bot.id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
    return created.body.bot as { id: string; threadId: string };
  };
  const send = async (bot: { id: string }, text: string) => expect((await api("POST", `/api/bots/${bot.id}/messages`, { text })).status).toBe(202);
  const busy = async (bot: { id: string }) => (await api("GET", "/api/bots?messages=0")).body.bots.find((entry: any) => entry.id === bot.id)?.busy;
  const free = (bot: { id: string }) => expect.poll(() => busy(bot), { timeout: 30_000 }).toBe(false);
  /** the message went to the engine and it is holding the turn open (its first text is written with the prompt line) */
  const running = async (id: string) => { await expect.poll(() => handed(`_${id}__`).length, { timeout: 40_000, message: `${id} reached the engine` }).toBe(1); await new Promise(r => setTimeout(r, 600)); };

  /** what every ended reply leaves in its conversation: the text so far once, one line, nothing open */
  const endedOnce = async (bot: { id: string }, threadId: string, id: string, room = false) => {
    await expect.poll(() => errors(threadId), { timeout: 30_000 }).toHaveLength(1);
    await free(bot); // Try again shows only once the bot is free, so what counts is what stands then
    const all = await rows(threadId);
    expect((await replies(threadId)).filter(text => text.includes(`Shown so far ${id}.`)), "the text so far stays, once").toHaveLength(1);
    expect((await errors(threadId))[0]).toMatch(/closed( \([^)]*\))? before it finished its reply/);
    // a room's card has no button (GroupView RoomErrorRow: the owner sends again from the composer)
    if (!room) expect(all.at(-1)?.tool?.name ?? "(not a line)", "the line that offers Try again is the last one (ChatView shows the button only there)").toMatch(/^error:/);
    expect(all.filter(row => row.tool && row.tool.ok === undefined && !row.tool.unrecorded), "no tool row stays open").toEqual([]);
    expect(all.filter(row => row.card?.requestHandle && !row.card.answered && !row.card.expired && !row.card.dismissed), "no card stays open").toEqual([]);
    expect(handed(`_${id}__`), "the message went out once").toHaveLength(1);
  };

  beforeAll(async () => {
    chmodSync(FAKE_ACP, 0o755);
    dir = mkdtempSync(join(tmpdir(), "murage-engine-end-"));
    fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: instrumentation(dir) });
    headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await api("GET", "/api/desktop-secret")).body.secret };
  }, 150_000);
  afterAll(async () => { await fixture?.close(); if (dir) rmSync(dir, { recursive: true, force: true }); });

  for (const engine of ENGINES) describe(engine.name, () => {
    for (const [how, ending] of [["text", "SIGABRT"], ["tool", "SIGABRT"], ["card", "SIGABRT"], ["text", "SIGKILL"], ["text", "exit 137"]] as const) {
      const id = `${engine.id}-${how}-${ending.toLowerCase().replace(" ", "")}`;
      it(`${how === "text" ? "with text shown" : how === "tool" ? "while a tool runs" : "with a card open"}, ended by ${ending}`, async () => {
        const bot = await makeBot(engine.id, `Bot ${id}`);
        if (how === "card") expect((await api("PATCH", `/api/bots/${bot.id}`, { autoApprove: false, autoReview: "off" })).status).toBe(200);
        await send(bot, `please __fixture_end_${how}_${id}__`);
        await running(id);
        if (how === "card") await expect.poll(async () => (await rows(bot.threadId)).filter(row => row.card?.requestHandle).length, { timeout: 20_000 }).toBe(1);
        if (how === "tool") await expect.poll(async () => (await rows(bot.threadId)).filter(row => /^(sleep 45|Bash)$/.test(row.tool?.name ?? "")).length, { timeout: 20_000 }).toBe(1);
        end(id, ending);
        await endedOnce(bot, bot.threadId, id);
        const next = `after ${id}`, before = (await replies(bot.threadId)).length;
        await send(bot, next);
        await expect.poll(async () => (await replies(bot.threadId)).length, { timeout: 40_000, message: "the next message gets its answer" }).toBeGreaterThan(before);
        await free(bot);
        await new Promise(r => setTimeout(r, 1_500)); // give a second send time to show itself
        expect(handed(next).filter(row => row.text.trimEnd().includes(next)), "the next message went out once").toHaveLength(1);
        expect(handed(`_${id}__`).filter(row => !row.text.includes(next)), "the ended message was not sent again").toHaveLength(1);
        expect(await errors(bot.threadId)).toHaveLength(1);
        expect((await replies(bot.threadId)).filter(text => text.includes(`Shown so far ${id}.`)), "the saved text was not saved again").toHaveLength(1);
      }, 180_000);
    }

    it("Try again on the ended reply sends the message once more, and only then", async () => {
      const id = `${engine.id}-again`;
      const bot = await makeBot(engine.id, `Bot ${id}`);
      const text = `please __fixture_end_text_${id}__`;
      await send(bot, text);
      await running(id);
      end(id, "SIGABRT");
      await endedOnce(bot, bot.threadId, id);
      end(id, "finish");
      const line = (await rows(bot.threadId)).find(row => row.role === "user")!;
      // the card's button (ChatView regenerate): the last message again, as an edit with the same words
      const again = await api("POST", `/api/bots/${bot.id}/messages/${line.id}/edit`, { text, threadId: bot.threadId });
      expect(again.status, JSON.stringify(again.body)).toBeLessThan(300);
      await expect.poll(async () => (await replies(bot.threadId)).join(" "), { timeout: 40_000 }).toContain("nd the rest.");
      await free(bot);
      expect(handed(`_${id}__`)).toHaveLength(2);
      expect(await errors(bot.threadId), "the ended try keeps its line on its own branch, the new one adds none").toHaveLength(1);
    }, 180_000);

    it("in a room, ended by SIGABRT", async () => {
      const id = `${engine.id}-room`;
      const bot = await makeBot(engine.id, `Bot ${id}`);
      const created = await api("POST", "/api/groups", { name: `Room ${id}`, memberIds: [bot.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: bot.id } } });
      const room = created.body.group as { id: string; threadId: string };
      const say = async (text: string) => { const sent = await api("POST", `/api/groups/${room.id}/messages`, { text }); expect(sent.status, JSON.stringify(sent.body)).toBeLessThan(300); };
      await say(`please __fixture_end_text_${id}__`);
      await running(id);
      end(id, "SIGABRT");
      await endedOnce(bot, room.threadId, id, true);
      const next = `after ${id}`, before = (await replies(room.threadId)).length;
      await say(next);
      await expect.poll(async () => (await replies(room.threadId)).length, { timeout: 60_000, message: "the room's next message gets its answer" }).toBeGreaterThan(before);
      await new Promise(r => setTimeout(r, 1_500));
      expect(handed(next)).toHaveLength(1);
      expect(handed(`_${id}__`).filter(row => !row.text.includes(next)), "the ended message was not sent again").toHaveLength(1);
      expect(await errors(room.threadId)).toHaveLength(1);
    }, 180_000);

    it("a second chat on the same engine goes on and finishes; the first one ends on its second reply", async () => {
      const id = `${engine.id}-one`, other = `${engine.id}-two`;
      const [first, second] = [await makeBot(engine.id, `Bot ${id}`), await makeBot(engine.id, `Bot ${other}`)];
      const greeted = (await replies(first.threadId)).length;
      await send(first, `hello ${id}`);
      await expect.poll(async () => (await replies(first.threadId)).length, { timeout: 40_000 }).toBeGreaterThan(greeted);
      await free(first);
      await send(first, `please __fixture_end_text_${id}__`);
      await send(second, `please __fixture_end_text_${other}__`);
      await running(id); await running(other);
      end(id, "SIGABRT");
      await endedOnce(first, first.threadId, id);
      expect(await busy(second), "the other chat still runs").toBe(true);
      expect(await errors(second.threadId)).toEqual([]);
      end(other, "finish");
      await expect.poll(async () => (await replies(second.threadId)).join(" "), { timeout: 40_000 }).toContain("nd the rest.");
      await free(second);
      expect(await errors(second.threadId)).toEqual([]);
      expect((await replies(second.threadId)).join(" "), "its own first text is still there").toContain(`Shown so far ${other}.`);
      expect(handed(`_${other}__`)).toHaveLength(1);
    }, 180_000);
  });
});
