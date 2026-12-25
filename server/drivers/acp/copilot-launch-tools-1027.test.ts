// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Copilot reads its tools from the file it is started with. The booted server, the real driver, relay and bundled tool
// servers; only the Copilot program is a fake, and it starts every server of that file as the real one does.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, runControlMurage, type VerificationServer } from "../../../scripts/control-murage.ts";

let fixture: VerificationServer;
let headers: Record<string, string>;
const launcher = fileURLToPath(new URL("../../testing/fake-copilot-launcher.mjs", import.meta.url));

async function api(method: string, path: string, body?: unknown): Promise<any> {
  const response = await fetch(fixture.info.url + path, {
    method, headers: { ...headers, "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const result = await response.json();
  expect(response.ok, JSON.stringify(result)).toBe(true);
  return result;
}

beforeAll(async () => {
  fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
    const fs = await import('node:fs'); const path = await import('node:path');
    const data = process.env.MURAGE_DATA_DIR, file = path.join(data, 'config.json');
    const config = JSON.parse(fs.readFileSync(file, 'utf8'));
    config.instances.copilot = { driver: 'copilotAgent', config: { cli: ${JSON.stringify(`${JSON.stringify(process.execPath)} ${JSON.stringify(launcher)}`)} },
      environment: { COPILOT_FIXTURE_RECEIPT: path.join(data, 'turns.jsonl'), COPILOT_FIXTURE_CONNECT: path.join(data, 'servers.jsonl') } };
    fs.writeFileSync(file, JSON.stringify(config));
  ` });
  const proof = await (await fetch(fixture.info.url + "/api/desktop-secret")).json() as { secret: string };
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
}, 120_000);
afterAll(async () => { await fixture?.close(); });

it("a Copilot bot's own tools answer on the first turn and on the next", async () => {
  const { bot } = await api("POST", "/api/bots", { name: "Copilot fixture", modelSelection: { instanceId: "copilot", model: "auto" } });
  await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false });
  const log = join(fixture.info.dataDir, "servers.jsonl");
  const rows = () => existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line)) : [];
  for (const text of ["Hello", "Hello again"]) {
    const before = rows().length;
    await api("POST", `/api/bots/${bot.id}/messages`, { text, threadId: bot.threadId });
    const waited = await runControlMurage(["wait", "--bot", bot.id, "--timeout", "20", "--url", fixture.info.url]);
    const turn = rows().slice(before);
    // computer, browser and connected apps are off: Murage's own two servers, each started once, and nothing beside them
    expect(turn.map(row => [row.name, row.tools > 0]).sort()).toEqual([["agents", true], ["murage-memory", true]]);
    for (const row of turn) {
      expect(row.entry).toMatch(/cli-mount-shim\S* --server /);
      expect(row.env).toEqual(["ELECTRON_RUN_AS_NODE", "MURAGE_RELAY_SOCKET", "MURAGE_RELAY_TICKET"]);
    }
    expect(waited).toMatchObject({ status: "settled" });
    const { messages } = await api("GET", `/api/threads/${bot.threadId}/messages?limit=50`);
    expect(messages.filter((message: any) => message.role === "bot" && message.text === "fixture reply")).toHaveLength(text === "Hello" ? 1 : 2);
  }
}, 90_000);
