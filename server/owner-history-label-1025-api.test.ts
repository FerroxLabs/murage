// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// Owners: owner-zone grading (shared/redact.ts) and its stored-history read (server/transcript-page.ts) = q1025-int; ruling = MAIN.
// MAIN-RULING 2026-12-23T15:56:22Z (2): the owner's own chat is word for word; this replaces the answer to QUESTION :11945 (B narrowed),
// which masked short labelled values on the owner's own reads. For a reader that is not the owner a short value labelled api_key or token
// stays masked. NOT covered: `Bearer <value>` under 12 characters is sent whole to that reader too, on 1.0.25 as here (shared/redact.ts
// BEARER needs 12). Through a started server: the owner's own GET of the thread's messages
// (every read mode) and of /api/bots, and the same reads by a control client on the installation key.
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";

beforeAll(async () => { const { DATA_DIR } = await import("./config.ts"); mkdirSync(DATA_DIR, { recursive: true }); });

// 15 characters: one under LABEL_FLOOR (16), the case QUESTION :11945 asked about
const shortKey = ["Zq7Lm2Pw", "9Xc4Rt8"].join("");
const shortToken = ["Hy3Kd8", "Vn2Bs6"].join("");
const code = "482913";
// ASTRA precheck r59 High 1: a short bearer value, under a label and written as `Bearer <token>`
const bearerLabelled = ["Wk4", "Tz9"].join("");
const bearerBare = ["Jm2", "Qx"].join("");
const stored = `here it is: api_key=${shortKey} and token: ${shortToken}\ncall it with token=Bearer ${bearerLabelled} or Bearer ${bearerBare}\nyour sign-in code: ${code}`;

describe.skipIf(process.platform === "win32")("owner stored-history labelled values: whole for the owner, masked for every other reader", () => {
  let fixture: VerificationServer;
  let headers: Record<string, string>;
  let otherHeaders: Record<string, string>;
  let historical: { threadId: string; messageId: string; originalId: string };
  beforeAll(async () => {
    fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
      const {Store} = await import(${JSON.stringify(pathToFileURL(join(process.cwd(), "server/store.ts")).href)});
      const {appendFixtureDbMessage} = await import(${JSON.stringify(pathToFileURL(join(process.cwd(), "server/testing/approval-card.ts")).href)});
      const store = new Store(() => ({ instanceId: 'fixture', model: 'fixture-model' }));
      const bot = store.createBot({}, {seedMessages:false});
      store.stopSeqStamps();
      const {Server} = await import('node:http');
      const {writeFileSync} = await import('node:fs');
      const {join} = await import('node:path');
      const {createHash} = await import('node:crypto');
      const listen = Server.prototype.listen;
      Server.prototype.listen = function(...args) {
        if (args[0] === Number(process.env.MURAGE_PORT)) this.once('listening', () => {
          const message = {id:'history-label-message',at:Date.now(),role:'bot',kind:'text',text:${JSON.stringify(stored)}};
          appendFixtureDbMessage(bot.threadId, message);
          // a reply the owner mask kept the bot's own words of (store.ts ownerText.raw): the /original read serves them
          const shown = 'the strict text of the kept reply';
          const of = createHash('sha256').update(shown).digest('hex').slice(0,32);
          const original = {id:'history-label-original',at:Date.now()+1,role:'bot',kind:'text',text:shown,ownerMasked:true,ownerText:{text:shown,of,raw:${JSON.stringify(stored)}}};
          appendFixtureDbMessage(bot.threadId, original);
          writeFileSync(join(process.env.MURAGE_DATA_DIR,'history-label.json'),JSON.stringify({threadId:bot.threadId,messageId:message.id,originalId:original.id}));
        });
        return listen.apply(this,args);
      };
    ` });
    historical = JSON.parse(readFileSync(join(fixture.info.dataDir, "history-label.json"), "utf8"));
    const proof = await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string };
    headers = { "content-type": "application/json", "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
    otherHeaders = { authorization: `Bearer ${readFileSync(join(fixture.info.dataDir, "mcp-access.token"), "utf8").trim()}` };
  }, 30_000);
  afterAll(async () => { await fixture?.close(); });

  const get = async (mode: string, as: Record<string, string>) => {
    const { threadId, messageId, originalId } = historical;
    const path = mode === "bots" ? "/api/bots" : mode === "original" ? `/api/threads/${threadId}/messages/${originalId}/original`
      : `/api/threads/${threadId}/messages?${mode === "window" ? `around=${messageId}` : "limit=100"}`;
    const response = await fetch(`${fixture.info.url}${path}`, { headers: as });
    return { status: response.status, wire: JSON.stringify(await response.json()) };
  };
  const read = async (mode: string, as = headers) => {
    const { status, wire } = await get(mode, as);
    expect(status).toBe(200);
    // the row reached this read (its words around the values are on the wire)
    expect(wire).toContain("your sign-in code");
    return wire;
  };
  const values = [["a 15-char api_key", `api_key=${shortKey}`, shortKey], ["a short token", `token: ${shortToken}`, shortToken],
    ["a short bearer value after token=Bearer", `token=Bearer ${bearerLabelled}`, bearerLabelled], ["a short bare Bearer <token>", `or Bearer ${bearerBare}`, bearerBare]] as const;
  const modes = ["paginated", "window", "bots", "original"];
  // one row per value and mode, so each assertion fails on its own line when its rule is removed
  it.each(modes.flatMap(mode => values.map(([what, line]) => [mode, what, line] as const)))("the owner's %s read shows %s as written", async (mode, _what, line) => {
    expect(await read(mode)).toContain(line);
  });
  it.each(modes.filter(mode => mode !== "original").flatMap(mode => values.slice(0, 2).map(([what, , value]) => [mode, what, value] as const)))("another reader's %s read masks %s", async (mode, _what, value) => {
    expect(await read(mode, otherHeaders)).not.toContain(value);
  });
  it("another reader is refused the words the owner's copy of a reply keeps", async () => {
    const { status, wire } = await get("original", otherHeaders);
    expect(status).not.toBe(200);
    for (const [, , value] of values) expect(wire).not.toContain(value);
  });
  it.each(modes)("the owner's %s read shows a 6-digit code", async mode => {
    expect(await read(mode), "the 6-digit code stays readable (code keeps LABEL_FLOOR)").toContain(`code: ${code}`);
  });
});
