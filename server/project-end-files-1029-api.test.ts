// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// End project says "Your files stay where they are". Real server, real files and real Git folders; only the engine is the fixture's.
// Cards start only in older versions, so their start comes from the historical card routes; End is the shipped one.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { removeTempDir } from "./testing/cleanup.ts";
import { CARD_1025_INSTRUMENTATION } from "./testing/project-legacy-1025.ts";

type Turn = { pid: number; cwd: string; prompt: unknown };
let fixture: VerificationServer, headers: Record<string, string>, model: string, place: string;
async function api(method: string, path: string, body?: unknown): Promise<any> {
  const response = await fetch(fixture.info.url + path, { method, headers: { ...headers, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  const answer = await response.json();
  expect(response.ok, `${method} ${path} ${response.status} ${JSON.stringify(answer)}`).toBe(true);
  return answer;
}
async function authorize() {
  headers = {};
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await api("GET", "/api/desktop-secret")).secret };
}
async function turnOn(title: string): Promise<Turn> {
  const find = () => !existsSync(fixture.fixtureDumpLogPath) ? undefined : readFileSync(fixture.fixtureDumpLogPath, "utf8").trim().split("\n").filter(Boolean)
    .map(line => JSON.parse(line) as Turn).find(turn => JSON.stringify(turn.prompt).includes(title));
  await expect.poll(() => Boolean(find()), { timeout: 30_000 }).toBe(true);
  return find()!;
}
function finish(turn: Turn, outcome: string) {
  const gate = join(fixture.fixtureFinishGateDir, String(turn.pid));
  writeFileSync(gate + ".writing", outcome);
  renameSync(gate + ".writing", gate);
}
const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid", ...args], { cwd, encoding: "utf8" });
/** Every file under a folder with its content, the Git folder's own files included. */
function files(folder: string): Record<string, string> {
  return Object.fromEntries(readdirSync(folder, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile())
    .map(entry => join(entry.parentPath, entry.name)).sort().map(path => [relative(folder, path), readFileSync(path).toString("base64")]));
}

beforeAll(async () => {
  place = realpathSync(mkdtempSync(join(tmpdir(), "project-end-files-")));
  fixture = await launchVerificationServer(process.env, undefined, { dumpLog: true, instrumentationSource: CARD_1025_INSTRUMENTATION, env: { FAKE_CLAUDE_MODE: "hang", FAKE_CLAUDE_DUMP_EACH_TURN: "1" } });
  await authorize();
  model = (await api("GET", "/api/instances")).instances.find((row: any) => row.instanceId === "verification").models.options[0].id;
}, 60_000);
afterAll(async () => {
  await fixture?.close();
  if (place) await removeTempDir(place);
});

it.each([["cards", "the work folder"], ["cards", "its own Git work copy"], ["threads", "the work folder"], ["threads", "its own Git work copy"]])("End leaves every file where it is when a project with %s worked in %s, also after a restart", async (kind, where) => {
  const own = where !== "the work folder", board = kind === "cards", name = kind + (own ? "-copy" : "-folder");
  const repository = join(place, name + "-repository"), copy = join(place, name + "-copy"), folder = own ? copy : repository;
  mkdirSync(join(repository, "notes"), { recursive: true });
  writeFileSync(join(repository, "notes", "plan.md"), "The saved plan.\n");
  git(repository, "init", "-q"); git(repository, "add", "."); git(repository, "commit", "-q", "-m", "Start");
  git(repository, "worktree", "add", "-q", "-b", "side", copy);

  const { bot } = await api("POST", "/api/bots", { name: "Worker " + name, modelSelection: { instanceId: "verification", model } });
  await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false, autoReview: "off" });
  const group = board
    ? (await api("POST", "/api/groups", { name: "Project " + name, memberIds: [bot.id], channelProject: { goal: "Keep the files" }, setup: { bulletin: "", defaultResponder: { kind: "member", botId: bot.id } } })).group
    : (await api("POST", "/api/projects", { clientId: "end-files-" + name, purpose: "Keep the files " + name, mode: "bots", members: [bot.id], folder })).group;
  const project = `/api/groups/${group.id}`;
  if (board) await api("PUT", project + "/project/work-roots", { expectedRevision: (await api("GET", project + "/project")).settings.revision, roots: [{ path: folder }] });
  const start = async (title: string) => {
    if (board) {
      const { card } = await api("POST", project + "/board/cards", { clientId: title.replaceAll(" ", "-"), title, assigneeBotId: bot.id, writes: true, workRoot: 0 });
      await api("PATCH", `${project}/board/cards/${card.id}`, { action: "start", expectedRevision: card.revision });
    } else await api("POST", project + "/messages", { text: title, responderId: bot.id, sendId: title.replaceAll(" ", "-") });
    const turn = await turnOn(title);
    expect(turn.cwd).toBe(folder);
    return turn;
  };
  // One piece of work is finished and one is still going: what both wrote is not saved in Git.
  const done = await start("Write the summary " + name);
  writeFileSync(join(done.cwd, "summary.md"), "Written by finished work.\n");
  finish(done, "reply:The summary is written.");
  const working = await start("Change the plan " + name);
  writeFileSync(join(working.cwd, "notes", "plan.md"), "Changed by work that is still going.\n");

  const before = { repository: files(repository), copy: files(copy), unsaved: git(folder, "status", "--porcelain") };
  expect(before.unsaved).toBe(" M notes/plan.md\n?? summary.md\n");
  const now = () => ({ repository: files(repository), copy: files(copy), unsaved: git(folder, "status", "--porcelain") });
  await api("PATCH", project, { channelProject: null });
  expect(now()).toEqual(before);
  await fixture.restart();
  await authorize();
  expect(now()).toEqual(before);
}, 120_000);
