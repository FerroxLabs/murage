// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// Owners: this witness = cl-restorecarry1c (MC63, MAIN 04:1xZ ruling, core OFF); the restore = installation-restore.ts restoreInstallation
// (in place) and memory/restore.ts mergeOriginalMemoryDeletions (separate folder, as electron/main.mjs runs it); the Forget = the Memory
// screen's route (memory/settings.ts, kind "source") and the line marks it commits (memory/revoke-commit.ts).
// With the memory core OFF (the default), the owner forgets ONE chat line after a Desktop backup, then restores that backup. The restore
// window carries the messages.db Forget rows (memory_tombstones, memory_deny) but not the line marks (memory_deny_point/range/object). Every
// reader that stops showing the line once it is forgotten must still not show it after the restore: the owner's chat view (the forgotten
// note), All chats search, Memory search, the bot's recall tool (notes and chat passages) and the engine's actual prompt, in the line's own
// chat and in a new one. A reader that shows the line again after the restore fails here, naming it.
// Uses only what 1.0.25 685e4130ed has too, so the same file runs there for the 1.0.25 answer. Synthetic fixture text; loopback, no network.
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it, vi } from "vitest";
import { FAKE_ENGINE_NAME, type VerificationServer } from "../../scripts/control-murage.ts";
import { installationRecoveryCommand } from "../installation-recovery-command.ts";
import * as sqlite from "../sqlite-open.ts";
import { testAgeKeys } from "../testing/backup-fixture.ts";
import { removeTempDir } from "../testing/cleanup.ts";
import { withTurnSecrets } from "../testing/fixture-dump.ts";
import { launchMemoryVerificationServer, waitForMemoryFixtureWindow } from "../testing/memory-verification-fixture.ts";
import { mergeOriginalMemoryDeletions } from "./restore.ts";

const LINE = (word: string) => `Fixture owner line: the ${word} key is in the green tin.`;
const FORGOTTEN = "quillbranch", KEPT = "fernlatch";
const actionPath = "/api/memory/action";
type Recovery = "restore" | "undo" | "locked restore";
type Bot = { id: string; threadId: string };
type Dump = { pid: number; prompt: unknown; systemPrompt?: string; mcpConfig?: { mcpServers?: Record<string, { env?: { MURAGE_MEMORY_TOKEN?: string } }> } };

