// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// MAIN-RULING FUIGO 1052 LAST THREE (b) / GATE WITNESS (2): a REAL Fuigo session, made by the real binary behind the real
// server with a fake Flux (a 127.0.0.1 model stub), goes with Delete chat and with the bot's removal; a second conversation's
// session stays until its own bot goes. conversation-deletion-api.test.ts plants the engine files; here the engine writes them.
// Opt-in: a network-disabled Linux container with FUIGO_REAL_ENGINE_BINARY (the published native binary).
// Owners: this witness = q1026-fuigo152; the engine's session layout = the Fuigo session; deletion = server/conversation-deletion.ts.
import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { rustUrlEncode } from "./conversation-deletion.ts";

const binary = process.env.FUIGO_REAL_ENGINE_BINARY;
const MARKER = "zq-real-session-7713";
let fixture: VerificationServer, headers: Record<string, string>, data: string, port = 0;
const flux = createServer(async (req, res) => {
  if (req.method === "GET" && req.url?.endsWith("/models")) {
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ object: "list", data: [{ id: "fixture-model", object: "model", owned_by: "fixture" }] }));
    return;
  }
  if (!req.url?.endsWith("/chat/completions")) { res.writeHead(404).end(); return; }
  for await (const _ of req) { /* drain */ }
  const base = { id: "chatcmpl-fixture", created: 0, model: "fixture-model", object: "chat.completion.chunk" };
  res.setHeader("content-type", "text/event-stream");
  for (const [delta, finish_reason] of [[{ role: "assistant", content: "DELETE_FIXTURE_OK" }, null], [{}, "stop"]]) {
    res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta, finish_reason }] })}\n\n`);
  }
  res.end("data: [DONE]\n\n");
});
const api = async (method: string, path: string, body?: unknown) => {
  const response = await fetch(`${fixture.info.url}${path}`, { method, headers: { "content-type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, body: await response.json() as any };
};
const serverLog = (): string => {
  try { return readFileSync(fixture.info.logPath, "utf8").split("\n").filter((line) => /conversation deletion|engine history|fuigo|NOT_STOPPED/i.test(line)).slice(-30).join("\n"); } catch { return "(no server log)"; }
};
/** The engine's own session folders for a conversation's working folder: <FUIGO_HOME>/sessions/<url-encoded cwd>/<session id>. */
const sessionsOf = (desk: string): string[] => {
  const dir = join(data, ".fuigo", "sessions", rustUrlEncode(desk));
  return existsSync(dir) ? readdirSync(dir).filter((id) => existsSync(join(dir, id, "chat_history.jsonl"))).map((id) => join(dir, id)) : [];
};

describe.skipIf(process.platform !== "linux" || !binary)("a real Fuigo session goes with Delete chat and with the bot", () => {
  beforeAll(async () => {
    await new Promise<void>((resolve) => flux.listen(0, "127.0.0.1", resolve));
    port = (flux.address() as { port: number }).port;
    const toml = ['[model."fixture-model"]', 'model = "fixture-model"', `base_url = "http://127.0.0.1:${port}/v1"`,
      'name = "Offline fixture"', 'env_key = "FIXTURE_MODEL_KEY"', 'api_backend = "chat_completions"', ""].join("\n");
    fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
      const fs=await import('node:fs');const path=await import('node:path');
      const file=path.join(process.env.MURAGE_DATA_DIR,'config.json');const cfg=JSON.parse(fs.readFileSync(file,'utf8'));
      cfg.instances.fuigoReal={driver:'fuigoAgent',displayName:'Fuigo',environment:{FUIGO_API_KEY:'sk-flux-'+'fixture-only',FIXTURE_MODEL_KEY:'fixture-only'},config:{cli:${JSON.stringify(binary)}}};
      fs.writeFileSync(file,JSON.stringify(cfg));
      fs.mkdirSync(path.join(process.env.MURAGE_DATA_DIR,'.fuigo'),{recursive:true});
      fs.writeFileSync(path.join(process.env.MURAGE_DATA_DIR,'.fuigo','config.toml'),${JSON.stringify(toml)});
    ` });
    data = realpathSync.native(fixture.info.dataDir);
    const proof = await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string };
    headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
  }, 60_000);
  afterAll(async () => { await fixture?.close(); flux.closeAllConnections(); flux.close(); });

  it("Delete chat removes the engine's session for that chat only; removing the bot removes the rest", async () => {
    const newBot = async (name: string) => {
      const created = await api("POST", "/api/bots", { name, modelSelection: { instanceId: "fuigoReal", model: "fixture-model" } });
      expect(created.status, JSON.stringify(created.body)).toBe(201);
      expect((await api("PATCH", `/api/bots/${created.body.bot.id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
      return created.body.bot;
    };
    const bot = await newBot("Real session");
    const other = await newBot("Other bot");
    const keep = bot.threadId as string;
    const doomed = (await api("POST", `/api/bots/${bot.id}/tasks`, { title: "Doomed" })).body.task.threadId as string;
    const desk = (botId: string, threadId: string) => join(data, "workspaces", botId, "threads", threadId);
    const talk = async (botId: string, threadId: string, text: string) => {
      expect((await api("POST", `/api/bots/${botId}/messages`, { threadId, text })).status).toBe(202);
      await expect.poll(() => sessionsOf(desk(botId, threadId)).length, { timeout: 60_000 }).toBe(1);
      await expect.poll(async () => (await api("GET", "/api/bots?messages=0")).body.bots.find((item: any) => item.id === botId).tasks.every((task: any) => !task.busy), { timeout: 60_000 }).toBe(true);
    };
    await talk(bot.id, doomed, `Reply with OK. ${MARKER}`);
    await talk(bot.id, keep, "Reply with OK. the other conversation");
    await talk(other.id, other.threadId, "Reply with OK. another bot");

    // the engine itself wrote these: a real session id, the typed words in its own transcript
    const [doomedSession] = sessionsOf(desk(bot.id, doomed));
    const [keptSession] = sessionsOf(desk(bot.id, keep));
    const [otherSession] = sessionsOf(desk(other.id, other.threadId));
    expect(readFileSync(join(doomedSession, "chat_history.jsonl"), "utf8")).toContain(MARKER);
    expect(readFileSync(join(doomedSession, "chat_history.jsonl"), "utf8")).toContain("DELETE_FIXTURE_OK");
    const keptBefore = readFileSync(join(keptSession, "chat_history.jsonl"), "utf8");

    const deleted = await api("DELETE", `/api/bots/${bot.id}/tasks/${doomed}`);
    expect(deleted.status, JSON.stringify(deleted.body)).toBe(200);
    expect(deleted.body.failed, `${JSON.stringify({ failed: deleted.body.failed, leftovers: deleted.body.leftovers })}\n${serverLog()}`).toBeUndefined();
    expect(existsSync(doomedSession), doomedSession).toBe(false);
    const keptChat = join(keptSession, "chat_history.jsonl");
    expect(existsSync(keptChat) && readFileSync(keptChat, "utf8")).toBe(keptBefore);

    const removed = await api("DELETE", `/api/bots/${bot.id}`);
    expect(removed.status, JSON.stringify(removed.body)).toBe(200);
    expect(existsSync(keptSession), keptSession).toBe(false);
    expect(existsSync(join(otherSession, "chat_history.jsonl")), otherSession).toBe(true);
  }, 300_000);
});
