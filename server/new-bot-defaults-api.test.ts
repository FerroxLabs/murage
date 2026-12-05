// SPDX-License-Identifier: AGPL-3.0-or-later
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { launchVerificationServer, runControlMurage } from "../scripts/control-murage.ts";

it("defaults owner-created bots and their first tasks to Full access", async () => {
  const fixture = await launchVerificationServer(process.env);
  try {
    const { secret } = await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string };
    const headers = { "content-type": "application/json", "x-murage-surface": "desktop", "x-murage-surface-secret": secret };
    const request = (method: string, path: string, body: object, owner = true) =>
      fetch(`${fixture.info.url}${path}`, {
        method, headers: owner ? headers : { "content-type": "application/json" }, body: JSON.stringify(body),
      });
    const create = async (name: string, owner = true) => {
      const response = await request("POST", "/api/bots", { name }, owner);
      expect(response.status).toBe(201);
      return ((await response.json()) as { bot: Record<string, any> }).bot;
    };
    const automatic = await create("Default assistant");
    expect(automatic).toMatchObject({ autoApprove: true, fullAccess: true });
    expect(automatic.noLimits).not.toBe(true);
    expect(automatic.fullAccessAcknowledgedAt).toBeUndefined();
    expect(automatic.noLimitsAcknowledgedAt).toBeUndefined();
    expect(automatic.tasks[0]).toMatchObject({ autoApprove: true, fullAccess: true, noLimits: false });

    const external = await create("External assistant", false);
    expect(external.tasks[0]).toMatchObject({ autoApprove: false, fullAccess: false });

    expect((await request("PATCH", "/api/config", { newBots: { permissionLevel: "ask" } })).status).toBe(200);
    const ask = await create("Ask assistant");
    expect(ask.tasks[0]).toMatchObject({ autoApprove: false, fullAccess: false });
    const reopened = await fetch(`${fixture.info.url}/api/bots?messages=0`, { headers });
    const { bots } = (await reopened.json()) as { bots: Array<Record<string, any>> };
    expect(bots.find((bot) => bot.id === automatic.id)!.tasks[0]).toMatchObject({
      autoApprove: true, fullAccess: true,
    });
  } finally {
    await fixture.close();
  }
}, 90_000);

it("the effort settings PATCH preserves a new bot's permission default in an isolated server", async () => {
  const fixture = await launchVerificationServer(process.env);
  console.log("new-bot defaults fixture", JSON.stringify(fixture.info));
  try {
    const doctor = await runControlMurage(["doctor", "--url", fixture.info.url]);
    console.log("new-bot defaults doctor", JSON.stringify(doctor));
    const { secret } = await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string };
    const headers = { "content-type": "application/json", "x-murage-surface": "desktop", "x-murage-surface-secret": secret };
    const patch = async (newBots: unknown) => {
      const response = await fetch(`${fixture.info.url}/api/config`, { method: "PATCH", headers, body: JSON.stringify({ newBots }) });
      expect(response.status).toBe(200);
      return await response.json();
    };
    await patch({ permissionLevel: "auto" });
    await patch({ effort: "high" });
    const read = async () => await (await fetch(`${fixture.info.url}/api/config`, { headers })).json() as { newBots: unknown };
    expect((await read()).newBots).toEqual({ permissionLevel: "auto", effort: "high" });
    await patch({ effort: null });
    expect((await read()).newBots).toEqual({ permissionLevel: "auto" });
    expect(JSON.parse(readFileSync(join(fixture.info.dataDir, "config.json"), "utf8")).newBots).toEqual({ permissionLevel: "auto" });
  } finally { await fixture.close(); }
}, 90_000);
