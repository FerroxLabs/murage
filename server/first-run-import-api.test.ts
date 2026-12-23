import { existsSync } from "node:fs";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";

// A brand-new workspace holds one seeded bot, untouched. The welcome screen
// treats that as empty, so the first-run starter import it offers must be
// accepted by the real server, not only by a stubbed one. SWEEP-1210 SC13: this ran as
// src/e2e/first-run-import.human.spec.ts, which skipped unless its project was named
// "desktop" while the only config that matched it names its project "first-run", so it
// never ran. It has no page, so it is a booted-server gate test here.
let fixture: VerificationServer, headers: Record<string, string> = {};
async function call(method: string, path: string, body?: unknown) {
  const response = await fetch(fixture.info.url + path, { method, headers: { ...headers, "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { status: response.status, body: await response.json() as any };
}
beforeAll(async () => {
  // A fresh install: no config.json before boot (control-murage.ts freshInstall), as a new customer starts.
  fixture = await launchVerificationServer(process.env, undefined, { freshInstall: true });
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await call("GET", "/api/desktop-secret")).body.secret };
}, 60_000);
afterAll(async () => { await fixture?.close(); if (fixture) expect(existsSync(fixture.info.dataDir)).toBe(false); });

it("a fresh workspace's first-run starter import is accepted, and a second first-run import is refused", async () => {
  const roster = (await call("GET", "/api/bots")).body.bots;
  expect(roster).toHaveLength(1);
  const catalog = await call("POST", "/api/starter-profiles", { action: "catalog" });
  expect(catalog.status).toBe(200);
  const profile = catalog.body.profiles.find((entry: { id: string }) => entry.id === "starter-personal-home");
  const selection = { agents: profile.agents.map((agent: { key: string }) => agent.key), skills: [], routines: profile.routines.map((routine: { key: string }) => routine.key), instructions: [] };
  const preview = await call("POST", "/api/starter-profiles", { action: "preview", profileId: profile.id, selection });
  expect(preview.status).toBe(200);
  const reviewed = { action: "import", profileId: profile.id, selection, archiveSha256: preview.body.archiveSha256, reviewHash: preview.body.reviewHash, acknowledgeWarnings: true, firstRun: true };
  const imported = await call("POST", "/api/starter-profiles", reviewed);
  expect(imported.status, JSON.stringify(imported.body)).toBe(201);
  expect(imported.body.bots).toHaveLength(profile.members);
  const after = (await call("GET", "/api/bots")).body.bots;
  expect(after).toHaveLength(1 + profile.members);
  // The workspace is no longer new: another first-run import is refused with
  // the server's own reason.
  const again = await call("POST", "/api/starter-profiles", reviewed);
  expect(again.status).toBe(409);
  expect(again.body.error).toMatch(/already has bots|already imported/);
}, 90_000);

// SC13: the fresh-install journey goes on to the first project. The seeded bot leads the imported team.
// MAIN-RULING :31925 (design r4 8.2): a goal Start is a retired goal write: 409 with the one line, the draft keeps its state and
// revision. Ended with goals: "its goal starts".
it("a fresh workspace's first project is created with the seeded bot leading the imported team; its goal's Start is the retired-goal refusal", async () => {
  const bots = (await call("GET", "/api/bots")).body.bots as { id: string }[];
  expect(bots.length).toBeGreaterThan(1);
  const [lead, ...team] = bots;
  const made = await call("POST", "/api/projects", { clientId: "first-project", purpose: "Plan the week", mode: "goal", members: bots.map(bot => bot.id), leadBotId: lead!.id, goal: { title: "Plan the week" } });
  expect(made.status, JSON.stringify(made.body)).toBe(200);
  expect(made.body.startReason).toBeUndefined();
  const draft = (await call("GET", "/api/groups/first-project/project")).body.goal;
  expect(draft.state).toBe("draft");
  expect(await call("PATCH", `/api/groups/first-project/project/goals/${draft.id}`, { action: "start", expectedRevision: draft.revision }))
    .toEqual({ status: 409, body: { error: "not_allowed", reason: "Boards were replaced by threads in this version" } });
  const project = (await call("GET", "/api/groups/first-project/project")).body;
  expect(project.goal).toMatchObject({ id: draft.id, state: "draft", revision: draft.revision });
  expect(made.body.settings.leadBotId).toBe(lead!.id);
  expect(made.body.group.memberIds).toEqual(expect.arrayContaining(team.map(bot => bot.id)));
}, 90_000);
