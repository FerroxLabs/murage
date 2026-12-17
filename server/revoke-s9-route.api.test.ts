// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// SOCKET TEST (real server, real HTTP): S9 of DESIGN-REVOKE-SIMPLE-1026 P2 through the production route (server/index.ts, GET
// /api/internal/delegations/:id -> handoff-boundary.ts checkDelegationRoute). An asker bot asks a peer and its wait runs out, so it holds a ticket
// (the real ask-bot timer, as ticket-recovery-f3.test.ts); while the peer's turn runs, the
// owner edits a message in an unrelated chat (a line revoke, message-db.ts commitRevoke). SIMPLE opens no "checking" window on that revoke, so
// the asker reads the peer's words. This row is a GUARD, not a base witness: 1.0.25 (cfd7934ad2) passes it too, and nothing here shows that
// a "checking" window covered the peer's finalize on that build (no deferred re-check was seen), so it proves only the shipped route's
// outcome. The unit row (delegation-nohold.test.ts S9) drives the handler in-process; that is the only place 1.0.25 answered the no-answer line.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { withTurnSecrets } from "./testing/fixture-dump.ts";

const PEER_WORDS = "Fixture turn finished.";
const NO_ANSWER = "(no answer: that memory is still being checked, try again later)";
const NOTICE = "That reply isn't ready to share yet. Ask again in a minute.";

let fixture: VerificationServer | undefined, desktop: Record<string, string> = {};
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const call = async (method: string, path: string, body?: unknown, headers: Record<string, string> = desktop) => {
  const response = await fetch(`${fixture!.info.url}${path}`, { method, headers: { "content-type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, body: await response.json().catch(() => null) as any }; // eslint-disable-line @typescript-eslint/no-explicit-any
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

afterEach(async () => { await fixture?.close(); fixture = undefined; });

it.skipIf(process.platform === "win32")("S9 (SIMPLE P2) booted: check_delegation over HTTP hands the asker the peer's words when an owner edit in another chat commits during the peer's turn", async () => {
  // the shortest wait the server allows, so the real timer turns the ask into a ticket the asker reads on check_delegation
  fixture = await launchVerificationServer(process.env, undefined, { env: { MURAGE_ASK_BOT_TIMEOUT_MS: "5000" } as never });
  const secret = (await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string }).secret;
  desktop = { "x-murage-surface": "desktop", "x-murage-surface-secret": secret };
  const bot = async (name: string) => (await call("POST", "/api/bots", { name })).body.bot as { id: string; threadId: string };
  const asker = await bot("Asker"), peer = await bot("Peer"), elsewhere = await bot("Elsewhere");
  const pids: number[] = [];
  try {
    // the unrelated chat: one owner line and its finished reply, so the owner has a line to edit
    expect((await call("POST", `/api/bots/${elsewhere.id}/messages`, { text: "an earlier question __fixture_finish_turn__" })).status).toBeLessThan(300);
    let owned: Line | undefined;
    for (const until = Date.now() + 30_000; Date.now() < until && !owned; await sleep(150)) {
      const now = await lines(elsewhere.threadId);
      if (now.some(line => line.role === "bot" && line.kind === "text")) owned = now.find(line => line.role === "user" && line.kind === "text");
    }
    expect(owned, "the unrelated chat's first turn should finish").toBeTruthy();
    // the asker's turn is held open, so its comms token stays live; it asks the peer, whose turn is held too, and gets a ticket
    await call("POST", `/api/bots/${asker.id}/messages`, { text: "Hold on. __fixture_hold_authority__ S9_ASKER" });
    const askerTurn = await turnFor("S9_ASKER");
    pids.push(askerTurn.pid);
    const auth = { authorization: `Bearer ${tokenOf(askerTurn)}` };
    const asking = call("POST", "/api/internal/ask-bot", { fromBotId: asker.id, fromThreadId: asker.threadId, toBotId: peer.id, message: "Look this up. __fixture_hold_authority__ S9_PEER" }, auth);
    const peerTurn = await turnFor("S9_PEER");
    pids.push(peerTurn.pid);
    const asked = await asking;
    expect(asked.status, JSON.stringify(asked.body)).toBe(200);
    expect(asked.body.timeout).toBe(true);
    const taskId = String(asked.body.taskId);
    // the owner edits the earlier line in the unrelated chat while the peer is still working: a revoke commits
    const edit = await call("POST", `/api/bots/${elsewhere.id}/messages/${owned!.id}/edit`, { threadId: elsewhere.threadId, text: "the question, rewritten __fixture_finish_turn__" });
    expect(edit.status, JSON.stringify(edit.body)).toBeLessThan(300);
    // the fork appends the edited line once its rerun is admitted, in the same transaction that commits the branch's line revoke
    // (message-db.ts appendMessage: writeActiveLeaf, then commitRevoke on the abandoned head): wait for that line before the peer replies
    const edited = async () => (await lines(elsewhere.threadId)).some(line => line.role === "user" && line.text?.includes("the question, rewritten"));
    for (const until = Date.now() + 30_000; Date.now() < until && !await edited(); await sleep(100)) { /* not yet */ }
    expect(await edited(), "the owner's edit should be in the chat, its line revoke committed, before the peer replies").toBe(true);
    // the peer replies after the revoke, and its turn ends
    writeFileSync(join(fixture.fixtureFinishGateDir, String(peerTurn.pid)), "finish");
    const check = () => call("GET", `/api/internal/delegations/${taskId}?fromBotId=${asker.id}&fromThreadId=${asker.threadId}&wait_ms=0`, undefined, auth);
    let last = await check();
    for (const until = Date.now() + 40_000; Date.now() < until && last.status === 200 && !last.body?.result; await sleep(250)) last = await check();
    expect(last.status, JSON.stringify(last.body)).toBe(200);
    expect(last.body.result).not.toBe(NO_ANSWER);
    expect(last.body.result).not.toBe(NOTICE);
    expect(last.body.result).toBe(PEER_WORDS);
  } finally {
    for (const pid of pids) { try { writeFileSync(join(fixture!.fixtureFinishGateDir, String(pid)), "finish"); } catch { /* gone */ } }
  }
}, 150_000);
