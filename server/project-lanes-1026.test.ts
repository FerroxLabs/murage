// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Ferrox Labs
// 1.0.26 P01b lanes (_small/DESIGN-ROOMS-1026.md section 6): one speaker per thread, on for everyone with no switch (P01bs, Sean :33223).
// Booted server, real routes, `hang` engine.
// Owners: build + witnesses = q1026-proj-core; client busy state = q1026-proj-ui; rulings = MAIN.
import { CARD_1025_INSTRUMENTATION } from "./testing/project-legacy-1025.ts";
import { DatabaseSync } from "node:sqlite";
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { raiseLevel } from "./testing/raise-level.ts";
import { openSse } from "./testing/sse.ts";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
let fixture: VerificationServer, headers: Record<string, string>;
const ids: string[] = [];
async function api(method: string, path: string, body?: unknown) {
  const response = await fetch(`${fixture.info.url}${path}`, { method, headers: { "content-type": "application/json", ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { status: response.status, body: await response.json().catch(() => null) as any };
}
const rows = (sql: string, ...args: string[]) => { const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true }); try { return db.prepare(sql).all(...args) as any[]; } finally { db.close(); } };
const REFUSED = { status: 409, body: { error: "not_allowed", reason: "Boards were replaced by threads in this version" } };
/** An old goal row as 1.0.25 left it (1.0.26 makes no goal), and the project's stored goals (id, state, revision). */
const oldGoal = (groupId: string, state: string) => {
  const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"));
  try {
    db.exec("PRAGMA busy_timeout=5000");
    db.prepare("INSERT INTO project_goals(id,group_id,title,criteria,state,created_at) VALUES(?,?,'Old goal',?,?,?)")
      .run(`goal-old-${groupId}`, groupId, JSON.stringify([{ id: "k1", text: "It is done", setBy: "owner", proposed: false, met: false }]), state, Date.now());
  } finally { db.close(); }
  return `goal-old-${groupId}`;
};
const goalRows = (groupId: string) => rows("SELECT id, state, revision FROM project_goals WHERE group_id=? ORDER BY id", groupId).map((row) => ({ ...row }));

// a thread is working when its owner send, or the member room turn it became, runs
const running = (groupId: string, thread: string) => rows("SELECT 1 FROM room_requests WHERE group_id=? AND target_thread_id=? AND verb IN ('owner_send','room_turn') AND state='running'", groupId, thread).length;
const queuedOwnerSends = (groupId: string) => rows("SELECT 1 FROM room_requests WHERE group_id=? AND verb='owner_send' AND state='queued'", groupId).length;
async function until(check: () => boolean | Promise<boolean>, tries = 80) { for (let i = 0; i < tries && !(await check()); i++) await new Promise((r) => setTimeout(r, 250)); }
// the hydration route carries every room as publicGroupState
const group = async (groupId: string) => ((await api("GET", "/api/bots")).body.groups as any[]).find((g) => g.id === groupId);
// the Files screen's list (GET /api/artifacts, server/index.ts artifactsRequest -> listArtifacts) for one thread: the W-SIBLINGS hand-off files
const savedSiblings = async (threadId: string) => ((await api("GET", `/api/artifacts?threadId=${encodeURIComponent(threadId)}&pageSize=100`)).body?.items as any[] ?? [])
  .filter((item) => /sibling-.*1026\.md$/.test(item.relativePath)).map((item) => ({ path: item.relativePath, botId: item.botId }));
let projects = 0;
// The server looks at the watched outputs/ folders just before it starts the engine, some time after 'busy' or 'running' shows (longer on a
// loaded machine). The engine's tool row, still pending, proves that the look is done, so a file written from here on is new.
const engineAtWork = async (threadId: string) => {
  const seen = async () => ((await api("GET", `/api/threads/${threadId}/messages?limit=50`)).body?.messages as any[] ?? []).some((m) => m.kind === "activity" && m.tool?.name === "Bash" && m.tool.action?.outcome === "pending");
  await until(seen, 160);
  return seen();
};
async function project() {
  const made = await api("POST", "/api/projects", { clientId: `lanes-1026-${++projects}`, purpose: `Lanes ${projects}`, mode: "chat", members: ids, leadBotId: ids[0] });
  expect(made.status).toBe(200);
  return made.body.group.id as string;
}
async function threadWorking(groupId: string, title: string, bot: string, tag: string) {
  const made = await api("POST", `/api/groups/${groupId}/tasks`, { title });
  expect(made.status).toBe(201);
  const thread = made.body.task.threadId as string;
  const sent = await api("POST", `/api/groups/${groupId}/messages`, { text: `${tag} piece`, threadId: thread, sendId: `lanes-1026-send-${tag}`, responderId: bot });
  expect(sent.status).toBe(202);
  await until(() => running(groupId, thread) > 0);
  expect(running(groupId, thread)).toBe(1);
  return thread;
}

/** stored: the projectsConcurrentThreads value an older 1.0.26 build left in config.json (undefined = none, as on a fresh install). */
function useProjectServer(legacy = "", stored?: boolean) {
beforeAll(async () => {
  ids.length = 0;
  fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `${legacy}
    const fs=await import('node:fs');const path=await import('node:path');
    const file=path.join(process.env.MURAGE_DATA_DIR,'config.json');const cfg=JSON.parse(fs.readFileSync(file,'utf8'));
    ${stored === undefined ? "" : `cfg.features={...cfg.features,projectsConcurrentThreads:${stored}};`}
    cfg.instances.hold={driver:'claudeAgent',displayName:'Hold fixture',config:{cli:${JSON.stringify(join(SERVER_DIR, "testing", "fake-claude-cli.ts"))}},environment:{FAKE_CLAUDE_MODE:'hang'}};
    for (const id of ['hold-a', 'hold-b']) cfg.instances[id] = { ...cfg.instances.hold, displayName: id,
      environment: { ...cfg.instances.hold.environment, FAKE_CLAUDE_INPUT_LOG: path.join(process.env.MURAGE_DATA_DIR, id + '.jsonl') } };
    fs.writeFileSync(file,JSON.stringify(cfg));
    // W-L17: a routine turn on the verification engine plays this plan; its ask waits until the test writes 'opened-b' to the out file
    process.env.FAKE_CLAUDE_PERM_STEPS_FILE=path.join(process.env.MURAGE_DATA_DIR,'l17-steps.json');
    process.env.FAKE_CLAUDE_PERM_STEPS_OUT=path.join(process.env.MURAGE_DATA_DIR,'l17-steps.out');
    // W-SIBLINGS-DESK: a started card's prompt carries the card text inside the product's wrapper, not as its last line
    process.env.FAKE_CLAUDE_PERM_ANY_LINE='1';
  ` });
  const proof = await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string };
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
  const engines = (await api("GET", "/api/instances")).body.instances;
  for (const [name, instanceId] of [["Lead", "hold"], ["MemberOne", "hold-a"], ["MemberTwo", "hold-b"]]) {
    const model = engines.find((engine: any) => engine.instanceId === instanceId).models.options[0].id;
    const made = await api("POST", "/api/bots", { name, modelSelection: { instanceId, model } }); expect(made.status).toBe(201);
    ids.push(made.body.bot.id); await api("PATCH", `/api/bots/${made.body.bot.id}`, { computer: "off", browser: false, composio: false });
  }
}, 30000);
afterAll(async () => { await fixture?.close(); });
}
// a failed row must not leave its bots speaking for the next row (one room turn per bot, step 7)
afterEach(async () => { for (const g of ((await api("GET", "/api/bots")).body.groups as any[])) if (g.working) await api("POST", `/api/groups/${g.id}/interrupt`, {}); await until(async () => !((await api("GET", "/api/bots")).body.bots as any[]).some((b) => b.busy)); });

