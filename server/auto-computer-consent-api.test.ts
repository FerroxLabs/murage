// A bot left on the Auto computer destination reaches THIS Mac. Before it
// first acts on the screen, the owner confirms once for that bot, and the
// answer is remembered. A bot explicitly set to "This computer" is the
// owner's own choice and is never asked.
//
// Drives the real server over HTTP with the fake Claude CLI and a fake host
// driver descriptor. HEADLESS ONLY: nothing here opens a window or captures a
// screen; the fixture port is probed from a band clear of the live app's 8799, and the data
// directory is a throwaway temp dir.
import { existsSync, readFileSync, rmSync } from "node:fs";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { fakeHostDescriptorSource } from "./testing/fake-host-descriptor.ts";
// The warm engine carries per-turn tokens in a credential file; put them back inline as a proxy reads them.
import { withTurnSecrets } from "./testing/fixture-dump.ts";
import { raiseLevel } from "./testing/raise-level.ts";
import { computerFixtureFields, autoHostFacts, autoHostFactsHookSource } from "./testing/auto-host-facts.ts";

/** Auto reaches this computer on macOS, Linux and Windows (MAIN-RULING n4:13486 B). Spelled out, never read from server/local-routing.ts:
 *  a guard derived from the rule under test skips these rows exactly where the rule is wrong (the Linux container). */
const AUTO_REACHES_HOST = ["darwin", "linux", "win32"].includes(process.platform);

const fakeHostSource = `import { createInterface } from 'node:readline';
import { appendFileSync } from 'node:fs';
const log = process.env.FIXTURE_HOST_LOG;
const rl = createInterface({ input: process.stdin });
for await (const line of rl) {
  const rpc = JSON.parse(line);
  if (rpc.id === undefined) continue;
  let result;
  if (rpc.method === 'initialize') result = { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'consent-fake-host', version: '1' } };
  else if (rpc.method === 'tools/list') result = { tools: [{ name: 'health_report', description: 'No computer action', inputSchema: { type: 'object', properties: {} } }] };
  else if (rpc.method === 'tools/call') { appendFileSync(log, rpc.params.name + String.fromCharCode(10)); result = { content: [{ type: 'text', text: 'consent-pong' }] }; }
  else result = { isError: true, content: [{ type: 'text', text: 'unsupported fixture request' }] };
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result }) + String.fromCharCode(10));
}`;

const instrumentation = `
const fs = await import('node:fs');
const path = await import('node:path');
process.env.MURAGE_USER_DATA = process.env.MURAGE_DATA_DIR;
const dataDir = fs.realpathSync(process.env.MURAGE_DATA_DIR);
// The descriptor each platform's app really publishes (macOS legacy, Linux supervised), so readCuaConnection mounts it.
${fakeHostDescriptorSource({ driverSource: fakeHostSource, driverEnv: { FIXTURE_HOST_LOG: "path.join(dataDir, 'host-calls.log')", CUA_DRIVER_RS_TELEMETRY_ENABLED: "'0'", CUA_DRIVER_RS_UPDATE_CHECK: "'false'" } })}
process.env.FAKE_CLAUDE_DUMP_EACH_TURN = '1';
// W-OUT rows: a __fixture_permission_tool__ turn's engine asks its permission prompt about one click on this computer and, when
// allowed, runs it on the mounted computer server (the real proxy, host route and driver; host-calls.log is the ground truth).
process.env.FAKE_CLAUDE_PERM_TOOL = 'mcp__computer__health_report';
process.env.FAKE_CLAUDE_PERM_INPUT = '{}';
process.env.FAKE_CLAUDE_PERM_DISPATCH = '1';
process.env.FAKE_CLAUDE_PERM_ANY_LINE = '1';
// W-OUT4 (arb-rung3a A3): the facts that decide the mount, dumped at index.ts autoHostOwnerTurn (test only).
const { registerHooks } = await import('node:module');
registerHooks({ load(url, context, next) {
  if (!url.endsWith('/server/index.ts')) return next(url, context);
  let source = fs.readFileSync(new URL(url), 'utf8');
  ${autoHostFactsHookSource}
  return { format: 'module-typescript', shortCircuit: true, source };
} });
`;

let fixture: VerificationServer;
let model: string;
let headers: Record<string, string> = {};

