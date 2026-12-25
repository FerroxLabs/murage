// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Which phone runs a phone tool, by how that phone was paired. Phones pair, sign in for phone tools and poll through the real companion
// door and device registry; the owner's line is sent at the desktop and the tool call reaches /api/internal/device/call.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { openPhoneDoor, type PairedPhone } from "./testing/paired-phone-door.ts";
import { registerPhoneFixture, DOOR, PHONE_B, CAL, api, createBot, desktop, fixture, holdTurn, jobsEnv, noLimits, release, turns, idle } from "./testing/phone-asking-device-fixture.ts";

const posixOnly = describe.skipIf(process.platform === "win32");
posixOnly("phone tools and how the phone was paired", () => {
  registerPhoneFixture();
  let door: Awaited<ReturnType<typeof openPhoneDoor>>;
  const valid = JSON.parse(readFileSync(join(import.meta.dirname, "..", "apps", "mobile", "contract", "phone-jobs.json"), "utf8")).registration.valid;
  beforeAll(async () => { door = await openPhoneDoor(fixture.info.url, DOOR); });
  afterAll(async () => { await door?.close(); });

  /** What the app does when its phone tools are switched on: sign in, then report what the phone can do. The token, or null when refused. */
  const switchOn = async (phone: PairedPhone, name: string): Promise<string | null> => {
    const signedIn = await phone.toolsToken();
    if (signedIn.status !== 200) return null;
    const put = await phone.bearer(signedIn.body.token, "PUT", "/api/phones/self", { ...valid, name });
    return put.status === 200 ? signedIn.body.token : null;
  };
  /** A desktop line whose tool call is on its way: which phone holds the job, the app behind the door or the owner's phone B. Both wait for
   *  it at the same time, as two phones do; the one that gets it declines it, and the turn ends. */
  const whoRuns = async (name: string, phone: PairedPhone, token: string | null) => {
    const bot = await createBot(name);
    const { env } = await holdTurn(bot, "check my phone's calendar", desktop);
    expect(env?.MURAGE_PHONE_TOOLS).toContain("phone_calendar_read");
    const call = api("POST", "/api/internal/device/call", CAL, { authorization: `Bearer ${env!.MURAGE_CONTROL_TOKEN}` });
    const waiting = async (who: string, ask: (method: string, path: string, body?: unknown) => Promise<{ status: number; body: any }>) => {
      for (const end = Date.now() + 40_000; Date.now() < end;) {
        const got = await ask("GET", "/api/phones/self/jobs");
        const job = got.body?.jobs?.find((item: any) => item.bot?.id === bot.id);
        if (job) { await ask("POST", `/api/phones/self/jobs/${job.operationId}/decline`, { offerId: job.offerId }); return who; }
        if (got.status !== 200) break;
      }
      return new Promise<string>(() => undefined);
    };
    try {
      return await Promise.race([
        waiting("phone B", (method, path, body) => api(method, path, body, jobsEnv(PHONE_B))),
        ...(token === null ? [] : [waiting("the app", (method, path, body) => phone.bearer(token, method, path, body))]),
        new Promise<string>((resolve) => setTimeout(resolve, 45_000, "nobody")),
      ]);
    } finally { release(); await call; await idle(bot.id); }
  };

  it("a phone paired with the demo code, switched on last: a desktop line's tool runs on the owner's phone", async () => {
    const phone = await door.pair("demo");
    const token = await switchOn(phone, "Visitor phone");
    expect(await whoRuns("Desktop beside a demo phone", phone, token)).toBe("phone B");
  }, 120000);

  it("a phone paired with the demo code before this version, still switched on: its next call takes it off, and the owner's phone runs the tool", async () => {
    const phone = await door.pair("own");
    const token = await switchOn(phone, "Earlier phone");
    expect(token, "setup: it was switched on").not.toBeNull();
    await door.restartAsDemo(phone.deviceId);
    await phone.bearer(token!, "PUT", "/api/phones/self", { ...valid, name: "Earlier phone" });
    expect(await whoRuns("Desktop beside an earlier demo phone", phone, token)).toBe("phone B");
  }, 120000);

  it("a line from a phone paired with the demo code: its turn has no phone tools, so there is no job of its own to run", async () => {
    const phone = await door.pair("demo");
    await switchOn(phone, "Visitor phone two");
    const bot = await createBot("Asked from a demo phone");
    await noLimits(bot);
    release();
    const before = turns(bot.threadId).length;
    const sent = await phone.api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "check my phone's calendar", sendId: `paired-${Date.now()}-padding-padding` });
    expect(sent.status, JSON.stringify(sent.body)).toBe(202);
    await expect.poll(() => turns(bot.threadId).length, { timeout: 30000 }).toBeGreaterThan(before);
    expect(turns(bot.threadId).at(-1).phoneJobs?.tools ?? "").toBe("");
    await idle(bot.id);
  }, 120000);

  // last: from here on the registry's newest phone is this one
  it("the owner's own phone, switched on last, still runs a desktop line's tool", async () => {
    const phone = await door.pair("own");
    const token = await switchOn(phone, "Owner phone");
    expect(token).not.toBeNull();
    expect(await whoRuns("Desktop beside an own phone", phone, token)).toBe("the app");
  }, 120000);
});
