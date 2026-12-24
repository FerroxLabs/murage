// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// q1026-forgetroll r7 (owner: q1026-forgetroll; the checkpoint metadata = memory/checkpoint-schema.ts, owner: recall-s1s2k; its downgrade
// consumer and the step back's preflight = installation-memory-downgrade.ts, owner: MurageMain; OPEN NO-OWNER none).
// With the memory core off, a turn's memory leaves checkpoint metadata in messages.db that an older build cannot rebuild, so the step back to
// 1.0.25 (--to 13) must refuse. Before r7 it refused late, after the step had already changed the file, with an uncoded error the owner saw as
// "The recovery operation could not complete". Real server, real route: the owner's line runs a real turn (fake-ask-driver.ts); the recovery
// command (scripts/installation-recovery.ts, as the owner runs it) must refuse with its code and plain line, and leave every schema object in place.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { DOWNGRADE_MEMORY_CHECKPOINTS, MEMORY_CHECKPOINTS_LINE } from "./memory/checkpoint-schema.ts";

const TREE = resolve(dirname(fileURLToPath(import.meta.url)), "..");
let fixture: VerificationServer, headers: Record<string, string>;
const reconnect = async () => { headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string }).secret }; };
const api = async (method: string, path: string, body?: unknown) => {
  const response = await fetch(`${fixture.info.url}${path}`, { method, headers: { "content-type": "application/json", ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const text = await response.text();
  return { status: response.status, body: (text ? JSON.parse(text) : {}) as any };
};
const busy = async (id: string) => (await api("GET", "/api/bots?messages=0")).body.bots.find((bot: any) => bot.id === id)?.busy;
const read = <T>(fn: (db: DatabaseSync) => T): T => { const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true }); try { return fn(db); } finally { db.close(); } };
const heads = () => read(db => db.prepare("SELECT 1 FROM sqlite_schema WHERE name='memory_checkpoint_heads'").get() ? Number((db.prepare("SELECT count(*) n FROM memory_checkpoint_heads").get() as { n: number }).n) : 0);
const schema = () => read(db => db.prepare("SELECT type, name FROM sqlite_schema ORDER BY type, name").all());

describe.skipIf(process.platform === "win32")("memory checkpoints refuse the step back to 1.0.25 with a code and a plain line, before any change", () => {
  beforeAll(async () => {
    fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
      const fs=await import('node:fs');const path=await import('node:path');
      // the memory core off: the turn's memory is kept in messages.db, checkpoint metadata included
      process.env.MURAGE_MEMCORE = '';
      const dataDir=process.env.MURAGE_DATA_DIR;
      const { BUILT_IN_DRIVERS } = await import(${JSON.stringify(pathToFileURL(join(TREE, "server/drivers/builtIn.ts")).href)});
      const { makeAskDriver } = await import(${JSON.stringify(pathToFileURL(join(TREE, "server/testing/fake-ask-driver.ts")).href)});
      BUILT_IN_DRIVERS.push(makeAskDriver());
      const askDir=path.join(dataDir,'ask');fs.mkdirSync(askDir,{recursive:true});
      const file=path.join(dataDir,'config.json');const cfg=JSON.parse(fs.readFileSync(file,'utf8'));
      cfg.instances['src-p']={driver:'fakeAsk',displayName:'Source engine',environment:{FAKE_ASK_DIR:askDir}};
      fs.writeFileSync(file,JSON.stringify(cfg));
    ` });
    mkdirSync(join(fixture.info.dataDir, "ask"), { recursive: true });
    await reconnect();
  }, 120_000);
  afterAll(async () => { await fixture?.close(); });

  it("CKPT STEPBACK: a turn's checkpoint refuses --to 13 with DOWNGRADE_MEMORY_CHECKPOINTS and its line, the file's schema untouched", { timeout: 600_000 }, async () => {
    const created = await api("POST", "/api/bots", { name: "Harbour planner", modelSelection: { instanceId: "src-p", model: "ask-1" } });
    expect(created.status, `setup: ${JSON.stringify(created.body)}`).toBe(201);
    const bot = created.body.bot as { id: string; threadId: string };
    expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
    expect((await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "plan the harbour fair" })).status).toBe(202);
    await expect.poll(() => busy(bot.id), { timeout: 60_000 }).toBe(false);
    await expect.poll(heads, { timeout: 120_000, message: "setup: the turn's memory published its checkpoint" }).toBeGreaterThan(0);
    await fixture.stop();
    expect(existsSync(join(fixture.info.dataDir, "memcore.db")), "setup: the memory core is off").toBe(false);
    const before = schema();
    const run = spawnSync(process.execPath, ["--experimental-strip-types", join(TREE, "scripts/installation-recovery.ts"), "memory-downgrade", "--data-dir", fixture.info.dataDir, "--to", "13"], { cwd: TREE, encoding: "utf8", env: { ...process.env, NODE_ENV: "test" }, timeout: 240_000 });
    const line = run.stderr.trim().split("\n").at(-1) ?? "";
    const reported = (() => { try { return JSON.parse(line) as { error?: string; message?: string }; } catch { return { unparsed: line.slice(-500) }; } })();
    expect({ status: run.status, reported, schemaUntouched: JSON.stringify(schema()) === JSON.stringify(before) }, `CKPT STEPBACK ${run.stdout.slice(-500)}`)
      .toEqual({ status: 1, reported: { ok: false, error: DOWNGRADE_MEMORY_CHECKPOINTS, message: MEMORY_CHECKPOINTS_LINE }, schemaUntouched: true });
    // r8 (MAIN): the line names the way that is left, and that way works on this same home: 1.0.24 reads this memory, and its step back
    // (--to 14, Help > Prepare to reinstall Murage 1.0.24) leaves a home without the memory core as it is, the checkpoints kept
    expect((reported as { message?: string }).message, "CKPT WAYOUT the line names the step back to 1.0.24").toMatch(/To go back, choose Help > Prepare to reinstall Murage 1\.0\.24\.$/);
    const kept = heads();
    const back = spawnSync(process.execPath, ["--experimental-strip-types", join(TREE, "scripts/installation-recovery.ts"), "memory-downgrade", "--data-dir", fixture.info.dataDir, "--to", "14"], { cwd: TREE, encoding: "utf8", env: { ...process.env, NODE_ENV: "test" }, timeout: 240_000 });
    expect({ status: back.status, operation: (() => { try { return JSON.parse(back.stdout.trim().split("\n").at(-1) ?? "").operation; } catch { return back.stderr.slice(-500); } })(), heads: heads() }, "CKPT WAYOUT the step back to 1.0.24 goes through")
      .toEqual({ status: 0, operation: "memory-step-back", heads: kept });
  });
});
