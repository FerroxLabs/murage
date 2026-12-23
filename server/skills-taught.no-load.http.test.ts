// SU05 (SWEEP-1210 uideadend, ledger "witness the folder is gone and no bot loads it"): on a booted server an owner turn
// pins a taught skill; after Delete on Taught by you, the next turn in that conversation and a turn in a new one carry no
// copy of it. Before the fix DELETE /api/skills/taught/:id was 405, so the recording stayed in every later pin.
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";

const SKILL = "file-receipts";
let fixture: VerificationServer, headers: Record<string, string>, data: string;
const api = async (method: string, path: string, body?: unknown) => {
  const response = await fetch(`${fixture.info.url}${path}`, { method, headers: { "content-type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await response.text();
  return { status: response.status, body: (text ? JSON.parse(text) : {}) as any };
};
/** The skill ids of the newest pin of this conversation (<bundle id>.json under its task-bundles folder), or null when it has none. */
const pinnedIds = (botId: string, threadId: string): string[] | null => {
  const root = join(data, "skill-state", botId, "task-bundles", threadId);
  if (!existsSync(root)) return null;
  const pins = readdirSync(root).filter((name) => /^[a-f0-9]{64}\.json$/.test(name)).map((name) => join(root, name)).sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs);
  return pins.length ? (JSON.parse(readFileSync(pins[0]!, "utf8")).catalogue ?? []).map((skill: any) => skill.manifest?.id) : null;
};
const settled = async (botId: string) => expect.poll(async () => (await api("GET", "/api/bots?messages=0")).body.bots.find((item: any) => item.id === botId).tasks.every((task: any) => !task.busy), { timeout: 30_000 }).toBe(true);
const turn = async (botId: string, threadId: string, text: string) => {
  expect((await api("POST", `/api/bots/${botId}/messages`, { threadId, text })).status).toBe(202);
  await expect.poll(() => existsSync(join(data, "events", `${threadId}.ndjson`)), { timeout: 30_000 }).toBe(true);
  await settled(botId);
};

beforeAll(async () => {
  fixture = await launchVerificationServer(process.env, undefined, {});
  data = realpathSync.native(fixture.info.dataDir);
  const proof = await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string };
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
}, 120_000);
afterAll(async () => { await fixture?.close(); });

describe("SU05 Taught by you: a deleted recording is loaded by no bot", () => {
  it("an owner turn pins the taught skill; after Delete neither that conversation's next turn nor a new conversation carries it", async () => {
    const models = (await api("GET", "/api/instances")).body.instances.find((engine: any) => engine.instanceId === "verification").models.options;
    const created = await api("POST", "/api/bots", { name: "Receipts", modelSelection: { instanceId: "verification", model: models[0].id } });
    expect(created.status).toBe(201);
    const bot = created.body.bot;
    expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
    // a recording taught for this bot, as Teach writes it (manifest.json + SKILL.md, `bots` = who can use it)
    const folder = join(data, "skills", SKILL);
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "manifest.json"), JSON.stringify({ id: SKILL, name: "File receipts", version: "1.0.0", description: "Files receipts.", defaultEnabled: true, triggerTerms: ["receipts"], requiredCapabilities: [], audience: "owner", bots: [bot.id] }));
    writeFileSync(join(folder, "SKILL.md"), `---\nname: ${SKILL}\ndescription: Files receipts.\n---\nSteps.\n`);

    const kept = bot.threadId as string;
    await turn(bot.id, kept, "file my receipts");
    // precondition: the bot really loads the recording before Delete (so the checks below are not vacuous)
    expect(pinnedIds(bot.id, kept), "the owner turn pinned the taught skill").toContain(SKILL);

    await api("DELETE", `/api/skills/taught/${SKILL}`);
    await turn(bot.id, kept, "file my receipts again");
    expect(pinnedIds(bot.id, kept), "SU05 after Delete the conversation's next turn does not load the recording").not.toContain(SKILL);
    const fresh = (await api("POST", `/api/bots/${bot.id}/tasks`, { title: "Fresh" })).body.task.threadId as string;
    await turn(bot.id, fresh, "file my receipts");
    expect(pinnedIds(bot.id, fresh), "the new conversation's turn made a pin").not.toBeNull();
    expect(pinnedIds(bot.id, fresh), "SU05 after Delete a new conversation does not load the recording").not.toContain(SKILL);
    expect(existsSync(folder), "SU05 the folder is gone").toBe(false);
  }, 180_000);
});
