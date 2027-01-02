// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// H202 Telegram re-offer (MAIN-RULING on QUESTION :24936 (1)). Owners: fix and witness = q1026-tgreoffer; ruling = MAIN;
// the A-W6 setup it reuses = q1026-carried-a (aw6-telegram-old-offer-api.test.ts). On the started server, through the real
// Telegram intake and the production channel wiring (server/index.ts channelApprovalActions): a No limits chief's wipe card is
// offered to the owner's DM, then its held evidence is the other fingerprint version's, so the release guard renews the card
// (server/decision/implementation.ts commitPresentation, new message id) when Allow is tapped. Every answer is a tap:
//   R1 the renewed card is offered to the DM, once;            R2 a tap on the OLD offer delivers nothing and is refused;
//   R3 Allow on the NEW offer delivers exactly once;           R4 a renewed card already answered in the app is not offered;
//   R6 a renewal whose target changed category offers the NEW warning (never the old card's), once, and its Allow delivers once.
// The fake Claude CLI never executes the command; a delivery is its 'permission: allowed' line.
import { existsSync, mkdtempSync, readFileSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../../scripts/control-murage.ts";
import { removeTempDir } from "../testing/cleanup.ts";
import { raiseLevel } from "../testing/raise-level.ts";

let fixture: VerificationServer, headers: Record<string, string> = {}, cwd = "";
async function api(method: string, path: string, body?: unknown) {
  const response = await fetch(new URL(path, fixture.info.url), { method,
    headers: { "content-type": "application/json", ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : {} };
}
async function ok(method: string, path: string, body?: unknown) {
  const result = await api(method, path, body);
  if (result.status >= 300) throw new Error(`setup: ${method} ${path} answered ${result.status} ${JSON.stringify(result.body)}`);
  return result.body;
}
const user = { id: 778, is_bot: false };
const chat = { id: 778, type: "private" };
const rows: unknown[] = [];
const push = (update: object) => {
  rows.push(update);
  const dir = join(fixture.info.dataDir, "telegram-fixture");
  writeFileSync(join(dir, "updates.tmp"), JSON.stringify(rows));
  renameSync(join(dir, "updates.tmp"), join(dir, "updates.json"));
};
const lines = (name: string): any[] => {
  const file = join(fixture.info.dataDir, "telegram-fixture", name);
  return existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line)) : [];
};
const channelRuns = async () => ((await ok("GET", "/api/routines")).runs as any[]).filter(run => run.triggerSource === "channel");
const messages = async (threadId: string): Promise<any[]> => (await ok("GET", `/api/threads/${threadId}/messages?limit=80`)).messages;
const delivered = async (threadId: string) => (await messages(threadId)).filter(message => message.text === "permission: allowed").length;
const openCards = async (threadId: string) => (await messages(threadId)).filter(message => message.card?.requestHandle && !message.card.answered && !message.card.dismissed);
const allow = (keyboard: any): string => (keyboard.inline_keyboard as any[]).flat().find((button: any) => /:a$/.test(button.callback_data)).callback_data;
let update = 10;
/** A tap on the offer that `messageId` carries (the fake numbers sent messages 1, 2, ... in sent.jsonl order). */
async function tap(data: string, messageId: number) {
  const answered = lines("callbacks.jsonl").length;
  push({ update_id: ++update, callback_query: { id: `fixture-tap-${update}`, from: user, chat_instance: "fixture-chat", data,
    message: { message_id: messageId, date: 1_700_000_000 + update, chat } } });
  await expect.poll(() => lines("callbacks.jsonl").length, { timeout: 30_000, interval: 200 }).toBe(answered + 1);
}

let chiefId = "";
const approvalOffers = () => lines("sent.jsonl").flatMap((sent, index) => String(sent.text).includes("requests approval") ? [index + 1] : []);
function telegramFixture(provider = "") {
  beforeAll(async () => {
    rows.length = 0;
    headers = {};
    cwd = mkdtempSync(join(tmpdir(), "h202-telegram-"));
    // The asked command is read per ask from this file (R6 retargets it); the fake CLI never runs it.
    writeFileSync(join(cwd, "perm-input.json"), JSON.stringify({ command: "rm -rf /", cwd }));
    fixture = await launchVerificationServer(process.env, undefined, {
      instrumentationSource: `
        import { appendFileSync, mkdirSync } from 'node:fs';
        import { join } from 'node:path';
        process.env.FAKE_CLAUDE_PERM_TOOL = 'Bash';
        process.env.FAKE_CLAUDE_PERM_INPUT_FILE = ${JSON.stringify(join(cwd, "perm-input.json"))};
        const dir = process.env.FAKE_TELEGRAM_DIR = join(process.env.MURAGE_DATA_DIR, 'telegram-fixture');
        mkdirSync(dir, { recursive: true });
        await import(${JSON.stringify(new URL("../testing/telegram-fetch-preload.mjs", import.meta.url).href)});
        ${provider}
        // Record what the channel offers (a sendMessage with buttons) and every tap it answers.
        const upstream = globalThis.fetch;
        globalThis.fetch = (input, init) => {
          const url = String(input);
          if (url.startsWith('https://api.telegram.org/bot') && url.endsWith('/sendMessage')) {
            const message = JSON.parse(init.body);
            if (message.reply_markup) appendFileSync(join(dir, 'keyboards.jsonl'), JSON.stringify(message.reply_markup) + '\\n');
          }
          if (url.startsWith('https://api.telegram.org/bot') && url.endsWith('/answerCallbackQuery')) {
            appendFileSync(join(dir, 'callbacks.jsonl'), JSON.stringify({ text: JSON.parse(init.body).text ?? '' }) + '\\n');
            return Promise.resolve(Response.json({ ok: true, result: true }));
          }
          return upstream(input, init);
        };
      `,
    });
    headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await ok("GET", "/api/desktop-secret")).secret };
    const model = (await ok("GET", "/api/instances")).instances.find((entry: any) => entry.instanceId === "verification").models.options[0].id;
    const chief = (await ok("POST", "/api/bots", { name: "Wipe fixture chief", modelSelection: { instanceId: "verification", model } })).bot;
    await ok("PATCH", `/api/bots/${chief.id}`, { computer: "off", browser: false, composio: false, chiefOfStaff: true, chiefScope: "workspace", autoReview: "off" });
    chiefId = chief.id;
    await ok("PATCH", "/api/config", { telegram: { botToken: "123:abcdefghijklmnopqrstuvwxyz123456" } });
    const pair = await ok("POST", "/api/telegram/pair", { targetBotId: chief.id });
    push({ update_id: 1, message: { message_id: 1, date: 1_700_000_001, text: `/pair ${pair.code}`, from: user, chat } });
    for (const deadline = Date.now() + 20_000; !(await ok("GET", "/api/telegram/status")).paired;) {
      if (Date.now() > deadline) throw new Error("setup: Telegram never paired");
      await new Promise(resolve => setTimeout(resolve, 200));
    }
    const binding = (await ok("POST", "/api/memory/action", { action: "humans" })).bindings[0];
    await ok("POST", "/api/memory/action", { action: "human-link", bindingId: binding.id, expectedRevision: binding.revision, as: "owner" });
  }, 120_000);
  afterAll(async () => { await fixture?.close(); if (cwd) await removeTempDir(cwd); });
}

