// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// Linux CI only. SR17 (SWEEP-1210) on a booted server (MAIN-RULING :22200 term 3): the data folder holds a Signal Keep both whose control
// record cannot be read, so the boot replay fails and index.ts holds the Signal recovery the real way (its replay catch sets
// signalAuthorityReplayHeld). Base closed routine dispatch for every routine while that hold stood, and because the run limits are checked
// after that gate (routines.ts tickBody), they stopped too. Every step goes through the server's own HTTP routes; the bot engine is the
// verification fake CLI, held running ('hang') so the run limit is what stops it.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";

/** Before index.ts runs: a Signal park control record cut off mid-write (recovery-quarantine/signal-park-control/control.json). */
const HELD = `
  const fs=await import('node:fs');const path=await import('node:path');
  const dir=path.join(process.env.MURAGE_DATA_DIR,'recovery-quarantine','signal-park-control');
  fs.mkdirSync(dir,{recursive:true,mode:0o700});fs.writeFileSync(path.join(dir,'control.json'),'{"version":1,"replacements":[',{mode:0o600});
  process.env.FAKE_CLAUDE_MODE='hang';
`;

describe.skipIf(process.platform !== "linux")("SR17 on a booted server: a held Signal recovery", () => {
  let fixture: VerificationServer;
  let headers: Record<string, string>;
  beforeAll(async () => {
    fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: HELD });
    headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await (await fetch(new URL("/api/desktop-secret", fixture.info.url))).json() as { secret: string }).secret };
  }, 60000);
  afterAll(async () => { await fixture?.close(); });
  const call = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(new URL(path, fixture.info.url), { method, headers: { "content-type": "application/json", ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: response.status, body: await response.json().catch(() => null) as any };
  };
  const runsOf = async (routineId: string) => ((await call("GET", "/api/routines")).body.runs as Array<{ routineId: string; status: string; error?: string }>).filter(run => run.routineId === routineId);

  it("a scheduled routine still runs and a run limit still stops a long run", async () => {
    // The hold is set by index.ts's boot replay catch, which runs whether or not the Signal routes are on (they need the G0 runtime pin,
    // index.ts signalEnabled), so no route reports it here: the base run (dispatch closed while held) and mutant SR17B-ALL (every run held
    // while the flag is set) prove it stands.
    const instances = (await call("GET", "/api/instances")).body;
    const model = instances.instances.find((engine: any) => engine.instanceId === "verification").models.options[0].id;
    const bot = (await call("POST", "/api/bots", { name: "Routine fixture", modelSelection: { instanceId: "verification", model } })).body.bot as { id: string };
    // a long run with the shortest run limit, started at once
    const long = await call("POST", "/api/routines", { botId: bot.id, name: "Long", prompt: "Work", timeoutMinutes: 5, schedule: { type: "once", at: Date.now() + 86_400_000 } });
    expect(long.status, JSON.stringify(long.body)).toBe(201);
    expect((await call("POST", `/api/routines/${long.body.routine.id}/run`)).status).toBe(201);
    // a routine scheduled a few seconds from now
    const daily = await call("POST", "/api/routines", { botId: bot.id, name: "Daily", prompt: "Brief", schedule: { type: "once", at: Date.now() + 5_000 } });
    expect(daily.status, JSON.stringify(daily.body)).toBe(201);
    // the scheduled routine starts on its own (base: it stays queued or never gets a run while Signal is held)
    await expect.poll(async () => (await runsOf(daily.body.routine.id)).map(run => run.status), { timeout: 60_000, interval: 1000 }).toContainEqual(expect.stringMatching(/^(running|completed)$/));
    // the run limit stops the long run (base: no limit is checked while Signal is held)
    await expect.poll(async () => (await runsOf(long.body.routine.id))[0]?.error ?? "", { timeout: 400_000, interval: 5000 }).toMatch(/5-minute run limit/);
  }, 480_000);
});
