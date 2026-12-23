// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// Linux CI only. The runner launches its own temporary HOME/data and fake engine.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { LEDGER_REFUSAL_LINE } from "./ledger-refusal-line.ts";
import { turnSecret } from "./turn-credential.ts";
import { withTurnSecrets } from "./testing/fixture-dump.ts";

describe.skipIf(process.platform !== "linux")("venue reader through an isolated server", () => {
  let fixture: VerificationServer, headers: Record<string, string>, model: string;
  async function api(method: string, path: string, body?: unknown) {
    const response = await fetch(new URL(path, fixture.info.url), { method, headers: { "content-type": "application/json", ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const value = await response.json() as any;
    expect(response.status, `${method} ${path}: ${JSON.stringify(value)}`).toBeLessThan(300);
    return value;
  }
  const idle = async () => {
    const state = await api("GET", "/api/bots?messages=0");
    return !state.bots.some((bot: any) => bot.busy) && !state.groups.some((group: any) => group.busyBotId || group.working);
  };
  const dump = () => { try { return existsSync(fixture.fixtureDumpPath) ? JSON.parse(readFileSync(fixture.fixtureDumpPath, "utf8")) : null; } catch { return null; } };
  beforeAll(async () => {
    fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: "process.env.FAKE_CLAUDE_DUMP_EACH_TURN='1';" });
    headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await (await fetch(new URL("/api/desktop-secret", fixture.info.url))).json() as { secret: string }).secret };
    model = (await api("GET", "/api/instances")).instances.find((engine: any) => engine.instanceId === "verification").models.options[0].id;
  }, 30000);
  afterAll(async () => { await fixture?.close(); });

  it("T16/T31 dispatch mounts the reader, the route reads, and revoked and unknown claims get their exact refusal", async () => {
    const bot = (await api("POST", "/api/bots", { name: "Venue reader", modelSelection: { instanceId: "verification", model } })).bot;
    await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false });
    const group = (await api("POST", "/api/groups", { name: "Fixture channel", memberIds: [bot.id],
      setup: { bulletin: "Fixture notes.", defaultResponder: { kind: "member", botId: bot.id } } })).group;
    await api("POST", `/api/groups/${group.id}/messages`, { text: "VENUE_FIXTURE_LINE" });
    await expect.poll(() => JSON.stringify(dump()?.prompt).includes("VENUE_FIXTURE_LINE"), { timeout: 20000 }).toBe(true);
    await expect.poll(idle, { timeout: 20000 }).toBe(true);
    await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "VENUE_DIRECT_HOLD\n__fixture_hold_authority__" });
    await expect.poll(() => JSON.stringify(dump()?.prompt).includes("VENUE_DIRECT_HOLD"), { timeout: 20000 }).toBe(true);
    const held = withTurnSecrets(dump());
    // the direct owner turn carries the Where I belong block naming this channel (part 1, end to end)
    expect(JSON.stringify(held.prompt)).toContain("<where-i-belong>");
    expect(JSON.stringify(held.prompt)).toMatch(/- Channel \\*"Fixture channel\\*": /);
    let token = "";
    const post = async (bearer: string, body: unknown) => {
      const response = await fetch(new URL("/api/internal/venue/read-messages", fixture.info.url), {
        method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${bearer}` }, body: JSON.stringify(body),
      });
      const bodyText = await response.text();
      const json = response.headers.get("content-type")?.startsWith("application/json");
      return { status: response.status, body: json ? JSON.parse(bodyText) as any : bodyText };
    };
    try {
      const env = held.mcpConfig?.mcpServers?.agents?.env;
      expect(env?.MURAGE_VENUE_READ).toBe("1"); expect(env?.MURAGE_PROJECT_ROLE).toBeUndefined();
      token = turnSecret("MURAGE_COMMS_TOKEN", env!);
      const first = await post(token, { venueId: group.id });
      expect(first.status, JSON.stringify(first.body)).toBe(200);
      expect(first.body.threadId).toBe(group.threadId);
      expect(first.body.messages.some((line: { text: string }) => line.text.includes("VENUE_FIXTURE_LINE"))).toBe(true);
      const foreign = await post(token, { venueId: group.id, venueThreadId: bot.threadId });
      expect(foreign).toEqual({ status: 403, body: { error: "That conversation is not available from here." } });
      // 7C P3 gives unknown credentials the uniform denial; a known retired claim still receives 401.
      expect(await post("0".repeat(48), { venueId: group.id })).toEqual({ status: 409, body: LEDGER_REFUSAL_LINE });
    } finally {
      writeFileSync(join(fixture.fixtureFinishGateDir, String(held.pid)), "");
      await expect.poll(idle, { timeout: 20000 }).toBe(true);
    }
    expect(await post(token, { venueId: group.id })).toEqual({ status: 401, body: { error: "internal turn owner is unavailable" } });
  }, 90000);
});
