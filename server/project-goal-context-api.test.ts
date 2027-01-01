// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// AFTER-GOALDONE (next/0161 0db8a1f8, Fuigo on Haiku 4.5). finiteGoal: the
// lead's cards left out what the product was, the card runs never saw the
// goal they served, so every member asked for inputs, every review asked for
// changes and the lead asked the owner "what is Tallyroo?" (3 nudges).
// finiteCards: Wren's LAUNCH-PLAN.md was saved on her card, but her reviewer
// got only "Done, it is saved" and asked for changes: "no file contents".
// And the project's setup instructions never reached its brief, so every
// card's <project-brief> was empty. On a real server with fake engines:
// a goal card's run and review carry the goal, the review quotes the files
// the run saved, the lead's Start wake carries the goal's description, and
// finishing setup on a project writes its instructions into the brief.
import { CARD_1025_INSTRUMENTATION } from "./testing/project-legacy-1025.ts";
import { chmodSync, mkdtempSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, beforeEach, describe, expect, it, onTestFailed, vi } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { removeTempDirSync } from "./testing/cleanup.ts";
import { POWER_BLOCK_UNWRAP_SOURCE } from "./testing/power-block-test.ts";
import { fixtureMessageEvidence } from "./testing/display-fixture.ts";

const TESTING = join(dirname(fileURLToPath(import.meta.url)), "testing");
const FAKE_ACP = join(TESTING, "fake-acp-cli.ts");
let fixture: VerificationServer, proof: string, fixtureRoot: string, leadDump: string, workerHistory: string, reviewDump: string;

// A failed run prints the end of its fixture server's log, so a failure on a
// CI runner can be read from the job log alone.
beforeEach(() => onTestFailed(() => {
  try { if (fixture?.info.logPath) console.error(`[fixture server log, last 12000 bytes]\n${readFileSync(fixture.info.logPath, "utf8").slice(-12000)}`); } catch { /* no log yet */ }
}));
const api = async (method: string, path: string, body?: unknown) => {
  const response = await fetch(`${fixture.info.url}${path}`, { method, headers: { "content-type": "application/json", "x-murage-surface": "desktop", "x-murage-surface-secret": proof }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, body: await response.json().catch(() => null) as any };
};
const withDb = <T>(read: (db: DatabaseSync) => T): T => {
  const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"));
  try { db.exec("PRAGMA busy_timeout=5000"); return read(db); } finally { db.close(); }
};

const GOAL_DESCRIPTION = "Ship a launch plan for Tallyroo (an app that lets small teams split and track shared expenses).";

beforeAll(async () => {
  fixtureRoot = mkdtempSync(join(tmpdir(), "goal-context-fixtures-"));
  leadDump = join(fixtureRoot, "lead-prompt.json");
  workerHistory = join(fixtureRoot, "worker-prompts.jsonl");
  reviewDump = join(fixtureRoot, "review-prompt.json");
  vi.stubEnv("TMPDIR", fixtureRoot);
  chmodSync(FAKE_ACP, 0o755);
  fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `${CARD_1025_INSTRUMENTATION}${POWER_BLOCK_UNWRAP_SOURCE}
    const fs=await import('node:fs');const path=await import('node:path');
    const file=path.join(process.env.MURAGE_DATA_DIR,'config.json');const cfg=JSON.parse(fs.readFileSync(file,'utf8'));
    const acp=${JSON.stringify(FAKE_ACP)};
    cfg.instances.verification.environment={...cfg.instances.verification.environment,FAKE_CLAUDE_DUMP_EACH_TURN:'1',FAKE_CLAUDE_DUMP_HISTORY:${JSON.stringify(workerHistory)}};
    cfg.instances.cardlead={driver:'grokAgent',displayName:'Lead fixture',environment:{FAKE_ACP_MCP_READY:'1',FAKE_ACP_MCP_READY_METHOD:'_x.ai/mcp_initialized',FAKE_ACP_MODE:'project-card-lead'},config:{cli:acp,fullAuto:true}};
    cfg.instances.leaddump={driver:'grokAgent',displayName:'Lead dump',environment:{FAKE_ACP_MCP_READY:'1',FAKE_ACP_MCP_READY_METHOD:'_x.ai/mcp_initialized',FAKE_ACP_PROMPT_DUMP:${JSON.stringify(leadDump)}},config:{cli:acp,fullAuto:true}};
    cfg.instances['rev-grok']={driver:'grokAgent',displayName:'Grok reviewer',environment:{FAKE_ACP_MCP_READY:'1',FAKE_ACP_MCP_READY_METHOD:'_x.ai/mcp_initialized',FAKE_REVIEW_VERDICT:'pass',FAKE_ACP_PROMPT_DUMP:${JSON.stringify(reviewDump)}},config:{cli:acp,fullAuto:true}};
    fs.writeFileSync(file,JSON.stringify(cfg));
  ` });
  proof = (await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string }).secret;
}, 60000);
afterAll(async () => { await fixture?.close(); if (fixtureRoot) removeTempDirSync(fixtureRoot); vi.unstubAllEnvs(); });