describe.skipIf(process.platform === "win32")("H202 Telegram re-offer of a renewed wipe card", () => {
  telegramFixture();
  /** Opens a wipe card in the channel thread, waits for its offer, and holds its evidence under fingerprint version 4. */
  async function heldWipe(threadId: string, marker: string, keyboardsBefore: number) {
    if ((await api("POST", `/api/bots/${chiefId}/messages`, { threadId, text: `__fixture_permission_tool__ ${marker}` })).status !== 202) throw new Error("setup: turn not accepted");
    await expect.poll(async () => (await openCards(threadId)).length, { timeout: 30_000, interval: 200 }).toBe(1);
    const [card] = await openCards(threadId);
    await expect.poll(() => lines("keyboards.jsonl").length, { timeout: 30_000, interval: 200 }).toBe(keyboardsBefore + 1);
    const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { timeout: 5_000 });
    try {
      const row = db.prepare("SELECT id, evidence FROM approval_records WHERE thread_id=? AND state='open'").get(threadId) as { id: string; evidence: string };
      const payload = JSON.parse(row.evidence), held = payload.releaseEvidence?.inspection?.wipes;
      if (!held?.length) throw new Error(`setup: no held wipe evidence ${row.evidence.slice(0, 300)}`);
      payload.releaseEvidence.inspection.wipes = held.map((wipe: { fingerprint: string }) => {
        const print = JSON.parse(wipe.fingerprint);
        if (print.version !== 5) throw new Error(`setup: held fingerprint version ${print.version}`);
        return { ...wipe, fingerprint: JSON.stringify({ ...print, version: 4 }) };
      });
      db.prepare("UPDATE approval_records SET evidence=? WHERE id=?").run(JSON.stringify(payload), row.id);
    } finally { db.close(); }
    return { card, allowData: allow(lines("keyboards.jsonl")[keyboardsBefore]) };
  }
  let threadId = "";

  it("H202 R1-R3: the renewed card is offered once; the old offer stays refused; Allow on the new offer delivers exactly once", async () => {
    push({ update_id: 2, message: { message_id: 2, date: 1_700_000_002, text: "H202_TELEGRAM_HELLO hello", from: user, chat } });
    await expect.poll(async () => {
      const run = (await channelRuns()).find(item => String(item.prompt ?? "").includes("H202_TELEGRAM_HELLO"));
      threadId = run?.threadId ?? "";
      return run && !["queued", "running", "waiting"].includes(run.status);
    }, { timeout: 30_000, interval: 200 }).toBe(true);
    const raised = await raiseLevel(async (method, path, body) => await api(method, path, body), chiefId, { noLimits: true, acknowledgeNoLimits: true });
    if (raised.status !== 200) throw new Error(`setup: raising to No limits answered ${raised.status} ${JSON.stringify(raised.body)}`);
    const { card: oldCard, allowData: oldAllow } = await heldWipe(threadId, "H202_WIPE_ONE", 0);
    if (approvalOffers().length !== 1) throw new Error(`setup: ${approvalOffers().length} approval offers sent`);
    const oldOffer = approvalOffers()[0]!;

    // Allow tapped on the offer: the release guard renews the card (nothing delivered) and that card is offered.
    await tap(oldAllow, oldOffer);
    await expect.poll(async () => (await openCards(threadId)).filter(message => message.id !== oldCard.id).length, { timeout: 30_000, interval: 200 }).toBe(1);
    const [newCard] = await openCards(threadId);
    expect(await delivered(threadId)).toBe(0);
    // R1: offered, once (a further poll cycle sends no second copy; 3 s bounds the count, it times nothing).
    await expect.poll(() => lines("keyboards.jsonl").length, { timeout: 30_000, interval: 200 }).toBe(2);
    await new Promise(resolve => setTimeout(resolve, 3_000));
    expect(lines("keyboards.jsonl").length).toBe(2);
    expect(approvalOffers()).toHaveLength(2);
    const newAllow = allow(lines("keyboards.jsonl")[1]);
    expect(newAllow).not.toBe(oldAllow);
    const newOffer = approvalOffers()[1]!;

    // R2: the OLD offer tapped again is refused and delivers nothing; the renewed card stays the one open card.
    await tap(oldAllow, oldOffer);
    await new Promise(resolve => setTimeout(resolve, 2_000));
    expect(lines("callbacks.jsonl").at(-1).text).toBe("This approval is expired, changed, or already answered. Review it in Murage.");
    expect(await delivered(threadId)).toBe(0);
    expect((await openCards(threadId)).map(message => message.id)).toEqual([newCard.id]);

    // R3: Allow tapped on the NEW offer delivers exactly once.
    await tap(newAllow, newOffer);
    await expect.poll(async () => await delivered(threadId), { timeout: 30_000, interval: 200 }).toBe(1);
    await new Promise(resolve => setTimeout(resolve, 2_000));
    expect(await delivered(threadId)).toBe(1);
    expect(await openCards(threadId)).toEqual([]);
  }, 150_000);

  // R4 guards unchanged production: base never offers a renewal, so it is GREEN there. Four layers keep an answered renewal
  // off the DM (open-card index, answered/dismissed filter and live ask in pending(), the open record in durableChannelApproval);
  // with all four removed for renewals only, the publish after resuming offers it and :191 sees one keyboard too many.
  it("H202 R4: a renewed card answered in the app before the DM polls again is not offered", async () => {
    if (!threadId) throw new Error("setup: R1-R3 did not open the channel thread");
    const before = lines("keyboards.jsonl").length;
    const { card: oldCard } = await heldWipe(threadId, "H202_WIPE_TWO", before);
    // The DM is paused, so nothing is offered while the card is renewed and answered in the app.
    await ok("POST", "/api/remote-control", { channel: "telegram", paused: true });
    await api("POST", `/api/threads/${threadId}/respond`, { requestHandle: oldCard.card.requestHandle, action: "allow" });
    await expect.poll(async () => (await openCards(threadId)).filter(message => message.id !== oldCard.id).length, { timeout: 30_000, interval: 200 }).toBe(1);
    const [renewed] = await openCards(threadId);
    const denied = await api("POST", `/api/threads/${threadId}/respond`, { requestHandle: renewed.card.requestHandle, action: "deny" });
    if (denied.status !== 200) throw new Error(`setup: in-app Deny answered ${denied.status} ${JSON.stringify(denied.body)}`);
    await expect.poll(async () => (await openCards(threadId)).length, { timeout: 30_000, interval: 200 }).toBe(0);
    await ok("POST", "/api/remote-control", { channel: "telegram", paused: false });
    // A DM after resuming makes the channel poll (and publish) again; the answered renewal gets no keyboard.
    push({ update_id: ++update, message: { message_id: 90, date: 1_700_000_090, text: "H202_TELEGRAM_AFTER hello", from: user, chat } });
    await expect.poll(async () => (await channelRuns()).some(item => String(item.prompt ?? "").includes("H202_TELEGRAM_AFTER")), { timeout: 30_000, interval: 200 }).toBe(true);
    await new Promise(resolve => setTimeout(resolve, 3_000));
    expect(lines("keyboards.jsonl").length).toBe(before + 1);
    expect(await delivered(threadId)).toBe(1);
  }, 150_000);

  it("H202 R5: Allows racing on the OLD card renew it once and never deliver for the renewed card's evidence", async () => {
    if (!threadId) throw new Error("setup: R1-R3 did not open the channel thread");
    const { card: oldCard } = await heldWipe(threadId, "H202_WIPE_THREE", lines("keyboards.jsonl").length);
    // Four in-app Allows on the old card at once: the first renews it, the rest must deliver nothing. A guard: here the later
    // ones are refused at the display live check, before deliverAnswer, so this does not reach the race its index.ts guard covers.
    await Promise.all([0, 1, 2, 3].map(() => api("POST", `/api/threads/${threadId}/respond`, { requestHandle: oldCard.card.requestHandle, action: "allow" })));
    await expect.poll(async () => (await openCards(threadId)).filter(message => message.id !== oldCard.id).length, { timeout: 30_000, interval: 200 }).toBe(1);
    await new Promise(resolve => setTimeout(resolve, 2_000));
    expect(await delivered(threadId)).toBe(1);
    const [renewed] = await openCards(threadId);
    expect(renewed?.id).not.toBe(oldCard.id);
    if ((await api("POST", `/api/threads/${threadId}/respond`, { requestHandle: renewed.card.requestHandle, action: "deny" })).status !== 200) throw new Error("setup: closing Deny refused");
  }, 150_000);

});

