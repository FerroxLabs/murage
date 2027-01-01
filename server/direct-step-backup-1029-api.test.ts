// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Ferrox Labs
//
// A direct chat on the shipped openai-compat engine meets its usage limit with a backup model set. When a step of that message already
// ran, the message is not sent again on the backup: the step would run twice. When nothing ran, the backup takes over as before.
// Real server, real POST /api/bots/:id/messages, a local provider; save_prompt_block keeps every run as a new version.
import { randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { raiseLevel } from "./testing/raise-level.ts";

type Engine = "first" | "second";
type Step = "act" | "limit" | { say: string };
let fixture: VerificationServer, headers: Record<string, string>, provider: Server;
const plan: Record<Engine, Step[]> = { first: [], second: [] };
const asked: Record<Engine, number> = { first: 0, second: 0 };
const api = async (method: string, path: string, body?: unknown) => {
  const response = await fetch(fixture.info.url + path, { method, headers: { ...headers, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, body: await response.json().catch(() => null) as any };
};

/** Sends one owner message to a bot on `first` with `second` as its backup, and waits until the chat is quiet. */
const send = async () => {
  const bot = (await api("POST", "/api/bots", { name: "Notice bot", modelSelection: { instanceId: "first", model: "fixture-1" } })).body.bot;
  expect((await raiseLevel(api, bot.id, { noLimits: true, acknowledgeNoLimits: true, autoReview: "off", computer: "off", browser: false, composio: false })).status).toBe(200);
  expect((await api("PUT", `/api/bots/${bot.id}/limit-backup`, { selection: { instanceId: "second", model: "fixture-1" }, routines: false })).status).toBe(200);
  expect((await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "Save the notice", sendId: `step-${randomUUID()}` })).status).toBeLessThan(300);
  const rows = async () => (await api("GET", `/api/threads/${bot.threadId}/messages?limit=200`)).body.messages as any[];
  await expect.poll(async () => (await rows()).some((row) => /^error:|took over|reached its limit/i.test(row.tool?.name ?? "")), { timeout: 30_000 }).toBe(true);
  let quiet = 0;
  await expect.poll(async () => {
    const busy = (await api("GET", "/api/bots?messages=0")).body.bots.find((entry: any) => entry.id === bot.id)?.busy;
    return quiet = busy ? 0 : quiet + 1;
  }, { timeout: 30_000, interval: 250 }).toBeGreaterThan(8);
  const blocks = (await api("GET", "/api/images/library")).body.blocks as Array<{ name: string; botId?: string; version: number }>;
  return { runs: blocks.filter((block) => block.name === "notice" && block.botId === bot.id).reduce((most, block) => Math.max(most, block.version), 0), rows: await rows() };
};

describe.skipIf(process.platform === "win32")("a direct chat that meets its limit after a step ran", () => {
  beforeAll(async () => {
    provider = createServer((request, response) => {
      let text = "";
      request.on("data", (chunk) => (text += chunk));
      request.on("end", () => {
        const engine: Engine = request.url?.startsWith("/first/") ? "first" : "second";
        const json = (status: number, value: unknown) => { response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(value)); };
        if (!request.url?.endsWith("/chat/completions")) { json(200, { data: [{ id: "fixture-1" }] }); return; }
        const body = JSON.parse(text);
        const tool = (body.tools ?? []).map((entry: any) => String(entry.function.name)).find((name: string) => name.endsWith("save_prompt_block"));
        const usage = { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 };
        // a side request of the server (a title, a summary) is no turn of the chat
        const step: Step = tool ? plan[engine].shift() ?? { say: "Nothing more." } : { say: "Fixture." };
        if (tool) asked[engine]++;
        if (step === "limit") { json(402, { error: { message: "You have hit your usage limit." } }); return; }
        const call = { id: `call_${randomUUID()}`, type: "function", function: { name: tool, arguments: JSON.stringify({ name: "notice", text: `notice text ${randomUUID()}` }) } };
        const message = step === "act" ? { role: "assistant", content: null, tool_calls: [call] } : { role: "assistant", content: step.say };
        const finish = step === "act" ? "tool_calls" : "stop";
        if (body.stream !== true) { json(200, { choices: [{ index: 0, message, finish_reason: finish }], usage }); return; }
        const delta = step === "act" ? { ...message, tool_calls: [{ index: 0, ...call }] } : message;
        const part = (value: unknown) => `data: ${JSON.stringify(value)}\n\n`;
        response.writeHead(200, { "content-type": "text/event-stream" })
          .end(part({ choices: [{ index: 0, delta, finish_reason: null }] }) + part({ choices: [{ index: 0, delta: {}, finish_reason: finish }], usage }) + "data: [DONE]\n\n");
      });
    });
    await new Promise<void>((resolve) => provider.listen(0, "127.0.0.1", resolve));
    const url = `http://127.0.0.1:${(provider.address() as AddressInfo).port}`;
    fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
      const fs = await import("node:fs"), path = await import("node:path");
      const file = path.join(process.env.MURAGE_DATA_DIR, "config.json"), cfg = JSON.parse(fs.readFileSync(file, "utf8"));
      for (const name of ["first", "second"]) cfg.instances[name] = { driver: "openai-compat", displayName: "Fixture " + name, config: { url: ${JSON.stringify(url)} + "/" + name + "/v1", key: "fixture", model: "fixture-1" } };
      fs.writeFileSync(file, JSON.stringify(cfg));
    ` });
    const proof = await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string };
    headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
  }, 120_000);
  afterAll(async () => { await fixture?.close(); await new Promise((resolve) => provider ? provider.close(resolve) : resolve(null)); });
  beforeEach(() => { for (const engine of ["first", "second"] as const) { plan[engine] = []; asked[engine] = 0; } });

  it("the step ran: the backup is not handed the message, and the step ran once", async () => {
    plan.first = ["act", "limit"];
    plan.second = ["act", { say: "Saved." }];
    const { runs, rows } = await send();
    expect({ asked, runs }, JSON.stringify(rows.map((row) => [row.role, row.tool?.name, row.text]))).toEqual({ asked: { first: 2, second: 0 }, runs: 1 });
  }, 90_000);

  it("nothing ran: the backup takes the message over", async () => {
    plan.first = ["limit"];
    plan.second = ["act", { say: "Saved." }];
    const { runs, rows } = await send();
    expect({ asked, runs }, JSON.stringify(rows.map((row) => [row.role, row.tool?.name, row.text]))).toEqual({ asked: { first: 1, second: 2 }, runs: 1 });
  }, 90_000);
});