// 1.0.26 P01bs (Sean :33223, superseding the opt-in of MAIN :30571/:31999): several bot threads at once is on for everyone and has
// no switch. A config.json an older 1.0.26 build left with the setting off must not silently bring back the room-wide wait: the
// key is not in the feature schema, so the server drops it on load and on PATCH, and every route answers as with no key at all.
describe("1.0.26 P01bs: a stored OFF cannot disable several threads at once", () => {
  useProjectServer("", false);

  it("W-STORED-OFF-SEND: while A speaks, an owner send on thread B starts at once on its own bot, nothing queued", async () => {
    const groupId = await project();
    const b = (await api("POST", `/api/groups/${groupId}/tasks`, { title: "Second" })).body.task.threadId as string;
    const a = await threadWorking(groupId, "First", ids[1], "off-a");
    const sent = await api("POST", `/api/groups/${groupId}/messages`, {
      text: "off-b own words", threadId: b, responderId: ids[2], sendId: "lanes-1026-off-b",
    });
    expect(sent.status).toBe(202);
    await until(() => running(groupId, b) > 0);
    expect([sent.body?.queued ?? false, running(groupId, a), running(groupId, b), queuedOwnerSends(groupId)])
      .toEqual([false, 1, 1, 0]);
  }, 60000);

  // the five owner actions on idle thread B that the setting held with 409 while A worked (74f9c1116d, :31999)
  const GATES: [string, (groupId: string, b: string) => Promise<{ status: number; body: any }>, number][] = [
    ["new", (groupId) => api("POST", `/api/groups/${groupId}/tasks`, { title: "Too soon" }), 201],
    ["open", (groupId, b) => api("POST", `/api/groups/${groupId}/tasks/${b}?messages=0`), 200],
    ["rename", (groupId, b) => api("PATCH", `/api/groups/${groupId}/tasks/${b}`, { title: "Renamed" }), 200],
    ["delete", (groupId, b) => api("DELETE", `/api/groups/${groupId}/tasks/${b}`), 200],
    ["stop", (groupId, b) => api("POST", `/api/groups/${groupId}/interrupt`, { threadId: b }), 200],
  ];
  it.each(GATES)("W-STORED-OFF-GATE %s: while thread A works, the owner's action on idle thread B goes through and A runs on", async (name, act, status) => {
    const groupId = await project();
    const b = (await api("POST", `/api/groups/${groupId}/tasks`, { title: "Idle B" })).body.task.threadId as string;
    const a = await threadWorking(groupId, "Working A", ids[1], `gate-off-${name}`);
    const answer = await act(groupId, b);
    expect([answer.status, answer.body?.error]).toEqual([status, undefined]);
    expect(running(groupId, a)).toBe(1);
  }, 60000);

  it("W-STORED-OFF-CARD: an open approval card on thread A holds nothing of thread B, and A's card stays open", async () => {
    const groupId = await project();
    const a = (await api("POST", `/api/groups/${groupId}/tasks`, { title: "Card A" })).body.task.threadId as string;
    const b = (await api("POST", `/api/groups/${groupId}/tasks`, { title: "Idle B" })).body.task.threadId as string;
    const share = await api("POST", `/api/groups/${groupId}/room-shares`, { botId: ids[1], query: "fixture topic", threadId: a });
    expect(share).toMatchObject({ status: 200, body: { shareId: expect.any(String) } });
    const answers = [
      await api("POST", `/api/groups/${groupId}/tasks/${b}?messages=0`),
      await api("PATCH", `/api/groups/${groupId}/tasks/${b}`, { title: "Renamed" }),
      await api("POST", `/api/groups/${groupId}/tasks`, { title: "Third" }),
    ];
    expect(answers.map((answer) => answer.status)).toEqual([200, 200, 201]);
    expect((await group(groupId)).tasks.find((task: any) => task.threadId === b)?.title).toBe("Renamed");
    expect((await api("POST", `/api/room-shares/${share.body.shareId}/decline`, {})).status).toBe(200);
  }, 60000);

  // r6 Medium (b): the delete half of W-STORED-OFF-CARD, its own row so it fails at its own assertion (index.ts DELETE channelThreadBlocked)
  it("W-STORED-OFF-CARD-DELETE: an open approval card on thread A does not hold deleting idle thread B, and A's card stays open", async () => {
    const groupId = await project();
    const a = (await api("POST", `/api/groups/${groupId}/tasks`, { title: "Card A" })).body.task.threadId as string;
    const b = (await api("POST", `/api/groups/${groupId}/tasks`, { title: "Idle B" })).body.task.threadId as string;
    const share = await api("POST", `/api/groups/${groupId}/room-shares`, { botId: ids[1], query: "fixture topic", threadId: a });
    expect(share).toMatchObject({ status: 200, body: { shareId: expect.any(String) } });
    const deleted = await api("DELETE", `/api/groups/${groupId}/tasks/${b}`);
    expect([deleted.status, deleted.body?.error]).toEqual([200, undefined]);
    expect(((await group(groupId)).tasks as any[]).map((task) => task.threadId).filter((thread) => thread === a || thread === b)).toEqual([a]);
    expect((await api("POST", `/api/room-shares/${share.body.shareId}/decline`, {})).status).toBe(200);
  }, 60000);

  it("W-PATCH-OFF: a PATCH that sets the old switch off is dropped: it is not served back and a second thread still starts while A works", async () => {
    const patched = await api("PATCH", "/api/config", { features: { projectsConcurrentThreads: false } });
    expect(patched.status).toBe(200);
    const groupId = await project();
    const a = await threadWorking(groupId, "Working A", ids[1], "patch-off");
    const made = await api("POST", `/api/groups/${groupId}/tasks`, { title: "Second" });
    expect([made.status, running(groupId, a)]).toEqual([201, 1]);
    expect((await api("GET", "/api/config")).body?.features?.projectsConcurrentThreads).toBeUndefined();
  }, 60000);
});

describe("1.0.26 project lanes", () => {
useProjectServer();

it("W-L1: thread A working; the owner opens thread B and writes to another member: 201 and both lanes run", async () => {
  const groupId = await project();
  const a = await threadWorking(groupId, "Thread A", ids[1], "l1-a");
  const madeB = await api("POST", `/api/groups/${groupId}/tasks`, { title: "Thread B" });
  expect(madeB.status).toBe(201);
  const b = madeB.body.task.threadId as string;
  const two = await api("POST", `/api/groups/${groupId}/messages`, { text: "second piece", threadId: b, sendId: "lanes-1026-send-l1-b", responderId: ids[2] });
  expect(two.status).toBe(202);
  await until(() => running(groupId, b) > 0);
  // started at once: the route's reply is the turn's line, not a queue receipt
  expect({ a: running(groupId, a), b: running(groupId, b), queued: queuedOwnerSends(groupId), queuedReply: two.body?.queued ?? false }).toEqual({ a: 1, b: 1, queued: 0, queuedReply: false });
  await api("POST", `/api/groups/${groupId}/interrupt`, {});
}, 60000);

it("W-GATE-ON: with no stored setting (a fresh install), new, open, rename, Stop and delete on idle thread B all go through while A works", async () => {
  const groupId = await project();
  const b = (await api("POST", `/api/groups/${groupId}/tasks`, { title: "Idle B" })).body.task.threadId as string;
  const a = await threadWorking(groupId, "Working A", ids[1], "gate-on");
  const answers = [
    await api("POST", `/api/groups/${groupId}/tasks`, { title: "Third" }),
    await api("POST", `/api/groups/${groupId}/tasks/${b}?messages=0`),
    await api("PATCH", `/api/groups/${groupId}/tasks/${b}`, { title: "Renamed" }),
    await api("POST", `/api/groups/${groupId}/interrupt`, { threadId: b }),
    await api("DELETE", `/api/groups/${groupId}/tasks/${b}`),
  ];
  expect(answers.map((answer) => answer.status)).toEqual([201, 200, 200, 200, 200]);
  expect([answers[3].body?.stopped, running(groupId, a)]).toEqual([false, 1]);
}, 60000);

it.each(["current key", "legacy key"])("W-THREAD-SEND-ID (%s): two busy threads queue the same send id independently and each replay keeps its receipt", async (key) => {
  const groupId = await project();
  const a = await threadWorking(groupId, "First", ids[1], "dedup-a");
  const b = await threadWorking(groupId, "Second", ids[2], "dedup-b");
  const sendId = "shared-client-send", text = "same words on each thread";
  const send = (threadId: string) => api("POST", `/api/groups/${groupId}/messages`, { text, threadId, sendId });
  const first = await send(a);
  if (key === "legacy key") {
    const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { timeout: 5000 });
    try { db.prepare("UPDATE room_requests SET admission_key=? WHERE id=?").run(`owner_send:${groupId}:${sendId}`, first.body.queueId); }
    finally { db.close(); }
  }
  const second = await send(b);
  expect([first.status, second.status]).toEqual([202, 202]);
  expect(second.body?.queueId).not.toBe(first.body?.queueId);
  const aReplay = await send(a), bReplay = await send(b);
  expect([aReplay.body?.queueId, bReplay.body?.queueId]).toEqual([first.body.queueId, second.body.queueId]);
  expect(rows("SELECT target_thread_id AS thread, payload_text AS text FROM room_requests WHERE group_id=? AND send_id=? ORDER BY rowid", groupId, sendId))
    .toEqual([{ thread: a, text }, { thread: b, text }]);
}, 60000);

it("W-ROLLBACK-SEND-KEY: a queued send keeps the key 1.0.25 reads, so a retry after going back finds it instead of queueing the words twice", async () => {
  // 1.0.25 finds a send only under owner_send:<group>:<send id> or its :r retries (685e4130ed server/index.ts:8120-8124); this is its query.
  const groupId = await project();
  const a = await threadWorking(groupId, "Busy", ids[1], "rollback-a");
  const sendId = "lanes-1026-rollback-send";
  const first = await api("POST", `/api/groups/${groupId}/messages`, { text: "after going back", threadId: a, sendId });
  expect(first.status).toBe(202);
  const base = `owner_send:${groupId}:${sendId}`;
  const found = rows("SELECT id FROM room_requests WHERE admission_key=?1 OR (substr(admission_key,1,?2)=?3) ORDER BY rowid DESC LIMIT 1", base, String(base.length + 2), `${base}:r`);
  expect(found.map((row) => row.id)).toEqual([first.body.queueId]);
}, 60000);

// W-L3 (DESIGN-ROOMS-1026 section 6 L3, R3 index.ts roomBusy): two queued room turns of one project, on two threads, for two bots,
// in one dispatcher pump. Each member already speaks in another room (one room turn per bot, step 7), so the owner's lines on A and
// B queue as `room_turn`; when that room stops, both bots are free and both threads start. A room-wide speaker test holds B behind A.
it.each([null, "projectsAutonomy", "projectsAutoWake"] as const)("W-L3 (%s): both queued owner turns reach their own engine", async (preference) => {
  const other = await project(), groupId = await project();
  const tag = `l3-${preference ?? "default"}`;
  if (preference) {
    expect((await api("PATCH", "/api/config", { features: { [preference]: false } })).status).toBe(200);
    await fixture.restart();
    const proof = await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string };
    headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
    expect((await api("GET", "/api/config")).body.features[preference]).toBe(false);
  }
  try {
    const x1 = await threadWorking(other, "Other one", ids[1], "l3-x1");
    const x2 = await threadWorking(other, "Other two", ids[2], "l3-x2");
    const queuedTurn = (thread: string) => rows("SELECT 1 FROM room_requests WHERE group_id=? AND target_thread_id=? AND verb='room_turn' AND state='queued'", groupId, thread).length;
    const lane = async (title: string, bot: string, leg: string) => {
      const thread = (await api("POST", `/api/groups/${groupId}/tasks`, { title })).body.task.threadId as string;
      expect((await api("POST", `/api/groups/${groupId}/messages`, { text: `${tag}-${leg} on ${thread}`, threadId: thread, sendId: `lanes-1026-send-${tag}-${leg}`, responderId: bot })).status).toBe(202);
      await until(() => queuedTurn(thread) > 0);
      return thread;
    };
    const a = await lane("Thread A", ids[1], "a"), b = await lane("Thread B", ids[2], "b");
    expect({ a: queuedTurn(a), b: queuedTurn(b), x1: running(other, x1), x2: running(other, x2) }).toEqual({ a: 1, b: 1, x1: 1, x2: 1 });
    const waiting = await group(groupId);
    expect.soft([a, b].map(id => waiting.tasks.find((task: any) => task.threadId === id)?.projectStatus)).toEqual(["queued", "queued"]);
    expect((await api("POST", `/api/groups/${other}/interrupt`, {})).status).toBe(200);
    await until(() => running(groupId, a) + running(groupId, b) > 1);
    const received = (engine: string, marker: string) => {
      const command = `This was asked when you could not answer, so you are answering it now: ${JSON.stringify(marker)}`;
      try { return readFileSync(join(fixture.info.dataDir, engine + ".jsonl"), "utf8").includes(JSON.stringify(command).slice(1, -1)); }
      catch { return false; }
    };
    // Each configured fake CLI writes only its own stdin. Include the room thread id in the unique marker.
    const reached = () => [received("hold-a", `${tag}-a on ${a}`), received("hold-b", `${tag}-b on ${b}`),
      received("hold-a", `${tag}-b on ${b}`), received("hold-b", `${tag}-a on ${a}`)];
    await until(() => reached().slice(0, 2).every(Boolean), 40);
    const lanes = (await group(groupId)).workingThreads ?? {};
    expect({ a: running(groupId, a), b: running(groupId, b), queued: queuedTurn(a) + queuedTurn(b), speakers: [lanes[a]?.botId, lanes[b]?.botId], engine: reached() })
      .toEqual({ a: 1, b: 1, queued: 0, speakers: [ids[1], ids[2]], engine: [true, true, false, false] });
    if (preference) {
      const wake = await api("POST", `/api/groups/${groupId}/project/control/redirect`, { clientId: "legacy-pref-wake", text: "A coordinator follow-up" });
      expect(wake.status).toBe(200);
      const disposition = () => rows("SELECT state, refusal FROM room_requests WHERE id=?", wake.body.requestId)[0];
      await until(() => Boolean(disposition()?.refusal));
      expect(disposition()).toEqual({ state: "queued", refusal: "autonomy_off" });
    }
    await api("POST", `/api/groups/${groupId}/interrupt`, {});
  } finally {
    if (preference) await api("PATCH", "/api/config", { features: { [preference]: true } });
  }
}, 90000);

