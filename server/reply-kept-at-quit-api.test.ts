// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// What the owner finds of a reply that was being written when Murage quit, or when the owner pressed Stop (1.0.28, ENGINEDEATHQUIT). A
// booted server and stand-in engines (testing/fake-engine-end.ts) that hold a turn open with an unfinished text block: the text the
// owner already read is in the chat afterwards, once, with the line that says the reply was cut, and nothing is sent again.
// An engine that ends by itself is in engine-ends-mid-reply-api.test.ts; Codex's row is here.
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { POWER_BLOCK_UNWRAP_SOURCE } from "./testing/power-block-test.ts";

const TESTING = join(dirname(fileURLToPath(import.meta.url)), "testing");
const FAKE_ACP = join(TESTING, "fake-acp-cli.ts"), FAKE_CODEX = join(TESTING, "fake-codex-app-server.ts");
const CUSTOM_HOST = new URL("./drivers/acp/custom.ts", import.meta.url).href;
const ENGINES = ["claudequit", "codexquit", "acpquit"] as const;
const CLOSE_LINE = "stopped: Murage closed while this was running";

const instrumentation = (dir: string) => `${POWER_BLOCK_UNWRAP_SOURCE}
process.env.NODE_ENV = 'test';
const { customAcpSupport } = await import(${JSON.stringify(CUSTOM_HOST)}); customAcpSupport.fluxReach = () => "elsewhere";
const fs = await import('node:fs'); const path = await import('node:path');
const file = path.join(process.env.MURAGE_DATA_DIR, 'config.json'); const cfg = JSON.parse(fs.readFileSync(file, 'utf8'));
const end = { FAKE_ENGINE_END_DIR: ${JSON.stringify(dir)} };
if (!cfg.instances.claudequit) {
  const claude = Object.values(cfg.instances).find(entry => entry.driver === 'claudeAgent');
  cfg.instances.claudequit = { ...claude, displayName: 'Claude quit', environment: { ...claude.environment, ...end } };
  cfg.instances.codexquit = { driver: 'codex', displayName: 'Codex quit', config: { cli: ${JSON.stringify(FAKE_CODEX)}, fullAuto: false }, environment: end };
  cfg.instances.acpquit = { driver: 'customAcp', displayName: 'Other quit', config: { cli: ${JSON.stringify(FAKE_ACP)}, fullAuto: false }, environment: { ...end, FAKE_ACP_MCP_READY: '1', FAKE_ACP_MCP_READY_METHOD: '_fuigo/mcp_initialized', FAKE_ACP_MCP_CONNECT: '1', FAKE_ACP_UNIQUE_SESSIONS: '1' } };
  fs.writeFileSync(file, JSON.stringify(cfg));
}
`;

interface Row { id: string; parentId?: string | null; role: string; kind: string; text?: string; tool?: { name: string } }

/** The rows as the chat shows them: each under its parent (the page itself is in the order they were written). */
const inOrder = (rows: Row[]) => {
  const parents = new Set(rows.map(row => row.parentId)), out: Row[] = [];
  for (let row = rows.findLast(entry => !parents.has(entry.id)); row; row = rows.find(entry => entry.id === row!.parentId)) out.unshift(row);
  return out;
};

