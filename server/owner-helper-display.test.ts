// Copyright 2027 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { randomBytes } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { launchVerificationServer } from "../scripts/control-murage.ts";
import { openSse } from "./testing/sse.ts";
import type { RuntimeEvent } from "./contracts.ts";
import { RuntimeAudienceCollector } from "./harness/audience-collector.ts";
import { ownerSubtaskRows } from "./owner-display.ts";

it("keeps an owner's helper words after a latch, in the live turn and its closing row", async () => {
  const door = randomBytes(32).toString("hex");
  const credential = randomBytes(12).toString("hex");
  const fixture = await launchVerificationServer(process.env, undefined, {
    env: { MURAGE_COMPANION_TOKEN: door },
    instrumentationSource: `
      const { mkdirSync } = await import('node:fs');
      const { join } = await import('node:path');
      process.env.FAKE_CLAUDE_BG_STAGGER_DIR = join(process.env.MURAGE_DATA_DIR, 'helper-gates');
      mkdirSync(process.env.FAKE_CLAUDE_BG_STAGGER_DIR, { recursive: true });
      const { Store } = await import(${JSON.stringify(new URL("./store.ts", import.meta.url).href)});
      const createGroup = Store.prototype.createGroup;
      Store.prototype.createGroup = function (name, members, ...options) {
        const group = createGroup.call(this, name, members, ...options);
        if (name === 'Fixture shared room') this.patchBot(members[0], { partitionedAt: Date.now() });
        return group;
      };
    `,
  });
  const streams: Awaited<ReturnType<typeof openSse>>[] = [];
  try {
    writeFileSync(join(fixture.info.dataDir, "helper-gates", "credential"), credential);
    const json = async (path: string, headers: Record<string, string> = {}, body?: object) => {
      const response = await fetch(fixture.info.url + path, {
        method: body ? "POST" : "GET",
        headers: { "content-type": "application/json", ...headers },
        body: body && JSON.stringify(body),
      });
      expect(response.ok, `${path} returned ${response.status}`).toBe(true);
      return response.json() as Promise<any>;
    };
    const desktop = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await json("/api/desktop-secret")).secret };
    const guest = { "x-test-bare-loopback": "1", "x-murage-door-token": door };
    const profileReader = { ...guest, "x-murage-paired-profile": door };
    const phone = { ...profileReader, "x-murage-companion": "1", "x-murage-companion-token": door };
    const { bot } = await json("/api/bots", desktop, { name: "Fixture Scout" });
    const grant = { authorization: `Bearer ${(await json("/api/mcp-grants", desktop, { botId: bot.id })).token}` };
    const [ownerStream, phoneStream, guestStream, profileStream] = await Promise.all([desktop, phone, guest, profileReader].map(async headers => {
      const stream = await openSse(fixture.info.url + "/api/events", headers);
      streams.push(stream);
      await stream.until(frame => frame.kind === "hello");
      return stream;
    }));
    const helperFrame = (frame: any) => frame.kind === "runtime" && frame.event.type === "turn.subtask" && frame.event.threadId === bot.threadId;
    const fullHelperFrame = (frame: any) => helperFrame(frame) && frame.event.subtasks?.some((helper: any) => helper.toolCount === 6);
    const terminalFrame = (frame: any) => frame.kind === "message.patch" && frame.threadId === bot.threadId && frame.message?.turnTerminal;
    const shown = [
      "Check the billing logs",
      `Read with api_key=«redacted ${credential.length} chars» then verify`,
      "Compare the pricing pages",
    ];
    const strictLabels = shown.map(() => "«redacted»");
    const labels = (rows: { label: string }[] | undefined) => rows?.map(row => row.label.replaceAll(credential, "[fixture credential]"));
    await json(`/api/bots/${bot.id}/messages`, desktop, { threadId: bot.threadId, text: "__fixture_background__" });

    const activity = `Read with password=«redacted ${credential.length} chars» then compare`;
    const result = `Found result with api_key=«redacted ${credential.length} chars» then finished`;
    const repeatedResult = `Found another result with «redacted ${credential.length} chars» then finished`;
    const check = (rows: any[], field: "activity" | "result", text: string, index = 1) => {
      const shownText = rows?.[index]?.[field];
      expect.soft(typeof shownText === "string" && shownText.includes(credential)).toBe(false);
      if (typeof shownText !== "string" || !shownText.includes(credential)) expect.soft(shownText).toBe(text);
    };
    const live = await ownerStream.until(fullHelperFrame);
    expect.soft(labels(live.event.subtasks)).toEqual(shown);
    check(live.event.subtasks, "activity", activity);
    const roster = async (headers: Record<string, string>) => (await json("/api/bots?view=sidebar", headers)).bots
      .find((record: any) => record.id === bot.id)?.tasks.find((task: any) => task.threadId === bot.threadId)?.subtasks;
    expect.soft(labels(await roster(desktop))).toEqual(shown);
    expect.soft(await roster(grant)).toBeUndefined();

    for (let i = 1; i <= 3; i++) writeFileSync(join(fixture.info.dataDir, "helper-gates", `finish-${i}`), "");
    const closed = await ownerStream.until(terminalFrame);
    expect.soft(labels(closed.message.turnHelpers)).toEqual(shown);
    check(closed.message.turnHelpers, "result", result);
    check(closed.message.turnHelpers, "result", repeatedResult, 2);
    const transcript = `/api/threads/${bot.threadId}/messages?limit=20`;
    const saved = async (headers: Record<string, string>) => (await json(transcript, headers)).messages
      .find((row: any) => row.id === closed.message.id);
    const savedDesktop = await saved(desktop);
    expect.soft(labels(savedDesktop?.turnHelpers)).toEqual(shown);
    check(savedDesktop?.turnHelpers, "result", repeatedResult, 2);
    const savedPhone = await saved(phone);
    expect.soft(labels(savedPhone?.turnHelpers)).toEqual(shown);
    check(savedPhone?.turnHelpers, "activity", activity);
    check(savedPhone?.turnHelpers, "result", result);
    check(savedPhone?.turnHelpers, "result", repeatedResult, 2);
    const exported = await json(`/api/threads/${bot.threadId}/export?format=json`, desktop);
    const exportedRow = exported.messages.find((row: any) => row.id === closed.message.id);
    expect.soft(labels(exportedRow?.turnHelpers)).toEqual(strictLabels);
    expect.soft(exportedRow).not.toHaveProperty("ownerTurnHelpers");
    expect.soft(JSON.stringify(exported).includes(credential)).toBe(false);
    expect.soft((await saved(grant))?.turnHelpers).toBeUndefined();
    const checkedName = "Fixture Scout checked";
    const renamed = await fetch(`${fixture.info.url}/api/bots/${bot.id}`, {
      method: "PATCH", headers: { ...desktop, "content-type": "application/json" }, body: JSON.stringify({ name: checkedName }),
    });
    expect(renamed.ok).toBe(true);
    const checked = (frame: any) => frame.kind === "bot" && frame.bot?.id === bot.id && frame.bot.name === checkedName;
    await Promise.all([guestStream.until(checked), phoneStream.until(checked)]);
    expect.soft(labels(phoneStream.frames.find(fullHelperFrame)?.event.subtasks)).toEqual(shown);
    const phoneHelpers = phoneStream.frames.find(terminalFrame)?.message.turnHelpers;
    expect.soft(labels(phoneHelpers)).toEqual(shown);
    check(phoneHelpers, "result", repeatedResult, 2);
    expect.soft(guestStream.frames.some(helperFrame)).toBe(false);
    await profileStream.until(checked);
    expect.soft(labels(profileStream.frames.find(fullHelperFrame)?.event.subtasks)).toEqual(strictLabels);
    const phoneReply = phoneStream.frames.find(terminalFrame)?.message.text;
    const strictReply = profileStream.frames.find(terminalFrame)?.message.text;
    expect.soft(typeof phoneReply === "string" && typeof strictReply === "string" && phoneReply === strictReply && !phoneReply.includes(credential)).toBe(true);

    for (const [headers, stream] of [[phone, phoneStream], [profileReader, profileStream]] as const) {
      const cursor = (await stream.until(frame => frame.kind === "hello")).cursor;
      const resumed = await openSse(fixture.info.url + "/api/events", { ...headers, "last-event-id": cursor });
      streams.push(resumed);
      expect((await resumed.until(frame => frame.kind === "hello")).resumed).toBe(true);
      await resumed.until(checked);
      if (headers === phone) {
        const helpers = resumed.frames.find(terminalFrame)?.message.turnHelpers;
        expect.soft(labels(helpers)).toEqual(shown);
        check(helpers, "result", repeatedResult, 2);
      } else expect.soft(labels(resumed.frames.find(fullHelperFrame)?.event.subtasks)).toEqual(strictLabels);
    }

    const { group } = await json("/api/groups", desktop, { name: "Fixture shared room", memberIds: [bot.id],
      setup: { bulletin: "", defaultResponder: { kind: "member", botId: bot.id } } });
    for (let i = 1; i <= 3; i++) writeFileSync(join(fixture.info.dataDir, "helper-gates", `finish-${i}`), "");
    await json(`/api/groups/${group.id}/messages`, desktop, { text: "__fixture_background__" });
    const roomFinished = await ownerStream.until(frame => frame.kind === "message.patch" && frame.threadId === group.threadId && frame.message?.turnTerminal);
    expect.soft(labels(roomFinished.message.turnHelpers)).toEqual(strictLabels);
    const roomHelpers = ownerStream.frames.find(frame => frame.kind === "runtime" && frame.event.type === "turn.subtask"
      && frame.event.threadId === group.threadId && frame.event.subtasks.some((helper: any) => helper.toolCount === 6));
    expect.soft(labels(roomHelpers?.event.subtasks)).toEqual(strictLabels);
    const room = await json(`/api/threads/${group.threadId}/messages?limit=20`, desktop);
    expect.soft(labels(room.messages.find((row: any) => row.id === roomFinished.message.id)?.turnHelpers)).toEqual(strictLabels);
    const sharedRows = [exportedRow?.turnHelpers, profileStream.frames.find(fullHelperFrame)?.event.subtasks,
      roomHelpers?.event.subtasks, roomFinished.message.turnHelpers];
    expect.soft(sharedRows.flatMap(rows => rows ?? []).some(row => "activity" in row || "result" in row)).toBe(false);
    expect(readFileSync(fixture.info.logPath, "utf8").includes(credential)).toBe(false);
  } finally {
    for (const stream of streams) stream.close();
    await fixture.close();
  }
}, 150_000);