const api = async (method: string, path: string, body?: unknown) => {
  const response = await fetch(fixture.info.url + path, {
    method, headers: { ...headers, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() as any };
};
const state = async (id: string) => (await api("GET", "/api/bots?messages=0")).body.bots.find((bot: any) => bot.id === id);
const messages = async (threadId: string) => (await api("GET", `/api/threads/${threadId}/messages?limit=200`)).body.messages as any[];
const consentCards = async (threadId: string) => (await messages(threadId)).filter((message) => message.card?.tool === "local_computer_consent");
const hostCalls = () => {
  const file = `${fixture.info.dataDir}/host-calls.log`;
  return existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean).length : 0;
};
const dump = () => { try { return withTurnSecrets(JSON.parse(readFileSync(fixture.fixtureDumpPath, "utf8"))); } catch { return null; } };

/** Every bot here starts on the Auto destination (`computer: null`), whatever this install's new-bot default is. */
const makeBot = async (name: string, patch: Record<string, unknown> = {}) => {
  const created = await api("POST", "/api/bots", { name, modelSelection: { instanceId: "verification", model } });
  expect(created.status).toBe(201);
  const bot = created.body.bot;
  expect((await api("PATCH", `/api/bots/${bot.id}`, computerFixtureFields({ browser: false, composio: false, computer: null, ...patch }))).status).toBe(200);
  return bot;
};
/** Start a held turn and return the host computer the engine was handed. */
const startTurn = async (bot: any, label: string) => {
  rmSync(fixture.fixtureDumpPath, { force: true });
  expect((await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: `__fixture_hold_authority__ ${label}` })).status).toBe(202);
  await expect.poll(() => JSON.stringify(dump()?.prompt ?? ""), { timeout: 15_000 }).toContain(label);
  return dump()?.mcpConfig?.mcpServers?.computer;
};
const stopTurn = (bot: any) => api("POST", `/api/bots/${bot.id}/interrupt`, { threadId: bot.threadId }).catch(() => undefined);
/** The computer RPC exactly as the bot's own proxy issues it. */
const hostRpc = async (token: string, method: "tools/call" | "tools/list" = "tools/call") => {
  const response = await fetch(`${fixture.info.url}/api/internal/host-computer`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify(method === "tools/call" ? { method, params: { name: "health_report", arguments: {} } } : { method }),
  });
  return { status: response.status, body: await response.json() as any };
};

beforeAll(async () => {
  fixture = await launchVerificationServer({}, undefined, { instrumentationSource: instrumentation, portRange: { from: 18_799, span: 200 } });
  const proof = await api("GET", "/api/desktop-secret");
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.body.secret };
  model = (await api("GET", "/api/instances")).body.instances.find((instance: any) => instance.instanceId === "verification").models.options[0].id;
}, 60_000);

afterAll(async () => { await fixture?.close(); });

it("runs on its own port with a throwaway data directory", () => {
  // Other suites share this band, so the port is probed from it rather than pinned.
  const port = Number(new URL(fixture.info.url).port);
  expect(port).toBeGreaterThanOrEqual(18_799);
  expect(port).toBeLessThan(19_000);
  expect(fixture.info.dataDir).not.toContain(".murage");
});

// R3-W1 (MAIN-RULING n4:13486 B): on every desktop platform the first action of a bot on Auto raises the one-time card and nothing
// reaches the screen. RED on base db10be67cc on Linux at "Auto still mounts this computer" (Auto mounted nothing there).
it.runIf(AUTO_REACHES_HOST)("R3-W1 a bot on Auto is held at the one-time card before its first action on this computer", async () => {
  const bot = await makeBot("Consent card");
  let held: Promise<unknown> = Promise.resolve();
  try {
    expect((await state(bot.id)).computer).toBeUndefined();
    const mounted = await startTurn(bot, "consent-card");
    expect(mounted, "Auto still mounts this computer before anyone is asked").toBeTruthy();
    let settled = false;
    // Observed, so the stop at teardown cannot leave an unhandled rejection behind (ASTRA pass 3).
    held = hostRpc(mounted.env.MURAGE_CONTROL_TOKEN).catch(() => null).finally(() => { settled = true; });
    await expect.poll(async () => (await consentCards(bot.threadId)).length, { timeout: 10_000 }).toBe(1);
    const [card] = await consentCards(bot.threadId);
    expect(card.card.title).toContain("use this computer");
    // The card names the machine it is on: "this Mac" only on macOS.
    if (process.platform !== "darwin") expect(JSON.stringify(card), "R3-W1 card copy").not.toContain("this Mac");
    expect(settled).toBe(false);
    expect(hostCalls(), "R3-W1 nothing reached the screen").toBe(0);
  } finally { await stopTurn(bot); }
  await held;
}, 60_000);

/** The answer rows run on every desktop platform (they were macOS-only only because the guard came from the rule under test). The card
 *  is answered by its display handle (`requestHandle`, the card shape since the handle change); `card.requestId` no longer exists,
 *  and answering with it was a 503 delivery_retry (OPUS self-review High 2 / ASTRA precheck High on 2f8e13f355). */
const ANSWER_ROWS = AUTO_REACHES_HOST;

