// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// Owners: this witness = written by q1026-forgetnote, handed to the ONE restore-carry build (cl-restorecombo design, ADDENDUM 1), which owns the
// restore carry model and the fix (MAIN-RULING :33146); the bot-tool Forget = memory/routes.ts, the restore replay = memory/restore.ts; rulings
// = MAIN; OPEN NO-OWNER none.
// RESTORECOMBO BUILD WITNESS, NOT IN THE CI TIERS (own config vitest.restorecombo.config.ts). RED on 008c1b18fc and on the q1026-forgetnote
// tip: the restore-carry build makes it GREEN and lists it in ci/gate-tests.txt.
// A1 (ASTRA after r6): a bot's longer notebook line holding a memory's sentence is EDITED between the backup and the bot's own Forget of that
// memory. The live Forget takes the edited line out (the sentence pass), and the restore must not bring back the backup's older wording of it.
// Synthetic words, loopback only, a booted server and an owner turn's memory_forget {id} (POST /api/internal/memory/forget).
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../../scripts/control-murage.ts";
import { raiseLevel } from "../../server/testing/raise-level.ts";

type Bot = { id: string; threadId: string };
let fixture: VerificationServer, headers: Record<string, string>;
const api = async (method: string, path: string, body?: unknown) => {
  const response = await fetch(fixture.info.url + path, { method, headers: { ...headers, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, body: await response.json().catch(() => null) as any };
};
const secret = async () => { headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string }).secret }; };
const dataFile = (name: string) => join(fixture.info.dataDir, name);
const results = (): Array<{ status: number; result: any }> =>
  existsSync(dataFile("rc-a1-results.jsonl")) ? readFileSync(dataFile("rc-a1-results.jsonl"), "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line)) : [];
const bot = async (name: string): Promise<Bot> => {
  const created = await api("POST", "/api/bots", { name, modelSelection: { instanceId: "rca1", model: "late-1" } });
  expect(created.status).toBe(201);
  expect((await raiseLevel(api, created.body.bot.id, { fullAccess: true, acknowledgeFullAccess: true })).status).toBe(200);
  return created.body.bot;
};
const idleBot = (b: Bot) => expect.poll(async () => (await api("GET", "/api/bots")).body.bots.find((entry: any) => entry.id === b.id)?.busy === true, { timeout: 30_000 }).toBe(false);
/** The owner types `line` in the bot's own chat; that turn's engine makes one memory call with the turn's own memory credential. */
const answer = async (b: Bot, line: string, path: string, body: Record<string, unknown>) => {
  const before = results().length;
  writeFileSync(dataFile("rc-a1-order.json"), JSON.stringify({ steps: [{ path, body }] }));
  expect((await api("POST", `/api/bots/${b.id}/messages`, { threadId: b.threadId, text: line })).status).toBe(202);
  await expect.poll(() => results().length, { timeout: 60_000 }).toBe(before + 1);
  await idleBot(b);
  return results()[before]!;
};
const notebookFile = (b: Bot) => join(fixture.info.dataDir, "workspaces", b.id, "MEMORY.md");

describe.skipIf(process.platform === "win32")("restorecombo A1: a bot's own Forget after the backup keeps an edited longer line out of that bot's restored notebook", () => {
  beforeAll(async () => {
    const anchor = 'emit({ type: "item.completed", itemType: "assistant_text", origin: "engine", text: "Hello from late", threadId: turn.threadId, turnId });';
    // an ordered turn makes its memory calls and records what the door answered (forgetheadings-doors-1026-api.test.ts pattern)
    const replacement = `{
      const orderFile = rcPath.join(process.env.MURAGE_DATA_DIR, 'rc-a1-order.json');
      if (rcFs.existsSync(orderFile)) {
        const order = JSON.parse(rcFs.readFileSync(orderFile, 'utf8')); rcFs.rmSync(orderFile);
        void (async () => {
          const env = turn.integrations?.memory?.env;
          if (!env) throw Error('fixture memory mount missing');
          for (const step of order.steps) {
            const response = await fetch(new URL(step.path, env.MURAGE_HARNESS_URL), { method: 'POST', headers: {'content-type':'application/json', authorization:'Bearer ' + rcSecret('MURAGE_MEMORY_TOKEN', env)}, body: JSON.stringify(step.body) });
            const text = await response.text(); let result; try { result = JSON.parse(text); } catch { result = { text }; }
            rcFs.appendFileSync(rcPath.join(process.env.MURAGE_DATA_DIR, 'rc-a1-results.jsonl'), JSON.stringify({status: response.status, result}) + '\\n');
          }
        })().catch(error => rcFs.appendFileSync(rcPath.join(process.env.MURAGE_DATA_DIR, 'rc-a1-results.jsonl'), JSON.stringify({status: -1, result: {error: String(error)}}) + '\\n')).finally(() => {
          emit({type:'item.completed',itemType:'assistant_text',origin:'engine',text:'memory call sent',threadId:turn.threadId,turnId});
          active.delete(turn.threadId);
          emit({type:'turn.completed',ok:true,threadId:turn.threadId,turnId});
        });
        return;
      }
    }
    ${anchor}`;
    fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
      const fs = await import('node:fs'); const path = await import('node:path');
      const patch = (url, pairs) => { let source = fs.readFileSync(new URL(url),'utf8'); for (const [at, add] of pairs) { if (source.split(at).length !== 2) throw Error('rc-a1 fixture anchor changed: ' + at.slice(0, 60)); source = source.replace(at, at + add); } return {format:'module-typescript',shortCircuit:true,source}; };
      const {registerHooks} = await import('node:module');
      registerHooks({load(url, context, next) {
        // the fake engine stands in for an engine whose tool items Murage sees in full (forgettool-1024-api.test.ts): its turns are not outside-marked
        if (url.endsWith('/email/external-marks.ts')) return patch(url, [['export function engineSeenInFull(driverKind: string | undefined): boolean { return ', "driverKind === 'fakeLateTerminal' || "]]);
        if (!url.endsWith('/fake-late-terminal-driver.ts')) return next(url,context);
        let source = "import * as rcFs from 'node:fs'; import * as rcPath from 'node:path'; import {turnSecret as rcSecret} from '../turn-credential.ts';\\n" + fs.readFileSync(new URL(url),'utf8');
        if (!source.includes(${JSON.stringify(anchor)})) throw Error('fake engine fixture anchor changed');
        return {format:'module-typescript',shortCircuit:true,source:source.replaceAll(${JSON.stringify(anchor)},${JSON.stringify(replacement)})};
      }});
      const {BUILT_IN_DRIVERS} = await import(${JSON.stringify(new URL("../../server/drivers/builtIn.ts", import.meta.url).href)});
      const {makeLateTerminalDriver} = await import(${JSON.stringify(new URL("../../server/testing/fake-late-terminal-driver.ts", import.meta.url).href)});
      BUILT_IN_DRIVERS.push(makeLateTerminalDriver());
      const file = path.join(process.env.MURAGE_DATA_DIR,'config.json');
      const cfg = JSON.parse(fs.readFileSync(file,'utf8'));
      cfg.instances.rca1 = {driver:'fakeLateTerminal',environment:{FAKE_LATE_MEMORY_MCP:'1',FAKE_LATE_STOP_PROOF:'1'}};
      fs.writeFileSync(file,JSON.stringify(cfg));
    ` });
    await secret();
  }, 120_000);
  afterAll(async () => { await fixture?.close(); });

  it("A1 a longer line edited between the backup and the bot's Forget stays out of that bot's notebook after the restore", { timeout: 240_000 }, async () => {
    const first = await bot("Restore edited fixture"), second = await bot("Restore edited other fixture");
    const sentence = "The garden gate is painted blue.", older = "Note: The garden gate is painted blue.", edited = "Note: The garden gate is painted blue, since May.", kept = "The hedge is trimmed in June.";
    for (const b of [first, second]) {
      mkdirSync(join(fixture.info.dataDir, "workspaces", b.id, "memory"), { recursive: true });
      writeFileSync(notebookFile(b), `# Memory\n\n${older}\n${kept}\n`);
    }
    const saved = await answer(first, sentence, "/api/internal/memory/save", { text: sentence, evidence: [{ quote: sentence }], idempotencyKey: "fixture-restore-edited" });
    expect({ status: saved.status, state: saved.result?.state }).toEqual({ status: 200, state: "active" });
    const { writeInstallationArchive } = await import("../../server/installation-archive.ts");
    const { restoreInstallation, rollbackInstallationRestore } = await import("../../server/installation-restore.ts");
    const { removeTempDirSync } = await import("../../server/testing/cleanup.ts");
    const dir = fixture.info.dataDir, scratch = mkdtempSync(`${dir}-restore-edited-`);
    try {
      await fixture.stop();
      const backup = await writeInstallationArchive(dir, join(scratch, "backup.zip"));
      await fixture.restart(); await secret();
      // the bot edits its longer line after the backup, then the owner's turn has it forget the memory
      writeFileSync(notebookFile(first), readFileSync(notebookFile(first), "utf8").replace(older, edited));
      const tool = await answer(first, "Please forget the selected memory.", "/api/internal/memory/forget", { id: saved.result.candidateId, version: 1 });
      expect(tool.status).toBe(200);
      expect(tool.result).toMatchObject({ record: { id: saved.result.candidateId, version: 1 }, stored: true, done: false, forgotten: false, pending: expect.arrayContaining(["engine-sessions"]) });
      expect(JSON.stringify(tool.result)).not.toContain(sentence.slice(0, -1));
      expect(readFileSync(notebookFile(first), "utf8"), "setup: the live Forget took the edited line").not.toContain(sentence.slice(0, -1));
      await fixture.stop();
      await restoreInstallation(dir, backup.path, backup.sha256);
      try {
        const one = readFileSync(notebookFile(first), "utf8"), two = readFileSync(notebookFile(second), "utf8");
        // the asking bot holds no wording of the sentence; the other bot keeps its line; the unrelated line stays
        expect([one.includes(sentence.slice(0, -1)), one.includes(kept), two.includes(older), two.includes(kept)]).toEqual([false, true, true, true]);
      } finally {
        rollbackInstallationRestore(dir);
        await fixture.restart(); await secret();
      }
    } finally { removeTempDirSync(scratch); }
  });
});
