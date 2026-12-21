// F2 W19 (1.0.23) upgrade witness. A real server boots on a database shaped like 1.0.22 (delegation_packs without `kind`, no handoff_status table):
// the column is added, the existing pack reads 'handoff', the ledger table exists again, and the owner's Continue route still works.
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { withTurnSecrets } from "./testing/fixture-dump.ts";

let fixture: VerificationServer;
let headers: Record<string, string> = {};
let model: string;

const api = async (method: string, path: string, body?: unknown) => {
  const response = await fetch(fixture.info.url + path, {
    method,
    headers: { ...headers, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let parsed: any = null; try { parsed = JSON.parse(text); } catch { /* a base 404 may not be JSON */ }
  return { status: response.status, body: parsed };
};
const messages = async (threadId: string) =>
  (await api("GET", `/api/threads/${threadId}/messages?limit=100`)).body.messages as any[];
const promptReachedEngine = async (text: string) => {
  await expect
    .poll(() => existsSync(fixture.fixtureDumpPath) && readFileSync(fixture.fixtureDumpPath, "utf8").includes(text), { timeout: 15_000 })
    .toBe(true);
};
const holdTurnWithAuthority = async (bot: any, text: string) => {
  rmSync(fixture.fixtureDumpPath, { force: true });
  expect((await api("POST", `/api/bots/${bot.id}/messages`, { text, threadId: bot.threadId })).status).toBe(202);
  await promptReachedEngine(text);
  const dump = withTurnSecrets(JSON.parse(readFileSync(fixture.fixtureDumpPath, "utf8")));
  const token = dump.mcpConfig?.mcpServers?.agents?.env?.MURAGE_COMMS_TOKEN as string;
  expect(token).toMatch(/^[a-f0-9]{48}$/);
  return { pid: dump.pid as number, internal: { authorization: `Bearer ${token}`, "content-type": "application/json" } };
};
const createBot = async (name: string) => {
  const bot = (await api("POST", "/api/bots", { name, modelSelection: { instanceId: "verification", model } })).body.bot;
  expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
  return bot;
};

beforeAll(async () => {
  fixture = await launchVerificationServer({});
  const proof = await api("GET", "/api/desktop-secret");
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.body.secret };
  const engines = (await api("GET", "/api/instances")).body.instances;
  model = engines.find((engine: any) => engine.instanceId === "verification").models.options[0].id;
}, 60_000);

afterAll(async () => {
  await fixture?.close();
});

it("W19 (real boot): a 1.0.22-shaped database gets the pack kind column (existing packs read handoff) and the ledger table, and Continue works", async () => {
  const source = await createBot("W19 source");
  const target = await createBot("W19 target");
  const turn = await holdTurnWithAuthority(source, "__fixture_hold_authority__ W19 source request");
  const queued = await fetch(`${fixture.info.url}/api/internal/delegate-bot`, {
    method: "POST", headers: turn.internal,
    body: JSON.stringify({ fromBotId: source.id, fromThreadId: source.threadId, toBotId: target.id, message: "W19 delegated request", depth: 0 }),
  });
  expect(queued.status).toBe(200);
  const { taskId } = await queued.json() as { taskId: string };
  writeFileSync(join(fixture.fixtureFinishGateDir, String(turn.pid)), "finish");
  await expect.poll(async () => (await messages(target.threadId)).some((m: any) => JSON.stringify(m).includes("W19 delegated request")), { timeout: 30_000 }).toBe(true);
  await fixture.stop();
  const file = join(fixture.info.dataDir, "messages.db");
  const old = new DatabaseSync(file);
  try {
    expect((old.prepare("SELECT COUNT(*) AS n FROM delegation_packs WHERE delegation_id=?").get(taskId) as { n: number }).n).toBe(1);
    old.exec(`CREATE TABLE delegation_packs_old (id TEXT PRIMARY KEY, delegation_id TEXT NOT NULL UNIQUE, source_thread_id TEXT NOT NULL, source_bot_id TEXT NOT NULL,
      target_bot_id TEXT NOT NULL, destination_thread_id TEXT, refs TEXT NOT NULL, prepared TEXT NOT NULL DEFAULT '[]', cut_at INTEGER NOT NULL, created_at INTEGER NOT NULL);
      INSERT INTO delegation_packs_old SELECT id, delegation_id, source_thread_id, source_bot_id, target_bot_id, destination_thread_id, refs, prepared, cut_at, created_at FROM delegation_packs;
      DROP TABLE delegation_packs; ALTER TABLE delegation_packs_old RENAME TO delegation_packs; DROP TABLE IF EXISTS handoff_status;`);
    expect((old.prepare("PRAGMA table_info(delegation_packs)").all() as Array<{ name: string }>).some((c) => c.name === "kind")).toBe(false);
  } finally { old.close(); }
  await fixture.restart();
  const proof = await api("GET", "/api/desktop-secret");
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.body.secret };
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    expect((db.prepare("PRAGMA table_info(delegation_packs)").all() as Array<{ name: string }>).some((c) => c.name === "kind")).toBe(true);
    expect((db.prepare("SELECT kind FROM delegation_packs WHERE delegation_id=?").get(taskId) as { kind: string } | undefined)?.kind).toBe("handoff");
    expect(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='handoff_status'").get()).toBeTruthy();
  } finally { db.close(); }
  expect((await api("POST", `/api/threads/${source.threadId}/continue`, { nonce: "nonce-w19-0001" })).status).toBe(200);
}, 120_000);