describe.skipIf(process.platform === "win32")("H202 Telegram re-offer of a renewal whose wipe target changed", () => {
  // Its own server and channel thread, so R6 reaches its assertions whether or not R1-R5 passed (base RED is its own).
  telegramFixture();
  beforeAll(async () => { await ok("POST", "/api/memory/action", { action: "configure", mode: "off" }); });
  // ASTRA 9b9fefd520: the renewal refreshed the evidence but kept the old card's warning (action.held), which is what Telegram
  // shows (server/index.ts channelApprovalActions summary). The target is a link the command follows: the whole filesystem when
  // the card is offered, the fixture home (the server's HOME, a temp folder) when Allow is tapped. Nothing is ever executed.
  it("H202 R6: a renewal whose wipe target changed offers the new warning, never the old one, and its Allow delivers once", async () => {
    push({ update_id: ++update, message: { message_id: update, date: 1_700_000_000 + update, text: "H202_TELEGRAM_RETARGET hello", from: user, chat } });
    let threadId = "";
    await expect.poll(async () => {
      const run = (await channelRuns()).find(item => String(item.prompt ?? "").includes("H202_TELEGRAM_RETARGET"));
      threadId = run?.threadId ?? "";
      return { status: run?.status, settled: !!run && !["queued", "running", "waiting"].includes(run.status) };
    }, { timeout: 30_000, interval: 200 }).toMatchObject({ settled: true });
    const raised = await raiseLevel(async (method, path, body) => await api(method, path, body), chiefId, { noLimits: true, acknowledgeNoLimits: true });
    if (raised.status !== 200) throw new Error(`setup: raising to No limits answered ${raised.status} ${JSON.stringify(raised.body)}`);
    const link = join(cwd, "h202-target");
    symlinkSync("/", link);
    writeFileSync(join(cwd, "perm-input.json"), JSON.stringify({ command: `rm -rf ${link}/`, cwd }));
    const keyboardsBefore = lines("keyboards.jsonl").length, deliveredBefore = await delivered(threadId);
    if ((await api("POST", `/api/bots/${chiefId}/messages`, { threadId, text: "__fixture_permission_tool__ H202_WIPE_RETARGET" })).status !== 202) throw new Error("setup: turn not accepted");
    await expect.poll(async () => (await openCards(threadId)).length, { timeout: 30_000, interval: 200 }).toBe(1);
    const [oldCard] = await openCards(threadId);
    await expect.poll(() => lines("keyboards.jsonl").length, { timeout: 30_000, interval: 200 }).toBe(keyboardsBefore + 1);
    const oldAllow = allow(lines("keyboards.jsonl")[keyboardsBefore]), oldOffer = approvalOffers().at(-1)!;
    const oldText = String(lines("sent.jsonl")[oldOffer - 1].text);
    if (!oldText.includes("This would wipe the whole filesystem")) throw new Error(`setup: first offer ${oldText}`);

    // The link now names the fixture home; Allow on the old offer renews the card for that target.
    unlinkSync(link);
    symlinkSync(fixture.info.dataDir, link);
    await tap(oldAllow, oldOffer);
    await expect.poll(async () => (await openCards(threadId)).filter(message => message.id !== oldCard.id).length, { timeout: 30_000, interval: 200 }).toBe(1);
    const [renewed] = await openCards(threadId);
    expect(await delivered(threadId)).toBe(deliveredBefore);
    // The renewed card itself carries the changed target's warning (checked before the channel offer it feeds).
    expect(renewed.card.held).toContain("your whole home folder");
    await expect.poll(() => lines("keyboards.jsonl").length, { timeout: 30_000, interval: 200 }).toBe(keyboardsBefore + 2);
    const newOffer = approvalOffers().at(-1)!, newText = String(lines("sent.jsonl")[newOffer - 1].text);
    // The replacement describes the changed target's warning category, not the old card's.
    expect(newText).toContain("This would wipe your whole home folder");
    expect(newText).not.toContain("the whole filesystem");
    await new Promise(resolve => setTimeout(resolve, 3_000));
    expect(lines("keyboards.jsonl").length).toBe(keyboardsBefore + 2);

    // No stale Allow: the old offer delivers nothing; the new offer's Allow delivers exactly once.
    await tap(oldAllow, oldOffer);
    await new Promise(resolve => setTimeout(resolve, 2_000));
    expect(await delivered(threadId)).toBe(deliveredBefore);
    await tap(allow(lines("keyboards.jsonl")[keyboardsBefore + 1]), newOffer);
    await expect.poll(async () => await delivered(threadId), { timeout: 30_000, interval: 200 }).toBe(deliveredBefore + 1);
    await new Promise(resolve => setTimeout(resolve, 2_000));
    expect(await delivered(threadId)).toBe(deliveredBefore + 1);
    expect(await openCards(threadId)).toEqual([]);
  }, 150_000);
});

