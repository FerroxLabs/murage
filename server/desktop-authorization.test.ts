import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { withTurnSecrets } from "./testing/fixture-dump.ts";

let fixture: VerificationServer;
let desktop: Record<string, string>;
let botId: string;
let groupId: string;
let modelSelection: { instanceId: string; model: string };
/** The companion marker plus the door header the real door stamps (audit C5):
 * where the request came from, not owner proof. */
const DOOR_TOKEN = "d".repeat(64);
const remote = { "x-murage-companion": "1", "x-murage-door-token": DOOR_TOKEN };

const administration: Array<[string, string]> = [
  ["PATCH", "/api/config"], ["PUT", "/api/config"],
  ["PATCH", "/api/bots/{bot}"], ["DELETE", "/api/bots/{bot}"],
  ["POST", "/api/bots/{bot}/always-allow"],
  ["POST", "/api/bots/{bot}/always-allow/remove"],
  ["PATCH", "/api/groups/{group}"], ["DELETE", "/api/groups/{group}"], ["PATCH", "/api/groups/{group}/setup"],
  ["POST", "/api/teams/import"], ["POST", "/api/teams/export"], ["POST", "/api/team-library/github"], ["POST", "/api/team-library/grok"],
  ["POST", "/api/bots/{bot}/assistant-profile"], ["POST", "/api/bots/{bot}/skills"], ["POST", "/api/bots/{bot}/skills/library"],
  ["PATCH", "/api/bots/{bot}/skills/example"], ["DELETE", "/api/bots/{bot}/skills/example"],
  ["GET", "/api/bots/{bot}/skills/example/history"], ["POST", "/api/bots/{bot}/skills/example/rollback"],
  ["PUT", "/api/section-context?section="], ["PUT", "/api/bots/{bot}/memory"], ["POST", "/api/bots/{bot}/checkpoints/restore"],
  ...["pull", "run", "start", "stop", "remove", "interrupt", "screenshot"].map((action): [string, string] => ["POST", `/api/local-computer/${action}`]),
  ...["run", "stop", "remove", "screenshot"].map((action): [string, string] => ["POST", `/api/bots/{bot}/local-computer/${action}`]),
  ...["provision", "sleep", "exec", "screenshot", "remove", "control", "viewer-close"].map((action): [string, string] => ["POST", `/api/bots/{bot}/computer/${action}`]),
  ["POST", "/api/cli-test"], ["PATCH", "/api/instances/verification"],
  ["POST", "/api/setup/answer"], ["POST", "/api/setup/skip"], ["POST", "/api/setup/reopen"], ["POST", "/api/setup/card"], ["POST", "/api/setup/hire"],
  ["POST", "/api/mcp/servers"], ["POST", "/api/mcp/servers/example/test"],
  ["PUT", "/api/mcp/servers/example"], ["PATCH", "/api/mcp/servers/example"], ["DELETE", "/api/mcp/servers/example"],
  ["POST", "/api/routines"], ["PATCH", "/api/routines/example"], ["DELETE", "/api/routines/example"],
  ["POST", "/api/routines/example/instructions/rollback"],
  ["POST", "/api/calendar-calls"], ["PATCH", "/api/calendar-calls/example"], ["DELETE", "/api/calendar-calls/example"],
  ["POST", "/api/webhooks"], ["POST", "/api/webhooks/example/rotate"], ["POST", "/api/webhooks/example/test"],
  ["PATCH", "/api/webhooks/example"], ["DELETE", "/api/webhooks/example"],
  ["POST", "/api/connectors/example/authorize"], ["DELETE", "/api/connectors/example/accounts/account-a"], ["DELETE", "/api/connectors/example"],
  ["POST", "/api/bots/{bot}/connector-cards/example/authorize"],
  ["POST", "/api/flux-connection/mutate"],
];

