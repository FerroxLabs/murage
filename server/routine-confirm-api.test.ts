// SPDX-License-Identifier: AGPL-3.0-or-later
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { withTurnSecrets } from "./testing/fixture-dump.ts";

let server: VerificationServer, desktop: Record<string, string>, thread: string, botId: string;
async function api(method: string, path: string, body?: unknown, headers = desktop) {
  const response = await fetch(server.info.url + path, { method, headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify(body) });
  return { status: response.status, body: await response.json() as any };
}
async function signIn() {
  const proof = await api("GET", "/api/desktop-secret", undefined, {});
  desktop = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.body.secret };
}
beforeAll(async () => {
  server = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
    import fs from "node:fs";
    import { basename } from "node:path";
    import { syncBuiltinESMExports } from "node:module";
    const rename = fs.renameSync;
    fs.renameSync = (from, to) => {
      rename(from, to);
      if (basename(to) === "routines.json" && from.startsWith(to + ".package-") && fs.existsSync(to + ".interrupt")) {
        fs.unlinkSync(to + ".interrupt");
        throw new Error("Interrupted after installing the package file");
      }
    };
    syncBuiltinESMExports();
  ` });
  await signIn();
  const model = (await api("GET", "/api/instances")).body.instances.find((i: any) => i.instanceId === "verification").models.options[0].id;
  const made = await api("POST", "/api/bots", { name: "Checks", modelSelection: { instanceId: "verification", model } });
  botId = made.body.bot.id;
  thread = made.body.bot.threadId;
  expect((await api("PATCH", "/api/bots/" + botId, { computer: "off", browser: false, composio: false, autoReview: "off", autoApprove: false })).status).toBe(200);
}, 120_000);
afterAll(async () => { await server?.close(); });

async function propose(operation: object) {
  rmSync(server.fixtureDumpPath, { force: true });
  expect((await api("POST", `/api/bots/${botId}/messages`, { threadId: thread, text: "__fixture_hold_authority__" })).status).toBe(202);
  let dump: any;
  await expect.poll(() => {
    try { dump = withTurnSecrets(JSON.parse(readFileSync(server.fixtureDumpPath, "utf8"))); return true; } catch { return false; }
  }, { timeout: 30_000 }).toBe(true);
  const auth = { authorization: `Bearer ${dump.mcpConfig.mcpServers.agents.env.MURAGE_COMMS_TOKEN}` };
  const proposal = await api("POST", "/api/internal/routine-requests", { fromBotId: botId, fromThreadId: thread, ...operation }, auth);
  await api("POST", `/api/bots/${botId}/interrupt`, { threadId: thread });
  expect(proposal.status, JSON.stringify(proposal.body)).toBe(201);
  const handle = (await card(proposal.body.messageId)).requestHandle;
  expect(handle).toBe("p." + proposal.body.messageId);
  return {
    read: () => card(proposal.body.messageId),
    press: (action = "allow") => api("POST", `/api/threads/${thread}/respond`, { requestHandle: handle, action }),
  };
}
async function card(id: string) {
  const rows = (await api("GET", `/api/threads/${thread}/messages?limit=100`)).body.messages;
  return rows.find((m: any) => m.id === id)?.card;
}
const create = (name: string) => ({ action: "create", routine: { name, instructions: `Review the day for ${name}`, schedule: { type: "interval", everyMinutes: 1440 } } });
const named = async (name: string) => (await api("GET", "/api/routines")).body.routines.filter((r: any) => r.name === name);
const retry = "This routine isn't set up yet. Try again.";

it("Confirm after team import saves on the first press, once across a double press and restart", async () => {
  const offer = await propose(create("Daily check"));
  const plan = { profileId: "starter-business-team", selection: { agents: ["team-coordinator"], skills: [], instructions: [], routines: [] } };
  const preview = await api("POST", "/api/starter-profiles", { ...plan, action: "preview" });
  expect(preview.status).toBe(200);
  const imported = await api("POST", "/api/starter-profiles", { ...plan, action: "import", archiveSha256: preview.body.archiveSha256, reviewHash: preview.body.reviewHash });
  expect(imported.status, JSON.stringify(imported.body)).toBe(201);
  const replies = await Promise.all([offer.press(), offer.press()]);
  expect(replies.filter(r => r.status === 200 && r.body.resultId), JSON.stringify(replies)).toHaveLength(1);
  const id = replies.find(r => r.body.resultId)!.body.resultId;
  expect(await named("Daily check")).toEqual([expect.objectContaining({ id, enabled: true })]);
  await server.restart();
  await signIn();
  expect(await named("Daily check")).toEqual([expect.objectContaining({ id, enabled: true })]);
  expect((await offer.read()).answered).toBe("allow");
}, 120_000);

it.each(["create", "update", "delete", "resume", "pause", "run_now"])("failed %s save keeps the same routine card actionable", async action => {
  const name = "Check " + action;
  const target = action === "create" ? undefined : (await api("POST", "/api/routines", {
    botId, name, prompt: "Review the day", enabled: action === "pause", schedule: { type: "interval", everyMinutes: 60, anchorAt: Date.now() + 3600000 },
  })).body.routine;
  const offer = await propose(target ? { action, routineId: target.id, ...(action === "update" ? { changes: { name: "Changed check" } } : {}) } : create(name));
  const dir = join(server.info.dataDir, "events", "routine-runs");
  if (existsSync(dir)) renameSync(dir, dir + ".saved");
  writeFileSync(dir, "blocked");
  try {
    const reply = await offer.press();
    const shown = await offer.read();
    expect([shown?.answered, !!shown?.dismissed, shown?.held, reply.body.error]).toEqual([undefined, false, retry, retry]);
    expect(reply.status).toBe(409);
  } finally {
    rmSync(dir);
    if (existsSync(dir + ".saved")) renameSync(dir + ".saved", dir);
  }
  expect(await named(name)).toEqual(target ? [expect.objectContaining({ id: target.id, enabled: target.enabled })] : []);
  if (!target) {
    await server.restart();
    await signIn();
    expect(await named(name)).toEqual([]);
    expect(await offer.read()).toMatchObject({ held: retry });
  }
  const answer = await offer.press(action === "run_now" ? "deny" : "allow");
  expect(answer).toMatchObject({ status: 200, body: { outcome: action === "run_now" ? "rejected" : "allowed-once" } });
  expect((await offer.read()).held).toBeUndefined();
  if (action === "delete") expect(await named(name)).toEqual([]);
  else expect(await named(action === "update" ? "Changed check" : name)).toEqual([expect.objectContaining({ id: target?.id ?? answer.body.resultId, enabled: ["create", "resume"].includes(action) })]);
}, 120_000);

it("neither Confirm nor deferred recovery overwrites an outside replacement", async () => {
  const offer = await propose(create("Held check"));
  const file = join(server.info.dataDir, "routines.json");
  renameSync(file, file + ".saved");
  const other = JSON.stringify({ version: 1, routines: [], runs: [] });
  writeFileSync(file, other);
  try {
    expect((await offer.press()).status).toBe(409);
    await new Promise(resolve => setTimeout(resolve, 1500));
    expect(readFileSync(file, "utf8") === other).toBe(true);
    expect(await named("Held check")).toEqual([]);
    expect((await offer.read()).held).toBe(retry);
  } finally { renameSync(file + ".saved", file); }
  expect((await offer.press()).status).toBe(200);
  expect(await named("Held check")).toHaveLength(1);
}, 120_000);

it("a rolled-back team import leaves Confirm and an existing due routine working without restart", async () => {
  const offer = await propose(create("After rollback"));
  expect((await api("POST", "/api/automation-admission", { paused: true })).status).toBe(200);
  const due = await api("POST", "/api/routines", {
    botId, name: "Existing check", prompt: "Write a note", runNow: true, schedule: { type: "once", at: Date.now() - 1000 },
  });
  expect(due.status).toBe(201);
  const plan = { profileId: "starter-business-team", selection: { agents: ["delivery-partner"], skills: [], instructions: [], routines: [] } };
  const preview = await api("POST", "/api/starter-profiles", { ...plan, action: "preview" });
  expect(preview.status).toBe(200);
  const file = join(server.info.dataDir, "routines.json");
  const before = readFileSync(file, "utf8");
  writeFileSync(file + ".interrupt", "");
  const imported = await api("POST", "/api/starter-profiles", { ...plan, action: "import", archiveSha256: preview.body.archiveSha256, reviewHash: preview.body.reviewHash });
  expect(imported.status).toBeGreaterThanOrEqual(400);
  expect(existsSync(file + ".interrupt")).toBe(false);
  expect(readFileSync(file, "utf8")).toBe(before);
  expect((await offer.press()).status).toBe(200);
  expect(await named("After rollback")).toHaveLength(1);
  expect((await api("POST", "/api/automation-admission", { paused: false })).status).toBe(200);
  await expect.poll(async () => (await api("GET", "/api/routines")).body.runs.find(
    (run: any) => run.routineId === due.body.routine.id && run.triggerSource === "schedule",
  )?.status, { timeout: 30_000 }).toBe("completed");
}, 120_000);
