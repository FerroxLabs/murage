// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// 1.0.29: a ChatGPT or Grok sign-in added to Fuigo while Flux refuses the saved key is in the model list the next time the picker asks, and
// Fuigo is asked without the refused key. Booted server, through the requests the picker makes.
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { ROUTER_FIXTURE } from "./testing/h145-router-fixture.ts";

const OWN = ["chatgpt/gpt-own", "xai/grok-own"];
// As the real `fuigo models`: the plan rows whatever Flux says; without a key and without a plan it says it is not signed in, with placeholder rows.
const FAKE_FUIGO = `import { appendFileSync, existsSync } from "node:fs"; import { join } from "node:path";
const kind = process.argv.includes("--version") ? "version" : process.argv[2], home = process.env.FUIGO_HOME, keyed = Boolean(process.env.FUIGO_API_KEY || process.env.FUIGO_CODE_API_KEY);
const login = existsSync(process.env.FUIGO_AUTH_PATH || join(home, "auth.json"));
if (kind === "version") console.log("fuigo 1.0.53 (fake)");
if (kind === "models") {
  appendFileSync(join(home, "asked.jsonl"), JSON.stringify({ keyed, login }) + "\\n");
  const own = existsSync(join(home, "subscriptions")) ? ${JSON.stringify(OWN)} : [];
  const rows = [...(keyed ? ["flux-auto", "claude-opus-5", "other/fixture"] : own.length ? [] : ["flux-auto", "gpt-5"]), ...own];
  console.log((keyed ? "You are using FUIGO_API_KEY." : own.length ? "Model '" + own[0] + "' is using its own API key." : "You are not authenticated.")
    + "\\n\\nDefault model: " + rows[0] + "\\n\\nAvailable models:\\n" + rows.map((id, i) => (i ? "  - " + id : "  * " + id + " (default)")).join("\\n"));
}
process.exit(kind === "version" || kind === "models" ? 0 : 1);
`;
const SETUP = `
  { const fake = h145Path.join(h145Data, 'fake-fuigo.mjs'), home = h145Path.join(h145Data, 'fuigo-home'); h145Fs.writeFileSync(fake, ${JSON.stringify(FAKE_FUIGO)}); h145Fs.mkdirSync(home, {recursive:true});
    const cfg = JSON.parse(h145Fs.readFileSync(h145File, 'utf8'));
    cfg.instances = {...cfg.instances, fuigo:{driver:'fuigoAgent', environment:{FUIGO_HOME:home}, config:{cli:'"' + process.execPath + '" "' + fake + '"'}}};
    h145Fs.writeFileSync(h145File, JSON.stringify(cfg));
    const routed = globalThis.fetch;
    globalThis.fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url === 'https://api.fluxrouter.ai/key/info') return h145Fs.existsSync(h145Path.join(h145Data, 'key-refused')) ? new Response('no', {status:401}) : Response.json({info:{blocked:false}});
      return routed(input, init);
    }; }`;