/** A suite on its own server whose driver answers Allow with the input in telegram-fixture/rewrite.json, when present. */
function permissionChangeSuite(title: string, tests: (openChannel: () => Promise<string>, raiseDefault: () => ReturnType<typeof raiseLevel>) => void) {
  describe.skipIf(process.platform === "win32")(title, () => {
    // Supply changed input at the driver boundary as in cause22-permission-hops.fixture. The real writer checks it.
    telegramFixture(`
      import { existsSync, readFileSync } from 'node:fs';
      process.env.FAKE_CLAUDE_PERM_STEPS_FILE = join(dir, 'steps.json');
      process.env.FAKE_CLAUDE_PERM_STEPS_OUT = join(dir, 'steps.jsonl');
      const { ClaudeDriver } = await import(${JSON.stringify(new URL("../drivers/claude.ts", import.meta.url).href)});
      const create = ClaudeDriver.create.bind(ClaudeDriver);
      ClaudeDriver.create = async (...args) => {
        const instance = await create(...args);
        const adapter = instance.decisionAdapter;
        return { ...instance, decisionAdapter: { ...adapter, respondToRequest(t, r, answer, options) {
          const file = join(dir, 'rewrite.json');
          if (answer.updatedInput && !existsSync(file)) appendFileSync(join(dir, 'handoff.jsonl'), JSON.stringify(answer.updatedInput.command) + '\\n');
          return adapter.respondToRequest(t, r, answer.behavior === 'allow' && existsSync(file)
            ? { ...answer, updatedInput: JSON.parse(readFileSync(file, 'utf8')) } : answer, options);
        } } };
      };
    `);
    const raiseDefault = () => raiseLevel(api, chiefId, { noLimits: true, acknowledgeNoLimits: true }, { conversations: false });
    let threadId = "";
    async function openChannel() {
      if (threadId) return threadId;
      expect((await raiseDefault()).status).toBe(200);
      push({ update_id: ++update, message: { message_id: update, date: 1_700_000_000 + update, text: "H202_PEER hello", from: user, chat } });
      await expect.poll(async () => {
        const run = (await channelRuns()).find(item => String(item.prompt ?? "").includes("H202_PEER"));
        threadId = run?.threadId ?? "";
        return run && !["queued", "running", "waiting"].includes(run.status);
      }, { timeout: 30_000, interval: 200 }).toBe(true);
      return threadId;
    }
    tests(openChannel, raiseDefault);
  });
}