it("W-L7: owner opens B while A works, then back: 200 each, busyBotId follows the open thread, workingThreads lists A", async () => {
  const groupId = await project();
  const b = (await api("POST", `/api/groups/${groupId}/tasks`, { title: "Thread B" })).body.task.threadId as string;
  const a = await threadWorking(groupId, "Thread A", ids[1], "l7-a");
  const openB = await api("POST", `/api/groups/${groupId}/tasks/${b}?messages=0`);
  expect(openB.status).toBe(200);
  const onB = await group(groupId);
  expect({ busy: onB.busyBotId ?? null, a: onB.workingThreads?.[a]?.botId, working: onB.working }).toEqual({ busy: null, a: ids[1], working: true });
  const openA = await api("POST", `/api/groups/${groupId}/tasks/${a}?messages=0`);
  expect(openA.status).toBe(200);
  expect((await group(groupId)).busyBotId).toBe(ids[1]);
  expect(running(groupId, a)).toBe(1);
  await api("POST", `/api/groups/${groupId}/interrupt`, {});
}, 60000);

// q1026-auditui (MAIN r280 item 4): a call stays on the thread it began in and cancels by who speaks there, so the owner's screens must be
// told of a speaker in a thread that is not the open one, not only of the open thread's.
// A thread's first turn pins its folder, which sends the room by itself; a call's hand-off is a later turn, which pins nothing.
it("W-L7b: a later turn that starts in thread A while B is open reaches the event stream with A's speaker", async () => {
  const groupId = await project();
  const a = await threadWorking(groupId, "Call thread", ids[1], "l7b-first");
  expect((await api("POST", `/api/groups/${groupId}/interrupt`, { threadId: a })).status).toBe(200);
  await until(async () => running(groupId, a) === 0 && !(await group(groupId)).workingThreads?.[a]);
  const b = (await api("POST", `/api/groups/${groupId}/tasks`, { title: "Open thread" })).body.task.threadId as string;
  expect((await group(groupId)).threadId, "setup: B is the open thread").toBe(b);
  const stream = await openSse(`${fixture.info.url}/api/events`, headers);
  try {
    expect((await api("POST", `/api/groups/${groupId}/messages`, { text: "from the call", threadId: a, sendId: "lanes-1026-send-l7b", responderId: ids[1] })).status).toBe(202);
    await until(async () => (await group(groupId)).workingThreads?.[a]?.botId === ids[1]);
    expect((await group(groupId)).workingThreads?.[a]?.botId, "setup: A's speaker is at work").toBe(ids[1]);
    await new Promise((r) => setTimeout(r, 1000));
    const last = stream.frames.filter((frame) => frame?.kind === "group" && frame.group?.id === groupId).at(-1)?.group;
    expect({ speaker: last?.workingThreads?.[a]?.botId ?? null, open: last?.busyBotId ?? null }).toEqual({ speaker: ids[1], open: null });
  } finally { stream.close(); }
  await api("POST", `/api/groups/${groupId}/interrupt`, {});
}, 60000);

it("W-L2: another screen opened thread B; the owner writes on idle thread A: it starts at once ON A, no 409, no queued row", async () => {
  const groupId = await project();
  const a = (await api("POST", `/api/groups/${groupId}/tasks`, { title: "Thread A" })).body.task.threadId as string;
  const b = (await api("POST", `/api/groups/${groupId}/tasks`, { title: "Thread B" })).body.task.threadId as string;
  expect((await group(groupId)).threadId).toBe(b);
  const sent = await api("POST", `/api/groups/${groupId}/messages`, { text: "on a", threadId: a, sendId: "lanes-1026-send-l2-a", responderId: ids[1] });
  expect(sent.status).toBe(202);
  await until(() => running(groupId, a) > 0);
  expect({ a: running(groupId, a), b: running(groupId, b), queued: queuedOwnerSends(groupId) }).toEqual({ a: 1, b: 0, queued: 0 });
  expect(sent.body?.queued ?? false).toBe(false);
  await api("POST", `/api/groups/${groupId}/interrupt`, {});
}, 60000);

it("W-L5b: A works; Stop with idle B's id: 200 stopped:false and A runs on", async () => {
  const groupId = await project();
  const b = (await api("POST", `/api/groups/${groupId}/tasks`, { title: "Thread B" })).body.task.threadId as string;
  const a = await threadWorking(groupId, "Thread A", ids[1], "l5b-a");
  const stop = await api("POST", `/api/groups/${groupId}/interrupt`, { threadId: b });
  expect({ status: stop.status, stopped: stop.body?.stopped }).toEqual({ status: 200, stopped: false });
  await new Promise((r) => setTimeout(r, 1000));
  expect(running(groupId, a)).toBe(1);
  await api("POST", `/api/groups/${groupId}/interrupt`, {});
}, 60000);

it("W-L6: A and B work; A's turn ends (Stop on A): A is free at once, B's speaker, Working state and row stay", async () => {
  const groupId = await project();
  const a = await threadWorking(groupId, "Thread A", ids[1], "l6-a");
  const b = await threadWorking(groupId, "Thread B", ids[2], "l6-b");
  const stop = await api("POST", `/api/groups/${groupId}/interrupt`, { threadId: a });
  expect(stop.status).toBe(200);
  await until(async () => running(groupId, a) === 0 && !(await group(groupId)).workingThreads?.[a]);
  const after = await group(groupId);
  expect({ a: running(groupId, a), aLane: after.workingThreads?.[a] ?? null, b: running(groupId, b), bLane: after.workingThreads?.[b]?.botId, working: after.working }).toEqual({ a: 0, aLane: null, b: 1, bLane: ids[2], working: true });
  // A's next send starts at once (a free lane), B still runs
  const again = await api("POST", `/api/groups/${groupId}/messages`, { text: "again on a", threadId: a, sendId: "lanes-1026-send-l6-a2", responderId: ids[1] });
  expect(again.status).toBe(202);
  await until(() => running(groupId, a) > 0);
  expect({ a: running(groupId, a), b: running(groupId, b), queued: queuedOwnerSends(groupId), queuedReply: again.body?.queued ?? false }).toEqual({ a: 1, b: 1, queued: 0, queuedReply: false });
  await api("POST", `/api/groups/${groupId}/interrupt`, {});
}, 90000);

it("W-LSAME (keep, promise 3): A works; the owner writes on A again: it waits on A's turn (queued), never a second speaker on A", async () => {
  const groupId = await project();
  const a = await threadWorking(groupId, "Thread A", ids[1], "lsame-a");
  const again = await api("POST", `/api/groups/${groupId}/messages`, { text: "more on a", threadId: a, sendId: "lanes-1026-send-lsame-a2", responderId: ids[2] });
  expect(again.status).toBe(202);
  const pump = await api("POST", `/api/groups/${groupId}/board/cards`, { clientId: "lsame-pump", title: "Check queued sends" });
  expect(pump.status).toBe(200);
  const queued = rows("SELECT state, dispatched_at AS dispatched FROM room_requests WHERE group_id=? AND send_id=?", groupId, "lanes-1026-send-lsame-a2");
  expect({ queuedReply: again.body?.queued ?? false, a: running(groupId, a), queued }).toEqual({ queuedReply: true, a: 1, queued: [{ state: "queued", dispatched: null }] });
}, 60000);

it("W-L17: a project routine runs on A; the owner opens B; the routine then asks: it is judged under its own ceiling, as with no switch, never a card", async () => {
  const model = (await api("GET", "/api/instances")).body.instances.find((i: any) => i.instanceId === "verification").models.options[0].id;
  const bot = (await api("POST", "/api/bots", { name: "RoutineRunner", modelSelection: { instanceId: "verification", model } })).body.bot.id as string;
  expect((await api("PATCH", `/api/bots/${bot}`, { computer: "off", browser: false, composio: false, autoReview: "off" })).status).toBe(200);
  expect((await raiseLevel(api, bot, { noLimits: true, acknowledgeNoLimits: true })).status).toBe(200);
  const made = await api("POST", "/api/projects", { clientId: "lanes-1026-l17", purpose: "Lanes routine", mode: "bots", members: [bot], leadBotId: bot });
  expect(made.status).toBe(200);
  const groupId = made.body.group.id as string, a = made.body.group.threadId as string;
  writeFileSync(join(fixture.info.dataDir, "l17-steps.json"), JSON.stringify({ messages: [[{ tool: "Bash", input: { command: "echo l17" }, ask: true, waitFor: "opened-b" }]] }));
  const routine = await api("POST", "/api/routines", { botId: bot, name: "Lanes routine", prompt: "__fixture_permission_tool__ l17", target: "room-goal", groupId, enabled: false, schedule: { type: "interval", everyMinutes: 60, anchorAt: Date.now() } });
  expect(routine.status).toBe(201);
  expect((await api("POST", `/api/routines/${routine.body.routine.id}/run`, {})).status).toBe(201);
  const runningOnA = () => rows("SELECT 1 FROM room_requests WHERE group_id=? AND target_thread_id=? AND state='running'", groupId, a).length;
  await until(() => runningOnA() > 0);
  expect(runningOnA()).toBe(1);
  // the owner opens thread B (any screen): the room's open thread is now B while the routine still runs on A
  // the status first: a room that still waits for the whole room refuses B (409) here, and that is the behaviour this guards
  const opened = await api("POST", `/api/groups/${groupId}/tasks`, { title: "Thread B" });
  expect(opened.status).toBe(201);
  const b = opened.body.task.threadId as string;
  expect((await group(groupId)).threadId).toBe(b);
  appendFileSync(join(fixture.info.dataDir, "l17-steps.out"), "opened-b\n");
  const decided = async () => ((await api("GET", "/api/decisions?limit=500")).body.decisions as any[]).find((r) => r.threadId === a && (r.decision === "card-shown" || r.decision === "auto-approved"));
  let row: any;
  for (let i = 0; i < 120 && !(row = await decided()); i++) await new Promise((r) => setTimeout(r, 250));
  expect({ decision: row?.decision, source: row?.source }).toEqual({ decision: "auto-approved", source: "no-limits" });
  await api("POST", `/api/groups/${groupId}/interrupt`, {});
}, 90000);

