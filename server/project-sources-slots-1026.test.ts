// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Ferrox Labs
// Design r4 :618 (Sources, removing a folder a card is bound to): remove a local source while an old card is bound to
// its slot, then start that card and a card bound to a later slot, on this build and on 1.0.25 booted on the same data.
// The first card (never run, or retried after it ran there and failed) must not run in any folder; the second runs in its own. Both cards go through the real card executor
// (PATCH .../board/cards/:id start -> room dispatcher usable/writerRoot, server/index.ts) and the fixture engine writes
// a file in whatever folder the turn was started in (__fixture_write_output__, server/testing/fake-claude-cli.ts).
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { CARD_1025_INSTRUMENTATION } from "./testing/project-legacy-1025.ts";
import { stepBackMemoryFormatTo15 } from "./installation-memory-downgrade.ts";

// A checkout of 1.0.25 (the lane base 86ed1c00b7, package version 1.0.25) sharing this tree's node_modules. The lane run
// provides it; without it W27b cannot boot the old build and is skipped (W27 still runs).
const OLD_ROOT = process.env.MURAGE_1025_ROOT ?? join(process.cwd(), ".b1025");
let fixture: VerificationServer, work: string, project: string, drafts: string, added: string, snapshot: string;
let cards: { a: string; b: string; c: string };
// The project route of each card (card C is in a second project, so nothing of its run reaches card B's prompt).
const at: Record<string, string> = {};

