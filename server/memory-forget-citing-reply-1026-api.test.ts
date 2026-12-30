// MAIN-RULING :33101 (room-revoke regression, board :33092). A room member's
// reply X' cites a stored source X (its delivered disclosure receipt names X,
// and the record saved from it). The owner forgets X (SOURCE), or the record
// (RECORD). The next room turn's prompt must not carry X' (the
// citing reply goes with the forgotten source, for every reader, inside the
// Forget), while an unrelated room reply made before X existed is still
// replayed to the engine (the Forget is scoped to X and what cites it).
//
// Real server, the repository's fake Claude CLI. Memory is switched off before
// the next room turn so the member's retained session is reset and the room
// transcript is replayed into the prompt the engine receives.
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";

const posixOnly = describe.skipIf(process.platform === "win32");
let fixture: VerificationServer, headers: Record<string, string>;
const api = async (method: string, path: string, body?: unknown) => {
  const response = await fetch(`${fixture.info.url}${path}`, { method, headers: { "content-type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, body: await response.json() as any };
};
const messages = async (threadId: string) => (await api("GET", `/api/threads/${threadId}/messages?limit=200`)).body.messages as any[];
const botReplies = async (threadId: string) => (await messages(threadId)).filter(message => message.role === "bot" && message.kind === "text" && message.text);
const REPLIES = ["U1-UNRELATED the kettle is copper", "R2-NOTED the gate", "R3-XPRIME the gate is green", "R4-ANSWER", "R5-ANSWER", "R6-ANSWER"];

// OFF-FIRST: memory is switched off before the Forget, so the receipt is already revoked (audience readers only) and has left the
// citing index when the source is forgotten.
// OFF-QUEUED: the Forget lands while the receipt's flip is still queued for the drain (it has left the citing index, no drain has written
// for it yet). The flip is memory off's own statement (revocation.ts LIVE_REVOKE_SQL), committed from the test's handle, so nothing wakes
// the server's drain; the Forget's request drains queued flips only after its own commit (revoke-marker.ts runMarkerSlice). The row checks
// it after the Forget's response: X' is still queued, or the audience bulk that drained it took a larger revoke id than the Forget's
// content revoke (ids are max+1 of memory_revoke_jobs, whose top row is never pruned: commit order). This Forget's id is read from the
// forgotten source's own anchor point, which the Forget writes with or without the fix. Memory is then switched off on its route.
for (const [kind, offFirst] of [["source", false], ["record", false], ["source", true], ["source", "queued"]] as const) posixOnly(`Forget of a ${kind}${offFirst === "queued" ? " right after memory off" : offFirst ? " after memory off" : ""}: the room reply that cited it is withheld, unrelated room lines are not`, () => {
  beforeAll(async () => {
    fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
      const { join } = await import('node:path');
      const { mkdirSync } = await import('node:fs');
      process.env.FAKE_CLAUDE_DUMP_LOG = join(process.env.MURAGE_DATA_DIR, 'claude-turns.jsonl');
      process.env.FAKE_CLAUDE_REPLIES = ${JSON.stringify(JSON.stringify(REPLIES))};
      process.env.FAKE_CLAUDE_REPLY_STATE = join(process.env.MURAGE_DATA_DIR, 'reply-state');
      process.env.FAKE_CLAUDE_EXIT_GATE_DIR = join(process.env.MURAGE_DATA_DIR, 'exit-gates');
      process.env.FAKE_CLAUDE_SIGTERM_DELAY_MS = '500';
      mkdirSync(process.env.FAKE_CLAUDE_EXIT_GATE_DIR, { recursive: true });
    ` });
    mkdirSync(join(fixture.info.dataDir, "exit-gates"), { recursive: true });
    const proof = await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string };
    headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
  }, 30000);
  afterAll(async () => { await fixture?.close(); }, 60000);

  const query = <T>(sql: string, ...params: string[]): T[] => {
    const handle = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
    try { return handle.prepare(sql).all(...params) as T[]; } finally { handle.close(); }
  };
  const pendingJobs = () => Number(query<{ n: number }>("SELECT count(*) AS n FROM memory_jobs WHERE status NOT IN ('complete','cancelled','failed')")[0]!.n);
  const prompts = (): string[] => {
    const file = join(fixture.info.dataDir, "claude-turns.jsonl");
    return existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean).map(line => String(JSON.parse(line).prompt ?? "")) : [];
  };

  it(`CITING-REPLY ${kind.toUpperCase()}${offFirst === "queued" ? " OFF-QUEUED" : offFirst ? " OFF-FIRST" : ""}: the next room prompt omits the reply that cited the forgotten ${kind} and still carries the unrelated room reply`, async () => {
    expect((await api("GET", "/api/memory/status")).body.mode).toBe("active");
    const created = await api("POST", "/api/bots", { name: "Gate keeper" });
    const bot = created.body.bot as { id: string; threadId: string };
    expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
    const room = (await api("POST", "/api/groups", { name: "Gate room", memberIds: [bot.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: bot.id } } })).body.group as { id: string; threadId: string };
    const idle = async () => { const state = (await api("GET", "/api/bots?messages=0")).body.groups.find((group: any) => group.id === room.id); return !state.working && !state.busyBotId; };

    // U: an unrelated room reply, made before X exists (nothing for it to cite)
    expect((await api("POST", `/api/groups/${room.id}/messages`, { text: "what is the kettle made of?" })).status).toBe(202);
    await expect.poll(async () => (await botReplies(room.threadId)).length, { timeout: 30000 }).toBe(1);
    await expect.poll(idle, { timeout: 30000 }).toBe(true);
    const unrelated = (await botReplies(room.threadId))[0]!;
    expect(unrelated.text).toContain("U1-UNRELATED");

    // X: something the owner told the bot in its own chat
    expect((await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "remember: the garden gate is green" })).status).toBeLessThan(300);
    await expect.poll(async () => (await botReplies(bot.threadId)).length, { timeout: 20000 }).toBe(1);
    await expect.poll(pendingJobs, { timeout: 30000 }).toBe(0);
    // an empty job list does not say that recall can find X: its record is written and indexed after that, and a room turn that asks
    // before then cites nothing of X
    const findable = () => query<{ n: number }>(`SELECT count(*) AS n FROM memory_sources s JOIN memory_evidence e ON e.source_id=s.id
      JOIN memory_projection_receipts p ON p.record_id=e.record_id AND p.record_version=e.record_version
      WHERE s.thread_id=? AND s.kind='text' AND s.speaker='owner' AND p.lexical_status='indexed'`, bot.threadId)[0]!.n;
    await expect.poll(findable, { timeout: 30000 }).toBeGreaterThan(0);

    // X': the member's room reply, made with X while memory is active; its delivered receipt cites X
    expect((await api("POST", `/api/groups/${room.id}/messages`, { text: "what colour is the garden gate?" })).status).toBe(202);
    await expect.poll(async () => (await botReplies(room.threadId)).length, { timeout: 30000 }).toBe(2);
    await expect.poll(idle, { timeout: 30000 }).toBe(true);
    const xPrime = (await botReplies(room.threadId))[1]!;
    expect(xPrime.text).toContain("R3-XPRIME");
    const receipts = query<{ source_versions: string; record_versions: string }>("SELECT source_versions,record_versions FROM memory_disclosures WHERE thread_id=? AND state='delivered' AND output_message_ids LIKE ?", room.threadId, `%${xPrime.id}%`);
    const cited = [...new Set(receipts.flatMap(row => (JSON.parse(kind === "source" ? row.source_versions : row.record_versions) as Array<{ id: string }>).map(item => item.id)))];
    // SOURCE: X itself, the source captured in the bot's own chat (a source captured from a room line would hide that line and the rest of
    // the room up to the Forget by its own anchor rows, unrelated reply included)
    const given = kind === "source" ? cited.filter(id => query<{ t: string }>("SELECT thread_id AS t FROM memory_sources WHERE id=?", id)[0]?.t === bot.threadId) : cited;
    expect(given.length).toBeGreaterThan(0);
    // the unrelated reply cites none of them
    expect(query<{ n: number }>("SELECT count(*) AS n FROM memory_disclosures WHERE thread_id=? AND output_message_ids LIKE ? AND (source_versions!='[]' OR record_versions!='[]')", room.threadId, `%${unrelated.id}%`)[0]!.n).toBe(0);

    // the owner forgets X (or its record), then switches memory off: the next room turn resets the member's session and replays the room
    const queuedAtForget = () => {
      const queued = query<{ n: number }>("SELECT count(*) AS n FROM memory_receipt_flips f JOIN memory_disclosures d ON d.bundle_id=f.bundle_id WHERE d.thread_id=? AND d.output_message_ids LIKE ?", room.threadId, `%${xPrime.id}%`)[0]!.n;
      const forgetId = Number(query<{ r: number | null }>("SELECT max(p.revoke_id) AS r FROM memory_deny_point p WHERE p.thread_id=? AND p.revoke_id NOT IN (SELECT revoke_id FROM memory_revoke_audience)", bot.threadId)[0]!.r ?? 0);
      const drainId = Number(query<{ r: number | null }>("SELECT max(p.revoke_id) AS r FROM memory_disclosures d JOIN memory_receipt_lines l ON l.bundle_id=d.bundle_id JOIN memory_thread_no t ON t.no=l.thread_no JOIN memory_deny_point p ON p.thread_id=t.thread_id AND p.lsn=l.first_lsn JOIN memory_revoke_audience a ON a.revoke_id=p.revoke_id WHERE d.thread_id=? AND d.output_message_ids LIKE ?", room.threadId, `%${xPrime.id}%`)[0]!.r ?? 0);
      return { forgetCommitted: forgetId > 0, xPrimeQueuedAtForget: queued > 0 || drainId > forgetId };
    };
    if (offFirst === "queued") {
      const handle = new DatabaseSync(join(fixture.info.dataDir, "messages.db"));
      try { handle.exec("PRAGMA busy_timeout=5000"); handle.exec("UPDATE memory_disclosures SET state='revoked' WHERE state IN ('prepared','delivered')"); } finally { handle.close(); }
    }
    else if (offFirst) {
      expect((await api("POST", "/api/memory/action", { action: "configure", mode: "off" })).status).toBe(200);
      await expect.poll(() => query<{ n: number }>("SELECT count(*) AS n FROM memory_disclosures WHERE thread_id=? AND state='revoked' AND output_message_ids LIKE ?", room.threadId, `%${xPrime.id}%`)[0]!.n, { timeout: 10000 }).toBeGreaterThan(0);
    }
    for (const id of given) expect((await api("POST", "/api/memory/action", { action: "forget", kind, id })).status).toBe(200);
    const ownerReplies = await botReplies(room.threadId);
    expect.soft(ownerReplies.map(row => [row.text, row.withheldFromBots]), "owner sees the notice only under the citing reply").toEqual([
      [unrelated.text, undefined], [xPrime.text, "forgotten"],
    ]);
    // QUEUED AT FORGET: X' was queued when the Forget committed (see OFF-QUEUED above)
    if (offFirst === "queued") expect(queuedAtForget(), "QUEUED AT FORGET").toEqual({ forgetCommitted: true, xPrimeQueuedAtForget: true });
    if (offFirst !== true) expect((await api("POST", "/api/memory/action", { action: "configure", mode: "off" })).status).toBe(200);
    const promptsBefore = prompts().length;
    expect((await api("POST", `/api/groups/${room.id}/messages`, { text: "and say it once more" })).status).toBe(202);
    await expect.poll(async () => (await botReplies(room.threadId)).length, { timeout: 40000 }).toBe(3);
    await expect.poll(idle, { timeout: 30000 }).toBe(true);
    const next = prompts().slice(promptsBefore);
    expect(next.length).toBeGreaterThan(0);
    for (const prompt of next) {
      expect(prompt, "REPLAY RAN: the turn's own ask is in its prompt").toContain("say it once more");
      expect(prompt, "UNRELATED KEPT: the room reply that cited nothing is still replayed").toContain(unrelated.text);
      expect(prompt, "CITING WITHHELD: the reply that cited what was forgotten is not replayed").not.toContain(xPrime.text);
    }
  }, 180000);
});
