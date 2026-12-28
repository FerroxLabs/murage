// up2-1225 #8081: a room goal that waits on the owner ends on the owner's answer, also when only the answer was stored (a crash or an older
// version between the room's line and the routine's save), and never on a line that starts nobody. A real server, its real room route and
// real restarts; the one fixture hook stands in for that crash (the process kills itself) or older version (the routine is not told).
import { chmodSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";

const serverDir = dirname(fileURLToPath(import.meta.url));
const FAKE_ACP = join(serverDir, "testing", "fake-acp-cli.ts");
let fixture: VerificationServer, headers: Record<string, string>;
const api = async (method: string, path: string, body?: unknown) => {
  const response = await fetch(`${fixture.info.url}${path}`, { method, headers: { ...headers, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  const read = await response.json().catch(() => ({})) as any;
  expect(response.status, JSON.stringify(read)).toBeLessThan(300);
  return read;
};
const login = async () => {
  const proof = await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string };
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
};
const restart = async () => { await fixture.restart(); await login(); };
const hook = (name: "untold" | "crash" | "note-crash") => join(fixture.info.dataDir, `goal-answer-${name}`);
const count = (sql: string, ...args: string[]) => {
  const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
  try { return (db.prepare(sql).get(...args) as { n: number }).n; } finally { db.close(); }
};
const stored = (threadId: string, text: string) => count("SELECT count(*) AS n FROM messages WHERE thread_id=? AND json_extract(json,'$.text')=?", threadId, text);
/** Member turns asked for by the room line with these words. */
const turnsUnder = (threadId: string, text: string) =>
  count("SELECT count(*) AS n FROM room_requests WHERE verb='room_turn' AND parent_id=(SELECT json_extract(json,'$.requestId') FROM messages WHERE thread_id=? AND json_extract(json,'$.text')=?)", threadId, text);
const runOf = async (runId: string) => ((await api("GET", "/api/routines")).runs as any[]).find((run) => run.id === runId);
const settled = (runId: string) => expect.poll(async () => (await runOf(runId))?.status, { timeout: 30_000 });

/** What the Inbox still counts as owed for this conversation: its cards, by kind and state. */
const owed = async (threadId: string) => ((await api("GET", "/api/inbox?view=decisions&pageSize=100")).items as any[])
  .filter((item) => item.link?.threadId === threadId).map((item) => `${item.kind} ${item.status}`);

/** A room whose routine goal asked the owner for something and waits. */
async function waitingGoal(name: string, defaultResponder: "lead" | "mentions") {
  const engine = (await api("GET", "/api/instances")).instances.find((entry: any) => entry.instanceId === "askEngine");
  const bot = async (role: string) => {
    const made = (await api("POST", "/api/bots", { name: `${name}${role}`, modelSelection: { instanceId: "askEngine", model: engine.models.options[0]?.id || engine.models.default || "fixture-model" } })).bot as { id: string };
    await api("PATCH", `/api/bots/${made.id}`, { computer: "off", browser: false, composio: false });
    return made;
  };
  const lead = await bot("lead"), worker = await bot("worker");
  const room = (await api("POST", "/api/groups", { name, memberIds: [lead.id, worker.id], setup: { bulletin: "", defaultResponder: defaultResponder === "lead" ? { kind: "member", botId: lead.id } : { kind: "mentions" } } })).group as { id: string };
  const routine = (await api("POST", "/api/routines", { name, prompt: "Set up the box", target: "room-goal", groupId: room.id, botId: lead.id, schedule: { type: "once", at: Date.now() + 3_600_000 } })).routine as { id: string };
  const runId = (await api("POST", `/api/routines/${routine.id}/run`)).run.id as string;
  await settled(runId).toBe("waiting");
  const threadId = (await runOf(runId)).threadId as string;
  await expect.poll(async () => (await api("GET", "/api/bots?messages=0")).bots.find((candidate: any) => candidate.id === lead.id)?.busy, { timeout: 20_000 }).toBe(false);
  return { room, routine, runId, threadId, lead: `${name}lead` };
}

beforeAll(async () => {
  chmodSync(FAKE_ACP, 0o755);
  fixture = await launchVerificationServer(process.env, undefined, { readyTimeoutMs: 60_000, instrumentationSource: `
    process.env.NODE_ENV='test';
    globalThis[Symbol.for('murage.hostPower.testUnwrapped')]=true; // the fake engine needs no built cage
    const fs=await import('node:fs');const path=await import('node:path');const dir=process.env.MURAGE_DATA_DIR;
    const {RoutineManager}=await import(${JSON.stringify(pathToFileURL(join(serverDir, "routines.ts")).href)});
    const told=RoutineManager.prototype.ownerAnsweredGoal;
    RoutineManager.prototype.ownerAnsweredGoal=function(...args){
      if(fs.existsSync(path.join(dir,'goal-answer-crash')))process.kill(process.pid,'SIGKILL');
      if(fs.existsSync(path.join(dir,'goal-answer-untold')))return;
      return told.apply(this,args);
    };
    const {Store}=await import(${JSON.stringify(pathToFileURL(join(serverDir, "store.ts")).href)});
    const titled=Store.prototype.titleGroupTaskFromFirstMessage;
    // the first write after the owner's line is committed, and before the line that asks nobody is marked as such
    Store.prototype.titleGroupTaskFromFirstMessage=function(...args){
      if(fs.existsSync(path.join(dir,'goal-answer-note-crash')))process.kill(process.pid,'SIGKILL');
      return titled.apply(this,args);
    };
    const file=path.join(dir,'config.json');const cfg=JSON.parse(fs.readFileSync(file,'utf8'));
    cfg.instances.askEngine={driver:'grokAgent',displayName:'Ask engine',environment:{FAKE_ACP_MCP_READY:'1',FAKE_ACP_MCP_READY_METHOD:'_x.ai/mcp_initialized',FAKE_ACP_MODE:'room-credential-goal'},config:{cli:${JSON.stringify(FAKE_ACP)},fullAuto:true}};
    fs.writeFileSync(file,JSON.stringify(cfg));
  ` });
  await login();
}, 70_000);
afterAll(async () => { await fixture?.close(); });

it("an answer an older version stored without telling the routine ends the run at the next start, and the routine runs again", async () => {
  const goal = await waitingGoal("Older", "lead");
  writeFileSync(hook("untold"), "");
  await api("POST", `/api/groups/${goal.room.id}/messages`, { text: "Use the blue one.", threadId: goal.threadId });
  await expect.poll(() => turnsUnder(goal.threadId, "Use the blue one."), { timeout: 20_000 }).toBeGreaterThan(0);
  expect((await runOf(goal.runId)).status).toBe("waiting");
  await fixture.stop();
  rmSync(hook("untold"));
  await restart();
  const ended = await runOf(goal.runId);
  expect(ended).toMatchObject({ status: "completed", goalStatus: "completed" });
  await restart();
  expect((await runOf(goal.runId)).finishedAt).toBe(ended.finishedAt); // once
  const next = (await api("POST", `/api/routines/${goal.routine.id}/run`)).run.id as string;
  await settled(next).toBe("waiting"); // it ran, and its own question is not answered by the older answer
  await restart();
  expect((await runOf(next)).status).toBe("waiting");
}, 180_000);

it("an answer stored just before a crash ends the run at the next start", async () => {
  const goal = await waitingGoal("Crash", "lead");
  expect(await owed(goal.threadId), "setup: the goal's card asks for the owner").toContain("goal needs-input");
  writeFileSync(hook("crash"), "");
  await api("POST", `/api/groups/${goal.room.id}/messages`, { text: "Use the red one.", threadId: goal.threadId }).catch(() => undefined);
  await expect.poll(() => fixture.child.signalCode, { timeout: 20_000 }).toBe("SIGKILL");
  rmSync(hook("crash"));
  expect({ line: stored(goal.threadId, "Use the red one."), turns: turnsUnder(goal.threadId, "Use the red one.") }).toEqual({ line: 1, turns: 0 });
  await restart();
  expect(await runOf(goal.runId)).toMatchObject({ status: "completed", goalStatus: "completed" });
  expect(await owed(goal.threadId), "the answered card is no longer owed").not.toContain("goal needs-input");
}, 120_000);

it("a note that starts nobody leaves the goal waiting, also after a restart; naming a bot ends it", async () => {
  const goal = await waitingGoal("Note", "mentions");
  await api("POST", `/api/groups/${goal.room.id}/messages`, { text: "Note to self: buy paint.", threadId: goal.threadId });
  expect(stored(goal.threadId, "Note to self: buy paint.")).toBe(1);
  expect((await runOf(goal.runId)).status).toBe("waiting");
  await restart();
  expect((await runOf(goal.runId)).status).toBe("waiting");
  await api("POST", `/api/groups/${goal.room.id}/messages`, { text: `@${goal.lead} use the green one.`, threadId: goal.threadId });
  await settled(goal.runId).toBe("completed");
  expect(await owed(goal.threadId)).not.toContain("goal needs-input");
}, 120_000);

it("a note stored just before a crash is not counted as the answer at the next start", async () => {
  const goal = await waitingGoal("Cut", "mentions");
  writeFileSync(hook("note-crash"), "");
  await api("POST", `/api/groups/${goal.room.id}/messages`, { text: "Note to self: order nails.", threadId: goal.threadId }).catch(() => undefined);
  await expect.poll(() => fixture.child.signalCode, { timeout: 20_000 }).toBe("SIGKILL");
  rmSync(hook("note-crash"));
  expect(stored(goal.threadId, "Note to self: order nails.")).toBe(1);
  await restart();
  expect((await runOf(goal.runId)).status).toBe("waiting");
  expect(await owed(goal.threadId)).toContain("goal needs-input");
}, 120_000);
