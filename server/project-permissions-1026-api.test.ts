// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Ferrox Labs
// 1.0.26 projects D2 (MAIN-RULING :19475, design r4 section 5): in the project's folder (group.cwd, "Saves here") file work never asks, for a bot at
// Ask too; commands get exactly what that bot gets in a direct chat (an Ask bot asks for `git push` and `curl`); outside the folder a file still asks;
// the Advanced switch "Ask before every change" (work_profile 'ask') really asks. Owners: rule + route = q1026-proj-core; Sources list = q1026-proj-sources.
// Every row enters through a booted server: a new project over HTTP, an owner message in Main, the real Claude permission ask (__fixture_permission_tool__)
// and the decision the server recorded for it. One table, one behavioural expectation, so base fails there and not at setup.
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { enqueueCardRun } from "./project-cards.ts";

let fixture: VerificationServer, headers: Record<string, string>, botId: string, folder: string, outside: string;
// an ACP engine (grok, the fake ACP peer) whose ask names no file tool, only its ACP kind: a move inside the project folder
const acpFolder = join(realpathSync.native(mkdtempSync(join(tmpdir(), "p03-acp-"))), "project");
// ASTRA :20579: an ACP engine that files an MCP write under kind "other"
const acpOtherFolder = join(realpathSync.native(mkdtempSync(join(tmpdir(), "p03-acpo-"))), "project");
const acpOther = { kind: "other", title: "Save note", rawInput: { path: join(acpOtherFolder, "notes.md"), content: "o" }, locations: [{ path: join(acpOtherFolder, "notes.md") }] };
// ASTRA 58882384b1, 47f379a191, 42b751095a: an ACP engine's read kind with the tool it really is: an MCP tool named like a read, the engine's own
// write, a read_file in a namespace that is not the engine's, and the use_tool dispatcher, each stamped and reported as kind read; the engine's
// own read stamped and unstamped (drivers/acp/core.ts acpStampedIdentity, _meta["fuigo/tool"])
const acpReadRoot = realpathSync.native(mkdtempSync(join(tmpdir(), "p03-acpr-")));
const acpReads: Record<string, Record<string, unknown>> = {
  acpmcpread: { _meta: { "fuigo/tool": { version: 1, namespace: "mcp", name: "read_file" } } },
  acpownwrite: { _meta: { "fuigo/tool": { version: 1, namespace: "fuigo_build", name: "write_file" } } },
  acpunknownns: { _meta: { "fuigo/tool": { version: 1, namespace: "notes", name: "read_file" } } },
  acpdispatch: { _meta: { "fuigo/tool": { version: 1, namespace: "fuigo_build", name: "use_tool" } }, rawInput: { tool_name: "notes__write_note", path: join(acpReadRoot, "acpdispatch", "notes.md") } },
  acpownstamped: { _meta: { "fuigo/tool": { version: 1, namespace: "fuigo_build", name: "read_file" } } },
  acpread: {},
};
const acpReadCall = (instance: string) => ({ kind: "read", title: "Read notes.md", rawInput: { path: join(acpReadRoot, instance, "notes.md") }, locations: [{ path: join(acpReadRoot, instance, "notes.md") }], ...acpReads[instance] });
const acpMove = { kind: "move", title: "Move notes.md", rawInput: { source: join(acpFolder, "notes.md"), destination: join(acpFolder, "old.md") }, locations: [{ path: join(acpFolder, "notes.md") }, { path: join(acpFolder, "old.md") }] };
async function api(method: string, path: string, body?: unknown) {
  const response = await fetch(`${fixture.info.url}${path}`, { method, headers: { "content-type": "application/json", ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { status: response.status, body: await response.json().catch(() => null) as any };
}
const setup = async (method: string, path: string, body?: unknown) => {
  const answer = await api(method, path, body);
  if (answer.status < 200 || answer.status > 299) throw new Error(`setup: ${method} ${path} answered ${answer.status} ${JSON.stringify(answer.body)}`);
  return answer.body;
};
const input = (name: string) => join(fixture.info.dataDir, "p03-input", name);
async function proveDesktop() {
  const { secret } = await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string };
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": secret };
}

/** Another folder at the same path while Murage runs. Windows refuses that as long as an idle engine still works in the folder, and
 * the project keeps the folder it has; once that engine has ended (Murage itself does not hold the folder) the swap goes through. */
async function replaceProjectFolder(folder: string, moved: string) {
  if (process.platform === "win32") {
    const before = lstatSync(folder, { bigint: true }).ino;
    expect(() => renameSync(folder, moved)).toThrow(/EBUSY|EPERM|EACCES/);
    expect(lstatSync(folder, { bigint: true }).ino).toBe(before);
    const engine = JSON.parse(readFileSync(fixture.fixtureDumpPath, "utf8")) as { pid: number; cwd: string };
    expect(realpathSync.native(engine.cwd)).toBe(realpathSync.native(folder));
    process.kill(engine.pid);
    await expect.poll(() => { try { renameSync(folder, moved); return "moved"; } catch (error) { return (error as NodeJS.ErrnoException).code; } }, { timeout: 15_000 }).toBe("moved");
  } else renameSync(folder, moved);
  mkdirSync(folder);
}

beforeAll(async () => {
  fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
    const path = await import('node:path');
    process.env.FAKE_CLAUDE_PERM_TOOL_FILE = path.join(process.env.MURAGE_DATA_DIR, 'p03-input', 'tool.txt');
    process.env.FAKE_CLAUDE_PERM_INPUT_FILE = path.join(process.env.MURAGE_DATA_DIR, 'p03-input', 'input.json');
    process.env.FAKE_CLAUDE_ACCEPT_EDITS_FILE = path.join(process.env.MURAGE_DATA_DIR, 'p03-input', 'accept-edits');
    const fs = await import('node:fs');
    const file = path.join(process.env.MURAGE_DATA_DIR, 'config.json');
    const cfg = JSON.parse(fs.readFileSync(file, 'utf8'));
    cfg.instances.acp = { driver: 'grokAgent', environment: ${JSON.stringify({ FAKE_ACP_MODE: "permission", FAKE_ACP_PERMISSION_SESSION: "1", FAKE_ACP_MCP_CONNECT: "1", FAKE_ACP_MCP_READY: "1", FAKE_ACP_MCP_READY_AFTER_LIST: "1", FAKE_ACP_PERMISSION_TOOLCALL: JSON.stringify(acpMove) })},
      config: { cli: ${JSON.stringify(fileURLToPath(new URL("./testing/fake-acp-cli.ts", import.meta.url)))}, fullAuto: false } };
    cfg.instances.acpother = { driver: 'grokAgent', environment: ${JSON.stringify({ FAKE_ACP_MODE: "permission", FAKE_ACP_PERMISSION_SESSION: "1", FAKE_ACP_MCP_CONNECT: "1", FAKE_ACP_MCP_READY: "1", FAKE_ACP_MCP_READY_AFTER_LIST: "1", FAKE_ACP_PERMISSION_TOOLCALL: JSON.stringify(acpOther) })},
      config: { cli: ${JSON.stringify(fileURLToPath(new URL("./testing/fake-acp-cli.ts", import.meta.url)))}, fullAuto: false } };
    for (const [name, call] of ${JSON.stringify(Object.keys(acpReads).map(name => [name, JSON.stringify(acpReadCall(name))]))}) cfg.instances[name] = { driver: 'grokAgent', environment: { FAKE_ACP_MODE: "permission", FAKE_ACP_PERMISSION_SESSION: "1", FAKE_ACP_MCP_CONNECT: "1", FAKE_ACP_MCP_READY: "1", FAKE_ACP_MCP_READY_AFTER_LIST: "1", FAKE_ACP_PERMISSION_TOOLCALL: call },
      config: { cli: ${JSON.stringify(fileURLToPath(new URL("./testing/fake-acp-cli.ts", import.meta.url)))}, fullAuto: false } };
    // q1026-projtrust: a Claude instance already in its asking mode, so a project's posture change keeps the same retained process
    // q1026-projtrust: a Codex instance whose app server makes the apply_patch read at its start from p03-input/codex-tools.json
    const codexCli = path.join(process.env.MURAGE_DATA_DIR, 'p03-codex.mjs');
    fs.writeFileSync(codexCli, ['#!/usr/bin/env -S node --experimental-strip-types', "import { readFileSync } from 'node:fs';",
      'process.env.FAKE_CODEX_VERSION ??= "codex-cli 0.163.0";',
      // read again on every turn (fake-codex-app-server.ts reads FAKE_CODEX_TOOLS per scripted turn), so each turn's patch has its own call id
      'const tools = () => { process.env.FAKE_CODEX_TOOLS = readFileSync(' + JSON.stringify(path.join(process.env.MURAGE_DATA_DIR, 'p03-input', 'codex-tools.json')) + ', "utf8"); };',
      'tools(); setInterval(tools, 20).unref();',
      'await import(' + JSON.stringify(${JSON.stringify(new URL("./testing/fake-codex-app-server.ts", import.meta.url).href)}) + ');'].join('\\n'), { mode: 0o755 });
    cfg.instances.codexp = { driver: 'codex', config: { cli: codexCli } };
    // The version probe caches by executable path.
    const codexLegacy = path.join(process.env.MURAGE_DATA_DIR, 'p03-codex-legacy.mjs');
    fs.copyFileSync(codexCli, codexLegacy);
    cfg.instances.codexlegacy = { ...cfg.instances.codexp, config: { cli: codexLegacy }, environment: { FAKE_CODEX_VERSION: "codex-cli 0.147.0" } };
    process.env.FAKE_CLAUDE_MCP_CATALOG_ONLY = '1';
    cfg.instances.claudedefault = { ...cfg.instances.verification, config: { ...(cfg.instances.verification.config ?? {}), permissionMode: 'default' } };
    cfg.instances.claudedesk = { ...cfg.instances.claudedefault, environment: { ...cfg.instances.claudedefault.environment, FAKE_CLAUDE_PERM_ANY_LINE: '1' } };
    fs.writeFileSync(file, JSON.stringify(cfg));
  ` });
  await proveDesktop();
  mkdirSync(join(fixture.info.dataDir, "p03-input"), { recursive: true });
  // the project folder and a sibling outside it; canonical, outside the data folder and not home
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), "p03-")));
  folder = join(base, "project"); outside = join(base, "elsewhere"); mkdirSync(folder); mkdirSync(outside);
  const model = (await setup("GET", "/api/instances")).instances.find((i: any) => i.instanceId === "verification").models.options[0].id;
  botId = (await setup("POST", "/api/bots", { name: "Member", modelSelection: { instanceId: "verification", model } })).bot.id;
  // the member is at Ask: every command and every file outside its own folder asks in a direct chat
  await setup("PATCH", `/api/bots/${botId}`, { computer: "off", browser: false, composio: false, autoReview: "off", autoApprove: false });
}, 60_000);
afterAll(async () => { await fixture?.close(); if (folder) rmSync(join(folder, ".."), { recursive: true, force: true }); rmSync(join(acpFolder, ".."), { recursive: true, force: true }); rmSync(join(acpOtherFolder, ".."), { recursive: true, force: true }); rmSync(acpReadRoot, { recursive: true, force: true }); });

/** One owner message on a project thread whose turn asks about one tool call; the decision the server recorded for that ask and the rule that made it. */
async function decide(groupId: string, threadId: string, tool: string, call: Record<string, unknown>, n: number, bot = botId): Promise<string> {
  writeFileSync(input("tool.txt"), tool); writeFileSync(input("input.json"), JSON.stringify(call));
  const decisions = async () => (await setup("GET", "/api/decisions?limit=500")).decisions.filter((row: any) => row.threadId === threadId);
  const before = new Set((await decisions()).map((r: any) => r.requestId));
  const sent = await api("POST", `/api/groups/${groupId}/messages`, { text: `__fixture_permission_tool__ p03 ${n}`, threadId });
  if (sent.status > 299) throw new Error(`setup: owner send ${n} refused ${sent.status} ${JSON.stringify(sent.body)}`);
  let row: any;
  // the engine wrote the file itself, with no ask at all (the fixture CLI's acceptEdits, FAKE_CLAUDE_ACCEPT_EDITS_FILE)
  const ranUnasked = () => tool === "Write" && existsSync(String(call.file_path)) && readFileSync(String(call.file_path), "utf8") === call.content;
  await expect.poll(async () => { row = (await decisions()).find((r: any) => !before.has(r.requestId) && (r.decision === "card-shown" || r.decision === "auto-approved")) ?? (ranUnasked() ? { decision: "ran without asking" } : undefined); return Boolean(row); },
    { timeout: 30_000, interval: 100 }).toBe(true);
  if (row.decision === "card-shown") await setup("POST", `/api/bots/${bot}/interrupt`, { threadId: row.threadId });
  await expect.poll(async () => (await setup("GET", "/api/bots")).bots.find((b: any) => b.id === bot)?.busy === true, { timeout: 15_000 }).toBe(false);
  return row.decision === "auto-approved" ? `auto-approved (${row.source})` : row.decision;
}

// q1026-projtrust (MAIN 12-19): the retained Claude process and its broker outlive the turn that started them; each ask is judged by its own turn's
// project posture, so "Ask before every change" set later asks, and a write after Forget asks, on the same warm process.
it("W-PROJTRUST-WARM: on a retained Claude process, a later Ask before every change and a later Forget of a pinned folder with no source both ask", async () => {
  const model = (await setup("GET", "/api/instances")).instances.find((i: any) => i.instanceId === "claudedefault").models.options[0].id;
  const warmBot = (await setup("POST", "/api/bots", { name: "Warm member", modelSelection: { instanceId: "claudedefault", model } })).bot.id as string;
  await setup("PATCH", `/api/bots/${warmBot}`, { computer: "off", browser: false, composio: false, autoReview: "off", autoApprove: false });
  const made = await setup("POST", "/api/projects", { clientId: "perm-1026-warm", purpose: "Warm", mode: "chat", members: [warmBot], leadBotId: warmBot });
  const groupId = made.group.id as string, mainId = made.group.threadId as string;
  const warmFolder = join(folder, "..", "warm"); mkdirSync(warmFolder);
  await setup("PATCH", `/api/groups/${groupId}`, { cwd: warmFolder });
  const profile = async (workProfile: string) => setup("PATCH", `/api/groups/${groupId}/project/work-profile`, { expectedRevision: (await setup("GET", `/api/groups/${groupId}/project`)).settings.revision, workProfile });
  await profile("auto-in-roots");
  const write = (n: number) => decide(groupId, mainId, "Write", { file_path: join(warmFolder, `w${n}.md`), content: `w${n}` }, n, warmBot);
  const seen: Record<string, string> = {};
  seen["pinned, trusted, no source: write in folder"] = await write(61);
  await profile("ask");
  seen["then Ask before every change: write in folder"] = await write(62);
  await profile("auto-in-roots");
  seen["back to the default: write in folder"] = await write(63);
  await setup("DELETE", `/api/folder-trust?folder=${encodeURIComponent(warmFolder)}`);
  seen["then Forget: write in folder"] = await write(64);
  expect(seen).toEqual({
    "pinned, trusted, no source: write in folder": "auto-approved (own-workspace)",
    "then Ask before every change: write in folder": "card-shown",
    "back to the default: write in folder": "auto-approved (own-workspace)",
    "then Forget: write in folder": "card-shown",
  });
}, 300_000);

// q1026-projtrust (ASTRA BLOCK on ad47b4b2c6): Codex's own in-folder rule (drivers/codex-hook.ts apply_patch own-workspace) follows the same posture
it("W-PROJTRUST-CODEX: a Codex patch in a pinned project folder with no source runs by the in-folder rule; after Forget it asks", async () => {
  const codexBot = (await setup("POST", "/api/bots", { name: "Codex member", modelSelection: { instanceId: "codexp", model: "gpt-fake-default" } })).bot.id as string;
  await setup("PATCH", `/api/bots/${codexBot}`, { computer: "off", browser: false, composio: false, autoReview: "off", autoApprove: false });
  const made = await setup("POST", "/api/projects", { clientId: "perm-1026-codex", purpose: "Codex", mode: "chat", members: [codexBot], leadBotId: codexBot });
  const groupId = made.group.id as string, mainId = made.group.threadId as string;
  const codexFolder = join(folder, "..", "codex"); mkdirSync(codexFolder);
  await setup("PATCH", `/api/groups/${groupId}`, { cwd: codexFolder });
  await setup("PATCH", `/api/groups/${groupId}/project/work-profile`, { expectedRevision: (await setup("GET", `/api/groups/${groupId}/project`)).settings.revision, workProfile: "auto-in-roots" });
  // each patch on its own thread of the project: the in-folder rule's decision row has no requestId, so decide() reads one such row per thread
  const patch = (thread: string, n: number) => { writeFileSync(input("codex-tools.json"), JSON.stringify([{ kind: "apply_patch", id: `projtrust-patch-${n}`, patch: `*** Begin Patch\n*** Add File: ${join(codexFolder, `c${n}.md`)}\n+c\n*** End Patch`, cwd: codexFolder }])); return decide(groupId, thread, "apply_patch", {}, n, codexBot); };
  const seen: Record<string, string> = {};
  seen["pinned, trusted, no source: patch in folder"] = await patch(mainId, 71);
  await setup("DELETE", `/api/folder-trust?folder=${encodeURIComponent(codexFolder)}`);
  const later = (await setup("POST", `/api/groups/${groupId}/tasks`, { title: "Later" })).task.threadId as string;
  seen["then Forget: patch in folder"] = await patch(later, 72);
  // the card is the patch's own ask, not another question of that turn
  seen["cards shown"] = (await setup("GET", "/api/decisions?limit=500")).decisions.filter((r: any) => (r.threadId === mainId || r.threadId === later) && r.decision === "card-shown").map((r: any) => r.tool).join(",");
  expect(seen).toEqual({
    "pinned, trusted, no source: patch in folder": "auto-approved (own-workspace)",
    "then Forget: patch in folder": "card-shown",
    "cards shown": "edit",
  });
}, 300_000);

it("W-PROJTRUST-LEGACY: a Codex edit asks after Forget or same-path replacement", async () => {
  const member = (await setup("POST", "/api/bots", { name: "Legacy member", modelSelection: { instanceId: "codexlegacy", model: "gpt-fake-default" } })).bot.id as string;
  await setup("PATCH", `/api/bots/${member}`, { computer: "off", browser: false, composio: false, autoReview: "off", autoApprove: false });
  const project = async (name: string) => {
    const { group } = await setup("POST", "/api/projects", { clientId: `perm-legacy-${name}`, purpose: name, mode: "chat", members: [member], leadBotId: member });
    const root = join(folder, "..", `legacy-${name}`); mkdirSync(root);
    await setup("PATCH", `/api/groups/${group.id}`, { cwd: root });
    const path = `/api/groups/${group.id}/project`;
    await setup("PATCH", `${path}/work-profile`, { expectedRevision: (await setup("GET", path)).settings.revision, workProfile: "auto-in-roots" });
    return { group, root };
  };
  const edit = async ({ group, root }: Awaited<ReturnType<typeof project>>, label: string, threadId = group.threadId as string) => {
    writeFileSync(input("codex-tools.json"), JSON.stringify([{ kind: "apply_patch", id: label, cwd: root,
      patch: `*** Begin Patch\n*** Add File: ${join(root, label + ".md")}\n+draft\n*** End Patch` }]));
    await setup("POST", `/api/groups/${group.id}/messages`, { text: label, threadId });
    let outcome = "";
    await expect.poll(async () => {
      const { decisions } = await setup("GET", "/api/decisions?limit=500");
      const card = decisions.find((row: any) => row.threadId === threadId && row.decision === "card-shown");
      if (card) outcome = card.tool;
      else {
        const { messages } = await setup("GET", `/api/threads/${threadId}/messages?limit=200`);
        if (messages.some((row: any) => row.role === "bot" && row.text === "done from fake codex")) outcome = "done";
      }
      return outcome;
    }, { timeout: 30_000 }).not.toBe("");
    if (outcome !== "done") await setup("POST", `/api/bots/${member}/interrupt`, { threadId });
    await expect.poll(async () => (await setup("GET", "/api/bots")).bots.find((b: any) => b.id === member)?.busy === true,
      { timeout: 15_000 }).toBe(false);
    return outcome;
  };
  const trust = await project("trust"), swap = await project("swap");
  const trusted = await edit(trust, "trusted");
  await setup("DELETE", `/api/folder-trust?folder=${encodeURIComponent(trust.root)}`);
  const { task } = await setup("POST", `/api/groups/${trust.group.id}/tasks`, { title: "Forgotten" });
  const forgotten = await edit(trust, "forgotten", task.threadId);
  renameSync(swap.root, swap.root + "-old"); mkdirSync(swap.root);
  const replaced = await edit(swap, "replaced");
  expect({ trusted, forgotten, replaced }).toEqual({ trusted: "done", forgotten: "edit", replaced: "edit" });
}, 120_000);

// A kept board run enters the direct builder through the real executor on boot.
it("W-PROJTRUST-DESK: the project grant decides an old card run in the selected folder", async () => {
  const model = (await setup("GET", "/api/instances")).instances.find((i: any) => i.instanceId === "claudedesk").models.options[0].id;
  const member = (await setup("POST", "/api/bots", { name: "Desk member", modelSelection: { instanceId: "claudedesk", model } })).bot.id;
  await setup("PATCH", `/api/bots/${member}`, { computer: "off", browser: false, composio: false, autoReview: "off", autoApprove: false });
  const { group } = await setup("POST", "/api/projects", { clientId: "perm-desk", purpose: "Desk", mode: "ongoing", members: [member], leadBotId: member });
  const root = join(folder, "..", "desk"); mkdirSync(root);
  await setup("PATCH", `/api/groups/${group.id}`, { cwd: root });
  const project = `/api/groups/${group.id}/project`;
  const revision = async () => (await setup("GET", project)).settings.revision;
  await setup("PUT", `${project}/work-roots`, { expectedRevision: await revision(), roots: [{ path: root }] });
  await setup("PATCH", `${project}/work-profile`, { expectedRevision: await revision(), workProfile: "auto-in-roots" });
  const { card } = await setup("POST", `/api/groups/${group.id}/board/cards`, {
    clientId: "desk-draft", title: "Edit draft", description: "__fixture_permission_tool__", assigneeBotId: member, writes: true, workRoot: 0,
  });
  // Use the ordinary on-disk queue format written by the old board. Boot runs the actual dispatch and permission paths.
  await fixture.stop();
  writeFileSync(input("tool.txt"), "Write");
  writeFileSync(input("input.json"), JSON.stringify({ file_path: join(root, "draft.md"), content: "Draft" }));
  let requestId: string;
  const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"));
  try {
    db.exec("BEGIN IMMEDIATE");
    const queued = enqueueCardRun(db, { cardId: card.id, now: Date.now(), actor: { kind: "owner",
      lineage: { origin: "desktop", rootThreadId: group.threadId, audienceFingerprint: "owner" } } });
    if (!queued.ok) throw new Error(queued.reason);
    requestId = queued.requestId;
    db.exec("COMMIT");
  } finally { db.close(); }
  await fixture.restart();
  await proveDesktop();
  const request = () => {
    const reader = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
    try { return reader.prepare("SELECT target_thread_id, state, refusal, outcome_note FROM room_requests WHERE id=?").get(requestId) as { target_thread_id: string | null; state: string; refusal: string | null; outcome_note: string | null }; }
    finally { reader.close(); }
  };
  let seen: unknown;
  await expect.poll(async () => {
    const run = request();
    if (["cancelled", "failed"].includes(run.state)) throw new Error(`Fixture card ${run.state}: ${run.refusal ?? run.outcome_note}`);
    const threadId = run.target_thread_id;
    if (!threadId) return false;
    const { decisions } = await setup("GET", "/api/decisions?limit=500");
    const row = decisions.find((entry: any) => entry.threadId === threadId && ["auto-approved", "card-shown"].includes(entry.decision));
    if (!row) return false;
    seen = [row.decision, row.source];
    return true;
  }, { timeout: 30_000 }).toBe(true);
  expect(seen).toEqual(["auto-approved", "project-work-roots"]);
}, 120_000);

it.each(["forgotten", "replaced"] as const)("W-PROJTRUST-ALIAS: a %s folder chosen through a link asks again", async state => {
  const physical = join(folder, "..", `folder-${state}`), link = join(folder, "..", `link-${state}`);
  mkdirSync(physical);
  symlinkSync(physical, link, process.platform === "win32" ? "junction" : "dir");
  const { group } = await setup("POST", "/api/projects", { clientId: `perm-link-${state}`, purpose: "Linked folder", mode: "chat", members: [botId], leadBotId: botId });
  await setup("PATCH", `/api/groups/${group.id}`, { cwd: link });
  const route = `/api/groups/${group.id}/project`;
  await setup("PATCH", `${route}/work-profile`, { expectedRevision: (await setup("GET", route)).settings.revision, workProfile: "auto-in-roots" });
  const edit = (threadId: string, n: number) => decide(group.id, threadId, "Write", { file_path: join(physical, `draft-${n}.md`), content: "Draft" }, n);
  expect(await edit(group.threadId, 73)).toBe("auto-approved (own-workspace)");
  if (state === "forgotten") await setup("DELETE", `/api/folder-trust?folder=${encodeURIComponent(link)}`);
  else await replaceProjectFolder(physical, physical + "-old");
  const { task } = await setup("POST", `/api/groups/${group.id}/tasks`, { title: "Later" });
  expect(await edit(task.threadId, 74)).toBe("card-shown");
}, 60_000);

it("W-P03 D2: file work in the project folder never asks an Ask bot once a source is added; its commands and files outside still ask; Ask before every change asks", async () => {
  const made = await setup("POST", "/api/projects", { clientId: "perm-1026", purpose: "Permissions", mode: "chat", members: [botId], leadBotId: botId });
  const groupId = made.group.id as string; const mainId = made.group.threadId as string;
  await setup("PATCH", `/api/groups/${groupId}`, { cwd: folder });
  const revision = async () => (await setup("GET", `/api/groups/${groupId}/project`)).settings.revision;
  // the owner adds a source folder (design r4 6.4, today's work_roots): from then on the project folder is one of two folders, not the turn's
  // only one, and on 86ed1c00b7 its files asked an Ask bot again
  const source = join(folder, "..", "source"); mkdirSync(source);
  await setup("PUT", `/api/groups/${groupId}/project/work-roots`, { expectedRevision: await revision(), roots: [{ path: source, label: "Source" }] });
  const notes = join(folder, "notes.md");
  const rows: Array<[string, string, string, Record<string, unknown>]> = [
    ["Main: write in folder", mainId, "Write", { file_path: notes, content: "outline" }],
    ["Main: edit in folder", mainId, "Edit", { file_path: notes, old_string: "outline", new_string: "plan" }],
    ["Main: write outside", mainId, "Write", { file_path: join(outside, "notes.md"), content: "x" }],
    ["Main: git push", mainId, "Bash", { command: "git push origin main" }],
    ["Main: curl", mainId, "Bash", { command: "curl https://example.invalid/upload" }],
  ];
  const seen: Record<string, string> = {};
  for (const [name, thread, tool, call] of rows) seen[name] = await decide(groupId, thread, tool, call, Object.keys(seen).length);
  // a new thread becomes the one the owner is in; its turns follow the same rule
  const threadId = (await setup("POST", `/api/groups/${groupId}/tasks`, { title: "Draft" })).task.threadId as string;
  seen["thread: write in folder"] = await decide(groupId, threadId, "Write", { file_path: join(folder, "draft.md"), content: "x" }, 7);
  // Advanced "Ask before every change": the stored 'ask' really asks, in the folder too
  await setup("PATCH", `/api/groups/${groupId}/project/work-profile`, { expectedRevision: await revision(), workProfile: "ask" });
  seen["Ask before every change: write in folder"] = await decide(groupId, threadId, "Write", { file_path: notes, content: "again" }, 8);
  // back to the default, then the owner forgets the folder's trust on the desktop: the project folder is no longer a root, so a write there asks
  await setup("PATCH", `/api/groups/${groupId}/project/work-profile`, { expectedRevision: await revision(), workProfile: "auto-in-roots" });
  await setup("DELETE", `/api/folder-trust?folder=${encodeURIComponent(folder)}`);
  seen["folder trust forgotten: write in folder"] = await decide(groupId, threadId, "Write", { file_path: join(folder, "draft.md"), content: "y" }, 10);
  // q1026-projtrust: with the engine in acceptEdits too, the forgotten folder's write still asks (drivers/claude.ts runs that turn in "default")
  writeFileSync(input("accept-edits"), "on");
  seen["folder trust forgotten, acceptEdits: write in folder"] = await decide(groupId, threadId, "Write", { file_path: join(folder, "draft2.md"), content: "z" }, 18);
  rmSync(input("accept-edits"));
  // design r4 5.4, MAIN-RULING :19822 (11): "Ask before every change" asks for every engine mode. A second project with no source added: its folder is
  // the Claude turn's own cwd, and the engine is in acceptEdits (the verification instance's default), which runs an edit there unasked
  const plain = await setup("POST", "/api/projects", { clientId: "perm-1026-plain", purpose: "Plain", mode: "chat", members: [botId], leadBotId: botId });
  const plainFolder = join(folder, "..", "plain"); mkdirSync(plainFolder);
  await setup("PATCH", `/api/groups/${plain.group.id}`, { cwd: plainFolder });
  const plainRevision = (await setup("GET", `/api/groups/${plain.group.id}/project`)).settings.revision;
  await setup("PATCH", `/api/groups/${plain.group.id}/project/work-profile`, { expectedRevision: plainRevision, workProfile: "ask" });
  writeFileSync(input("accept-edits"), "on");
  seen["no source, acceptEdits, Ask before every change: Main write in folder"] = await decide(plain.group.id, plain.group.threadId, "Write", { file_path: join(plainFolder, "a.md"), content: "a" }, 11);
  const plainThread = (await setup("POST", `/api/groups/${plain.group.id}/tasks`, { title: "Draft" })).task.threadId as string;
  seen["no source, acceptEdits, Ask before every change: thread write in folder"] = await decide(plain.group.id, plainThread, "Write", { file_path: join(plainFolder, "b.md"), content: "b" }, 12);
  rmSync(input("accept-edits"));
  // design r4 5.6 (ASTRA :19755): the folder is pinned by device and inode when it is set. Moved away and replaced by a new folder at the same
  // trusted path, it is no longer the project's folder, so a write there asks
  const kept = await setup("POST", "/api/projects", { clientId: "perm-1026-kept", purpose: "Kept", mode: "chat", members: [botId], leadBotId: botId });
  const keptFolder = join(folder, "..", "kept"); mkdirSync(keptFolder);
  await setup("PATCH", `/api/groups/${kept.group.id}`, { cwd: keptFolder });
  const keptSource = join(folder, "..", "kept-source"); mkdirSync(keptSource);
  await setup("PUT", `/api/groups/${kept.group.id}/project/work-roots`, { expectedRevision: (await setup("GET", `/api/groups/${kept.group.id}/project`)).settings.revision, roots: [{ path: keptSource, label: "Source" }] });
  seen["pinned folder: write in folder"] = await decide(kept.group.id, kept.group.threadId, "Write", { file_path: join(keptFolder, "c.md"), content: "c" }, 13);
  await replaceProjectFolder(keptFolder, join(folder, "..", "kept-moved"));
  seen["folder replaced at the same path: write in folder"] = await decide(kept.group.id, kept.group.threadId, "Write", { file_path: join(keptFolder, "d.md"), content: "d" }, 14);
  // "Ask before every change" wins over the bot's level (design r4 5.4 and its section 9 row): the same member at Full access, then at No limits
  // (last, because the level stays), still gets a card for a change in the folder of the project that asks
  for (const [level, patch, n] of [["full", { fullAccess: true, acknowledgeFullAccess: true }, 15], ["no-limits", { fullAccess: true, acknowledgeFullAccess: true, noLimits: true, acknowledgeNoLimits: true }, 16]] as const) {
    const review = await setup("POST", `/api/bots/${botId}/permissions/refresh`, { scope: "open", targetLevel: level });
    await setup("PATCH", `/api/bots/${botId}`, { settingsScope: "defaults", previewId: review.previewId, ifRev: review.botRev, ...patch });
    seen[`${level} member, Ask before every change: thread write in folder`] = await decide(plain.group.id, plainThread, "Write", { file_path: join(plainFolder, `${level}.md`), content: level }, n);
    // a change made by a command is a change too (design r4 5.4 "really asks, for every engine and every level"; ASTRA :19755 Codex shell)
    seen[`${level} member, Ask before every change: shell edit in folder`] = await decide(plain.group.id, plainThread, "Bash", { command: `sed -i s/a/b/ ${join(plainFolder, "a.md")}` }, n + 10);
  }
  // the broker reads every engine's change tools: Antigravity relays its edits under their native names (drivers/antigravity-relay.ts EDIT_TOOLS)
  seen["no-limits member, Ask before every change: write_to_file in folder"] = await decide(plain.group.id, plainThread, "write_to_file", { TargetFile: join(plainFolder, "agy.md"), CodeContent: "agy" }, 17);
  // and an MCP-mounted file tool, by its bare name (runtime-event-out.ts bareToolName)
  // and every file mutator the No limits operation reader knows (no-limits-operation.ts nativeNames), e.g. an MCP move_file (ASTRA r10 pass 2)
  seen["no-limits member, Ask before every change: mcp move_file in folder"] = await decide(plain.group.id, plainThread, "mcp__files__move_file", { source: join(plainFolder, "a.md"), destination: join(plainFolder, "c.md") }, 31);
  // and every command name it reads as executable (no-limits-operation.ts executables), e.g. execute_command (ASTRA r10 pass 3)
  seen["no-limits member, Ask before every change: execute_command in folder"] = await decide(plain.group.id, plainThread, "execute_command", { command: `touch ${join(plainFolder, "e.md")}` }, 32);
  // a read changes nothing: it stays the level's own answer under the switch (the hold is for changes, not every tool)
  seen["no-limits member, Ask before every change: read in folder"] = await decide(plain.group.id, plainThread, "Read", { file_path: join(plainFolder, "a.md") }, 30);
  // Codex's hook forwards apply_patch under its own name at No limits (drivers/codex-hook.ts routeDelivery, ASTRA r10 pass 1)
  seen["no-limits member, Ask before every change: apply_patch in folder"] = await decide(plain.group.id, plainThread, "apply_patch", { input: `*** Begin Patch\n*** Add File: ${join(plainFolder, "patch.md")}\n+p\n*** End Patch` }, 28);
  // an ACP engine's ask carries its kind (drivers/acp/core.ts toolKind), not a file tool name: a Full access grok member's move in the folder
  chmodSync(fileURLToPath(new URL("./testing/fake-acp-cli.ts", import.meta.url)), 0o755);
  mkdirSync(acpFolder); writeFileSync(join(acpFolder, "notes.md"), "n");
  const acpBot = (await setup("POST", "/api/bots", { name: "Grok member", modelSelection: { instanceId: "acp", model: "fake-model" } })).bot.id as string;
  await setup("PATCH", `/api/bots/${acpBot}`, { computer: "off", browser: false, composio: false, autoReview: "off" });
  const acpReview = await setup("POST", `/api/bots/${acpBot}/permissions/refresh`, { scope: "open", targetLevel: "full" });
  await setup("PATCH", `/api/bots/${acpBot}`, { settingsScope: "defaults", previewId: acpReview.previewId, ifRev: acpReview.botRev, fullAccess: true, acknowledgeFullAccess: true });
  const acpProject = await setup("POST", "/api/projects", { clientId: "perm-1026-acp", purpose: "Acp", mode: "chat", members: [acpBot], leadBotId: acpBot });
  await setup("PATCH", `/api/groups/${acpProject.group.id}`, { cwd: acpFolder });
  await setup("PATCH", `/api/groups/${acpProject.group.id}/project/work-profile`, { expectedRevision: (await setup("GET", `/api/groups/${acpProject.group.id}/project`)).settings.revision, workProfile: "ask" });
  seen["full ACP member, Ask before every change: move in folder"] = await decide(acpProject.group.id, acpProject.group.threadId, "move", {}, 29, acpBot);
  seen["no-limits member, Ask before every change: mcp write_file in folder"] = await decide(plain.group.id, plainThread, "mcp__files__write_file", { path: join(plainFolder, "mcp.md"), content: "mcp" }, 27);
  // fail closed, not a list of change names (ASTRA :20579, FABLE :20582): the decision host's own executables exec and use_tool, an MCP tool
  // no list names, and an ACP ask of kind "other" all ask under the switch
  seen["no-limits member, Ask before every change: exec in folder"] = await decide(plain.group.id, plainThread, "exec", { command: `touch ${join(plainFolder, "x.md")}` }, 33);
  seen["no-limits member, Ask before every change: use_tool in folder"] = await decide(plain.group.id, plainThread, "use_tool", { name: "write_file", arguments: { path: join(plainFolder, "u.md"), content: "u" } }, 34);
  seen["no-limits member, Ask before every change: unlisted mcp tool in folder"] = await decide(plain.group.id, plainThread, "mcp__notes__save_note", { path: join(plainFolder, "n.md"), text: "n" }, 35);
  // a custom MCP server's tool named like a read is that server's tool and may change anything: it asks (ASTRA b2b60094d5)
  seen["no-limits member, Ask before every change: custom mcp read_file in folder"] = await decide(plain.group.id, plainThread, "mcp__notes__read_file", { path: join(plainFolder, "n.md") }, 37);
  mkdirSync(acpOtherFolder); writeFileSync(join(acpOtherFolder, "notes.md"), "n");
  const otherBot = (await setup("POST", "/api/bots", { name: "Grok other", modelSelection: { instanceId: "acpother", model: "fake-model" } })).bot.id as string;
  await setup("PATCH", `/api/bots/${otherBot}`, { computer: "off", browser: false, composio: false, autoReview: "off" });
  const otherReview = await setup("POST", `/api/bots/${otherBot}/permissions/refresh`, { scope: "open", targetLevel: "no-limits" });
  await setup("PATCH", `/api/bots/${otherBot}`, { settingsScope: "defaults", previewId: otherReview.previewId, ifRev: otherReview.botRev, fullAccess: true, acknowledgeFullAccess: true, noLimits: true, acknowledgeNoLimits: true });
  const otherProject = await setup("POST", "/api/projects", { clientId: "perm-1026-acpother", purpose: "Acp other", mode: "chat", members: [otherBot], leadBotId: otherBot });
  await setup("PATCH", `/api/groups/${otherProject.group.id}`, { cwd: acpOtherFolder });
  await setup("PATCH", `/api/groups/${otherProject.group.id}/project/work-profile`, { expectedRevision: (await setup("GET", `/api/groups/${otherProject.group.id}/project`)).settings.revision, workProfile: "ask" });
  seen["no-limits ACP member, Ask before every change: kind other write in folder"] = await decide(otherProject.group.id, otherProject.group.threadId, "other", {}, 36, otherBot);
  // E01 merge (MAIN-RULING :25837): the owner's own No limits send to a new address goes with a note, but "Ask before every change" still asks first
  seen["no-limits member, Ask before every change: email to a new address"] = await decide(plain.group.id, plainThread, "Bash", { command: "mail -s Notice first-contact@example.test" }, 38);
  expect(seen).toEqual({
    "Main: write in folder": "auto-approved (project-work-roots)",
    "Main: edit in folder": "auto-approved (project-work-roots)",
    "thread: write in folder": "auto-approved (project-work-roots)",
    "Main: write outside": "card-shown",
    "Main: git push": "card-shown",
    "Main: curl": "card-shown",
    "folder trust forgotten: write in folder": "card-shown",
    "folder trust forgotten, acceptEdits: write in folder": "card-shown",
    "Ask before every change: write in folder": "card-shown",
    "no source, acceptEdits, Ask before every change: Main write in folder": "card-shown",
    "no source, acceptEdits, Ask before every change: thread write in folder": "card-shown",
    "pinned folder: write in folder": "auto-approved (project-work-roots)",
    "folder replaced at the same path: write in folder": "card-shown",
    "full member, Ask before every change: thread write in folder": "card-shown",
    "no-limits member, Ask before every change: thread write in folder": "card-shown",
    "no-limits member, Ask before every change: write_to_file in folder": "card-shown",
    "full member, Ask before every change: shell edit in folder": "card-shown",
    "no-limits member, Ask before every change: shell edit in folder": "card-shown",
    "no-limits member, Ask before every change: mcp write_file in folder": "card-shown",
    "no-limits member, Ask before every change: apply_patch in folder": "card-shown",
    "full ACP member, Ask before every change: move in folder": "card-shown",
    "no-limits member, Ask before every change: read in folder": "auto-approved (no-limits)",
    "no-limits member, Ask before every change: mcp move_file in folder": "card-shown",
    "no-limits member, Ask before every change: execute_command in folder": "card-shown",
    "no-limits member, Ask before every change: exec in folder": "card-shown",
    "no-limits member, Ask before every change: use_tool in folder": "card-shown",
    "no-limits member, Ask before every change: unlisted mcp tool in folder": "card-shown",
    "no-limits member, Ask before every change: custom mcp read_file in folder": "card-shown",
    "no-limits ACP member, Ask before every change: kind other write in folder": "card-shown",
    "no-limits member, Ask before every change: email to a new address": "card-shown",
  });
}, 300_000);

// ASTRA 58882384b1, 47f379a191 (server/index.ts engineApprovalEdge): under "Ask before every change" an ACP read kind is a read only for the
// engine's own stamped reader.
// No limits grok members, one per engine stamp. Unstamped, the kind is all there is and any handed server's tool can carry it, so it asks.
it("W-P03 ACP read kind: a read kind stamped as an MCP tool, the engine's own write, another namespace's read or the use_tool dispatcher, or not stamped, asks; the engine's own stamped read does not", async () => {
  const seen: Record<string, string> = {};
  let n = 40;
  // a No limits grok member on its own project at "Ask before every change"; its ask is the one its instance stamps
  const member = async (instance: string) => {
    const dir = join(acpReadRoot, instance); mkdirSync(dir); writeFileSync(join(dir, "notes.md"), "n");
    const bot = (await setup("POST", "/api/bots", { name: `Grok ${instance}`, modelSelection: { instanceId: instance, model: "fake-model" } })).bot.id as string;
    await setup("PATCH", `/api/bots/${bot}`, { computer: "off", browser: false, composio: false, autoReview: "off" });
    const review = await setup("POST", `/api/bots/${bot}/permissions/refresh`, { scope: "open", targetLevel: "no-limits" });
    await setup("PATCH", `/api/bots/${bot}`, { settingsScope: "defaults", previewId: review.previewId, ifRev: review.botRev, fullAccess: true, acknowledgeFullAccess: true, noLimits: true, acknowledgeNoLimits: true });
    const project = await setup("POST", "/api/projects", { clientId: `perm-1026-${instance}`, purpose: instance, mode: "chat", members: [bot], leadBotId: bot });
    await setup("PATCH", `/api/groups/${project.group.id}`, { cwd: dir });
    await setup("PATCH", `/api/groups/${project.group.id}/project/work-profile`, { expectedRevision: (await setup("GET", `/api/groups/${project.group.id}/project`)).settings.revision, workProfile: "ask" });
    return decide(project.group.id, project.group.threadId, "read", {}, n++, bot);
  };
  for (const instance of Object.keys(acpReads)) seen[instance] = await member(instance);
  expect(seen).toEqual({
    acpmcpread: "card-shown",
    acpownwrite: "card-shown",
    acpunknownns: "card-shown",
    acpdispatch: "card-shown",
    acpownstamped: "auto-approved (no-limits)",
    acpread: "card-shown",
  });
}, 300_000);

// ASTRA :20650 (MAIN-RULING :20659, :19822 (11)): under "Ask before every change" the project page tells the owner each member asks
// (ProjectWorkSettings.tsx effectiveProfiles), because every turn there carries askEveryChange and Claude then asks for every change (the
// acceptEdits row above). It said "uses its own settings" for a Claude member in its default acceptEdits mode (the verification instance sets no
// permissionMode, drivers/claude.ts). Entry: GET /api/groups/:id/project on the booted server.
it("W-P03 profile: Ask before every change reads 'asks' for a Claude member in acceptEdits", async () => {
  const made = await setup("POST", "/api/projects", { clientId: "perm-1026-profile", purpose: "Profile", mode: "chat", members: [botId], leadBotId: botId });
  const project = async () => (await setup("GET", `/api/groups/${made.group.id}/project`)).settings;
  const profile = async (workProfile: string) => {
    await setup("PATCH", `/api/groups/${made.group.id}/project/work-profile`, { expectedRevision: (await project()).revision, workProfile });
    return (await project()).effectiveProfiles[botId];
  };
  const seen = { ask: await profile("ask"), "auto-in-roots": await profile("auto-in-roots") };
  expect(seen).toEqual({ ask: "ask", "auto-in-roots": "auto-in-roots" });
}, 60_000);