async function api(method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
  const response = await fetch(`${fixture.info.url}${path}`, {
    method,
    headers: { "content-type": "application/json", ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  // Each endpoint's status and relevant response fields are asserted at its
  // call site; this helper also carries deliberately rejected request shapes.
  return { status: response.status, body: await response.json() as Record<string, any> };
}

const failRoutineStamp = String.raw`
  const { readFileSync } = await import('node:fs');
  const { registerHooks } = await import('node:module');
  registerHooks({ load(url, context, next) {
    const loaded = next(url, context);
    if (!url.endsWith('/server/routine-requests.ts')) return loaded;
    const source = readFileSync(new URL(url), 'utf8');
    const stamp = /if \(!store\.patchMessage\(receipt\.threadId, receipt\.messageId, [^\n]+answeredAt: receipt\.appliedAt[^\n]+\}, undefined, message\)\)/;
    if (!stamp.test(source)) throw Error('routine stamp write moved');
    const fault = "const marker = stampPath.join(process.env.MURAGE_DATA_DIR, 'routine-stamp-fault'); "
      + "if (stampFs.existsSync(marker)) { stampFs.unlinkSync(marker); "
      + "stampFs.writeFileSync(marker + '.seen', String(receipt.appliedAt)); throw Error('fixture stamp write failed'); } ";
    return { ...loaded, source: "import * as stampFs from 'node:fs'; import * as stampPath from 'node:path';\n"
      + source.replace(stamp, match => fault + match) };
  }});
`;

beforeAll(async () => {
  fixture = await launchVerificationServer(process.env, undefined, {
    env: { MURAGE_COMPANION_TOKEN: DOOR_TOKEN, FAKE_CLAUDE_DUMP_EACH_TURN: "1" },
    instrumentationSource: failRoutineStamp + `\nprocess.env.FAKE_CLAUDE_MCP_CATALOG_ONLY = '1';`,
  });
  const proof = await api("GET", "/api/desktop-secret");
  expect(proof.status).toBe(200);
  expect(proof.body.secret).toBeTruthy();
  desktop = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.body.secret };
  const { body } = await api("GET", "/api/instances", undefined, desktop);
  modelSelection = { instanceId: "verification", model: body.instances.find((row: { instanceId: string }) => row.instanceId === "verification").models.options[0].id };
  const first = await api("POST", "/api/bots", { name: "Authority fixture A", modelSelection }, desktop);
  const second = await api("POST", "/api/bots", { name: "Authority fixture B", modelSelection }, desktop);
  expect(first.status).toBe(201);
  expect(second.status).toBe(201);
  botId = first.body.bot.id;
  const group = await api("POST", "/api/groups", {
    name: "Authority fixture room", memberIds: [botId, second.body.bot.id],
    setup: { bulletin: "Fixture only", defaultResponder: { kind: "mentions" } },
  }, desktop);
  expect(group.status).toBe(201);
  groupId = group.body.group.id;
});

afterAll(async () => { await fixture?.close(); });

async function waitForReply(targetBotId: string, threadId: string) {
  await expect.poll(async () => {
    const thread = await api("GET", `/api/threads/${threadId}/messages`, undefined, desktop);
    const bots = await api("GET", "/api/bots?messages=0", undefined, desktop);
    return {
      replied: thread.body.messages.some((row: { text?: string }) => row.text === "hello from fake claude"),
      busy: bots.body.bots.find((bot: { id: string }) => bot.id === targetBotId)?.busy,
    };
  }, { timeout: 10_000 }).toEqual({ replied: true, busy: false });
}

async function proposeRoutine(targetBotId: string, threadId: string, name = "Reviewed fixture routine"): Promise<string> {
  rmSync(fixture.fixtureDumpPath, { force: true });
  // SL-J J1: an unproven remote send runs unattended and cannot propose a
  // routine, so the held turn is the owner's own (desktop) message.
  expect((await api("POST", `/api/bots/${targetBotId}/messages`, { text: "__fixture_hold_authority__" }, desktop)).status).toBe(202);
  let dump: any;
  await expect.poll(() => {
    try { dump = withTurnSecrets(JSON.parse(readFileSync(fixture.fixtureDumpPath, "utf8"))); return true; }
    catch { return false; }
  }, { timeout: 10_000 }).toBe(true);
  const token = dump.mcpConfig.mcpServers.agents.env.MURAGE_COMMS_TOKEN;
  const proposed = await api("POST", "/api/internal/routine-requests", {
    fromBotId: targetBotId, fromThreadId: threadId, action: "create",
    routine: { name, instructions: "Fixture only", schedule: { type: "weekly", time: "09:00", weekdays: ["monday"] } },
  }, { authorization: `Bearer ${token}` });
  expect(proposed.status).toBe(201);
  return proposed.body.requestId;
}

describe("desktop authority at the actual harness boundary", () => {
  it("refuses companion bot permission changes without writing the bot record", async () => {
    const before = readFileSync(join(fixture.info.dataDir, "bots.json"), "utf8");
    const result = await api("PATCH", `/api/bots/${botId}`, { autoApprove: true, alwaysAllow: ["Bash:git"] }, { "x-murage-companion": "1" });
    expect(result).toMatchObject({ status: 404, body: { error: "no such route" } });
    expect(readFileSync(join(fixture.info.dataDir, "bots.json"), "utf8")).toBe(before);
  });

  it("refuses companion config changes without writing configuration", async () => {
    const before = readFileSync(join(fixture.info.dataDir, "config.json"), "utf8");
    const result = await api("PATCH", "/api/config", { features: { browser: false } }, { "x-murage-companion": "1" });
    expect(result).toMatchObject({ status: 404, body: { error: "no such route" } });
    expect(readFileSync(join(fixture.info.dataDir, "config.json"), "utf8")).toBe(before);
  });

  it.each(administration)("denies %s %s before parsing or performing side effects", async (method, template) => {
    const path = template.replace("{bot}", botId).replace("{group}", groupId);
    // For writes, malformed input proves authority precedes body validation.
    // Read-only endpoints have no request body and must refuse disclosure.
    // The fixture has no provider credentials and an empty PATH; it cannot
    // accidentally provision a real host while exercising rejected routes.
    const response = await fetch(`${fixture.info.url}${path}`, {
      method, headers: { "content-type": "application/json", ...remote }, ...(method === "GET" || method === "HEAD" ? {} : { body: "{" }),
    });
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: "no such route" });
  });

  it.each(["unmarked", "marker-only", "wrong-secret", "companion-with-secret"])("does not accept %s as desktop proof", async (kind) => {
    const headers: Record<string, string> = kind === "unmarked" ? {}
      : kind === "marker-only" ? { "x-murage-surface": "desktop" }
        : kind === "wrong-secret" ? { ...desktop, "x-murage-surface-secret": "incorrect" }
          : { ...desktop, ...remote };
    const before = readFileSync(join(fixture.info.dataDir, "bots.json"), "utf8");
    const result = await api("PATCH", `/api/bots/${botId}?surface=desktop`, { autoApprove: true }, headers);
    expect(result.status).toBe(404);
    expect(readFileSync(join(fixture.info.dataDir, "bots.json"), "utf8")).toBe(before);
  });

  it("allows proven desktop authority updates, and profile edits from the desktop only", async () => {
    const bot = await api("PATCH", `/api/bots/${botId}`, { autoApprove: false, alwaysAllow: [] }, desktop);
    expect(bot.status).toBe(200);
    expect(bot.body.bot.autoApprove).toBe(false);
    const config = await api("PATCH", "/api/config", { features: { showToolCalls: true } }, desktop);
    expect(config.status).toBe(200);
    expect(config.body.features.showToolCalls).toBe(true);
    expect((await api("PATCH", `/api/groups/${groupId}`, { name: "Reviewed room" }, desktop)).status).toBe(200);
    // 0.1.61 (audit round 2): a profile carries the persona every turn of
    // the bot reads, so the marker alone no longer edits it; the desktop
    // (and the paired phone, with its launch proof) still can.
    expect((await api("PATCH", `/api/bots/${botId}/profile`, { name: "Remote profile edit" }, remote)).status).toBe(404);
    const profile = await api("PATCH", `/api/bots/${botId}/profile`, { name: "Desktop profile edit" }, desktop);
    expect(profile.status).toBe(200);
    expect(profile.body.bot.name).toBe("Desktop profile edit");
    expect(profile.body.bot.autoApprove).toBe(false);
  });

  it("preserves remote chat, tasks and room sends, and approves a content-bound routine only from the owner's surface", async () => {
    const sent = await api("POST", `/api/bots/${botId}/messages`, { text: "Fixture authority chat" }, remote);
    expect(sent.status).toBe(202);
    await waitForReply(botId, sent.body.threadId);
    const requestId = await proposeRoutine(botId, sent.body.threadId);
    // The companion marker alone is not the paired phone: any local process
    // can send it. It may not approve (the real phone door adds the launch
    // credential; respond-authority.test.ts covers that path).
    // Keep the proposal open for the scope checks; a confirmed Stop retires this continuation.
    const unproven = await api("POST", `/api/threads/${sent.body.threadId}/respond`, { requestId, behavior: "allow" }, remote);
    expect(unproven.status).toBe(403);
    expect((await api("GET", "/api/routines", undefined, desktop)).body.routines).toHaveLength(0);
    const approved = await api("POST", `/api/threads/${sent.body.threadId}/respond`, { requestId, behavior: "allow" }, desktop);
    expect(approved.status, JSON.stringify(approved.body)).toBe(200);
    expect((await api("GET", "/api/routines", undefined, desktop)).body.routines).toHaveLength(1);
    expect((await api("POST", `/api/threads/${sent.body.threadId}/respond`, { requestId, behavior: "allow" }, desktop)).status).toBe(200);
    expect((await api("GET", "/api/routines", undefined, desktop)).body.routines).toHaveLength(1);
    expect((await api("POST", `/api/bots/${botId}/interrupt`, undefined, remote)).status).toBe(200);
    expect((await api("POST", `/api/bots/${botId}/tasks`, { title: "Remote task" }, remote)).status).toBe(201);
    expect((await api("POST", `/api/groups/${groupId}/messages`, { text: "Fixture room authority chat" }, remote)).status).toBe(202);
  });

  it("restores the applied stamp of an approved routine after restart", async () => {
    const routineCount = async () => (await api("GET", "/api/routines", undefined, desktop)).body.routines.length;
    const beforeCount = await routineCount();
    const bot = await api("POST", "/api/bots", { name: "Routine recovery fixture", modelSelection }, desktop);
    expect(bot.status).toBe(201);
    const targetBotId = bot.body.bot.id;
    const sent = await api("POST", `/api/bots/${targetBotId}/messages`, { text: "Fixture routine recovery" }, desktop);
    expect(sent.status).toBe(202);
    const threadId = sent.body.threadId;
    await waitForReply(targetBotId, threadId);
    const requestId = await proposeRoutine(targetBotId, threadId, "Routine restart fixture");
    const marker = join(fixture.info.dataDir, "routine-stamp-fault");
    writeFileSync(marker, "");
    expect((await api("POST", `/api/threads/${threadId}/respond`, { requestId, behavior: "allow" }, desktop)).status).toBe(200);
    expect(await routineCount()).toBe(beforeCount + 1);
    const committedAt = Number(readFileSync(marker + ".seen", "utf8"));
    expect(committedAt).toBeGreaterThan(0);
    const card = () => {
      const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
      try {
        return db.prepare("SELECT json FROM messages WHERE thread_id=? AND kind='options'").all(threadId)
          .map(row => JSON.parse(String(row.json))).find(row => row.card?.routineRequest?.requestId === requestId)?.card;
      } finally { db.close(); }
    };
    expect(card()?.answered).toBe("allow");
    expect(card()?.answeredAt).not.toBe(committedAt);
    const restart = async () => {
      await fixture.restart();
      const proof = await api("GET", "/api/desktop-secret");
      expect(proof.status).toBe(200);
      desktop = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.body.secret };
      expect(await routineCount()).toBe(beforeCount + 1);
    };
    await restart();
    expect(card()?.answeredAt, "boot repairs the applied routine card's stamp").toBe(committedAt);
    await restart();
    expect(card()?.answeredAt).toBe(committedAt);
  }, 120_000);
});