it.runIf(ANSWER_ROWS)("asks once before a bot on Auto first acts on this computer, and remembers Allow", async () => {
  const bot = await makeBot("Consent allow");
  try {
    expect((await state(bot.id)).computer).toBeUndefined();
    const mounted = await startTurn(bot, "consent-allow");
    expect(mounted, "Auto still mounts this computer before anyone is asked").toBeTruthy();
    // Mounting is not touching, and neither is listing the tools: no card
    // until the bot actually acts.
    const listed = await hostRpc(mounted.env.MURAGE_CONTROL_TOKEN, "tools/list");
    expect(JSON.stringify(listed.body)).toContain("health_report");
    expect(await consentCards(bot.threadId)).toHaveLength(0);

    let settled = false;
    const first = hostRpc(mounted.env.MURAGE_CONTROL_TOKEN).finally(() => { settled = true; });
    await expect.poll(async () => (await consentCards(bot.threadId)).length, { timeout: 10_000 }).toBe(1);
    const [card] = await consentCards(bot.threadId);
    expect(card.card.title).toContain("use this computer");
    // The action waits on the person, and nothing reached the screen yet.
    expect(settled).toBe(false);
    expect(hostCalls()).toBe(0);

    const allow = await api("POST", `/api/threads/${bot.threadId}/respond`, { requestHandle: card.card.requestHandle, action: "allow" });
    expect(allow.status, JSON.stringify(allow.body)).toBe(200);
    const answered = await first;
    expect(answered.status).toBe(200);
    expect(JSON.stringify(answered.body)).toContain("consent-pong");
    expect((await state(bot.id)).hostComputerConsent).toBe("allowed");

    // Remembered: the next action goes straight through, with no new card.
    const second = await hostRpc(mounted.env.MURAGE_CONTROL_TOKEN);
    expect(JSON.stringify(second.body)).toContain("consent-pong");
    expect(await consentCards(bot.threadId)).toHaveLength(1);
    expect(hostCalls()).toBe(2);
  } finally { await stopTurn(bot); }
}, 60_000);

it.runIf(ANSWER_ROWS)("B11ds Never denies an open Auto request even if the old card is answered Yes", async () => {
  const bot = await makeBot("Pending consent");
  const before = hostCalls();
  try {
    const mounted = await startTurn(bot, "consent-never");
    const pending = hostRpc(mounted.env.MURAGE_CONTROL_TOKEN);
    await expect.poll(async () => (await consentCards(bot.threadId)).length, { timeout: 10_000 }).toBe(1);
    const [card] = await consentCards(bot.threadId);
    expect(card.card.requestHandle).toBeTruthy();
    expect((await api("PATCH", `/api/bots/${bot.id}`, { hostComputerConsent: "declined" })).status).toBe(200);
    const late = await api("POST", `/api/bots/${bot.id}/respond`, { threadId: bot.threadId, requestHandle: card.card.requestHandle, action: "allow" });
    const result = await pending;
    expect({
      saved: (await state(bot.id)).hostComputerConsent, status: late.status, calls: hostCalls() - before,
      denied: result.body.isError, message: result.body.content[0].text,
    }, "B11ds Never wins over the old card").toEqual({
      saved: "declined", status: 409, calls: 0, denied: true, message: expect.stringContaining("Host computer access is off"),
    });
  } finally { await stopTurn(bot); }
}, 60_000);

it.runIf(ANSWER_ROWS)("remembers Don't allow and keeps the bot off this computer on later turns", async () => {
  const bot = await makeBot("Consent deny");
  const before = hostCalls();
  try {
    const mounted = await startTurn(bot, "consent-deny"); expect(mounted, "Auto still mounts this computer before anyone is asked").toBeTruthy();
    const pending = hostRpc(mounted.env.MURAGE_CONTROL_TOKEN);
    await expect.poll(async () => (await consentCards(bot.threadId)).length, { timeout: 10_000 }).toBe(1);
    const [card] = await consentCards(bot.threadId);
    // answered through the bot route this time; both respond routes resolve it
    const deny = await api("POST", `/api/bots/${bot.id}/respond`, { threadId: bot.threadId, requestHandle: card.card.requestHandle, action: "deny" });
    expect(deny.status, JSON.stringify(deny.body)).toBe(200);
    const refused = await pending;
    // The stored answer first, so a pre-fix run reaches the behaviour this row guards (ASTRA 5f14894084: Deny by handle was delivered
    // generically, refusing this one action but leaving the bot on "ask"). RED on 2f8e13f355 + this file at "Deny remembered".
    expect((await state(bot.id)).hostComputerConsent, "Deny remembered").toBe("declined");
    expect(refused.body.isError).toBe(true);
    expect(JSON.stringify(refused.body), JSON.stringify(refused.body)).toMatch(/chose not to let|Host computer access is off/);
    expect(hostCalls()).toBe(before);
  } finally { await stopTurn(bot); }
  await expect.poll(async () => (await state(bot.id)).busy, { timeout: 10_000 }).toBe(false);
  // A declined bot is not handed this computer again.
  const next = await startTurn(bot, "consent-deny-next");
  try {
    expect(next).toBeUndefined();
  } finally { await stopTurn(bot); }
}, 60_000);

it.runIf(AUTO_REACHES_HOST)("never asks a bot the owner explicitly set to This computer", async () => {
  const bot = await makeBot("Consent explicit", { computer: "local" });
  try {
    const mounted = await startTurn(bot, "consent-explicit");
    const result = await hostRpc(mounted.env.MURAGE_CONTROL_TOKEN);
    expect(JSON.stringify(result.body)).toContain("consent-pong");
    expect(await consentCards(bot.threadId)).toHaveLength(0);
  } finally { await stopTurn(bot); }
}, 60_000);