let made = 0;
async function makeBot(name: string, instanceId: string) {
  const instance = (await api("GET", "/api/instances")).body.instances.find((entry: any) => entry.instanceId === instanceId);
  expect(instance, instanceId).toBeTruthy();
  const model = instance.models.options[0]?.id || instance.models.default || "fixture-model";
  const result = await api("POST", "/api/bots", { name: `${name}${++made}`, modelSelection: { instanceId, model } });
  expect(result.status, JSON.stringify(result.body)).toBe(201);
  await api("PATCH", `/api/bots/${result.body.bot.id}`, { computer: "off", browser: false, composio: false });
  return result.body.bot as { id: string; name: string; threadId: string };
}
const cardOf = async (groupId: string, cardId: string) => (await api("GET", `/api/groups/${groupId}/board`)).body.cards.find((entry: any) => entry.id === cardId);
async function deskAsks(botId: string, groupId: string): Promise<string[]> {
  const desk = (await api("GET", "/api/bots?messages=0")).body.bots.find((bot: any) => bot.id === botId).tasks.find((task: any) => task.channelProjectDesk?.groupId === groupId);
  // MAIN RULING INT-CONFLICT-DEFAULT a62419d6d5 3ad2b8f428: use the
  // existing evidence helper only for rows actually returned by the public page.
  // Display producer: l5a/c3-askapi; consuming fixture: r2-owner-limit-projects.
  const displayed = (await api("GET", `/api/threads/${desk.threadId}/messages?limit=100`)).body.messages;
  return fixtureMessageEvidence(join(fixture.info.dataDir, "messages.db"), displayed)
    .filter((row: any) => row.role === "user").map((row: any) => String(row.text ?? ""));
}