describe.skipIf(process.platform === "win32")("a reply that was being written", () => {
  let fixture: VerificationServer, headers: Record<string, string> = {}, dir: string;
  const api = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(fixture.info.url + path, { method, headers: { ...headers, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: response.status, body: (await response.json()) as any };
  };
  const login = async () => { headers = {}; headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await api("GET", "/api/desktop-secret")).body.secret }; };
  const rows = async (threadId: string): Promise<Row[]> => (await api("GET", `/api/threads/${threadId}/messages?limit=200`)).body.messages;
  const shown = async (threadId: string, id: string) => (await rows(threadId)).filter(row => row.role === "bot" && row.kind === "text" && row.text?.includes(`Shown so far ${id}.`));
  const handed = (id: string) => { try { return readFileSync(join(dir, "prompts.jsonl"), "utf8").split("\n").filter(line => line.includes(`_${id}__`)); } catch { return []; } };
  const busy = async (bot: { id: string }) => (await api("GET", "/api/bots?messages=0")).body.bots.find((entry: any) => entry.id === bot.id)?.busy;
  /** A bot on this engine, in the middle of a reply: its first text is out, and the block (or a running tool after it) is still open. */
  const midReply = async (instanceId: string, how: "text" | "tool", id: string) => {
    const instance = (await api("GET", "/api/instances")).body.instances.find((entry: any) => entry.instanceId === instanceId);
    expect(instance, instanceId).toBeTruthy();
    const created = await api("POST", "/api/bots", { name: `Bot ${id}`, modelSelection: { instanceId, model: instance.models?.default || instance.models?.options?.[0]?.id || "fixture-model" } });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const bot = created.body.bot as { id: string; threadId: string };
    expect((await api("PATCH", `/api/bots/${bot.id}`, { suggestNextSteps: true, computer: "off", browser: false, composio: false })).status).toBe(200);
    expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: `please __fixture_end_${how}_${id}__` })).status).toBe(202);
    await expect.poll(() => handed(id).length, { timeout: 40_000, message: `${id} reached the engine` }).toBe(1);
    await new Promise(r => setTimeout(r, 600));
    return { ...bot, note: id };
  };

  beforeAll(async () => {
    for (const cli of [FAKE_ACP, FAKE_CODEX]) chmodSync(cli, 0o755);
    dir = mkdtempSync(join(tmpdir(), "murage-reply-quit-"));
    fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: instrumentation(dir) });
    await login();
  }, 150_000);
  afterAll(async () => { await fixture?.close(); if (dir) rmSync(dir, { recursive: true, force: true }); });

  it.each(ENGINES)("keeps its text when the owner presses Stop (%s)", async (engine) => {
    const bot = await midReply(engine, "text", `${engine}-stop`);
    expect((await api("POST", `/api/bots/${bot.id}/interrupt`)).status).toBeLessThan(300);
    await expect.poll(() => busy(bot), { timeout: 30_000 }).toBe(false);
    expect(await shown(bot.threadId, bot.note), "the text so far stays, once").toHaveLength(1);
    expect((await rows(bot.threadId)).filter(row => row.tool?.name.startsWith("error:")), "a Stop is no failure").toEqual([]);
  }, 120_000);

  it("keeps its text ahead of the line when Codex ends by itself", async () => {
    const bot = await midReply("codexquit", "text", "codexquit-end");
    writeFileSync(join(dir, bot.note), "SIGABRT");
    await expect.poll(async () => (await rows(bot.threadId)).at(-1)?.tool?.name ?? "", { timeout: 30_000, message: "the line that offers Try again is the last one" }).toMatch(/^error:.*before it finished its reply/);
    await expect.poll(() => busy(bot), { timeout: 30_000 }).toBe(false);
    expect(await shown(bot.threadId, bot.note), "the text so far stays, once").toHaveLength(1);
  }, 120_000);

  it("keeps its text when Murage quits, on every engine, and nothing is sent again", async () => {
    const bots: Array<{ id: string; threadId: string; note: string }> = [];
    for (const engine of ENGINES) for (const how of ["text", "tool"] as const) bots.push(await midReply(engine, how, `${engine}-${how}`));
    const closing = fixture.child;
    const ended = new Promise(resolve => closing.once("exit", resolve));
    closing.kill("SIGTERM");
    await ended;
    await fixture.restart();
    await login();
    const found: Record<string, { text: number; line: number; sent: number; order: string[]; suggested: unknown[] }> = {};
    for (const bot of bots) found[bot.note] = {
      text: (await shown(bot.threadId, bot.note)).length,
      line: (await rows(bot.threadId)).filter(row => row.tool?.name === CLOSE_LINE).length,
      sent: handed(bot.note).length,
      order: inOrder(await rows(bot.threadId)).flatMap(row => row.tool?.name === CLOSE_LINE ? ["line"] : row.role === "bot" && row.text?.includes(`Shown so far ${bot.note}.`) ? ["text"] : []),
      suggested: (await api("GET", `/api/threads/${bot.threadId}/suggested-next`)).body.suggestions,
    };
    expect(found).toEqual(Object.fromEntries(bots.map(bot => [bot.note, { text: 1, line: 1, sent: 1, order: ["text", "line"], suggested: [] }])));
  }, 240_000);
});