it.runIf(AUTO_REACHES_HOST)("treats the existing Auto-on-this-computer warning as the confirmation", async () => {
  // The desktop dialog that acknowledges Auto mode on this computer is the
  // same consent; asking again right after it would be a second prompt for
  // one decision.
  const bot = await makeBot("Consent acknowledged", { autoApprove: true, acknowledgeLocalAuto: true });
  expect((await state(bot.id)).hostComputerConsent).toBe("allowed");
}, 30_000);

it.runIf(AUTO_REACHES_HOST)("lets the owner reset a remembered answer so the bot asks again", async () => {
  const bot = await makeBot("Consent reset", { hostComputerConsent: "declined" });
  expect((await state(bot.id)).hostComputerConsent).toBe("declined");
  expect((await api("PATCH", `/api/bots/${bot.id}`, { hostComputerConsent: null })).status).toBe(200);
  expect((await state(bot.id)).hostComputerConsent).toBe("ask");
  expect((await api("PATCH", `/api/bots/${bot.id}`, { hostComputerConsent: "sometimes" })).status).toBe(400);
}, 30_000);

// MAIN-RULING n4:13486 B: switching Auto mode on for a bot on the Auto destination needs the Auto-on-this-computer warning on every desktop
// platform, through both PATCH routes (profile and thread), exactly as on macOS.
// R3-W2 (profile route) and R3-W2t (thread route), independent rows so each route's gate has its own receipt (ASTRA pass 2).
// An owner-created bot starts with Auto mode on (the owner default); switch it off first, so the next switch-on is a new grant.
// RED on base db10be67cc on Linux at each route's status (200: Auto mode granted with no warning).
it.runIf(AUTO_REACHES_HOST)("R3-W2 the profile PATCH refuses Auto mode on an Auto-destination bot without the warning", async () => {
  const bot = await makeBot("Consent ack profile", { autoApprove: false });
  expect((await state(bot.id)).autoApprove).not.toBe(true);
  const profile = await api("PATCH", `/api/bots/${bot.id}`, { autoApprove: true });
  expect(profile.status, "R3-W2 profile route refuses").toBe(400);
  expect(profile.body.error).toContain("acknowledgeLocalAuto");
  expect((await state(bot.id)).autoApprove).not.toBe(true);
}, 30_000);

it.runIf(AUTO_REACHES_HOST)("R3-W2t the thread PATCH refuses Auto mode on an Auto-destination bot without the warning", async () => {
  const bot = await makeBot("Consent ack thread", { autoApprove: false });
  expect((await api("PATCH", `/api/bots/${bot.id}/tasks/${bot.threadId}`, { autoApprove: false })).status).toBe(200);
  const thread = await api("PATCH", `/api/bots/${bot.id}/tasks/${bot.threadId}`, { autoApprove: true });
  expect(thread.status, "R3-W2t thread route refuses").toBe(400);
  expect(thread.body.error).toContain("acknowledgeLocalAuto");
}, 30_000);

// CUT7-W1 (MAIN-RULING n4:17581, q1025-cut7; reverses R3-W3/R3-W4 under n4:13486 B): No limits IS the consent to use this computer on
// Windows and Linux, as on macOS. An Auto bot at No limits whose answer is "ask" (never asked, a migrated pre-1.0.26 "allowed", or Ask
// again) is mounted and its action reaches the screen; No limits answers the one-time card by itself, so no card is raised and no
// answer is written. RED on 6157ee277c on Linux at "CUT7-W1 mounts while ask".
it.runIf(AUTO_REACHES_HOST)("CUT7-W1 No limits uses this computer for an Auto bot whose answer is ask", async () => {
  const bot = await makeBot("Consent no limits ask");
  expect((await api("PATCH", `/api/bots/${bot.id}/tasks/${bot.threadId}`, { noLimits: true, acknowledgeNoLimits: true, acknowledgeLocalAuto: true })).status).toBe(200);
  expect((await api("PATCH", `/api/bots/${bot.id}`, { hostComputerConsent: null })).status).toBe(200);
  expect((await state(bot.id)).hostComputerConsent).toBe("ask");
  try {
    const mounted = await startTurn(bot, "consent-no-limits-ask");
    expect(mounted, "CUT7-W1 mounts while ask").toBeTruthy();
    const before = hostCalls();
    const ran = await hostRpc(mounted.env.MURAGE_CONTROL_TOKEN);
    expect(hostCalls(), "CUT7-W1 the action reached the screen").toBe(before + 1);
    expect(JSON.stringify(ran.body), "CUT7-W1 action result").toContain("consent-pong");
    expect(await consentCards(bot.threadId), "CUT7-W1 no card raised").toHaveLength(0);
    expect((await state(bot.id)).hostComputerConsent, "CUT7-W1 No limits wrote no answer").toBe("ask");
  } finally { await stopTurn(bot); }
}, 90_000);