describe.skipIf(process.platform === "win32")("a goal card's run knows its goal and its review sees its files", () => {
  it("the card run and its review carry the goal; the review quotes the file the run saved", async () => {
    const lead = await makeBot("Nova", "cardlead"), worker = await makeBot("Wren", "verification"), reviewer = await makeBot("Reed", "rev-grok");
    const group = (await api("POST", "/api/groups", { name: `Goal ${made}`, memberIds: [lead.id, worker.id, reviewer.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: lead.id } } })).body.group;
    expect((await api("PATCH", `/api/groups/${group.id}`, { channelProject: { goal: "Ship the plan" } })).status).toBe(200);
    const goalId = `goal-${group.id}`;
    const criteria = [{ id: "k1", text: "LAUNCH-PLAN.md exists in the project folder", setBy: "owner", met: false }, { id: "k2", text: "It names three target customer segments", setBy: "owner", met: false }];
    withDb(db => {
      db.prepare("INSERT INTO project_goals(id,group_id,title,description,criteria,state,review,created_at,started_at) VALUES(?,?,'Tallyroo launch plan',?,?,'working',1,1,1)").run(goalId, group.id, GOAL_DESCRIPTION, JSON.stringify(criteria));
      db.prepare("UPDATE project_settings SET lead_bot_id=? WHERE group_id=?").run(lead.id, group.id);
    });
    // the fixture engine writes outputs/LAUNCH-PLAN.md when its prompt names it
    const card = (await api("POST", `/api/groups/${group.id}/board/cards`, { clientId: `goal-${made}`, title: "Write the plan", description: "Write the plan. __fixture_write_output__:outputs/LAUNCH-PLAN.md", assigneeBotId: worker.id, writes: false })).body.card;
    expect(card).toBeTruthy();
    withDb(db => db.prepare("UPDATE project_work_items SET goal_id=? WHERE id=?").run(goalId, card.id));
    const fresh = await cardOf(group.id, card.id);
    expect((await api("PATCH", `/api/groups/${group.id}/board/cards/${card.id}`, { expectedRevision: fresh.revision, action: "start" })).status).toBe(200);
    await expect.poll(async () => (await cardOf(group.id, card.id))?.state, { timeout: 60000, interval: 250 }).toBe("done");

    const work = (await deskAsks(worker.id, group.id)).find(text => text.includes("Write the plan")) ?? "";
    expect(work).toContain("<project-goal>");
    expect(work).toContain("Goal: Tallyroo launch plan");
    expect(work).toContain(GOAL_DESCRIPTION);
    expect(work).toContain("- It names three target customer segments");

    const review = (await deskAsks(reviewer.id, group.id)).find(text => text.includes("Review card")) ?? "";
    expect(review).toContain(GOAL_DESCRIPTION);
    const saved = withDb(db => ({ artifacts: db.prepare("SELECT name, kind, thread_id, bot_id, created_at FROM artifacts").all(), runs: db.prepare("SELECT verb, dispatched_at, target_thread_id FROM room_requests WHERE work_item_id=?").all(card.id), card: db.prepare("SELECT request_id, desk_thread_id FROM project_work_items WHERE id=?").get(card.id), pubs: db.prepare("SELECT stage, path_token, error_category, thread_id FROM output_publications").all() }));
    expect(review, JSON.stringify(saved)).toContain('<file-to-review name="LAUNCH-PLAN.md">');
    expect(review).toContain("# Weekly report");

    // The fake writes these captures only after receiving the real provider prompt.
    // A stored prompt alone does not prove the consuming turn received it.
    const receivedWork = readFileSync(workerHistory, "utf8").trim().split("\n")
      .map(line => JSON.stringify(JSON.parse(line).prompt)).find(text => text.includes("Write the plan")) ?? "";
    expect(receivedWork).toContain("<project-goal>");
    expect(receivedWork).toContain("Goal: Tallyroo launch plan");
    expect(receivedWork).toContain(GOAL_DESCRIPTION);
    expect(receivedWork).toContain("- It names three target customer segments");
    const receivedReview = (JSON.parse(readFileSync(reviewDump, "utf8")) as Array<{ text?: string }>)
      .map(part => part.text ?? "").join("\n");
    expect(receivedReview).toContain(GOAL_DESCRIPTION);
    expect(receivedReview).toContain('<file-to-review name="LAUNCH-PLAN.md">');
    expect(receivedReview).toContain("# Weekly report");
  }, 90000);

  it("gives the reviewer the same named file when the next assignment rewrites it", async () => {
    const lead = await makeBot("Lead", "cardlead"), worker = await makeBot("Worker", "verification"), reviewer = await makeBot("Reviewer", "rev-grok");
    const group = (await api("POST", "/api/groups", { name: `Repeat ${made}`, memberIds: [lead.id, worker.id, reviewer.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: lead.id } } })).body.group;
    expect((await api("PATCH", `/api/groups/${group.id}`, { channelProject: { goal: "Review the report" } })).status).toBe(200);
    const goalId = `goal-${group.id}`;
    withDb(db => {
      db.prepare("INSERT INTO project_goals(id,group_id,title,description,criteria,state,review,created_at,started_at) VALUES(?,?,'Review the report','','[]','working',1,1,1)").run(goalId, group.id);
      db.prepare("UPDATE project_settings SET lead_bot_id=? WHERE group_id=?").run(lead.id, group.id);
    });
    const description = "Write the report. __fixture_finish_turn__ __fixture_file_tool__ __fixture_managed_desk__ __fixture_rewrite_output__ __fixture_write_output__:report.md";
    for (const [index, title] of ["First report", "Second report"].entries()) {
      const card = (await api("POST", `/api/groups/${group.id}/board/cards`, { clientId: `repeat-report-${index}`, title, description, assigneeBotId: worker.id, writes: false })).body.card;
      expect(card).toBeTruthy();
      withDb(db => db.prepare("UPDATE project_work_items SET goal_id=? WHERE id=?").run(goalId, card.id));
      const fresh = await cardOf(group.id, card.id);
      expect((await api("PATCH", `/api/groups/${group.id}/board/cards/${card.id}`, { expectedRevision: fresh.revision, action: "start" })).status).toBe(200);
      await expect.poll(async () => (await cardOf(group.id, card.id))?.state, { timeout: 60000, interval: 250 }).toBe("done");

      const received = (JSON.parse(readFileSync(reviewDump, "utf8")) as Array<{ text?: string }>).map(part => part.text ?? "").join("\n");
      expect(received).toContain(title);
      expect(received, title).toContain('<file-to-review name="report.md">');
      expect(received).toContain("# Weekly report");
    }
    const files = (await api("GET", `/api/artifacts?botId=${worker.id}`)).body;
    expect(files.items.map((artifact: { name: string }) => artifact.name)).toEqual(["report.md"]);
  }, 90000);

  // MAIN-RULING :31925 (design r4 8.2): goal create and Start are retired goal writes: 409 with the one line, the old goal (from its own
  // 1.0.25 row) keeps its state and revision, and the lead gets no Start wake. Ended with goals: "the lead's Start wake carries the goal's
  // description". The description still reaches an old goal's card run and its review (the case above, :126 and :130).
  it("an old goal's Start is the retired-goal refusal: the goal stays as it was and the lead gets no Start wake", async () => {
    const lead = await makeBot("Lead", "leaddump"), member = await makeBot("Cole", "verification");
    const group = (await api("POST", "/api/groups", { name: `Start ${made}`, memberIds: [lead.id, member.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: lead.id } } })).body.group;
    expect((await api("PATCH", `/api/groups/${group.id}`, { channelProject: { goal: "Ship the plan" } })).status).toBe(200);
    const refused = { status: 409, body: { error: "not_allowed", reason: "Boards were replaced by threads in this version" } };
    expect(await api("POST", `/api/groups/${group.id}/project/goals`, { title: "Tallyroo launch plan", description: GOAL_DESCRIPTION, criteria: ["LAUNCH-PLAN.md exists", "Three segments"], planFirst: false })).toEqual(refused);
    const goalId = `goal-${group.id}`;
    withDb(db => {
      db.prepare("INSERT INTO project_goals(id,group_id,title,description,criteria,state,created_at) VALUES(?,?,'Tallyroo launch plan',?,?,'draft',1)").run(goalId, group.id, GOAL_DESCRIPTION, JSON.stringify([{ id: "k1", text: "LAUNCH-PLAN.md exists", setBy: "owner", met: false }]));
      db.prepare("UPDATE project_settings SET lead_bot_id=? WHERE group_id=?").run(lead.id, group.id);
    });
    const goals = () => withDb(db => db.prepare("SELECT id,state,revision FROM project_goals WHERE group_id=?").all(group.id));
    const before = goals();
    expect(before).toEqual([{ id: goalId, state: "draft", revision: expect.any(Number) }]);
    expect(await api("PATCH", `/api/groups/${group.id}/project/goals/${goalId}`, { expectedRevision: (before[0] as { revision: number }).revision, action: "start" })).toEqual(refused);
    expect(goals()).toEqual(before);
    expect(withDb(db => db.prepare("SELECT id FROM room_requests WHERE group_id=? AND admission_key LIKE 'wake:goal-start:%'").all(group.id))).toEqual([]);
  }, 90000);
});

describe("a project's setup instructions reach its brief", () => {
  it("finishing setup on a project writes the instructions into the brief's rules", async () => {
    const lead = await makeBot("Mira", "verification");
    const created = await api("POST", "/api/groups", { name: `Setup ${made}`, memberIds: [lead.id], channelProject: { goal: "Ship the plan" } });
    expect(created.status, JSON.stringify(created.body)).toBeLessThan(300);
    const group = created.body.group;
    const done = await api("PATCH", `/api/groups/${group.id}/setup`, { action: "complete", cwd: null, bulletin: GOAL_DESCRIPTION, defaultResponder: { kind: "member", botId: lead.id } });
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    const rules = withDb(db => (db.prepare("SELECT rules FROM project_briefs WHERE group_id=? ORDER BY version DESC LIMIT 1").get(group.id) as { rules: string } | undefined)?.rules);
    expect(rules).toBe(GOAL_DESCRIPTION);
  }, 60000);
});
