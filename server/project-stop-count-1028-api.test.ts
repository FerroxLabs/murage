// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Stop all on a project says how many turns it stopped and how many it could not confirm.
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { expect, it } from "vitest";
import { api, fixture, newBot, registerTurnTruthFixture, room, started } from "./testing/turn-truth-1028.ts";

const unsure = () => join(fixture.info.dataDir, "stop-unconfirmed");
registerTurnTruthFixture(`
    // an engine that stops but cannot say so (the cloud computer always answers this): on while the file is there
    const fs=await import('node:fs'); const path=await import('node:path');
    const {BUILT_IN_DRIVERS}=await import(${JSON.stringify(pathToFileURL(join(process.cwd(), "server/drivers/builtIn.ts")).href)});
    const driver=BUILT_IN_DRIVERS.find(entry=>entry.driverKind==='claudeAgent');
    const create=driver.create.bind(driver);
    driver.create=async input=>{
      const instance=await create(input), interrupt=instance.adapter.interruptTurn.bind(instance.adapter), closed=instance.adapter.awaitTurnTeardown.bind(instance.adapter);
      // Such an engine has no close receipt for the turn either (boxagent.ts has none): the Stop asks for it before it counts.
      instance.adapter.awaitTurnTeardown=async(...args)=>fs.existsSync(path.join(process.env.MURAGE_DATA_DIR,'stop-unconfirmed'))?{closeConfirmed:false,reason:'stop-failed'}:closed(...args);
      instance.adapter.interruptTurn=async(...args)=>{
        const answer=await interrupt(...args);
        return fs.existsSync(path.join(process.env.MURAGE_DATA_DIR,'stop-unconfirmed'))?{closeConfirmed:false,reason:'stop-failed'}:answer;
      };
      return instance;
    };
`);

it("Stop all counts only the turns whose stop the engine confirmed, and says how many it could not confirm", async () => {
  const run = async (name: string) => {
    const bot = await newBot(name), project = await room(`${name} project`, bot.id, true);
    expect((await api("POST", `/api/groups/${project.id}/messages`, { text: `__fixture_hold_authority__ ${name} work` })).status).toBe(202);
    await started(`${name} work`);
    return api("POST", `/api/groups/${project.id}/project/control/stop`, {});
  };
  const sure = await run("Certain");
  expect(sure).toMatchObject({ status: 200, body: { stopped: { turns: 1, unconfirmed: 0 } } });
  writeFileSync(unsure(), "");
  try {
    const open = await run("Unsure");
    expect(open).toMatchObject({ status: 200, body: { stopped: { turns: 0, unconfirmed: 1 } } });
  } finally { if (existsSync(unsure())) rmSync(unsure()); }
}, 120_000);

it("a project stays open while an engine did not confirm its stop, and closes on the next press", async () => {
  const bot = await newBot("Closer"), project = await room("Closer project", bot.id, true);
  const state = async () => (await api("GET", `/api/groups/${project.id}/project`)).body;
  expect((await api("POST", `/api/groups/${project.id}/messages`, { text: "__fixture_hold_authority__ closer work" })).status).toBe(202);
  await started("closer work");
  writeFileSync(unsure(), "");
  try { expect((await api("POST", `/api/groups/${project.id}/project/close`, {})).status).toBe(500); }
  finally { if (existsSync(unsure())) rmSync(unsure()); }
  expect((await state()).settings.closedAt).toBeNull();
  await expect.poll(async () => (await api("POST", `/api/groups/${project.id}/project/close`, {})).status, { timeout: 30_000 }).toBe(200);
  expect((await state()).settings.closedAt).toEqual(expect.any(Number));
}, 120_000);
