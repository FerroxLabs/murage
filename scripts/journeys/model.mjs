// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// model.mjs: a scripted model server on loopback for the packaged-app journeys. The app reaches it the way it reaches an owner's own
// local model (server/drivers/local-inject.ts, and Settings > own key with a loopback address). The app, its server and its Fuigo engine
// are the shipped ones; only the words come from here. What the last owner line asks for, by marker:
//   say-<tag>          "answer say-<tag>"                                 long-<n>-<tag>  n numbered lines, streamed
//   hold-<tag>         first words, then silence until release(<tag>)      sh-<tag>        one shell command that makes a file named <tag>
// Every request body is kept in `requests`, so a journey can read what an engine was really handed.
import { createServer } from "node:http";

export const MODEL = "journey-model:latest";
const textOf = content => typeof content === "string" ? content : Array.isArray(content) ? content.map(part => part?.text ?? "").join(" ") : "";
const MARK = /\b(say|long|hold|sh)-[a-z0-9]+(?:-[a-z0-9]+)?\b/g;
export const longLines = n => Array.from({ length: n }, (_, i) => `Row ${i + 1} of ${n}: the quick brown fox counts to ${i + 1}.`);

export async function startModel({ port = 11434, shellFile = () => "" } = {}) {
  const requests = [], held = new Map(), open = new Set();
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
    const row = { at: Date.now(), mark, stream: ask.stream === true, body, ended: null };
    requests.push(row);
    const usage = { prompt_tokens: 10, completion_tokens: 3, total_tokens: 13 };
    if (ask.stream !== true) return json(res, { id: "fx", object: "chat.completion", created: 1, model: MODEL, choices: [{ index: 0, message: { role: "assistant", content: `answer ${mark}` }, finish_reason: "stop" }], usage });
    open.add(row); res.on("close", () => { open.delete(row); row.ended ??= res.writableFinished ? "finished" : "cut"; });
    res.writeHead(200, { "content-type": "text/event-stream" });
    const put = (delta, finish_reason = null, extra = {}) => res.write(`data: ${JSON.stringify({ id: "fx", object: "chat.completion.chunk", created: 1, model: MODEL, choices: [{ index: 0, delta, finish_reason }], ...extra })}\n\n`);
    const done = reason => { put({}, reason, { usage }); res.end("data: [DONE]\n\n"); };
    put({ role: "assistant", content: "" });
    const [kind, first] = mark.split("-");
    if (kind === "sh" && !messages.slice(lastOwner + 1).some(m => m.role === "tool")) {
      const tool = (ask.tools ?? []).map(t => t.function).find(f => /shell|bash|terminal|exec|command/i.test(f?.name ?? ""));
      if (tool) {
        const args = {}, props = tool.parameters?.properties ?? {};
        for (const key of tool.parameters?.required ?? Object.keys(props)) args[key] = /command|cmd|script/i.test(key) ? shellFile(mark)
          : /integer|number/.test(props[key]?.type) ? 10000 : props[key]?.type === "boolean" ? false : props[key]?.type === "array" ? [] : "journey";
        put({ tool_calls: [{ index: 0, id: `call_${mark}`, type: "function", function: { name: tool.name, arguments: JSON.stringify(args) } }] });
        return done("tool_calls");
      }
      row.noTool = (ask.tools ?? []).map(t => t.function?.name);
    }
    if (kind === "long") {
      for (const line of longLines(Number(first))) { if (res.destroyed) return; put({ content: `${line}\n\n` }); await new Promise(r => setTimeout(r, 2)); }
      return done("stop");
    }
    if (kind === "hold") {
      put({ content: `begin ${mark} ` });
      await new Promise(go => { held.set(mark, go); res.on("close", go); });
      if (res.destroyed) return;
    }
    put({ content: `answer ${mark}` }); done("stop");
  });
  await new Promise((ok, bad) => { server.once("error", bad); server.listen(port, "127.0.0.1", ok); });
  return { requests, open, url: `http://127.0.0.1:${port}/v1`,
    release: mark => { held.get(mark)?.(); held.delete(mark); },
    /** how often the owner's line with this marker was the one being answered, on the streamed (real turn) requests */
    turns: mark => requests.filter(r => r.stream && r.mark === mark).length,
    close: () => new Promise(ok => { server.closeAllConnections(); server.close(ok); }) };
}