for (const masked of [false, true]) permissionChangeSuite(`H202 Telegram re-offer after a permission change (masked=${masked})`, (openChannel, raiseDefault) => {
  it("H202 R7: a changed peer request at Ask shows its protected destination on the renewed offer", async () => {
    const threadId = await openChannel();
    const dir = join(fixture.info.dataDir, "telegram-fixture");
    const model = (await ok("GET", "/api/instances")).instances.find((entry: any) => entry.instanceId === "verification").models.options[0].id;
    const peer = (await ok("POST", "/api/bots", { name: "Fixture peer", modelSelection: { instanceId: "verification", model } })).bot;
    await ok("PATCH", `/api/bots/${peer.id}`, { computer: "off", browser: false, composio: false, autoReview: "off" });
    expect((await raiseLevel(api, peer.id, { noLimits: true, acknowledgeNoLimits: true })).status).toBe(200);
    const task = `/api/bots/${chiefId}/tasks/${threadId}`;
    await ok("POST", task, {});
    // The delegate starts in the active owner chat. Only the sending bot uses this steps file.
    writeFileSync(join(dir, "steps.json"), JSON.stringify({ messages: [[
      { tool: "mcp__agents__list_bots", via: "agents", input: {} },
      { tool: "mcp__agents__delegate_bot", via: "agents", input: { bot_id: chiefId, message: "__fixture_permission_tool__ H202_PEER_ASK" }, waitFor: "ready-for-peer" },
    ]] }));
    await ok("POST", `/api/bots/${peer.id}/messages`, { threadId: peer.threadId, text: "__fixture_permission_tool__ H202_PEER_SEND" });
    await expect.poll(() => lines("steps.jsonl").length, { timeout: 30_000 }).toBe(1);
    unlinkSync(join(dir, "steps.json"));
    writeFileSync(join(dir, "steps.jsonl"), '"ready-for-peer"\n');

    const offer = async (count: number) => {
      await expect.poll(() => lines("keyboards.jsonl").length, { timeout: 30_000, interval: 200 }).toBe(count);
      const id = approvalOffers()[count - 1]!;
      return { data: allow(lines("keyboards.jsonl")[count - 1]), id, text: lines("sent.jsonl")[id - 1].text };
    };
    const first = await offer(1);
    expect(first.text).toContain("whole filesystem");
    const command = "rm -rf ~/; echo fixture > /etc/hosts";
    writeFileSync(join(dir, "rewrite.json"), JSON.stringify({ command, cwd, ...(masked ? { password: "hidden field" } : {}) }));
    await tap(first.data, first.id);
    const second = await offer(2);
    expect(second.text).toContain("your whole home folder");
    expect.soft(second.text).toContain(command);
    expect(second.text).not.toContain("hidden field");
    unlinkSync(join(dir, "rewrite.json"));

    // This conversation inherits the live default. At Ask the retained input yields protected spans.
    await ok("PATCH", `/api/bots/${chiefId}`, { settingsScope: "defaults", noLimits: false, fullAccess: false, autoApprove: false });
    await tap(second.data, second.id);
    const third = await offer(3);
    const [renewed] = await openCards(threadId);
    const spans = [fixture.info.dataDir, "/etc/hosts"].join("\n");
    // A channel transcript masks sibling fields together when the input contains a redaction.
    expect.soft(renewed.card.detail).toBe(masked ? "«redacted»" : spans);
    expect.soft(renewed.card.subtitle).toContain(masked ? "«redacted»" : command);
    expect.soft(third.text).toContain(command);
    expect(third.text).not.toContain("hidden field");
    expect.soft(third.text).toContain(spans);
    expect.soft(renewed.card.held).toBe(renewed.card.detail);
    expect.soft(third.text).not.toContain("your whole home folder");
    await tap(second.data, second.id);
    expect(lines("callbacks.jsonl").at(-1).text).toContain("expired, changed, or already answered");
    expect(await delivered(threadId)).toBe(0);
    expect(approvalOffers()).toHaveLength(3);

    // After restoring No limits, the protected-destination card cannot stand in for the wipe warning.
    expect((await raiseDefault()).status).toBe(200);
    await tap(third.data, third.id);
    await expect.poll(async () => approvalOffers().length === 4 || await delivered(threadId) > 0, { timeout: 30_000 }).toBe(true);
    expect(await delivered(threadId)).toBe(0);
    const fourth = await offer(4);
    expect(fourth.text).toContain("your whole home folder");
    expect(fourth.text).toContain(command);
    expect(fourth.text).not.toContain("hidden field");
    await tap(third.data, third.id);
    expect(lines("callbacks.jsonl").at(-1).text).toContain("expired, changed, or already answered");
    expect(await delivered(threadId)).toBe(0);
    await tap(fourth.data, fourth.id);
    await expect.poll(() => delivered(threadId), { timeout: 30_000 }).toBe(1);
    await tap(fourth.data, fourth.id);
    expect(await delivered(threadId)).toBe(1);
    expect(await openCards(threadId)).toEqual([]);
    expect(approvalOffers()).toHaveLength(4);
    expect(lines("handoff.jsonl")).toEqual([command]);
  }, 150_000);
});

