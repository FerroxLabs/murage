// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// SWEEP-1210 SC03: on a fresh install, a bot the first-run Hire adds (POST /api/setup/hire) can be handed work by the Chief. Real
// server over HTTP with the isolated fake Claude CLI: the Chief's own owner turn is held open, and its agents tool's call
// (POST /api/internal/delegate-bot, with that turn's comms capability, as server/drivers/agents-proxy.ts sends it) names the hired
// bot. Owners: fix + witness = q1026-fix-configs1.
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { FAKE_ENGINE_NAME, launchVerificationServer, verificationInstances, type VerificationServer } from "../scripts/control-murage.ts";
import { removeTempDir } from "./testing/cleanup.ts";
import { withTurnSecrets } from "./testing/fixture-dump.ts";
import { turnSecret } from "./turn-credential.ts";

const HOLD = "SC03_HOLD_MARKER";
const gates = mkdtempSync(join(tmpdir(), "sc03-gates-"));
const release = join(gates, "release"), seen = join(gates, "seen");
let fixture: VerificationServer;
let headers: Record<string, string> = {};
const api = async (method: string, path: string, body?: unknown, as: Record<string, string> = headers) => {
  const response = await fetch(fixture.info.url + path, { method, headers: { ...as, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, body: (await response.json().catch(() => ({}))) as any };
};

beforeAll(async () => {
  // a fresh install: no config.json before the first boot (F33 seeds it), then the owner adds the one engine, as W-F33-ROUTES does
  fixture = await launchVerificationServer(process.env, undefined, { freshInstall: true, env: { FAKE_CLAUDE_HOLD_MARKER: HOLD, FAKE_CLAUDE_HOLD_GATE: release, FAKE_CLAUDE_HOLD_SEEN: seen } });
  const config = join(fixture.info.dataDir, "config.json");
  const seeded = JSON.parse(readFileSync(config, "utf8"));
  expect(seeded.automaticNotice, "the first boot ran as a fresh install").toBe("pending");
  writeFileSync(config, JSON.stringify({ ...seeded, instances: verificationInstances(join(fixture.info.dataDir, FAKE_ENGINE_NAME)) }, null, 2));
  await fixture.restart();
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await api("GET", "/api/desktop-secret")).body.secret };
  expect((await api("POST", "/api/memory/action", { action: "configure", mode: "off" })).status).toBe(200);
}, 60_000);
afterAll(async () => {
  try { writeFileSync(release, "go"); await fixture?.close(); }
  finally { await removeTempDir(gates); }
});

it("SC03 fresh install: Hire, then the Chief delegates to the hired bot", async () => {
  const chiefId = (await api("GET", "/api/setup")).body.chiefBotId as string;
  expect(chiefId, "a fresh install seats a Chief").toBeTruthy();
  const hired = await api("POST", "/api/setup/hire", { agents: [{ profileId: "starter-solo-business", key: "draft-partner" }] });
  expect(hired.status, JSON.stringify(hired.body)).toBe(200);
  const toBotId = hired.body.hired[0].botId as string;
  const chief = (await api("GET", "/api/bots?messages=0")).body.bots.find((bot: any) => bot.id === chiefId);
  // the Chief was seeded before the owner added an engine: the owner picks it, as a fresh install's owner does
  const model = (await api("GET", "/api/instances")).body.instances.find((engine: any) => engine.instanceId === "verification").models.options[0].id;
  const picked = await api("PATCH", `/api/bots/${chiefId}`, { modelSelection: { instanceId: "verification", model } });
  expect(picked.status, JSON.stringify(picked.body)).toBe(200);

  // the Chief's own turn, held open so its capability is live
  const sent = await api("POST", `/api/bots/${chiefId}/messages`, { text: `${HOLD} have Draft Partner write the email`, threadId: chief.threadId });
  expect(sent.status, JSON.stringify(sent.body)).toBe(202);
  await expect.poll(() => existsSync(seen), { timeout: 20_000 }).toBe(true);
  const dump = withTurnSecrets(JSON.parse(readFileSync(fixture.fixtureDumpPath, "utf8")));
  const agents = dump.mcpConfig?.mcpServers?.agents;
  expect(agents?.env?.MURAGE_BOT_ID, "the held turn is the Chief's").toBe(chiefId);
  const delegated = await api("POST", "/api/internal/delegate-bot", { fromBotId: chiefId, fromThreadId: agents.env.MURAGE_THREAD_ID, toBotId, message: "Write a short thank-you email." },
    { authorization: `Bearer ${turnSecret("MURAGE_COMMS_TOKEN", agents.env)}` });
  expect(`${delegated.status} ${JSON.stringify(delegated.body)}`).not.toMatch(/BOT_OUT_OF_REACH|isn't in .*'s team/);
  expect(delegated.status, JSON.stringify(delegated.body)).toBeLessThan(300);
}, 90_000);