async function call(server: VerificationServer, method: string, path: string, body?: unknown) {
  const proof = await (await fetch(`${server.info.url}/api/desktop-secret`)).json() as { secret: string };
  const response = await fetch(`${server.info.url}${path}`, { method, headers: { "content-type": "application/json", "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { status: response.status, body: await response.json().catch(() => null) as any };
}
// Where a card's file is under the test folder (every copy, any depth), named by its folder there.
function landed(name: string) {
  const where: string[] = [];
  for (const entry of readdirSync(work, { recursive: true, withFileTypes: true })) if (entry.isFile() && entry.name === name) where.push(relative(work, entry.parentPath));
  return where.sort();
}
const boardCard = async (server: VerificationServer, cardId: string) => (await call(server, "GET", `${at[cardId]}/board`)).body?.cards?.find((c: any) => c.id === cardId);
async function start(server: VerificationServer, cardId: string, action = "start") {
  const card = await boardCard(server, cardId);
  return (await call(server, "PATCH", `${at[cardId]}/board/cards/${cardId}`, { expectedRevision: card?.revision, action })).status;
}
// How many engine turns were started for a card's file, in any folder (the bot's own workspace too): every fixture dump.
const turns = (server: VerificationServer, name: string) => existsSync(server.fixtureDumpLogPath) ? readFileSync(server.fixtureDumpLogPath, "utf8").split("\n").filter(line => line.includes(`__fixture_write_output__:${name}`)).length : 0;
// What the owner's queue (GET .../requests, the strip) shows for a card's runs: state and the line it ended with.
const runs = async (server: VerificationServer, cardId: string) => ((await call(server, "GET", `${at[cardId]}/requests`)).body?.requests ?? [])
  .filter((r: any) => r.workItemId === cardId).map((r: any) => ({ state: r.state, outcomeNote: r.outcomeNote ?? null }));
// Retry C (it ran once in Drafts2 and failed), start A, then B; wait until B's file is written and B's run has ended
// (the dispatcher has handled all three), then a little longer for A and C.
async function runBoth(server: VerificationServer) {
  const cBefore = turns(server, "card-c.md");
  const started = [await start(server, cards.c, "retry"), await start(server, cards.a), await start(server, cards.b)];
  for (let i = 0; i < 240 && !landed("card-b.md").length; i++) await new Promise(done => setTimeout(done, 250));
  for (let i = 0; i < 120 && (await runs(server, cards.b)).some((r: any) => !["done", "failed", "cancelled", "expired", "unknown"].includes(r.state)); i++) await new Promise(done => setTimeout(done, 250));
  await new Promise(done => setTimeout(done, 3000));
  return { started, a: landed("card-a.md"), aTurns: turns(server, "card-a.md"), b: landed("card-b.md"),
    aRuns: await runs(server, cards.a), bRuns: (await runs(server, cards.b)).map((r: any) => r.state),
    c: landed("card-c.md"), cRetryTurns: turns(server, "card-c.md") - cBefore,
    cRuns: (await runs(server, cards.c)).map((r: any) => r.state === "failed" ? { state: r.state } : r).sort((x: any, y: any) => x.state.localeCompare(y.state)) };
}
// Card A fails with its folder refused, and the owner sees that line; card B's one run is done (design r4 :618).
// Card C, retried after its folder was removed (project-routes.ts "retry"), gets no new turn in any folder: its only file
// is the one its first run wrote in Drafts2, and its retry fails with the same line next to that first failed run.
const refused = { state: "cancelled", outcomeNote: "This card run is no longer available." };
const expected = { started: [200, 200, 200], a: [], aTurns: 0, b: ["Added"], aRuns: [refused], bRuns: ["done"], c: ["Drafts2"], cRetryTurns: 0, cRuns: [refused, { state: "failed" }] };

beforeAll(async () => {
  work = mkdtempSync(join(tmpdir(), "proj-slots-"));
  project = join(work, "Project"); drafts = join(work, "Drafts"); added = join(work, "Added");
  const drafts2 = join(work, "Drafts2"), added2 = join(work, "Added2");
  for (const dir of [project, drafts, added, join(work, "Project2"), drafts2, added2]) mkdirSync(dir);
  fixture = await launchVerificationServer(process.env, undefined, { dumpLog: true, instrumentationSource: CARD_1025_INSTRUMENTATION });
  const model = (await call(fixture, "GET", "/api/instances")).body.instances.find((i: any) => i.instanceId === "verification").models.options[0].id;
  const bot = await call(fixture, "POST", "/api/bots", { name: "Writer", modelSelection: { instanceId: "verification", model } });
  expect(bot.status).toBe(201);
  // A project whose cwd is `cwd`, with these work folders; returns its route.
  const make = async (clientId: string, cwd: string, roots: string[]) => {
    const made = await call(fixture, "POST", "/api/projects", { clientId, purpose: clientId, mode: "bots", members: [bot.body.bot.id], leadBotId: null });
    expect(made.status).toBe(200);
    const route = `/api/groups/${made.body.group.id}`;
    expect((await call(fixture, "PATCH", route, { cwd })).status).toBe(200);
    const settings = (await call(fixture, "GET", `${route}/project`)).body.settings;
    expect((await call(fixture, "PUT", `${route}/project/work-roots`, { expectedRevision: settings.revision, roots: roots.map(path => ({ path })) })).status).toBe(200);
    return route;
  };
  const remove = async (route: string, keep: string[]) => {
    const settings = (await call(fixture, "GET", `${route}/project`)).body.settings;
    expect((await call(fixture, "PUT", `${route}/project/work-roots`, { expectedRevision: settings.revision, roots: keep.map(path => ({ path })) })).status).toBe(200);
  };
  const card = async (route: string, clientId: string, slot: number, file: string, marker = "") => {
    const id = (await call(fixture, "POST", `${route}/board/cards`, { clientId, title: `Write ${file}`, description: `__fixture_write_output__:${file}${marker}`, assigneeBotId: bot.body.bot.id, writes: true, workRoot: slot })).body?.card?.id as string;
    at[id] = route; return id;
  };
  const first = await make("slots-1026", project, [drafts, added]), second = await make("slots-retry-1026", join(work, "Project2"), [drafts2, added2]);
  cards = { a: await card(first, "slot-a", 0, "card-a.md"), b: await card(first, "slot-b", 1, "card-b.md"), c: await card(second, "slot-c", 0, "card-c.md", " __fixture_fail_turn__") };
  expect([cards.a, cards.b, cards.c].every(Boolean)).toBe(true);
  // Card C runs once in its own folder (Drafts2), writes its file and fails, so the owner can retry it.
  expect(await start(fixture, cards.c)).toBe(200);
  let cState = "";
  for (let i = 0; i < 240 && cState !== "failed"; i++) { await new Promise(done => setTimeout(done, 250)); cState = (await boardCard(fixture, cards.c))?.state; }
  expect([cState, landed("card-c.md")]).toEqual(["failed", ["Drafts2"]]);
  // The owner removes Drafts (card A's folder) and Drafts2 (card C's) while the cards are bound.
  await remove(first, [added]); await remove(second, [added2]);
  // The same data, before A or B starts and before C is retried, for the 1.0.25 boot.
  await fixture.stop();
  snapshot = join(work, "data-copy");
  cpSync(fixture.info.dataDir, snapshot, { recursive: true });
  await fixture.restart();
}, 120000);
afterAll(async () => { await fixture?.close(); if (work) rmSync(work, { recursive: true, force: true }); });

it("W27 a card bound to a removed folder, started or retried after it ran there, runs in no folder; a card bound to a later slot runs in its own", async () => {
  expect(await runBoth(fixture)).toEqual(expected);
}, 120000);

it.runIf(existsSync(join(OLD_ROOT, "scripts", "control-murage.ts")))("W27b on 1.0.25 booted on the same data, a card bound to the removed folder, started or retried, runs in no folder and the later one in its own", async () => {
  await fixture.stop();
  for (const name of ["card-a.md", "card-b.md"]) for (const dir of [project, drafts, added]) rmSync(join(dir, name), { force: true });
  const old = await import(pathToFileURL(join(OLD_ROOT, "scripts", "control-murage.ts")).href) as { launchVerificationServer: typeof launchVerificationServer };
  const previous = await old.launchVerificationServer(process.env, undefined, { dumpLog: true });
  try {
    await previous.stop();
    // Everything this build wrote, except the old fixture's own engine, config and first-run records.
    for (const name of readdirSync(snapshot)) {
      if (["config.json", "whats-new.json", "terms-acceptance.json", "tmp", ".verification-instrumentation.mjs", ".verification-instrumentation.body.mjs"].includes(name) || /^(fake-|finish-)|\.sock$/.test(name)) continue;
      rmSync(join(previous.info.dataDir, name), { recursive: true, force: true });
      cpSync(join(snapshot, name), join(previous.info.dataDir, name), { recursive: true });
    }
    expect(stepBackMemoryFormatTo15(previous.info.dataDir).memoryFormat).toEqual({ from: 16, to: 15 });
    await previous.restart();
    expect(await runBoth(previous)).toEqual(expected);
  } finally { await previous.close(); }
}, 240000);
