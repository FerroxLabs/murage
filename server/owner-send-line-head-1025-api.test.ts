// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// DESIGN-SENDID-1025 W6 (FABLE q1025-sendid-build 6dc40931ef H2): only a send that MET a held lock waits in the owner write line
// (server/db-busy.ts retryWhileBusy: the first try runs outside it, as on 683526c663). A send's try is its whole run (route -> acceptBotSend ->
// startTurn), so a send that is slow for another reason (here its owner turn waits for the engines, server/index.ts engineFleetSettled) held in
// the line would hold every other owner send. Real server, real POST /api/bots/:id/messages; the instrumentation holds the desktop's
// model-connection fence (as provider-fence-owner-wait-1024.test.ts does) and lifts it when the test writes lift-fence. Bot B's send is
// unproven (no desktop proof), so its own turn never waits for the engines (ownerTurnWaitsForEngines): it meets the fence at once (409).
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";

const fenceModule = new URL("./provider-bank-fence.ts", import.meta.url).href;
let fixture: VerificationServer;
let headers: Record<string, string> = {};
async function api(method: string, path: string, body?: unknown, proof = headers) {
  const response = await fetch(fixture.info.url + path, { method, headers: { ...proof, ...(body === undefined ? {} : { "content-type": "application/json" }) }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await response.text();
  return { status: response.status, body: (text ? JSON.parse(text) : {}) as any };
}

beforeAll(async () => {
  fixture = await launchVerificationServer({}, undefined, { instrumentationSource: `
    import { existsSync } from 'node:fs';
    import { join } from 'node:path';
    import { applyProviderBankFenceMessage } from ${JSON.stringify(fenceModule)};
    if(!applyProviderBankFenceMessage({type:'murage:provider-bank-fence',held:true}))throw Error('fence fixture rejected');
    const lift=setInterval(()=>{if(!existsSync(join(process.env.MURAGE_DATA_DIR,'lift-fence')))return;clearInterval(lift);applyProviderBankFenceMessage({type:'murage:provider-bank-fence',held:false});},50);lift.unref();
  ` });
  const proof = await api("GET", "/api/desktop-secret");
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.body.secret };
}, 30_000);
afterAll(async () => { await fixture?.close(); });

it("W6 an owner send waiting for the engines does not hold another bot's send", async () => {
  const model = (await api("GET", "/api/instances")).body.instances.find((engine: any) => engine.instanceId === "verification").models.options[0].id;
  const make = async (name: string) => { const created = await api("POST", "/api/bots", { name, modelSelection: { instanceId: "verification", model } }); expect(created.status).toBe(201); return created.body.bot; };
  const botA = await make("Line head fixture");
  const botB = await make("Line second fixture");
  const pendingA = api("POST", `/api/bots/${botA.id}/messages`, { threadId: botA.threadId, text: "wait for the engines" });
  let answeredA = false; void pendingA.then(() => { answeredA = true; }, () => undefined);
  await new Promise(resolve => setTimeout(resolve, 500));
  try {
    const sentB = api("POST", `/api/bots/${botB.id}/messages`, { threadId: botB.threadId, text: "not behind the other bot" }, {});
    const answerB = await Promise.race([sentB.then(sent => ({ status: sent.status, error: String(sent.body.error).slice(0, 38) })), new Promise<string>(resolve => setTimeout(() => resolve("still waiting after 3 s"), 3_000))]);
    // the head still waits for the engines, and B already has its own answer: its unattended turn meets the fence at once (in the line B waits for A's whole wait)
    expect({ answeredA, answerB }).toEqual({ answeredA: false, answerB: { status: 409, error: "Model connections are being reconciled" } });
  } finally { writeFileSync(join(fixture.info.dataDir, "lift-fence"), "1"); }
  const sentA = await pendingA;
  // the head's own answer is its line in A's thread, once the engines are back
  expect({ status: sentA.status, words: sentA.body.message?.text, threadId: sentA.body.threadId }).toEqual({ status: 202, words: "wait for the engines", threadId: botA.threadId });
}, 60_000);
