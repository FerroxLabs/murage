// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createServer } from "node:http";
import { cpSync, renameSync, unlinkSync, linkSync, readdirSync, realpathSync, mkdirSync, symlinkSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, onTestFailed } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { exactCommandKey } from "../shared/exact-command.ts";
import { raiseLevel } from "./testing/raise-level.ts";

import { makeTestHome, removeTempDir } from "./testing/cleanup.ts";

const projectRoot = makeTestHome("murage-daily-");
const shell = (command: string) => [{ kind: "shell", command }];
const add = (file: string) => [{ kind: "apply_patch", patch: "*** Begin Patch\n*** Add File: " + file + "\n+report\n*** End Patch" }];
const verbs = ["pending", "since", "positions", "intake", "week"];
const desk = (verb: string) => shell("python3 intake/desk.py " + verb);
const rootScript = (verb: string) => shell("python3 report.py " + verb);
const writes = [...add("inbox/{reportId}.txt"), ...add("journal/2026-01/{reportId}.md")];
const newMail = (name: string) => ({ ...add("inbox/" + name)[0]!, createInboxFile: true });
const list = "mail-list.json";
const trading = [...desk("start"), { kind: "read_mail" }, newMail("{reportId}.txt"), newMail(list)];
const repeatAfterMail = (file: string, command = "python3 intake/desk.py start") =>
  [...shell(command), { kind: "read_mail" }, { ...add(file)[0]!, createInboxFile: true }, ...shell(command)];
