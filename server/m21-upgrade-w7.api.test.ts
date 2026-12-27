// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// SOCKET TEST, TWO BUILDS ON ONE DATA FOLDER (DESIGN-M21-KEY W7): a 1.0.25 file where the walk hid a prompt block reads hidden after the
// upgrade. The 1.0.25 server (a checkout named by RELEASE_ROOT_1025, same lockfile) runs a bot turn that saves a block through the real
// save route; the owner forgets the message that started that turn through Memory's Forget and the 1.0.25 walk hides the block, which
// rests on the turn's prefix (no save row: 1.0.25 has no save table). This build then opens the same folder (restart on this checkout) and
// the bot's next turn still does not get the block, while a block an earlier turn saved stays. Skipped when no release checkout is given.
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { withTurnSecrets } from "./testing/fixture-dump.ts";

const RELEASE_ROOT = process.env.RELEASE_ROOT_1025;
const THIS_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
let fixture: VerificationServer | undefined, desktop: Record<string, string> = {};
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const call = async (method: string, path: string, body?: unknown, headers: Record<string, string> = desktop) => {
  const response = await fetch(`${fixture!.info.url}${path}`, { method, headers: { "content-type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, body: await response.json().catch(() => null) as any }; // eslint-disable-line @typescript-eslint/no-explicit-any
};
const signIn = async () => {
  const secret = (await (await fetch(`${fixture!.info.url}/api/desktop-secret`)).json() as { secret: string }).secret;
  desktop = { "x-murage-surface": "desktop", "x-murage-surface-secret": secret };
};
const turnFor = async (tag: string) => {
  for (const started = Date.now(); Date.now() - started < 30_000; await sleep(100)) {
    try { const text = readFileSync(fixture!.fixtureDumpPath, "utf8"); if (text.includes(tag)) return withTurnSecrets(JSON.parse(text)) as { pid: number; mcpConfig?: { mcpServers?: Record<string, { env?: Record<string, string> }> } }; } catch { /* not yet */ }
  }
  throw new Error(`no turn for ${tag}`);
};
const tokenOf = (turn: Awaited<ReturnType<typeof turnFor>>) => Object.values(turn.mcpConfig?.mcpServers ?? {}).map(server => server.env?.MURAGE_COMMS_TOKEN).find(Boolean)!;
type Line = { id: string; role: string; kind: string; text?: string };
const lines = async (threadId: string) => ((await call("GET", `/api/threads/${threadId}/messages`)).body?.messages ?? []) as Line[];
const messages = () => { const db = new DatabaseSync(join(fixture!.info.dataDir, "messages.db"), { readOnly: true }); db.exec("PRAGMA busy_timeout=10000"); return db; };
const read = <T>(sql: string, ...args: string[]) => { const db = messages(); try { return db.prepare(sql).get(...args) as T; } finally { db.close(); } };

afterEach(async () => { await fixture?.close(); fixture = undefined; });

it.skipIf(process.platform === "win32" || !RELEASE_ROOT)("M21 W7 booted: a block the 1.0.25 walk hid stays out of the bot's library after this build opens the same file; an earlier turn's block stays", async () => {
  fixture = await launchVerificationServer(process.env, undefined, { serverRoot: RELEASE_ROOT });
  await signIn();
  const lib = (await call("POST", "/api/bots", { name: "Lib" })).body.bot as { id: string; threadId: string };
  // the fixture image provider, as m21-block-forget.api.test.ts chooses it
  expect((await call("PATCH", "/api/config?secretStorage=external", { imageGen: { key: "fixture-image-key" } })).status).toBe(200);
  expect((await call("POST", "/api/images/settings", { enabled: true, connectionId: "openai", model: "gpt-image-2.6-flare" })).status).toBe(200);
  const pids: number[] = [];
  const heldTurn = async <T>(tag: string, work: (auth: Record<string, string>) => Promise<T>): Promise<{ result: T; reply: Line }> => {
    const before = (await lines(lib.threadId)).filter(line => line.role === "bot" && line.kind === "text").length;
    expect((await call("POST", `/api/bots/${lib.id}/messages`, { text: `Go on. __fixture_hold_authority__ ${tag}` })).status).toBeLessThan(300);
    const turn = await turnFor(tag);
    pids.push(turn.pid);
    const result = await work({ authorization: `Bearer ${tokenOf(turn)}` });
    writeFileSync(join(fixture!.fixtureFinishGateDir, String(turn.pid)), "finish");
    let replies: Line[] = [];
    for (const until = Date.now() + 30_000; Date.now() < until && replies.length <= before; await sleep(150)) replies = (await lines(lib.threadId)).filter(line => line.role === "bot" && line.kind === "text");
    expect(replies.length, `the ${tag} turn should reply`).toBeGreaterThan(before);
    return { result, reply: replies[replies.length - 1]! };
  };
  const save = (name: string, text: string) => async (auth: Record<string, string>) => {
    const saved = await call("POST", "/api/internal/image-prompt-blocks", { name, text }, auth);
    expect(saved.status, JSON.stringify(saved.body)).toBe(201);
  };
  const library = (auth: Record<string, string>) => call("GET", "/api/internal/image-prompt-blocks", undefined, auth).then(r => (r.body?.blocks ?? []).map((block: { name: string }) => block.name).sort());
  const getBlock = (name: string, auth: Record<string, string>) => call("GET", `/api/internal/image-prompt-block?name=${name}`, undefined, auth);
  try {
    // 1.0.25: an earlier turn's block, then the turn whose reply the owner forgets saves its block
    await heldTurn("W7_EARLIER", save("kept-look", "W7_KEPT_BLOCK_WORDS"));
    await heldTurn("W7_SAVER", save("secret-look", "W7_WALK_HIDDEN_WORDS"));
    // the owner forgets the message that started the saving turn: the block rests on the turn's prefix, so the 1.0.25 walk reaches it
    // (forgetting only the reply leaves it shown on 1.0.25: the r25 run ev/w7-replyforget-1025-shown.log)
    const prompt = (await lines(lib.threadId)).find(line => line.role === "user" && line.text?.includes("W7_SAVER"));
    expect(prompt, "the owner's message that started the saving turn").toBeTruthy();
    const sourceId = `message:${lib.threadId}:${prompt!.id}`;
    const captured = () => Boolean(read<{ x: number } | undefined>("SELECT 1 AS x FROM memory_sources WHERE id=?", sourceId));
    for (const until = Date.now() + 30_000; Date.now() < until && !captured(); await sleep(150)) { /* not yet */ }
    expect(captured(), "the owner's message is a memory source before the owner forgets it").toBe(true);
    const forgot = await call("POST", "/api/memory/action", { action: "forget", kind: "source", id: sourceId });
    expect(forgot.status, JSON.stringify(forgot.body)).toBeLessThan(300);
    // the 1.0.25 walk finishes (no revoke job still running); the block's own object rows are logged, not asserted: on schema 14 an
    // object can be hidden by the rule through its lines with no row of its own
    const has = (table: string) => Boolean(read<{ x: number } | undefined>("SELECT 1 AS x FROM sqlite_schema WHERE type='table' AND name=?", table));
    const running = () => has("memory_revoke_jobs") ? read<{ n: number }>("SELECT COUNT(*) AS n FROM memory_revoke_jobs WHERE state IN ('active','seeding','undoing')").n : 0;
    for (const until = Date.now() + 60_000; Date.now() < until && running() > 0; await sleep(250)) { /* walking */ }
    expect(running(), "the 1.0.25 walk finished").toBe(0);
    const objectRows = Object.fromEntries(["memory_deny_object", "memory_deny_memory"].filter(has).map(table =>
      [table, read<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table} WHERE kind='file' AND id LIKE ?`, "%image-prompt-block:secret-look").n]));
    console.log("W7 1.0.25 object rows for the block:", JSON.stringify(objectRows));
    await heldTurn("W7_ON_1025", async auth => { expect(await library(auth), "1.0.25 hides the block (the outcome Sean kept)").toEqual(["kept-look"]); });
    for (const pid of pids.splice(0)) { try { writeFileSync(join(fixture!.fixtureFinishGateDir, String(pid)), "finish"); } catch { /* gone */ } }

    // the upgrade: this build opens the same data folder
    await fixture.restart(THIS_ROOT);
    await signIn();
    await heldTurn("W7_UPGRADED", async auth => {
      expect((await getBlock("kept-look", auth)).body?.text, "an earlier turn's block stays the bot's after the upgrade").toBe("W7_KEPT_BLOCK_WORDS");
      const got = await getBlock("secret-look", auth);
      expect({ status: got.status, leaked: JSON.stringify(got.body).includes("W7_WALK_HIDDEN_WORDS") }, `the walk-hidden block stays hidden after the upgrade (answer: ${JSON.stringify(got.body).slice(0, 300)})`).toEqual({ status: 404, leaked: false });
      expect(await library(auth)).toEqual(["kept-look"]);
    });
    const upgraded = read<{ x: number } | undefined>("SELECT 1 AS x FROM sqlite_schema WHERE name='image_prompt_block_saves'");
    expect(Boolean(upgraded), "this build's schema is on the file (the save table), so the server that answered is this build (asserted last: the image tables open on first use)").toBe(true);
    expect(read<{ n: number }>("SELECT COUNT(*) AS n FROM image_prompt_block_saves").n, "1.0.25 wrote no save row: only its walk mark can hide the block").toBe(0);
  } finally {
    for (const pid of pids) { try { writeFileSync(join(fixture!.fixtureFinishGateDir, String(pid)), "finish"); } catch { /* gone */ } }
  }
}, 300_000);
