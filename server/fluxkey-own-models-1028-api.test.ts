// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// FLUXKEYWORDS on a booted server, through the requests the model picker makes. A refused Flux key speaks of the Flux connection only:
// what Fuigo, Codex and Grok offer by their own sign-in stays listed when the picker opens, when the list is refreshed by hand and when the
// engine is switched off and on. A Flux turn that finishes well ends the saved "refused" note.
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { FLUX_KEY_ANSWERS } from "./testing/flux-key-refusals.ts";
import { ROUTER_FIXTURE } from "./testing/h145-router-fixture.ts";

const OWN = ["chatgpt/gpt-own", "xai/grok-own"];
const LIVE = ["flux-auto", "claude-opus-5", ...OWN];
// `fuigo models` prints the plan rows whatever Flux says about the key (measured on 1.0.53 and 1.0.54, whose fake this is).
const FAKE_FUIGO = `import { existsSync } from "node:fs";
import { join } from "node:path";
const kind = process.argv.includes("--version") ? "version" : process.argv[2];
if (kind === "version") console.log("fuigo 1.0.53 (fake)");
const models = existsSync(join(process.env.FUIGO_HOME, "subscriptions")) ? ${JSON.stringify(LIVE)} : ${JSON.stringify(LIVE.filter(id => !OWN.includes(id)))};
if (kind === "models") console.log("You are using FUIGO_API_KEY.\\n\\nDefault model: flux-auto\\n\\nAvailable models:\\n" + models.map(id => (id === "flux-auto" ? "  * " + id + " (default)" : "  - " + id)).join("\\n"));
process.exit(kind === "version" || kind === "models" ? 0 : 1);
`;
const SETUP = `
  { const fake = h145Path.join(h145Data, 'fake-fuigo.mjs'), home = h145Path.join(h145Data, 'fuigo-home');
    h145Fs.mkdirSync(h145Path.join(home, 'subscriptions'), {recursive:true});
    h145Fs.writeFileSync(fake, ${JSON.stringify(FAKE_FUIGO)});
    const cfg = JSON.parse(h145Fs.readFileSync(h145File, 'utf8')), testing = name => h145Path.join(process.cwd(), 'server/testing', name);
    cfg.instances = {...cfg.instances, fuigo:{driver:'fuigoAgent', environment:{FUIGO_HOME:home}, config:{cli:'"' + process.execPath + '" "' + fake + '"'}}, codex:{driver:'codex', config:{cli:testing('fake-codex-app-server.ts')}}, grok:{driver:'grokAgent', config:{cli:testing('fake-acp-cli.ts')}}};
    h145Fs.writeFileSync(h145File, JSON.stringify(cfg));
    const routed = globalThis.fetch;
    globalThis.fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url === 'https://api.fluxrouter.ai/key/info') return h145Fs.existsSync(h145Path.join(h145Data, 'key-refused')) ? new Response('no', {status:401}) : Response.json({info:{blocked:false}});
      return routed(input, init);
    }; }`;

describe.skipIf(process.platform === "win32")("a refused Flux key and the engines' own models", () => {
  let fixture: VerificationServer, headers: Record<string, string>;
  const api = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(`${fixture.info.url}${path}`, { method, headers: { "content-type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: response.status, body: await response.json() as any };
  };
  const listed = async (path = "/api/instances?fresh=1") => Object.fromEntries((await api("GET", path)).body.instances.map((row: any) => [row.instanceId, row.models.options.map((option: any) => option.id)])) as Record<string, string[]>;
  const keyState = async () => (await api("GET", "/api/config")).body.flux.keyState;
  const refresh = async (refused: boolean) => {
    const marker = join(fixture.info.dataDir, "key-refused");
    if (refused) writeFileSync(marker, ""); else rmSync(marker, { force: true });
    expect((await api("POST", "/api/provider-connections/legacy-flux/refresh")).status).toBe(200);
    expect(await keyState()).toBe(refused ? "refused" : "ok");
  };
  beforeAll(async () => {
    fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: ROUTER_FIXTURE + SETUP });
    headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string }).secret };
  }, 60_000);
  afterAll(async () => { await fixture?.close(); });

  it("every engine lists the same models when the picker opens and is refreshed by hand", async () => {
    const signedIn = async () => (await api("GET", "/api/instances")).body.instances.map((row: any) => [row.instanceId, row.snapshot.state, row.snapshot.authenticated]);
    await refresh(false);
    const before = await listed(), signIns = await signedIn();
    expect(before.fuigo).toEqual(expect.arrayContaining(LIVE));
    expect(before.codex!.length).toBeGreaterThan(0);
    expect(before.grok!.length).toBeGreaterThan(0);
    await refresh(true);
    for (const path of ["/api/instances", "/api/instances?fresh=1", "/api/instances?fresh=1"]) {
      const after = await listed(path);
      expect(after.codex).toEqual(before.codex);
      expect(after.grok).toEqual(before.grok);
      expect(after.fuigo).toEqual(before.fuigo);
    }
    // only the Flux connection carries the mark
    const flux = (await api("GET", "/api/provider-connections")).body.connections.find((row: any) => row.id === "legacy-flux");
    expect(flux.catalog.error).toBeTruthy();
    expect(await signedIn()).toEqual(signIns);
  }, 90_000);

  it("Fuigo switched off and on while the key is refused lists them again", async () => {
    await refresh(false);
    expect((await listed()).fuigo).toEqual(expect.arrayContaining(OWN));
    await refresh(true);
    for (const enabled of [false, true]) expect((await api("PATCH", "/api/instances/fuigo", { enabled })).status).toBe(200);
    expect((await listed()).fuigo).toEqual(expect.arrayContaining(OWN));
  }, 90_000);

  it("a Flux turn that finishes well ends the refused note; one that Flux refuses does not", async () => {
    const bot = (await api("POST", "/api/bots", { name: "Key note", modelSelection: { instanceId: "openaiCompat", model: "flux-auto", connectionId: "h145-flux" } })).body.bot;
    expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
    const rows = async () => (await api("GET", `/api/threads/${bot.threadId}/messages?limit=100`)).body.messages as any[];
    const send = async (text: string) => {
      const before = (await rows()).length;
      expect((await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text })).status).toBe(202);
      await expect.poll(async () => (await rows()).slice(before).some(m => m.role === "bot" && ((m.kind === "text" && m.text) || m.tool?.ok === false)), { timeout: 30_000 }).toBe(true);
      await expect.poll(async () => (await api("GET", "/api/bots?messages=0")).body.bots.find((row: any) => row.id === bot.id)?.tasks?.find((task: any) => task.threadId === bot.threadId)?.busy, { timeout: 15_000 }).toBe(false);
    };
    const answer = join(fixture.info.dataDir, "h145-key-answer.txt");
    await refresh(true);
    writeFileSync(answer, JSON.stringify(FLUX_KEY_ANSWERS.expired));
    await send("with the refused key");
    expect(await keyState()).toBe("refused");
    writeFileSync(answer, "");
    await send("once Flux takes the key again");
    expect((await rows()).some(m => m.kind === "text" && String(m.text).includes("fixture reply flux-auto"))).toBe(true);
    await expect.poll(keyState, { timeout: 5_000 }).toBe("ok");
  }, 90_000);
});
