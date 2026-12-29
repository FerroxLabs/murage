// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// A bot hands work to a teammate and is then cut off in its closing words (1.0.28, CUTREST): the hand-off it made is whole. At the level where the
// owner approves such contacts its card stays open for the owner and runs on their yes, exactly as after a whole answer. Real server, the
// shipped openai-compat engine against a local provider.
import { randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";

type Role = "sender" | "target";
let fixture: VerificationServer, headers: Record<string, string> = {}, provider: Server, end = "stop", targetId = "";
const asked: Record<Role, number> = { sender: 0, target: 0 };
const api = async (method: string, path: string, body?: unknown) => {
  const response = await fetch(fixture.info.url + path, { method, headers: { ...headers, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, body: await response.json().catch(() => null) as any };
};
const bot = async (role: Role, approvePeerComms: boolean) => {
  const made = (await api("POST", "/api/bots", { name: `${role === "sender" ? "Sender" : "Target"} ${randomUUID().slice(0, 4)}`, modelSelection: { instanceId: role, model: "fixture-1" } })).body.bot as { id: string; threadId: string };
  expect((await api("PATCH", `/api/bots/${made.id}`, { computer: "off", browser: false, composio: false, autoReview: "off", approvePeerComms, ...(approvePeerComms ? { alwaysAllow: [], autoApprove: false, fullAccess: false } : {}) })).status).toBe(200);
  return made;
};
/** The open or answered card of one tool: first the approval of the bot's own call, then the contact with the teammate it asks for. */
const card = async (threadId: string, tool: string) => ((await api("GET", `/api/threads/${threadId}/messages?limit=100`)).body.messages as any[]).findLast((row) => row.card?.requestHandle && row.card.tool === tool);
const busy = async (id: string) => (await api("GET", "/api/bots?messages=0")).body.bots.find((row: any) => row.id === id)?.busy;

describe.skipIf(process.platform === "win32")("a hand-off of a turn whose closing text was cut off", () => {
  beforeAll(async () => {
    provider = createServer((request, response) => {
      let text = "";
      request.on("data", (chunk) => (text += chunk));
      request.on("end", () => {
        if (!request.url?.endsWith("/chat/completions")) { response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ data: [{ id: "fixture-1" }] })); return; }
        const role: Role = request.url.startsWith("/sender/") ? "sender" : "target", body = JSON.parse(text);
        const tool = (body.tools ?? []).map((entry: any) => String(entry.function.name)).find((name: string) => name.endsWith("delegate_bot"));
        if (tool) asked[role]++;
        const first = role === "sender" && tool && body.messages.at(-1).role === "user";
        const message = first ? { role: "assistant", content: null, tool_calls: [{ index: 0, id: `call_${randomUUID()}`, type: "function", function: { name: tool, arguments: JSON.stringify({ bot_id: targetId, message: "check the report" }) } }] }
          : { role: "assistant", content: role === "sender" ? "I asked my teammate and" : "Checked." };
        const finish = first ? "tool_calls" : role === "sender" && tool ? end : "stop";
        if (body.stream !== true) { response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ choices: [{ index: 0, message, finish_reason: finish }] })); return; }
        const part = (value: unknown) => `data: ${JSON.stringify(value)}\n\n`;
        response.writeHead(200, { "content-type": "text/event-stream" }).end(part({ choices: [{ index: 0, delta: message, finish_reason: null }] }) + part({ choices: [{ index: 0, delta: {}, finish_reason: finish }] }) + "data: [DONE]\n\n");
      });
    });
    await new Promise<void>((resolve) => provider.listen(0, "127.0.0.1", resolve));
    const url = `http://127.0.0.1:${(provider.address() as AddressInfo).port}`;
    fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
      const fs = await import("node:fs"), path = await import("node:path");
      const file = path.join(process.env.MURAGE_DATA_DIR, "config.json"), cfg = JSON.parse(fs.readFileSync(file, "utf8"));
      for (const role of ["sender", "target"]) cfg.instances[role] = { driver: "openai-compat", displayName: "Fixture AI", config: { url: ${JSON.stringify(url)} + "/" + role + "/v1", key: "fixture", model: "fixture-1" } };
      fs.writeFileSync(file, JSON.stringify(cfg));` });
    headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await api("GET", "/api/desktop-secret")).body.secret };
  }, 150_000);
  afterAll(async () => { await fixture?.close(); await new Promise((resolve) => provider ? provider.close(resolve) : resolve(null)); });

  it.each([["its answer was whole", "stop", true], ["its closing text was cut", "length", true], ["its closing text was cut", "length", false]] as const)("%s (%s, the owner approves contacts: %s): the teammate gets the work once", async (_what, finish, approves) => {
    end = finish;
    const target = await bot("target", false), sender = await bot("sender", approves), before = asked.target;
    targetId = target.id;
    expect((await api("POST", `/api/bots/${sender.id}/messages`, { text: "Have the report checked." })).status).toBe(202);
    if (approves) {
      const answer = async (tool: string) => api("POST", `/api/threads/${sender.threadId}/respond`, { requestHandle: (await card(sender.threadId, tool)).card.requestHandle, action: "allow" });
      await expect.poll(async () => Boolean(await card(sender.threadId, "mcp__agents__delegate_bot")), { timeout: 40_000 }).toBe(true);
      expect((await answer("mcp__agents__delegate_bot")).status).toBe(200);
      await expect.poll(async () => Boolean(await card(sender.threadId, "delegate_bot")), { timeout: 20_000 }).toBe(true);
      await expect.poll(async () => JSON.stringify((await api("GET", `/api/threads/${sender.threadId}/messages?limit=100`)).body.messages), { timeout: 30_000 }).toContain("I asked my teammate and");
      await new Promise((resolve) => setTimeout(resolve, 1_500)); // the end of the turn has let go of everything it holds
      const open = (await card(sender.threadId, "delegate_bot")).card;
      expect(open.answered, "the card still waits for the owner").toBeUndefined();
      expect(asked.target).toBe(before);
      expect((await answer("delegate_bot")).status).toBe(200);
    }
    await expect.poll(() => asked.target, { timeout: 40_000 }).toBeGreaterThan(before);
    await expect.poll(() => busy(target.id), { timeout: 30_000 }).toBe(false);
    expect(asked.target).toBe(before + 1);
  }, 150_000);
});
