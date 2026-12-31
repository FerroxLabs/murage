// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later

import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { PHONE_COPY } from "./phones/copy.ts";
import { TOMBSTONE_FILE } from "./phones/revocation-tombstone.ts";
import { openPhoneDoor } from "./testing/paired-phone-door.ts";
import { ASKING_LINE, DOOR, PHONE_C, api, arm, askDir, createBot, desktop, fixture, holdTurn, idle, phoneDoor, registerPhoneFixture, release, sendLine, turns, unnamedDoor } from "./testing/phone-asking-device-fixture.ts";

const request = "Set a 1-minute timer on my phone";
const off = "Phone tools are off. Turn them on in Settings → Phone and other devices → Preview → Phone tools (preview).";
const guidance = (reason: string) => `When the owner asks for something on their phone, reply in one sentence with "${reason}" Do not suggest USB debugging. You may use a phone connected by cable if the owner names it or status shows it connected.`;
const pairing = guidance("No phone is set up for phone tools, so pair one in Settings → Phone and other devices in Murage on your computer or turn on “Phone for your bots” on a paired phone.");
type Bot = Awaited<ReturnType<typeof createBot>>;

async function received(bot: Bot, before = 0) {
  await expect.poll(() => turns(bot.threadId).length, { timeout: 30000 }).toBeGreaterThan(before);
  await idle(bot.id);
  const turn = turns(bot.threadId)[before];
  expect(turn.text).toContain(request);
  return turn.system as string;
}
async function prompt(bot: Bot, headers = desktop) {
  const before = turns(bot.threadId).length;
  expect(await sendLine(bot, request, headers)).toBe(202);
  return received(bot, before);
}
function unchanged(system: string) {
  expect(system).not.toMatch(/No phone is connected to Murage|No phone is set up for phone tools|Phone tools are (off|not available)|Settings → Phone and other devices|suggest USB debugging/);
}
function advised(system: string, expected = pairing) {
  expect.soft(system.split("\n").filter(line => line.includes("When the owner asks for something on their phone"))).toEqual([expected]);
}