// W-SIBLINGS (ASTRA :25265 LATE High, P01b, index.ts projectOutputSiblings): a member's turn on room thread A watches the other
// members' outputs/ on A (hand-offs land in the lead's desk) while a screen has B open, so the lead's file is saved to Files on A.
it("W-SIBLINGS: a member runs on A while B is open; a file the lead's desk gets on A during the turn is published on A", async () => {
  const model = (await api("GET", "/api/instances")).body.instances.find((i: any) => i.instanceId === "verification").models.options[0].id;
  const made2 = async (name: string) => { const id = (await api("POST", "/api/bots", { name, modelSelection: { instanceId: "verification", model } })).body.bot.id as string; expect((await api("PATCH", `/api/bots/${id}`, { computer: "off", browser: false, composio: false, autoReview: "off" })).status).toBe(200); return id; };
  const lead = await made2("SiblingLead"), member = await made2("SiblingMember");
  const made = await api("POST", "/api/projects", { clientId: "lanes-1026-siblings", purpose: "Lanes siblings", mode: "bots", members: [lead, member], leadBotId: lead });
  expect(made.status).toBe(200);
  const groupId = made.body.group.id as string;
  // A is a room thread that is not Main (ASTRA 11ac227cf7: a fix that always routes to Main must go RED)
  const a = (await api("POST", `/api/groups/${groupId}/tasks`, { title: "Thread A" })).body.task.threadId as string;
  expect(a).not.toBe(made.body.group.threadId);
  // the member's turn on A holds (no tool runs) until the test has written the lead's file, so the file is new after beforeDispatch
  writeFileSync(join(fixture.info.dataDir, "l17-steps.json"), JSON.stringify({ messages: [[{ tool: "Bash", input: { command: "echo siblings" }, waitFor: "sibling-written" }]] }));
  // the lead works on A first (a real turn), so its desk on A is its admitted outputs/ (workspace.ts selectFileWorkspace)
  expect((await api("POST", `/api/groups/${groupId}/messages`, { text: "lead piece", threadId: a, sendId: "lanes-1026-send-siblings-lead", responderId: lead })).status).toBe(202);
  await until(() => rows("SELECT 1 FROM room_requests WHERE group_id=? AND target_thread_id=? AND verb IN ('owner_send','room_turn') AND state NOT IN ('queued','running')", groupId, a).length > 0 && running(groupId, a) === 0);
  expect(running(groupId, a)).toBe(0);
  const b = (await api("POST", `/api/groups/${groupId}/tasks`, { title: "Thread B" })).body.task.threadId as string;
  expect((await group(groupId)).threadId).toBe(b);
  const outputs = join(fixture.info.dataDir, "workspaces", lead, "threads", a, "outputs");
  const sent = await api("POST", `/api/groups/${groupId}/messages`, { text: "__fixture_permission_tool__ siblings", threadId: a, sendId: "lanes-1026-send-siblings", responderId: member });
  expect(sent.status).toBe(202);
  await until(() => running(groupId, a) > 0);
  expect({ runningOnA: running(groupId, a), open: (await group(groupId)).threadId }).toEqual({ runningOnA: 1, open: b });
  expect(await engineAtWork(a)).toBe(true);
  mkdirSync(outputs, { recursive: true });
  writeFileSync(join(outputs, "sibling-1026.md"), "# Lead hand-off\n");
  appendFileSync(join(fixture.info.dataDir, "l17-steps.out"), "sibling-written\n");
  await until(() => running(groupId, a) === 0);
  // the production Files read (GET /api/artifacts, what the Files screen lists) shows the lead's file on A, nowhere else
  await until(async () => (await savedSiblings(a)).length > 0, 40);
  expect({ a: await savedSiblings(a), b: await savedSiblings(b), main: await savedSiblings(made.body.group.threadId) }, JSON.stringify(rows("SELECT stage, thread_id, path_token, bot_id FROM output_publications")))
    .toEqual({ a: [{ path: "outputs/sibling-1026.md", botId: lead }], b: [], main: [] });
}, 90000);

