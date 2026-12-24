// F2 S1 + S4 (1.0.23) real-path witnesses. Real server over HTTP: the owner's POST /api/threads/<id>/continue and the real delegate route.
// On a build without the feature these go RED at the behavioral status/chip assertion (404, no chip), never at an import.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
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
const isBusy = async (botId: string) =>
  (await api("GET", "/api/bots?messages=0")).body.bots.find((b: any) => b.id === botId).busy === true;
// MAIN :37509: overlapping bots can replace the latest dump while this turn is held.
const promptDump = (text: string) => existsSync(fixture.fixtureDumpLogPath)
  ? readFileSync(fixture.fixtureDumpLogPath, "utf8").split("\n").slice(0, -1).findLast(line => line.includes(text))
  : undefined;
const promptReachedEngine = async (text: string) => {
  await expect
    .poll(() => promptDump(text) !== undefined, { timeout: 15_000 })
    .toBe(true);
};
const holdTurnWithAuthority = async (bot: any, text: string, overlappingBot?: { id: string; threadId: string }) => {
  expect((await api("POST", `/api/bots/${bot.id}/messages`, { text, threadId: bot.threadId })).status).toBe(202);
  await promptReachedEngine(text);
  if (overlappingBot) {
    const later = "Unrelated W9b turn";
    expect((await api("POST", `/api/bots/${overlappingBot.id}/messages`, { text: later, threadId: overlappingBot.threadId })).status).toBe(202);
    await promptReachedEngine(later);
    expect(await isBusy(bot.id)).toBe(true);
  }
  const found = promptDump(text);
  expect(found !== undefined, "the held prompt is still observable after another bot launches").toBe(true);
  const dump = withTurnSecrets(JSON.parse(found!));
  const token = dump.mcpConfig?.mcpServers?.agents?.env?.MURAGE_COMMS_TOKEN as string;
  expect(token).toMatch(/^[a-f0-9]{48}$/);
  return { pid: dump.pid as number, internal: { authorization: `Bearer ${token}`, "content-type": "application/json" } };
};
const createBot = async (name: string) => {
  const bot = (await api("POST", "/api/bots", { name, modelSelection: { instanceId: "verification", model } })).body.bot;
  expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
  return bot;
};
/** A hand-off from `source` to `target` whose delegated turn is running (held by the fake) when this returns. */
const runningHandoff = async (label: string, extra: Record<string, unknown> = {}) => {
  const source = await createBot(`${label} source`);
  const target = await createBot(`${label} target`);
  const unrelated = await createBot(`${label} unrelated`);
  const turn = await holdTurnWithAuthority(source, `__fixture_hold_authority__ ${label} source request`, unrelated);
  const targetText = `__fixture_hold_authority__ ${label} delegated request`;
  const queued = await fetch(`${fixture.info.url}/api/internal/delegate-bot`, {
    method: "POST", headers: turn.internal,
    body: JSON.stringify({ fromBotId: source.id, fromThreadId: source.threadId, toBotId: target.id, message: targetText, depth: 0, ...extra }),
  });
  expect(queued.status).toBe(200);
  const { taskId } = await queued.json() as { taskId: string };
  writeFileSync(join(fixture.fixtureFinishGateDir, String(turn.pid)), "finish");
  await promptReachedEngine(targetText);
  await expect.poll(() => isBusy(target.id), { timeout: 10_000 }).toBe(true);
  return { source, target, taskId, targetText };
};
beforeAll(async () => {
  fixture = await launchVerificationServer({}, undefined, { dumpLog: true });
  const proof = await api("GET", "/api/desktop-secret");
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.body.secret };
  const engines = (await api("GET", "/api/instances")).body.instances;
  model = engines.find((engine: any) => engine.instanceId === "verification").models.options[0].id;
}, 60_000);
afterAll(async () => { await fixture?.close(); });