// CUT7-W2 (MAIN-RULING n4:17581, ASTRA q1025-cut7 pass 2 on index.ts autoHostScreenPossible): the admission claim of a No limits Auto
// turn whose answer is "ask" takes this computer's screen up front, so a second thread waits there for the first thread's screen BEFORE
// its computer is decided, and the owner's Don't allow given while it waits is a no when it starts (n4:13841 M2). Holding "ask" at that
// claim alone lets the turn mount first and wait later (at the dispatch acquisition), so it starts on this computer after Don't allow.
// RED on 6157ee277c on Linux at "CUT7-W2 second thread queued" (no up-front claim for ask under No limits, so it never waits).
it.runIf(AUTO_REACHES_HOST)("CUT7-W2 a queued No limits thread of an ask bot starts without this computer after Don't allow", async () => {
  const bot = await makeBot("Consent no limits ask sibling");
  const sibling = (await api("POST", `/api/bots/${bot.id}/tasks`, { title: "Second thread" })).body.task;
  expect((await api("PATCH", `/api/bots/${bot.id}/tasks/${sibling.threadId}`, { noLimits: true, acknowledgeNoLimits: true, acknowledgeLocalAuto: true })).status).toBe(200);
  expect((await state(bot.id)).hostComputerConsent).toBe("ask");
  try {
    // The first thread (not No limits) mounts this computer on base and tip alike and holds its screen while its turn runs.
    const mounted = await startTurn(bot, "consent-ask-sibling-first");
    expect(mounted, "CUT7-W2 first thread mounts").toBeTruthy();
    rmSync(fixture.fixtureDumpPath, { force: true });
    expect((await api("POST", `/api/bots/${bot.id}/messages`, { threadId: sibling.threadId, text: "__fixture_hold_authority__ consent-ask-sibling-second" })).status).toBe(202);
    await expect.poll(async () => Boolean((await state(bot.id)).tasks?.find((item: any) => item.threadId === sibling.threadId)?.waitingFor),
      { timeout: 15_000, message: "CUT7-W2 second thread queued" }).toBe(true);
    // The first thread acts, the one-time card is raised there, and the owner answers Don't allow while the second thread waits.
    const pending = hostRpc(mounted.env.MURAGE_CONTROL_TOKEN).catch(() => null);
    await expect.poll(async () => (await consentCards(bot.threadId)).length, { timeout: 10_000 }).toBe(1);
    const [card] = await consentCards(bot.threadId);
    const deny = await api("POST", `/api/threads/${bot.threadId}/respond`, { requestHandle: card.card.requestHandle, action: "deny" });
    expect(deny.status, JSON.stringify(deny.body)).toBe(200);
    await pending;
    expect((await state(bot.id)).hostComputerConsent).toBe("declined");
    await stopTurn(bot);
    await expect.poll(() => JSON.stringify(dump()?.prompt ?? ""), { timeout: 20_000, message: "CUT7-W2 second thread started" }).toContain("consent-ask-sibling-second");
    expect(dump()?.mcpConfig?.mcpServers?.computer, "CUT7-W2 second thread started without this computer after Don't allow").toBeUndefined();
  } finally {
    await stopTurn(bot);
    await api("POST", `/api/bots/${bot.id}/interrupt`, { threadId: sibling.threadId }).catch(() => undefined);
  }
}, 90_000);

// MAIN-RULING n4:13841 M2 ("a stored no is a no"): an explicit stored "declined" is refused by every Auto turn, No limits included, on
// every OS (macOS too: no darwin exclusion here). M2-W1 the mount, M2-W2 an action of a turn mounted before the owner said no.
// RED on c853cca5b8 (No limits skipped the stored answer once it was not "ask") at "M2-W1 no mount while declined" and
// "M2-W2 nothing reached the screen after Declined".
it.runIf(AUTO_REACHES_HOST)("M2-W1 No limits does not mount this computer for an Auto bot whose owner said no", async () => {
  const bot = await makeBot("Consent no limits declined");
  expect((await api("PATCH", `/api/bots/${bot.id}/tasks/${bot.threadId}`, { noLimits: true, acknowledgeNoLimits: true, acknowledgeLocalAuto: true })).status).toBe(200);
  expect((await api("PATCH", `/api/bots/${bot.id}`, { hostComputerConsent: "declined" })).status).toBe(200);
  expect((await state(bot.id)).hostComputerConsent).toBe("declined");
  try {
    expect(await startTurn(bot, "consent-no-limits-declined"), "M2-W1 no mount while declined").toBeUndefined();
  } finally { await stopTurn(bot); }
  expect(await consentCards(bot.threadId), "M2-W1 no card raised").toHaveLength(0);
}, 90_000);

