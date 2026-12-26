// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Ferrox Labs
// Owners: the owner send on a project desk thread (server/index.ts acceptBotSend) = q1026-b3desk; the read-only desk view and its
// "Continue in a new thread" button (design r4 6.1) = q1026-proj-ui; the ruling = laptop MAIN.
// MAIN-RULING 2026-12-15T16:54:44Z q1026-b3fix ITEM 1, CHOICE B, condition 2: the owner-send refusal (409 project_desk_read_only) is gone,
// because no screen offers the way out yet and live code still makes desks. An owner message to a 1.0.25 desk, and to a desk that a
// 1.0.26 card run made, is accepted and answered, and the old desk folder keeps the same files and bytes. Each turn writes a file into its
// own working folder, so a turn that ran in the old folder would show up there.
// MAIN-RULING :31828 and the r4 prompt: keep both promises; the second desk is set up with the data an upgraded 1.0.25 install really has.
// A 1.0.26 card start is refused (Boards were replaced, design r4 8.2), so 1.0.26 makes no card-run desk; the card-run desk an owner can
// have is one a 1.0.25 card run made before the update (rel/1025-final index.ts:26588-26593 desk -> store.ts:6482-6484 ensureProjectDesk:
// createTask "<project> work" with channelProjectDesk, the run request's target_thread_id set to it), seeded here while the server is stopped.
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";

let fixture: VerificationServer, headers: Record<string, string>, base: string, folder: string, roomId: string, soloId: string, wrenId: string, cardDesk: string;
async function api(method: string, path: string, body?: unknown) {
  const response = await fetch(`${fixture.info.url}${path}`, { method, headers: { "content-type": "application/json", ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { status: response.status, body: await response.json().catch(() => null) as any };
}
async function setup(method: string, path: string, body?: unknown) {
  const result = await api(method, path, body);
  if (result.status > 299) throw new Error(`setup: ${method} ${path} answered ${result.status} ${JSON.stringify(result.body)}`);
  return result.body;
}
const secret = async () => { headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string }).secret }; };
const groups = () => JSON.parse(readFileSync(join(fixture.info.dataDir, "groups.json"), "utf8")) as any[];
const botsFile = () => { const saved = JSON.parse(readFileSync(join(fixture.info.dataDir, "bots.json"), "utf8")); return (Array.isArray(saved) ? saved : saved.bots) as any[]; };
/** Every entry under a folder with its bytes, sorted. */
const tree = (root: string): string[] => !existsSync(root) ? [] : readdirSync(root, { recursive: true, encoding: "utf8" })
  .map(rel => lstatSync(join(root, rel)).isFile() ? `${rel.replaceAll("\\", "/")} = ${readFileSync(join(root, rel), "utf8")}` : `${rel.replaceAll("\\", "/")}/`).sort();
/** The 1.0.25 desk folder of a thread (workspace.ts taskWorkspacePath with legacyDesk). */
const oldDesk = (botId: string, threadId: string) => join(fixture.info.dataDir, "workspaces", botId, "threads", threadId);
const until = async (ok: () => Promise<boolean> | boolean) => { for (let i = 0; i < 300 && !(await ok()); i++) await new Promise(r => setTimeout(r, 100)); };
const rows = async (threadId: string) => ((await api("GET", `/api/threads/${threadId}/messages?limit=200`)).body?.messages ?? []) as any[];
const idle = async (botId: string, threadId: string) => (await api("GET", `/api/bots/${botId}/tasks/${threadId}`)).body?.task?.busy === false;
/** Where the engine ran the turn whose prompt carries the marker, and the file its write fixture made there: the fake engine
 * (testing/fake-claude-cli.ts) writes the FIRST __fixture_write_output__ name in the whole prompt, which may be one replayed from memory. */
const ranIn = (marker: string) => {
  try {
    return readFileSync(fixture.fixtureDumpLogPath, "utf8").trim().split("\n").map(line => JSON.parse(line))
      .filter(entry => JSON.stringify(entry.prompt).includes(marker))
      .map(entry => ({ cwd: String(entry.cwd), wrote: /__fixture_write_output__:([A-Za-z0-9_./-]{1,200})/.exec(JSON.stringify(entry.prompt))?.[1] ?? "" }));
  } catch { return []; }
};
/** Every folder the owner turn could reach as "old": both desks' 1.0.25 folders and the copy of the old files in the project folder. */
const oldFolders = () => [oldDesk(soloId, "desk-legacy"), oldDesk(wrenId, cardDesk), join(folder, "From before the update")].map(tree);
let before: string[][];