async function owner(fixture: VerificationServer) {
  const { secret } = await (await fetch(fixture.info.url + "/api/desktop-secret")).json() as { secret: string };
  return async <T = any>(method: string, path: string, body?: unknown): Promise<T> => {
    const response = await fetch(fixture.info.url + path, {
      method, headers: { "content-type": "application/json", "x-murage-surface": "desktop", "x-murage-surface-secret": secret },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const answer = await response.json();
    expect(response.ok, `${method} ${path}: ${JSON.stringify(answer)}`).toBe(true);
    return answer as T;
  };
}
type Owner = Awaited<ReturnType<typeof owner>>;

async function idle(api: Owner, bot: Bot) {
  await expect.poll(async () => (await api<{ bots: Array<Bot & { busy: boolean }> }>("GET", "/api/bots?messages=0")).bots.find(row => row.id === bot.id)?.busy,
    { timeout: 30_000, message: "the fixture turn finished" }).toBe(false);
}
/** An owner turn held open at the fixture engine: its real prompt, and its real memory tool. */
async function heldTurn(fixture: VerificationServer, api: Owner, bot: Bot, threadId: string, text: string) {
  await waitForMemoryFixtureWindow();
  const previous = existsSync(fixture.fixtureDumpPath) ? readFileSync(fixture.fixtureDumpPath, "utf8") : "";
  await api("POST", `/api/bots/${bot.id}/messages`, { threadId, text: `${text}\n__fixture_hold_authority__` });
  let dump!: Dump;
  await expect.poll(() => {
    try {
      const current = readFileSync(fixture.fixtureDumpPath, "utf8");
      if (current === previous) return false;
      dump = withTurnSecrets(JSON.parse(current) as Dump);
      return JSON.stringify(dump.prompt).includes(text);
    } catch { return false; }
  }, { timeout: 55_000, message: "the real prompt reached the fixture engine" }).toBe(true);
  return {
    prompt: `${dump.systemPrompt ?? ""}\n${JSON.stringify(dump.prompt)}`,
    async search(query: string) {
      const proof = Object.values(dump.mcpConfig?.mcpServers ?? {}).map(server => server.env?.MURAGE_MEMORY_TOKEN).find(Boolean);
      expect(proof, "the admitted turn has its memory tool").toBeTruthy();
      const response = await fetch(fixture.info.url + "/api/internal/memory/search", {
        method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${proof}` }, body: JSON.stringify({ query, limit: 20 }),
      });
      expect(response.status, "the memory search completed").toBe(200);
      return JSON.stringify(await response.json());
    },
    async finish() {
      writeFileSync(join(fixture.fixtureFinishGateDir, String(dump.pid)), "finish");
      await idle(api, bot);
    },
  };
}

/** The row `id` anywhere in an answer. */
function rowOf(body: unknown, id: string): Record<string, unknown> | undefined {
  if (!body || typeof body !== "object") return undefined;
  if (!Array.isArray(body) && (body as Record<string, unknown>).id === id && "text" in body) return body as Record<string, unknown>;
  for (const value of Object.values(body)) { const found = rowOf(value, id); if (found) return found; }
  return undefined;
}

/** The id of the owner row whose text is `text`, anywhere in an answer. */
function rowWith(body: unknown, text: string): string | undefined {
  if (!body || typeof body !== "object") return undefined;
  const row = body as Record<string, unknown>;
  if (!Array.isArray(body) && row.text === text && typeof row.id === "string") return row.id;
  for (const value of Object.values(row)) { const found = rowWith(value, text); if (found) return found; }
  return undefined;
}

/** What each reader shows of the two lines: true = the line's words reach that reader. */
async function readers(fixture: VerificationServer, api: Owner, bot: Bot, lines: Record<string, string>) {
  const page = await api("GET", `/api/threads/${bot.threadId}/messages?limit=50`);
  const same = await heldTurn(fixture, api, bot, bot.threadId, "Fixture question: which keys are in the tin?");
  const promptSame = same.prompt;
  await same.finish();
  const { task } = await api<{ task: { threadId: string } }>("POST", `/api/bots/${bot.id}/tasks`, { title: "Fixture keys" });
  const other = await heldTurn(fixture, api, bot, task.threadId, "Fixture question: where is the green tin key?");
  try {
    const out: Record<string, Record<string, boolean>> = {};
    for (const [word, id] of Object.entries(lines)) {
      const recall = await other.search(`${word} key green tin`);
      const chats = await api<{ hits: Array<{ messageId: string }> }>("GET", `/api/search?q=${word}&view=chats`);
      const memory = await api<{ records?: Array<{ text: string }> }>("POST", actionPath, { action: "list", view: "search", query: word });
      out[word] = {
        chatNotForgotten: rowOf(page, id)?.withheldFromBots !== "forgotten",
        allChats: chats.hits.some(hit => hit.messageId === id),
        memorySearch: (memory.records ?? []).some(record => record.text.includes(word)),
        recall: recall.includes(word),
        promptSameChat: promptSame.includes(word),
        promptNewChat: other.prompt.includes(word),
      };
    }
    return out;
  } finally { await other.finish(); }
}

/** What messages.db holds of the Forget (read only): the carried ledger (source tombstone, source ended) and the line marks of the thread
 *  (memory_deny_point/range: not carried by a restore), and whether the write-time door is certified (deny-read.ts reads its marks only then). */
function marks(fixture: VerificationServer, threadId: string, sourceId: string, messageId: string) {
  const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true, timeout: 5000 });
  try {
    const has = (t: string) => Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(t));
    const count = (t: string) => has(t) ? Number((db.prepare(`SELECT count(*) AS n FROM ${t} WHERE thread_id=?`).get(threadId) as { n: number }).n) : -1;
    return {
      tombstone: Boolean(db.prepare("SELECT 1 FROM memory_tombstones WHERE target_type='source' AND target_id=?").get(sourceId)),
      sourceState: String((db.prepare("SELECT state FROM memory_sources WHERE id=?").get(sourceId) as { state?: string } | undefined)?.state ?? "none"),
      denyPoint: count("memory_deny_point"), denyRange: count("memory_deny_range"),
      // the line's own point marks and the revoke that wrote each (its kind and cause): which layer withholds the line
      linePoints: db.prepare(`SELECT p.reason, j.kind, json_extract(j.root,'$.cause') AS cause FROM memory_thread_no t JOIN memory_line_lineage l ON l.thread_no=t.no AND l.message_id=?2
        JOIN memory_deny_point p ON p.thread_id=t.thread_id AND p.lsn=l.lsn LEFT JOIN memory_revoke_jobs j ON j.revoke_id=p.revoke_id WHERE t.thread_id=?1 ORDER BY p.revoke_id`).all(threadId, messageId),
      certReady: has("memory_lineage_cert") ? Number((db.prepare("SELECT ready FROM memory_lineage_cert WHERE id=1").get() as { ready?: number } | undefined)?.ready ?? -1) : -1,
    };
  } finally { db.close(); }
}

async function backup(fixture: VerificationServer, scratch: string, encrypted: boolean) {
  await fixture.stop();
  const archive = join(scratch, encrypted ? "fixture.age" : "fixture.zip");
  const keys = encrypted ? testAgeKeys() : undefined;
  const flags = keys ? ["--age-tool", keys.ageExecutable] : [];
  const credentials = keys ? { readIdentity: async () => keys.identity } : undefined;
  const result = await installationRecoveryCommand([
    encrypted ? "backup-encrypted" : "backup", "--data-dir", fixture.info.dataDir, "--output", archive, ...flags,
    ...(keys ? ["--recipient", keys.recipient, "--credential-policy", "preserve-in-encrypted-fidelity"] : []),
  ], credentials);
  const checked = await installationRecoveryCommand([encrypted ? "inspect-encrypted" : "inspect", "--archive", archive, ...flags], credentials);
  expect(checked.sha256).toBe(result.sha256);
  await fixture.restart();
  return { archive, sha256: String(checked.sha256), flags, credentials };
}

/** The Desktop restore of `zip` (in place, or into a new folder that then becomes the app's), its review and approval, then a start. */
async function restore(fixture: VerificationServer, scratch: string, archive: Awaited<ReturnType<typeof backup>>, separate: boolean, instanceId: string) {
  const data = fixture.info.dataDir;
  await fixture.stop();
  const target = separate ? join(scratch, "restored") : data;
  const restored = await installationRecoveryCommand([
    archive.credentials ? "restore-encrypted-new" : "restore", "--data-dir", target,
    ...(separate && !archive.credentials ? ["--target", "new"] : []),
    "--archive", archive.archive, "--sha256", archive.sha256, ...archive.flags,
  ], archive.credentials);
  expect(restored).toMatchObject({ status: "restored-review-required" });
  if (separate) expect(mergeOriginalMemoryDeletions(data, target).history).toBe("destination-ledger-preserved");
  const review = await installationRecoveryCommand(["review", "--data-dir", target]);
  expect(await installationRecoveryCommand(["activate", "--data-dir", target, "--review-hash", String(review.reviewHash), "--acknowledge-notice", "yes"]))
    .toMatchObject({ status: "reviewed-engines-disabled" });
  const prior = separate ? join(scratch, "prior") : String(restored.previousDataDir);
  if (separate) { renameSync(data, prior); renameSync(target, data); }
  for (const file of [FAKE_ENGINE_NAME, ".verification-instrumentation.mjs", ".verification-instrumentation.body.mjs"]) cpSync(join(prior, file), join(data, file));
  mkdirSync(fixture.fixtureFinishGateDir, { recursive: true });
  mkdirSync(join(data, "tmp"), { recursive: true });
  await fixture.restart();
  const api = await owner(fixture);
  await api("PATCH", `/api/instances/${instanceId}`, { cli: join(data, FAKE_ENGINE_NAME) });
  await api("PATCH", `/api/instances/${instanceId}`, { enabled: true });
  await api("POST", actionPath, { action: "configure", mode: "active" });
  return api;
}

/** `echo`: the bot's reply to each owner line repeats it (fixture engine scripted replies), so the reply written after the forgotten line
 *  holds its words too: the Forget withholds that reply by its position (memory_deny_range), a mark no restore carries. */
const ECHO = (word: string) => `Noted: the ${word} key is in the green tin.`;
it.skipIf(process.platform !== "linux").each([
  { path: "in place", separate: false, echo: false, encrypted: false }, { path: "separate folder", separate: true, echo: false, encrypted: false },
  { path: "in place, the reply repeats the line", separate: false, echo: true, encrypted: false }, { path: "separate folder, the reply repeats the line", separate: true, echo: true, encrypted: false },
  { path: "encrypted backup into a new folder", separate: true, echo: false, encrypted: true },
  { path: "encrypted backup into a new folder, the reply repeats the line", separate: true, echo: true, encrypted: true },
  { path: "Undo after a Forget in the restored folder", separate: false, echo: true, encrypted: false, recovery: "undo" as Recovery },
  { path: "restore while the live deletion ledger is locked", separate: false, echo: false, encrypted: false, recovery: "locked restore" as Recovery },
])(
  "RL-OFF $path: a chat line forgotten after a Desktop backup does not come back to any reader when that backup is restored (core OFF)", async ({ separate, echo, encrypted, recovery = "restore" }: { separate: boolean; echo: boolean; encrypted: boolean; recovery?: Recovery }) => {
    const scratch = mkdtempSync(join(tmpdir(), "restoreline-off-"));
    const replies = echo ? `process.env.FAKE_CLAUDE_REPLIES=${JSON.stringify(JSON.stringify([ECHO(FORGOTTEN), ECHO(KEPT)]))}; process.env.FAKE_CLAUDE_REPLY_STATE=${JSON.stringify(join(scratch, "replies"))};` : "";
    const fixture = await launchMemoryVerificationServer(process.env, undefined, { separateHome: true, instrumentationSource: `process.env.FAKE_CLAUDE_DUMP_EACH_TURN='1'; process.env.MURAGE_MEMCORE='0'; ${replies}` });
    try {
      let api = await owner(fixture);
      await api("POST", actionPath, { action: "configure", mode: "active" });
      const { instances } = await api<{ instances: Array<{ instanceId: string; models: { options: Array<{ id: string }> } }> }>("GET", "/api/instances");
      const engine = instances.find(row => row.instanceId === "verification")!;
      const { bot } = await api<{ bot: Bot }>("POST", "/api/bots", { name: "Keys", modelSelection: { instanceId: engine.instanceId, model: engine.models.options[0]!.id } });
      await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false });
      const lines: Record<string, string> = {};
      for (const word of [FORGOTTEN, KEPT]) {
        await waitForMemoryFixtureWindow();
        await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: LINE(word) });
        await idle(api, bot);
        const page = await api("GET", `/api/threads/${bot.threadId}/messages?limit=50`);
        const row = rowWith(page, LINE(word));
        expect(row, `the owner line ${word} is in the chat`).toBeTruthy();
        lines[word] = row!;
      }
      if (echo) expect(rowWith(await api("GET", `/api/threads/${bot.threadId}/messages?limit=50`), ECHO(FORGOTTEN)), "the bot's reply repeats the line").toBeTruthy();
      const before = await readers(fixture, api, bot, lines);
      const archive = await backup(fixture, scratch, encrypted);
      api = recovery === "undo" ? await restore(fixture, scratch, archive, false, engine.instanceId) : await owner(fixture);
      expect(await api("POST", actionPath, { action: "forget", kind: "source", id: `message:${bot.threadId}:${lines[FORGOTTEN]!}` })).toBeTruthy();
      await new Promise(done => setTimeout(done, 3000)); // a one-line Forget's revocation finishes inline (INLINE_REVOCATION); the rest settles
      const sourceId = `message:${bot.threadId}:${lines[FORGOTTEN]}`;
      const live = await readers(fixture, api, bot, lines);
      const liveMarks = marks(fixture, bot.threadId, sourceId, lines[FORGOTTEN]!);
      if (recovery === "restore") api = await restore(fixture, scratch, archive, separate, engine.instanceId);
      else {
        const data = fixture.info.dataDir;
        await fixture.stop();
        if (recovery === "undo") {
          expect(await installationRecoveryCommand(["rollback", "--data-dir", data])).toMatchObject({ status: "rolled-back" });
        } else {
          const real = sqlite.openSqlite;
          const fault = vi.spyOn(sqlite, "openSqlite").mockImplementation((path, options) => {
            const db = real(path, options);
            if (path === join(data, "messages.db") && options?.readOnly) {
              const prepare = db.prepare.bind(db);
              db.prepare = (sql: string) => {
                if (sql === "SELECT * FROM memory_tombstones") throw Object.assign(new Error("Fixture ledger lock"), { code: "ERR_SQLITE_ERROR", errcode: 5 });
                return prepare(sql);
              };
            }
            return db;
          });
          try {
            await expect(installationRecoveryCommand(["restore", "--data-dir", data, "--archive", archive.archive, "--sha256", archive.sha256]),
              "a locked ledger cannot publish the older backup").rejects.toMatchObject({ code: "RESTORE_PREPARATION_FAILED", path: "messages.db" });
          } finally { fault.mockRestore(); }
        }
        await fixture.restart();
        api = await owner(fixture);
      }
      expect(existsSync(join(fixture.info.dataDir, "memcore.db")), "the restore and start ran with the core off").toBe(false);
      const restoredMarks = marks(fixture, bot.threadId, sourceId, lines[FORGOTTEN]!);
      const restored = await readers(fixture, api, bot, lines);
      console.log(JSON.stringify({ separate, echo, before, live, restored, liveMarks, restoredMarks }));
      // the carried ledger the readers judge the line by after the restore (replay-lineage.ts messageSourceForgotten)
      expect({ tombstone: restoredMarks.tombstone, sourceState: restoredMarks.sourceState }, "the restore carried the line's Forget").toEqual({ tombstone: true, sourceState: "deleted" });
      // the readers the live Forget closed: each must stay closed after the restore; the kept line reaches each reader it reached before
      const closed = Object.keys(live[FORGOTTEN]!).filter(reader => before[FORGOTTEN]![reader] && !live[FORGOTTEN]![reader]);
      expect(closed.length, `the live Forget closed at least one reader: ${JSON.stringify({ before, live })}`).toBeGreaterThan(0);
      expect(Object.fromEntries(closed.map(reader => [reader, restored[FORGOTTEN]![reader]])), "a reader showed the forgotten line again after the restore")
        .toEqual(Object.fromEntries(closed.map(reader => [reader, false])));
      // with no reply repeating it, the live Forget closes every reader but the owner's own chat row (with one, the owner's Memory search
      // still lists that reply's own words, live as after the restore: a source the Forget did not name)
      if (!echo) expect(live[FORGOTTEN], "a reader still showed the line right after the live Forget").toEqual(Object.fromEntries(Object.keys(live[FORGOTTEN]!).map(reader => [reader, reader === "chatNotForgotten" ? live[FORGOTTEN]!.chatNotForgotten : false])));
      expect.soft(restored[KEPT], "the kept line still reaches every reader it reached before").toEqual(before[KEPT]);
    } finally {
      try { await fixture.close(); } finally { await removeTempDir(scratch); }
    }
  }, 300_000);