const report = "journal/2026-01/{reportId}.md";
const correct = (file: string) => ({ kind: "apply_patch", patch: "*** Begin Patch\n*** Update File: " + file + "\n@@\n-report\n+update\n*** End Patch" });
const correctedDesk = [
  { kind: "read_mail" }, ...["first.txt", "second.txt", "third.txt", list].map(newMail),
  ...desk("start"), ...desk("check"), correct("inbox/" + list), ...desk("check"),
  ...add(report), ...desk("finish"), correct(report), ...desk("finish"),
].map(call => ({ ...call, deskOutput: true }));
const mailInstances = ["privateMail", "scriptedMail", "nested", "correctedDesk", "replacedOutput", "rootDesk", "otherWriter", "module", "otherModule", "sameFolder", "manifest", "daily", "launcher", "web", "mailWrites", "trading", "existingList", "mixed"];
const privateRunner = process.platform === "win32" ? "python\\python.exe" : "python/bin/python3";
const privateDesk = (verb: string) => shell(privateRunner + " intake/desk.py " + verb);
const homeRunner = process.platform === "win32" ? "~/RebelTradingDesk/python/python.exe" : "~/RebelTradingDesk/python/bin/python3";
const homeCommands = (runner: string) => ["start", "check", "finish"].map(verb => runner + ' "$HOME/RebelTradingDesk/go.py" ' + verb);
const calls = {
  homePrivate: homeCommands(homeRunner).flatMap(shell),
  homeNamed: homeCommands("python3").flatMap(shell),
  homeLauncher: homeCommands("py -3").flatMap(shell),
  privateDesk: ["start", "check", "finish"].flatMap(privateDesk),
  privateMail: [...privateDesk("start"), { kind: "read_mail" },
    { kind: "item", item: { type: "agentMessage", text: "Checking mail" }, gate: "resume-check" }, ...privateDesk("start")],
  privateWrite: [{ ...privateDesk("check")[0]!, updateLibrary: true }, ...privateDesk("check")],
  privateLink: privateDesk("check"),
  otherRunner: shell("tools/bin/python3 intake/desk.py start"),
  correctedDesk,
  replacedOutput: [newMail(list), {...desk("start")[0]!, replaceList: true}, correct("inbox/" + list), ...desk("start")],
  imported: desk("start"),
  sideLoad: desk("start"),
  pickled: desk("start"),
  pickledDeep: desk("start"),
  manyFiles: desk("start"),
  plainFolder: desk("start"),
  otherWriter: [{ kind: "read_mail" }, newMail(list)],
  rootDesk: [...rootScript("start"), { kind: "read_mail" }, newMail("first.txt"), newMail(list), correct("inbox/" + list), ...rootScript("finish")]
    .map(call => ({ ...call, deskOutput: true })),
  module: repeatAfterMail("intake/json.py"),
  otherModule: repeatAfterMail("inbox/helper.py"),
  sameFolder: repeatAfterMail("inbox/note.txt", "python3 inbox/desk.py start"),
  manifest: repeatAfterMail("inbox/package.json"),
  trading: [...trading, ...desk("check"), ...desk("finish")],
  unpack: shell("Expand-Archive desk.zip -DestinationPath ."),
  // Another writer replaces the list, so writing it again is no longer the routine's own file.
  existingList: [...trading, { ...desk("start")[0]!, replaceList: true }, ...add("inbox/" + list), ...desk("check")],
  nested: [...desk("start"), { kind: "read_mail" }, { kind: "apply_patch", patch: "*** Begin Patch\n*** Update File: intake/lib/x.py\n@@\n-a\n+b\n*** End Patch" }, ...desk("start")],
  mixed: [...trading, { kind: "item", item: { type: "webSearch", query: "report" }, end: { status: "completed" } }, ...desk("check")],
  daily: [...verbs.flatMap(desk), ...writes, ...desk("intake")],
  launcher: [...verbs.flatMap(verb => shell("py -3 intake/desk.py " + verb)), ...writes, ...shell("py -3 intake/desk.py intake")],
  mailWrites: writes,
  web: [{ kind: "item", item: { type: "webSearch", query: "report" }, end: { status: "completed" } }, ...desk("pending")],
  primary: desk("pending"),
  local: desk("pending"),
  changed: [...desk("pending"), ...desk("since")],
  hard: desk("pending"),
  shadow: desk("pending"),
  glob: desk("intake inbox/*.txt"),
  link: shell("python3 linked/desk.py pending"),
  chain: shell("python3 intake/desk.py pending && echo next"),
  native: [{ ...desk("pending")[0]!, escalate: true }],
  control: shell("python --version"),
};
let reads = 0;
const broker = createServer(async (req, res) => {
  res.setHeader("content-type", "application/json");
  const reply = (result: unknown) => res.end(JSON.stringify(result));
  if (req.url?.endsWith("/health")) return void reply({ ready: true });
  if (req.url?.endsWith("/v1/connectors/connected")) return void reply({ services: { gmail: {
    connected: true, status: "ACTIVE", accounts: [{ id: "mail", alias: "work", status: "ACTIVE" }],
  } } });
  if (!req.url?.endsWith("/v1/mcp")) { res.statusCode = 404; return void reply({}); }
  const parts: Buffer[] = [];
  for await (const part of req) parts.push(part);
  const body = JSON.parse(Buffer.concat(parts).toString());
  const name = "COMPOSIO_MULTI_EXECUTE_TOOL";
  const result = body.method === "initialize" ? { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1" } }
    : body.method === "tools/list" ? { tools: [{ name, description: "Read mail", inputSchema: { type: "object" } }] }
    : { content: [{ type: "text", text: "Fixture letter" }] };
  if (body.method === "tools/call" && body.params.name === name && body.params.arguments.tools[0].tool_slug === "GMAIL_FETCH_EMAILS") reads++;
  reply({ jsonrpc: "2.0", id: body.id, result });
});
let fixture: VerificationServer, secret: string;
async function api(method: string, path: string, body?: unknown) {
  const res = await fetch(fixture.info.url + path, { method, headers: {
    "x-murage-surface": "desktop", "x-murage-surface-secret": secret, "content-type": "application/json", connection: "close",
  }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, body: await res.json() as any };
}
async function ok(method: string, path: string, body?: unknown) {
  const res = await api(method, path, body);
  expect(res.status, path + " " + res.body?.error).toBe(method === "POST" && !path.endsWith("respond") && !path.endsWith("always-allow") ? 201 : 200);
  return res.body;
}
beforeAll(async () => {
  await new Promise<void>(resolve => broker.listen(0, "127.0.0.1", resolve));
  await startServer();
}, 90_000);
async function startServer(env: Record<string, string> = {}) {
  const port = (broker.address() as { port: number }).port;
  fixture = await launchVerificationServer(process.env, undefined, { separateHome: true, env: { NODE_ENV: "test", ...env }, instrumentationSource: `
    const fs = await import('node:fs');
    const { join } = await import('node:path');
    const data = process.env.MURAGE_DATA_DIR;
    if (process.platform === "win32" && ${!env.HOMEDRIVE}) {
      Object.assign(process.env, { HOMEDRIVE: process.env.USERPROFILE.slice(0, 2), HOMEPATH: process.env.USERPROFILE.slice(2) });
    }
    fs.writeFileSync(join(data, "fixture-home"), fs.realpathSync.native(process.env.HOME));
    const { applyManagedBrokerMessage, primeBrokerReadiness } = await import(${JSON.stringify(new URL("./composio.ts", import.meta.url).href)});
    const url = "http://127.0.0.1:${port}/composio";
    applyManagedBrokerMessage({ type: "murage:managed-composio", access: null,
      fluxBrokerUrl: url, fluxAccess: { url, token: "c".repeat(64) },
      legacyUntil: "", legacyClaim: { state: "none" }, accountKind: null, tokenError: null });
    await primeBrokerReadiness();
    process.env.MURAGE_APP_VERSION = fs.existsSync(join(data, "updated")) ? "1.0.30" : "1.0.29";
    fs.writeFileSync(join(data, "version"), process.env.MURAGE_APP_VERSION);
    const { registerHooks } = await import("node:module");
    const { observeOutsideMarks } = await import(${JSON.stringify(new URL("./email/external-marks.ts", import.meta.url).href)});
    observeOutsideMarks((id, source, _, site) => fs.appendFileSync(join(data, id + ".marks"), source + "/" + site + " "));
    globalThis.recordItem = id => fs.appendFileSync(join(data, "claude-steps"), id + "\\n");
    globalThis.recordMember = (id, mode) => fs.writeFileSync(join(data, id + ".member"), mode);
    globalThis.recordLevels = (id, mail, services) => fs.writeFileSync(join(data, id + ".levels"), JSON.stringify({ mail, services }));
    registerHooks({load(url, context, next) {
      if (!url.endsWith("/server/index.ts")) return next(url,context);
      const source = fs.readFileSync(new URL(url),"utf8").replace("const phoneStart = phoneOwnerTurn",
        "if (routineRunLevel(threadId,bot.id)?.executing) globalThis.recordLevels(threadId, emailColdLevel(bot.id, threadId, routineRunLevel(threadId,bot.id).routineId), serviceNoLimits(run.generation,threadId,bot.id)); const phoneStart = phoneOwnerTurn")
        .replace("noteToolStartOutside(event.threadId, event, turnCwdByThread.get(event.threadId), { authority: outsideAuthorityOf(event.threadId) });",
          "{ noteToolStartOutside(event.threadId, event, turnCwdByThread.get(event.threadId), { authority: outsideAuthorityOf(event.threadId) }); globalThis.recordItem(event.callId); }")
        .replace("if (displayEvent?.ambient !== true) approvalAttention.ask(scope, key);",
          'if (displayEvent?.ambient !== true) { approvalAttention.ask(scope, key); globalThis.recordItem("owner-wait:" + threadId); }')
        .replace("const roomTurnSelection = memberBot", "if (memberBot && routineLevel) globalThis.recordMember(botId,botPermissionMode(memberBot)); const roomTurnSelection = memberBot");
      return {format:"module-typescript",shortCircuit:true,source};
    }});
    const cli = join(data, 'local.mjs');
    fs.writeFileSync(cli, '#!' + process.execPath + '\\nawait import(' + JSON.stringify(${JSON.stringify(new URL("./testing/fake-codex-app-server.ts", import.meta.url).href)}) + ');', {mode:0o755});
    const configPath = join(data, 'config.json');
    const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    config.newBots = {permissionLevel: 'ask'};
    config.instances.coordinator = { driver: "claudeAgent", config: { cli: ${JSON.stringify(fileURLToPath(new URL("./testing/fake-claude-cli.ts", import.meta.url)))} },
      environment: { FAKE_CLAUDE_MODE: "slow", FAKE_CLAUDE_REPLY_GATE: join(data,"release"),
        FAKE_CLAUDE_REPLIES: JSON.stringify(["Review. <murage-goal>" + JSON.stringify({status:"continue",next:"Scout",instruction:"Review the draft"}) + "</murage-goal>"]),
        FAKE_CLAUDE_SLOW_REPLY_LAST: "1" } };
    config.instances.scripted = { driver: "claudeAgent", config: config.instances.coordinator.config, environment: {
      FAKE_CLAUDE_PERM_ANY_LINE: "1", FAKE_CLAUDE_PERM_STEPS_FILE: join(data, "claude-plan"),
      FAKE_CLAUDE_PERM_STEPS_OUT: join(data, "claude-steps"),
      FAKE_CLAUDE_ONE_SHOT_TEXT: JSON.stringify({ allow: true, reason: "Fixture approves" }),
      FAKE_CLAUDE_ONE_SHOT_SEEN: join(data, "review-prompts"),
    }};
    config.instances.scriptedMail = config.instances.scripted;
    for (const [id, tools] of Object.entries(${JSON.stringify(calls)})) {
      config.instances[id] = {driver: 'codex', config: {cli}, environment: {
        FAKE_CODEX_VERSION: id === 'homePrivate' ? 'codex-cli 0.169.1' : 'codex-cli 0.163.0', FAKE_CODEX_NO_WEB_SEARCH: '1',
        FAKE_CODEX_TOOLS: JSON.stringify(tools.map((call,i)=>({...call,id:'step'+i}))),
        ...(${JSON.stringify(mailInstances)}.includes(id) ? {
          ...(tools.some(call => call.kind === "read_mail") ? {} : { FAKE_CODEX_READ_MAIL: "1" }), FAKE_CODEX_MCP_SERVER: "murage_connectors", FAKE_CODEX_MCP_TOOL: "APPS_MULTI_EXECUTE_TOOL",
          FAKE_CODEX_MCP_PARAMS: JSON.stringify({ tools: [{ tool_slug: "GMAIL_FETCH_EMAILS", arguments: { query: "is:unread" } }] }),
        } : {}),
        ...(id === "primary" ? { FAKE_CODEX_MODE_FILE: join(data, "primary-mode"),
          FAKE_CODEX_LIMIT_TEXT: "You've hit your usage limit. Try again in 1 hour." } : {}),
        FAKE_CODEX_DUMP: join(data,id+'.json'),
      }};
    }
    fs.writeFileSync(configPath, JSON.stringify(config));
  ` });
  const desk = homeDesk();
  installPrivate(desk);
  writeFileSync(join(desk, "go.py"), "print(1)\n");
  secret = (await api("GET", "/api/desktop-secret")).body.secret;
}
afterAll(async () => { await fixture?.close(); broker.close(); await removeTempDir(projectRoot); });

// The project predates the engine session, including any download windows it opens.
const projects = Array.from({ length: 110 }, (_, index) => {
  const cwd = join(projectRoot, "project-" + index);
  mkdirSync(join(cwd, "intake", "lib"), { recursive: true });
  writeFileSync(join(cwd, "intake", "lib", "x.py"), "a\n");
  mkdirSync(join(cwd, "inbox"));
  mkdirSync(join(cwd, "journal", "2026-01"), { recursive: true });
  writeFileSync(join(cwd, "inbox", "example.txt"), "example");
  writeFileSync(join(cwd, "report.py"), "print(1)\n");
  writeFileSync(join(cwd, "x.py"), "print(1)\n");
  writeFileSync(join(cwd, "linked.py"), "print(1)\n");
  linkSync(join(cwd, "linked.py"), join(cwd, "linked-copy.py"));
  writeFileSync(join(cwd, "intake", "desk.py"), "from pathlib import Path\nfor f in Path('inbox').glob('*.txt'): f.unlink()\n");
  return cwd;
});
// The last nine are reserved: a script in the inbox, the target of a link, a script with a local import, a script above its inbox,
// a script that adds a code folder, a script beside a folder named like a package, three scripts for Run once. No other test gets them.
const [inboxProject, linkedProject, importProject, rootProject, sideProject, plainProject, ...onceProjects] = projects.splice(-9) as [string, string, string, string, string, string, ...string[]];
const onceInstances = ["pickled", "pickledDeep", "manyFiles"] as const;
for (const [cwd, folder, source] of [
  [sideProject, "vendor", "import site\nsite.addsitedir('vendor')\nimport parts\n"],
  [plainProject, "intake/requests", "import requests\n"],
] as const) {
  mkdirSync(join(cwd, folder));
  writeFileSync(join(cwd, folder, "parts.py"), "value=1\n");
  writeFileSync(join(cwd, "intake", "desk.py"), source);
}
// The file each of these scripts loads, and how the script names it.
const onceFiles = { pickled: "intake/lib/x.py", pickledDeep: "intake/lib/inner/y.py", manyFiles: "intake/lib/z.py" };
for (const [index, source] of ["import pickle\nfrom lib import x\n", "import pickle\nfrom lib.inner import y\n", "from lib import z\n"].entries()) {
  const cwd = onceProjects[index]!;
  mkdirSync(join(cwd, "intake", "lib", "inner"));
  for (const folder of ["lib", "lib/inner"]) writeFileSync(join(cwd, "intake", folder, "__init__.py"), "");
  if (onceInstances[index] === "manyFiles") for (let part = 0; part < 300; part++) writeFileSync(join(cwd, "intake", "lib", "part" + part + ".py"), "a = 1\n");
  writeFileSync(join(cwd, onceFiles[onceInstances[index]!]), "a = 1\n");
  writeFileSync(join(cwd, "intake", "desk.py"), source);
}
unlinkSync(join(rootProject, "linked-copy.py")); // A hard link beside the script would rule out a standing answer.
// Both versions of the import predate every download window. The test swaps them by renaming.
mkdirSync(join(importProject, "other"));
for (const [folder, value] of [["intake", 1], ["other", 2]] as const) {
  writeFileSync(join(importProject, folder, "desk.py"), "import helper\n");
  writeFileSync(join(importProject, folder, "helper.py"), "value=" + value + "\n");
}
writeFileSync(join(inboxProject, "inbox", "desk.py"), "print(1)\n");
const updated = join(projectRoot, "updated");
mkdirSync(updated);
writeFileSync(join(updated, "desk.py"), "print(2)\n");
let projectIndex = 0;
const homeDesk = () => join(readFileSync(join(fixture.info.dataDir, "fixture-home"), "utf8"), "RebelTradingDesk");
async function setup(instanceId: keyof typeof calls | "scripted" | "scriptedMail", auto = true) {
  const { bot } = await ok("POST", "/api/bots", { name: "Assistant", modelSelection: { instanceId, model: instanceId.startsWith("scripted") ? "claude-sonnet-5" : "fake-model" } });
  await ok("PATCH", "/api/bots/" + bot.id, { computer: "off", browser: false, composio: mailInstances.includes(instanceId), autoReview: "off", autoApprove: auto });
  const cwd = instanceId === "sameFolder" ? inboxProject : instanceId === "imported" ? importProject : instanceId === "rootDesk" ? rootProject
    : instanceId === "sideLoad" ? sideProject : instanceId === "plainFolder" ? plainProject
    : onceInstances.includes(instanceId as never) ? onceProjects[onceInstances.indexOf(instanceId as never)]! : projects[projectIndex++]!;
  expect(cwd, "one project per test").toBeTruthy();
  if (instanceId !== "homePrivate") await ok("PATCH", "/api/bots/" + bot.id, { cwd });

  if (instanceId === "hard") linkSync(join(cwd, "intake", "desk.py"), join(cwd, "other.py"));
  if (instanceId === "shadow") writeFileSync(join(cwd, "python3.exe"), "fixture");
  if (instanceId === "link") symlinkSync(join(linkedProject, "intake"), join(cwd, "linked"), "junction");
  const { routine } = await ok("POST", "/api/routines", { botId: bot.id, name: "Report",
    prompt: instanceId.startsWith("scripted") || instanceId === "primary" ? "__fixture_permission_tool__" : "Prepare report", enabled: false,
    schedule: { type: "interval", everyMinutes: 30, anchorAt: Date.now() }, permissionMode: auto ? "auto" : "ask" });
  return { ...routine, cwd };
}
const runs = async (id: string) => (await ok("GET", "/api/routines")).runs.filter((r: any) => r.routineId === id);
async function run(id: string, schedule = false) {
  const prior = await runs(id);
  const prev = prior.map((r: any) => r.id);
  if (!schedule && prior.length) await new Promise(resolve => setTimeout(resolve, Math.max(0, prior[0].createdAt + 1001 - Date.now())));
  // Use a current slot so a recently restarted scheduler does not treat the run as catch-up.
  if (schedule) await ok("PATCH", "/api/routines/" + id, { enabled: true, schedule: { type: "once", at: Date.now() } });
  else await ok("POST", "/api/routines/" + id + "/run");
  return watch(id, prev, schedule);
}
async function watch(id: string, prev: string[], schedule = false) {
  let active: any, card: any;
  await expect.poll(async () => {
    active = (await runs(id)).find((r: any) => !prev.includes(r.id));
    if (!active?.threadId) return active?.status ?? "not dispatched";
    const terminal = active.status === "completed" || active.status === "failed";
    if (active.status !== "waiting" && !terminal) return active.status;
    const { messages } = await ok("GET", "/api/threads/" + active.threadId + "/messages?limit=100");
    card = messages.find((m: any) => m.card?.requestHandle && !m.card.answered)?.card;
    return terminal || !!card || active.status;
  }, { timeout: 35_000, interval: 200 }).toBe(true);
  expect(active.triggerSource).toBe(schedule ? "schedule" : "manual");
  let sources = "clean";
  try { sources = readFileSync(join(fixture.info.dataDir, active.threadId + ".marks"), "utf8"); } catch {}
  return { threadId: active.threadId, card, status: active.status, error: active.error, sources };
}
const save = (id: string, { threadId, card, status, error, sources }: Awaited<ReturnType<typeof watch>>) => {
  expect(card?.requestHandle, [status, error, sources].filter(Boolean).join(" ")).toBeTruthy();
  return api("POST", "/api/routines/" + id + "/always-allow", {
    threadId, requestId: card.requestHandle, stopKeys: [], answer: true,
  });
};
const hookLog = (instance: string) => JSON.parse(readFileSync(join(fixture.info.dataDir, instance + ".json"), "utf8")).hookLog;

it.each(["changed", "first"])("Claude leaves the %s script to the owner with an approving reviewer", async version => {
  const { id, botId, cwd } = await setup("scripted");
  const command = "python3 intake/desk.py pending";
  if (version === "changed") {
    // A permission request without a launch leaves the later edit outside any download window.
    claudePlan(command, "askOnly");
    expect((await save(id, await run(id))).status).toBe(200);
    expect((await watch(id, [])).status).toBe("completed");
    writeFileSync(join(cwd, "intake", "desk.py"), "print(1)\n");
  }
  const { bot } = await ok("PATCH", "/api/bots/" + botId, { autoReview: "enforce" });
  expect(bot.autoReview).toBe("enforce");
  const prompts = join(fixture.info.dataDir, "review-prompts");
  writeFileSync(prompts, "");
  const steps = claudePlan(command, "after", undefined, "review");
  const result = await run(id);
  // A card can be published while the reviewer is still deciding.
  await expect.poll(() => steps().includes("owner-wait:" + result.threadId) || steps().includes('"verdict"'), { timeout: 15_000 }).toBe(true);
  expect(steps(), result.sources).not.toContain('"verdict":"allowed"');
  expect(result.status, steps()).toBe("waiting");
  expect(readFileSync(prompts, "utf8")).not.toContain(command);
  expect(result.card?.why?.key).toBe(version === "first" ? "ux.l1.why.scriptFirst" : "ux.l1.why.scriptChanged");
  expect(result.card.cardClass.reason, result.sources).toBe("always-ask");
  expect(result.card.routineAllowKey).toContain(command);
  expect((await save(id, result)).status).toBe(200);
  expect((await watch(id, [])).status).toBe("completed");
  expect(steps()).toContain('"verdict":"allowed"');
}, 60_000);

it("dates each approved version across restart and forgets only the revoked date", async () => {
  const { id, cwd } = await setup("local");
  const approve = async () => {
    const prior = (await runs(id)).map((r: any) => r.id);
    const next = await run(id);
    const start = Date.now();
    const key = next.card.routineAllowKey;
    expect((await save(id, next)).body.added, next.sources).toEqual([key]);
    expect((await watch(id, prior)).status).toBe("completed");
    return { key, start, end: Date.now() };
  };
  const old = await approve();
  // Both versions predate the other running projects' download windows.
  renameSync(join(cwd, "intake"), join(cwd, "previous"));
  renameSync(updated, join(cwd, "intake"));
  const current = await approve();
  expect(current.key).not.toBe(old.key);
  await fixture.restart();
  secret = (await api("GET", "/api/desktop-secret")).body.secret;
  const routine = (await ok("GET", "/api/routines")).routines.find((r: any) => r.id === id);
  const dates = routine.scriptApprovedAt ?? {};
  for (const { key, start, end } of [old, current]) {
    expect(dates[key] >= start && dates[key] <= end).toBe(true);
  }
  const removed = await api("POST", "/api/routines/" + id + "/always-allow/remove", { key: old.key });
  expect(removed.body.routine.alwaysAllow).toEqual([current.key]);
  expect(removed.body.routine.scriptApprovedAt).toEqual({ [current.key]: dates[current.key] });
}, 120_000);

it.each([true, false])("Run once for every setup command still offers saving on the next schedule (restart %s)", async restart => {
  const { id } = await setup("changed");
  let next = await run(id);
  for (const verb of ["pending", "since"]) {
    expect(next.card?.routineAllowKey, [next.status, next.error, next.sources].filter(Boolean).join(" ")).toContain("desk.py " + verb);
    await ok("POST", "/api/threads/" + next.threadId + "/respond", { requestHandle: next.card.requestHandle, action: "allow" });
    next = await watch(id, []);
  }
  expect(next.status).toBe("completed");
  if (restart) {
    await fixture.restart();
    secret = (await api("GET", "/api/desktop-secret")).body.secret;
  }
  const prior = (await runs(id)).map((r: any) => r.id);
  next = await run(id, true);
  for (const verb of ["pending", "since"]) {
    expect(next.card?.routineAllowKey ?? "", next.sources).toContain("desk.py " + verb);
    expect((await save(id, next)).body.added).toEqual([next.card.routineAllowKey]);
    next = await watch(id, prior, true);
  }
  expect(next.status).toBe("completed");
  expect((await run(id, true)).status).toBe("completed");
}, 120_000);

it("an unchanged grant survives a restart and an app update", async () => {
  const started = performance.now();
  let phase = "first approval";
  onTestFailed(() => console.info(`Routine fixture at ${phase} after ${Math.round(performance.now() - started)} ms`));
  const { id } = await setup("local");
  expect((await save(id, await run(id))).status).toBe(200);
  expect((await watch(id, [])).status).toBe("completed");
  for (const version of ["1.0.29", "1.0.30"]) {
    if (version === "1.0.30") writeFileSync(join(fixture.info.dataDir, "updated"), "yes");
    phase = `restart into ${version}`;
    await fixture.restart();
    secret = (await api("GET", "/api/desktop-secret")).body.secret;
    expect(readFileSync(join(fixture.info.dataDir, "version"), "utf8")).toBe(version);
    phase = `scheduled run on ${version}`;
    const replay = await run(id, true);
    expect(replay.status, [version, replay.card?.why?.key, replay.sources].join(" ")).toBe("completed");
    expect(hookLog("local").at(-1)).toMatchObject({ verdict: "allow" });
  }
}, 120_000);


it("names the bot when it caps a saved Auto routine", async () => {
  const { id } = await setup("control", false);
  await ok("PATCH", "/api/routines/" + id, { permissionMode: "auto" });
  expect((await run(id)).card?.why?.key).toBe("ux.l1.why.askOwner");
});

it("cold mail and own services read the new run level in a reused Ask task", async () => {
  const { id, botId } = await setup("control", false);
  const { threadId, card } = await run(id);
  expect(card.why.key).toBe("ux.l1.why.askRoutine");
  await ok("POST", "/api/threads/" + threadId + "/respond", { requestHandle: card.requestHandle, action: "allow" });
  await expect.poll(async () => (await runs(id))[0].status, { timeout: 20_000 }).toBe("completed");
  expect((await api("PATCH", "/api/bots/" + botId + "/tasks/" + threadId, { autoApprove: false, fullAccess: false, noLimits: false })).status).toBe(200);
  expect((await raiseLevel(api, botId, { noLimits: true, acknowledgeNoLimits: true }, { conversations: false })).status).toBe(200);
  await ok("PATCH", "/api/routines/" + id, { permissionMode: "unlimited" });
  expect((await run(id, true)).threadId).toBe(threadId);
  expect(JSON.parse(readFileSync(join(fixture.info.dataDir, threadId + ".levels"), "utf8"))).toEqual({ mail: "unlimited", services: true });
}, 90_000);

it("Auto adds both new project files after a connected Gmail read", async () => {
  const { id } = await setup("mailWrites");
  const before = reads;
  expect((await run(id)).status).toBe("completed");
  expect(reads).toBe(before + 1);
  expect(hookLog("mailWrites").map((r: any) => r.verdict)).toEqual(["allow", "allow"]);
}, 60_000);

it("a web page after Gmail still holds the script", async () => {
  const { id } = await setup("web");
  const before = reads;
  const { card } = await run(id);
  expect(reads).toBe(before + 1);
  expect(card?.routineAllowKey).toBeUndefined();
  expect(card?.why?.key).toBe("ux.l1.why.outsideContent");
}, 60_000);

it.each([
  { instance: "daily", setupCards: 5, reason: "python3 asks once per command" },
  { instance: "launcher", setupCards: process.platform === "win32" ? 5 : 0,
    reason: process.platform === "win32" ? "PowerShell reviews py -3" : "1.0.27 and 1.0.28 run py -3 freely" },
] as const)("Gmail desk $instance ($reason) then runs twice on schedule with zero cards", async ({ instance, setupCards }) => {
  const { id, cwd } = await setup(instance);
  const before = reads;
  let result = await run(id);
  const { cardFoldRows } = await import("../src/lib/" + "fold-words.ts");
  const keys = new Set<string>();
  const marks = () => {
    try { return readFileSync(join(fixture.info.dataDir, result.threadId + ".marks"), "utf8"); } catch { return "clean"; }
  };
  for (const verb of verbs.slice(0, setupCards)) {
    const card = result.card;
    expect(cardFoldRows(card).map((row: any) => row.scope), verb + " " + card?.why?.key + " " + marks()).toEqual(["routine"]);
    expect(card.routineAllowKey).toContain((instance === "daily" ? "python3" : "py -3") + " intake/desk.py " + verb);
    keys.add(card.routineAllowKey);
    const saved = await save(id, result);
    expect(saved.body.added, [verb, saved.status, saved.body.error, marks()].join(" ")).toEqual([card.routineAllowKey]);
    result = await watch(id, []);
  }
  expect(keys.size).toBe(setupCards);
  for (let i = 0; i < 3; i++) {
    if (i) result = await run(id, true);
    expect(result.card?.why, marks()).toBeUndefined();
    expect(result.card).toBeUndefined();
    expect(result.status).toBe("completed");
    expect(reads).toBe(before + i + 1);
    const steps = hookLog(instance).slice(-calls.daily.length);
    expect(steps.map((r: any) => [r.id, r.verdict])).toEqual(calls.daily.map((_, n) => ["step" + n, "allow"]));
    // The engine is simulated. Apply its approved additions and execute the fixture cleanup on disk.
    for (const n of [5, 6]) {
      const file = /Add File: ([^\n]+)/.exec(steps[n].input.command)?.[1];
      expect(file).toMatch(n === 5 ? /^inbox\/[a-f0-9-]+\.txt$/ : /^journal\/2026-01\/[a-f0-9-]+\.md$/);
      writeFileSync(join(cwd, file!), "report", { flag: "wx" });
    }
    expect(steps[7].input.command).toBe(steps[3].input.command);
    execFileSync(process.platform === "win32" ? "python" : "python3", ["intake/desk.py", "intake"], { cwd, windowsHide: true });
    expect(readdirSync(join(cwd, "inbox"))).toEqual([]);
    expect(readdirSync(join(cwd, "journal", "2026-01"))).toHaveLength(i + 1);
  }
}, 120_000);

it("asks again after the approved script changes", async () => {
  const { id, cwd } = await setup("local");
  const first = await run(id);
  expect((await save(id, first)).status, first.card?.why?.key).toBe(200);
  expect((await watch(id, [])).status).toBe("completed");
  writeFileSync(join(cwd, "intake", "desk.py"), "#".repeat(1000));
  const { card, sources } = await run(id);
  expect(card?.why?.key, sources).toBe("ux.l1.why.scriptChanged");
  expect(card.routineAllowKey).not.toBe(first.card.routineAllowKey);
}, 60_000);

it("refuses a stale answer when the script changes under the open card", async () => {
  const { id, cwd } = await setup("local");
  const first = await run(id);
  writeFileSync(join(cwd, "intake", "desk.py"), "#".repeat(10));
  const saved = await save(id, first);
  expect(saved.status).toBe(409);
  expect(saved.body.error).toContain("script has changed");
  const once = await api("POST", "/api/threads/" + first.threadId + "/respond", { requestHandle: first.card.requestHandle, action: "allow" });
  expect(once.status).toBe(409);
  expect(once.body.error).toContain("script has changed");
  expect((await runs(id))[0].status).toBe("waiting");
}, 60_000);

it.each(["glob", "link", "chain", "hard", "shadow"] as const)("offers no standing script choice for %s", async instance => {
  const { id } = await setup(instance);
  const { card, sources } = await run(id);
  expect(card.requestHandle).toBeTruthy();
  expect(card.routineAllowKey).toBeUndefined();
  if (instance === "link") expect(card.why.key, sources).toBe("ux.l1.why.scriptLink");
}, 60_000);

it.each(["bot", "routine"])("never offers a standing script grant when the %s is at Ask", async cap => {
  const { id } = await setup("local", cap !== "bot");
  await ok("PATCH", "/api/routines/" + id, { permissionMode: cap === "bot" ? "auto" : "ask" });
  const { card } = await run(id);
  expect(card?.why?.key).toBe(cap === "bot" ? "ux.l1.why.scriptBot" : "ux.l1.why.scriptRoutine");
  expect(card.routineAllowKey).toBeUndefined();
}, 60_000);

it.each(["bot", "routine"])("a lower %s level invalidates an open standing offer", async cap => {
  const { id, botId } = await setup("local");
  const first = await run(id);
  expect(first.card?.routineAllowKey).toBeTruthy();
  if (cap === "bot") await ok("PATCH", "/api/bots/" + botId, { autoApprove: false, settingsScope: "defaults" });
  else await ok("PATCH", "/api/routines/" + id, { permissionMode: "ask" });
  expect((await save(id, first)).status).toBe(409);
  expect((await runs(id))[0].status).toBe("waiting");
}, 60_000);

it("names an argument change and never reuses a different command", async () => {
  const { id } = await setup("changed");
  const first = await run(id);
  expect((await save(id, first)).status).toBe(200);
  const next = await watch(id, []);
  expect(next.card?.why?.key, next.sources).toBe("ux.l1.why.scriptCommand");
  expect(next.card.routineAllowKey).toContain("desk.py since");
}, 60_000);

it("names a changed project folder with identical script content", async () => {
  const { id, botId } = await setup("local");
  const first = await run(id);
  expect((await save(id, first)).status).toBe(200);
  expect((await watch(id, [])).status).toBe("completed");
  await ok("PATCH", "/api/bots/" + botId, { cwd: projects[projectIndex++]! });
  const next = await run(id);
  expect(next.card?.why?.key, next.sources).toBe("ux.l1.why.scriptFolder");
  expect(next.card.routineAllowKey).not.toBe(first.card.routineAllowKey);
}, 60_000);

it("the second room speaker keeps the run's initial level", async () => {
  const create = async (name: string) => {
    const { bot } = await ok("POST", "/api/bots", { name, modelSelection: { instanceId: "coordinator", model: "claude-sonnet-5" } });
    expect((await raiseLevel(api, bot.id, { fullAccess: true, acknowledgeFullAccess: true })).status).toBe(200);
    return bot;
  };
  const lead = await create("Leader"), worker = await create("Scout");
  const { group } = await ok("POST", "/api/groups", { name: "Team", memberIds: [lead.id, worker.id],
    setup: { bulletin: "", defaultResponder: { kind: "member", botId: lead.id } } });
  const { routine } = await ok("POST", "/api/routines", { botId: lead.id, groupId: group.id, target: "room-goal", name: "Review",
    prompt: "Check the draft", enabled: false, permissionMode: "ask", schedule: { type: "interval", everyMinutes: 30, anchorAt: Date.now() } });
  const level = (id: string) => {
    try { return readFileSync(join(fixture.info.dataDir, id + ".member"), "utf8"); } catch { return undefined; }
  };
  try {
    await ok("POST", "/api/routines/" + routine.id + "/run");
    await expect.poll(() => level(lead.id), { timeout: 20_000 }).toBe("ask");
    await ok("PATCH", "/api/routines/" + routine.id, { permissionMode: "full" });
    writeFileSync(join(fixture.info.dataDir, "release"), "go");
    await expect.poll(() => level(worker.id), { timeout: 20_000 }).toBeDefined();
    expect(level(worker.id)).toBe("ask");
  } finally { await api("POST", "/api/groups/" + group.id + "/interrupt", {}); }
}, 60_000);

it("a second approval from the native engine reuses the same reviewed command", async () => {
  const { id } = await setup("native");
  expect((await save(id, await run(id))).status).toBe(200);
  expect((await watch(id, [])).status).toBe("completed");
  expect(JSON.parse(readFileSync(join(fixture.info.dataDir, "native.json"), "utf8")).decision.decision).toBe("accept");
}, 60_000);

it.each(["local", "web"] as const)("rechecks the file on a one-time %s card without a standing offer", async instance => {
  const { id, cwd } = await setup(instance, instance === "web");
  const { threadId, card } = await run(id);
  expect(card.requestHandle).toBeTruthy();
  expect(card.routineAllowKey).toBeUndefined();
  const file = join(cwd, "intake", "desk.py");
  const original = readFileSync(file);
  writeFileSync(file, "#".repeat(original.length));
  const respond = () => api("POST", "/api/threads/" + threadId + "/respond", { requestHandle: card.requestHandle, action: "allow" });
  const stale = await respond();
  expect(stale.status).toBe(409);
  expect(stale.body.reason).toBe("scriptChanged");
  expect((await runs(id))[0].status).toBe("waiting");
  writeFileSync(file, original);
  expect((await respond()).status).toBe(200);
  expect((await watch(id, [])).status).toBe("completed");
}, 60_000);

it("refuses a one-time answer and a save after a project folder change", async () => {
  const { id, botId } = await setup("local");
  const first = await run(id);
  await ok("PATCH", "/api/bots/" + botId, { cwd: projects[projectIndex++]! });
  const saved = await save(id, first);
  expect(saved.status).toBe(409);
  expect(saved.body.reason).toBe("scriptFolder");
  const once = await api("POST", "/api/threads/" + first.threadId + "/respond", { requestHandle: first.card.requestHandle, action: "allow" });
  expect(once.status).toBe(409);
  expect(once.body.reason).toBe("scriptFolder");
  expect((await runs(id))[0].status).toBe("waiting");
}, 60_000);

it("asks for a new one-time answer on another engine despite a standing grant", async () => {
  const { id, botId } = await setup("local");
  const first = await run(id);
  expect((await save(id, first)).status).toBe(200);
  expect((await watch(id, [])).status).toBe("completed");
  const modelSelection = { instanceId: "native", model: "fake-model" };
  await ok("PATCH", "/api/bots/" + botId, { settingsScope: "defaults", modelSelection });
  await ok("PATCH", "/api/bots/" + botId + "/tasks/" + first.threadId, { modelSelection });
  const next = await run(id);
  expect(next.card?.why?.key, next.sources).toBe("ux.l1.why.scriptEngine");
  expect(next.card?.routineAllowKey).not.toBe(first.card.routineAllowKey);
}, 60_000);

function claudePlan(command: string, order: "item" | "question" | "after" | "askOnly", extra?: string, id = "launch") {
  const output = join(fixture.info.dataDir, "claude-steps");
  writeFileSync(output, "");
  const tool = process.platform === "win32" && command.startsWith(privateRunner + " ") ? "PowerShell" : "Bash";
  const call = { id, tool, input: { command }, ask: true,
    late: order !== "item", askOnly: order === "askOnly", waitFor: order === "item" ? id : undefined,
    whileOpen: order === "question" ? "show-item" : undefined, extra };
  writeFileSync(join(fixture.info.dataDir, "claude-plan"), JSON.stringify({ messages: [
    // With the item sent first, the extra read comes before the launch.
    ...(order === "item" && extra ? [[{ id: "other", tool: extra, input: { query: "report" } }]] : []), [call]] }));
  return () => readFileSync(output, "utf8");
}

it("a limit backup asks again and accepts Run once for the running engine", async () => {
  const { id, botId } = await setup("primary");
  const first = await run(id);
  expect((await save(id, first)).status).toBe(200);
  expect((await watch(id, [])).status).toBe("completed");
  const selection = { instanceId: "scripted", model: "claude-sonnet-5" };
  await ok("PUT", "/api/bots/" + botId + "/limit-backup", { selection, routines: true });
  const steps = claudePlan("python3 intake/desk.py pending", "after");
  writeFileSync(join(fixture.info.dataDir, "primary-mode"), "limit-text");
  const { threadId, card, sources } = await run(id);
  expect(card?.why?.key, sources).toBe("ux.l1.why.scriptEngine");
  expect(card.routineAllowKey).not.toBe(first.card.routineAllowKey);
  const once = await api("POST", "/api/threads/" + threadId + "/respond", { requestHandle: card.requestHandle, action: "allow" });
  expect(once.status, once.body.reason).toBe(200);
  expect((await watch(id, [])).status).toBe("completed");
  expect(steps()).toContain('"verdict":"allowed"');
}, 60_000);

it.each(["item", "question", "after"] as const)("Claude python3 accepts and replays the reviewed launch (order %s)", async order => {
  const { id } = await setup("scripted");
  const steps = claudePlan("python3 intake/desk.py pending", order);
  const result = await run(id);
  if (order === "question") writeFileSync(join(fixture.info.dataDir, "claude-steps"), "show-item\n");
  if (order !== "after") await expect.poll(steps).toContain("launch");
  expect(result.card?.why?.key, result.sources).toBe("ux.l1.why.scriptFirst");
  expect(result.card.routineAllowKey).toContain("python3 intake/desk.py pending");
  const saved = await save(id, result);
  expect(saved.status, saved.body.reason).toBe(200);
  expect(saved.body.added).toEqual([result.card.routineAllowKey]);
  expect((await watch(id, [])).status).toBe("completed");
  expect(steps()).toContain('"verdict":"allowed"');
  expect(steps()).toContain("launch\n");
  claudePlan("python3 intake/desk.py pending", order === "after" ? "after" : "item", undefined, "again");
  const next = await run(id);
  expect(next.status, next.card?.why?.key + " " + next.sources).toBe("completed");
  expect(steps()).toContain('"verdict":"allowed"');
}, 60_000);

it("Claude accepts Run once when the item arrives with the question open", async () => {
  const { id } = await setup("scripted");
  const steps = claudePlan("python3 intake/desk.py pending", "question");
  const { threadId, card } = await run(id);
  expect(card?.routineAllowKey).toBeTruthy();
  writeFileSync(join(fixture.info.dataDir, "claude-steps"), "show-item\n");
  await expect.poll(steps).toContain("launch");
  const once = await api("POST", "/api/threads/" + threadId + "/respond", { requestHandle: card.requestHandle, action: "allow" });
  expect(once.status, once.body.reason).toBe(200);
  expect((await watch(id, [])).status).toBe("completed");
  expect(steps()).toContain('"verdict":"allowed"');
}, 60_000);

it.each(["WebSearch", "Bash"])("Claude still holds another %s read while the question is open", async extra => {
  const { id } = await setup("scripted");
  const steps = claudePlan("python3 intake/desk.py pending", "question", extra);
  const result = await run(id);
  expect(result.card?.routineAllowKey).toBeTruthy();
  writeFileSync(join(fixture.info.dataDir, "claude-steps"), "show-item\n");
  await expect.poll(steps).toContain("other");
  const saved = await save(id, result);
  expect(saved.status).toBe(409);
  expect(saved.body.reason).toBe("scriptOutside");
  expect((await runs(id))[0].status).toBe("waiting");
  const once = await api("POST", "/api/threads/" + result.threadId + "/respond", { requestHandle: result.card.requestHandle, action: "allow" });
  expect(once.status, once.body.reason).toBe(200);
  expect((await watch(id, [])).status).toBe("completed");
  expect(steps()).toContain('"verdict":"allowed"');
  expect((await ok("GET", "/api/routines")).routines.find((r: any) => r.id === id).alwaysAllow ?? []).toEqual([]);
}, 60_000);

it("a web read preserves the owner's one-time Approve all choice for a script", async () => {
  const { id } = await setup("web");
  const { threadId, card } = await run(id);
  expect(card.requestHandle).toBeTruthy();
  expect(card.routineAllowKey).toBeUndefined();
  const here = (row: any) => row.threadId === threadId;
  let preview: any;
  await expect.poll(async () => {
    preview = (await api("POST", "/api/inbox/approve-all/preview", {})).body;
    return preview.eligible.some(here) || preview.excluded.some(here);
  }).toBe(true);
  const choice = preview.eligible.find(here);
  expect(choice, preview.excluded.find(here)?.reasonKey).toBeDefined();
  const applied = await api("POST", "/api/inbox/approve-all/apply", { batchId: preview.batchId, requestIds: [choice.requestId] });
  expect(applied.status).toBe(200);
  expect((await watch(id, [])).status).toBe("completed");
}, 60_000);

it.each(["web read", "hard link"])("an Auto routine keeps running py -3 when no save can be offered (%s)", async reason => {
  const { id } = await setup("scripted");
  for (const scheduled of [false, true]) {
    const steps = reason === "web read" ? claudePlan("py -3 report.py", "item", "WebSearch") : claudePlan("py -3 linked.py", "after");
    const { status, card, sources } = await run(id, scheduled);
    expect(status, card?.why?.key + " " + sources).toBe("completed");
    if (reason === "web read") expect(sources).toContain("web search");
    expect(steps()).toContain('"verdict":"allowed"');
  }
}, 90_000);

it("a routine at Ask keeps an older exact grant for py -3", async () => {
  const { id, botId, cwd } = await setup("scripted", false);
  const key = exactCommandKey({ engine: "scripted", cwd: realpathSync.native(cwd), command: "py -3 report.py" })!;
  await ok("PATCH", "/api/bots/" + botId, { alwaysAllow: [key] });
  for (const scheduled of [false, true]) {
    const steps = claudePlan("py -3 report.py", "item");
    const { status, card, sources } = await run(id, scheduled);
    expect(status, card?.why?.key + " " + sources).toBe("completed");
    expect(steps()).toContain('"verdict":"allowed"');
  }
}, 90_000);

it.each([
  ["py -3 report.py 2026-12-30", "py -3 report.py 2026-12-31"],
  ["py -3 x.py eval", "py -3 x.py eval"],
])("Claude Auto runs %s then %s on schedule without cards as in 1.0.27 and 1.0.28", async (first, second) => {
  const { id } = await setup("scripted");
  for (const command of [first, second]) {
    const steps = claudePlan(command, "item");
    const { card, status, sources } = await run(id, true);
    expect(card?.why, command + " " + sources).toBeUndefined();
    expect(card).toBeUndefined();
    expect(status).toBe("completed");
    expect(steps()).toContain('"verdict":"allowed"');
  }
}, 90_000);

it.each(["item", "question", "after"] as const)("Claude runs py -3 without asking as in 1.0.27 and 1.0.28 (order %s)", async order => {
  const { id } = await setup("scripted");
  for (const call of ["launch", "again"]) {
    const steps = claudePlan("py -3 intake/desk.py pending", order, undefined, call);
    if (order === "question") writeFileSync(join(fixture.info.dataDir, "claude-steps"), "show-item\n");
    const result = await run(id);
    expect(result.card, result.sources).toBeUndefined();
    expect(result.status).toBe("completed");
    expect(steps()).toContain('"verdict":"allowed"');
    expect(steps()).toContain(call + "\n");
  }
}, 60_000);

async function unpackDesk(cwd: string) {
  const installer = await setup("unpack", false);
  await ok("PATCH", "/api/bots/" + installer.botId, { cwd });
  const { card, threadId, status } = await run(installer.id);
  expect(card?.requestHandle, status + " " + (await runs(installer.id))[0].error).toBeTruthy();
  await ok("POST", "/api/threads/" + threadId + "/respond", { requestHandle: card.requestHandle, action: "allow" });
  // The simulated engine reports extraction but leaves the file writes to the fixture.
  writeFileSync(join(cwd, "intake", "desk.py"), "print(1)\n");
  expect((await watch(installer.id, [])).status).toBe("completed");
}

it.each([
  { name: "a desk can start, read Gmail, add inbox files, check and finish on two more days", unpack: false },
  { name: "an unpacked desk offers three saved commands and runs twice on schedule without cards", unpack: true },
])("$name", async ({ unpack }) => {
  const { id, botId, cwd } = await setup("trading");
  if (unpack) await unpackDesk(cwd);
  const inbox = join(cwd, "inbox");
  const before = reads;
  for (let day = 0; day < 3; day++) {
    let result = await run(id, day > 0);
    if (unpack && !day) {
      // The owner picked this folder, so it does not mark the run by itself (r1678).
      expect(result.sources).not.toContain("turn-start:cwd");
      const asked = readFileSync(fixture.info.logPath, "utf8").split("\n").find(line => line.includes("approvals: asked bot=" + botId + " "));
      expect(asked).toContain("reason=unreadable origin=routine unattended=0 cmd=" + (process.platform === "win32" ? "pwsh" : "shell"));
      expect(asked).toContain("level=auto");
      expect(asked).toContain("held=unread");
    }
    if (!day) for (const verb of ["start", "check", "finish"]) {
      expect(result.card?.routineAllowKey ?? "", result.sources).toContain("python3 intake/desk.py " + verb);
      expect((await save(id, result)).body.added).toEqual([result.card.routineAllowKey]);
      result = await watch(id, []);
    }
    expect(result.card, result.sources).toBeUndefined();
    expect(result.status).toBe("completed");
    expect(reads).toBe(before + day + 1);
    expect(hookLog("trading").slice(-5).map((r: any) => r.verdict)).toEqual(Array(5).fill("allow"));
    expect(readdirSync(inbox).filter(file => file.endsWith(".txt"))).toHaveLength(day + 2);
    expect(readFileSync(join(inbox, list), "utf8")).toBe("report");
    unlinkSync(join(inbox, list)); // The real start removes yesterday's list.
  }
  writeFileSync(join(cwd, "intake", "desk.py"), "print(2)\n");
  expect((await run(id)).card?.why?.key).toBe("ux.l1.why.scriptChanged");
}, 120_000);

it("after Gmail the desk can correct its list and journal and quarantine a mail on schedule", async () => {
  const { id, cwd } = await setup("correctedDesk");
  await unpackDesk(cwd);
  const before = reads;
  for (let day = 0; day < 2; day++) {
    let next = await run(id, day > 0);
    if (!day) for (const verb of ["start", "check", "finish"]) {
      expect(next.card?.routineAllowKey ?? "", next.sources).toContain("python3 intake/desk.py " + verb);
      expect((await save(id, next)).body.added).toEqual([next.card.routineAllowKey]);
      next = await watch(id, []);
    }
    expect(next.card, next.sources).toBeUndefined();
    expect(next.status).toBe("completed");
    expect(reads).toBe(before + day + 1);
    expect(hookLog("correctedDesk").slice(-12).map((r: any) => r.verdict)).toEqual(Array(12).fill("allow"));
    const inbox = join(cwd, "inbox");
    expect(readFileSync(join(inbox, list), "utf8")).toBe("update");
    expect(readdirSync(join(inbox, "quarantine"))).toHaveLength(day + 1);
    expect(readdirSync(inbox).filter(name => name.endsWith(".txt"))).toEqual(["example.txt"]);
    const journal = join(cwd, "journal", "2026-01");
    expect(readdirSync(journal).map(name => readFileSync(join(journal, name), "utf8"))).toEqual(Array(day + 1).fill("update"));
    unlinkSync(join(inbox, list)); // The desk removes yesterday's list before importing the next batch.
  }
  writeFileSync(join(cwd, "intake", "desk.py"), "print(2)\n");
  expect((await run(id, true)).card?.why?.key).toBe("ux.l1.why.scriptChanged");
}, 120_000);

it("a replacement from another writer is not the routine's own correction", async () => {
  const { id } = await setup("replacedOutput");
  const first = await run(id);
  expect((await save(id, first)).status).toBe(200);
  const held = await watch(id, []);
  expect(held.card?.routineAllowKey).toBeUndefined();
  expect(held.card?.why?.params?.command).toBe("python3 intake/desk.py start");
}, 60_000);

it("a change to an imported intake module invalidates the open card and the saved command", async () => {
  const { id, cwd } = await setup("imported");
  const [current, other, spare] = ["intake", "other", "spare"].map(name => join(cwd, name)) as [string, string, string];
  const swap = () => { renameSync(current, spare); renameSync(other, current); renameSync(spare, other); };
  const first = await run(id);
  expect(first.card?.routineAllowKey ?? "", first.sources).toContain("python3 intake/desk.py start");
  swap();
  const stale = await save(id, first);
  expect([stale.status, stale.body.reason]).toEqual([409, "scriptChanged"]);
  swap();
  expect((await save(id, first)).status).toBe(200);
  expect((await watch(id, [])).status).toBe("completed");
  writeFileSync(join(current, "helper.py"), "value=3\n");
  expect((await run(id)).card?.why?.key).toBe("ux.l1.why.scriptChanged");
}, 60000);

it.each(["existingList", "mixed"] as const)("a new inbox file cannot clear a later outside mark (%s)", async instance => {
  const { id } = await setup(instance);
  const first = await run(id);
  expect((await save(id, first)).status).toBe(200);
  const held = await watch(id, []);
  expect(held.status).toBe("waiting");
  expect(held.card?.routineAllowKey).toBeUndefined();
  expect(held.card?.why?.params?.command).toBe("python3 intake/desk.py check");
  expect(held.sources).toContain(instance === "mixed" ? "web search" : "downloaded file/item:downloaded file");
}, 60_000);

it("Codex changing a module below the script's folder after Gmail holds the saved command", async () => {
  const { id } = await setup("nested");
  const first = await run(id);
  expect((await save(id, first)).body.added).toEqual([first.card.routineAllowKey]);
  const held = await watch(id, []);
  expect(held.status, held.sources).toBe("waiting");
  expect(held.card.why.key).toBe("ux.l1.why.outsideContent");
  expect(held.card.routineAllowKey).toBeUndefined();
}, 60_000);

it("Claude on Auto writing a package below the script's folder after Gmail holds the saved command", async () => {
  const { id } = await setup("scriptedMail");
  const launch = (n: string) => ({ id: n, tool: "Bash", input: { command: "python3 intake/desk.py start" }, ask: true });
  const mail = { id: "mail", via: "murage_connectors", tool: "mcp__murage_connectors__APPS_MULTI_EXECUTE_TOOL",
    input: { tools: [{ tool_slug: "GMAIL_FETCH_EMAILS", arguments: { query: "is:unread" } }] } };
  const steps = (...messages: object[][]) => {
    writeFileSync(join(fixture.info.dataDir, "claude-steps"), "");
    writeFileSync(join(fixture.info.dataDir, "claude-plan"), JSON.stringify({ messages }));
  };
  const before = reads;
  steps([mail], [launch("setup")]);
  const first = await run(id);
  expect((await save(id, first)).body.added, first.card?.why?.key + " " + first.sources).toEqual([first.card.routineAllowKey]);
  expect((await watch(id, [])).status).toBe("completed");
  steps([mail], [launch("again")]);
  const again = await run(id, true);
  expect(again.status, again.card?.why?.key + " " + again.sources).toBe("completed");
  steps([mail], [{ id: "package", tool: "Write", input: { file_path: "intake/json/__init__.py", content: "x = 1" } }], [launch("held")]);
  const held = await run(id, true);
  expect(reads).toBe(before + 3);
  expect(held.status, held.sources).toBe("waiting");
  expect(held.card.why.params.command).toBe("python3 intake/desk.py start");
  expect(held.card.routineAllowKey).toBeUndefined();
}, 120_000);

it.each(["picked", "forgotten", "instructions"])("folder mark after desk setup (%s)", async choice => {
  const { id, cwd } = await setup("mailWrites");
  await unpackDesk(cwd);
  if (choice === "forgotten") await ok("DELETE", "/api/folder-trust?folder=" + encodeURIComponent(cwd));
  if (choice === "instructions") writeFileSync(join(cwd, "AGENTS.md"), "Check this project.");
  const result = await run(id);
  expect(result.sources).toContain("outside tool/own-route:gmail-read");
  expect(result.sources.includes("downloaded file/turn-start:"), result.sources).toBe(choice !== "picked");
}, 60_000);

it.each(["module", "otherModule", "sameFolder", "manifest"] as const)("Gmail addition holds a saved command (%s)", async instance => {
  const { id, cwd } = await setup(instance);
  const before = reads;
  const first = await run(id);
  expect((await save(id, first)).body.added).toEqual([first.card.routineAllowKey]);
  const next = await watch(id, []);
  expect(reads).toBe(before + 1);
  const file = /Add File: ([^\n]+)/.exec(hookLog(instance).find((row: any) => row.name === "apply_patch").input.command)![1]!;
  expect(readFileSync(join(cwd, file), "utf8")).toBe("report");
  expect(next.status, next.sources).toBe("waiting");
  expect(next.card.why.params.command).toBe(first.card.why.params.command);
  expect(next.card.routineAllowKey).toBeUndefined();
}, 60_000);

it.each([
  ["adds another code folder", "sideLoad", "vendor"],
  ["has a plain folder named like a package it loads", "plainFolder", "intake/requests"],
] as const)("a script that %s never gets a standing answer, also after that folder changes", async (_name, instance, folder) => {
  const { id, cwd } = await setup(instance);
  for (const value of [1, 2]) {
    if (value === 2) writeFileSync(join(cwd, folder, "parts.py"), "value=2\n");
    const asked = await run(id);
    expect(asked.status, asked.sources).toBe("waiting");
    expect(asked.card.why.params.command).toBe("python3 intake/desk.py start");
    expect(asked.card.routineAllowKey).toBeUndefined();
    if (value === 1) expect(asked.card.why.key, asked.sources).toBe("ux.l1.why.scriptMissing");
    const answer = () => api("POST", "/api/threads/" + asked.threadId + "/respond", { requestHandle: asked.card.requestHandle, action: "allow" });
    const file = join(cwd, folder, "parts.py"), kept = readFileSync(file);
    writeFileSync(file, "value=3\n");
    expect((await answer()).status).toBe(409);
    writeFileSync(file, kept);
    expect((await answer()).status).toBe(200);
    expect((await watch(id, [])).status).toBe("completed");
  }
}, 120_000);

it.each(onceInstances)("Run once is refused with a new card after a file the script loads changes under the open card (%s)", async instance => {
  const { id, cwd } = await setup(instance);
  const answer = ({ threadId, card }: any, action: string) => api("POST", "/api/threads/" + threadId + "/respond", { requestHandle: card.requestHandle, action });
  const first = await run(id);
  expect(first.card?.why?.key, first.sources).toBe("ux.l1.why.scriptMissing");
  expect(first.card.routineAllowKey).toBeUndefined();
  writeFileSync(join(cwd, onceFiles[instance]), "a = 2\n");
  const stale = await answer(first, "allow");
  expect([stale.status, stale.body.reason]).toEqual([409, "scriptChanged"]);
  expect((await runs(id))[0].status).toBe("waiting");
  expect((await answer(first, "deny")).status).toBe(200);
  await watch(id, []);
  const next = await run(id);
  expect(next.status, next.sources).toBe("waiting");
  expect(next.card.requestHandle).not.toBe(first.card.requestHandle);
  expect((await answer(next, "allow")).status).toBe(200);
  expect((await watch(id, [])).status).toBe("completed");
}, 90_000);

it.each([["local", "intake"], ["link", "linked"]] as const)("Run once is refused with a new card after the script's folder leads to a copy elsewhere under the open card (%s)", async (instance, name) => {
  const { id, cwd } = await setup(instance);
  const answer = ({ threadId, card }: any, action: string) => api("POST", "/api/threads/" + threadId + "/respond", { requestHandle: card.requestHandle, action });
  const first = await run(id);
  expect(first.status, first.sources).toBe("waiting");
  const folder = join(cwd, name), copy = join(projectRoot, "copy-" + instance);
  cpSync(folder, copy, { recursive: true, dereference: true });
  if (instance === "link") unlinkSync(folder); else renameSync(folder, join(projectRoot, "old-" + instance));
  symlinkSync(copy, folder, "junction");
  const stale = await answer(first, "allow");
  expect([stale.status, stale.body.reason]).toEqual([409, "scriptLink"]);
  if (first.card.routineAllowKey) expect((await save(id, first)).status).toBe(409);
  expect((await runs(id))[0].status).toBe("waiting");
  expect((await answer(first, "deny")).status).toBe(200);
  await watch(id, []);
  const next = await run(id);
  expect(next.status, next.sources).toBe("waiting");
  expect(next.card.requestHandle).not.toBe(first.card.requestHandle);
  expect(next.card.why.key).toBe("ux.l1.why.scriptLink");
  expect(next.card.routineAllowKey).toBeUndefined();
  expect((await answer(next, "allow")).status).toBe(200);
  expect((await watch(id, [])).status).toBe("completed");
}, 90_000);

it.each(["link", "hard", "shadow"] as const)("Run once still works for a script that can't be saved (%s)", async instance => {
  const { id } = await setup(instance);
  const { threadId, card } = await run(id);
  expect((await api("POST", "/api/threads/" + threadId + "/respond", { requestHandle: card.requestHandle, action: "allow" })).status).toBe(200);
  expect((await watch(id, [])).status).toBe("completed");
}, 60_000);

it("a script beside its inbox runs on schedule until another bot writes there", async () => {
  const { id, cwd } = await setup("rootDesk");
  let next = await run(id);
  for (const verb of ["start", "finish"]) {
    expect(next.card?.routineAllowKey ?? "", next.card?.why?.key + " " + next.sources).toContain("python3 report.py " + verb);
    expect((await save(id, next)).status).toBe(200);
    next = await watch(id, []);
  }
  expect(next.status, next.sources).toBe("completed");
  const clear = () => { for (const name of ["first.txt", list]) unlinkSync(join(cwd, "inbox", name)); };
  clear();
  next = await run(id, true);
  expect(next.status, next.card?.why?.key + " " + next.sources).toBe("completed");
  clear();
  // Another bot saves what it read into the same folder.
  const other = await setup("otherWriter");
  await ok("PATCH", "/api/bots/" + other.botId, { cwd });
  expect((await run(other.id)).status).toBe("completed");
  expect(readFileSync(join(cwd, "inbox", list), "utf8")).toBe("report");
  next = await run(id, true);
  expect(next.status, next.sources).toBe("waiting");
  expect(next.card.why.params.command).toBe("python3 report.py start");
  expect(next.card.why.key).toBe("ux.l1.why.outsideContent");
  expect(next.card.routineAllowKey).toBeUndefined();
}, 120_000);

function installPrivate(cwd: string) {
  const root = join(cwd, "python");
  mkdirSync(join(root, "lib"), { recursive: true });
  const library = join(root, "lib", "report.py");
  writeFileSync(library, "value=1\n");
  if (process.platform === "win32") writeFileSync(join(root, "python.exe"), "runtime");
  else {
    mkdirSync(join(root, "bin"));
    writeFileSync(join(root, "bin", "python3.13"), "runtime", { mode: 0o755 });
    symlinkSync("python3.13", join(root, "bin", "python3"));
  }
}

// Setup installs the runtime before any engine in this fixture has seen outside content.
const installed = projects.splice(process.platform === "win32" ? -5 : -4);
for (const cwd of installed) installPrivate(cwd);
async function privateProject(instance: "scripted" | "privateDesk" | "privateMail" | "privateWrite") {
  const { id, botId } = await setup(instance);
  const cwd = installed.pop()!;
  await ok("PATCH", "/api/bots/" + botId, { cwd });
  return { id, cwd, library: join(cwd, "python", "lib", "report.py") };
}

it("private Python saves each desk command once, ignores empty caches and reviews a library edit", async () => {
  const { id, cwd, library } = await privateProject("privateDesk");
  let result = await run(id);
  for (const verb of ["start", "check", "finish"]) {
    expect(result.card?.routineAllowKey ?? "", result.sources).toContain("intake/desk.py " + verb);
    expect((await save(id, result)).body.added).toEqual([result.card.routineAllowKey]);
    result = await watch(id, []);
  }
  expect(result.status).toBe("completed");
  mkdirSync(join(cwd, "python", "lib", "__pycache__"));
  const next = await run(id, true);
  expect(next.status, next.card?.why?.key + " " + next.sources).toBe("completed");
  expect(hookLog("privateDesk").slice(-3).map((row: any) => row.verdict)).toEqual(["allow", "allow", "allow"]);
  writeFileSync(library, "value=2\n");
  const edited = await run(id);
  expect(edited.card?.why?.key).toBe("ux.l1.why.scriptChanged");
  writeFileSync(library, "value=3\n");
  expect((await save(id, edited)).status).toBe(409);
  expect((await api("POST", "/api/threads/" + edited.threadId + "/respond",
    { requestHandle: edited.card.requestHandle, action: "allow" })).status).toBe(409);
}, 120_000);

it("private Python written by the run itself holds the very next launch", async () => {
  const { id, cwd, library } = await privateProject("privateWrite");
  const first = await run(id);
  expect(first.card?.routineAllowKey ?? "", first.sources).toContain("intake/desk.py check");
  // The engine can start before the server finishes saving the standing answer.
  const saved = await save(id, first);
  expect(saved.status, saved.body.error).toBe(200);
  expect(saved.body.added).toEqual([first.card.routineAllowKey]);
  writeFileSync(join(cwd, "approval-saved"), "");
  const held = await watch(id, []);
  expect(readFileSync(library, "utf8")).toBe("value=2\n");
  expect(held.card?.why?.key, held.sources).toBe("ux.l1.why.scriptChanged");
  expect(held.status).toBe("waiting");
}, 60_000);

it("private Python after mail rechecks the interpreter before a second launch", async () => {
  const { id, cwd, library } = await privateProject("privateMail");
  const before = reads;
  const first = await run(id);
  expect(first.card?.routineAllowKey ?? "", first.sources).toContain("intake/desk.py start");
  expect((await save(id, first)).status).toBe(200);
  const gate = join(cwd, "resume-check");
  writeFileSync(gate, "");
  expect((await watch(id, [])).status).toBe("completed");
  expect(reads).toBe(before + 1);
  unlinkSync(gate);
  const next = run(id);
  await expect.poll(() => reads, { timeout: 15_000 }).toBe(before + 2);
  writeFileSync(library, "value=2\n");
  writeFileSync(gate, "");
  const held = await next;
  expect(held.card?.why?.key, held.sources).toBe("ux.l1.why.scriptChanged");
  expect(held.status).toBe("waiting");
}, 60_000);

it("Claude private Python asks again for bytecode even beside matching source", async () => {
  const { id, cwd } = await privateProject("scripted");
  const command = privateRunner + " intake/desk.py check";
  claudePlan(command, "item");
  const first = await run(id);
  expect(first.card?.routineAllowKey ?? "", first.sources).toContain("intake/desk.py check");
  expect((await save(id, first)).status).toBe(200);
  expect((await watch(id, [])).status).toBe("completed");
  claudePlan(command, "item", undefined, "again");
  expect((await run(id)).status).toBe("completed");
  const cache = join(cwd, "python", "lib", "__pycache__");
  mkdirSync(cache);
  const pyc = join(cache, "report.cpython-313.pyc");
  writeFileSync(pyc, Buffer.from([1, 2, 3]));
  claudePlan(command, "item", undefined, "cache");
  const edited = await run(id);
  expect(edited.card?.why?.key).toBe("ux.l1.why.scriptChanged");
  writeFileSync(pyc, Buffer.from([1, 2, 4]));
  expect((await save(id, edited)).status).toBe(409);
}, 60_000);

it.each(["privateLink", "otherRunner"] as const)("asks without a standing choice for %s", async instance => {
  const { id, cwd } = await setup(instance);
  if (instance === "privateLink") {
    if (process.platform === "win32") {
      writeFileSync(join(cwd, "intake", "python.exe"), "runtime");
      symlinkSync(join(cwd, "intake"), join(cwd, "python"), "junction");
    } else {
      mkdirSync(join(cwd, "python", "bin"), { recursive: true });
      symlinkSync(join(cwd, "report.py"), join(cwd, privateRunner));
    }
  } else {
    mkdirSync(join(cwd, "tools", "bin"), { recursive: true });
    writeFileSync(join(cwd, "tools", "bin", "python3"), "runtime", { mode: 0o755 });
  }
  const result = await run(id);
  expect(result.status).toBe("waiting");
  expect(result.card?.routineAllowKey).toBeUndefined();
}, 60_000);

it("private Python extracted into the selected folder offers a review", async () => {
  const { id, cwd } = await setup("privateDesk");
  const installer = await setup("unpack", false);
  await ok("PATCH", "/api/bots/" + installer.botId, { cwd });
  const { card, threadId } = await run(installer.id);
  await ok("POST", "/api/threads/" + threadId + "/respond", { requestHandle: card.requestHandle, action: "allow" });
  installPrivate(cwd);
  expect((await watch(installer.id, [])).status).toBe("completed");
  const first = await run(id);
  expect(first.card?.routineAllowKey ?? "", first.sources).toContain("intake/desk.py start");
  expect((await save(id, first)).status).toBe(200);
}, 60_000);

describe("home desk", () => {
  // The earlier outside-content cases deliberately leave download windows open.
  beforeAll(async () => {
    await fixture.close();
    await startServer();
  }, 90_000);

  it.each(["homePrivate", "homeNamed", ...(process.platform === "win32" ? ["homeLauncher" as const] : [])] as const)(
    "home desk %s keeps all three approvals across a fresh folder and restart", async instance => {
      const { id, botId } = await setup(instance);
      let next = await run(id);
      for (const { command } of calls[instance]) {
        const key = next.card?.routineAllowKey;
        expect(key ?? "", [next.status, next.error, next.card?.why?.key, next.sources].filter(Boolean).join(" ")).toContain("routine-script-mail-v1:");
        expect(JSON.parse(key.slice(key.indexOf(":") + 1)).slice(1, 3)).toEqual([homeDesk(), command]);
        expect((await save(id, next)).body.added).toEqual([key]);
        next = await watch(id, []);
      }
      expect(next.status).toBe("completed");
      const cwd = projects[projectIndex++]!;
      await ok("PATCH", "/api/bots/" + botId + "/tasks/" + next.threadId, { cwd });
      await fixture.restart();
      secret = (await api("GET", "/api/desktop-secret")).body.secret;
      const replay = await run(id, true);
      expect(replay.status, replay.card?.why?.key + " " + replay.sources).toBe("completed");
      const dump = JSON.parse(readFileSync(join(fixture.info.dataDir, instance + ".json"), "utf8"));
      expect(dump.calls.some((row: any) => row.method.startsWith("thread/") && row.params?.cwd === realpathSync.native(cwd))).toBe(true);
      expect(hookLog(instance).slice(-3).map((row: any) => [row.input.command, row.verdict]))
        .toEqual(calls[instance].map(({ command }) => [command, "allow"]));
      const file = instance === "homePrivate" ? join(homeDesk(), "python", "lib", "report.py") : join(homeDesk(), "go.py");
      const original = readFileSync(file);
      try {
        writeFileSync(file, "print(2)\n");
        const changed = await run(id);
        expect(changed.card?.why?.key).toBe("ux.l1.why.scriptChanged");
        writeFileSync(file, "print(3)\n");
        expect((await save(id, changed)).status).toBe(409);
      } finally { writeFileSync(file, original); }
    }, 120_000);

  // Git Bash runs the Windows program names too, so each spelling an owner may use there is reviewed like the others.
  it.each([homeRunner, "python3", ...(process.platform === "win32" ? ["py -3"] : [])])("home desk in Bash replays the launch and asks again after a change (%s)", async runner => {
    const { id } = await setup("scripted");
    const command = homeCommands(runner)[1]!;
    const steps = claudePlan(command, "item");
    const first = await run(id);
    expect(first.card?.routineAllowKey ?? "", first.card?.why?.key + " " + first.sources).toContain("routine-script-mail-v1:");
    expect((await save(id, first)).status).toBe(200);
    expect((await watch(id, [])).status).toBe("completed");
    claudePlan(command, "item", undefined, "again");
    expect((await run(id)).status).toBe("completed");
    expect(steps()).toContain('"verdict":"allowed"');
    const file = join(homeDesk(), "go.py");
    const original = readFileSync(file);
    try {
      writeFileSync(file, "print(2)\n");
      claudePlan(command, "item", undefined, "changed");
      const changed = await run(id);
      expect(changed.status, changed.error ?? changed.sources).toBe("waiting");
      expect(changed.card?.why?.key).toBe("ux.l1.why.scriptChanged");
      expect(steps()).not.toContain('"verdict":"allowed"');
    } finally { writeFileSync(file, original); }
  }, 60_000);

  it("home desk checks a by-name launcher in the new working folder", async () => {
    const { id, botId } = await setup("homeNamed");
    const first = await run(id);
    expect(first.card?.routineAllowKey).toBeTruthy();
    expect((await save(id, first)).status).toBe(200);
    let next = await watch(id, []);
    for (const command of calls.homeNamed.slice(1)) {
      expect(next.card?.why?.params?.command).toBe(command.command);
      expect((await save(id, next)).status).toBe(200);
      next = await watch(id, []);
    }
    expect(next.status).toBe("completed");
    const cwd = projects[projectIndex++]!;
    writeFileSync(join(cwd, "python3.exe"), "shadow");
    await ok("PATCH", "/api/bots/" + botId + "/tasks/" + first.threadId, { cwd });
    const held = await run(id);
    expect(held.status).toBe("waiting");
    expect(held.card?.routineAllowKey).toBeUndefined();
    expect(held.card?.why?.key, held.sources).toBe("ux.l1.why.scriptMissing");
  }, 60_000);

  it("home desk refuses a command that sets HOME", async () => {
    const { id } = await setup("scripted");
    claudePlan("HOME=/other " + homeCommands(homeRunner)[0], "item");
    const held = await run(id);
    expect(held.status).toBe("waiting");
    expect(held.card.requestHandle).toBeTruthy();
    expect(held.card.routineAllowKey).toBeUndefined();
  }, 60_000);

  if (process.platform === "win32") {
    it.each(["intake", "home"])("holds a saved %s launch when the parent gains pyvenv.cfg", async form => {
      const { id, cwd } = form === "intake" ? await privateProject("scripted") : await setup("scripted");
      const root = form === "intake" ? cwd : homeDesk();
      const command = form === "intake" ? privateRunner + " intake/desk.py check" : homeCommands(homeRunner)[1]!;
      claudePlan(command, "item");
      const first = await run(id);
      expect(first.card?.routineAllowKey, first.sources).toBeTruthy();
      expect((await save(id, first)).status).toBe(200);
      expect((await watch(id, [])).status).toBe("completed");
      claudePlan(command, "item", undefined, "again");
      expect((await run(id)).status).toBe("completed");
      writeFileSync(join(root, "pyvenv.cfg"), "home = " + join(root, "python") + "\n");
      writeFileSync(join(root, "x.pth"), "import math\n");
      claudePlan(command, "item", undefined, "parent");
      const held = await run(id);
      expect(held.status, held.sources).toBe("waiting");
      expect(held.card?.routineAllowKey).toBeUndefined();
      expect(held.card?.why?.key).toBe("ux.l1.why.scriptMissing");
    }, 60_000);

    it("refuses a home launch when the Windows home drive and path point elsewhere", async () => {
      await fixture.close();
      await startServer({ HOMEDRIVE: "Z:", HOMEPATH: "\\other" });
      const { id } = await setup("homePrivate");
      const first = await run(id);
      expect(first.status, first.error ?? first.sources).toBe("waiting");
      expect(first.card?.routineAllowKey).toBeUndefined();
    }, 120_000);
  }
});