beforeAll(async () => {
  fixture = await launchVerificationServer(process.env, undefined, { dumpLog: true, env: { FAKE_CLAUDE_DUMP_EACH_TURN: "1" } });
  await secret();
  base = realpathSync.native(mkdtempSync(join(tmpdir(), "desk-send-")));
  const modelId = (await setup("GET", "/api/instances")).instances.find((i: any) => i.instanceId === "verification").models.options[0].id;
  soloId = (await setup("POST", "/api/bots", { name: "Solo", modelSelection: { instanceId: "verification", model: modelId } })).bot.id;
  wrenId = (await setup("POST", "/api/bots", { name: "Wren", modelSelection: { instanceId: "verification", model: modelId } })).bot.id;
  for (const id of [soloId, wrenId]) await setup("PATCH", `/api/bots/${id}`, { computer: "off", browser: false, composio: false });
  roomId = (await setup("POST", "/api/groups", { name: "Ledger", memberIds: [soloId, wrenId], setup: { bulletin: "", defaultResponder: { kind: "member", botId: soloId } } })).group.id;
  await setup("PATCH", `/api/groups/${roomId}`, { channelProject: { goal: "Ship the ledger" } });
  folder = join(base, "ledger"); mkdirSync(folder);
  await setup("PATCH", `/api/groups/${roomId}`, { cwd: folder });
  // the card a 1.0.25 owner made for Wren, who had no desk yet
  const made = await setup("POST", `/api/groups/${roomId}/board/cards`, { clientId: "desk-card", title: "Write the plan", description: "Write the plan.", assigneeBotId: wrenId, writes: false });
  const card = made.card;
  expect(card?.id, JSON.stringify(made)).toBeTruthy();
  cardDesk = "desk-card-1025";
  await fixture.stop();
  // Solo's 1.0.25 desk thread, written into bots.json while the server is stopped, with its files
  const file = join(fixture.info.dataDir, "bots.json"), saved = JSON.parse(readFileSync(file, "utf8"));
  const solo = (Array.isArray(saved) ? saved : saved.bots).find((b: any) => b.id === soloId);
  solo.tasks = [...solo.tasks, { ...structuredClone(solo.tasks[0]), threadId: "desk-legacy", title: "Ledger work", createdAt: 1, channelProjectDesk: { groupId: roomId } }];
  // Wren's desk as the 1.0.25 card run made it, the card's finished run in it, and the file the run wrote in its desk folder
  const wren = (Array.isArray(saved) ? saved : saved.bots).find((b: any) => b.id === wrenId);
  wren.tasks = [...wren.tasks, { ...structuredClone(wren.tasks[0]), threadId: cardDesk, title: "Ledger work", createdAt: 2, channelProjectDesk: { groupId: roomId } }];
  writeFileSync(file, JSON.stringify(saved));
  const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"));
  try {
    db.prepare(`INSERT INTO room_requests (id,root_id,group_id,verb,from_kind,to_bot_id,origin,root_thread_id,target_thread_id,audience_fingerprint,not_owner_audience,
      unattended,admission_key,state,created_at,finished_at,work_item_id,card_generation) VALUES ('desk-card-run','desk-card-run',?,'assign','owner',?,'server',?,?,'owner',0,0,?,'done',?,?,?,1)`)
      .run(roomId, wrenId, groups().find(g => g.id === roomId).threadId, cardDesk, `assign:card:${card.id}:1:1`, Date.now() - 120_000, Date.now() - 60_000, card.id);
    db.prepare("UPDATE project_work_items SET state='done',generation=1 WHERE id=?").run(card.id);
  } finally { db.close(); }
  mkdirSync(oldDesk(wrenId, cardDesk), { recursive: true });
  writeFileSync(join(oldDesk(wrenId, cardDesk), "plan.md"), "the card's plan");
  mkdirSync(join(oldDesk(soloId, "desk-legacy"), "notes"), { recursive: true });
  writeFileSync(join(oldDesk(soloId, "desk-legacy"), "a.txt"), "a0");
  writeFileSync(join(oldDesk(soloId, "desk-legacy"), "notes", "plan.md"), "# Plan\n\nkept as it was\n");
  // the first 1.0.26 start copies the old desk files into the project folder once
  await fixture.restart(); await secret();
  await until(() => groups().find(g => g.id === roomId)?.filesMergedAt !== undefined);
  expect(groups().find(g => g.id === roomId)?.filesMergedAt).toBeDefined();
  const deskOfWren = () => botsFile().find(b => b.id === wrenId)?.tasks?.find((t: any) => t.channelProjectDesk?.groupId === roomId)?.threadId as string | undefined;
  expect(deskOfWren(), "Wren's 1.0.25 card-run desk is kept by the update").toBe(cardDesk);
  await until(() => idle(soloId, "desk-legacy"));
  before = oldFolders();
}, 300_000);
afterAll(async () => { await fixture?.close(); if (base) rmSync(base, { recursive: true, force: true }); });