describe.skipIf(process.platform === "win32")("connecting a missing phone from the computer", () => {
  registerPhoneFixture({ withoutPhones: true, instrumentationSource: `
    BUILT_IN_DRIVERS.push(makeAskDriver('noPhoneMount'));
    cfg.instances.unsupported={...cfg.instances.tools, driver:'noPhoneMount'};
    cfg.instances.text={...cfg.instances.tools, environment:{FAKE_ASK_DIR:askDir}};
    // Observe registry access, simulate an unavailable offer, and start a linked contact's line as in owner-mask-1023.
    registerHooks({ load(url, context, next) {
      const loaded = next(url, context);
      if (!url.endsWith('/server/index.ts')) return loaded;
      const task = 'const task = store.createTask(bot.id, typeof body.title === "string" ? body.title : undefined);';
      const source = String(loaded.source)
        .replace('function phoneRegistryNow(): PhoneRegistry | null {', head => head + ' process.getBuiltinModule("node:fs").writeFileSync(process.env.MURAGE_DATA_DIR+"/ask/registry-read","");')
        .replaceAll('cloudRole: process.env.MURAGE_CLOUD_ROLE, launchProof: launchProofPresent', \`
          cloudRole: process.getBuiltinModule("node:fs").existsSync(process.env.MURAGE_DATA_DIR+"/ask/cloud-home") ? "home" : process.env.MURAGE_CLOUD_ROLE,
          launchProof: launchProofPresent && !process.getBuiltinModule("node:fs").existsSync(process.env.MURAGE_DATA_DIR+"/ask/launch-proof")\`)
        .replace('function phonesOfferedNow(): boolean {', head => head + ' if(process.getBuiltinModule("node:fs").existsSync(process.env.MURAGE_DATA_DIR+"/ask/unavailable")) return false;')
        .replace(task, task + \`
          if (task && body.title === 'Phone contact') {
            const id = observeVerifiedHuman({platform:'telegram',authorityId:'fixture',userId:task.threadId,connectionId:'fixture'});
            linkHumanBinding(ownerMemoryTicket(),{bindingId:id,expectedRevision:1,as:'person'});
            bindHumanThread(task.threadId,resolveHumanBinding(id));
            const text = ${JSON.stringify(request)};
            const userMessage = store.appendMessage(task.threadId,{role:'user',kind:'text',text,origin:'unproven'});
            setTimeout(() => void startTurn(bot.id,text,{threadId:task.threadId,notOwnerAudience:true,commsDepth:1,userMessage}),0);
          }
        \`);
      return {...loaded, source};
    }});
  ` });

  it("explains pairing on the owner's desktop before the first registration, even without a grant", async () => {
    const bot = await createBot("Desktop");
    advised(await prompt(bot));
    expect(existsSync(join(askDir(), "registry-read"))).toBe(true);
    expect((await api("PATCH", `/api/bots/${bot.id}`, { phoneApps: {} })).status).toBe(200);
    advised(await prompt(bot));
  }, 90000);

  it("ignores a demo pairing, stays silent with a paired phone with or without access, and explains again after removal", async () => {
    const bot = await createBot("Timer");
    const door = await openPhoneDoor(fixture.info.url, DOOR);
    try {
      const demo = await door.pair("demo");
      expect((await demo.toolsToken()).status).toBe(403);
      const demoOnly = await prompt(bot);
      advised(demoOnly);
      const phone = await door.pair("own");
      expect(await prompt(bot)).toBe(demoOnly); // Paired for chat, before enabling Phone for your bots.
      const signed = await phone.toolsToken();
      expect(signed.status).toBe(200);
      const valid = JSON.parse(readFileSync(join(import.meta.dirname, "../apps/mobile/contract/phone-jobs.json"), "utf8")).registration.valid;
      expect((await phone.bearer(signed.body.token, "PUT", "/api/phones/self", valid)).status).toBe(200);
      const paired = await prompt(bot);
      expect(paired).toContain(PHONE_COPY.instructionUnmarked);
      unchanged(paired);
      const fromPhone = await prompt(bot, phoneDoor(phone.deviceId));
      expect(fromPhone).toContain(ASKING_LINE);
      unchanged(fromPhone);
      expect((await api("PATCH", `/api/bots/${bot.id}`, { phoneApps: {} })).status).toBe(200);
      const denied = await prompt(bot);
      expect(denied).not.toContain(PHONE_COPY.instructionUnmarked);
      unchanged(denied);
      expect(demoOnly.replace(pairing + "\n", "")).toBe(denied);
      expect((await api("POST", "/api/phones/revoke", { deviceId: phone.deviceId, reason: "removed" }, phoneDoor(phone.deviceId))).status).toBe(200);
      expect((await phone.bearer(signed.body.token, "PUT", "/api/phones/self", valid)).status).toBe(403);
      const removed = await prompt(bot);
      advised(removed);
      expect(removed).toBe(demoOnly);
    } finally { await door.close(); }
  }, 120000);

  async function setTools(phoneTools: boolean) {
    expect((await api("PATCH", "/api/config", { features: { phoneTools } })).status).toBe(200);
  }

  it.each(["off", "unavailable", "cloud-home", "launch-proof"])("never reads the phone registry when tools are %s", async state => {
    const bot = await createBot("Switch");
    const noGrant = await createBot("No grant");
    expect((await api("PATCH", `/api/bots/${noGrant.id}`, { phoneApps: {} })).status).toBe(200);
    await setTools(state === "unavailable");
    if (state !== "off") arm(state);
    try {
      if (state === "cloud-home" || state === "launch-proof") expect((await api("GET", "/api/phones/offered")).body.blocked).toBe(state);
      rmSync(join(askDir(), "registry-read"), { force: true });
      const system = await prompt(bot);
      if (state === "off") {
        advised(system, guidance(off));
        expect(turns(bot.threadId)[0].phoneJobs).toBeUndefined();
        advised(await prompt(noGrant), guidance(off));
      } else unchanged(system);
      expect(existsSync(join(askDir(), "registry-read"))).toBe(false);
    } finally {
      rmSync(join(askDir(), state), { force: true });
      await setTools(true);
    }
  }, 60000);

  describe.each([true, false])("phone tools enabled = %s", enabled => {
    async function subject(name: string, instance?: string) {
      const bot = await createBot(name, true, instance);
      if (!enabled) await setTools(false);
      return bot;
    }
    afterEach(() => setTools(true));

    it("keeps the asking phone's line when that phone has no phone tools", async () => {
      const system = await prompt(await subject("Phone"), phoneDoor(PHONE_C));
      expect(system).toContain(ASKING_LINE);
      if (enabled) unchanged(system);
      else expect(system).toContain(off);
    }, 60000);

    it("does not assume an unknown sender device is a computer", async () => {
      unchanged(await prompt(await subject("Unknown device"), unnamedDoor));
    }, 60000);

    it.each(["text", "unsupported"])("stays silent on an engine without a phone mount (%s)", async instance => {
      unchanged(await prompt(await subject("Engine", instance)));
    }, 60000);

    it("stays silent for a guest", async () => {
      unchanged(await prompt(await subject("Guest"), { "x-test-bare-loopback": "1", "x-murage-door-token": DOOR }));
    }, 60000);

    it("stays silent for another person's turn without the owner's profile proof", async () => {
      const { "x-murage-paired-profile": _proof, ...unsigned } = phoneDoor(PHONE_C, "browser");
      unchanged(await prompt(await subject("Other"), unsigned));
    }, 60000);

    it("stays silent in a room", async () => {
      const bot = await subject("Member");
      const room = (await api("POST", "/api/groups", { name: "Room", memberIds: [bot.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: bot.id } } })).body.group;
      expect((await api("POST", `/api/groups/${room.id}/messages`, { text: request })).status).toBe(202);
      unchanged(await received({ id: bot.id, threadId: room.threadId }));
    }, 60000);

    it("stays silent on a routine run", async () => {
      const bot = await subject("Routine");
      const { routine } = (await api("POST", "/api/routines", { botId: bot.id, name: "Timer", prompt: request, enabled: false, schedule: { type: "once", at: Date.now() + 3600000 } })).body;
      const { run } = (await api("POST", `/api/routines/${routine.id}/run`, {})).body;
      let threadId = "";
      await expect.poll(async () => threadId = (await api("GET", "/api/routines")).body.runs.find((r: any) => r.id === run.id)?.threadId, { timeout: 30000 }).toBeTruthy();
      unchanged(await received({ id: bot.id, threadId }));
    }, 60000);

    it("stays silent for a linked contact", async () => {
      const bot = await subject("Contact");
      const { task } = (await api("POST", `/api/bots/${bot.id}/tasks`, { title: "Phone contact" })).body;
      unchanged(await received({ id: bot.id, threadId: task.threadId }));
    }, 60000);

    it("stays silent outside an owner's private chat", async () => {
      const bot = await subject("Shared");
      writeFileSync(join(askDir(), "not-private"), bot.threadId);
      const system = await prompt(bot);
      if (enabled) expect(system).toContain(PHONE_COPY.withheldNotPrivate);
      unchanged(system);
    }, 60000);

    it("stays silent on a handover to another bot", async () => {
      const lead = await createBot("Lead"), target = await subject("Target");
      await holdTurn(lead, "Delegate a task", desktop);
      try {
        const agents = JSON.parse(readFileSync(join(askDir(), "agents-env.json"), "utf8"));
        expect((await api("POST", "/api/internal/delegate-bot", {
          fromBotId: lead.id, fromThreadId: lead.threadId, toBotId: target.id, message: request, depth: 0,
        }, { authorization: `Bearer ${agents.MURAGE_COMMS_TOKEN}` })).status).toBe(200);
      } finally { release(); await idle(lead.id); }
      unchanged(await received(target));
    }, 60000);
  });

  it("does not mistake an unavailable registry for an empty one", async () => {
    const bot = await createBot("Unavailable");
    const file = join(fixture.info.dataDir, TOMBSTONE_FILE);
    writeFileSync(file, "unreadable");
    try { unchanged(await prompt(bot)); } finally { rmSync(file); }
  }, 60000);

  it("still answers without pairing advice if a registry row cannot be read", async () => {
    const bot = await createBot("Unreadable");
    expect((await api("GET", "/api/phones")).status).toBe(200);
    const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { timeout: 5000 });
    try {
      db.prepare("INSERT INTO phone_registrations VALUES (?, ?, ?)").run(PHONE_C, "{", Date.now());
      unchanged(await prompt(bot));
      unchanged(await prompt(bot, phoneDoor(PHONE_C, "browser")));
    } finally {
      db.prepare("DELETE FROM phone_registrations WHERE device_id=?").run(PHONE_C);
      db.close();
    }
  }, 60000);
});