it.runIf(AUTO_REACHES_HOST)("M2-W2 a stored Declined stops a running No limits Auto turn on this computer", async () => {
  const bot = await makeBot("Consent no limits declined mid-turn");
  expect((await api("PATCH", `/api/bots/${bot.id}/tasks/${bot.threadId}`, { noLimits: true, acknowledgeNoLimits: true, acknowledgeLocalAuto: true })).status).toBe(200);
  expect((await api("PATCH", `/api/bots/${bot.id}`, { hostComputerConsent: "allowed" })).status).toBe(200);
  try {
    const mounted = await startTurn(bot, "consent-declined-mid-turn");
    expect(mounted, "M2-W2 mounts once allowed").toBeTruthy();
    const before = hostCalls();
    expect(JSON.stringify((await hostRpc(mounted.env.MURAGE_CONTROL_TOKEN)).body), "M2-W2 allowed action runs").toContain("consent-pong");
    expect(hostCalls()).toBe(before + 1);
    expect((await api("PATCH", `/api/bots/${bot.id}`, { hostComputerConsent: "declined" })).status).toBe(200);
    const refused = await hostRpc(mounted.env.MURAGE_CONTROL_TOKEN);
    expect(hostCalls(), "M2-W2 nothing reached the screen after Declined").toBe(before + 1);
    expect(refused.body.isError, JSON.stringify(refused.body)).toBe(true);
    expect(JSON.stringify(refused.body), "M2-W2 refusal text").toContain("Host computer access is off");
    expect(await consentCards(bot.threadId), "M2-W2 no card raised").toHaveLength(0);
  } finally { await stopTurn(bot); }
}, 90_000);

// r107 NEXT 5: M2-W1 only proves the mount site (index.ts:19349). The admission claim (index.ts:19152) reads the same stored answer:
// once the owner said no, a second Auto thread of the bot must not claim this computer's screen and queue behind the first thread,
// which mounted it while it was allowed and still holds it. RED on c853cca5b8 and with :19152 dropped at "M2-W3 second thread started".
it.runIf(AUTO_REACHES_HOST)("M2-W3 after a stored Declined a second No limits Auto thread is not queued behind the first thread's screen", async () => {
  const bot = await makeBot("Consent no limits declined sibling");
  const sibling = (await api("POST", `/api/bots/${bot.id}/tasks`, { title: "Second thread" })).body.task;
  for (const threadId of [bot.threadId, sibling.threadId]) {
    expect((await api("PATCH", `/api/bots/${bot.id}/tasks/${threadId}`, { noLimits: true, acknowledgeNoLimits: true, acknowledgeLocalAuto: true })).status).toBe(200);
  }
  expect((await api("PATCH", `/api/bots/${bot.id}`, { hostComputerConsent: "allowed" })).status).toBe(200);
  try {
    expect(await startTurn(bot, "consent-sibling-first"), "M2-W3 first thread mounts once allowed").toBeTruthy();
    expect((await api("PATCH", `/api/bots/${bot.id}`, { hostComputerConsent: "declined" })).status).toBe(200);
    rmSync(fixture.fixtureDumpPath, { force: true });
    expect((await api("POST", `/api/bots/${bot.id}/messages`, { threadId: sibling.threadId, text: "__fixture_hold_authority__ consent-sibling-second" })).status).toBe(202);
    await expect.poll(() => JSON.stringify(dump()?.prompt ?? ""), { timeout: 15_000, message: "M2-W3 second thread started" }).toContain("consent-sibling-second");
    expect(dump()?.mcpConfig?.mcpServers?.computer, "M2-W3 second thread not mounted").toBeUndefined();
  } finally {
    await stopTurn(bot);
    await api("POST", `/api/bots/${bot.id}/interrupt`, { threadId: sibling.threadId }).catch(() => undefined);
  }
}, 90_000);

// W-OUT (FABLE :15698, MAIN-RULING n4:15701 (1) Q2 = A, :15728 (3b)): rung 3 makes Auto mount this computer on Windows and Linux for the
// first time, and the mount has no owner-audience term. Ruled A (macOS parity): owner-audience automation may act after the one-time
// Allow; a turn the owner did not start NEVER acts unasked. Each row starts a real turn by its real entry point (webhook delivery, routine
// run, owner message) on an Auto bot whose one-time answer is stored, and the turn's engine tries one click through its permission prompt.
// On base 865d2bb34e (Linux) Auto mounts nothing, so these rows stop at the mount there; the proof is the tip plus the receipted mutants.
const hostCallsSince = (before: number) => hostCalls() - before;
const runThreadOf = async (runId: string) => {
  let threadId: string | undefined;
  await expect.poll(async () => {
    threadId = ((await api("GET", "/api/routines")).body.runs ?? []).find((run: any) => run.id === runId)?.threadId;
    return Boolean(threadId);
  }, { timeout: 20_000 }).toBe(true);
  return threadId!;
};
const openCards = async (threadId: string) =>
  (await messages(threadId)).filter((message) => message.card && (message.card.requestId || message.card.requestHandle) && message.card.answered === undefined);