async function ownerSend(botId: string, threadId: string, note: string) {
  const text = `Add a note __fixture_write_output__:${note}`;
  const sent = await api("POST", `/api/bots/${botId}/messages`, { threadId, text, sendId: `owner-${note.replace(/\W/g, "-")}` });
  expect([sent.status, sent.body?.code ?? null], JSON.stringify(sent.body)).toEqual([202, null]);
  await until(async () => {
    const all = await rows(threadId), asked = all.findIndex(row => row.role === "user" && row.text === text);
    return asked >= 0 && all.slice(asked + 1).some(row => row.role === "bot" && row.kind === "text" && row.turnTerminal);
  });
  const all = await rows(threadId), asked = all.findIndex(row => row.role === "user" && row.text === text);
  expect(asked, "the owner message is in the thread").toBeGreaterThanOrEqual(0);
  expect(all.slice(asked + 1).some(row => row.role === "bot" && row.kind === "text" && row.turnTerminal), "the bot answered it").toBe(true);
  // the turn wrote a file in its own working folder, which is not a 1.0.25 desk folder
  const ran = ranIn(note).at(-1);
  expect(ran, "the engine ran the owner turn").toBeDefined();
  expect(existsSync(join(ran!.cwd, ran!.wrote)), `the turn wrote ${ran!.wrote} where it ran (${ran!.cwd})`).toBe(true);
  expect(ran!.cwd).not.toBe(oldDesk(botId, threadId));
}

it("W-DESK-SEND-1025: the owner's message to a 1.0.25 desk is accepted and answered; the old desk folder keeps its files and bytes", async () => {
  await ownerSend(soloId, "desk-legacy", "legacy-desk-note.md");
  expect(before[0]).toEqual(["a.txt = a0", "notes/", "notes/plan.md = # Plan\n\nkept as it was\n"]);
  expect(oldFolders()).toEqual(before);
}, 120_000);

it("W-DESK-SEND-CARD: the owner's message to a desk a 1.0.25 card run made is accepted and answered; the old folders keep their files and bytes", async () => {
  await ownerSend(wrenId, cardDesk, "card-desk-note.md");
  expect(before[1]).toEqual(["plan.md = the card's plan"]);
  expect(oldFolders()).toEqual(before);
}, 120_000);

it("W-DESK-CONTINUE (H253 Choice B, MAIN :40353): Continue from a 1.0.25 desk keeps the project desk; the source and the continued desk both accept owner sends; the old folders keep their files and bytes", async () => {
  const source = "desk-legacy";
  await ownerSend(soloId, source, "old-desk-together.md");
  const continued = await api("POST", `/api/threads/${source}/continue`, { nonce: "old-desk-together" });
  expect(continued.status).toBe(200);
  const target = continued.body.threadId as string;
  expect(target).toMatch(/^cont-/);
  const next = botsFile().find(bot => bot.id === soloId)?.tasks.find((task: any) => task.threadId === target);
  expect(next?.channelProjectDesk?.groupId).toBe(roomId);
  expect((await rows(target)).filter(row => row.tool?.continuation === true)).toHaveLength(1);
  await ownerSend(soloId, target, "continued-desk-together.md");
  expect(oldFolders()).toEqual(before);
}, 120_000);
