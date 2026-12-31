// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// A message that a signed-out engine stopped is sent again by itself only when the engine says a subscription pays. Real server, the
// real Cline driver and a scripted Cline whose folder is set only in the owner's shell start file. The owner finishes the sign-in with a
// provider key that charges per use: nothing is sent until they press Send again.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";

let fixture: VerificationServer, headers: Record<string, string>;
const api = async (method: string, path: string, body?: unknown) => {
  const response = await fetch(`${fixture.info.url}${path}`, { method, headers: { "content-type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
  expect(response.ok, `${method} ${path} ${response.status}`).toBe(true);
  return await response.json() as any;
};
const messages = async (threadId: string) => (await api("GET", `/api/threads/${threadId}/messages?limit=100`)).messages as any[];
const at = (...names: string[]) => join(fixture.info.dataDir, "payer", ...names);
/** One line per model request the engine was sent. */
const requests = () => existsSync(at("requests")) ? readFileSync(at("requests"), "utf8").trim().split("\n").length : 0;

describe.skipIf(process.platform === "win32")("who pays for a message that is sent again after a sign-in", () => {
  beforeAll(async () => {
    const url = (path: string) => JSON.stringify(pathToFileURL(join(process.cwd(), path)).href);
    const shellSource = `#!/bin/sh
export PATH=/usr/bin:/bin CLINE_DIR="\${0%/*}/cline"
exec /bin/sh -c "$4"
`;
    const cliSource = `import { appendFileSync } from "node:fs";
import { join } from "node:path";
process.stdin.on("data", data => {
  for (const line of String(data).split("\\n")) if (line.includes('"session/prompt"')) appendFileSync(join(import.meta.dirname, "requests"), "x\\n");
});
await import(${url("server/testing/fake-acp-cli.ts")});
`;
    fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
      const fs=await import('node:fs'); const path=await import('node:path');
      const dir=process.env.MURAGE_DATA_DIR, own=path.join(dir,'payer'), shell=path.join(own,'shell.sh'), cli=path.join(own,'cli.mjs');
      fs.mkdirSync(own,{recursive:true});
      fs.writeFileSync(shell,${JSON.stringify(shellSource)},{mode:0o700});
      fs.writeFileSync(cli,${JSON.stringify(cliSource)});
      const file=path.join(dir,'config.json'), cfg=JSON.parse(fs.readFileSync(file,'utf8'));
      cfg.instances.cline={driver:'clineAgent',displayName:'Cline',config:{cli:JSON.stringify(process.execPath)+' '+JSON.stringify(cli)}};
      fs.writeFileSync(file,JSON.stringify(cfg));
      const {captureOwnerEnv}=await import(${url("server/env-path.ts")});
      await captureOwnerEnv({shell});
    ` });
    const proof = await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string };
    headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
  }, 60_000);
  afterAll(async () => { await fixture?.close(); });

  it("a Cline sign-in finished with a paid key sends nothing by itself", async () => {
    const text = "Say hello";
    const bot = (await api("POST", "/api/bots", { name: "Bot", modelSelection: { instanceId: "cline", model: "cline-auto" } })).bot as { id: string; threadId: string };
    await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false });
    await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text });
    await expect.poll(async () => (await messages(bot.threadId)).map(m => String(m.tool?.name ?? "")).filter(name => name.startsWith("error:")).length, { timeout: 20_000 }).toBe(1);
    expect(requests()).toBe(0);
    // The owner finishes the sign-in in the folder the shell names, with a key of a provider that charges per use.
    mkdirSync(at("cline", "data", "settings"), { recursive: true });
    writeFileSync(at("cline", "data", "settings", "providers.json"), JSON.stringify({ version: 1, lastUsedProvider: "anthropic", providers: { anthropic: { settings: { provider: "anthropic", model: "fixture", apiKey: "fixture" } } } }));
    expect((await api("POST", "/api/engine-signin-probe", { instanceId: "cline", signedIn: true })).authenticated).toBe(true);
    await new Promise(resolve => setTimeout(resolve, 5_000));
    const all = await messages(bot.threadId);
    expect(requests()).toBe(0);
    expect(all.filter(m => m.role === "user").map(m => m.text)).toEqual([text]);
    expect(all.filter(m => String(m.tool?.name ?? "").startsWith("error:"))).toHaveLength(1);
    const line = all.find(m => m.role === "user");
    await api("POST", `/api/bots/${bot.id}/messages/${line.id}/edit`, { threadId: bot.threadId, text });
    await expect.poll(requests, { timeout: 20_000 }).toBe(1);
  }, 60_000);
});
