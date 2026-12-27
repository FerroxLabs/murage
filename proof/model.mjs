// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// Scripted answers for the chat comparison. Only listen on loopback.
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";

export const MODEL = `fixture-${randomUUID()}:latest`;
const textOf = content => typeof content === "string" ? content : Array.isArray(content) ? content.map(part => part?.text ?? "").join(" ") : "";
const MARK = /\bsay-[a-z0-9]+\b/g;
export async function startModel({ port = 11434 } = {}) {
  const json = (res, value) => { res.setHeader("content-type", "application/json"); res.end(JSON.stringify(value)); };
  const server = createServer(async (req, res) => {
    let body = ""; for await (const chunk of req) body += chunk;
    if (req.method !== "POST" || !/chat\/completions$/.test(req.url)) {
      if (/\/api\/show$/.test(req.url)) return json(res, { capabilities: ["completion", "tools"], model_info: { "fixture.context_length": 131072 }, details: { family: "fixture" } });
      if (/\/api\/(tags|ps)$/.test(req.url)) return json(res, { models: [{ name: MODEL, model: MODEL, context_length: 131072, size: 1, details: { family: "fixture" } }] });
      if (/models/.test(req.url)) return json(res, { object: "list", data: [{ id: MODEL, object: "model", owned_by: "fixture" }] });
      if (/version/.test(req.url)) return json(res, { version: "0.99.0" });
      res.statusCode = 404; return json(res, {});
    }
    let ask = {}; try { ask = JSON.parse(body); } catch { /* answered as an empty request */ }
    const messages = ask.messages ?? [], lastOwner = messages.findLastIndex(m => m.role === "user" && textOf(m.content).match(MARK));
    const mark = lastOwner < 0 ? "none" : textOf(messages[lastOwner].content).match(MARK).at(-1);
    const usage = { prompt_tokens: 10, completion_tokens: 3, total_tokens: 13 };
    if (ask.stream !== true) return json(res, { id: "fx", object: "chat.completion", created: 1, model: MODEL, choices: [{ index: 0, message: { role: "assistant", content: `answer ${mark}` }, finish_reason: "stop" }], usage });
    res.writeHead(200, { "content-type": "text/event-stream" });
    const put = (delta, finish_reason = null, extra = {}) => res.write(`data: ${JSON.stringify({ id: "fx", object: "chat.completion.chunk", created: 1, model: MODEL, choices: [{ index: 0, delta, finish_reason }], ...extra })}\n\n`);
    const done = reason => { put({}, reason, { usage }); res.end("data: [DONE]\n\n"); };
    put({ role: "assistant", content: "" });
    put({ content: `answer ${mark}` }); done("stop");
  });
  await new Promise((ok, bad) => { server.once("error", bad); server.listen(port, "127.0.0.1", ok); });
  return { url: `http://127.0.0.1:${port}/v1`,
    close: () => new Promise(ok => { server.closeAllConnections(); server.close(ok); }) };
}
