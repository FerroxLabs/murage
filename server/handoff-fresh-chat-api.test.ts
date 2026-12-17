// F2 S2 W5/W7b (1.0.23): an owner-rooted `delegate` with destination "new" runs in its own fresh chat `ho-<24 hex>` of the target, not the target's main chat,
// and the target's main chat does not move. Real server over HTTP with the isolated fake Claude CLI: the real delegate route (owner turn's token), the source
// turn finishing drains it, the real dispatch creates the chat right before the start.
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
const runningHandoff = async (label: string, extra: Record<string, unknown> = {}) => {
  const source = await createBot(`${label} source`);
  const target = await createBot(`${label} target`);
  const turn = await holdTurnWithAuthority(source, `__fixture_hold_authority__ ${label} source request`);
  const targetText = `__fixture_hold_authority__ ${label} delegated request`;
  const queued = await fetch(`${fixture.info.url}/api/internal/delegate-bot`, {
    method: "POST", headers: turn.internal,
    body: JSON.stringify({ fromBotId: source.id, fromThreadId: source.threadId, toBotId: target.id, message: targetText, depth: 0, ...extra }),
  });
  expect(queued.status).toBe(200);
  const { taskId } = await queued.json() as { taskId: string };
  rmSync(fixture.fixtureDumpPath, { force: true });
  writeFileSync(join(fixture.fixtureFinishGateDir, String(turn.pid)), "finish");
  await promptReachedEngine(targetText);
  await expect.poll(() => isBusy(target.id), { timeout: 10_000 }).toBe(true);
  return { source, target, taskId, targetText };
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

const botNow = async (botId: string) => (await api("GET", "/api/bots?messages=0")).body.bots.find((b: any) => b.id === botId);

it("W5: the owner's hand-off with destination new runs in a fresh ho- chat of the target; the target's main chat stays where it was", async () => {
  const { target, targetText } = await runningHandoff("W5 fresh", { destination: "new" });
  const after = await botNow(target.id);
  expect(after.threadId).toBe(target.threadId);
  const fresh = (after.tasks as any[]).filter((t) => /^ho-[0-9a-f]{24}$/.test(String(t.threadId)));
  expect(fresh).toHaveLength(1);
  expect((await messages(fresh[0].threadId)).some((m) => String(m.text ?? "").includes(targetText))).toBe(true);
  expect((await messages(target.threadId)).some((m) => String(m.text ?? "").includes(targetText))).toBe(false);
  expect((await api("POST", `/api/bots/${target.id}/interrupt`, { threadId: fresh[0].threadId })).status).toBe(200);
}, 60_000);

const rosterPath = () => [join(fixture.info.dataDir, ".murage", "bots.json"), join(fixture.info.dataDir, "bots.json")].find((path) => existsSync(path))!;

it("W7: a fresh ho- chat left empty by a crash between its creation and the start is removed at the next boot, with no owner deletion left behind", async () => {
  const target = await createBot("W7 crash target");
  const orphan = "ho-0123456789abcdef01234567";
  await fixture.stop();
  // the crash: the roster holds the fresh chat (a copy of the bot's own task record under the ho- id) and no message was ever written into it
  const roster = JSON.parse(readFileSync(rosterPath(), "utf8")) as any[];
  const bot = roster.find((b) => b.id === target.id);
  const main = (bot.tasks as any[]).find((t) => t.threadId === target.threadId);
  bot.tasks.push({ ...main, threadId: orphan, title: "From W7" });
  writeFileSync(rosterPath(), JSON.stringify(roster, null, 2));
  await fixture.restart();
  const proof = await api("GET", "/api/desktop-secret");
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.body.secret };
  await expect.poll(async () => ((await botNow(target.id)).tasks as any[]).some((t) => t.threadId === orphan), { timeout: 15_000 }).toBe(false);
  const after = await botNow(target.id);
  expect(after.threadId).toBe(target.threadId);
  expect((after.tasks as any[]).some((t) => t.threadId === target.threadId)).toBe(true);
}, 90_000);

it("W7b (real crash): the server is killed (SIGKILL) while a destination-new hand-off runs; the boot sweep keeps that non-empty ho- chat, makes no second one, and the target's main chat stays empty of it", async () => {
  const { target, targetText } = await runningHandoff("W7b crash fresh", { destination: "new" });
  const before = ((await botNow(target.id)).tasks as any[]).filter((t) => /^ho-[0-9a-f]{24}$/.test(String(t.threadId)));
  expect(before).toHaveLength(1);
  process.kill(fixture.info.pid, "SIGKILL");
  await fixture.restart();
  const proof = await api("GET", "/api/desktop-secret");
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.body.secret };
  await new Promise((resolve) => setTimeout(resolve, 3_000));
  const after = ((await botNow(target.id)).tasks as any[]).filter((t) => /^ho-[0-9a-f]{24}$/.test(String(t.threadId)));
  expect(after.map((t) => t.threadId)).toEqual([before[0].threadId]);
  expect((await messages(before[0].threadId)).some((m) => String(m.text ?? "").includes(targetText))).toBe(true);
  expect((await messages(target.threadId)).some((m) => String(m.text ?? "").includes(targetText))).toBe(false);
}, 120_000);
