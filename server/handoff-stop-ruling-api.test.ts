// F2 S4 W14 (1.0.23), JOINT RULING STOP-VS-REFUSAL on the hand-off chip: an owner Stop is a fact only once its interrupt is CONFIRMED. Drives the real
// server over HTTP with the isolated fake Claude CLI: the real delegate route queues the hand-off (the chip is appended in the queue commit), the source
// turn finishing drains it, and the real interrupt route / host switch-off stops the delegated turn; the real turn.completed handler settles the chip.
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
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
  return { status: response.status, body: (await response.json()) as any };
};
const messages = async (threadId: string) =>
  (await api("GET", `/api/threads/${threadId}/messages?limit=100`)).body.messages as any[];
const delegationReceipt = (taskId: string): { status: string; result?: string; stoppedByOwner?: true } | undefined => {
  const file = join(fixture.info.dataDir, "delegation-receipts.json");
  if (!existsSync(file)) return undefined;
  return (JSON.parse(readFileSync(file, "utf8")) as Array<{ id: string; status: string; result?: string; stoppedByOwner?: true }>).find((receipt) => receipt.id === taskId);
};
const chipName = async (threadId: string, taskId: string): Promise<string | undefined> =>
  (await messages(threadId)).find((m) => m.id === `ho-chip-${taskId}`)?.tool?.name;
const isBusy = async (botId: string) =>
  (await api("GET", "/api/bots?messages=0")).body.bots.find((b: any) => b.id === botId).busy === true;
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
/** A hand-off from `source` to `target` whose delegated turn is running (held by the fake) when this returns. */
const runningHandoff = async (label: string) => {
  const source = await createBot(`${label} source`);
  const target = await createBot(`${label} target`);
  const turn = await holdTurnWithAuthority(source, `__fixture_hold_authority__ ${label} source request`);
  const targetText = `__fixture_hold_authority__ ${label} delegated request`;
  const queued = await fetch(`${fixture.info.url}/api/internal/delegate-bot`, {
    method: "POST", headers: turn.internal,
    body: JSON.stringify({ fromBotId: source.id, fromThreadId: source.threadId, toBotId: target.id, message: targetText, depth: 0 }),
  });
  expect(queued.status).toBe(200);
  const { taskId } = await queued.json() as { taskId: string };
  rmSync(fixture.fixtureDumpPath, { force: true });
  writeFileSync(join(fixture.fixtureFinishGateDir, String(turn.pid)), "finish");
  await promptReachedEngine(targetText);
  await expect.poll(() => isBusy(target.id), { timeout: 10_000 }).toBe(true);
  return { source, target, taskId };
};

beforeAll(async () => {
  fixture = await launchVerificationServer({});
  const proof = await api("GET", "/api/desktop-secret");
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.body.secret };
  // MAIN-RULING 2026-12-15 (:31718): a bot the owner creates starts at Full access unless the owner chose a new-bot level, and a
  // computer change on such a bot asks for acknowledgeLocalAuto. These rows were written for an Ask bot, so the owner sets that level.
  expect((await api("PATCH", "/api/config", { newBots: { permissionLevel: "ask" } })).status).toBe(200);
  const engines = (await api("GET", "/api/instances")).body.instances;
  model = engines.find((engine: any) => engine.instanceId === "verification").models.options[0].id;
}, 60_000);

afterAll(async () => {
  await fixture?.close();
});

it("W14: the owner's confirmed Stop of a running hand-off ends its chip Stopped, and the receipt carries the owner flag", async () => {
  const { source, target, taskId } = await runningHandoff("W14 owner stop");
  expect((await api("POST", `/api/bots/${target.id}/interrupt`, { threadId: target.threadId })).status).toBe(200);
  await expect.poll(() => delegationReceipt(taskId)?.status, { timeout: 10_000 }).toBe("failed");
  await expect.poll(() => chipName(source.threadId, taskId), { timeout: 10_000 }).toBe("Stopped");
  expect(delegationReceipt(taskId)?.stoppedByOwner).toBe(true);
}, 60_000);

it("W14: a host stop of a running hand-off (nobody pressed Stop) ends its chip 'stopped before it finished', never Stopped", async () => {
  const { source, target, taskId } = await runningHandoff("W14 host stop");
  expect((await api("PATCH", `/api/bots/${target.id}`, { computer: "local" })).status).toBe(200);
  expect((await api("PATCH", `/api/bots/${target.id}`, { computer: "off" })).status).toBe(200);
  await expect.poll(() => delegationReceipt(taskId)?.status, { timeout: 10_000 }).toBe("failed");
  await expect.poll(() => chipName(source.threadId, taskId), { timeout: 10_000 }).toBe("Ended: stopped before it finished");
  expect(delegationReceipt(taskId)?.stoppedByOwner).toBeUndefined();
}, 60_000);

it("W14: the owner's Stop on a WAITING hand-off (target busy) ends its chip Stopped and the receipt carries the owner flag", async () => {
  const source = await createBot("W14 waiting source");
  const target = await createBot("W14 waiting target");
  const targetTurn = await holdTurnWithAuthority(target, "__fixture_hold_authority__ W14 waiting target busy");
  expect(await isBusy(target.id)).toBe(true);
  const sourceTurn = await holdTurnWithAuthority(source, "__fixture_hold_authority__ W14 waiting source request");
  const queued = await fetch(`${fixture.info.url}/api/internal/delegate-bot`, {
    method: "POST",
    headers: sourceTurn.internal,
    body: JSON.stringify({ fromBotId: source.id, fromThreadId: source.threadId, toBotId: target.id, message: "W14 waiting delegated request", depth: 0 }),
  });
  expect(queued.status).toBe(200);
  const { taskId } = await queued.json() as { taskId: string };
  writeFileSync(join(fixture.fixtureFinishGateDir, String(sourceTurn.pid)), "finish");
  // 409 until the source turn settled and the hand-off parked behind the busy target; the first 200 is the owner's Stop on the waiting line.
  await expect.poll(async () => (await api("POST", `/api/delegations/${taskId}/stop`)).status, { timeout: 15_000 }).toBe(200);
  await expect.poll(() => delegationReceipt(taskId)?.status, { timeout: 10_000 }).toBe("cancelled");
  expect(delegationReceipt(taskId)?.stoppedByOwner).toBe(true);
  await expect.poll(() => chipName(source.threadId, taskId), { timeout: 10_000 }).toBe("Stopped");
  writeFileSync(join(fixture.fixtureFinishGateDir, String(targetTurn.pid)), "finish");
}, 60_000);