// R8: the renewal marks a cut rewrite (implementation.ts checkEntryRelease toolInputTruncated), which base never did; index.ts
// channelApprovalActions then keeps it off the channel. Its own server keeps it independent of R7.
permissionChangeSuite("H202 Telegram re-offer of a cut rewrite", openChannel => {
  it("H202 R8: a rewrite that no longer fits stays in the app", async () => {
    const threadId = await openChannel();
    const before = approvalOffers().length;
    await expect.poll(async () => (await ok("GET", "/api/bots?messages=0")).bots.find((bot: any) => bot.id === chiefId).busy, { timeout: 30_000 }).toBe(false);
    await ok("POST", `/api/bots/${chiefId}/messages`, { threadId, text: "__fixture_permission_tool__ H202_CUT" });
    await expect.poll(() => approvalOffers().length, { timeout: 30_000 }).toBe(before + 1);
    const [first] = await openCards(threadId);
    const file = join(fixture.info.dataDir, "telegram-fixture", "rewrite.json");
    writeFileSync(file, JSON.stringify({ command: "rm -rf ~/", description: "x".repeat(2200), cwd }));
    await tap(allow(lines("keyboards.jsonl").at(-1)), approvalOffers().at(-1)!);
    await expect.poll(async () => (await openCards(threadId)).some(row => row.id !== first.id), { timeout: 30_000 }).toBe(true);
    const [renewed] = await openCards(threadId);
    expect(renewed.card.toolInputTruncated).toBe(true);
    await new Promise(resolve => setTimeout(resolve, 3_000));
    expect(approvalOffers()).toHaveLength(before + 1);
    await ok("POST", `/api/threads/${threadId}/respond`, { requestHandle: renewed.card.requestHandle, action: "deny" });
  }, 90_000);
});
