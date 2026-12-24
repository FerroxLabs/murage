// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// 1.0.25 int: a Cloud home turn whose engine is signed out ends with the structured sign-in card, not a plain error row. Owners: lane
// q1025-int owns this witness; the card's producer is server/cloud-home/engine-signins.ts (assertBotEngineSignedIn) and the two catch
// sites in server/index.ts (direct dispatch, room dispatch) that turn its SignInRequiredError into tool.providerError.
// The room case needs the home's secrets envelope (readServerSecrets, server-secrets.ts:77): the fixture hands the server a real envelope on a file descriptor, as the Cloud launcher does on a pipe.
// Real server, real dispatch (POST /api/bots/:id/messages). The home role is switched on in the server process after boot and the
// launcher is a real child process that answers "signed out" (no sudo launcher exists here).
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";

let fixture: VerificationServer, headers: Record<string, string>;
const api = async (method: string, path: string, body?: unknown) => {
  const response = await fetch(`${fixture.info.url}${path}`, { method, headers: { "content-type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await response.text();
  expect(response.ok, `${method} ${path} ${response.status} ${text.slice(0, 400)}`).toBe(true);
  return JSON.parse(text) as any;
};
const messages = async (threadId: string) => (await api("GET", `/api/threads/${threadId}/messages?limit=100`)).messages as any[];

describe.skipIf(process.platform === "win32")("1.0.25 int: a signed-out engine on a Cloud home ends the turn with the sign-in card", () => {
  beforeAll(async () => {
    fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
      const fs=await import('node:fs'); const path=await import('node:path'); const cp=await import('node:child_process');
      const {configureCloudSignIns}=await import(${JSON.stringify(pathToFileURL(join(process.cwd(), "server/cloud-home/signin-status.ts")).href)});
      const answer=JSON.stringify({tombstoned:false,engines:{claudeAgent:{signedIn:false,mode:null,source:null,expiresAt:null}}});
      const install=()=>configureCloudSignIns({launch:()=>cp.spawn(process.execPath,['-e','process.stdout.write('+JSON.stringify(answer)+')'],{stdio:['ignore','pipe','pipe']})});
      install(); let armed=false;
      { const file=path.join(process.env.MURAGE_DATA_DIR,'config.json'); const cfg=JSON.parse(fs.readFileSync(file,'utf8')); cfg.instances=cfg.instances||{}; cfg.instances.sx={driver:'claudeAgent',displayName:'Fixture Claude',environment:{}}; fs.writeFileSync(file,JSON.stringify(cfg)); }
      const flag=path.join(process.env.MURAGE_DATA_DIR,'home-flag');
      setInterval(()=>{ if(fs.existsSync(flag)){ if(!armed){armed=true;install();const sf=path.join(process.env.MURAGE_DATA_DIR,'secrets-envelope.json');fs.writeFileSync(sf,JSON.stringify({version:1,bootstrapSecret:'b'.repeat(40),credentials:{}}));process.env.MURAGE_CLOUD_SECRETS_FD=String(fs.openSync(sf,'r'));} process.env.MURAGE_CLOUD_ROLE='home'; } else delete process.env.MURAGE_CLOUD_ROLE; },20).unref();
    ` });
    const proof = await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string };
    headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
  }, 30000);
  afterAll(async () => { await fixture?.close(); });

  it("direct dispatch: the error row carries providerError (the sign-in card), not the bare message", async () => {
    const bot = (await api("POST", "/api/bots", { name: "Signin bot", modelSelection: { instanceId: "sx", model: "default" } })).bot as { id: string; threadId: string };
    writeFileSync(join(fixture.info.dataDir, "home-flag"), "");
    await new Promise(resolve => setTimeout(resolve, 100));
    await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "hello" });
    await expect.poll(async () => (await messages(bot.threadId)).some(m => String(m.tool?.name ?? "").startsWith("error:")), { timeout: 20000 }).toBe(true);
    const row = (await messages(bot.threadId)).find(m => String(m.tool?.name ?? "").startsWith("error:"));
    expect(row.tool.providerError, JSON.stringify(row)).toBeTruthy();
  }, 60000);

  it("room dispatch: the member's error row carries providerError too (index.ts room catch)", async () => {
    const bot = (await api("POST", "/api/bots", { name: "Room signin bot", modelSelection: { instanceId: "sx", model: "default" } })).bot as { id: string; threadId: string };
    const room = (await api("POST", "/api/groups", { name: "Signin room", memberIds: [bot.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: bot.id } } })).group as { id: string; threadId: string };
    writeFileSync(join(fixture.info.dataDir, "home-flag"), "");
    await new Promise(resolve => setTimeout(resolve, 100));
    await api("POST", `/api/groups/${room.id}/messages`, { text: "hello room" });
    await expect.poll(async () => (await messages(room.threadId)).some(m => String(m.tool?.name ?? "").startsWith("error:")), { timeout: 20000 }).toBe(true);
    const row = (await messages(room.threadId)).find(m => String(m.tool?.name ?? "").startsWith("error:"));
    expect(row.tool.providerError, JSON.stringify(row)).toBeTruthy();
  }, 60000);
});
