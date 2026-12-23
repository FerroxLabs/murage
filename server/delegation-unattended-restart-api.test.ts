// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// A handoff queued by an unattended webhook turn
// keeps that mark when Murage restarts before it runs (audit round 5, Kimi
// M1). The unattended mark lived only in this process, so the boot drain ran
// the peer's turn as if the owner were present, and Full access then skipped
// the owner's cards for it. Observed through the peer-contact card: a peer on
// Full access that asks for review of its handoffs still asks when the turn
// it runs in came from a queued unattended handoff.
//
// Since a5058e5e42 (2026-11-15, in every release from 1.0.20) a turn started
// by words nobody proved the owner sent mounts no agents tools at all
// (server/index.ts, the agents mount needs directOwnerAudience), so it cannot
// queue a handoff for a restart to carry: the old row's first delegate-bot
// call had no bearer and got the uniform refusal before any restart
// (q1026-green8 r3). Row MOUNT pins that door. Webhook and channel turns
// still mark their thread unattended and still mount agents (the owner's
// automation keeps everything), so row RESTART starts the asker from a real
// webhook delivery and checks the mark survives the restart there.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { withTurnSecrets } from "./testing/fixture-dump.ts";
import { raiseLevel } from "./testing/raise-level.ts";

let fixture: VerificationServer, desktop: Record<string, string>;

const post = async (path: string, body: unknown, headers: Record<string, string> = desktop, method = "POST") => {
  const response = await fetch(`${fixture.info.url}${path}`, { method, headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  return { status: response.status, body: await response.json() as any };
};
const signIn = async () => {
  const secret = (await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string }).secret;
  desktop = { "x-murage-surface": "desktop", "x-murage-surface-secret": secret };
};
const newBot = async (name: string) => (await post("/api/bots", { name })).body.bot as { id: string; threadId: string };
const turnFor = async (tag: string) => {
  for (const started = Date.now(); Date.now() - started < 30000; await new Promise(resolve => setTimeout(resolve, 100))) {
    try { const text = readFileSync(fixture.fixtureDumpPath, "utf8"); if (text.includes(tag)) return withTurnSecrets(JSON.parse(text)) as { pid: number; mcpConfig?: { mcpServers?: Record<string, { env?: Record<string, string> }> } }; } catch { /* not yet */ }
  }
  throw new Error(`no turn for ${tag}`);
};
const tokenOf = (turn: Awaited<ReturnType<typeof turnFor>>) => Object.values(turn.mcpConfig?.mcpServers ?? {}).map(server => server.env?.MURAGE_COMMS_TOKEN).find(Boolean);

describe.skipIf(process.platform === "win32")("a queued unattended handoff across a restart", () => {
  beforeAll(async () => {
    fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: "process.env.FAKE_CLAUDE_MODE='hang';" });
    await signIn();
  }, 60000);
  afterAll(async () => { await fixture?.close(); });

  it("MOUNT: a turn for words nobody proved the owner sent mounts no agents tools, so it queues no handoff for a restart to run as if the owner were present", async () => {
    const asker = await newBot("Asker");
    // control: the owner's own turn on the asker mounts the agents server with its comms token
    expect((await post(`/api/bots/${asker.id}/messages`, { text: "Hold on. __fixture_hold_authority__ OWNER_HOLD" })).status).toBeLessThan(300);
    const owned = await turnFor("OWNER_HOLD");
    expect(Object.keys(owned.mcpConfig?.mcpServers ?? {}), "the owner's turn mounts the agents server").toContain("agents");
    expect(Boolean(tokenOf(owned)), "with its comms token").toBe(true);
    writeFileSync(join(fixture.fixtureFinishGateDir, String(owned.pid)), "finish");
    // words nobody proved the owner sent start the asker's turn, unattended
    expect((await post(`/api/bots/${asker.id}/messages`, { text: "Hold on. __fixture_hold_authority__ ASKER_HOLD" }, {})).status).toBeLessThan(300);
    const unattended = await turnFor("ASKER_HOLD");
    expect(Object.keys(unattended.mcpConfig?.mcpServers ?? {}), "the unattended turn mounts no agents server").not.toContain("agents");
    expect(tokenOf(unattended), "and holds no comms token to hand anything off with").toBeUndefined();
    writeFileSync(join(fixture.fixtureFinishGateDir, String(unattended.pid)), "finish");
  }, 120000);

  it("RESTART: a handoff queued by a webhook turn still runs unattended after a restart, so Full access keeps the owner's card", async () => {
    const asker = await newBot("Hook asker");
    const peer = await newBot("Peer");
    const third = await newBot("Third");
    // the peer is on Full access and asks the owner before contacting another bot
    const level = await raiseLevel((method, path, body) => post(path, body, desktop, method), peer.id, { autoApprove: true, fullAccess: true, acknowledgeFullAccess: true, acknowledgeLocalAuto: true, approvePeerComms: true });
    expect(level.status, JSON.stringify(level.body)).toBe(200);
    // the peer is busy with the owner's own turn
    await post(`/api/bots/${peer.id}/messages`, { text: "Hold on. __fixture_hold_authority__ PEER_HOLD" });
    await turnFor("PEER_HOLD");
    // a real webhook delivery starts the asker's turn: unattended, with the agents server
    const hook = await post("/api/webhooks", { name: "Fixture delivery", prompt: "Hold on. __fixture_hold_authority__ HOOK_HOLD", botId: asker.id, runOn: "ember" });
    expect(hook.status, JSON.stringify(hook.body)).toBe(201);
    const delivered = await fetch(hook.body.credential.url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ event: "fixture" }) });
    expect(delivered.status).toBe(202);
    const { runId } = await delivered.json() as { runId: string };
    let threadId = "";
    // the scheduler waits up to 90 seconds for connected-app startup, then admits real deliveries
    await expect.poll(async () => {
      threadId = ((await post("/api/routines", undefined, desktop, "GET")).body.runs as Array<{ id: string; threadId?: string }>).find(run => run.id === runId)?.threadId ?? "";
      return threadId;
    }, { timeout: 100000 }).toBeTruthy();
    const askerToken = tokenOf(await turnFor("HOOK_HOLD"));
    expect(askerToken, "the webhook turn holds its comms token").toBeTruthy();
    const asked = await post("/api/internal/delegate-bot", { fromBotId: asker.id, fromThreadId: threadId, toBotId: peer.id, message: "Pass this on. DRAINED_TAG __fixture_hold_authority__" }, { authorization: `Bearer ${askerToken}` });
    expect(asked.status, JSON.stringify(asked.body)).toBe(200);
    expect(asked.body.queued).toBe(true);
    // Murage restarts before the peer is free; the boot drain runs the handoff
    await fixture.restart();
    await signIn();
    const drained = await turnFor("DRAINED_TAG");
    const handoff = await post("/api/internal/delegate-bot", { fromBotId: peer.id, fromThreadId: peer.threadId, toBotId: third.id, message: "Take this on." }, { authorization: `Bearer ${tokenOf(drained)}` });
    expect(handoff.status, JSON.stringify(handoff.body)).toBe(200);
    expect(handoff.body.queued).toBe(true);
    expect(handoff.body.message).toMatch(/^Queued for review/);
    writeFileSync(join(fixture.fixtureFinishGateDir, String(drained.pid)), "finish");
  }, 120000);
});
