// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { removeTempDirSync } from "./testing/cleanup.ts";

const engines = [
  { driver: "copilotAgent", kind: "edit" },
  // Cursor's Ask session stays read-only. Its structured read requests still reach the broker.
  { driver: "cursorAgent", kind: "read" },
  { driver: "clineAgent", kind: "edit", auth: { CLINE_API_KEY: "fixture" } },
  { driver: "droidAgent", kind: "edit", auth: { FACTORY_API_KEY: "fixture" } },
  { driver: "kiroAgent", kind: "edit", auth: { KIRO_API_KEY: "fixture", FAKE_ACP_AUTOPILOT: "1" } },
] as const;
const cases = [
  ...engines.map(engine => ({ ...engine, id: engine.driver })),
  { id: "mixed", driver: "clineAgent", kind: "edit", auth: { CLINE_API_KEY: "fixture" } },
  { id: "command", driver: "clineAgent", kind: "execute", auth: { CLINE_API_KEY: "fixture" } },
] as const;
let fixture: VerificationServer, headers: Record<string, string>, scratch: string;
let work: string, source: string;
const cli = fileURLToPath(new URL("./testing/fake-acp-cli.ts", import.meta.url));

beforeAll(async () => {
  scratch = realpathSync.native(mkdtempSync(join(tmpdir(), "project-acp-")));
  work = join(scratch, "work");
  source = join(scratch, "source");
  mkdirSync(work);
  mkdirSync(source);
  const target = join(source, "draft.md");
  writeFileSync(target, "Fixture draft");
  writeFileSync(join(scratch, "outside.md"), "Outside fixture draft");
  fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
    const fs = await import('node:fs');
    const path = await import('node:path');
    const data = process.env.MURAGE_DATA_DIR;
    const file = path.join(data, 'config.json');
    const cfg = JSON.parse(fs.readFileSync(file, 'utf8'));
    for (const { id, driver, kind, auth } of ${JSON.stringify(cases)}) {
      cfg.instances[id] = { driver, config: { cli: ${JSON.stringify(cli)} }, environment: {
        ...auth, FAKE_ACP_MODE: 'permission', FAKE_ACP_PERMISSION_SESSION: '1',
        FAKE_ACP_MODELS: 'auto,fixture-model', FAKE_ACP_MCP_CONNECT: '1',
        FAKE_ACP_MCP_READY: '1', FAKE_ACP_MCP_READY_AFTER_LIST: '1',
        FAKE_ACP_DUMP: path.join(data, id + '.json'),
        FAKE_ACP_PERMISSION_TOOLCALL: JSON.stringify({
          toolCallId: 'draft', kind, title: 'Work with the draft',
          rawInput: {
            path: ${JSON.stringify(target)},
            ...(id === 'mixed' ? { paths: [${JSON.stringify(join(scratch, "outside.md"))}] } : {}),
            ...(id === 'command' ? { command: 'echo fixture' } : {}),
          },
          locations: [{ path: ${JSON.stringify(target)} }],
        }),
      } };
    }
    fs.writeFileSync(file, JSON.stringify(cfg));
  ` });
  const proof = await fetch(fixture.info.url + "/api/desktop-secret").then(r => r.json()) as { secret: string };
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret, "content-type": "application/json" };
}, 60_000);

afterAll(async () => {
  try { await fixture?.close(); } finally { if (scratch) removeTempDirSync(scratch); }
});

async function api(method: string, path: string, body?: unknown) {
  const response = await fetch(fixture.info.url + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  if (!response.ok) throw new Error(`Fixture ${method} ${path} returned ${response.status}`);
  return await response.json().catch(() => null) as any;
}

async function askInProject(id: string, includeSource: boolean, workProfile = "auto-in-roots") {
  const { instances } = await api("GET", "/api/instances");
  const instance = instances.find((candidate: any) => candidate.instanceId === id);
  expect(instance?.driverKind).toBe(cases.find(candidate => candidate.id === id)?.driver);
  const { bot } = await api("POST", "/api/bots", { name: "Draft worker",
    modelSelection: { instanceId: id, model: instance.models.default } });
  await api("PATCH", `/api/bots/${bot.id}`, { settingsScope: "defaults",
    computer: "off", browser: false, composio: false, autoReview: "off", autoApprove: false });
  const { group } = await api("POST", "/api/groups", { name: "Draft project", memberIds: [bot.id],
    setup: { bulletin: "", defaultResponder: { kind: "member", botId: bot.id } }, channelProject: { goal: "Prepare a draft" } });
  const route = `/api/groups/${group.id}/project`;
  const revision = async () => (await api("GET", route)).settings.revision;
  await api("PUT", route + "/work-roots", { expectedRevision: await revision(),
    roots: (includeSource ? [work, source] : [work]).map(path => ({ path })) });
  await api("PATCH", route + "/work-profile", { expectedRevision: await revision(), workProfile });
  await api("POST", `/api/groups/${group.id}/messages`, { text: "Work with the draft in the source folder." });

  const decisions = async () => (await api("GET", "/api/decisions?limit=200")).decisions
    .find((row: any) => row.threadId === group.threadId && ["card-shown", "auto-approved"].includes(row.decision));
  let decision: any;
  await expect.poll(async () => Boolean(decision = await decisions()), { timeout: 25_000 }).toBe(true);
  const hasCard = async () => {
    const { messages } = await api("GET", `/api/threads/${group.threadId}/messages?limit=200`);
    return messages.some((row: any) => row.kind === "options" && /^p\./.test(row.card?.requestHandle ?? ""));
  };
  if (decision.decision === "card-shown") {
    const card = await hasCard();
    await api("POST", `/api/bots/${bot.id}/interrupt`, { threadId: group.threadId });
    return { card, decision: decision.decision };
  }
  let outcome: unknown;
  const dump = join(fixture.info.dataDir, id + ".json");
  await expect.poll(() => {
    try { outcome = JSON.parse(readFileSync(dump, "utf8")).decision?.outcome; } catch { outcome = undefined; }
    return Boolean(outcome);
  }, { timeout: 10_000 }).toBe(true);
  return { card: await hasCard(), decision: decision.decision, source: decision.source, outcome };
}

it.each(engines)("$driver answers a structured in-folder $kind with a one-time grant", async ({ driver }) => {
  expect(await askInProject(driver, true)).toEqual({
    card: false, decision: "auto-approved", source: "project-work-roots",
    outcome: { outcome: "selected", optionId: "allow-once" },
  });
}, 45_000);

it.each(engines)("$driver keeps showing a card for the same $kind outside the selected folders", async ({ driver }) => {
  expect(await askInProject(driver, false)).toEqual({ card: true, decision: "card-shown" });
}, 45_000);

it("keeps showing a card for an in-folder edit when Ask before every change is on", async () => {
  expect(await askInProject("clineAgent", true, "ask")).toEqual({ card: true, decision: "card-shown" });
}, 45_000);

it("keeps the card when an edit names an additional file outside the selected folders", async () => {
  expect(await askInProject("mixed", true)).toEqual({ card: true, decision: "card-shown" });
}, 45_000);

it("keeps the card for a command even when it names a file in a work folder", async () => {
  expect(await askInProject("command", true)).toEqual({ card: true, decision: "card-shown" });
}, 45_000);
