// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 1.0.27, on a booted server with an empty data folder (a new install): the first messages are answered, whatever the disk's speed. Index builds that
// run on a worker thread take four seconds longer here, as on a slow disk. Base a9df3402e4: a new install built four memory indexes on a worker right
// after the server listened, each holding the write lock, and the first turn's own writes met it ("database is locked"), and a new bot was refused as busy. Fixed: a new install makes
// them before it listens, on its empty tables, as an update does (database.ts, buildEagerIndexesBeforeListen).
import { chmodSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";

const FAKE_CLAUDE = join(dirname(fileURLToPath(import.meta.url)), "testing", "fake-claude-cli.ts");
const SOURCE = `
{
  const wt = (await import("node:module")).createRequire(import.meta.url)("node:worker_threads"), Real = wt.Worker;
  wt.Worker = class extends Real { constructor(source, options) {
    if (options?.eval && /^CREATE INDEX/i.test(options.workerData?.sql ?? ""))
      source = source.replace("db.exec(workerData.sql);", 'db.exec("BEGIN IMMEDIATE"); db.exec(workerData.sql); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 4000); db.exec("COMMIT");');
    super(source, options);
  } };
  (await import("node:module")).syncBuiltinESMExports();
  const fs = await import("node:fs"), file = (await import("node:path")).join(process.env.MURAGE_DATA_DIR, "config.json"), cfg = JSON.parse(fs.readFileSync(file, "utf8"));
  cfg.instances.answers = { driver: "claudeAgent", displayName: "Answers fixture", config: { cli: ${JSON.stringify(FAKE_CLAUDE)} }, environment: { FAKE_CLAUDE_MODE: "happy" } };
  fs.writeFileSync(file, JSON.stringify(cfg));
}
`;

describe.skipIf(process.platform === "win32")("the first messages after an install", () => {
  let fixture!: VerificationServer;
  let headers: Record<string, string> = {};
  const api = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(`${fixture.info.url}${path}`, { method, headers: { "content-type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: response.status, body: await response.json() as any };
  };
  const log = () => readFileSync(fixture.info.logPath, "utf8");
  beforeAll(async () => {
    chmodSync(FAKE_CLAUDE, 0o755);
    fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: SOURCE });
    const proof = await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string };
    headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
  }, 120_000);
  afterAll(async () => { await fixture?.close(); });

  it("are answered, and nothing after listen holds the write lock against them", async () => {
    const models = (await api("GET", "/api/instances")).body.instances.find((engine: any) => engine.instanceId === "answers").models.options;
    const bots: Array<{ id: string; threadId: string }> = [];
    for (const name of ["Firstbot", "Secondbot", "Thirdbot", "Fourthbot"]) {
      const made = await api("POST", "/api/bots", { name, modelSelection: { instanceId: "answers", model: models[0].id } });
      expect(made.status).toBe(201);
      bots.push(made.body.bot);
    }
    // one message after another while the server's first work runs
    for (const [i, bot] of bots.entries()) {
      expect((await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: `fixture hello ${i}`, sendId: `first-message-send-${i}-0001` })).status).toBe(202);
      await new Promise(resolve => setTimeout(resolve, 700));
    }
    const after = async (bot: { threadId: string }) => {
      const rows = (await api("GET", `/api/threads/${bot.threadId}/messages?limit=50`)).body.messages as any[];
      return rows.slice(rows.findIndex(row => row.role === "user") + 1);
    };
    for (const bot of bots) {
      await expect.poll(async () => (await after(bot)).some(row => row.role === "bot" && row.kind === "text"), { timeout: 30_000, interval: 250 }).toBe(true);
      expect((await after(bot)).map(row => String(row.tool?.name ?? "")).filter(name => name.startsWith("error:"))).toEqual([]);
    }
    expect(log().split("\n").filter(line => /database is locked|\[sqlite\] busy .*holder=writer-hold|index build start name=/.test(line))).toEqual([]);
  }, 90_000);
});
