// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// q1025-forgetblank r9 (owner: q1025-forgetblank; ruling MAIN :17330 (1); consumers: server/memory/forgetblank-record-1025.test.ts,
// forgetblank-restore-1025.test.ts). The owner's Forget as the Memory screen sends it: POST
// /api/memory/action with the desktop's headers on the real server (node server/index.ts, strict-fs.ts startServer) booted on the test's
// data folder, and the server's own revocation runner, until no job owes a phase the words are in. Nothing here changes what the server does.
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { DATA_DIR } from "../config.ts";
import { REVOCATION_JOB_SUBJECT } from "../memory/memory-revocation.ts";
import { freePortBlock } from "./ports.ts";
import { desktopHeaders, healthOk, sleep, startServer, waitExited, type Run } from "./strict-fs.ts";

export interface ForgetRoster { bots: ReadonlyArray<{ id: string; threadId: string; tasks?: ReadonlyArray<{ threadId: string; title: string; createdAt: number }>; modelSelection?: { instanceId: string; model: string } }> }
export type Answer = { status: number; body: Record<string, unknown> };
export type Action = (body: Record<string, unknown>) => Promise<Answer>;
/** Any other request of the desktop to the booted server (method, path), answered with its status and body. */
export type Call = (method: string, path: string) => Promise<{ status: number; text: string }>;

/** Revocation jobs still owing a phase other than learning (it waits on the background budget at a start, and the words are not its). */
export const owingJobs = (db: DatabaseSync) => db.prepare("SELECT intent FROM memory_scope_bindings WHERE subject_type='system' AND subject_id=?").all(REVOCATION_JOB_SUBJECT)
  .map(row => String(row.intent)).filter(intent => ((JSON.parse(intent) as { phases?: string[] }).phases ?? []).some(phase => phase !== "learning" && phase !== "done"));

/** Waits (120 s cap) until the server's runner owes no job phase, or the server is gone. Not an assertion: the caller's checks follow. */
export async function runnerSettled(run: Run, dataDir = DATA_DIR): Promise<void> {
  const look = new DatabaseSync(join(dataDir, "messages.db"), { readOnly: true });
  try {
    for (const deadline = Date.now() + 120_000; owingJobs(look).length && run.exited() === undefined && Date.now() < deadline;) await sleep(100);
  } finally { look.close(); }
}

/** Boots the real server on the given data directory (the database must be closed; bots.json from the roster) and hands `use` a caller of POST
 * /api/memory/action; the server is stopped (SIGTERM) before this returns, unless it already died. */
export async function onServer<T>(roster: ForgetRoster, use: (action: Action, run: Run, call: Call) => Promise<T>, env: Record<string, string> = {}, dataDir = DATA_DIR, portFrom = 19_941): Promise<T> {
  writeFileSync(join(dataDir, "config.json"), JSON.stringify({ instances: {} }));
  writeFileSync(join(dataDir, "bots.json"), JSON.stringify(roster.bots.map(bot => ({ ...bot, name: `Fixture bot ${bot.id}`, tasks: bot.tasks ?? [] }))));
  const port = await freePortBlock([0, 1], portFrom, 200), run = startServer(dirname(dataDir), port, { MURAGE_DATA_DIR: dataDir, ...env });
  try {
    if (!await healthOk(port, run, 150_000)) throw new Error(`the server did not start:\n${run.out().slice(-4000)}`);
    const headers = await desktopHeaders(port);
    return await use(async body => {
      const response = await fetch(`http://127.0.0.1:${port}/api/memory/action`, { method: "POST", headers, body: JSON.stringify(body) });
      return { status: response.status, body: await response.json() as Record<string, unknown> };
    }, run, async (method, path) => { const response = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers }); return { status: response.status, text: await response.text() }; });
  } finally {
    if (run.exited() === undefined) run.child.kill("SIGTERM");
    if (!await waitExited(run)) throw new Error(`the server did not stop:\n${run.out().slice(-4000)}`);
  }
}

/** The owner's Forget through the booted server, then its runner until settled; the answer must be 200 (a precondition, not the witness). */
export async function forgetOnServer(roster: ForgetRoster, ...forgets: Array<Record<string, unknown>>): Promise<void> {
  await onServer(roster, async (action, run) => {
    for (const body of forgets) {
      const answer = await action({ action: "forget", ...body });
      if (answer.status !== 200) throw new Error(`Forget ${JSON.stringify(body)} answered ${answer.status} ${JSON.stringify(answer.body)}`);
    }
    await runnerSettled(run);
  });
}