describe.skipIf(process.platform === "win32")("a plan sign-in added to Fuigo while the Flux key is refused", () => {
  let fixture: VerificationServer, headers: Record<string, string>;
  const api = async (method: string, path: string) => {
    const response = await fetch(`${fixture.info.url}${path}`, { method, headers: { "content-type": "application/json", ...headers } });
    return { status: response.status, body: await response.json() as any };
  };
  const home = () => join(fixture.info.dataDir, "fuigo-home");
  const fuigo = async () => (await api("GET", "/api/instances?fresh=1")).body.instances.find((row: any) => row.instanceId === "fuigo").models as { default: string; options: Array<{ id: string }> };
  const ids = async () => (await fuigo()).options.map((option) => option.id);
  const asked = (): Array<{ keyed: boolean; login: boolean }> => existsSync(join(home(), "asked.jsonl")) ? readFileSync(join(home(), "asked.jsonl"), "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)) : [];
  const refresh = async (refused: boolean) => {
    const marker = join(fixture.info.dataDir, "key-refused");
    if (refused) writeFileSync(marker, ""); else rmSync(marker, { force: true });
    expect((await api("POST", "/api/provider-connections/legacy-flux/refresh")).status).toBe(200);
    expect((await api("GET", "/api/config")).body.flux.keyState).toBe(refused ? "refused" : "ok");
  };
  beforeAll(async () => {
    fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: ROUTER_FIXTURE + SETUP });
    headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string }).secret };
  }, 60_000);
  afterAll(async () => { await fixture?.close(); });

  it("reflects a new sign-in and sign-out on ordinary picker opens inside six hours", async () => {
    await refresh(false);
    expect(await ids()).toContain("other/fixture");
    await refresh(true);
    const open = async () => (await api("GET", "/api/instances")).body.instances
      .find((row: any) => row.instanceId === "fuigo").models.options.map((option: any) => option.id);
    const folder = join(home(), "subscriptions");
    expect(await open()).not.toEqual(expect.arrayContaining(OWN));
    mkdirSync(folder, { recursive: true });
    try {
      expect(await open()).toEqual(expect.arrayContaining([...OWN, "other/fixture"]));
      const count = asked().length;
      expect(await open()).toEqual(expect.arrayContaining(OWN));
      expect(asked()).toHaveLength(count);
    } finally { rmSync(folder, { recursive: true, force: true }); }
    expect((await open()).filter((id: string) => OWN.includes(id))).toEqual([]);
    expect(await ids()).toContain("other/fixture");
    expect((await ids()).filter(id => OWN.includes(id))).toEqual([]);
  }, 90_000);

  it("is listed when the picker opens, and leaves the list when it is signed out", async () => {
    await refresh(false);
    const before = await fuigo();
    expect(before.options.map((option) => option.id)).not.toEqual(expect.arrayContaining(OWN));
    await refresh(true);
    // no plan sign-in: Fuigo is not run at all while the key is refused
    rmSync(join(home(), "asked.jsonl"), { force: true });
    expect(await ids()).not.toEqual(expect.arrayContaining(["gpt-5"]));
    expect(asked()).toEqual([]);

    writeFileSync(join(home(), "auth.json"), "{}");
    mkdirSync(join(home(), "subscriptions"));
    const listed = await fuigo();
    expect(listed.options.map((option) => option.id)).toEqual(expect.arrayContaining(["flux-auto", ...OWN]));
    expect(listed.default).toBe(before.default);
    // Flux is not asked with the refused key, nor with a Fuigo login
    expect(asked().length).toBeGreaterThan(0);
    expect(asked().filter((run) => run.keyed || run.login)).toEqual([]);

    rmSync(join(home(), "subscriptions"), { recursive: true });
    expect((await ids()).filter((id) => OWN.includes(id))).toEqual([]);
  }, 90_000);

  it("never uses a login left at the old probe path", async () => {
    await refresh(true);
    mkdirSync(join(home(), "subscriptions"), { recursive: true });
    const occupied = join(home(), "no-flux-login.json");
    writeFileSync(occupied, "{}");
    const before = asked().length;
    expect(await ids()).toEqual(expect.arrayContaining(OWN));
    const probes = asked().slice(before);
    expect(probes.length).toBeGreaterThan(0);
    expect(probes.filter(run => run.keyed || run.login)).toEqual([]);
    expect(readFileSync(occupied, "utf8")).toBe("{}");
    expect((await api("GET", "/api/config")).body.flux.keyState).toBe("refused");
  }, 90_000);

  it("stays listed beside Flux's own rows once the key works again", async () => {
    mkdirSync(join(home(), "subscriptions"), { recursive: true });
    await refresh(true);
    expect(await ids()).toEqual(expect.arrayContaining(OWN));
    await refresh(false);
    expect(await ids()).toEqual(expect.arrayContaining(["claude-opus-5", ...OWN]));
  }, 90_000);
});
