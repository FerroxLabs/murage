// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later

import { stopEverywhereFromPhone } from "./testing/paired-phone-door.ts";
import { childExit, selfKillExit } from "./testing/self-kill.ts";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { setTimeout as sleep } from "node:timers/promises";
import { existsSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { TURN_INTERRUPTED_NOTE } from "./turn-outcome.ts";
import { openSse } from "./testing/sse.ts";
import { activeMessages, api, busyClaims, cardOnly, desktop, desktopProof, failure, fixture, flag, refuse, startFixture, words, zero } from "./testing/gateway-busy-resend-fixture.ts";

function expectCrash(point: string) {
  expect(readFileSync(flag("fixture-crash-hit"), "utf8")).toBe(point + ":" + fixture.child.pid);
}

describe("Desktop", () => {
  beforeAll(() => startFixture(false, false, true), 120_000);
  afterAll(async () => { await fixture?.close(); });

  it.each([
    ["H4 cached usage despite zero input", { ...failure, _meta: { usage: { ...zero, cachedReadTokens: 40 } } }, 8_000],
    ["H4 nested charge despite zero totals", { ...failure, upstream: { ...failure.upstream, charge: 0.01 }, usage: zero }, 8_000],
    ["H4 billed 503", { ...failure, usage: { ...zero, inputTokens: 500, costUsdTicks: 1e7 } }, 5_000],
    ["H5 over-cap reset on the failed result", { ...failure, usage: zero, resets_in_seconds: 90 }, 8_000],
    ["F4 over-cap reset in metadata", { ...failure, usage: zero, _meta: { retry_after: 90 } }, 8_000],
    ["H6 display-only status", { ...failure, upstream: { retry_after_s: 3 }, usage: zero }, 8_000],
  ] as const)("%s keeps the card and submits only the original prompt", async (_name, refusal, observationMs) => {
    const run = await refuse(refusal);
    await sleep(observationMs);
    expect(run.prompts()).toEqual([expect.objectContaining({ target: "primary", ordinal: 1, sameText: true })]);
    const cards = (await run.messages()).filter(row => row.tool?.busy);
    expect(cards).toHaveLength(1);
    expect(cards[0].tool.busy.retryAt).toBeUndefined();
  }, 40_000);

  it("HTTP 400 message limit exceeded stays a refusal", async () => {
    const run = await refuse({ ...failure, upstream: { http_status: 400, retry_after_s: 3 }, message: "message limit exceeded", usage: zero });
    await sleep(8_000);
    expect(run.prompts()).toHaveLength(1);
    expect(busyClaims(run.bot.threadId)).toHaveLength(0);
    expect((await activeMessages(run.bot.threadId)).some(row => row.tool?.name?.includes("message limit exceeded") || row.tool?.busy)).toBe(true);
  }, 35_000);

  it("a second free 503 shows one card and never sends a third prompt", async () => {
    const run = await refuse({ ...failure, usage: zero }, { repeat: true });
    await expect.poll(() => run.prompts().length, { timeout: 12_000 }).toBe(2);
    await expect.poll(async () => (await activeMessages(run.bot.threadId)).filter(row => row.tool?.busy).map(row => row.tool.busy.retryAt)).toEqual([undefined]);
    await sleep(3500);
    expect(run.prompts()).toHaveLength(2);
    expect(busyClaims(run.bot.threadId)).toHaveLength(1);
  }, 35_000);

  it("publishes the countdown before the busy card on the owner stream", async () => {
    const stream = await openSse(fixture.info.url + "/api/events", desktop);
    try {
      const run = await refuse({ ...failure, usage: zero }, { repeat: true });
      const first = await stream.until(frame => frame.threadId === run.bot.threadId && frame.message?.tool?.busy);
      expect(first.message.tool.busy.retryAt).toEqual(expect.any(Number));
      await expect.poll(() => run.prompts().length, { timeout: 12_000 }).toBe(2);
      await stream.until(frame => frame.threadId === run.bot.threadId && frame.message?.tool?.busy && frame.message.tool.busy.retryAt === undefined);
      expect(await cardOnly(run.bot.threadId)).toEqual([undefined]);
    } finally { stream.close(); }
  }, 35_000);

  describe.sequential("an eligible free 503", () => {
    const sendId = "fixture-resend-durable";
    let run: Awaited<ReturnType<typeof refuse>>;
    beforeEach(async () => {
      if (run) return;
      const sent = await refuse({ ...failure, upstream: { http_status: 503, retry_after_s: 7 }, usage: zero }, { sendId, successUsage: { ...zero, inputTokens: 2, outputTokens: 1, costUsdTicks: 25_000_000 } });
      await expect.poll(() => sent.prompts().length, { timeout: 12_000 }).toBe(2).catch(async cause => {
        const card = (await cardOnly(sent.bot.threadId)).map(at => at === undefined ? "manual" : "scheduled");
        const claims = busyClaims(sent.bot.threadId).map(row => row.state);
        throw new Error(`Desktop resend receipt: ${JSON.stringify({ card, claims, cancellation: sent.cancellation() })}`, { cause });
      });
      await expect.poll(async () => (await sent.messages()).some(row => row.text === "The fixture answer.")).toBe(true);
      run = sent;
    }, 40_000);

    it("the eligible free 503 submits again and keeps the assistant's answer", async () => {
      expect(run.prompts()).toHaveLength(2);
      expect(new Set(run.prompts().map(prompt => prompt.target))).toEqual(new Set(["primary"]));
      expect(run.prompts()[1].at - run.prompts()[0].at).toBeGreaterThanOrEqual(7_000);
      const rows = await activeMessages(run.bot.threadId);
      expect(rows.filter(row => row.role === "user")).toHaveLength(1);
      expect(rows.filter(row => row.text === "The fixture answer.")).toHaveLength(1);
      expect(rows.filter(row => row.tool?.busy)).toHaveLength(0);
      const accounting = readFileSync(flag("fixture-accounting.jsonl"), "utf8").trim().split("\n")
        .map(line => JSON.parse(line)).filter(row => row.threadId === run.bot.threadId).map(({ ok, charge }) => ({ ok, charge }));
      expect(accounting).toEqual([{ ok: false, charge: 0 }, { ok: true, charge: 0.0025 }]);
      expect(busyClaims(run.bot.threadId)).toEqual([{ state: "busy-spent" }]);
    }, 40_000);

    it("the spent resend survives a restart and does not submit a duplicate", async () => {
      expect(busyClaims(run.bot.threadId)).toEqual([{ state: "busy-spent" }]);
      await expect.poll(async () => (await api("GET", "/api/bots?messages=0")).bots.find((row: any) => row.id === run.bot.id)?.busy ?? false).toBe(false);
      await api("PATCH", `/api/bots/${run.bot.id}/tasks/${run.bot.threadId}`, { title: "Fill fixture history" });
      expect((await run.messages()).some(row => row.role === "user")).toBe(false);
      await fixture.restart();
      await desktopProof();
      await api("POST", `/api/bots/${run.bot.id}/messages`, { threadId: run.bot.threadId, text: words, sendId });
      await sleep(3500);
      expect(run.prompts()).toHaveLength(2);
      expect(busyClaims(run.bot.threadId)).toEqual([{ state: "busy-spent" }]);
    }, 40_000);
  });

  it("paired Stop everywhere cancels an idle busy retry before it submits again", async () => {
    const run = await refuse({ ...failure, upstream: { http_status: 503, retry_after_s: 7 }, usage: zero });
    await expect.poll(run.scheduled).toBe(true);
    await expect.poll(async () => (await api("GET", "/api/bots?messages=0")).bots.find((row: any) => row.id === run.bot.id).busy).toBeFalsy();
    const [retryAt] = await cardOnly(run.bot.threadId);
    expect(retryAt).toBeGreaterThan(Date.now());
    const stop = await stopEverywhereFromPhone(fixture.info.url, run.bot.id);
    const scheduled = await run.scheduled();
    await sleep(retryAt - Date.now() + 6000);
    expect({ stop, scheduled, prompts: run.prompts().length, cards: await cardOnly(run.bot.threadId) }).toEqual({
      stop: { status: 200, body: { ok: true, stopped: 0, unconfirmed: 0 } }, scheduled: false, prompts: 1, cards: [undefined],
    });
  }, 35_000);

  it("Stop during spend admission leaves one card and submits no second prompt", async () => {
    const run = await refuse({ ...failure, upstream: { http_status: 503, retry_after_s: 7 }, usage: zero });
    await expect.poll(async () => (await run.messages()).some(row => Number.isFinite(row.tool?.busy?.retryAt))).toBe(true);
    writeFileSync(flag("hold-admission"), "");
    try {
      await expect.poll(() => existsSync(flag("admission-entered")), { timeout: 12_000 }).toBe(true);
      await api("POST", `/api/bots/${run.bot.id}/interrupt`, { threadId: run.bot.threadId });
    } finally { unlinkSync(flag("hold-admission")); }
    await expect.poll(async () => (await activeMessages(run.bot.threadId)).filter(row => row.tool?.busy).map(row => row.tool.busy.retryAt)).toEqual([undefined]);
    await sleep(2000);
    expect(run.prompts()).toHaveLength(1);
  }, 35_000);

  it.each(["provider", "model", "connected apps"] as const)("rechecks %s during the countdown", async what => {
    const run = await refuse({ ...failure, upstream: { http_status: 503, retry_after_s: 7 }, usage: zero });
    const { bot } = run;
    await expect.poll(async () => (await run.messages()).some(row => row.tool?.busy), { timeout: 8_000 }).toBe(true);
    await expect.poll(async () => (await api("GET", "/api/bots?messages=0")).bots.find((row: any) => row.id === bot.id)?.busy ?? false).toBe(false);
    // the countdown is running when the change lands, so "no resend" is the change's doing, not a resend that never armed
    await expect.poll(run.scheduled, { timeout: 8_000 }).toBe(true);
    if (what === "provider") {
      await api("PATCH", `/api/bots/${bot.id}/tasks/${bot.threadId}`, { modelSelection: { instanceId: "other", model: "flux-auto" } });
    } else if (what === "model") {
      await api("PATCH", `/api/bots/${bot.id}/tasks/${bot.threadId}`, { modelSelection: { instanceId: "refusing", model: "claude-opus-5" } });
    } else {
      const changed = await api("PATCH", `/api/bots/${bot.id}`, { composio: true });
      expect(changed.bot.permissionRev ?? 0).toBe(bot.permissionRev ?? 0);
    }
    // the countdown ends either way (the resend goes, or the card stays without a time); count only once the bot is idle again,
    // so a resend to the other provider that lands late is counted here and not in the next row's prompt log
    await expect.poll(run.scheduled, { timeout: 20_000 }).toBe(false);
    await sleep(6_000);
    await expect.poll(async () => (await api("GET", "/api/bots?messages=0")).bots.find((row: any) => row.id === bot.id)?.busy ?? false).toBe(false);
    expect(run.prompts()).toHaveLength(1);
    expect((await run.messages()).filter(row => row.tool?.busy).map(row => row.tool.busy.retryAt)).toEqual([undefined]);
  }, 35_000);

  // ASTRA :33157 / MAIN-ASK :33175: the resend goes only to the endpoint the first send went to. During the countdown the
  // owner's shell startup file (then Check again) or the Fuigo home config.toml names another model host; the control
  // presses Check again with nothing changed.
  it.each([
    ["the owner's shell names another Fuigo host", "env", 1],
    ["the Fuigo config.toml names another host", "config", 1],
    ["an unchanged Fuigo host (control)", "same", 2],
  ] as const)("%s during the countdown", async (_name, which, sent) => {
    const moved = "https://models.example.invalid/v1", config = flag(join(".fuigo", "config.toml"));
    const startup = flag(".profile");
    const marker = flag("move-session-host");
    const run = await refuse({ ...failure, upstream: { http_status: 503, retry_after_s: 7 }, usage: zero });
    try {
      await expect.poll(run.scheduled, { timeout: 8_000 }).toBe(true);
      if (which === "env" && process.platform === "win32") {
        writeFileSync(marker, "", { flag: "wx" });
        await expect.poll(() => existsSync(flag("session-host-moved"))).toBe(true);
      } else if (which === "env") writeFileSync(startup, `export FUIGO_API_BASE_URL=${moved}\n`);
      if (which === "config") writeFileSync(config, `api_base_url = "${moved}"\n`);
      await api("GET", "/api/instances?fresh=1");
      // the countdown ends either way: the resend goes, or the card stays without a time
      await expect.poll(run.scheduled, { timeout: 20_000 }).toBe(false);
      if (sent === 2) await expect.poll(() => run.prompts().length, { timeout: 12_000 }).toBe(2);
      await sleep(6_000);
      console.log("prompts", which, JSON.stringify(run.prompts().map(({ ordinal, host }) => ({ ordinal, host }))));
      expect(run.prompts()).toHaveLength(sent);
      expect(run.prompts().map(prompt => prompt.host)).not.toContain(moved);
      if (sent === 1) expect(await cardOnly(run.bot.threadId)).toEqual([undefined]);
      else await expect.poll(async () => (await activeMessages(run.bot.threadId)).filter(row => row.tool?.busy)).toHaveLength(0);
    } finally {
      if (which === "env" && process.platform === "win32" && existsSync(marker)) {
        unlinkSync(marker);
        await expect.poll(() => existsSync(flag("session-host-restored"))).toBe(true);
      }
      for (const file of [startup, config]) rmSync(file, { force: true });
      await api("GET", "/api/instances?fresh=1");
    }
  }, 50_000);

  it.each(["provider", "model"] as const)("a restored %s still cancels the pending resend", async what => {
    const run = await refuse({ ...failure, upstream: { http_status: 503, retry_after_s: 7 }, usage: zero }, { taskPin: true });
    const { bot } = run;
    await expect.poll(async () => (await run.messages()).some(row => row.tool?.busy), { timeout: 8_000 }).toBe(true);
    await expect.poll(async () => (await api("GET", "/api/bots?messages=0")).bots.find((row: any) => row.id === bot.id)?.busy ?? false).toBe(false);
    const modelSelection = what === "provider" ? { instanceId: "other", model: "flux-auto" } : { instanceId: "refusing", model: "claude-opus-5" };
    await expect.poll(run.scheduled, { timeout: 8_000 }).toBe(true);
    await api("PATCH", `/api/bots/${bot.id}/tasks/${bot.threadId}`, { modelSelection });
    await api("PATCH", `/api/bots/${bot.id}/tasks/${bot.threadId}`, { modelSelection: { instanceId: "refusing", model: "flux-auto" } });
    // as above: count once the countdown has ended and the bot is idle, so a late resend is not missed
    await expect.poll(run.scheduled, { timeout: 20_000 }).toBe(false);
    await sleep(6_000);
    await expect.poll(async () => (await api("GET", "/api/bots?messages=0")).bots.find((row: any) => row.id === bot.id)?.busy ?? false).toBe(false);
    expect(run.prompts()).toEqual([expect.objectContaining({ target: "primary", ordinal: 1 })]);
    expect((await activeMessages(bot.threadId)).filter(row => row.tool?.busy).map(row => row.tool.busy.retryAt)).toEqual([undefined]);
  }, 35_000);

  it("H7 deletion holds the conversation across log collection", async () => {
    const run = await refuse({ ...failure, upstream: { http_status: 503, retry_after_s: 7 }, usage: zero });
    const { bot } = run;
    await expect.poll(async () => (await run.messages()).some(row => row.tool?.busy), { timeout: 8_000 }).toBe(true);
    await expect.poll(async () => (await api("GET", "/api/bots?messages=0")).bots.find((row: any) => row.id === bot.id)?.busy ?? false).toBe(false);
    writeFileSync(flag("hold-delete"), "");
    const removed = api("DELETE", `/api/bots/${bot.id}/tasks/${bot.threadId}`);
    try {
      await expect.poll(() => existsSync(flag("delete-entered"))).toBe(true);
      await sleep(9_000);
      expect(run.prompts()).toHaveLength(1);
    } finally { writeFileSync(flag("release-delete"), ""); await removed; }
    const db = new DatabaseSync(flag("messages.db"), { readOnly: true });
    try { expect(db.prepare("SELECT count(*) AS n FROM messages WHERE thread_id=?").get(bot.threadId)?.n).toBe(0); }
    finally { db.close(); }
  }, 35_000);

  it("a free 503 without a Flux wait keeps the existing busy card", async () => {
    const started = Date.now();
    const run = await refuse({ ...failure, upstream: { http_status: 503 }, usage: zero });
    await expect.poll(() => cardOnly(run.bot.threadId)).toEqual([undefined]);
    expect(Date.now() - started).toBeLessThan(65_000);
    await sleep(5_000);
    expect(run.prompts()).toHaveLength(1);
    expect(busyClaims(run.bot.threadId)).toHaveLength(0);
  }, 55_000);

  it.each(["claude-opus-5", "flux-auto"])("F1 %s submits one prompt under a spend hold", async model => {
    const run = await refuse({ ...failure, upstream: { http_status: 503, retry_after_s: 7 }, usage: zero }, { model });
    writeFileSync(flag("hold-spend"), "");
    try {
      const { pause } = await api("PUT", "/api/spend/limit", { monthlyLimitUsd: 100 });
      expect(pause.held).toContainEqual({ credentialId: "account", holds: [{ kind: "limit" }] });
      await sleep(14_000);
      expect(run.prompts()).toHaveLength(1);
      if (model === "claude-opus-5") expect(busyClaims(run.bot.threadId)).toHaveLength(0);
      expect((await activeMessages(run.bot.threadId)).filter(row => row.tool?.busy).map(row => row.tool.busy.retryAt)).toEqual([undefined]);
    } finally {
      unlinkSync(flag("hold-spend"));
      await api("PUT", "/api/spend/limit", { monthlyLimitUsd: null });
    }
  }, 40_000);

  it("F5 a failing rewind write leaves the original branch and one card", async () => {
    writeFileSync(flag("fail-rewind"), "");
    try {
      const run = await refuse({ ...failure, usage: zero });
      await expect.poll(() => existsSync(flag("rewind-attempted")), { timeout: 12_000 }).toBe(true);
      expect(run.prompts()).toHaveLength(1);
      await expect.poll(async () => (await activeMessages(run.bot.threadId)).filter(row => row.tool?.busy).map(row => row.tool.busy.retryAt)).toEqual([undefined]);
      const users = (await activeMessages(run.bot.threadId)).filter(row => row.role === "user");
      const original = (await run.messages()).find(row => row.role === "user" && row.text === words);
      expect(users.map(row => row.id)).toEqual([original.id]);
    } finally { unlinkSync(flag("fail-rewind")); }
  }, 35_000);

  it("F5 an owner send after a crash at the fork uses a fresh session", async () => {
    writeFileSync(flag("crash-after-fork"), "");
    try {
      const run = await refuse({ ...failure, usage: zero });
      await expect.poll(() => childExit(fixture.child), { timeout: 15_000 }).toEqual(selfKillExit);
      expectCrash("crash-after-fork");
      expect(run.prompts()).toHaveLength(1);
      await fixture.restart();
      await desktopProof();
      await api("POST", `/api/bots/${run.bot.id}/messages`, { threadId: run.bot.threadId, text: "A new fixture question." });
      await expect.poll(() => run.prompts().length, { timeout: 15_000 }).toBe(2);
      expect(run.prompts()[1].session).toBe("new");
    } finally { unlinkSync(flag("crash-after-fork")); }
  }, 55_000);

  it.each([
    ["F2 browser failed then ready", { browser: ["failed", "ready"] as [string, string] }],
    ["F2 browser ready then failed", { browser: ["ready", "failed"] as [string, string] }],
  ] as const)("%s submits one prompt and shows the card", async (_name, options) => {
    const run = await refuse({ ...failure, usage: zero }, options);
    await sleep(8_000);
    expect(run.prompts()[0].mounts).toContainEqual(expect.stringMatching(/browser/));
    expect(run.prompts()).toHaveLength(1);
    if (options.browser[0] === "failed") expect(busyClaims(run.bot.threadId)).toHaveLength(0);
    const rows = await activeMessages(run.bot.threadId);
    expect(rows.filter(row => row.tool?.busy).map(row => row.tool.busy.retryAt), JSON.stringify(rows.map(row => ({ role: row.role, tool: row.tool?.name })))).toEqual([undefined]);
  }, 40_000);

  it("F3 an owner edit keeps the free 503 card without a resend allowance", async () => {
    const run = await refuse({ ...failure, usage: zero }, { edit: true });
    await expect.poll(async () => (await activeMessages(run.bot.threadId)).filter(row => row.tool?.busy)).toHaveLength(1);
    await sleep(8_000);
    expect(run.prompts()).toHaveLength(1);
    expect(busyClaims(run.bot.threadId)).toHaveLength(0);
    expect((await activeMessages(run.bot.threadId)).filter(row => row.tool?.busy).map(row => row.tool.busy.retryAt)).toEqual([undefined]);
  }, 40_000);

  it("F6 two restarts mark a fork stranded after a waiting chip once and never send", async () => {
    writeFileSync(flag("crash-after-chip"), "");
    const notes = async (threadId: string) => (await activeMessages(threadId)).filter(row => row.tool?.name === TURN_INTERRUPTED_NOTE);
    try {
      const run = await refuse({ ...failure, usage: zero });
      await expect.poll(() => childExit(fixture.child), { timeout: 15_000 }).toEqual(selfKillExit);
      expectCrash("crash-after-chip");
      expect(run.prompts()).toHaveLength(1);
      for (let restart = 0; restart < 2; restart++) {
        await fixture.restart();
        await desktopProof();
        await expect.poll(async () => (await notes(run.bot.threadId)).length, { timeout: 10_000 }).toBe(1);
        expect(run.prompts()).toHaveLength(1);
      }
      await api("POST", `/api/bots/${run.bot.id}/messages`, { threadId: run.bot.threadId, text: "A new fixture question." });
      await expect.poll(() => run.prompts().length, { timeout: 15_000 }).toBe(2);
      expect(run.prompts()[1].session).toBe("new");
    } finally { unlinkSync(flag("crash-after-chip")); }
  }, 75_000);

  it("F6 a crash before the fork leaves the original card and creates no interruption note", async () => {
    writeFileSync(flag("crash-before-fork"), "");
    try {
      const run = await refuse({ ...failure, usage: zero });
      await expect.poll(() => childExit(fixture.child), { timeout: 15_000 }).toEqual(selfKillExit);
      expectCrash("crash-before-fork");
      await fixture.restart();
      await desktopProof();
      const rows = await activeMessages(run.bot.threadId);
      expect(rows.filter(row => row.tool?.name === TURN_INTERRUPTED_NOTE)).toHaveLength(0);
      expect(rows.filter(row => row.tool?.busy)).toHaveLength(1);
      expect(run.prompts()).toHaveLength(1);
    } finally { unlinkSync(flag("crash-before-fork")); }
  }, 55_000);

  it.each(["cut-after-claim", "cut-unknown-commit", "cut-rollback-fork"])("crash cut %s leaves one spent root and no replay", async cut => {
    writeFileSync(flag(cut), "");
    try {
      const run = await refuse({ ...failure, usage: zero });
      if (cut === "cut-after-claim") {
        await expect.poll(() => childExit(fixture.child), { timeout: 10_000 }).toEqual(selfKillExit);
        expectCrash(cut);
      }
      if (cut === "cut-rollback-fork") await expect.poll(() => existsSync(flag("fixture-rollback")), {timeout:10000}).toBe(true);
      if (cut === "cut-unknown-commit") await expect.poll(async () => (await activeMessages(run.bot.threadId)).filter(row => row.tool?.busy).map(row => row.tool.busy.retryAt)).toEqual([undefined]);
      await fixture.restart();
      await desktopProof();
      const db = new DatabaseSync(flag("messages.db"), {readOnly:true});
      try { expect(db.prepare("SELECT state FROM owner_limit_applications WHERE thread_id=?").all(run.bot.threadId)).toEqual([{state:"busy-spent"}]); }
      finally { db.close(); }
      // Opus M1: the start settles the spent root once its writes open (after the first health answer); a settled root never forks
      await expect.poll(() => {
        const settled = new DatabaseSync(flag("messages.db"), {readOnly:true});
        try { return settled.prepare("SELECT value FROM owner_limit_applications WHERE thread_id=?").all(run.bot.threadId); }
        finally { settled.close(); }
      }, {timeout:10000}).toEqual([{value:'{"settled":1}'}]);
      expect((await activeMessages(run.bot.threadId)).filter(row => row.role === "user")).toHaveLength(1);
      expect(await cardOnly(run.bot.threadId)).toEqual([undefined]);
      await sleep(3500);
      expect(run.prompts()).toHaveLength(1);
    } finally { unlinkSync(flag(cut)); }
  }, 55_000);

  it("crash cut after the second wire receipt recovers once with no third prompt", async () => {
    const run = await refuse({ ...failure, usage: zero }, {holdSecond:true});
    await expect.poll(() => run.prompts().length, {timeout:15000}).toBe(2);
    fixture.child.kill("SIGKILL");
    await expect.poll(() => fixture.child.signalCode).toBe("SIGKILL");
    for (let restart=0;restart<2;restart++) {
      await fixture.restart();
      await desktopProof();
      await expect.poll(async () => (await activeMessages(run.bot.threadId)).filter(row => row.tool?.name === TURN_INTERRUPTED_NOTE).length, {timeout:10000}).toBe(1);
      expect(run.prompts()).toHaveLength(2);
    }
  }, 65_000);

  it("a terminal retry notice joins the same prompt's complete failed accounting result", async () => {
    const run = await refuse({ stopReason: "failed", usage: zero }, { notice: { type: "exhausted", attempt: 1,
      upstream: { http_status: 503, retry_after_s: 3 } } });
    await expect.poll(async () => (await activeMessages(run.bot.threadId)).filter(row => row.text === "The fixture answer.").length,
      { timeout: 15_000 }).toBe(1);
    expect(run.prompts()).toHaveLength(2);
  }, 35_000);

  it("pinned Flux route presents the spend credential to ACP and submits twice", async () => {
    const bank = await api("GET", "/api/provider-connections");
    const connection = bank.connections.find((row: any) => row.id === "legacy-flux");
    expect(connection).toBeDefined();
    await api("POST", `/api/provider-connections/${connection.id}/refresh`, {});
    const run = await refuse({ ...failure, usage: zero }, {connectionId:connection.id});
    await expect.poll(() => run.prompts().length, {timeout:14000}).toBe(2);
    await expect.poll(async () => (await activeMessages(run.bot.threadId)).filter(row => row.text === "The fixture answer.").length).toBe(1);
  }, 40_000);

  // Round 7 witnesses (MAIN 02:23Z/02:27Z; Astra 1-5, Opus H1/H2/M1/M2/M3). Each names the review item it closes.
  const due7 = { ...failure, upstream: { http_status: 503, retry_after_s: 7 }, usage: zero };
  async function idle(botId: string) {
    await expect.poll(async () => (await api("GET", "/api/bots?messages=0")).bots.find((row: any) => row.id === botId)?.busy ?? false, { timeout: 15_000 }).toBe(false);
  }
  async function forget(threadId: string) {
    const source = (await activeMessages(threadId)).find(row => row.role === "user" && row.text === words);
    expect(source?.id, "the owner message was kept").toBeDefined();
    const id = `message:${threadId}:${source.id}`;
    const db = new DatabaseSync(flag("messages.db"), { readOnly: true });
    try {
      expect(db.prepare("SELECT id FROM memory_sources WHERE id=?").get(id)?.id, "the legacy store captured the kept line").toBe(id);
      await api("POST", "/api/memory/action", { action: "forget", kind: "source", id });
      expect(db.prepare("SELECT target_id FROM memory_tombstones WHERE target_type='source' AND target_id=?").get(id)?.target_id).toBe(id);
    } finally { db.close(); }
  }

  it("R7 Astra 1 / Opus M1: a crash after the wait, before the resend, shows the card at once after the start and never resends", async () => {
    writeFileSync(flag("crash-before-fork"), "");
    try {
      const run = await refuse({ ...failure, usage: zero });
      await expect.poll(() => childExit(fixture.child), { timeout: 15_000 }).toEqual(selfKillExit);
      expectCrash("crash-before-fork");
      await fixture.restart();
      await desktopProof();
      // at once: the first read after the start, no poll
      expect(await cardOnly(run.bot.threadId)).toEqual([undefined]);
      await sleep(4_000);
      expect(run.prompts()).toHaveLength(1);
      expect(await cardOnly(run.bot.threadId)).toEqual([undefined]);
    } finally { unlinkSync(flag("crash-before-fork")); }
  }, 55_000);

  it("R7 Astra 2: Stop during the held spend check of the original send, then a free 503, never resends", async () => {
    const pick = { instanceId: "refusing", model: "flux-auto" };
    const { bot } = await api("POST", "/api/bots", { name: "Busy fixture", modelSelection: pick });
    await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false, autoReview: "off" });
    const log = join(fixture.info.dataDir, `busy-prompts-${bot.id}.jsonl`);
    writeFileSync(flag("busy-script.json"), JSON.stringify({ target: "primary", log, refusal: due7 }));
    const prompts = () => existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line)) : [];
    if (existsSync(flag("admission-entered"))) unlinkSync(flag("admission-entered"));
    writeFileSync(flag("hold-admission"), "");
    let sent: Promise<Response> | undefined;
    try {
      sent = fetch(fixture.info.url + `/api/bots/${bot.id}/messages`, { method: "POST", headers: { ...desktop, "content-type": "application/json" },
        body: JSON.stringify({ threadId: bot.threadId, text: words, sendId: "fixture-stop-in-spend" }) });
      await expect.poll(() => existsSync(flag("admission-entered")), { timeout: 12_000 }).toBe(true);
      await api("POST", `/api/bots/${bot.id}/interrupt`, { threadId: bot.threadId });
    } finally { unlinkSync(flag("hold-admission")); }
    await sent;
    await sleep(10_000);
    expect(prompts().length).toBeLessThanOrEqual(1);
    expect(busyClaims(bot.threadId)).toHaveLength(0);
    expect((await cardOnly(bot.threadId)).every(retryAt => retryAt === undefined)).toBe(true);
  }, 45_000);

  it.each([
    ["terminal exhausted notice with a charge", { type: "exhausted", attempt: 1, upstream: { http_status: 503, retry_after_s: 3 }, charge: 0.02 }],
    ["retrying notice with billed tokens", { type: "retrying", attempt: 1, upstream: { http_status: 503, retry_after_s: 3 }, usage: { inputTokens: 120, costUsdTicks: 5 } }],
  ] as const)("R7 Astra 3: a 503 %s and a zero final result is never resent", async (_name, notice) => {
    const run = await refuse(notice.type === "retrying" ? { ...failure, usage: zero } : { stopReason: "failed", usage: zero }, { notice });
    await sleep(8_000);
    expect(run.prompts()).toHaveLength(1);
    expect(busyClaims(run.bot.threadId)).toHaveLength(0);
    // the row the refusal gets (the busy card, or the plain error row when the notice's usage folded in) never says "trying again"
    expect((await activeMessages(run.bot.threadId)).some(row => row.tool?.busy?.retryAt !== undefined)).toBe(false);
  }, 35_000);

  it.each(["this bot's Can talk to", "a two-way grant on another bot"] as const)("R7 Astra 4: widening %s during the wait shows the card, no resend", async what => {
    const run = await refuse(due7);
    await expect.poll(run.scheduled).toBe(true);
    await idle(run.bot.id);
    if (what === "this bot's Can talk to") await api("PATCH", `/api/bots/${run.bot.id}/message-allow`, { mode: "all" });
    else {
      const { bot: peer } = await api("POST", "/api/bots", { name: "Reach fixture", modelSelection: { instanceId: "refusing", model: "flux-auto" } });
      await api("PATCH", `/api/bots/${peer.id}/message-allow`, { mode: "list", botIds: [run.bot.id], directions: { [run.bot.id]: "two-way" } });
    }
    await sleep(9_000);
    expect(run.prompts()).toHaveLength(1);
    expect(await cardOnly(run.bot.threadId)).toEqual([undefined]);
  }, 45_000);

  it("R7 Opus H2(a): Forget during the countdown: zero resends, one card, no forgotten words sent", async () => {
    await api("POST", "/api/memory/action", { action: "configure", mode: "capture" });
    const run = await refuse(due7);
    await expect.poll(run.scheduled).toBe(true);
    await idle(run.bot.id);
    await forget(run.bot.threadId);
    await sleep(9_000);
    expect(run.prompts()).toHaveLength(1);
    expect(run.cancellation()).toBe("changed");
    expect(await cardOnly(run.bot.threadId)).toEqual([undefined]);
    expect((await activeMessages(run.bot.threadId)).filter(row => row.role === "user")).toHaveLength(1);
  }, 40_000);

  it("R7 Opus H2(a): Forget during the resend's held admission: zero resends, one card", async () => {
    await api("POST", "/api/memory/action", { action: "configure", mode: "capture" });
    const run = await refuse(due7);
    await expect.poll(async () => (await run.messages()).some(row => Number.isFinite(row.tool?.busy?.retryAt))).toBe(true);
    await idle(run.bot.id);
    if (existsSync(flag("admission-entered"))) unlinkSync(flag("admission-entered"));
    writeFileSync(flag("hold-admission"), "");
    try {
      await expect.poll(() => existsSync(flag("admission-entered")), { timeout: 12_000 }).toBe(true);
      await forget(run.bot.threadId);
    } finally { unlinkSync(flag("hold-admission")); }
    await expect.poll(() => cardOnly(run.bot.threadId), { timeout: 10_000 }).toEqual([undefined]);
    await sleep(2_000);
    expect(run.prompts()).toHaveLength(1);
  }, 45_000);

  it("R7 Opus H2(b): a room turn's free 503 never resends and keeps the room's one line", async () => {
    const pick = { instanceId: "refusing", model: "flux-auto" };
    const { bot } = await api("POST", "/api/bots", { name: "Busy fixture", modelSelection: pick });
    await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false, autoReview: "off" });
    const log = join(fixture.info.dataDir, `busy-prompts-${bot.id}.jsonl`);
    writeFileSync(flag("busy-script.json"), JSON.stringify({ target: "primary", log, refusal: due7 }));
    const prompts = () => existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line)) : [];
    const { group } = await api("POST", "/api/groups", { name: "Busy room", memberIds: [bot.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: bot.id } } });
    await api("POST", `/api/groups/${group.id}/messages`, { text: words });
    await expect.poll(() => prompts().length, { timeout: 15_000 }).toBeGreaterThan(0);
    await sleep(10_000);
    expect(prompts()).toHaveLength(1);
    expect(busyClaims(group.threadId)).toHaveLength(0);
    const rows = (await api("GET", `/api/threads/${group.threadId}/messages?limit=200`)).messages as any[];
    expect(rows.filter(row => row.role === "user" && row.text === words)).toHaveLength(1);
    expect(rows.some(row => Number.isFinite(row.tool?.busy?.retryAt))).toBe(false);
    expect(rows.filter(row => row.role === "bot" && row.tool?.name?.startsWith("Busy fixture could not answer:"))).toHaveLength(1);
  }, 45_000);

  it("R7 Opus H2(c): redelivering the original sendId while the resend is pending and after it fired sends no other prompt", async () => {
    const sendId = "fixture-redelivery";
    const run = await refuse(due7, { sendId });
    await expect.poll(run.scheduled).toBe(true);
    await idle(run.bot.id);
    await api("POST", `/api/bots/${run.bot.id}/messages`, { threadId: run.bot.threadId, text: words, sendId });
    await expect.poll(() => run.prompts().length, { timeout: 15_000 }).toBe(2);
    await expect.poll(async () => (await activeMessages(run.bot.threadId)).some(row => row.text === "The fixture answer."), { timeout: 10_000 }).toBe(true);
    await idle(run.bot.id);
    await api("POST", `/api/bots/${run.bot.id}/messages`, { threadId: run.bot.threadId, text: words, sendId });
    await sleep(4_000);
    expect(run.prompts()).toHaveLength(2);
    expect((await activeMessages(run.bot.threadId)).filter(row => row.role === "user")).toHaveLength(1);
    expect(busyClaims(run.bot.threadId)).toHaveLength(1);
  }, 50_000);

  it("R7 Opus H2(d): Stop, then a restart, then past the due time: zero resends and the card", async () => {
    const run = await refuse(due7);
    await expect.poll(run.scheduled).toBe(true);
    await idle(run.bot.id);
    await api("POST", `/api/bots/${run.bot.id}/interrupt`, { threadId: run.bot.threadId });
    expect(await cardOnly(run.bot.threadId)).toEqual([undefined]);
    await fixture.restart();
    await desktopProof();
    await sleep(9_000);
    expect(run.prompts()).toHaveLength(1);
    expect(await cardOnly(run.bot.threadId)).toEqual([undefined]);
  }, 55_000);

  it("R7 Opus M2 (guard): an ineligible 503 writes no busy root and does not hold deletion", async () => {
    const run = await refuse({ ...failure, usage: { ...zero, costUsdTicks: 1 } });
    await expect.poll(() => cardOnly(run.bot.threadId)).toEqual([undefined]);
    expect(busyClaims(run.bot.threadId)).toHaveLength(0);
    await idle(run.bot.id);
    const response = await fetch(fixture.info.url + `/api/bots/${run.bot.id}/tasks/${run.bot.threadId}`, { method: "DELETE", headers: desktop });
    expect(await response.text()).not.toContain("still working");
    expect(response.status).toBe(200);
  }, 60_000);

  it.each(["countdown", "admission"] as const)("a newer owner message cancels the resend during %s", async phase => {
    const run = await refuse(due7);
    await expect.poll(run.scheduled).toBe(true);
    await idle(run.bot.id);
    if (existsSync(flag("admission-entered"))) unlinkSync(flag("admission-entered"));
    if (phase === "admission") writeFileSync(flag("hold-admission"), "");
    let later: Promise<any> | undefined;
    try {
      if (phase === "admission") await expect.poll(() => existsSync(flag("admission-entered")), { timeout: 12_000 }).toBe(true);
      later = api("POST", `/api/bots/${run.bot.id}/messages`, { threadId: run.bot.threadId, text: "A new fixture question." });
      await expect.poll(() => cardOnly(run.bot.threadId)).toEqual([undefined]);
    } finally { if (phase === "admission") unlinkSync(flag("hold-admission")); }
    await later;
    await expect.poll(() => run.prompts().map(prompt => prompt.sameText), { timeout: 15_000 }).toEqual([true, false]);
    await expect.poll(async () => (await activeMessages(run.bot.threadId)).filter(row => row.text === "The fixture answer.")).toHaveLength(1);
    await sleep(8_000);
    expect(run.prompts()).toHaveLength(2);
    expect(await cardOnly(run.bot.threadId)).toEqual([undefined]);
  }, 50_000);

  it("a metadata-only Flux wait reaches the engine on its named deadline", async () => {
    const run = await refuse({ ...failure, upstream: { http_status: 503 }, _meta: { resets_in_seconds: 4 }, usage: zero });
    await expect.poll(() => run.prompts().length, { timeout: 12_000 }).toBe(2);
    expect(run.prompts()[1].at - run.prompts()[0].at).toBeGreaterThanOrEqual(4_000);
  }, 35_000);

  it("R7 Opus M3: Stop wins after the engine ends and before its refusal folds", async () => {
    const run = await refuse(due7, { holdFold: true });
    try {
      await expect.poll(() => existsSync(flag("limit-fold-entered")), { timeout: 12_000 }).toBe(true);
      await idle(run.bot.id);
      await api("POST", `/api/bots/${run.bot.id}/interrupt`, { threadId: run.bot.threadId });
    } finally { unlinkSync(flag("hold-limit-fold")); }
    await expect.poll(() => cardOnly(run.bot.threadId)).toEqual([undefined]);
    await sleep(8_000);
    expect(run.prompts()).toHaveLength(1);
    expect(busyClaims(run.bot.threadId)).toHaveLength(0);
  }, 40_000);

});
