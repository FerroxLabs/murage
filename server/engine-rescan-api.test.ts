// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { mkdirSync, writeFileSync } from "node:fs";
import { basename, delimiter, dirname, join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";

let server: VerificationServer;
let headers: Record<string, string>;
async function api(path: string, body?: unknown, method = body ? "POST" : "GET") {
  const res = await fetch(server.info.url + "/api/" + path, { method, headers, body: JSON.stringify(body) });
  return res.json() as Promise<any>;
}
type Row = { instanceId: string; snapshot: { state: string }; models: { options: { id: string }[] }; cliCandidates: string[] };
const scan = async () => (await api("instances?fresh=1")).instances as Row[];
let after: Row[], before: Row[];
beforeAll(async () => {
  server = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
    const { join } = await import('node:path');
    const { writeFileSync } = await import('node:fs');
    const home = process.env.HOME;
    process.env.VITEST = 'true';
    process.env.PATH = [home, ${JSON.stringify(dirname(process.execPath))}].join('${delimiter}');
    const instances = Object.fromEntries(['antigravityAgent','piAgent','codex','clineAgent'].map(driver => [driver,{driver,enabled:true,config:{}}]));
    instances.antigravityAgent.environment = { FAKE_AGY_TOOL_CALLS: "[]" };
    writeFileSync(join(home,'config.json'),JSON.stringify({instances}));
  ` });
  headers = { "content-type": "application/json", "x-murage-surface": "desktop", "x-murage-surface-secret": (await api("desktop-secret")).secret };
  before = await scan();
  const home = server.info.dataDir;
  const bin = join(home, ".local", "bin");
  const put = (path: string, body: string) => {
    if (process.platform === "win32") writeFileSync(path + ".cmd", '@echo off\r\nnode.exe "%~dp0' + basename(path) + '.cjs" %*\r\n');
    writeFileSync(path + (process.platform === "win32" ? ".cjs" : ""), "#!" + process.execPath + "\n" + body, { mode: 0o755 });
  };
  put(join(home, "cline"), 'console.log("1.2.3")');
  const existing = (await scan()).find(item => item.instanceId === "clineAgent")!;
  mkdirSync(bin, { recursive: true });
  put(join(bin, "codex"), 'if (process.argv[2] === "--version") console.log("codex-cli 0.177.3"); else process.exit(1)');
  put(join(bin, "pi"), `import("${new URL("./testing/fake-pi-cli.ts", import.meta.url).href}")`);
  put(join(bin, "agy"), `if (process.argv[2] === "models") console.log("fixture-model\\tFixture"); else import("${new URL("./testing/fake-agy-cli.ts", import.meta.url).href}")`);
  after = [existing, ...await scan()];
}, 120_000);
afterAll(async () => { await server?.close(); });

it.each([
  ["clineAgent", ""], ["codex", "gpt-6.3-astra"], ["piAgent", "openai/gpt-4o"], ["antigravityAgent", "fixture-model"],
])("first Check again finds %s and its models", (id, model) => {
  const row = after.find(item => item.instanceId === id)!;
  expect(before.find(item => item.instanceId === id)?.snapshot.state).toBe("unavailable");
  expect(row.cliCandidates.length).toBeGreaterThan(0);
  expect(row.snapshot.state).toBe("available");
  if (model) expect(row.models.options.map(item => item.id)).toContain(model);
});

it("runs a chat with the newly installed Antigravity", async () => {
  const { bot } = await api("bots", { name: "Fixture", modelSelection: { instanceId: "antigravityAgent", model: "fixture-model" } });
  expect(bot).toBeDefined();
  await api("bots/" + bot.id, { computer: "off", browser: false, composio: false }, "PATCH");
  await api("bots/" + bot.id + "/messages", { threadId: bot.threadId, text: "fixture message" });
  const replies: string[] = [];
  for (let i = 0; i < 50 && !replies.length; i++) {
    await new Promise(resolve => setTimeout(resolve, 200));
    const { messages } = await api("threads/" + bot.threadId + "/messages?limit=20");
    for (const message of messages) {
      if (message.role === "bot" && message.turnId && message.text) replies.push(message.text);
    }
  }
  expect(replies).toContain("done from fake agy");
});