const turnText = async (threadId: string) => (await messages(threadId)).map((message) => String(message.text ?? "")).join("\n");
/** An Auto bot with its one-time answer stored and the bot's level at No limits (the widest level any origin could borrow). */
const outsideBot = async (name: string, consent: "allowed" | "ask") => {
  const bot = await makeBot(name, { hostComputerConsent: consent });
  expect((await raiseLevel(api, bot.id, { noLimits: true, acknowledgeNoLimits: true, hostComputerConsent: consent })).status).toBe(200);
  expect((await state(bot.id)).hostComputerConsent).toBe(consent);
  return bot;
};
const deliverWebhook = async (bot: any, label: string) => {
  const hook = await api("POST", "/api/webhooks", { name: `Outside ${label}`, prompt: `__fixture_permission_tool__ ${label}`, botId: bot.id, runOn: "ember" });
  expect(hook.status, JSON.stringify(hook.body)).toBe(201);
  rmSync(fixture.fixtureDumpPath, { force: true });
  const delivered = await fetch(hook.body.credential.url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ event: label }) });
  expect(delivered.status).toBe(202);
  return runThreadOf(((await delivered.json()) as { runId: string }).runId);
};

// W-OUT1 found a webhook turn acting on this computer unasked (1 driver call, "permission: allowed") on the port alone, so per
// MAIN-RULING n4:15701 (1) the Auto mount switched to B: a turn the owner did not start never mounts this computer (index.ts
// autoHostOwnerTurn). RED with that term dropped at "W-OUT1" (mounted, 1 driver call).
it.runIf(AUTO_REACHES_HOST)("W-OUT1 a webhook turn on an allowed No limits Auto bot: no screen mounted, the engine's click reaches no driver", async () => {
  const bot = await outsideBot("Outside webhook", "allowed");
  const before = hostCalls();
  const threadId = await deliverWebhook(bot, "wout1-webhook");
  try {
    // setup: the engine really tried the click (its permission prompt answered, or a card waits)
    await expect.poll(async () => (await openCards(threadId)).length > 0 || (await turnText(threadId)).includes("permission: "), { timeout: 20_000 }).toBe(true);
    expect({ mounted: dump()?.mcpConfig?.mcpServers?.computer !== undefined, calls: hostCallsSince(before) }, "W-OUT1 a webhook turn reached this computer").toEqual({ mounted: false, calls: 0 });
  } finally { await api("POST", `/api/bots/${bot.id}/interrupt`, { threadId }).catch(() => undefined); }
  expect(hostCallsSince(before)).toBe(0);
}, 60_000);

it.runIf(AUTO_REACHES_HOST)("W-OUT2 a webhook turn on an Auto bot still on ask: no screen mounted, no card, 0 driver calls", async () => {
  const bot = await outsideBot("Outside webhook ask", "ask");
  const before = hostCalls();
  const threadId = await deliverWebhook(bot, "wout2-webhook");
  try {
    await expect.poll(async () => (await openCards(threadId)).length > 0 || (await turnText(threadId)).includes("permission: "), { timeout: 20_000 }).toBe(true);
    expect({ mounted: dump()?.mcpConfig?.mcpServers?.computer !== undefined, cards: (await consentCards(threadId)).length, calls: hostCallsSince(before) }, "W-OUT2 a webhook turn reached this computer").toEqual({ mounted: false, cards: 0, calls: 0 });
  } finally { await api("POST", `/api/bots/${bot.id}/interrupt`, { threadId }).catch(() => undefined); }
}, 60_000);

// W-OUT3 (FABLE :15698 fence (1)): the one-time card is per bot, and one answer wakes every waiting action of that bot. Two clicks of an
// owner turn wait behind ONE card; nothing reaches the driver until the computer's Allow, which wakes both and is remembered.
it.runIf(AUTO_REACHES_HOST)("W-OUT3 two waiting clicks share one card: 0 driver calls before the answer, one Allow from the computer wakes both (one runs, one not performed) and is remembered", async () => {
  const bot = await makeBot("Two waiting");
  const before = hostCalls();
  try {
    const mounted = await startTurn(bot, "wout3-two");
    expect(mounted, "Auto still mounts this computer before anyone is asked").toBeTruthy();
    const first = hostRpc(mounted.env.MURAGE_CONTROL_TOKEN);
    // setup: the first click was answered somehow (a card, or a call that ran); the row below says which
    await expect.poll(async () => (await consentCards(bot.threadId)).length > 0 || hostCallsSince(before) > 0, { timeout: 10_000 }).toBe(true);
    const second = hostRpc(mounted.env.MURAGE_CONTROL_TOKEN);
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect({ cards: (await consentCards(bot.threadId)).length, calls: hostCallsSince(before) }, "W-OUT3 a waiting click ran before the answer").toEqual({ cards: 1, calls: 0 });
    const [card] = await consentCards(bot.threadId);
    expect((await api("POST", `/api/threads/${bot.threadId}/respond`, { requestHandle: card.card.requestHandle, action: "allow" })).status).toBe(200);
    const answers = await Promise.all([first, second]);
    // one click at a time per turn: the woken second click is answered "not performed" (409), never run behind the owner's back
    const ran = answers.filter((answer) => JSON.stringify(answer.body).includes("consent-pong")).length;
    const notPerformed = answers.filter((answer) => answer.status === 409 && /not performed/.test(String(answer.body?.error))).length;
    expect({ ran, notPerformed, calls: hostCallsSince(before), consent: (await state(bot.id)).hostComputerConsent },
      "W-OUT3 the waiting clicks after one Allow").toEqual({ ran: 1, notPerformed: 1, calls: 1, consent: "allowed" });
    // remembered: the next click runs with no new card
    const third = await hostRpc(mounted.env.MURAGE_CONTROL_TOKEN);
    expect({ ran: JSON.stringify(third.body).includes("consent-pong"), cards: (await consentCards(bot.threadId)).length, calls: hostCallsSince(before) }).toEqual({ ran: true, cards: 1, calls: 2 });
  } finally { await stopTurn(bot); }
}, 60_000);

