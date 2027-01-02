// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Ferrox Labs
// G03 A4 (design r4 7.1, 7.5 limit row, 7.6 A4): the 1.0.26 update line names a limit the project already has, "with Keep / Remove limit".
// Owners: the buttons, POST /api/groups/:id/project/limit and chooseProjectLimit = q1026-proj-ui; the boot step and the line's words =
// q1026-proj-core; rulings = MAIN. OPEN NO-OWNER none.
// Real path: 1.0.25-shaped data (a week limit of 120 min, 50 used; one project already paused by it) enters through a real restart into the
// update boot step (index.ts bootStep projects.update1026), then the real StoreProvider and GroupView show the line from the server, and the
// owner's press goes through the app's own projectClient to the booted server. Only the browser transport is pointed at the server.
// L1 Remove limit: the period budget is gone on the server, the pause it set is lifted, the line is answered, the page shows no buttons.
// L2 Keep: the budget stays exactly as it was, the line is answered, the page shows no buttons.
// L3 after another restart both answers hold: the pages offer neither button again and the removed limit has not come back.
// L4 (design r4 7.5 :403 "one already paused by its limit ... Remove limit makes the next hand-off run"): in a project whose limit is
// used up and which that limit paused, a held owner turn hands work to a teammate through the real POST /api/internal/ask-bot with its
// own comms token; the hand-off is refused with the limit's line; the owner presses Remove limit on the page; the next hand-off from
// the same turn starts the teammate's turn.
// L5 (design r4 6.7 state ii, 7.6 routine row "shows the one line, and Run now starts exactly one run"; P04 step 0 item 3, handed over by
// q1026-proj-core FIXR :22025): a routine whose card run 1.0.25 left queued is cancelled by the update and its thread says so; the owner
// presses Run now on that line on the page and the server holds exactly one new run of that routine, started by hand.
// Owners: [Run now] on the line and L5 = q1026-proj-ui; step 0 and the line's words = q1026-proj-core.
// L5F (q1026-proj-core FIXR :23684 Medium): the same line when the routine's random id is one the secret scan reads as a secret (about 1 in
// 5,000 UUIDs). The line is a bot row, so the transcript route scans it, and a hit used to mask every sibling: the words came back
// "«redacted»" and Run now carried a masked id. The id is the exact UUID shape at murage.routineId (server/transcript-page.ts HOST_ID_SHAPES).
// L6-L9 (design r4 5 rule 5, 7.5 rows :399 :402; P04 "existing projects switch with a Keep asking line"): a 1.0.25 project at Ask with no
// listed folders is switched and its line offers [Keep asking] [OK]; one that lists another folder stays at Ask and offers [Turn on]
// [Keep asking]. L6 Keep asking: the record says keep asking, the project is at Ask on the server, the line reads "Bots ask before every
// change in this project."; L7 OK: nothing changes but the answer; L8 Turn on: the project works without asking; L9 after a restart every
// answer holds and no button comes back. Owners: the buttons, POST /api/groups/:id/project/update-ask and chooseProjectAsk = q1026-proj-ui.
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { act, createElement as h, useEffect } from "react";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { cleanup, installDOMHarness, mount } from "../testing/dom-harness";
import { StoreProvider, useStore, type Message } from "../state/store";
import { budgetPeriodStart } from "../../server/project-budget-period";
import { launchVerificationServer, type VerificationServer } from "../../scripts/control-murage.ts";
import { withTurnSecrets } from "../../server/testing/fixture-dump.ts";

vi.mock("./CallControls", () => ({ CallBarStrip: () => null, GroupCallButton: () => null, CallOverlaySlot: () => null, CallOverlay: () => null, CallButton: () => null, CallStatus: () => null }));
vi.mock("./ChatHeader", () => ({ ChatHeader: () => null }));
vi.mock("./PendingApprovalQueue", () => ({ PendingApprovalQueue: () => null }));
vi.mock("./PushToTalk", () => ({ PushToTalk: () => null, browserPushToTalkFacts: () => ({}) }));
const { GroupView } = await import("./GroupView");

const posixOnly = describe.skipIf(process.platform === "win32");
const transport = globalThis.fetch;
let server: VerificationServer, headers: Record<string, string>, base = "", restore: () => void, botId = "", helperId = "", routineId = "";
// A random UUID the secret scan flags (server/transcript-page.test.ts q1023-skillflake list), so L5F is deterministic.
const flaggedRoutineId = "fae48247-5717-49fe-8385-c1ee65db5d13";
type Key = "remove" | "keep" | "handoff" | "routine" | "flagged" | "asking" | "ok" | "turnon" | "stale" | "paused" | "roll" | "folders" | "unversioned" | "offline" | "unplug" | "swap" | "scope" | "direct" | "renew" | "raise" | "primary" | "minutes" | "tokens" | "unchanged" | "overnight" | "same" | "partial";
const projects: Record<Key, { id: string; threadId: string }> = {} as never;
const remote = async (method: string, path: string, body?: unknown) => {
  const response = await transport(`${server.info.url}${path}`, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const answer = await response.json() as any;
  if (response.status >= 300) throw new Error(`setup: ${method} ${path} answered ${response.status} ${JSON.stringify(answer)}`);
  return answer;
};
const login = async () => { headers = { "content-type": "application/json", "x-murage-surface": "desktop", "x-murage-surface-secret": ((await (await transport(`${server.info.url}/api/desktop-secret`)).json()) as { secret: string }).secret }; };
const settle = async (check: () => boolean | Promise<boolean>, ms = 15000) => {
  const end = Date.now() + ms;
  while (!(await check()) && Date.now() < end) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });
};
const button = (name: string) => [...document.querySelectorAll<HTMLButtonElement>('[data-testid="murage-row"] button')].find((el) => el.textContent?.trim() === name);
const press = async (el: HTMLElement | undefined) => { if (el) await act(async () => { el.click(); }); };
/** What the server holds for the project: its budgets (the gate reads the same rows), its run state, and the update line's answer. */
const held = async (key: Key) => {
  const { id, threadId } = projects[key];
  const project = await remote("GET", `/api/groups/${id}/project`);
  const line = ((await remote("GET", `/api/threads/${threadId}/messages?limit=200`)).messages as any[]).find((m) => m.id === `project-update-${id}`);
  return {
    budgets: (project.budgets as Array<{ period: string; maxWorkMinutes: number }>).map((b) => `${b.period} ${b.maxWorkMinutes}`),
    runState: project.settings.runState as string,
    limitLine: /This project has a limit of 120 min \(50 used\)\./.test(line?.text ?? ""),
    answer: line?.murage?.state ?? null,
  };
};
/** The fake engine's dump of `bot`'s turn whose prompt carries `marker` (every turn is kept in order: dumpLog); a line still being written is skipped. */
const turnDump = (bot: string, marker: string): any => {
  if (!existsSync(server.fixtureDumpLogPath)) return undefined;
  for (const row of readFileSync(server.fixtureDumpLogPath, "utf8").trim().split("\n").reverse()) {
    if (!row.includes(marker)) continue;
    let dump: any;
    try { dump = withTurnSecrets(JSON.parse(row)); } catch { continue; }
    if (dump?.mcpConfig?.mcpServers?.agents?.env?.MURAGE_BOT_ID === bot) return dump;
  }
  return undefined;
};
const finishTurn = (turn: any) => writeFileSync(join(server.fixtureFinishGateDir, String(turn.pid)), "finish");
/** A hand-off from the held room turn to the helper, as the bot's own tool sends it: its comms token, the room thread. */
const handOff = (turn: any, message: string) => transport(`${server.info.url}/api/internal/ask-bot`, {
  method: "POST", headers: { authorization: `Bearer ${turn.mcpConfig.mcpServers.agents.env.MURAGE_COMMS_TOKEN}`, "content-type": "application/json" },
  body: JSON.stringify({ fromBotId: botId, fromThreadId: projects.handoff.threadId, toBotId: helperId, message, depth: 0 }),
}).then(async (response) => JSON.stringify(await response.json()));
/** One hand-off: did the helper's turn start with it, and what did the route answer (if it answered before the helper started)? */
const tryHandOff = async (turn: any, marker: string) => {
  let answer: string | null = null;
  const sent = handOff(turn, `__fixture_hold_authority__ ${marker}`).then((text) => { answer = text; }, (error) => { answer = `failed ${String(error)}`; });
  const end = Date.now() + 25000;
  while (!/Budget reached|^failed /.test(answer ?? "") && !turnDump(helperId, marker) && Date.now() < end) await new Promise((resolve) => setTimeout(resolve, 100));
  const helperTurn = turnDump(helperId, marker);
  if (helperTurn) { finishTurn(helperTurn); await sent; }
  return { helperRan: Boolean(helperTurn), limitRefused: /Budget reached/.test(answer ?? "") };
};
/** The work sentence's answer as the server holds it: the project's work profile, the record's keepAsking, the line's words and answer. */
const askHeld = async (key: Key) => {
  const { id, threadId } = projects[key];
  const project = await remote("GET", `/api/groups/${id}/project`);
  const line = ((await remote("GET", `/api/threads/${threadId}/messages?limit=200`)).messages as any[]).find((m) => m.id === `project-update-${id}`);
  const record = JSON.parse(readFileSync(join(server.info.dataDir, "project-updates.json"), "utf8"))[id];
  return { profile: project.settings.workProfile as string, keepAsking: record?.keepAsking ?? null, text: String(line?.text ?? "").split(".")[0], answered: line?.murage?.answered ?? null, revision: project.settings.revision as number };
};
/** The held answer without its revision, and how many settings writes the press made (OK makes none). */
const plain = ({ revision: _revision, ...rest }: Awaited<ReturnType<typeof askHeld>>) => rest;
const writes = (before: { revision: number }, after: { revision: number }) => after.revision - before.revision;
const askShown = () => ({ keepAsking: Boolean(button("Keep asking") || button("Always ask") || button("Ask me first")), ok: Boolean(button("Got it")), turnOn: Boolean(button("Work without asking")) });
const SWITCHED = "This project now uses the new layout", ASKS = "Bots ask before every change in this project";
const shown = () => ({ keep: Boolean(button("Keep limit")), remove: Boolean(button("Remove limit") || button("Change limit")), removedNote: document.body.textContent?.includes("Limit removed") ?? false });

