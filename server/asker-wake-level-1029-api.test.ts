// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The turn a teammate's answer wakes goes on as the turn that handed the task over: the owner's own work, at the bot's level. Real server and
// routes (delegate-bot, the wake, the permission prompt); only the model is a fake. The woken turn asks about one plain shell command, and
// GET /api/decisions says whether the owner got a card.
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { withTurnSecrets } from "./testing/fixture-dump.ts";
import { raiseLevel } from "./testing/raise-level.ts";

const HOLD = "__fixture_hold_authority__";
let fixture: VerificationServer, desktop: Record<string, string>, model: string;
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const api = async (method: string, path: string, body?: unknown, headers = desktop) => {
  const res = await fetch(fixture.info.url + path, { method, headers: { ...headers, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, body: await res.json().catch(() => null) as any };
};
const ok = async (method: string, path: string, body?: unknown, headers = desktop) => {
  const answer = await api(method, path, body, headers);
  if (answer.status >= 300) throw new Error(`setup: ${method} ${path} answered ${answer.status} ${JSON.stringify(answer.body)}`);
  return answer.body;
};
type Turn = { pid: number; mcpConfig?: { mcpServers?: Record<string, { env?: Record<string, string> }> } };
const turnFor = async (tag: string): Promise<Turn> => {
  for (const started = Date.now(); Date.now() - started < 40_000; await sleep(100)) {
    const lines = existsSync(fixture.fixtureDumpLogPath) ? readFileSync(fixture.fixtureDumpLogPath, "utf8").split("\n").slice(0, -1) : [];
    const line = lines.findLast(row => row.includes(tag));
    if (line) return withTurnSecrets(JSON.parse(line) as Turn);
  }
  throw new Error(`setup: no turn for ${tag}`);
};
const finish = (turn: Turn) => writeFileSync(join(fixture.fixtureFinishGateDir, String(turn.pid)), "finish");
const newBot = async (name: string) => (await ok("POST", "/api/bots", { name, modelSelection: { instanceId: "verification", model } })).bot as { id: string; threadId: string };

beforeAll(async () => {
  fixture = await launchVerificationServer(process.env, undefined, { dumpLog: true, instrumentationSource: `
    const fs = await import('node:fs'); const path = await import('node:path');
    process.env.FAKE_CLAUDE_DUMP_EACH_TURN = '1'; process.env.FAKE_CLAUDE_PERM_ANY_LINE = '1'; process.env.FAKE_CLAUDE_PERM_TOOL = 'Bash';
    process.env.FAKE_CLAUDE_PERM_INPUT = JSON.stringify({ command: 'cp ./app/a ./app/b' });
    const { registerHooks } = await import('node:module');
    registerHooks({ load(url, context, next) {
      const edit = (from, to) => {
        const source = fs.readFileSync(new URL(url), 'utf8');
        if (!source.includes(from)) throw new Error('fixture anchor changed: ' + from);
        return { format: 'module-typescript', shortCircuit: true, source: source.replace(from, () => to) };
      };
      if (url.endsWith('/asker-wake.ts')) return edit('for what they just answered.]",', 'for what they just answered.] __fixture_permission_tool__",');
      // another process holds the file for 80 ms at the moment the hand-over keeps whose turn it was (once, when asked for)
      if (url.endsWith('/decision/records.ts')) return edit("const waitMs=Number(db.prepare('PRAGMA busy_timeout').get()!.timeout);",
        "const mark = process.env.MURAGE_DATA_DIR + '/hold-file', nodeFs = process.getBuiltinModule('node:fs'); if (key.includes('asker-wake') && nodeFs.existsSync(mark)) { nodeFs.renameSync(mark, mark + '-done');" +
        " process.getBuiltinModule('node:child_process').spawn(process.execPath, ['-e', 'const db = new (require(\\"node:sqlite\\").DatabaseSync)(process.argv[1]); db.exec(\\"BEGIN IMMEDIATE\\"); require(\\"node:fs\\").writeFileSync(process.argv[2], \\"\\"); setTimeout(() => { db.exec(\\"ROLLBACK\\"); }, 80);', process.env.MURAGE_DATA_DIR + '/messages.db', mark + '-held'], { stdio: 'ignore' });" +
        " const until = Date.now() + 3000; while (!nodeFs.existsSync(mark + '-held')) { if (Date.now() >= until) throw Error('fixture lock did not start'); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5); } }" +
        "const waitMs=Number(db.prepare('PRAGMA busy_timeout').get()!.timeout);");
      return next(url, context);
    } });
  ` });
  const secret = (await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string }).secret;
  desktop = { "x-murage-surface": "desktop", "x-murage-surface-secret": secret };
  model = (await ok("GET", "/api/instances")).instances.find((row: any) => row.instanceId === "verification").models.options[0].id;
}, 120_000);
afterAll(async () => { await fixture?.close(); });

describe.skipIf(process.platform === "win32")("the level of the turn a teammate's answer wakes", () => {
  it.each([["full", "", "auto-approved"], ["full", "the file busy during the hand-over", "auto-approved"], ["ask", "the file busy during the hand-over", "card-shown"]])("a bot on %s goes on at its level (%s)", async (level, held, decision) => {
    const lead = await newBot(`Lead ${level}`), mate = await newBot("Mate"), tag = `${level}_${held ? "HELD" : "FREE"}`;
    if (level === "full") expect((await raiseLevel(api, lead.id, { autoApprove: true, fullAccess: true, acknowledgeFullAccess: true, acknowledgeLocalAuto: true, approvePeerComms: true })).status).toBe(200);
    else await ok("PATCH", `/api/bots/${lead.id}`, { autoApprove: false, fullAccess: false, approvePeerComms: false });
    await ok("POST", `/api/bots/${lead.id}/messages`, { threadId: lead.threadId, text: `${HOLD} LEAD_${tag}` });
    const asking = await turnFor(`LEAD_${tag}`);
    const env = Object.values(asking.mcpConfig?.mcpServers ?? {}).map(server => server.env).find(row => row?.MURAGE_COMMS_TOKEN)!;
    const mark = join(fixture.info.dataDir, "hold-file");
    if (held) writeFileSync(mark, "");
    await ok("POST", "/api/internal/delegate-bot", { fromBotId: lead.id, fromThreadId: lead.threadId, toBotId: mate.id, message: `${HOLD} MATE_${tag}` }, { authorization: `Bearer ${env.MURAGE_COMMS_TOKEN}` });
    if (held) { expect(existsSync(`${mark}-held`), "SETUP the file was busy").toBe(true); rmSync(`${mark}-held`); }
    finish(asking);
    finish(await turnFor(`MATE_${tag}`));
    await expect.poll(async () => (await ok("GET", "/api/decisions?limit=200")).decisions.find((row: any) => row.botId === lead.id && row.tool === "Bash")?.decision, { timeout: 40_000 }).toBe(decision);
  }, 120_000);
});