// W-GOALWAKE (ASTRA pass 1 on d40b1d381a, index.ts goal start / change-plan wake): another screen opened thread B; the owner
// starts a goal. Its lead wake is project work, so it queues on the project's Main with Main's lineage, never on the open thread.
// MAIN-RULING :31925 (design r4 8.2): goal create and Start are retired goal writes. Ended with goals: "starting a goal wakes the lead
// on Main with Main's lineage, not on B"; the thread-lineage promise stays with the project wakes that remain (W-REDIRECT, W-ROUTINE-BOOT,
// W-REVIEWWAKE-LIVE in this file).
it("W-GOALWAKE: thread B is open; a goal create or Start is the retired-goal refusal, the old goal stays as it was and nothing wakes", async () => {
  const model = (await api("GET", "/api/instances")).body.instances.find((i: any) => i.instanceId === "verification").models.options[0].id;
  const bot = async (name: string) => {
    const made = (await api("POST", "/api/bots", { name, modelSelection: { instanceId: "verification", model } })).body.bot.id as string;
    expect((await api("PATCH", `/api/bots/${made}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
    return made;
  };
  const lead = await bot("GoalLead"), worker = await bot("GoalWorker");
  const room = (await api("POST", "/api/groups", { name: "Goal wake room", memberIds: [lead, worker], setup: { bulletin: "", defaultResponder: { kind: "member", botId: lead } } })).body.group;
  expect((await api("PATCH", `/api/groups/${room.id}`, { channelProject: { goal: "Launch the FAQ" } })).status).toBe(200);
  const groupId = room.id as string, main = room.threadId as string;
  const b = (await api("POST", `/api/groups/${groupId}/tasks`, { title: "Thread B" })).body.task.threadId as string;
  expect({ open: (await group(groupId)).threadId, notMain: b !== main }).toEqual({ open: b, notMain: true });
  expect(await api("POST", `/api/groups/${groupId}/project/goals`, { title: "Launch the FAQ", criteria: ["The FAQ is live"] })).toEqual(REFUSED);
  const goalId = oldGoal(groupId, "draft");
  const before = goalRows(groupId);
  expect(await api("PATCH", `/api/groups/${groupId}/project/goals/${goalId}`, { expectedRevision: before[0].revision, action: "start" })).toEqual(REFUSED);
  expect({ goals: goalRows(groupId), wakes: rows("SELECT 1 FROM room_requests WHERE group_id=? AND admission_key LIKE 'wake:goal-start:%'", groupId).length, main: main !== b })
    .toEqual({ goals: before, wakes: 0, main: true });
  await api("POST", `/api/groups/${groupId}/interrupt`, {});
}, 60000);

// W-GOALCHANGE (ASTRA pass 1 on d40b1d381a, index.ts goal start / change-plan wake, change_plan leg): a goal whose plan already
// waits for the owner's OK (fixture state, as the existing project-audit tests set it); another screen opened thread B; the
// owner's Change plan wakes the lead on Main with Main's lineage, never on the open thread.
// MAIN-RULING :31925: Change plan is a retired goal write. Ended with goals: "Change plan wakes the lead on Main, not on B".
it("W-GOALCHANGE: thread B is open; Change plan on a waiting plan is the retired-goal refusal, the goal stays as it was and nothing wakes", async () => {
  const model = (await api("GET", "/api/instances")).body.instances.find((i: any) => i.instanceId === "verification").models.options[0].id;
  const lead = (await api("POST", "/api/bots", { name: "PlanLead", modelSelection: { instanceId: "verification", model } })).body.bot.id as string;
  expect((await api("PATCH", `/api/bots/${lead}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
  const room = (await api("POST", "/api/groups", { name: "Goal change room", memberIds: [lead], setup: { bulletin: "", defaultResponder: { kind: "member", botId: lead } } })).body.group;
  expect((await api("PATCH", `/api/groups/${room.id}`, { channelProject: { goal: "Ship the guide" } })).status).toBe(200);
  const groupId = room.id as string, main = room.threadId as string;
  expect(await api("POST", `/api/groups/${groupId}/project/goals`, { title: "Ship the guide", criteria: ["The guide is out"] })).toEqual(REFUSED);
  const goalId = oldGoal(groupId, "awaiting_plan_ok");
  const b = (await api("POST", `/api/groups/${groupId}/tasks`, { title: "Thread B" })).body.task.threadId as string;
  expect({ open: (await group(groupId)).threadId, notMain: b !== main }).toEqual({ open: b, notMain: true });
  const revision = rows("SELECT revision FROM project_goals WHERE id=?", goalId)[0].revision as number;
  const before = goalRows(groupId);
  expect(await api("PATCH", `/api/groups/${groupId}/project/goals/${goalId}`, { expectedRevision: revision, action: "change_plan", note: "split the guide in two" })).toEqual(REFUSED);
  expect({ goals: goalRows(groupId), wakes: rows("SELECT 1 FROM room_requests WHERE group_id=? AND admission_key LIKE 'wake:goal-change:%'", groupId).length, main: main !== b })
    .toEqual({ goals: before, wakes: 0, main: true });
  await api("POST", `/api/groups/${groupId}/interrupt`, {});
}, 60000);

// W-ROUTINEKICK (ASTRA pass 1 on d40b1d381a, index.ts projectRoutine): another screen opened thread B; the owner's Run now of a
// project routine is project work, so its request, its authority row and the bot's reply are on Main, never on the open thread.
// A due run enters the same projectRoutine hook (routines.ts room-goal delivery), so it takes the same thread.
it("W-ROUTINEKICK: thread B is open; Run now of a project routine runs and answers on Main with its authority bound there, not on B", async () => {
  const model = (await api("GET", "/api/instances")).body.instances.find((i: any) => i.instanceId === "verification").models.options[0].id;
  const lead = (await api("POST", "/api/bots", { name: "RoutineLead", modelSelection: { instanceId: "verification", model } })).body.bot.id as string;
  expect((await api("PATCH", `/api/bots/${lead}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
  const room = (await api("POST", "/api/groups", { name: "Routine kickoff room", memberIds: [lead], setup: { bulletin: "", defaultResponder: { kind: "member", botId: lead } } })).body.group;
  expect((await api("PATCH", `/api/groups/${room.id}`, { channelProject: { goal: "Morning notes" } })).status).toBe(200);
  const groupId = room.id as string, main = room.threadId as string;
  const b = (await api("POST", `/api/groups/${groupId}/tasks`, { title: "Thread B" })).body.task.threadId as string;
  expect({ open: (await group(groupId)).threadId, notMain: b !== main }).toEqual({ open: b, notMain: true });
  const routine = await api("POST", "/api/routines", { botId: lead, name: "Kickoff notes", prompt: "ROUTINE_KICK write the notes", target: "room-goal", groupId, enabled: false, schedule: { type: "interval", everyMinutes: 60, anchorAt: Date.now() } });
  expect(routine.status).toBe(201);
  expect((await api("POST", `/api/routines/${routine.body.routine.id}/run`, {})).status).toBe(201);
  const label = (thread: string | null) => thread === main ? "Main" : thread === b ? "B" : thread;
  const request = () => rows("SELECT id, state, target_thread_id AS t, root_thread_id AS r FROM room_requests WHERE group_id=? AND verb='routine'", groupId);
  await until(() => request()[0]?.state === "done", 160);
  const req = request();
  const bound = rows("SELECT thread_id AS t FROM project_routine_authority WHERE request_id=?", String(req[0]?.id)).map((row) => label(row.t));
  const said = async (thread: string) => { const list = ((await api("GET", `/api/threads/${thread}/messages?limit=200`)).body?.messages as any[] ?? []); const at = list.findIndex((m) => m.role === "user" && String(m.text ?? "").includes("ROUTINE_KICK")); return at < 0 ? "none" : list.slice(at + 1).some((m) => m.from?.botId === lead && m.kind === "text") ? "asked+reply" : "asked"; };
  expect({ request: req.map((row) => ({ state: row.state, thread: label(row.t), root: label(row.r) })), bound, main: await said(main), b: await said(b), open: (await group(groupId)).threadId === b })
    .toEqual({ request: [{ state: "done", thread: "Main", root: "Main" }], bound: ["Main"], main: "asked+reply", b: "none", open: true });
}, 90000);

// W-REDIRECT (OPUS :24616 High 1, P01b class grep 5, index.ts Project Redirect): another screen opened thread B; the owner's
// Project Redirect is a note to the lead about the project, so its wake queues and runs on Main with Main's lineage, never on B.
it("W-REDIRECT: thread B is open; a Project Redirect wakes the lead on Main, not on the open thread", async () => {
  const groupId = await project();
  const main = (await group(groupId)).threadId as string;
  const b = (await api("POST", `/api/groups/${groupId}/tasks`, { title: "Thread B" })).body.task.threadId as string;
  expect((await group(groupId)).threadId).toBe(b);
  const sent = await api("POST", `/api/groups/${groupId}/project/control/redirect`, { clientId: "lanes-1026-redirect", text: "look at the budget first" });
  expect(sent.status).toBe(200);
  const wake = () => rows("SELECT target_thread_id AS thread, state FROM room_requests WHERE id=?", sent.body.requestId)[0];
  await until(() => wake()?.state !== "queued");
  expect({ thread: wake()?.thread, onB: rows("SELECT 1 FROM room_requests WHERE group_id=? AND target_thread_id=? AND verb='wake'", groupId, b).length })
    .toEqual({ thread: main, onB: 0 });
  // a named thread must be one this room owns: another room's thread is refused and queues nothing
  const other = (await group(await project())).threadId as string;
  const foreign = await api("POST", `/api/groups/${groupId}/project/control/redirect`, { clientId: "lanes-1026-redirect-foreign", text: "elsewhere", threadId: other });
  expect({ status: foreign.status, queued: rows("SELECT 1 FROM room_requests WHERE admission_key=?", `wake:redirect:${groupId}:lanes-1026-redirect-foreign`).length }).toEqual({ status: 400, queued: 0 });
}, 60000);

// W-GOALCLOSE (ASTRA pass 1 on d40b1d381a, index.ts projectCloseDeps): another screen opened thread B; the owner signs off a goal.
// The lead's close summary is project work, so its wake queues on the project's Main with Main's lineage, never on the open thread.
// MAIN-RULING :31925: sign-off is a retired goal write. Ended with goals: "sign-off wakes the lead for its summary on Main, not on B".
it("W-GOALCLOSE: thread B is open; signing off a goal is the retired-goal refusal, the goal stays as it was and no summary is queued", async () => {
  const model = (await api("GET", "/api/instances")).body.instances.find((i: any) => i.instanceId === "verification").models.options[0].id;
  const lead = (await api("POST", "/api/bots", { name: "CloseLead", modelSelection: { instanceId: "verification", model } })).body.bot.id as string;
  expect((await api("PATCH", `/api/bots/${lead}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
  const room = (await api("POST", "/api/groups", { name: "Goal close room", memberIds: [lead], setup: { bulletin: "", defaultResponder: { kind: "member", botId: lead } } })).body.group;
  expect((await api("PATCH", `/api/groups/${room.id}`, { channelProject: { goal: "Close the goal" } })).status).toBe(200);
  const groupId = room.id as string, main = room.threadId as string, goalId = `goal-close-${groupId}`;
  // fixture state only: a goal whose lead reported it done, waiting for the owner's sign-off (the routes below are real)
  const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"));
  try {
    db.exec("PRAGMA busy_timeout=5000");
    db.prepare("INSERT INTO project_goals(id,group_id,title,criteria,state,review,created_at,started_at) VALUES(?,?,'Close the goal',?,'awaiting_signoff',0,1,1)")
      .run(goalId, groupId, JSON.stringify([{ id: "k1", text: "It is done", setBy: "owner", proposed: false, met: true }]));
  } finally { db.close(); }
  const b = (await api("POST", `/api/groups/${groupId}/tasks`, { title: "Thread B" })).body.task.threadId as string;
  expect({ open: (await group(groupId)).threadId, notMain: b !== main }).toEqual({ open: b, notMain: true });
  const revision = rows("SELECT revision FROM project_goals WHERE id=?", goalId)[0].revision;
  const before = goalRows(groupId);
  expect(await api("PATCH", `/api/groups/${groupId}/project/goals/${goalId}`, { expectedRevision: revision, action: "sign_off" })).toEqual(REFUSED);
  expect({ goals: goalRows(groupId), summaries: rows("SELECT 1 FROM room_requests WHERE group_id=? AND admission_key LIKE 'goal-close%'", groupId).length, main: main !== b })
    .toEqual({ goals: before, summaries: 0, main: true });
  await api("POST", `/api/groups/${groupId}/interrupt`, {});
}, 60000);

it.each(["replay", "pre-bound"] as const)("W-ROUTINE-BOOT: %s run keeps its thread when another task is open", async (mode) => {
  const instance = (await api("GET", "/api/instances")).body.instances.find((row: any) => row.instanceId === "verification");
  const lead = (await api("POST", "/api/bots", { name: `Routine ${mode}`, modelSelection: { instanceId: "verification", model: instance.models.options[0].id } })).body.bot.id as string;
  expect((await api("PATCH", `/api/bots/${lead}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
  const made = await api("POST", "/api/projects", { clientId: `routine-boot-${mode}`, purpose: "Routine notes", mode: "chat", members: [lead], leadBotId: lead });
  expect(made.status).toBe(200);
  const groupId = made.body.group.id as string, main = made.body.group.threadId as string;
  const routine = await api("POST", "/api/routines", { botId: lead, name: "Write notes", prompt: "Write the routine notes", target: "room-goal", groupId, enabled: false, schedule: { type: "interval", everyMinutes: 60, anchorAt: Date.now() } });
  expect(routine.status).toBe(201);
  const started = await api("POST", `/api/routines/${routine.body.routine.id}/run`, {});
  expect(started.status).toBe(201);
  const original = started.body.run;
  const requests = (id: string) => rows("SELECT id,state,target_thread_id AS target,root_thread_id AS root FROM room_requests WHERE admission_key=?", `routine:${id}`);
  await until(() => requests(original.id)[0]?.state === "done", 160);
  expect(requests(original.id)).toMatchObject([{ state: "done", target: main, root: main }]);
  const b = (await api("POST", `/api/groups/${groupId}/tasks`, { title: "Bound thread" })).body.task.threadId as string;
  const c = (await api("POST", `/api/groups/${groupId}/tasks`, { title: "Open thread" })).body.task.threadId as string;
  expect((await group(groupId)).threadId).toBe(c);

  // The supported inline run shape models the journal state before delivery was saved.
  // Replay keeps the real, committed request. A distinct old run already bound to B has no request yet.
  const seeded = mode === "replay"
    ? { ...original, status: "queued", threadId: undefined }
    : { ...original, id: "fixture-pre-bound", status: "queued", threadId: b, prompt: "Write the pre-bound routine notes" };
  const expected = b;
  const originalRequest = requests(original.id)[0].id;
  await fixture.stop();
  if (mode === "replay") {
    const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"));
    try {
      // The older delivery committed its request and authority on B before the run state was saved.
      db.prepare("UPDATE room_requests SET target_thread_id=?,root_thread_id=? WHERE id=?").run(b, b, originalRequest);
      db.prepare("UPDATE project_routine_authority SET thread_id=? WHERE request_id=?").run(b, originalRequest);
    } finally { db.close(); }
  }
  const file = join(fixture.info.dataDir, "routines.json");
  const disk = JSON.parse(readFileSync(file, "utf8"));
  writeFileSync(file, JSON.stringify({ ...disk, runs: [seeded] }));
  await fixture.restart();
  const proof = await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string };
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };

  let run: any;
  await until(async () => {
    run = (await api("GET", "/api/routines")).body.runs.find((entry: any) => entry.id === seeded.id);
    return run?.status === "completed" && requests(seeded.id)[0]?.state === "done";
  }, 160);
  const request = requests(seeded.id)[0];
  const authority = rows("SELECT thread_id AS thread FROM project_routine_authority WHERE request_id=?", request?.id ?? "");
  const promptCounts = await Promise.all([main, b, c].map(async (thread) =>
    ((await api("GET", `/api/threads/${thread}/messages?limit=200`)).body?.messages ?? [])
      .filter((message: any) => message.role === "user" && message.text === `Write notes: ${seeded.prompt}`).length));
  expect({ run: run?.status, runThread: run?.threadId, request: request?.state, target: request?.target, root: request?.root, authority, promptCounts, reused: request?.id === originalRequest })
    .toEqual({ run: "completed", runThread: expected, request: "done", target: expected, root: expected, authority: [{ thread: expected }], promptCounts: mode === "replay" ? [1, 0, 0] : [0, 1, 0], reused: mode === "replay" });
}, 90_000);

it("W-ROUTINE-DUE: a scheduler run binds to Main with another task open", async () => {
  const instance = (await api("GET", "/api/instances")).body.instances.find((row: any) => row.instanceId === "verification");
  const lead = (await api("POST", "/api/bots", { name: "Due routine lead", modelSelection: { instanceId: "verification", model: instance.models.options[0].id } })).body.bot.id as string;
  expect((await api("PATCH", `/api/bots/${lead}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
  const made = await api("POST", "/api/projects", { clientId: "routine-due", purpose: "Scheduled notes", mode: "chat", members: [lead], leadBotId: lead });
  expect(made.status).toBe(200);
  const groupId = made.body.group.id as string, main = made.body.group.threadId as string;
  const b = (await api("POST", `/api/groups/${groupId}/tasks`, { title: "Open task" })).body.task.threadId as string;
  expect((await group(groupId)).threadId).toBe(b);
  const madeRoutine = await api("POST", "/api/routines", { botId: lead, name: "Due notes", prompt: "Write the scheduled notes", target: "room-goal", groupId, enabled: true, schedule: { type: "once", at: Date.now() + 2_000 } });
  expect(madeRoutine.status).toBe(201);
  const requests = () => rows("SELECT id,state,target_thread_id AS target,root_thread_id AS root FROM room_requests WHERE group_id=? AND verb='routine'", groupId);
  await until(() => requests()[0]?.state === "done", 350);
  const runs = (await api("GET", "/api/routines")).body.runs.filter((run: any) => run.routineId === madeRoutine.body.routine.id);
  const queued = requests();
  const authority = rows("SELECT trigger,thread_id AS thread FROM project_routine_authority WHERE request_id=?", queued[0]?.id ?? "");
  expect({ runs: runs.map((run: any) => [run.triggerSource, run.threadId]), request: queued.map(({ id: _id, ...request }) => request), authority })
    .toEqual({ runs: [["schedule", main]], request: [{ state: "done", target: main, root: main }], authority: [{ trigger: "schedule", thread: main }] });
}, 120_000);

async function repeat(groupId: string, threadId: string, botId: string, enabled = true, at?: number) {
  return api("POST", "/api/routines", { name: "Weekly notes", prompt: "Write the weekly notes", target: "room-goal", groupId, threadId, botId, enabled,
    schedule: at ? { type: "once", at } : { type: "interval", everyMinutes: 1440, anchorAt: Date.now() + 86_400_000 } });
}

it.each(["archive", "move"])("W-P09-REPEAT %s requires fresh consent and durably pauses only this thread's routines", async (action) => {
  const groupId = await project(), toGroupId = await project(), bot = ids[1];
  const tasks = `/api/groups/${groupId}/tasks`;
  const thread = (await api("POST", tasks, { title: "Weekly", botId: bot })).body.task.threadId;
  const other = (await api("POST", tasks, { title: "Other", botId: bot })).body.task.threadId;
  const create = async (id: string, enabled = true) => {
    const made = await repeat(groupId, id, bot, enabled);
    expect(made.status).toBe(201);
    return made.body.routine;
  };
  const first = await create(thread), second = await create(thread), off = await create(thread, false), sibling = await create(other);
  const state = async () => {
    const list = (await api("GET", "/api/routines")).body.routines;
    return [first, second, off, sibling].map(({ id, updatedAt }) => {
      const current = list.find((r: any) => r.id === id);
      return [current.enabled, current.nextRunAt === null, current.updatedAt > updatedAt];
    });
  };
  const path = `${tasks}/${thread}`;
  const act = (confirmPause?: string) => action === "move"
    ? api("POST", path + "/move", { toGroupId, confirmPause })
    : api("PATCH", path, { archived: true, title: "Saved", confirmPause });
  const challenge = await act();
  const before = await state();
  const wrong = action === "move"
    ? await api("PATCH", path, { archived: true, confirmPause: challenge.body.confirmPause })
    : await api("POST", path + "/move", { toGroupId, confirmPause: challenge.body.confirmPause });
  const route = `/api/routines/${first.id}`;
  const edit = await api("PATCH", route, { name: "Updated" });
  const stale = await act(challenge.body.confirmPause);
  const unchanged = (await group(groupId)).tasks.find((task: any) => task.threadId === thread);
  const afterStale = await state();
  const accepted = await act(stale.body.confirmPause);
  await fixture.restart();
  headers["x-murage-surface-secret"] = (await (await fetch(fixture.info.url + "/api/desktop-secret")).json() as any).secret;
  const paused = await state();
  const located = (await group(action === "move" ? toGroupId : groupId)).tasks.find((task: any) => task.threadId === thread);
  const resume = await api("PATCH", route, { enabled: true });
  const run = await api("POST", route + "/run", {});
  const invalid = await repeat(groupId, thread, bot);
  if (action === "archive") await api("PATCH", path, { archived: false });
  const on = [true, false, false], unchangedOff = [false, true, false], disabled = [false, true, true];
  expect({ ask: [challenge.status, challenge.body.code, challenge.body.count], before, wrong: wrong.status, edit: edit.status,
    stale: [stale.status, stale.body.code, unchanged?.title, unchanged?.archivedAt], afterStale, accepted: accepted.status, paused,
    located: [located?.title, !!located?.archivedAt], refused: [resume.status, run.status, invalid.status], final: await state() })
    .toEqual({ ask: [409, "confirm_pause_routines", 2], before: [on, on, unchangedOff, on], wrong: 409, edit: 200,
      stale: [409, "confirm_pause_routines", "Weekly", undefined], afterStale: [[true, false, true], on, unchangedOff, on],
      accepted: 200, paused: [disabled, disabled, unchangedOff, on], located: action === "move" ? ["Weekly", false] : ["Saved", true],
      refused: [409, 409, 409], final: [disabled, disabled, unchangedOff, on] });
}, 60_000);

async function repeatProject() {
  const instance = (await api("GET", "/api/instances")).body.instances.find((row: any) => row.instanceId === "verification");
  const bot = (await api("POST", "/api/bots", { name: "Repeat lead", modelSelection: { instanceId: "verification", model: instance.models.options[0].id } })).body.bot.id as string;
  expect((await api("PATCH", `/api/bots/${bot}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
  const made = await api("POST", "/api/projects", { clientId: `repeat-${++projects}`, purpose: "Weekly", mode: "chat", members: [bot], leadBotId: bot });
  expect(made.status).toBe(200);
  return { groupId: made.body.group.id as string, bot };
}

it("W-P09-REPEAT rejects the wrong bot, a different project and retargeting through edits", async () => {
  const groupId = await project(), other = await project(), bot = ids[1];
  const thread = (await api("POST", `/api/groups/${groupId}/tasks`, { title: "Weekly", botId: bot })).body.task.threadId;
  const made = await repeat(groupId, thread, bot);
  expect(made.status).toBe(201);
  const route = `/api/routines/${made.body.routine.id}`;
  const wrong = await repeat(groupId, thread, ids[2]);
  const foreign = await repeat(other, thread, bot);
  const changeBot = await api("PATCH", route, { botId: ids[2] });
  const changeProject = await api("PATCH", route, { groupId: other });
  const changeTarget = await api("PATCH", route, { target: "bot" });
  const list = (await api("GET", "/api/routines")).body.routines.filter((r: any) => r.threadId === thread);
  expect({ refused: [wrong, foreign, changeBot, changeProject, changeTarget].map(r => r.status), bindings: list.map((r: any) => [r.id, r.groupId, r.botId]) })
    .toEqual({ refused: [409, 409, 409, 409, 409], bindings: [[made.body.routine.id, groupId, bot]] });
});

it.each(["manual", "schedule"])("W-P09-REPEAT %s binds the run, request and authority to the selected task", async (trigger) => {
  const { groupId, bot } = await repeatProject();
  const tasks = `/api/groups/${groupId}/tasks`;
  const thread = (await api("POST", tasks, { title: "Weekly", botId: bot })).body.task.threadId;
  await api("POST", tasks, { title: "Other" });
  const made = await repeat(groupId, thread, bot, true, trigger === "manual" ? undefined : Date.now() + 2_000);
  expect(made.status).toBe(201);
  const id = made.body.routine.id;
  if (trigger === "manual") expect((await api("POST", `/api/routines/${id}/run`, {})).status).toBe(201);
  const requests = () => rows(`SELECT r.state, r.target_thread_id AS target, r.root_thread_id AS root, r.to_bot_id AS bot,
    a.thread_id AS thread, a.trigger, a.run_id AS run, r.work_item_id AS card
    FROM room_requests r LEFT JOIN project_routine_authority a ON a.request_id=r.id WHERE r.group_id=? AND r.verb='routine'`, groupId);
  await until(() => requests()[0]?.state === "done", 350);
  const runs = (await api("GET", "/api/routines")).body.runs.filter((run: any) => run.routineId === id);
  const messages = (await api("GET", `/api/threads/${thread}/messages?limit=20`)).body.messages;
  const prompts = messages.filter((m: any) => m.role === "user" && m.text === "Weekly notes: Write the weekly notes");
  expect({ bound: made.body.routine.threadId, runs: runs.map((r: any) => r.threadId), requests: requests(), prompts: prompts.length, reply: messages.some((m: any) => m.from?.botId === bot && m.kind === "text") })
    .toEqual({ bound: thread, runs: [thread], requests: [{ state: "done", target: thread, root: thread, bot, thread, trigger, run: runs[0]?.id, card: null }], prompts: 1, reply: true });
}, 120_000);

it("W-P09-REPEAT deleted task refuses a scheduled run instead of posting to Main", async () => {
  const { groupId, bot } = await repeatProject();
  const tasks = `/api/groups/${groupId}/tasks`;
  const thread = (await api("POST", tasks, { title: "Weekly", botId: bot })).body.task.threadId;
  const made = await repeat(groupId, thread, bot, true, Date.now() + 3_000);
  expect(made.status).toBe(201);
  expect((await api("DELETE", `${tasks}/${thread}`)).status).toBe(200);
  const runs = async () => (await api("GET", "/api/routines")).body.runs.filter((r: any) => r.routineId === made.body.routine.id);
  await until(async () => ["failed", "completed"].includes((await runs())[0]?.status), 350);
  expect({ runs: (await runs()).map((r: any) => r.status), requests: rows("SELECT id FROM room_requests WHERE group_id=? AND verb='routine'", groupId) })
    .toEqual({ runs: ["failed"], requests: [] });
}, 120_000);

it("W-P09-REPEAT queued Run now survives a confirmed Archive while another thread holds the room", async () => {
  const groupId = await project(), bot = ids[1];
  const thread = (await api("POST", `/api/groups/${groupId}/tasks`, { title: "Weekly", botId: bot })).body.task.threadId;
  const made = await repeat(groupId, thread, bot);
  expect(made.status).toBe(201);
  const path = `/api/groups/${groupId}/tasks/${thread}`;
  const ask = await api("PATCH", path, { archived: true });
  await threadWorking(groupId, "Long job", ids[2], "repeat-held");
  const started = await api("POST", `/api/routines/${made.body.routine.id}/run`, {});
  const tried = await api("PATCH", path, { archived: true, confirmPause: ask.body.confirmPause });
  const list = (await api("GET", "/api/routines")).body;
  expect({ started: started.status, archive: tried.status, challenge: tried.body.code, mark: (await group(groupId)).tasks.find((t: any) => t.threadId === thread)?.archivedAt,
    enabled: list.routines.find((r: any) => r.id === made.body.routine.id).enabled, run: list.runs.find((r: any) => r.id === started.body.run?.id)?.status })
    .toEqual({ started: 201, archive: 409, challenge: undefined, mark: undefined, enabled: true, run: "queued" });
}, 60_000);

});

describe("1.0.25 card starts", () => {
useProjectServer(CARD_1025_INSTRUMENTATION);

// W-SIBLINGS-DESK (same High, the fallback leg): a member's started card runs in its project desk, which is no room thread, so the
// hand-off roots are the other members' outputs/ on Main, never on the thread a screen has open (B).
it("W-SIBLINGS-DESK: a member's card runs in its desk while B is open; a file the lead's Main desk gets during the turn is published on Main", async () => {
  const model = (await api("GET", "/api/instances")).body.instances.find((i: any) => i.instanceId === "verification").models.options[0].id;
  const made2 = async (name: string) => { const id = (await api("POST", "/api/bots", { name, modelSelection: { instanceId: "verification", model } })).body.bot.id as string; expect((await api("PATCH", `/api/bots/${id}`, { computer: "off", browser: false, composio: false, autoReview: "off" })).status).toBe(200); return id; };
  const lead = await made2("DeskLead"), member = await made2("DeskMember");
  const made = await api("POST", "/api/projects", { clientId: "lanes-1026-siblings-desk", purpose: "Lanes siblings desk", mode: "bots", members: [lead, member], leadBotId: lead });
  expect(made.status).toBe(200);
  const groupId = made.body.group.id as string, main = made.body.group.threadId as string;
  // the lead works on Main first (a real turn), so its desk on Main is its admitted outputs/
  expect((await api("POST", `/api/groups/${groupId}/messages`, { text: "lead piece", threadId: main, sendId: "lanes-1026-send-desk-lead", responderId: lead })).status).toBe(202);
  await until(() => rows("SELECT 1 FROM room_requests WHERE group_id=? AND target_thread_id=? AND verb IN ('owner_send','room_turn') AND state NOT IN ('queued','running')", groupId, main).length > 0 && running(groupId, main) === 0);
  expect(running(groupId, main)).toBe(0);
  const b = (await api("POST", `/api/groups/${groupId}/tasks`, { title: "Thread B" })).body.task.threadId as string;
  expect((await group(groupId)).threadId).toBe(b);
  // the member's card turn holds until the test has written the lead's file (the marker sits in the card text, not the prompt's last line)
  writeFileSync(join(fixture.info.dataDir, "l17-steps.json"), JSON.stringify({ messages: [[{ tool: "Bash", input: { command: "echo desk" }, waitFor: "desk-sibling-written" }]] }));
  const card = (await api("POST", `/api/groups/${groupId}/board/cards`, { clientId: "lanes-1026-desk-card", title: "Desk card", description: "__fixture_permission_tool__ desk", assigneeBotId: member, writes: false })).body.card;
  const revision = ((await api("GET", `/api/groups/${groupId}/board`)).body.cards as any[]).find((entry) => entry.id === card.id).revision;
  expect((await api("PATCH", `/api/groups/${groupId}/board/cards/${card.id}`, { expectedRevision: revision, action: "start" })).status).toBe(200);
  const memberState = async () => ((await api("GET", "/api/bots?messages=0")).body.bots as any[]).find((entry) => entry.id === member);
  const desk = async () => (await memberState()).tasks.find((task: any) => task.channelProjectDesk?.groupId === groupId)?.threadId as string | undefined;
  await until(async () => Boolean(await desk()) && Boolean((await memberState()).busy));
  const deskThread = await desk();
  expect({ desk: Boolean(deskThread), roomThread: Boolean(((await group(groupId)).tasks as any[] ?? []).find((t) => t.threadId === deskThread)), busy: Boolean((await memberState()).busy), open: (await group(groupId)).threadId })
    .toEqual({ desk: true, roomThread: false, busy: true, open: b });
  expect(await engineAtWork(deskThread!)).toBe(true);
  const outputs = join(fixture.info.dataDir, "workspaces", lead, "threads", main, "outputs");
  mkdirSync(outputs, { recursive: true });
  writeFileSync(join(outputs, "sibling-main-1026.md"), "# Lead desk hand-off\n");
  appendFileSync(join(fixture.info.dataDir, "l17-steps.out"), "desk-sibling-written\n");
  await until(async () => !(await memberState()).busy);
  await until(async () => (await savedSiblings(main)).length > 0, 40);
  expect({ main: await savedSiblings(main), b: await savedSiblings(b), desk: await savedSiblings(deskThread!) }, JSON.stringify(rows("SELECT stage, thread_id, path_token, bot_id FROM output_publications")))
    .toEqual({ main: [{ path: "outputs/sibling-main-1026.md", botId: lead }], b: [], desk: [] });
}, 90000);

// W-CARDRESULT (ASTRA 9154db5149 carried High, P01b class, handoff-boundary.ts runDeliverCardResult): a card carries no room thread
// (only its desk), so its owed result and its result line go to the project's Main, never to the thread a screen has open (B).
it("W-CARDRESULT: thread B is open; a member's finished card wakes the lead on Main with its result, nothing on B", async () => {
  const model = (await api("GET", "/api/instances")).body.instances.find((i: any) => i.instanceId === "verification").models.options[0].id;
  const member = (await api("POST", "/api/bots", { name: "ResultMember", modelSelection: { instanceId: "verification", model } })).body.bot.id as string;
  expect((await api("PATCH", `/api/bots/${member}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
  // the project room as project-card-engine-api.test.ts makes it (its card result reaches the room there)
  const room = (await api("POST", "/api/groups", { name: "Result room", memberIds: [member], setup: { bulletin: "Results", defaultResponder: { kind: "member", botId: member } } })).body.group;
  expect((await api("PATCH", `/api/groups/${room.id}`, { channelProject: { goal: "Count results" } })).status).toBe(200);
  const groupId = room.id as string, main = room.threadId as string;
  const b = (await api("POST", `/api/groups/${groupId}/tasks`, { title: "Thread B" })).body.task.threadId as string;
  expect({ open: (await group(groupId)).threadId, notMain: b !== main }).toEqual({ open: b, notMain: true });
  const card = (await api("POST", `/api/groups/${groupId}/board/cards`, { clientId: "lanes-1026-cardresult-card", title: "Count results", assigneeBotId: member, writes: false })).body.card;
  expect((await api("PATCH", `/api/groups/${groupId}/board/cards/${card.id}`, { expectedRevision: card.revision, action: "start" })).status).toBe(200);
  const state = async () => ((await api("GET", `/api/groups/${groupId}/board`)).body.cards as any[]).find((entry) => entry.id === card.id)?.state;
  await until(async () => (await state()) === "done", 180);
  expect(await state()).toBe("done");
  // the production thread read (what a screen shows for a thread): the card's result line and the member's result copy
  const delivered = async (thread: string) => ((await api("GET", `/api/threads/${thread}/messages?limit=200`)).body?.messages as any[] ?? [])
    .flatMap((m) => m.murage?.kind === "result" ? ["line"] : m.from?.botId === member || String(m.tool?.name ?? "").includes("result for") ? ["result"] : []);
  await until(async () => (await delivered(main)).length + (await delivered(b)).length > 1 && rows("SELECT 1 FROM room_requests WHERE group_id=? AND verb='wake' AND state IN ('queued','running')", groupId).length === 0, 60);
  const raw = async (thread: string) => JSON.stringify(((await api("GET", `/api/threads/${thread}/messages?limit=200`)).body?.messages as any[] ?? []).map((m) => ({ from: m.from?.botId === member, kind: m.kind, murage: m.murage?.kind, tool: m.tool?.name })));
  // the lead's return wake (index.ts returnThread) runs on Main: its turn there is how the owner gets the card's result
  const wakes = () => rows("SELECT target_thread_id = ? AS onMain, target_thread_id = ? AS onB FROM room_requests WHERE group_id=? AND verb='wake'", main, b, groupId);
  expect({ wakes: wakes(), main: [...new Set(await delivered(main))].sort(), b: await delivered(b) }, await raw(main) + await raw(b))
    .toEqual({ wakes: [{ onMain: 1, onB: 0 }], main: ["line", "result"], b: [] });
}, 90000);

// W-REVIEWWAKE-LIVE (ASTRA pass 3 on d81acc56b6, index.ts roomCompletionHooks.reviewWake): another screen opened thread B; an owner
// card of a goal with review on finishes its run into review, and its completion wakes the lead about it. The live branch is reached
// only by a run nobody is returned to: one dispatched while the lead part was off (project-card-executor.ts otherwise names the lead
// as its return bot at dispatch). That wake belongs to the project's Main, never to the thread a screen has open (the held path, a
// lead set after the run ended, is W-REVIEWWAKE in project-turn-engine-api.test.ts).
it("W-REVIEWWAKE-LIVE: thread B is open; an owner card that finishes into review wakes the lead on Main, not on B", async () => {
  const model = (await api("GET", "/api/instances")).body.instances.find((i: any) => i.instanceId === "verification").models.options[0].id;
  const bot = async (name: string) => {
    const made = (await api("POST", "/api/bots", { name, modelSelection: { instanceId: "verification", model } })).body.bot.id as string;
    expect((await api("PATCH", `/api/bots/${made}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
    return made;
  };
  const lead = await bot("ReviewLead"), worker = await bot("ReviewWorker");
  // the project room as project-card-engine-api.test.ts and R3c C1 make it (lead = default responder)
  const room = (await api("POST", "/api/groups", { name: "Review wake room", memberIds: [lead, worker], setup: { bulletin: "", defaultResponder: { kind: "member", botId: lead } } })).body.group;
  expect((await api("PATCH", `/api/groups/${room.id}`, { channelProject: { goal: "Review the plan" } })).status).toBe(200);
  const groupId = room.id as string, main = room.threadId as string;
  // 1.0.26 makes and starts no goal (MAIN-RULING :31925: create is refused). The working goal, review on, is its own row, live in
  // 1.0.26 as project-turn-engine-api.test.ts project() makes it, so boot step 0 does not retire it.
  expect(await api("POST", `/api/groups/${groupId}/project/goals`, { title: "Review the plan", criteria: ["The plan exists"], review: true })).toEqual(REFUSED);
  const goal = { id: `goal-review-${groupId}` };
  {
    const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"));
    try {
      db.exec("PRAGMA busy_timeout=5000");
      db.prepare("INSERT INTO project_goals(id,group_id,title,criteria,state,review,created_at,started_at) VALUES(?,?,'Review the plan',?,'working',1,1,1)")
        .run(goal.id, groupId, JSON.stringify([{ id: "k1", text: "The plan exists", setBy: "owner", proposed: false, met: false }]));
      db.prepare("INSERT INTO project_activity (id, group_id, at, kind, actor, goal_id, detail) VALUES (?, ?, 1, 'goal_state', 'owner', ?, ?)")
        .run(`live-${goal.id}`, groupId, goal.id, JSON.stringify({ from: "draft", to: "planning", app: "1.0.26" }));
    } finally { db.close(); }
  }
  await until(() => rows("SELECT 1 FROM room_requests WHERE group_id=? AND verb='wake' AND state IN ('queued','running')", groupId).length === 0, 160);
  // the lead part is off while the owner's card is dispatched, so nobody is named to return to (project-card-executor.ts reads the
  // lead at dispatch); its setting keeps the lead, which reviewWake reads at the run's end
  const lead1 = async (on: boolean) => expect((await api("PATCH", "/api/config", { features: { projectsLead: on } })).status).toBe(200);
  await lead1(false);
  try {
    const b = (await api("POST", `/api/groups/${groupId}/tasks`, { title: "Thread B" })).body.task.threadId as string;
    expect({ open: (await group(groupId)).threadId, notMain: b !== main }).toEqual({ open: b, notMain: true });
    const card = (await api("POST", `/api/groups/${groupId}/board/cards`, { clientId: "lanes-1026-reviewwake-card", title: "Draft the plan", assigneeBotId: worker, goalId: goal.id, writes: false })).body.card;
    expect((await api("PATCH", `/api/groups/${groupId}/board/cards/${card.id}`, { expectedRevision: card.revision, action: "start" })).status).toBe(200);
    const run = () => rows("SELECT id, return_bot_id AS back FROM room_requests WHERE group_id=? AND work_item_id=? AND verb='assign' AND state='done'", groupId, card.id)[0] as { id: string; back: string | null } | undefined;
    await until(() => Boolean(run()), 240);
    expect(run(), JSON.stringify(rows("SELECT verb, state, refusal, outcome_note AS note, return_bot_id AS back FROM room_requests WHERE group_id=? ORDER BY created_at", groupId))).toMatchObject({ back: null });
    // every lead wake that carries the run (its own `wake:review:<run>` key, or joined into another wake's results)
    const wakes = () => { const id = run()?.id; return id ? rows("SELECT DISTINCT CASE target_thread_id WHEN ? THEN 'Main' WHEN ? THEN 'B' ELSE target_thread_id END AS thread, to_bot_id AS bot FROM room_requests WHERE group_id=? AND verb='wake' AND (admission_key LIKE ? OR payload_text LIKE ?)", main, b, groupId, `wake:review:${id}%`, `%"requestId":${JSON.stringify(id)}%`) : []; };
    await until(() => wakes().length > 0, 40);
    const state = ((await api("GET", `/api/groups/${groupId}/board`)).body.cards as any[]).find((entry) => entry.id === card.id)?.state;
    expect({ state, wakes: wakes() }).toEqual({ state: "review", wakes: [{ thread: "Main", bot: lead }] });
  } finally { await lead1(true); }
  await api("POST", `/api/groups/${groupId}/interrupt`, {});
}, 120000);

// W-PERM (ASTRA :24945 LATE High, P01b class grep 4, index.ts openPermissionCandidates): a project room has a thread a channel person
// talks in (G) and an owner thread (C). Which of them a screen has open must change neither the room-owner exclusion of the bot's
// project work nor the preview the owner confirms: the room is judged on every thread it owns, fail closed.
it("W-PERM: a room with a channel person's thread; opening the owner's thread leaves the bot's project work excluded and the preview unchanged", async () => {
  const bot = (await api("POST", "/api/bots", { name: "PermRefresh", modelSelection: { instanceId: "hold", model: (await api("GET", "/api/instances")).body.instances.find((i: any) => i.instanceId === "hold").models.options[0].id } })).body.bot.id as string;
  expect((await api("PATCH", `/api/bots/${bot}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
  const made = await api("POST", "/api/projects", { clientId: "lanes-1026-perm", purpose: "Lanes perm", mode: "bots", members: [bot], leadBotId: bot });
  expect(made.status).toBe(200);
  const groupId = made.body.group.id as string;
  // the bot's project work: a started card gives it its desk task in this room (real board routes)
  const card = (await api("POST", `/api/groups/${groupId}/board/cards`, { clientId: "lanes-1026-perm-card", title: "Perm card", description: "Perm card", assigneeBotId: bot, writes: false })).body.card;
  const revision = ((await api("GET", `/api/groups/${groupId}/board`)).body.cards as any[]).find((entry) => entry.id === card.id).revision;
  expect((await api("PATCH", `/api/groups/${groupId}/board/cards/${card.id}`, { expectedRevision: revision, action: "start" })).status).toBe(200);
  const desk = async () => ((await api("GET", "/api/bots?messages=0")).body.bots as any[]).find((entry) => entry.id === bot).tasks.find((task: any) => task.channelProjectDesk?.groupId === groupId)?.threadId as string | undefined;
  await until(async () => Boolean(await desk()));
  const deskThread = await desk();
  expect(deskThread).toBeTruthy();
  const g = (await api("POST", `/api/groups/${groupId}/tasks`, { title: "Person thread" })).body.task.threadId as string;
  const c = (await api("POST", `/api/groups/${groupId}/tasks`, { title: "Owner thread" })).body.task.threadId as string;
  // fixture state only: thread G is bound to a channel person (what a person's channel conversation records); the routes below are real
  const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"));
  try {
    db.exec("PRAGMA busy_timeout=5000");
    db.prepare("INSERT INTO memory_scopes VALUES('scope-lanes-perm','conversation','lanes-perm','[]',0)").run();
    db.prepare("INSERT INTO memory_scope_bindings VALUES(?, 'scope-lanes-perm', 'human-thread', ?, 1, 'granted', ?)").run(`human-thread:${g}`, g, JSON.stringify({ personId: "person-lanes", bindingId: "human-binding:lanes", revision: 1 }));
  } finally { db.close(); }
  const preview = async (open: string) => {
    expect((await api("POST", `/api/groups/${groupId}/tasks/${open}`, {})).status).toBe(200);
    expect((await group(groupId)).threadId).toBe(open);
    const shown = await api("POST", `/api/bots/${bot}/permissions/refresh`, { scope: "open", targetLevel: "no-limits" });
    expect(shown.status).toBe(200);
    const reasons = Object.fromEntries([...shown.body.eligible.map((t: any) => [t.threadId, "eligible"]), ...shown.body.skipped.map((t: any) => [t.threadId, t.reason])]);
    return { rosterId: shown.body.rosterId as string, reasons };
  };
  const onG = await preview(g);
  expect(onG.reasons[deskThread!]).toBe("room-owner");
  const onC = await preview(c);
  // ASTRA :25069/:25265: the owner confirms the preview shown on G with the bot PATCH (index.ts planLevelChange -> openPermissionCandidates)
  // after opening C; the PATCH re-plans the preview, so a roster that follows the open thread refuses it as stale
  expect((await api("POST", `/api/groups/${groupId}/tasks/${g}`, {})).status).toBe(200);
  const shownOnG = (await api("POST", `/api/bots/${bot}/permissions/refresh`, { scope: "open", targetLevel: "no-limits" })).body;
  expect((await api("POST", `/api/groups/${groupId}/tasks/${c}`, {})).status).toBe(200);
  const confirmed = await api("PATCH", `/api/bots/${bot}`, { settingsScope: "defaults", autoApprove: true, fullAccess: true, acknowledgeFullAccess: true, noLimits: true, acknowledgeNoLimits: true, previewId: shownOnG.previewId, ifRev: shownOnG.botRev });
  expect({ status: confirmed.status, error: confirmed.body?.error }).toEqual({ status: 200, error: undefined });
  expect({ desk: onC.reasons[deskThread!], sameRoster: onC.rosterId === onG.rosterId }).toEqual({ desk: "room-owner", sameRoster: true });
  await api("POST", `/api/groups/${groupId}/interrupt`, {});
}, 60000);
});