it("the owner's helper keeps a short unlabelled repeat and masks the recorded key", () => {
  const credential = randomBytes(10).toString("hex");
  const collector = new RuntimeAudienceCollector();
  const host = { attachment: collector.attach("fixture"), instanceId: "fixture", threadId: "owner-test-thread" };
  const source = collector.source(collector.admitNewTurn(host));
  const base = { provider: "fixture", threadId: host.threadId, createdAt: new Date(0).toISOString() };
  collector.intake({ ...base, eventId: "start", type: "item.started", itemType: "tool", itemId: "read",
    origin: "engine", title: "Read notes" }, source);
  collector.intake({ ...base, eventId: "done", type: "item.completed", itemType: "tool", itemId: "read", ok: true,
    result: `password: test\npassword: ${credential}` }, source);
  const text = `Run the test suite with ${credential}.`;
  const subtask = { id: "helper", label: text, result: text, activity: "password: test", status: "done" as const, startedAt: 1, toolCount: 1 };
  const helper: Extract<RuntimeEvent, { type: "turn.subtask" }> = {
    ...base, type: "turn.subtask", eventId: "helper", subtask, subtasks: [subtask],
  };
  const strict = collector.intake(helper, source).audience[0]?.event;
  if (strict?.type !== "turn.subtask" || !strict.subtasks) throw new Error("Missing shared helper projection");
  const view = collector.maskedValues(source);
  expect(view?.values).toEqual(expect.arrayContaining([
    expect.objectContaining({ norm: "test", stored: true }),
    expect.objectContaining({ norm: credential.toLowerCase(), stored: true }),
  ]));
  const [owner] = ownerSubtaskRows(helper, strict.subtasks as Parameters<typeof ownerSubtaskRows>[1], view, text => text);
  const shown = `Run the test suite with «redacted ${credential.length} chars».`;
  expect(owner?.label.includes(credential)).toBe(false);
  expect(owner?.result?.includes(credential)).toBe(false);
  expect(JSON.stringify(strict.subtasks).includes(credential)).toBe(false);
  expect(owner).toMatchObject({ label: shown, result: shown });
  expect(owner?.activity).toMatch(/^password: «redacted(?: 4 chars)?»$/);
  expect(strict.subtasks[0]).toMatchObject({ label: "«redacted»" });
  expect(strict.subtasks[0]).not.toHaveProperty("result");
});