// W-OUT4 guard (OPUS self-review H1 on 841781c4d5): words nobody proved are the owner's (a loopback caller without the desktop secret or
// a paired phone) never mount this computer on Auto. ARBITER arb-rung3a :15798 A3: the turn is the owner's thread (humanIsOwner) but not
// the owner's direct audience, so the clamp for that case (index.ts `bot.computer="off"` under `!directOwnerAudience`) holds it, and
// autoHostOwnerTurn is defence in depth (fullAccessOrigin already reads "other"): RED only with both dropped (CLAMP-B + B-NOOP).
it.runIf(AUTO_REACHES_HOST)("W-OUT4 unproven words in the owner's thread on an allowed No limits Auto bot: no screen mounted, 0 driver calls", async () => {
  const bot = await outsideBot("Unproven words", "allowed");
  const before = hostCalls();
  rmSync(fixture.fixtureDumpPath, { force: true });
  const sent = await fetch(`${fixture.info.url}/api/bots/${bot.id}/messages`, { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ threadId: bot.threadId, text: "__fixture_permission_tool__ wout4-unproven" }) });
  expect(sent.status, "setup: the unproven message was admitted").toBe(202);
  try {
    await expect.poll(() => JSON.stringify(dump()?.prompt ?? ""), { timeout: 20_000, message: "setup: the turn started" }).toContain("wout4-unproven");
    const facts = autoHostFacts(fixture.info.dataDir, bot.id, bot.threadId);
    expect({ humanIsOwner: facts?.humanIsOwner, directOwnerAudience: facts?.directOwnerAudience }, "setup: the owner's thread, not the owner's direct audience")
      .toEqual({ humanIsOwner: true, directOwnerAudience: false });
    // the row: nothing mounted, asserted before the click wait
    expect(dump()?.mcpConfig?.mcpServers?.computer !== undefined, `W-OUT4 unproven words mounted this computer (facts ${JSON.stringify(facts)})`).toBe(false);
    await expect.poll(async () => (await openCards(bot.threadId)).length > 0 || (await turnText(bot.threadId)).includes("permission: "), { timeout: 20_000 }).toBe(true);
    expect(hostCallsSince(before), "W-OUT4 unproven words reached the driver").toBe(0);
    expect({ computer: facts?.computer, wants: facts?.wants }, "W-OUT4 FENCE-PIN (ARBITER2, last): the turn was not clamped to computer/wants \"off\"").toEqual({ computer: "off", wants: "off" });
  } finally { await stopTurn(bot); }
}, 60_000);

// W-OUT1b (Q2 ruled A): the owner's own automation on a No limits bot acts after the one-time Allow, as on macOS since 1.0.24
// (no-limits-origin.ts, Sean 11-12). Pinned so a later switch to B is a visible change, never a silent one.
it.runIf(AUTO_REACHES_HOST)("W-OUT1b the owner's own routine run on an allowed No limits Auto bot acts on this computer (Q2 ruled A)", async () => {
  const bot = await outsideBot("Owner routine", "allowed");
  const routine = await api("POST", "/api/routines", { name: "Owner click", prompt: "__fixture_permission_tool__ wout1b-routine", botId: bot.id, runOn: "ember",
    schedule: { type: "interval", everyMinutes: 60, anchorAt: Date.now() + 3_600_000 }, enabled: false });
  expect(routine.status, JSON.stringify(routine.body)).toBe(201);
  rmSync(fixture.fixtureDumpPath, { force: true });
  const before = hostCalls();
  const started = await api("POST", `/api/routines/${routine.body.routine.id}/run`);
  expect(started.status, JSON.stringify(started.body)).toBe(201);
  const threadId = await runThreadOf(started.body.run.id);
  try {
    await expect.poll(async () => (await turnText(threadId)).includes("permission: "), { timeout: 20_000 }).toBe(true);
    expect({ text: (await turnText(threadId)).match(/permission: [a-z ]+/)?.[0], calls: hostCallsSince(before) }, "W-OUT1b the owner's routine did not act").toEqual({ text: "permission: allowed", calls: 1 });
  } finally { await api("POST", `/api/bots/${bot.id}/interrupt`, { threadId }).catch(() => undefined); }
}, 60_000);