// The browser's EventSource, read over the real transport (project-page-1026.store.server.dom.test.ts does the same).
class BrowserEvents {
  onopen: (() => void) | null = null; onerror: (() => void) | null = null;
  onmessage: ((event: { data: string; lastEventId: string }) => void) | null = null;
  controller = new AbortController();
  static all: BrowserEvents[] = [];
  constructor(url: string) { BrowserEvents.all.push(this); void this.read(url); }
  async read(url: string) {
    try {
      const response = await transport(new URL(url, server.info.url), { signal: this.controller.signal });
      this.onopen?.();
      const reader = response.body!.getReader(), decoder = new TextDecoder();
      let buffer = "";
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) break;
        buffer += decoder.decode(chunk.value, { stream: true });
        let end: number;
        while ((end = buffer.indexOf("\n\n")) >= 0) {
          const block = buffer.slice(0, end); buffer = buffer.slice(end + 2);
          const id = block.split("\n").find((line) => line.startsWith("id: "))?.slice(4) ?? "";
          for (const line of block.split("\n")) if (line.startsWith("data: ")) this.onmessage?.({ data: line.slice(6), lastEventId: id });
        }
      }
    } catch (error) { if (!this.controller.signal.aborted) throw error; }
  }
  close() { this.controller.abort(); }
}

function Page({ id }: { id: string }) {
  const { state, dispatch } = useStore();
  const group = state.groups.find((row) => row.id === id);
  useEffect(() => { if (group) dispatch({ type: "select", id }); }, [Boolean(group)]);
  return group && !group.messagesUnloaded ? h(GroupView, { group }) : null;
}
/** Opens the project page and waits until the update line from the server is on it. */
const openPage = async (key: Key, line = "This project has a time limit", ready = "Change limit") => {
  vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) => transport(typeof input === "string" && input.startsWith("/") ? `${server.info.url}${input}` : input, init));
  vi.stubGlobal("EventSource", BrowserEvents);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("IntersectionObserver", class { observe() {} unobserve() {} disconnect() {} });
  mount(h(StoreProvider, null, h(Page, { id: projects[key].id })));
  await settle(() => document.body.textContent?.includes(line) ?? false);
  await settle(() => ready ? Boolean(button(ready)) : !!document.querySelector('[data-testid="murage-row"] bdi'), 3000);
  console.log("PAGE_EVIDENCE", key, JSON.stringify({ line: document.body.textContent?.includes(line) ?? false, ...shown() }));
};

