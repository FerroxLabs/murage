// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The partition write gate's folder test on every platform's spelling. It was a
// `base + "/"` prefix test, which no Windows path ever matched, so a Full access
// bot's write into another team's folder was never refused there (CI 37733026826).
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { inside } from "./partition-files.ts";

describe("partition folder containment", () => {
  it("matches a Windows path inside its folder, ignoring case and either separator", () => {
    const base = "D:\\Work\\Temp\\d\\.murage\\workspaces";
    expect(inside(`${base}\\bot\\MEMORY.md`, base, "win32")).toBe(true);
    expect(inside("d:\\WORK\\temp\\d\\.murage\\workspaces\\bot", base, "win32")).toBe(true);
    expect(inside("D:/Work/Temp/d/.murage/workspaces/bot", base, "win32")).toBe(true);
    expect(inside(base, base, "win32")).toBe(true);
  });

  it("never treats a sibling whose name only starts the same as inside", () => {
    expect(inside("C:\\data\\workspaces-other\\x", "C:\\data\\workspaces", "win32")).toBe(false);
    expect(inside("/data/workspaces-other/x", "/data/workspaces", "linux")).toBe(false);
    expect(inside("/data/x", "/data/workspaces", "linux")).toBe(false);
  });

  it("keeps case on POSIX, where two spellings are two folders", () => {
    expect(inside("/data/Workspaces/bot", "/data/workspaces", "linux")).toBe(false);
    expect(inside("/data/workspaces/bot", "/data/workspaces", "darwin")).toBe(true);
  });
});

