// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { randomUUID } from "node:crypto";
import { createServer, type ServerResponse } from "node:http";
import { once } from "node:events";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { raiseLevel } from "./testing/raise-level.ts";

let fixture: VerificationServer, headers: Record<string, string>;
const api = async (method: string, path: string, body?: unknown) => {
  const response = await fetch(fixture.info.url + path, { method, headers, body: JSON.stringify(body) });
  return { status: response.status, body: await response.json() as any };
};
const action = async (body: unknown) => {
  const result = await api("POST", "/api/memory/action", body);
  expect(result.status).toBe(200);
  return result.body;
};

let reply: (sent: string, res: ServerResponse) => Promise<void>;
const model = createServer(async (req, res) => {
  if (req.url?.endsWith("/models")) return res.end(JSON.stringify({ data: [{ id: "sample" }] }));
  if (!req.url?.endsWith("/chat/completions")) return res.writeHead(404).end();
  let sent = "";
  for await (const chunk of req.setEncoding("utf8")) sent += chunk;
  await reply(sent, res);
});
beforeAll(async () => {
  model.listen(0, "127.0.0.1");
  await once(model, "listening");
  const address = model.address();
  if (!address || typeof address === "string") throw Error("missing fixture port");
  fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
    const { readFileSync, writeFileSync } = await import("node:fs");
    const file = process.env.MURAGE_DATA_DIR + "/config.json", config = JSON.parse(readFileSync(file, "utf8"));
    const url = "http://127.0.0.1:${address.port}/v1", key = crypto.randomUUID();
    config.instances = {
      compat: { driver: "openai-compat", config: { url, key, model: "sample" } },
      grok: { driver: "grok", config: { url }, environment: { XAI_API_KEY: key } },
      minimax: { driver: "minimax", config: { url }, environment: { MINIMAX_API_KEY: key } },
    };
    writeFileSync(file, JSON.stringify(config));
  ` });
  const { secret } = await (await fetch(fixture.info.url + "/api/desktop-secret")).json() as { secret: string };
  headers = { "content-type": "application/json", "x-murage-surface": "desktop", "x-murage-surface-secret": secret };
  expect((await api("GET", "/api/memory/status")).body.mode).toBe("active");
  expect((await api("POST", "/api/memory/action", { action: "notes-list" })).status).toBe(400);
}, 120000);
afterAll(async () => { model.close(); await fixture?.close(); }, 60000);

for (const instanceId of ["compat", "grok", "minimax"]) {
  it.each(["control", "round", "hop", "lookup", "frame", "search", "room", "recall"])("R29 " + instanceId + " %s", async kind => {
    const { bot } = (await api("POST", "/api/bots", { name: `Sample ${instanceId} ${kind}`, modelSelection: { instanceId, model: "sample" } })).body;
    expect((await raiseLevel(api, bot.id, { noLimits: true, acknowledgeNoLimits: true, autoReview: "off", computer: "off", browser: false, composio: false })).status).toBe(200);
    const room = kind === "room" && (await api("POST", "/api/projects", {
      clientId: randomUUID(), purpose: "Sample inventory", mode: "bots", members: [bot.id],
    })).body.group;
    let scopeId: string | undefined;
    if (kind === "room") {
      expect(room.threadId).toBeTruthy();
      await expect.poll(async () => scopeId = (await api("GET", "/api/memory/status")).body.scopes.find((item: any) => item.kind === "room" && item.ownerKey === room.id)?.id, { timeout: 20000 }).toBeTruthy();
    }
    const save = async (text: string, pin: boolean) => {
      const { record: { id, version } } = await action({ action: "remember", actionId: randomUUID(), text, scopeId });
      if (pin) await action({ action: "pin", id, version, pinned: true });
      return { id, version };
    };
    const part = `kestrel ${instanceId} ${kind}`, text = `Store "${part}" <upstairs> ${kind === "recall" ? "aquamarine" + instanceId : "today"}.`, kept = `tulip ${instanceId} ${kind}`;
    const handles = [await save(kept, true)];
    const late = kind === "lookup" || kind === "search";
    if (!late) handles.unshift(await save(text, kind !== "recall"));
    if (kind === "round") handles.push(await save('"text"', true));
    const frameOnly = kind === "frame" || kind === "recall";
    const requests: string[] = [];
    let status: number | undefined;
    reply = async (sent, res) => {
      const n = requests.push(sent);
      if (n === 1 && late) handles.unshift(await save(text, false));
      if (n === 2 && kind !== "control") {
        if (kind === "round") await action({ action: "forget", kind: "record", id: handles[2]!.id });
        status = (await api("POST", "/api/memory/action", { action: "forget", kind: "record", id: handles[0]!.id })).status;
      }
      if (n === 2 && (kind === "control" || kind === "hop" || kind === "room")) {
        res.writeHead(307, { location: "/v1/next/chat/completions" }).end();
        return;
      }
      const tool = n === 1 && kind !== "search" ? "memory_get" : n <= 2 ? "memory_search" : undefined;
      const name = JSON.parse(sent).tools?.find((t: any) => t.function.name.endsWith(tool))?.function.name;
      const args = n === 2 ? { query: text } : kind === "search" ? { query: "upstairs" } : { handles: frameOnly ? handles.slice(1) : handles };
      const call = { index: 0, id: "step" + n, type: "function", function: { name, arguments: JSON.stringify(args) } };
      const delta = tool ? { content: n === 2 ? `I saw ${part}.` : null, reasoning_content: n === 2 ? part : undefined, tool_calls: [call] } : { content: "Round complete." };
      const frame = (delta: unknown, finish_reason: string | null) => "data: " + JSON.stringify({ choices: [{ index: 0, delta, finish_reason }] }) + "\n\n";
      res.writeHead(200, { "content-type": "text/event-stream" }).end(frame(delta, null) + frame({}, tool ? "tool_calls" : "stop") + "data: [DONE]\n\n");
    };
    const query = kind === "recall" ? `Check aquamarine${instanceId} upstairs.` : "Check the inventory.";
    const sent = room ? await api("POST", `/api/groups/${room.id}/messages`, { text: query })
      : await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: query });
    expect(sent.status).toBe(202);
    await expect.poll(async () => {
      if (!room) return (await api("GET", `/api/bots/${bot.id}`)).body.bot.busy;
      const state = (await api("GET", "/api/bots?messages=0")).body.groups.find((group: any) => group.id === room.id);
      return !requests.length || Boolean(state.working || state.busyBotId);
    }, { timeout: 60000 }).toBe(false);
    const lines = (await api("GET", `/api/threads/${(room || bot).threadId}/messages?limit=100`)).body.messages;
    if (room) {
      expect(status).toBe(200);
      expect(requests.map(body => [body.includes(part), body.includes(kept)])).toEqual([[true, true], [true, true]]);
      return;
    }
    expect(lines.some((line: any) => line.role === "bot" && line.kind === "text" && line.text.includes("Round complete."))).toBe(true);
    expect(requests).toHaveLength(3);
    const [first, second, last] = requests.map(body => JSON.parse(body));
    expect(requests[0]!.includes(part)).toBe(!late);
    expect(second.messages.at(-1).content.includes(part)).toBe(!frameOnly);
    if (kind !== "search") expect(second.messages.at(-1).content.includes(kept)).toBe(true);
    expect(requests[1] === JSON.stringify({ ...first, messages: [...first.messages, ...second.messages.slice(-2)] })).toBe(true);
    const calls = last.messages.flatMap((m: any) => m.tool_calls ?? []);
    const results = last.messages.filter((m: any) => m.role === "tool");
    const ids = kind === "control" || kind === "hop" ? ["step1"] : ["step1", "step2"];
    expect(calls.map((call: any) => call.id)).toEqual(ids);
    expect(results.map((m: any) => m.tool_call_id)).toEqual(ids);
    for (const call of calls) expect(JSON.parse(call.function.arguments)).toBeTypeOf("object");
    const result = JSON.parse(results[0].content).result;
    expect(() => JSON.parse(result)).not.toThrow();
    const read = JSON.parse(result);
    if (kind === "search") expect(read.hits.length).toBeGreaterThan(0);
    else expect(read.records[frameOnly ? 0 : 1].text).toBe(kept);
    expect(last.messages.find((m: any) => m.role === "user").content.includes(kept)).toBe(true);
    expect(last.tools).toEqual(first.tools);
    if (kind === "control") expect(requests[2] === requests[1]).toBe(true);
    else {
      expect(status).toBe(200);
      expect(requests.slice(2).some(body => body.includes(part))).toBe(false);
      if (kind === "round") expect(read.records[2].text).not.toBe('"text"');
    }
  }, 90000);
}
