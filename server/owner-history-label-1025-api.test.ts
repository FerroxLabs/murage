// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// Owners: owner-zone grading (shared/redact.ts) and its stored-history read (server/transcript-page.ts) = q1025-int; ruling = MAIN.
// MAIN-RULING 2026-12-01T12:28:48Z (answers QUESTION :11945, B narrowed): on the owner's stored-history reads a value labelled
// api_key, apikey, token, secret, password or bearer is masked at ANY length; code and id keep LABEL_FLOOR (a short code stays
// readable). Through a started server: the owner's own GET of the thread's messages (every read mode) and of /api/bots.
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

describe.skipIf(process.platform === "win32")("owner stored-history labelled values (MAIN-RULING :11945 B narrowed)", () => {
  let fixture: VerificationServer;
  let headers: Record<string, string>;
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
  }, 30_000);
  afterAll(async () => { await fixture?.close(); });

  const read = async (mode: string) => {
    const { threadId, messageId, originalId } = historical;
    const path = mode === "bots" ? "/api/bots" : mode === "original" ? `/api/threads/${threadId}/messages/${originalId}/original`
      : `/api/threads/${threadId}/messages?${mode === "window" ? `around=${messageId}` : "limit=100"}`;
    const response = await fetch(`${fixture.info.url}${path}`, { headers });
    expect(response.status).toBe(200);
    const wire = JSON.stringify(await response.json());
    // the row reached this read (its words around the values are on the wire)
    expect(wire).toContain("your sign-in code");
    return wire;
  };
  const modes = ["paginated", "window", "bots", "original"];
  // one row per value, so each assertion fails on its own line when its rule is removed (ASTRA r59: the bare Bearer row never failed first)
  it.each(modes)("the owner's %s read masks a 15-char api_key", async mode => {
    expect(await read(mode), "a 15-char api_key value on the owner's stored-history read").not.toContain(shortKey);
  });
  it.each(modes)("the owner's %s read masks a short token", async mode => {
    expect(await read(mode), "a 12-char token value on the owner's stored-history read").not.toContain(shortToken);
  });
  it.each(modes)("the owner's %s read masks a short bearer value after token=Bearer", async mode => {
    expect(await read(mode), "a short bearer value after token=Bearer on the owner's stored-history read").not.toContain(bearerLabelled);
  });
  it.each(modes)("the owner's %s read masks a short bare Bearer <token>", async mode => {
    expect(await read(mode), "a short Bearer <token> on the owner's stored-history read").not.toContain(bearerBare);
  });
  it.each(modes)("the owner's %s read shows a 6-digit code", async mode => {
    expect(await read(mode), "the 6-digit code stays readable (code keeps LABEL_FLOOR)").toContain(`code: ${code}`);
  });
});
