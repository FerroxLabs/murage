// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { once } from "node:events";
import { createServer } from "node:http";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../../scripts/control-murage.ts";
import { DatabaseSync } from "../testing/sqlite-metered.ts";

const quote = "I keep my green tea in the pantry.";
const claims = [quote, ...["A", "B", "C", "D"].map(label => "The owner stores green tea in the pantry " + label)];
let fixture: VerificationServer, headers: Record<string, string>;
const model = createServer();
afterEach(async () => {
  await fixture?.close();
  model.close(); model.closeAllConnections(); model.removeAllListeners("request");
});
async function api(method: string, path: string, body?: unknown) {
  const res = await fetch(fixture.info.url + path, { method, headers, body: JSON.stringify(body) });
  expect(res.status, path).toBeLessThan(300);
  return res.json() as Promise<any>;
}
function read(sql: string) {
  const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
  try { return db.prepare(sql).all(); } finally { db.close(); }
}
async function story(upgrade = false, interrupt = false) {
  const calls: string[] = [];
  model.on("request", async (req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.url?.endsWith("/models")) return res.end(JSON.stringify({ data: [{ id: "tea" }] }));
    let body = "";
    for await (const chunk of req) body += chunk;
    const message = JSON.parse(JSON.parse(body).messages.at(-1).content);
    let content = "[]", finish = "stop";
    if (message.source?.includes(quote)) {
      calls.push("extract");
      if (interrupt && calls.length === 1) return;
      if (upgrade) finish = "length";
      else if (!interrupt) content = JSON.stringify(claims.map(text => ({ text, quote, claimType: "owner-statement" })));
    } else if (message.quote === quote) {
      calls.push(message.text);
      if (calls.length <= 4) finish = "length";
      else content = '{"supported":true}';
    }
    res.end(JSON.stringify({ choices: [{ finish_reason: finish, message: { content } }], usage: { prompt_tokens: 10, completion_tokens: 5 } }));
  });
  model.listen(0, "127.0.0.1");
  await once(model, "listening");
  const url = "http://127.0.0.1:" + (model.address() as { port: number }).port + "/v1";
  // A local instance writes the pre-upgrade mark using the same instance and model.
  // On restart route its Flux destination to the same isolated HTTP service.
  fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
    import { systemLoad } from ${JSON.stringify(new URL("../system-load.ts", import.meta.url).href)};
    systemLoad.overloaded = () => false;
    process.env.MURAGE_MEMCORE = "0";
    const fs = await import("node:fs"), path = await import("node:path");
    const file = path.join(process.env.MURAGE_DATA_DIR, "config.json");
    const cfg = JSON.parse(fs.readFileSync(file, "utf8")), restart = !!cfg.instances.tea;
    const local = "${url}", remote = "https://api.fluxrouter.ai/v1";
    cfg.instances.tea = {driver:"openai-compat",config:{url:restart && ${upgrade} ? remote : local, key:"fixture",model:"tea"}};
    fs.writeFileSync(file, JSON.stringify(cfg));
    const send = globalThis.fetch;
    globalThis.fetch = (url, init) => send(String(url).startsWith(remote) ? String(url).replace(remote, local) : url, init);
    if (restart) { const now = Date.now; Date.now = () => now() + 3700000; }
  ` });
  headers = { "content-type": "application/json", "x-murage-surface": "desktop",
    "x-murage-surface-secret": (await api("GET", "/api/desktop-secret")).secret };
  await api("POST", "/api/memory/action", { action: "configure", mode: "active", extractorInstanceId: "tea" });
  const engine = (await api("GET", "/api/instances")).instances.find((row: any) => row.instanceId === "verification");
  const { bot } = await api("POST", "/api/bots", { name: "Tea", modelSelection: { instanceId: "verification", model: engine.models.options[0].id } });
  await api("PATCH", "/api/bots/" + bot.id, { computer: "off", browser: false, composio: false });
  await api("POST", "/api/bots/" + bot.id + "/messages", { threadId: bot.threadId, text: quote });
  const intent = () => JSON.parse(String(read(`SELECT b.intent FROM memory_scope_bindings b JOIN memory_sources s
    ON s.id=json_extract(b.intent,'$.sourceId') WHERE b.subject_id IN ('consolidation','consolidation-pending') AND s.speaker='owner'`)[0]?.intent ?? "{}"));
  if (interrupt) await expect.poll(() => calls.length, { timeout: 30000 }).toBe(1);
  else await expect.poll(() => intent().status, { timeout: 30000 }).toBe(upgrade ? "complete" : "deferred");
  return { calls, intent, bot };
}

it("a paid extraction survives a pause and restart with just one open check", async () => {
  const { calls, intent } = await story();
  const active = () => read("SELECT text FROM memory_records WHERE kind='fact' AND state='active' ORDER BY text").map(row => row.text);
  const initial = { active: active(), attempts: intent().extractionAttempts, calls: [...calls] };
  await fixture.restart();
  await expect.poll(() => intent().status, { timeout: 30000 }).toBe("complete");
  expect({ initial, calls, active: active(), count: intent().candidateCount }).toEqual({
    initial: { active: [quote], attempts: 0, calls: ["extract", ...claims.slice(1, 4)] },
    calls: ["extract", ...claims.slice(1)], active: [quote, claims[4]], count: 5,
  });
}, 90000);

it("an upgraded Flux instance honors the existing paid cut-off on automatic retry", async () => {
  const { calls, intent } = await story(true);
  expect(intent().skipped[0].cutOff[0].limit).toBe(2000);
  await fixture.restart();
  await expect.poll(() => read("SELECT json_extract(intent,'$.run') AS n FROM memory_scope_bindings WHERE subject_id='consolidation-skip-due'")[0]?.n, { timeout: 30000 }).toBe(1);
  await expect.poll(() => intent().status).toBe("complete");
  expect(calls).toEqual(["extract"]);
}, 90000);

it("a crash after the provider receives extraction leaves the source unlearned", async () => {
  const { calls, intent } = await story(false, true);
  const exited = once(fixture.child, "exit");
  fixture.child.kill("SIGKILL");
  await exited;
  await fixture.restart();
  await expect.poll(() => intent().status, { timeout: 30000 }).toBe("complete");
  expect([calls, intent().candidateCount]).toEqual([["extract"], 0]);
}, 90000);
