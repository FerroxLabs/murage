// G03 (design r4 7.6 A2) GUARD: 1.0.26 must start on a real 1.0.25 data folder. A room request admitted at No limits keeps its admission
// inside execution_audience (work-admission.ts ExecutionAudience), and the boot check of project rows (index.ts bootStep
// projects.reconcileRecords -> project-tables.ts validateProjectAuthority) must accept it; published 1.0.25 does since 5161cfc044
// (MAIN-RULING :21290), so this row guards that shape and is green on the merged base. Every row enters through a real owner send and a
// real restart of the server.
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";

let fixture: VerificationServer, headers: Record<string, string>, botId: string, groupId: string, mainId: string;
async function api(method: string, path: string, body?: unknown) {
  const response = await fetch(`${fixture.info.url}${path}`, { method, headers: { "content-type": "application/json", ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { status: response.status, body: await response.json().catch(() => null) as any };
}
const setup = async (method: string, path: string, body?: unknown) => {
  const answer = await api(method, path, body);
  if (answer.status < 200 || answer.status > 299) throw new Error(`setup: ${method} ${path} answered ${answer.status} ${JSON.stringify(answer.body)}`);
  return answer.body;
};
const secret = async () => { headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string }).secret }; };
const db = (readOnly: boolean) => new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly });
const rows = () => { const d = db(true); try { return d.prepare("SELECT id, root_id, state, execution_audience FROM room_requests WHERE group_id=? ORDER BY created_at").all(groupId) as any[]; } finally { d.close(); } };

beforeAll(async () => {
  fixture = await launchVerificationServer(process.env, undefined, {});
  await secret();
  const model = (await setup("GET", "/api/instances")).instances.find((i: any) => i.instanceId === "verification").models.options[0].id;
  botId = (await setup("POST", "/api/bots", { name: "Member", modelSelection: { instanceId: "verification", model } })).bot.id;
  await setup("PATCH", `/api/bots/${botId}`, { computer: "off", browser: false, composio: false, autoReview: "off" });
  const made = await setup("POST", "/api/projects", { clientId: "seandata-1026", purpose: "Books", mode: "chat", members: [botId], leadBotId: botId });
  groupId = made.group.id; mainId = made.group.threadId;
}, 60_000);
afterAll(async () => { await fixture?.close(); });

it("W-G03-ADMISSION: the server starts on 1.0.25 data whose room requests carry a No limits admission, for every audience kind, and keeps the row as stored", async () => {
  // real room requests: owner sends on Main, answered by the member
  for (const n of [1, 2]) await setup("POST", `/api/groups/${groupId}/messages`, { text: `hello ${n}`, threadId: mainId });
  await expect.poll(() => rows().filter(r => !["queued", "running", "waiting_owner", "waiting_bot"].includes(r.state)).length, { timeout: 60_000 }).toBeGreaterThanOrEqual(3);
  const [home, project, team] = rows();
  // the stored shape of a 1.0.25 row (neutral ids): the audience plus the admission it was dispatched under
  const admission = (id: string) => ({ kind: "owner-no-limits-admitted", level: "no-limits", admittedAt: 1796740533013, principal: { personId: "person-1", bindingId: "binding-1", revision: 1 }, requestId: id, fromBotId: botId, sourceThreadId: mainId, toBotId: botId });
  const stored: Array<[string, any, Record<string, unknown>]> = [
    ["home", home, { v: 1, kind: "home", human: "owner", rootRequestId: home.root_id, admission: admission(home.id) }],
    ["project", project, { v: 1, kind: "project", human: "owner", projectId: groupId, rootRequestId: project.root_id, admission: admission(project.id) }],
    ["team", team, { v: 1, kind: "team", human: "owner", team: "team-1", rootRequestId: team.root_id, admission: admission(team.id) }],
  ];
  const seen: Record<string, string> = {};
  for (const [kind, row, audience] of stored) {
    await fixture.stop();
    const d = db(false); try { d.prepare("UPDATE room_requests SET execution_audience=? WHERE id=?").run(JSON.stringify(audience), row.id); } finally { d.close(); }
    const started = await fixture.restart().then(() => true, () => false);
    if (!started) { seen[kind] = "server did not start"; const r = db(false); try { r.prepare("UPDATE room_requests SET execution_audience=NULL WHERE id=?").run(row.id); } finally { r.close(); } continue; }
    await secret();
    const kept = rows().find(r => r.id === row.id)?.execution_audience === JSON.stringify(audience);
    const open = (await api("GET", `/api/groups/${groupId}/project`)).status;
    seen[kind] = `started, project ${open}, row ${kept ? "kept" : "changed"}`;
  }
  expect(seen).toEqual({ home: "started, project 200, row kept", project: "started, project 200, row kept", team: "started, project 200, row kept" });
}, 300_000);