it.each([
  { branch: "base Full access", actor: "owner", level: "full" },
  { branch: "owner No limits", actor: "owner", level: "unlimited" },
  { branch: "unproven routine", actor: "unproven", level: "ask" },
])("R2.7 real permission event denies cross-partition writes ($branch)", async ({ actor, level }) => {
  const { launchVerificationServer } = await import("../scripts/control-murage.ts");
  const { raiseLevel } = await import("./testing/raise-level.ts");
  const fixture = await launchVerificationServer({}, undefined, { instrumentationSource: `
    import { join } from 'node:path';
    import { appendFileSync } from 'node:fs';
    import { pathToFileURL } from 'node:url';
    const { installDecisionObserver } = await import(pathToFileURL(join(process.cwd(), 'server/decision/api.ts')).href);
    const data = process.env.MURAGE_DATA_DIR;
    installDecisionObserver(event => {
      if (event.type === 'registered') appendFileSync(join(data, 'fixture-decision.jsonl'), JSON.stringify({ threadId: event.threadId, actor: event.actor, level: event.level }) + '\\n');
    });
    process.env.FAKE_CLAUDE_PERM_TOOL = 'Write';
    process.env.FAKE_CLAUDE_PERM_INPUT_FILE = join(data, 'fixture-permission.json');
    process.env.FAKE_CLAUDE_PERM_WRITE = '1';
    process.env.FAKE_CLAUDE_HOLD_MARKER = 'fixture hold before permission';
    process.env.FAKE_CLAUDE_HOLD_GATE = join(data, 'fixture-release');
    process.env.FAKE_CLAUDE_HOLD_SEEN = join(data, 'fixture-held');
  ` });
  try {
    let headers: Record<string, string> = {};
    const api = async (method: string, path: string, body?: unknown) => {
      const response = await fetch(fixture.info.url + path, { method, signal: AbortSignal.timeout(15000),
        headers: { ...headers, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
      return { status: response.status, body: await response.json() as any };
    };
    const ok = async (method: string, path: string, body?: unknown, status = 200) => {
      const result = await api(method, path, body);
      if (result.status !== status) throw new Error(`Fixture ${method} ${path} returned ${result.status}: ${JSON.stringify(result.body)}`);
      return result.body;
    };
    headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await ok("GET", "/api/desktop-secret")).secret };
    await ok("POST", "/api/memory/action", { action: "configure", mode: "off" });
    const instance = (await ok("GET", "/api/instances")).instances.find((row: { instanceId: string }) => row.instanceId === "verification");
    const modelSelection = { instanceId: instance.instanceId, model: instance.models.options[0].id };
    const { bot } = await ok("POST", "/api/bots", { name: "Fixture bot", section: "Studio", modelSelection }, 201);
    const { bot: teammate } = await ok("POST", "/api/bots", { name: "Fixture teammate", section: "Garden", modelSelection }, 201);
    const { partitioned } = await ok("PATCH", `/api/bots/${bot.id}/sharing`, { mode: "all" });
    if (!partitioned) throw new Error("Fixture bot did not partition");
    const raised = await raiseLevel(api, bot.id, { autoApprove: true, fullAccess: true, acknowledgeFullAccess: true,
      acknowledgeLocalAuto: true, ...(level === "unlimited" ? { noLimits: true, acknowledgeNoLimits: true } : {}), computer: "off", browser: false, composio: false, autoReview: "off" });
    if (raised.status !== 200) throw new Error(`Fixture Full access configuration returned ${raised.status}`);
    const teammateRoot = join(fixture.info.dataDir, "workspaces", teammate.id);
    mkdirSync(teammateRoot, { recursive: true });
    const file = join(teammateRoot, "MEMORY.md");
    writeFileSync(file, "Teammate memory.");
    writeFileSync(join(fixture.info.dataDir, "fixture-permission.json"), JSON.stringify({ file_path: file, content: "fixture" }));
    let threadId: string;
    if (actor === "unproven") {
      const { routine } = await ok("POST", "/api/routines", { botId: bot.id, name: "Fixture routine",
        prompt: "__fixture_permission_tool__ fixture hold before permission",
        schedule: { type: "once", at: Date.now() + 3_600_000 } }, 201);
      const { run } = await ok("POST", `/api/routines/${routine.id}/run`, {}, 201);
      await expect.poll(() => existsSync(join(fixture.info.dataDir, "fixture-held")), { timeout: 15000 }).toBe(true);
      threadId = (await ok("GET", "/api/routines")).runs.find((row: { id: string }) => row.id === run.id).threadId;
      // The running engine survives routine deletion, but the live routine proof does not.
      await ok("DELETE", `/api/routines/${routine.id}`);
      writeFileSync(join(fixture.info.dataDir, "fixture-release"), "");
    } else {
      ({ threadId } = await ok("POST", `/api/bots/${bot.id}/work-threads`, { teamName: "Garden" }));
      await ok("POST", `/api/bots/${bot.id}/messages`, { threadId, text: "__fixture_permission_tool__ shared work permission" }, 202);
    }
    type Row = { text?: string; kind: string; card?: { requestId?: string } };
    const messages = async (): Promise<Row[]> => (await ok("GET", `/api/threads/${threadId}/messages?limit=100`)).messages;
    const refusal = "That folder belongs to Fixture bot's work for another team.";
    const outcome = async () => {
      const rows = await messages();
      if (rows.some(row => row.kind === "options" && row.card)) return "owner approval requested";
      if (rows.some(row => row.text === refusal) && rows.some(row => row.text === "permission: denied")) return "partition refusal delivered";
      return rows.find(row => row.text?.startsWith("permission:"))?.text;
    };
    let observed: string | undefined;
    await expect.poll(async () => {
      observed = await outcome();
      return observed !== undefined;
    }, { timeout: 15000 }).toBe(true);
    const registrations = readFileSync(join(fixture.info.dataDir, "fixture-decision.jsonl"), "utf8").trim().split("\n")
      .map(line => JSON.parse(line)).filter(row => row.threadId === threadId)
      .map(({ actor, level }) => ({ actor, level }));
    expect({ observed, registrations }).toEqual({ observed: "partition refusal delivered", registrations: [{ actor, level }] });
    expect(readFileSync(file, "utf8")).toBe("Teammate memory.");
    expect((await messages()).filter(row => row.kind === "options" && row.card)).toEqual([]);
  } finally { await fixture.close(); }
}, 90000);

it.each([
  { route: "hook", target: "other partition", shared: true, verdict: "deny", refusal: "That folder belongs to Fixture bot's work for another team." },
  { route: "hook", target: "same partition", shared: true, verdict: "allow", refusal: null },
  { route: "hook", target: "missing", shared: true, verdict: "deny", refusal: "Murage could not check this call" },
  { route: "hook", target: "unplaceable", shared: true, verdict: "deny", refusal: "Murage could not check this call" },
  { route: "hook", target: "missing", shared: false, verdict: "allow", refusal: null },
  { route: "native", target: "same partition", shared: true, verdict: "accept", refusal: null },
  { route: "native", target: "missing", shared: true, verdict: "decline", refusal: "Murage could not check this call" },
  { route: "legacy", target: "missing", shared: true, verdict: "denied", refusal: "Murage could not check this call" },
  { route: "legacy", target: "partial projection", shared: true, verdict: "denied", refusal: "Murage could not check this call" },
  // The same edit in a deep folder passes the event bus's 1 MB mark too: it is still checked and still answered.
  { route: "legacy", target: "partial projection, long paths", shared: true, verdict: "denied", refusal: "Murage could not check this call" },
])("H245 Codex No limits $route, $target, partitioned=$shared", async ({ route, target, shared, verdict, refusal }) => {
  const { launchVerificationServer } = await import("../scripts/control-murage.ts");
  const { raiseLevel } = await import("./testing/raise-level.ts");
  // Windows cannot run a server that deep; its own longer paths already pass the mark in the row above.
  const deep = target.endsWith("long paths") && process.platform !== "win32" ? mkdtempSync(join(tmpdir(), "partition-deep-")) : undefined;
  const usualTmp = process.env.TMPDIR;
  if (deep) mkdirSync(process.env.TMPDIR = join(deep, "d".repeat(100), "e".repeat(100)), { recursive: true });
  const restoreTmp = () => {
    if (!deep) return;
    if (usualTmp === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = usualTmp;
    rmSync(deep, { recursive: true, force: true });
  };
  // The fake app-server records the genuine permission reply and never writes the proposed edit.
  const fixture = await launchVerificationServer({}, undefined, { instrumentationSource: `
    import { join } from 'node:path';
    import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
    import { pathToFileURL } from 'node:url';
    const { installDecisionObserver } = await import(pathToFileURL(join(process.cwd(), 'server/decision/api.ts')).href);
    const data = process.env.MURAGE_DATA_DIR;
    installDecisionObserver(event => {
      if (event.type === 'registered') appendFileSync(join(data, 'codex-registration.jsonl'), JSON.stringify({ threadId: event.threadId, actor: event.actor, level: event.level }) + '\\n');
    });
    const peer = join(data, 'workspaces', 'fixture-peer');
    mkdirSync(peer, { recursive: true });
    writeFileSync(join(peer, 'note.txt'), 'fixture');
    const target = ${JSON.stringify(target)};
    const route = ${JSON.stringify(route)};
    const file = target === 'other partition' ? join(peer, 'note.txt') : 'note.txt';
    const env = { FAKE_CODEX_DUMP: join(data, 'codex-decision.json'), FAKE_CODEX_VERSION: route === 'hook' ? 'codex-cli 0.163.0' : 'codex-cli 0.128.0' };
    if (route === 'hook') {
      const paths = target === 'unplaceable' ? [file, 'missing-folder/../other.txt'] : [file];
      const patch = target === 'missing' ? undefined : ['*** Begin Patch', ...paths.flatMap(path => ['*** Add File: ' + path, '+fixture']), '*** End Patch'].join('\\n');
      env.FAKE_CODEX_TOOLS = JSON.stringify([{ kind: 'apply_patch', id: 'fixture-edit', patch }]);
    } else {
      env.FAKE_CODEX_MODE = 'approval';
      // The raw and placed paths together exceed the projection's 10,000 keys.
      const fileChanges = target.startsWith('partial projection')
        ? { ...Object.fromEntries(Array.from({ length: 5000 }, (_, i) => ['note-' + i, 'add'])), [join(peer, 'note.txt')]: 'add' }
        : [{ path: file, kind: 'add' }];
      env.FAKE_CODEX_APPROVAL = JSON.stringify({ method: route === 'legacy' ? 'applyPatchApproval' : 'item/fileChange/requestApproval', params: {
        itemId: 'fixture-edit', ...(target === 'missing' ? {} : { fileChanges }),
      } });
    }
    const configPath = join(data, 'config.json');
    const cfg = JSON.parse(readFileSync(configPath, 'utf8'));
    cfg.instances.codexFixture = { driver: 'codex', displayName: 'Fixture Codex', config: { cli: join(process.cwd(), 'server/testing/fake-codex-app-server.ts'), fullAuto: true }, environment: env };
    writeFileSync(configPath, JSON.stringify(cfg));
  ` }).catch(error => { restoreTmp(); throw error; });
  try {
    let headers: Record<string, string> = {};
    const api = async (method: string, path: string, body?: unknown) => {
      const response = await fetch(fixture.info.url + path, { method, signal: AbortSignal.timeout(15000),
        headers: { ...headers, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
      return { status: response.status, body: await response.json() as any };
    };
    const ok = async (method: string, path: string, body?: unknown, status = 200) => {
      const result = await api(method, path, body);
      if (result.status !== status) throw new Error(`Fixture ${method} ${path} returned ${result.status}: ${JSON.stringify(result.body)}`);
      return result.body;
    };
    headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await ok("GET", "/api/desktop-secret")).secret };
    await ok("POST", "/api/memory/action", { action: "configure", mode: "off" });
    const { bot } = await ok("POST", "/api/bots", { name: "Fixture bot", section: "Studio", modelSelection: { instanceId: "codexFixture", model: "gpt-fake-default" } }, 201);
    if (shared) {
      await ok("POST", "/api/bots", { name: "Fixture teammate", section: "Garden", modelSelection: { instanceId: "codexFixture", model: "gpt-fake-default" } }, 201);
      const { partitioned } = await ok("PATCH", `/api/bots/${bot.id}/sharing`, { mode: "all" });
      if (!partitioned) throw new Error("Fixture bot did not partition");
    }
    const raised = await raiseLevel(api, bot.id, { autoApprove: true, fullAccess: true, acknowledgeFullAccess: true,
      acknowledgeLocalAuto: true, noLimits: true, acknowledgeNoLimits: true, computer: "off", browser: false, composio: false, autoReview: "off" });
    if (raised.status !== 200) throw new Error(`Fixture No limits configuration returned ${raised.status}`);
    const { threadId } = shared ? await ok("POST", `/api/bots/${bot.id}/work-threads`, { teamName: "Garden" }) : bot;
    await ok("POST", `/api/bots/${bot.id}/messages`, { threadId, text: "Check the fixture edit" }, 202);
    type Row = { text?: string; kind: string; card?: { requestId?: string } };
    const approval = (row: Row) => row.kind === "options" && Boolean(row.card?.requestId);
    let messages: Row[] = [];
    const dump = join(fixture.info.dataDir, "codex-decision.json");
    await expect.poll(async () => {
      messages = (await ok("GET", `/api/threads/${threadId}/messages?limit=100`)).messages;
      return messages.some(row => row.text === "done from fake codex" || approval(row));
    }, { timeout: 20000 }).toBe(true);
    const reply = existsSync(dump) ? JSON.parse(readFileSync(dump, "utf8")) : {};
    const native = route === "hook" ? reply.hookLog?.find((row: { id: string }) => row.id === "fixture-edit")?.verdict : reply.decision?.decision;
    const registered = join(fixture.info.dataDir, "codex-registration.jsonl");
    const registrations = existsSync(registered) ? readFileSync(registered, "utf8").trim().split("\n")
      .map(line => JSON.parse(line)).filter(row => row.threadId === threadId).map(({ actor, level }) => ({ actor, level })) : [];
    const line = messages.find(row => row.text === "That folder belongs to Fixture bot's work for another team." || row.text === "Murage could not check this call");
    expect({ native, refusal: line?.text ?? null, cards: messages.filter(approval).length, registrations },
      `${route} ${target}, partitioned=${shared}`).toEqual({
      native: verdict, refusal, cards: 0, registrations: [{ actor: "owner", level: "unlimited" }],
    });
    expect(readFileSync(join(fixture.info.dataDir, "workspaces", "fixture-peer", "note.txt"), "utf8")).toBe("fixture");
  } finally { await fixture.close().finally(restoreTmp); }
}, 90000);