posixOnly("G03 A4: Keep / Remove limit on the 1.0.26 update line, through the real store and the booted server", () => {
  beforeAll(async () => {
    server = await launchVerificationServer(process.env, undefined, { dumpLog: true, instrumentationSource: `
      const { existsSync, readFileSync } = await import("node:fs");
      const clock = process.env.MURAGE_DATA_DIR + "/limit-clock";
      const wall = Date.now;
      Date.now = () => existsSync(clock) ? Number(readFileSync(clock, "utf8")) : wall();
    ` }).catch((error: Error) => { const log = /see (\S+)$/.exec(error.message)?.[1]; throw new Error(`${error.message}\n${log ? readFileSync(log, "utf8").slice(-3000) : ""}`); });
    await login();
    base = realpathSync.native(mkdtempSync(join(tmpdir(), "proj-limit-")));
    const modelId = (await remote("GET", "/api/instances")).instances.find((i: any) => i.instanceId === "verification").models.options[0].id;
    botId = (await remote("POST", "/api/bots", { name: "Member", modelSelection: { instanceId: "verification", model: modelId } })).bot.id;
    await remote("PATCH", `/api/bots/${botId}`, { computer: "off", browser: false, composio: false, autoReview: "off", autoApprove: false });
    helperId = (await remote("POST", "/api/bots", { name: "Helper", modelSelection: { instanceId: "verification", model: modelId } })).bot.id;
    await remote("PATCH", `/api/bots/${helperId}`, { computer: "off", browser: false, composio: false, autoReview: "off", autoApprove: false });
    // 1.0.25 projects as its legacy route writes them (project-update-1026-api.test.ts oldProject)
    for (const key of ["remove", "keep", "handoff", "routine", "flagged", "asking", "ok", "turnon", "stale", "paused", "roll", "folders", "unversioned", "offline", "unplug", "swap", "scope", "direct", "renew", "raise", "primary", "minutes", "tokens", "unchanged", "overnight", "same", "partial"] as const) {
      const room = (await remote("POST", "/api/groups", { name: `Limit ${key}`, memberIds: key === "handoff" ? [botId, helperId] : [botId], setup: { bulletin: "", defaultResponder: { kind: "member", botId } } })).group;
      await remote("PATCH", `/api/groups/${room.id}`, { channelProject: { goal: `Limit ${key}` } });
      const folder = join(base, key); mkdirSync(folder);
      await remote("PATCH", `/api/groups/${room.id}`, { cwd: folder });
      projects[key] = { id: room.id, threadId: room.threadId };
    }
    // L5: the routine the missed line names (no schedule fires while the test runs)
    routineId = (await remote("POST", "/api/routines", { name: "Morning digest", prompt: "L5 routine run", botId, enabled: false, schedule: { type: "interval", everyMinutes: 30, anchorAt: Date.now() }, timeoutMinutes: 20, permissionMode: "ask" })).routine.id;
    // L5F: a second routine, its id swapped for a flagged UUID while the server is stopped (every data file that names it)
    const drawnId = (await remote("POST", "/api/routines", { name: "Evening digest", prompt: "L5F routine run", botId, enabled: false, schedule: { type: "interval", everyMinutes: 30, anchorAt: Date.now() }, timeoutMinutes: 20, permissionMode: "ask" })).routine.id as string;
    // the data folder as 1.0.25 leaves it: a week limit of 120 min with 50 used; the 'remove' project was already paused by it
    await server.stop();
    const swapped: string[] = [];
    const swap = (dir: string): void => { for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) { swap(path); continue; }
      const text = readFileSync(path, "latin1");
      if (!text.includes(drawnId)) continue;
      if (/\.db(-wal|-shm)?$/.test(entry.name)) throw new Error(`setup: ${entry.name} names the routine id`);
      writeFileSync(path, text.split(drawnId).join(flaggedRoutineId), "latin1"); swapped.push(entry.name);
    } };
    swap(server.info.dataDir);
    if (!swapped.includes("routines.json")) throw new Error(`setup: routines.json did not name the routine (${swapped.join(",")})`);
    const now = Date.now(), week = budgetPeriodStart("week", "UTC", now);
    const db = new DatabaseSync(join(server.info.dataDir, "messages.db"));
    for (const [i, key] of (["remove", "keep", "stale", "paused", "roll", "unversioned", "direct", "renew", "raise"] as const).entries()) {
      const { id, threadId } = projects[key];
      db.prepare("INSERT INTO project_budgets (id,group_id,goal_id,period,tz,period_start,max_work_minutes,max_tokens,created_at) VALUES (?,?,NULL,'week','UTC',?,120,300000000,?)").run(`limit-budget-${i < 2 ? i : key}`, id, week, week - 86_400_000);
      db.prepare("INSERT INTO usage_ledger (settle_key,group_id,bot_id,thread_id,engine,tokens_reported,charge_kind,work_ms,ok,at) VALUES (?,?,?,?,'claude',0,'none',?,1,?)").run(`turn:limit-${i < 2 ? i : key}`, id, botId, threadId, 50 * 60_000 + 20_000, Math.min(week + 1000, now));
    }
    db.prepare("UPDATE project_settings SET run_state='paused', run_state_reason='Budget reached: 2h of 2h. Raise it or stop.' WHERE group_id=?").run(projects.remove.id);
    for (const key of ["minutes", "tokens", "unchanged", "overnight", "same", "partial"] as const) {
      const { id, threadId } = projects[key];
      db.prepare("INSERT INTO usage_ledger (settle_key,group_id,bot_id,thread_id,engine,tokens_reported,input,charge_kind,work_ms,ok,at) VALUES (?,?,?,?,'claude',1,600,'none',?,1,?)").run("turn:" + key, id, botId, threadId, 130 * 60000, now);
      if (key === "same" || key === "partial") continue;
      db.prepare("INSERT INTO project_budgets (id,group_id,period,tz,period_start,max_work_minutes,max_tokens,state,created_at) VALUES (?,?,'week','UTC',?,120,300000000,'paused',?)").run("limit-" + key, id, week, week - 86400000);
      db.prepare("UPDATE project_settings SET run_state='paused',run_state_reason='Budget reached: 130 min of 120 min.' WHERE group_id=?").run(id);
    }
    // 'handoff': the same week limit, used up (130 of 120 min), and the project paused by it
    db.prepare("INSERT INTO project_budgets (id,group_id,goal_id,period,tz,period_start,max_work_minutes,max_tokens,created_at) VALUES (?,?,NULL,'week','UTC',?,120,300000000,?)").run("limit-budget-2", projects.handoff.id, week, week - 86_400_000);
    db.prepare("INSERT INTO usage_ledger (settle_key,group_id,bot_id,thread_id,engine,tokens_reported,charge_kind,work_ms,ok,at) VALUES (?,?,?,?,'claude',0,'none',?,1,?)").run("turn:limit-2", projects.handoff.id, botId, projects.handoff.threadId, 130 * 60_000, Math.min(week + 1000, now));
    db.prepare("UPDATE project_settings SET run_state='paused', run_state_reason='Budget reached: 2h of 2h. Raise it or stop.', work_profile='auto-in-roots' WHERE group_id=?").run(projects.handoff.id);
    // both places the update writes the line (project-updates.ts): 'remove' is at Ask and switched; 'keep' is not at Ask, so only its limit is told
    db.prepare("UPDATE project_settings SET work_profile='ask' WHERE group_id=?").run(projects.remove.id);
    db.prepare("UPDATE project_settings SET work_profile='auto-in-roots' WHERE group_id=?").run(projects.keep.id);
    // 'routine' (6.7 state ii, as project-update-1026-api.test.ts W-P04-MISSED stages it): the routine request made its card and is done,
    // its assign child is the queued thing; the routine_run activity names the routine
    const at = now - 60_000, routine = projects.routine;
    const request = db.prepare(`INSERT INTO room_requests (id,root_id,parent_id,group_id,verb,from_kind,to_bot_id,origin,root_thread_id,target_thread_id,audience_fingerprint,not_owner_audience,unattended,admission_key,state,created_at)
      VALUES (?,?,?,?,?,?,?,'server',?,?,'owner',0,1,?,?,?)`);
    request.run("l5-routine", "l5-routine", null, routine.id, "routine", "routine", botId, routine.threadId, routine.threadId, "routine:l5-run", "done", at);
    db.prepare("INSERT INTO project_activity (id,group_id,at,kind,actor,request_id,detail) VALUES ('l5-activity',?,?,'routine_run','server','l5-routine',?)").run(routine.id, at, JSON.stringify({ runId: "l5-run", threadId: routine.threadId, routineId, routineName: "Morning digest" }));
    request.run("l5-child", "l5-routine", "l5-routine", routine.id, "assign", "bot", botId, routine.threadId, null, "l5-child-key", "queued", at);
    const flagged = projects.flagged;
    request.run("l5f-routine", "l5f-routine", null, flagged.id, "routine", "routine", botId, flagged.threadId, flagged.threadId, "routine:l5f-run", "done", at);
    db.prepare("INSERT INTO project_activity (id,group_id,at,kind,actor,request_id,detail) VALUES ('l5f-activity',?,?,'routine_run','server','l5f-routine',?)").run(flagged.id, at, JSON.stringify({ runId: "l5f-run", threadId: flagged.threadId, routineId: flaggedRoutineId, routineName: "Evening digest" }));
    request.run("l5f-child", "l5f-routine", "l5f-routine", flagged.id, "assign", "bot", botId, flagged.threadId, null, "l5f-child-key", "queued", at);
    // L6-L9: three projects at Ask with no limit; 'turnon' lists one other work folder (1.0.25 asked there too), so it is offered, not switched
    for (const key of ["asking", "ok", "turnon"] as const) db.prepare("UPDATE project_settings SET work_profile='ask' WHERE group_id=?").run(projects[key].id);
    const other = join(base, "turnon-other"); mkdirSync(other);
    const stat = statSync(other, { bigint: true });
    db.prepare("UPDATE project_settings SET work_roots=? WHERE group_id=?").run(JSON.stringify([{ path: other, dev: stat.dev.toString(), ino: stat.ino.toString(), label: "Work folder", addedAt: now - 86_400_000 }]), projects.turnon.id);
    db.prepare("UPDATE project_settings SET work_profile='ask',work_roots=? WHERE group_id=?").run(JSON.stringify([
      { path: join(server.info.dataDir, "removed-work-folders", "0-1"), dev: "0", ino: "0", label: "Removed", addedAt: now },
      { path: join(base, "missing"), dev: stat.dev.toString(), ino: stat.ino.toString(), label: "Missing", addedAt: now },
    ]), projects.folders.id);
    for (const key of ["offline", "unplug", "swap", "scope", "primary"] as const) {
      const roots = ["first", "second"].map(name => {
        const path = join(base, key + "-" + name);
        mkdirSync(path);
        const dir = statSync(path, { bigint: true });
        return { path, dev: String(dir.dev), ino: String(dir.ino), label: name, addedAt: now };
      });
      db.prepare("UPDATE project_settings SET work_profile='ask',work_roots=? WHERE group_id=?").run(JSON.stringify(roots), projects[key].id);
    }
    renameSync(join(base, "offline-second"), join(base, "offline-away"));
    db.close();
    const groups = join(server.info.dataDir, "groups.json"), old = new Set(Object.values(projects).map((project) => project.id));
    writeFileSync(groups, JSON.stringify((JSON.parse(readFileSync(groups, "utf8")) as any[]).map(({ projectModel, ...group }) => old.has(group.id) ? group : { projectModel, ...group }), null, 2));
    await server.restart();
    await login();
    // The project page is the roomsQueue surface (src/lib/project-client.ts projectSurfaceEnabled); the server holds the flags.
    await remote("PATCH", "/api/config", { features: { roomsQueue: true, projectsLead: true } });
    restore = installDOMHarness();
    Object.defineProperty(HTMLElement.prototype, "scrollTo", { configurable: true, value() {} });
    Object.defineProperty(HTMLElement.prototype, "scrollIntoView", { configurable: true, value() {} });
    window.matchMedia = vi.fn().mockImplementation((media: string) => ({ matches: false, media, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }));
  }, 180000);
  afterAll(async () => {
    restore?.(); Reflect.deleteProperty(HTMLElement.prototype, "scrollTo"); Reflect.deleteProperty(HTMLElement.prototype, "scrollIntoView");
    await server?.close(); if (base) rmSync(base, { recursive: true, force: true });
  });
  afterEach(() => { cleanup(); BrowserEvents.all.forEach((source) => source.close()); BrowserEvents.all = []; vi.unstubAllGlobals(); localStorage.clear(); });

  const dialog = () => document.querySelector('[role="dialog"]');
  const dialogButton = (name: string) => [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find(el => el.textContent?.trim() === name);
  const openLimit = async () => {
    await press(button("Change limit"));
    await settle(() => Boolean(dialog()?.querySelector('input[type="number"]')), 3000);
  };

  it("R3-settings opens the exact limit without changing its pause or answer", async () => {
    const before = await held("remove");
    await openPage("remove", "120", "Keep limit");
    await openLimit();
    expect({ direct: !!button("Remove limit"), remove: !!dialogButton("Remove limit"), minutes: dialog()?.querySelector("input")?.value, current: await held("remove") })
      .toEqual({ direct: false, remove: true, minutes: "120", current: before });
    expect(dialog()?.textContent).toContain("120 min a week");
    expect(dialog()?.textContent).toContain("300,000,000");
  }, 90000);

  it("R3-reached opens Settings at a reached limit without resuming work", async () => {
    await openPage("handoff", "This project reached its time limit", "Wait until Monday");
    await openLimit();
    expect({ direct: !!button("Remove limit and carry on"), remove: !!dialogButton("Remove limit"), state: await held("handoff") })
      .toMatchObject({ direct: false, remove: true, state: { budgets: ["week 120"], runState: "paused", answer: "open" } });
  }, 90000);

  it("R3-raise opens the reached limit even without an upgrade offer and saves through budget settings", async () => {
    const path = `/api/groups/${projects.raise.id}/project`;
    const { id, revision, periodStart } = (await remote("GET", path)).budgets[0];
    await remote("POST", path + "/limit", { choice: "keep", budgetId: id, expectedRevision: revision });
    await remote("PATCH", path + "/budget", { budgetId: id, periodStart, expectedRevision: revision, maxWorkMinutes: 45 });
    await openPage("raise", "This project reached its time limit", "Wait until Monday");
    await openLimit();
    const input = dialog()?.querySelector("input");
    if (input) {
      input.value = "180";
      await press(dialogButton("Save"));
      await settle(async () => (await held("raise")).budgets[0] === "week 180", 3000);
    }
    expect({ remove: !!dialogButton("Remove limit"), budgets: (await remote("GET", path)).budgets, answer: (await held("raise")).answer })
      .toMatchObject({ remove: false, budgets: [{ id, maxWorkMinutes: 180, maxTokens: 300000000 }], answer: "kept" });
  }, 90000);

  it.each(["direct", "renew"] as const)("R3-rollover %s rejects a stale removal before period evaluation", async key => {
    const path = `/api/groups/${projects[key].id}/project`;
    const { id, revision, periodStart } = (await remote("GET", path)).budgets[0];
    const db = new DatabaseSync(join(server.info.dataDir, "messages.db"));
    try {
      db.prepare("UPDATE project_budgets SET period_start=?,state='paused' WHERE id=?").run(periodStart - 7 * 86400000, id);
      db.prepare("UPDATE project_settings SET run_state='paused',run_state_reason='Budget reached: previous week' WHERE group_id=?").run(projects[key].id);
    } finally { db.close(); }
    const patch = key === "direct";
    const response = await transport(server.info.url + path + (patch ? "/budget" : "/limit"), { method: patch ? "PATCH" : "POST", headers,
      body: JSON.stringify({ budgetId: id, expectedRevision: revision, ...patch ? { remove: true } : { choice: "remove" } }) });
    expect({ status: response.status, budgets: (await remote("GET", path)).budgets, held: await held(key) })
      .toMatchObject({ status: 400, budgets: [{ id, maxTokens: 300000000 }], held: { runState: "paused", answer: "open" } });
    if (!patch) {
      const stale = await transport(server.info.url + path + "/limit", { method: "POST", headers, body: JSON.stringify({ budgetId: id, expectedRevision: revision, choice: "remove", periodStart: periodStart - 7 * 86400000 }) });
      expect(stale.status).toBe(409);
      expect(await held(key)).toMatchObject({ budgets: ["week 120"], runState: "paused", answer: "open" });
    }
  });

  it("R3-offline names the missing folder and offers neither answer", async () => {
    await openPage("offline", "If your project still has a board, open Project settings → Advanced → Board on your computer.", "");
    const text = document.querySelector('[data-testid="murage-row"]')?.textContent;
    expect({ missing: text?.includes(join(base, "offline-second")), unavailable: text?.includes("Unavailable"), ...askShown() })
      .toEqual({ missing: true, unavailable: true, turnOn: false, keepAsking: false, ok: false });
    expect(document.querySelector('[data-testid="murage-row"] button')).toBeNull();
    renameSync(join(base, "offline-away"), join(base, "offline-second"));
    expect(await askHeld("offline")).toMatchObject({ profile: "ask", answered: null });
    await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
    await settle(() => Boolean(button("Work without asking")), 3000);
    const card = button("Work without asking")?.closest("section");
    expect([...card?.querySelectorAll("bdi") ?? []].map(el => el.textContent)).toEqual(["offline", "offline-first", "offline-second"].map(name => join(base, name)));
    await press(button("Work without asking"));
    await settle(async () => (await askHeld("offline")).answered !== null, 3000);
    expect(await askHeld("offline")).toMatchObject({ profile: "auto-in-roots", answered: "turn-on" });
  }, 90000);

  it("R3-names shows the complete registered list on the card", async () => {
    await openPage("turnon", "This project has a new layout", "Work without asking");
    const card = button("Work without asking")?.closest("section");
    expect([...card?.querySelectorAll("bdi") ?? []].map(el => el.textContent)).toEqual([join(base, "turnon"), join(base, "turnon-other")]);
  }, 90000);

  it.each(["unplug", "swap", "scope", "primary"] as const)("R3-press %s refuses a changed folder set before writing the answer", async key => {
    const path = `/api/groups/${projects[key].id}/project`;
    await openPage(key, "This project has a new layout", "Work without asking");
    const before = await askHeld(key);
    const send = globalThis.fetch;
    const second = join(base, key === "primary" ? key : key + "-second");
    let status = 0;
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const action = String(input).endsWith(path + "/update-ask");
      if (action) {
        if (key === "scope") await remote("PUT", path + "/work-roots", { expectedRevision: before.revision, roots: [{ path: join(base, key + "-first") }, { path: join(base, "turnon-other") }] });
        else {
          renameSync(second, second + "-away");
          if (key === "swap") mkdirSync(second);
        }
      }
      const result = await send(input, init);
      if (action) status = result.status;
      return result;
    });
    await press(button("Work without asking"));
    await settle(() => status > 0, 3000);
    expect({ status, held: plain(await askHeld(key)) }).toEqual({ status: 409, held: plain(before) });
    if (key !== "scope") {
      await settle(() => !button("Work without asking"), 3000);
      expect(document.querySelector('[data-testid="murage-row"]')?.textContent).toContain(second);
      expect(button("Work without asking")).toBeUndefined();
    }
  }, 90000);

  it("R3-unlisted rejects an automatic switch without the displayed folders", async () => {
    const path = `/api/groups/${projects.turnon.id}/project/update-ask`;
    const result = await transport(server.info.url + path, { method: "POST", headers, body: JSON.stringify({ choice: "turn-on" }) });
    expect({ status: result.status, held: await askHeld("turnon") }).toMatchObject({ status: 409, held: { profile: "ask", answered: null } });
  });

  it("R3-scheduled coalesces manual presses around a scheduled occurrence", async () => {
    const at = Date.now() + 350;
    const { routine } = await remote("POST", "/api/routines", { name: "Midday digest", prompt: "Midday run", botId, enabled: true, schedule: { type: "once", at }, timeoutMinutes: 20, permissionMode: "ask" });
    const run = () => remote("POST", `/api/routines/${routine.id}/run`);
    const first = await run();
    await new Promise(resolve => setTimeout(resolve, Math.max(0, at - Date.now() + 10)));
    // A separate manual trigger wakes the scheduler when the occurrence is due.
    const wake = (await remote("POST", "/api/routines", { name: "Other", prompt: "Other run", botId, enabled: false, schedule: { type: "interval", everyMinutes: 30, anchorAt: at }, timeoutMinutes: 20, permissionMode: "ask" })).routine;
    await remote("POST", `/api/routines/${wake.id}/run`);
    const runs = async () => (await remote("GET", "/api/routines")).runs.filter((r: { routineId: string }) => r.routineId === routine.id);
    await settle(async () => (await runs()).length >= 2, 500);
    const between = await runs();
    const clock = join(server.info.dataDir, "limit-clock");
    try {
      // Keep the final press inside the coalescing window while the scheduler runs on wall time.
      writeFileSync(clock, String(first.run.createdAt + 500));
      const last = await run();
      expect({ between: between.map((r: { manual: boolean }) => r.manual), same: first.run.id === last.run.id, count: (await runs()).length })
        .toEqual({ between: [false, true], same: true, count: 2 });
    } finally { rmSync(clock, { force: true }); }
  });

  it("PC-split shows two named groups and live minutes on the updated project", async () => {
    await openPage("remove", "120");
    const rows = [...document.querySelectorAll('[data-testid="murage-row"] [role="group"]')];
    expect(rows.map(row => row.getAttribute("aria-label"))).toEqual(["This project has a new layout", "This project has a time limit"]);
    expect(rows[1]?.querySelector('[role="progressbar"]')?.getAttribute("aria-valuetext")).toBe("50 of 120 minutes used this week");
    expect(Boolean(button("Got it") && button("Keep limit"))).toBe(true);
  }, 90000);

  it("PC-facts provides the updated project's own limit facts", async () => {
    const { id, threadId } = projects.keep;
    const line = (await remote("GET", `/api/threads/${threadId}/messages?limit=200`)).messages.find((m: Message) => m.id === `project-update-${id}`);
    expect(line.murage).toMatchObject({ period: "week", maxWorkMinutes: 120 });
    expect((await remote("GET", `/api/groups/${id}/project`)).budgets[0].workMs).toBe(3020000);
  });

  it("L1 Remove limit in Settings removes the project's limit on the server and lifts the pause it set", async () => {
    const before = await held("remove");
    await openPage("remove");
    await openLimit();
    await press(dialogButton("Remove limit"));
    await settle(async () => (await held("remove")).answer !== "open");
    const after = await held("remove");
    await settle(() => !button("Keep limit") && !button("Remove limit"), 3000);
    console.log("L1_EVIDENCE", JSON.stringify({ before, after, page: shown() }));
    expect({ before, after, page: shown() }, "Remove limit: limit gone, pause lifted, line answered, no buttons left").toEqual({
      before: { budgets: ["week 120"], runState: "paused", limitLine: true, answer: "open" },
      after: { budgets: [], runState: "running", limitLine: true, answer: "removed" },
      page: { keep: false, remove: false, removedNote: true },
    });
  }, 90000);

  it("L2 Keep on the update line keeps the limit as it was and answers the line", async () => {
    const before = await held("keep");
    await openPage("keep");
    await press(button("Keep limit"));
    await settle(async () => (await held("keep")).answer !== "open");
    const after = await held("keep");
    await settle(() => !button("Keep limit") && !button("Remove limit"), 3000);
    console.log("L2_EVIDENCE", JSON.stringify({ before, after, page: shown() }));
    expect({ before, after, page: shown() }, "Keep: the limit stays, the line is answered, no buttons left").toEqual({
      before: { budgets: ["week 120"], runState: "running", limitLine: true, answer: "open" },
      after: { budgets: ["week 120"], runState: "running", limitLine: true, answer: "kept" },
      page: { keep: false, remove: false, removedNote: false },
    });
  }, 90000);

  it("L3 after a restart both answers hold: no button comes back and the removed limit stays removed", async () => {
    await server.restart();
    await login();
    const pages: Record<string, unknown> = {};
    for (const key of ["remove", "keep"] as const) { await openPage(key, key === "remove" ? "Limit removed." : "Limit kept.", "Project settings"); pages[key] = shown(); cleanup(); BrowserEvents.all.forEach((source) => source.close()); BrowserEvents.all = []; }
    const after = { remove: await held("remove"), keep: await held("keep") };
    console.log("L3_EVIDENCE", JSON.stringify({ after, pages }));
    expect({ after, pages }, "after a restart: answered lines, no buttons, the removed limit not back").toEqual({
      after: { remove: { budgets: [], runState: "running", limitLine: true, answer: "removed" }, keep: { budgets: ["week 120"], runState: "running", limitLine: true, answer: "kept" } },
      pages: { remove: { keep: false, remove: false, removedNote: true }, keep: { keep: false, remove: false, removedNote: false } },
    });
  }, 120000);

  it("PC-settings keeps Advanced free of limit controls after Keep", async () => {
    await openPage("keep", "Limit kept.", "Project settings");
    await press(button("Project settings"));
    await settle(() => Boolean(dialog()?.querySelector('[role="switch"]')), 3000);
    expect(dialog()?.querySelector('[role="switch"]')).toBeTruthy();
    expect(dialog()?.querySelector('input[type="number"]')).toBeNull();
    expect(dialog()?.textContent).not.toContain("Remove limit");
    expect((await held("keep")).budgets).toEqual(["week 120"]);
  }, 90000);

  it("R2-unversioned cannot remove an open limit without its revision", async () => {
    const path = `/api/groups/${projects.unversioned.id}/project/limit`;
    const result = await transport(server.info.url + path, { method: "POST", headers, body: JSON.stringify({ choice: "remove" }) });
    expect({ status: result.status, held: await held("unversioned") }).toMatchObject({ status: 400, held: { budgets: ["week 120"], answer: "open" } });
  });

  it("R2-stale reloads and explains a change between display and Remove limit", async () => {
    const path = `/api/groups/${projects.stale.id}/project`;
    await openPage("stale");
    const { id, revision, periodStart } = (await remote("GET", path)).budgets[0];
    const send = globalThis.fetch;
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).endsWith(path + "/limit")) await remote("PATCH", path + "/budget", { budgetId: id, periodStart, expectedRevision: revision, maxWorkMinutes: 240, maxTokens: 5000 });
      return send(input, init);
    });
    await openLimit();
    await press(dialogButton("Remove limit"));
    const reloaded = () => document.body.textContent?.includes("The project changed, so it was reloaded. Try again.") && document.body.textContent.includes("240 min a week");
    await settle(() => !!reloaded(), 3000);
    expect({ budgets: (await remote("GET", path)).budgets, answer: (await held("stale")).answer, reloaded: reloaded() }).toMatchObject({
      budgets: [{ id, maxWorkMinutes: 240, maxTokens: 5000 }], answer: "open", reloaded: true,
    });
  }, 90000);

  it("PC-remove Settings checks the surface, group, revision and fields before changing a limit", async () => {
    const path = `/api/groups/${projects.paused.id}/project`;
    const { id, revision, periodStart } = (await remote("GET", path)).budgets[0];
    const body = { budgetId: id, expectedRevision: revision, periodStart, choice: "remove" };
    const remove = (payload: object, desktop = true) => transport(server.info.url + path + "/limit", { method: "POST", headers: desktop ? headers : { "content-type": "application/json" }, body: JSON.stringify(payload) });
    expect((await remove(body, false)).status).toBe(404); // Desktop-only routes are hidden from unproven callers.
    expect((await remove({ ...body, maxWorkMinutes: 20 })).status).toBe(400);
    expect((await remove({ ...body, expectedRevision: revision + 1 })).status).toBe(409);
    expect((await remove({ ...body, budgetId: "other" })).status).toBe(409);
    expect(await held("paused")).toMatchObject({ budgets: ["week 120"], answer: "open" });
  });

  it("R2-pause lowering and removing a limit leaves an owner pause intact", async () => {
    const path = `/api/groups/${projects.paused.id}/project`;
    await remote("POST", path + "/control/pause", {});
    const { settings, budgets: [{ id, revision, periodStart }] } = await remote("GET", path);
    const { budget } = await remote("PATCH", path + "/budget", { budgetId: id, periodStart, expectedRevision: revision, maxWorkMinutes: 30 });
    const crossed = await remote("GET", path);
    await remote("POST", path + "/limit", { budgetId: id, expectedRevision: budget.revision, periodStart: budget.periodStart, choice: "remove" });
    const after = await remote("GET", path);
    expect((await held("paused")).answer).toBe("removed");
    expect([crossed.settings.runStateReason, after.settings.runStateReason, after.settings.runState, after.budgets]).toEqual([settings.runStateReason, settings.runStateReason, "paused", []]);
  });

  it("R2-rollover reads this week before the next timer and preserves the project pause", async () => {
    const { id, threadId } = projects.roll;
    const week = budgetPeriodStart("week", "UTC", Date.now());
    const db = new DatabaseSync(join(server.info.dataDir, "messages.db"));
    try {
      db.prepare("UPDATE project_settings SET run_state='paused',run_state_reason='Owner paused' WHERE group_id=?").run(id);
      db.prepare("UPDATE project_budgets SET period_start=?,state='paused' WHERE group_id=?").run(week - 7 * 86400000, id);
      db.prepare("INSERT INTO usage_ledger (settle_key,group_id,bot_id,thread_id,engine,tokens_reported,charge_kind,work_ms,ok,at) VALUES ('turn:previous',?,?,?,'claude',0,'none',7200000,1,?)").run(id, botId, threadId, week - 1000);
    } finally { db.close(); }
    const project = await remote("GET", `/api/groups/${id}/project`);
    expect(project).toMatchObject({ budgets: [{ periodStart: week, state: "ok", workMs: 3020000 }], settings: { runState: "paused", runStateReason: "Owner paused" } });
  });

  it("R2-reopen reads a limit changed while the page was closed", async () => {
    const path = `/api/groups/${projects.keep.id}/project`;
    const { id, revision, periodStart } = (await remote("GET", path)).budgets[0];
    await remote("PATCH", path + "/budget", { budgetId: id, periodStart, expectedRevision: revision, maxWorkMinutes: 180 });
    await openPage("keep", "If your project still has a board, open Project settings → Advanced → Board on your computer.", "Project settings");
    const fresh = () => document.body.textContent?.includes("180 min a week, 50 used.") ?? false;
    await settle(fresh, 3000);
    expect(fresh()).toBe(true);
    const current = (await remote("GET", path)).budgets[0];
    const { budget } = await remote("PATCH", path + "/budget", { budgetId: id, periodStart: current.periodStart, expectedRevision: current.revision, maxWorkMinutes: 150 });
    expect((await held("keep")).budgets).toEqual(["week 150"]);
    const refused = await transport(server.info.url + path + "/budget", { method: "PATCH", headers, body: JSON.stringify({ budgetId: id, periodStart: budget.periodStart, expectedRevision: budget.revision, remove: true }) });
    expect(refused.status).toBe(400);
    expect((await held("keep")).budgets).toEqual(["week 150"]);
    expect((await remote("POST", path + "/limit", { budgetId: id, expectedRevision: budget.revision, periodStart: budget.periodStart, choice: "remove" })).choice).toBe("kept");
    expect((await held("keep")).budgets).toEqual(["week 150"]);
  }, 90000);

  it("R3-open raises a live upgrade limit to 150 and removes it in Settings", async () => {
    await openPage("unversioned");
    await openLimit();
    const input = dialog()?.querySelector("input");
    expect(input?.value).toBe("120");
    input!.value = "150";
    await press(dialogButton("Save"));
    await settle(async () => (await held("unversioned")).budgets[0] === "week 150", 3000);
    expect((await held("unversioned")).budgets).toEqual(["week 150"]);
    await settle(() => dialog()?.textContent?.includes("150 min a week") && !dialogButton("Remove limit")?.disabled || false, 3000);
    await press(dialogButton("Remove limit"));
    await settle(async () => (await held("unversioned")).answer === "removed", 3000);
    expect((await held("unversioned")).budgets).toEqual([]);
  }, 90000);

  it("R2-folders does not offer a removed slot or a missing folder", async () => {
    await openPage("folders", "If your project still has a board, open Project settings → Advanced → Board on your computer.", "");
    expect(document.querySelector('[data-testid="murage-row"]')?.textContent).toContain(join(base, "missing"));
    expect(document.body.textContent).not.toContain("removed-work-folders");
    expect({ profile: (await askHeld("folders")).profile, offered: askShown().turnOn, board: document.body.textContent?.includes("If your project still has a board, open Project settings → Advanced → Board on your computer.") }).toEqual({ profile: "ask", offered: false, board: true });
  }, 90000);

  it("R2-double two quick manual presses return the same run", async () => {
    const { routine } = await remote("POST", "/api/routines", { name: "Quick digest", prompt: "Quick run", botId, enabled: false, schedule: { type: "interval", everyMinutes: 30, anchorAt: Date.now() }, timeoutMinutes: 20, permissionMode: "ask" });
    const run = () => remote("POST", `/api/routines/${routine.id}/run`);
    const [a, b] = await Promise.all([run(), run()]);
    const runs = (await remote("GET", "/api/routines")).runs.filter((r: { routineId: string }) => r.routineId === routine.id);
    expect({ same: a.run.id === b.run.id, runs }).toMatchObject({ same: true, runs: [{ manual: true }] });
    await new Promise(resolve => setTimeout(resolve, 1100));
    expect((await run()).run.id).not.toBe(a.run.id);
  });

  it("L4 in a project its used-up limit paused, Remove limit in Settings makes the next real hand-off run", async () => {
    // the owner writes in the project room; an owner turn is not held by the budget (work-admission.ts step 14), so it starts and is held
    const lead = `__fixture_hold_authority__ L4 owner asks`;
    await remote("POST", `/api/groups/${projects.handoff.id}/messages`, { text: lead });
    const end = Date.now() + 25000;
    while (!turnDump(botId, lead) && Date.now() < end) await new Promise((resolve) => setTimeout(resolve, 100));
    const turn = turnDump(botId, lead);
    if (!turn) throw new Error("setup: the owner's turn in the project room never started");
    try {
      const before = await tryHandOff(turn, "L4 hand-off before");
      await openPage("handoff", "This project reached its time limit", "Change limit");
      await openLimit();
      await press(dialogButton("Remove limit"));
      await settle(async () => (await held("handoff")).answer !== "open");
      expect((await held("handoff")).answer).toBe("removed");
      expect((await held("handoff")).budgets).toEqual([]);
      expect((await held("handoff")).runState).toBe("running");
      const after = await tryHandOff(turn, "L4 hand-off after");
      console.log("L4_EVIDENCE", JSON.stringify({ before, after, project: await held("handoff") }));
      expect({ before, after }, "the hand-off the limit refused runs once the owner removes the limit").toEqual({
        before: { helperRan: false, limitRefused: true },
        after: { helperRan: true, limitRefused: false },
      });
    } finally { finishTurn(turn); }
  }, 120000);

  it("L5 Run now on the missed-routine line starts exactly one run of that routine", async () => {
    const runs = async () => ((await remote("GET", "/api/routines")).runs as Array<{ routineId: string; manual?: boolean }>).filter((run) => run.routineId === routineId).map((run) => run.manual === true ? "manual" : "not manual");
    const db = new DatabaseSync(join(server.info.dataDir, "messages.db"), { readOnly: true });
    try {
      expect(db.prepare("SELECT COUNT(*) AS n FROM room_requests WHERE id IN ('l5-child','l5f-child') AND state='failed'").get()?.n).toBe(2);
    } finally { db.close(); }
    const missed = "Morning digest was due during the update and did not run.";
    const before = { runs: await runs() };
    await openPage("routine", missed, "Run now");
    const page = { line: document.body.textContent?.includes(missed) ?? false, runNow: Boolean(button("Run now")) };
    await press(button("Run now"));
    await settle(async () => (await runs()).length > 0);
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 1000)); }); // a second run would land here
    const after = { runs: await runs() };
    console.log("L5_EVIDENCE", JSON.stringify({ before, page, after }));
    expect({ before, page, after }, "the missed line offers Run now and one press starts exactly one run of its routine").toEqual({
      before: { runs: [] },
      page: { line: true, runNow: true },
      after: { runs: ["manual"] },
    });
  }, 90000);

  it("L5F the missed-routine line keeps its words and Run now when the routine's id is one the secret scan flags", async () => {
    const runs = async () => ((await remote("GET", "/api/routines")).runs as Array<{ routineId: string; manual?: boolean }>).filter((run) => run.routineId === flaggedRoutineId).map((run) => run.manual === true ? "manual" : "not manual");
    const missed = "Evening digest was due during the update and did not run.";
    const before = { runs: await runs() };
    await openPage("flagged", missed, "Run now");
    const page = { line: document.body.textContent?.includes(missed) ?? false, runNow: Boolean(button("Run now")) };
    await press(button("Run now"));
    await settle(async () => (await runs()).length > 0);
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 1000)); }); // a second run would land here
    const after = { runs: await runs() };
    console.log("L5F_EVIDENCE", JSON.stringify({ before, page, after }));
    expect({ before, page, after }, "a flagged routine id leaves the line's words and Run now intact, and one press starts exactly one run").toEqual({
      before: { runs: [] },
      page: { line: true, runNow: true },
      after: { runs: ["manual"] },
    });
  }, 90000);

  it("L6 Keep asking on the update line of a switched project puts it back to Ask and the line says so", async () => {
    const before = await askHeld("asking");
    await openPage("asking", "This project has a new layout", "Ask me first");
    const offered = askShown();
    await press(button("Ask me first"));
    await settle(async () => (await askHeld("asking")).answered !== null);
    const after = await askHeld("asking");
    await settle(() => !button("Ask me first") && (document.body.textContent?.includes("Bots ask before every change.") ?? false), 3000);
    const page = { ...askShown(), line: document.body.textContent?.includes("Bots ask before every change.") ?? false };
    console.log("L6_EVIDENCE", JSON.stringify({ before, offered, after, page }));
    expect({ before: plain(before), offered, after: plain(after), writes: writes(before, after), page }, "Keep asking: record first, the project at Ask, the line's new words, no buttons").toEqual({
      writes: 1,
      before: { profile: "auto-in-roots", keepAsking: false, text: SWITCHED, answered: null },
      offered: { keepAsking: true, ok: true, turnOn: false },
      after: { profile: "ask", keepAsking: true, text: ASKS, answered: "keep-asking" },
      page: { keepAsking: false, ok: false, turnOn: false, line: true },
    });
  }, 90000);

  it("L7 OK on the update line of a switched project keeps it working without asking and answers the line", async () => {
    const before = await askHeld("ok");
    await openPage("ok", "This project has a new layout", "Got it");
    const offered = askShown();
    await press(button("Got it"));
    await settle(async () => (await askHeld("ok")).answered !== null);
    const after = await askHeld("ok");
    await settle(() => !button("Got it"), 3000);
    console.log("L7_EVIDENCE", JSON.stringify({ before, offered, after, page: askShown() }));
    expect({ before: plain(before), offered, after: plain(after), writes: writes(before, after), page: askShown() }, "OK: nothing changes but the answer, no buttons").toEqual({
      writes: 0,
      before: { profile: "auto-in-roots", keepAsking: false, text: SWITCHED, answered: null },
      offered: { keepAsking: true, ok: true, turnOn: false },
      after: { profile: "auto-in-roots", keepAsking: false, text: SWITCHED, answered: "ok" },
      page: { keepAsking: false, ok: false, turnOn: false },
    });
  }, 90000);

  it("L8 Turn on on the update line of a project that lists another folder makes it work without asking", async () => {
    const before = await askHeld("turnon");
    await openPage("turnon", "This project has a new layout", "Work without asking");
    const offered = askShown();
    await press(button("Work without asking"));
    await settle(async () => (await askHeld("turnon")).answered !== null);
    const after = await askHeld("turnon");
    await settle(() => !button("Work without asking"), 3000);
    console.log("L8_EVIDENCE", JSON.stringify({ before, offered, after, page: askShown() }));
    expect({ before: plain(before), offered, after: plain(after), writes: writes(before, after), page: askShown() }, "Turn on: the project works without asking, the line is answered, no buttons").toEqual({
      writes: 1,
      before: { profile: "ask", keepAsking: false, text: SWITCHED, answered: null },
      offered: { keepAsking: true, ok: false, turnOn: true },
      after: { profile: "auto-in-roots", keepAsking: false, text: SWITCHED, answered: "turn-on" },
      page: { keepAsking: false, ok: false, turnOn: false },
    });
  }, 90000);

  it("L9 after a restart every work answer holds and no button comes back", async () => {
    await server.restart();
    await login();
    const pages: Record<string, unknown> = {};
    for (const key of ["asking", "ok", "turnon"] as const) { const words = key === "asking" ? "Bots ask before every change." : "New layout."; await openPage(key, words, "Project settings"); pages[key] = { ...askShown(), line: document.body.textContent?.includes(words) ?? false }; cleanup(); BrowserEvents.all.forEach((source) => source.close()); BrowserEvents.all = []; }
    const after = { asking: plain(await askHeld("asking")), ok: plain(await askHeld("ok")), turnon: plain(await askHeld("turnon")) };
    console.log("L9_EVIDENCE", JSON.stringify({ after, pages }));
    const none = { keepAsking: false, ok: false, turnOn: false, line: true };
    expect({ after, pages }, "after a restart: answered lines, the chosen profiles, no buttons").toEqual({
      after: {
        asking: { profile: "ask", keepAsking: true, text: ASKS, answered: "keep-asking" },
        ok: { profile: "auto-in-roots", keepAsking: false, text: SWITCHED, answered: "ok" },
        turnon: { profile: "auto-in-roots", keepAsking: false, text: SWITCHED, answered: "turn-on" },
      },
      pages: { asking: none, ok: none, turnon: none },
    });
  }, 120000);

  it.each(["minutes", "tokens", "unchanged", "overnight"] as const)("R4-midnight %s keeps Sunday's decision out of Monday", async key => {
    const path = `/api/groups/${projects[key].id}/project`;
    const remove = key === "overnight";
    const clock = join(server.info.dataDir, "limit-clock");
    const monday = budgetPeriodStart("week", "UTC", Date.now()) + 7 * 86400000;
    writeFileSync(clock, String(monday - 1000));
    try {
      const { id, revision, periodStart } = (await remote("GET", path)).budgets[0];
      await openPage(key, "This project reached its time limit", "Wait until Monday");
      await openLimit();
      expect(dialogButton("Remove limit")).toBeTruthy();
      const edit = () => {
        if (key === "minutes") dialog()!.querySelector<HTMLInputElement>('[name="minutes"]')!.value = "180";
        if (key === "tokens") dialog()!.querySelector<HTMLInputElement>('[name="tokens"]')!.value = "400000000";
      };
      edit();
      const send = globalThis.fetch;
      const writes: object[] = [];
      vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
        const response = await send(input, init);
        if (String(input).endsWith(path + (remove ? "/limit" : "/budget"))) {
          writes.push({ body: JSON.parse(String(init?.body)), status: response.status });
        }
        return response;
      });
      writeFileSync(clock, String(monday + 1000));
      if (remove) {
        await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
        await settle(() => !!button("Keep limit"), 3000);
        expect(button("Keep limit")).toBeTruthy();
      }
      const submit = () => press(dialogButton(remove ? "Remove limit" : "Save"));
      await submit();
      await settle(() => !!dialog()?.querySelector('[role="alert"], [role="status"]'), 3000);
      const stored = (await remote("GET", `/api/groups/${projects[key].id}/usage`)).budgets;
      expect({ writes, stored, project: await held(key) }).toMatchObject({
        writes: [{ status: 409, body: { budgetId: id, periodStart, expectedRevision: revision } }],
        stored: [{ id, periodStart: monday, revision: revision + 1, state: "ok", maxWorkMinutes: 120, maxTokens: 300000000 }],
        project: { runState: "paused", answer: "open" },
      });
      expect(dialog()?.querySelector('[role="alert"]')?.textContent).toBe("The project changed, so it was reloaded. Try again.");
      expect(dialog()?.textContent).toContain("0 of 120 minutes used this week");
      expect(dialog()?.querySelector("input")?.value).toBe("120");
      for (const seen of [{ periodStart, expectedRevision: revision + 1 }, { periodStart: monday, expectedRevision: revision }]) {
        const response = await transport(server.info.url + path + (remove ? "/limit" : "/budget"), {
          method: remove ? "POST" : "PATCH", headers,
          body: JSON.stringify({ budgetId: id, ...seen, ...remove ? { choice: "remove" } : { maxWorkMinutes: 240 } }),
        });
        expect(response.status).toBe(409);
      }
      edit();
      await submit();
      await settle(() => writes.length === 2, 3000);
      expect(writes[1]).toMatchObject({ status: 200, body: { expectedRevision: revision + 1, periodStart: monday } });
      const current = await remote("GET", path);
      expect(current.budgets).toMatchObject(remove ? [] : [{
        id, revision: revision + 2, maxWorkMinutes: key === "minutes" ? 180 : 120, maxTokens: key === "tokens" ? 400000000 : 300000000,
      }]);
      expect(current.settings.runState).toBe(remove ? "running" : "paused");
    } finally { rmSync(clock, { force: true }); }
  }, 90000);

  it.each(["same", "partial"] as const)("R4-still %s keeps Change limit after a save with no upgrade offer", async key => {
    const path = `/api/groups/${projects[key].id}/project`;
    const { budget } = await remote("POST", path + "/budget", { period: "week", tz: "UTC", maxWorkMinutes: 120, maxTokens: 500 });
    await openPage(key, "Token limit reached", "Wait until Monday");
    await openLimit();
    expect(dialogButton("Remove limit")).toBeUndefined();
    const minutes = key === "same" ? 120 : 180;
    dialog()!.querySelector("input")!.value = String(minutes);
    await press(dialogButton("Save"));
    await settle(() => !!dialog()?.querySelector('[role="status"]'), 3000);
    expect((await remote("GET", path)).budgets).toMatchObject([{ revision: budget.revision + 1, state: "paused", maxWorkMinutes: minutes, maxTokens: 500 }]);
    await press(dialog()?.querySelector<HTMLButtonElement>('[aria-label="Close settings"]') ?? undefined);
    await settle(() => !dialog(), 3000);
    expect({ closed: !dialog(), change: !!button("Change limit") }).toEqual({ closed: true, change: true });
    await openLimit();
    expect(dialog()?.querySelector("input")?.value).toBe(String(minutes));
  }, 90000);
});