it("S1 W1/W3 (real route): the owner's Continue makes a new chat with the continuation anchor, the same nonce answers the same chat, and a request without the owner proof is refused", async () => {
  const bot = await createBot("Continue source");
  const seed = await api("POST", `/api/bots/${bot.id}/messages`, { text: "We chose the Juniper restaurant.", threadId: bot.threadId });
  expect(seed.status).toBe(202);
  await expect.poll(async () => (await messages(bot.threadId)).some((m: any) => m.role === "user"), { timeout: 10_000 }).toBe(true);
  const first = await api("POST", `/api/threads/${bot.threadId}/continue`, { nonce: "nonce-real-0001" });
  expect(first.status).toBe(200);
  const next = first.body.threadId as string;
  expect(next).toMatch(/^cont-/);
  expect(next).not.toBe(bot.threadId);
  const anchor = (await messages(next)).find((m: any) => m.tool?.continuation === true);
  expect(anchor, "the continuation anchor row in the new chat").toBeDefined();
  expect(anchor?.tool?.name).toMatch(/^Continued from /);
  const again = await api("POST", `/api/threads/${bot.threadId}/continue`, { nonce: "nonce-real-0001" });
  expect(again.status).toBe(200);
  expect(again.body.threadId).toBe(next);
  expect((await messages(next)).filter((m: any) => m.tool?.continuation === true).length).toBe(1);
  const refused = await fetch(`${fixture.info.url}/api/threads/${bot.threadId}/continue`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ nonce: "nonce-real-0002" }) });
  // no owner proof: refused; a different nonce from the owner is a different chat
  expect([401, 403, 404]).toContain(refused.status);
  const nonceTwo = await api("POST", `/api/threads/${bot.threadId}/continue`, { nonce: "nonce-real-0002" });
  expect(nonceTwo.body.threadId).not.toBe(next);
}, 60_000);

it("S4 W9b (real route): a queued hand-off puts ONE 'Delegated to' chip in the source chat, with the stable ho-chip id, from the queue commit", async () => {
  const { source, target, taskId } = await runningHandoff("W9b chip");
  const rows = await messages(source.threadId);
  const chips = rows.filter((m: any) => m.id === `ho-chip-${taskId}`);
  expect(chips.length).toBe(1);
  expect(chips[0].tool?.name).toContain(target.name);
  expect(rows.filter((m: any) => m.tool?.handoff !== undefined).length).toBe(1);
}, 60_000);

it("S4 W9b crash: the server is killed (SIGKILL) right after the hand-off's queue commit; the restarted server still has exactly ONE chip and its open ledger row, and the hand-off still runs", async () => {
  const source = await createBot("W9b crash source");
  const target = await createBot("W9b crash target");
  const turn = await holdTurnWithAuthority(source, "__fixture_hold_authority__ W9b crash source request");
  const queued = await fetch(`${fixture.info.url}/api/internal/delegate-bot`, {
    method: "POST", headers: turn.internal,
    body: JSON.stringify({ fromBotId: source.id, fromThreadId: source.threadId, toBotId: target.id, message: "W9b crash delegated request", depth: 0 }),
  });
  expect(queued.status).toBe(200);
  const { taskId } = await queued.json() as { taskId: string };
  process.kill(fixture.info.pid, "SIGKILL");
  await fixture.restart();
  const proof = await api("GET", "/api/desktop-secret");
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.body.secret };
  const chips = (await messages(source.threadId)).filter((m: any) => m.id === `ho-chip-${taskId}`);
  expect(chips.length).toBe(1);
  const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
  try {
    const row = db.prepare("SELECT chip_id AS chipId FROM handoff_status WHERE id=?").get(taskId) as { chipId: string } | undefined;
    expect(row?.chipId).toBe(`ho-chip-${taskId}`);
  } finally { db.close(); }
  await expect.poll(async () => (await messages(target.threadId)).some((m: any) => JSON.stringify(m).includes("W9b crash delegated request")), { timeout: 30_000 }).toBe(true);
  expect(((await messages(source.threadId)).filter((m: any) => m.id === `ho-chip-${taskId}`)).length).toBe(1);
}, 120_000);
