// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { afterAll, beforeAll, expect, it } from "vitest";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { api, desktop, fixture, flag, refuse, startFixture, words } from "./testing/gateway-busy-resend-fixture.ts";

beforeAll(() => startFixture(false), 120_000);
afterAll(async () => { await fixture?.close(); });

// Reduced prompt replies and preceding notices from Fuigo 1.0.57-test.7.
const code = "cloud_home_call_too_large";
const upstream = { http_status: 413, code };
const message = "API error (status 413 Payload Too Large): invalid_request_error: This request is too large for one step (stand-in).";
const explanation = "That request was too large for one step. Try breaking it into smaller parts.";
const refusal = (data: object, notices: object[] = []) => ({
  updates: [...notices, { sessionUpdate: "turn_completed", stop_reason: "error" }],
  rpcError: { code: -32603, message: "Internal error", data },
});
const large = refusal({ message, http_status: 413, error_kind: "api", upstream },
  [{ sessionUpdate: "retry_state", type: "failed", error_type: "api", upstream, message }]);
const failed = (rows: any[]) => rows.filter(row => row.tool?.ok === false).map(row => row.tool);
async function idle(id: string) {
  await expect.poll(async () => (await api("GET", "/api/bots?messages=0")).bots.find((b: any) => b.id === id).busy,
    { timeout: 15_000 }).toBeFalsy();
}

it.each([
  ["long request and short follow-ups", large],
  ["failed summary", refusal({ message: "compact failed: " + message, error_kind: "compaction", upstream },
    [{ sessionUpdate: "auto_compact_failed", error: "this conversation is too large to compact." }])],
  ["code alone", refusal({ upstream: { code } })],
] as const)("one step too large after %s links only its own message and accepts a smaller turn", async (_, response) => {
  const run = await refuse(response);
  const { id, threadId } = run.bot;
  await idle(id);
  const rows = await run.messages();
  const source = rows.find(row => row.role === "user" && row.text === words);
  expect(failed(rows)).toEqual([expect.objectContaining({ name: "error: " + explanation, stepTooLarge: true, sourceMessageId: source.id })]);
  await api("POST", `/api/bots/${id}/messages`, { threadId, text: "One part" });
  await idle(id);
  expect((await run.messages()).some(row => row.text === "The fixture answer.")).toBe(true);
  expect(run.prompts().map(prompt => prompt.sameText)).toEqual([true, false]);
}, 40_000);

it("a smaller follow-up reaches the engine without replaying the refused message", async () => {
  const run = await refuse(large);
  const { id, threadId } = run.bot;
  await idle(id);
  await api("POST", `/api/bots/${id}/messages`, { threadId, text: "One part" });
  await idle(id);
  expect(run.prompts().map(prompt => prompt.sameText)).toEqual([true, false]);
  expect(run.prompts()[1].text).toContain("One part");
  expect((await run.messages()).filter(row => row.role === "user").map(row => row.text)).toEqual([words, "One part"]);
}, 40_000);

it.each([
  { error_kind: "api", http_status: 413, message },
  { error_kind: code, message: code, code, upstream: { codes: [code], code: [code] } },
])("keeps the existing error without the exact upstream code ($error_kind)", async data => {
  const run = await refuse(refusal(data));
  await idle(run.bot.id);
  const errors = failed(await run.messages());
  expect(errors).toMatchObject([{ errorKind: data.error_kind }]);
  expect(errors[0].stepTooLarge).toBeUndefined();
  expect(errors[0].name).not.toContain(explanation);
}, 30_000);

const answered = { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Complete." } };
const success = (...updates: object[]) => ({ updates: [...updates, { sessionUpdate: "turn_completed", stop_reason: "end_turn" }],
  result: { stopReason: "end_turn" } });

it("a warm session that refuses every further prompt cannot trap the next message", async () => {
  const run = await refuse(success(answered));
  const { id, threadId } = run.bot;
  await idle(id);
  const log = flag(id + ".jsonl");
  writeFileSync(flag("busy-script.json"), JSON.stringify({ log, refusal: { ...large, rejectReload: true } }));
  for (const text of ["Compare every volume", "Only one page"]) {
    await api("POST", `/api/bots/${id}/messages`, { threadId, text });
    await idle(id);
  }
  const prompts = readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line));
  expect(prompts.map(prompt => prompt.session)).toEqual(["load", "new"]);
  expect(prompts[1].text).toContain("Only one page");
  expect(prompts[1].text).not.toContain("Compare every volume");
  expect(prompts[1].text).toContain("Complete.");
  expect((await run.messages()).some(row => row.text === "The fixture answer.")).toBe(true);
}, 40_000);

it.each(["photo retry", "answer"])("successful photo sequence leaves no failure after %s", async step => {
  const run = await refuse(step === "answer" ? success(answered) : success({ sessionUpdate: "image_dropped", notes: [] },
    { sessionUpdate: "retry_state", type: "retrying", upstream, attempt: 1, reason: message }, answered));
  await idle(run.bot.id);
  const rows = await run.messages();
  expect(rows.some(row => row.text === "Complete.")).toBe(true);
  expect(failed(rows)).toEqual([]);
}, 30_000);

const compacted = { sessionUpdate: "auto_compact_completed", tokens_before: 80, tokens_after: 40 };
it.each(["finished", "refused"])("/compact %s shows a card only on refusal", async state => {
  const run = await refuse(success({ sessionUpdate: "available_commands_update", availableCommands: [
    { name: "compact", description: "Compact this conversation" }] }, answered));
  const { id, threadId } = run.bot;
  await idle(id);
  const response = state === "finished" ? success(compacted) : refusal({ kind: "compact_failed", message, error_kind: "compaction", upstream });
  writeFileSync(flag("busy-script.json"), JSON.stringify({ log: flag(id + ".jsonl"), refusal: response }));
  await api("POST", `/api/bots/${id}/messages`, { threadId, text: "/compact" });
  await idle(id);
  const rows = await run.messages();
  expect(rows.filter(row => row.role === "user").at(-1).text).toBe("/compact");
  expect(failed(rows)).toEqual(state === "finished" ? [] : [expect.objectContaining({ name: "error: " + explanation, stepTooLarge: true })]);
}, 40_000);

it("automatic compaction alone cannot stand in for an answer", async () => {
  const run = await refuse(success(compacted));
  await idle(run.bot.id);
  expect(failed(await run.messages())).toMatchObject([{ name: expect.stringContaining("finished without a reply") }]);
}, 30_000);

it.each(["room", "routine"])("one step too large in a %s keeps one failure and only links owner input", async place => {
  const { bot } = await api("POST", "/api/bots", { name: "Writer", modelSelection: { instanceId: "refusing", model: "flux-auto" } });
  await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false, autoReview: "off" });
  writeFileSync(flag("busy-script.json"), JSON.stringify({ log: flag(bot.id + ".jsonl"), refusal: large }));
  let threadId: string;
  if (place === "room") {
    const { group } = await api("POST", "/api/groups", { name: "Planning", memberIds: [bot.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: bot.id } } });
    threadId = group.threadId;
    await api("POST", `/api/groups/${group.id}/messages`, { text: words });
    await expect.poll(async () => (await api("GET", "/api/bots?messages=30")).groups.find((g: any) => g.id === group.id)
      .messages.some((m: any) => m.tool?.ok === false), { timeout: 15_000 }).toBe(true);
    await idle(bot.id);
  } else {
    const { routine } = await api("POST", "/api/routines", { name: "Brief", prompt: words, botId: bot.id, enabled: false,
      schedule: { type: "interval", everyMinutes: 30, anchorAt: Date.now() + 3_600_000 } });
    const { run } = await api("POST", `/api/routines/${routine.id}/run`, {});
    const current = async () => (await api("GET", "/api/routines")).runs.find((r: any) => r.id === run.id);
    await expect.poll(async () => (await current())?.status, { timeout: 15_000 }).toBe("failed");
    threadId = (await current()).threadId;
  }
  const { messages } = await api("GET", `/api/threads/${threadId}/messages?limit=200`);
  expect(failed(messages)).toEqual([expect.objectContaining({ name: "error: " + explanation, stepTooLarge: true })]);
  expect(failed(messages)[0].sourceMessageId).toBe(place === "room" ? messages.find((m: any) => m.role === "user").id : undefined);
}, 40_000);

async function writer(name: string, instanceId = "refusing") {
  const { bot } = await api("POST", "/api/bots", { name, modelSelection: { instanceId, model: "flux-auto" } });
  await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false, autoReview: "off" });
  return bot;
}

function script(id: string, refusal: object) {
  const log = flag(id + ".jsonl");
  writeFileSync(flag("busy-script.json"), JSON.stringify({ log, refusal }));
  return () => existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line)) : [];
}

async function roomSend(group: any, text: string, turns = 1, responderId?: string) {
  const messages = async () => (await api("GET", `/api/threads/${group.threadId}/messages?limit=100`)).messages as any[];
  const results = async () => (await messages()).filter(row => row.role === "bot" && (row.kind === "text" || row.tool?.ok === false));
  const before = (await results()).length;
  await api("POST", `/api/groups/${group.id}/messages`, { text, responderId, sendId: crypto.randomUUID() });
  await expect.poll(async () => (await results()).length, { timeout: 15_000 }).toBe(before + turns);
  return (await results()).slice(before);
}

it.each(["refusing", "other"])("remaining room member on %s gets the image with the owner's instructions", async instance => {
  const first = await writer("Reader"), second = await writer("Editor", instance);
  const { group } = await api("POST", "/api/groups", { name: "Documents", memberIds: [first.id, second.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: first.id } } });
  const image = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aD1sAAAAASUVORK5CYII=", "base64");
  const upload = await fetch(`${fixture.info.url}/api/attachments?threadId=${group.threadId}`, {
    method: "POST", headers: { ...desktop, "content-type": "image/png" }, body: image });
  expect(upload.status).toBe(201);
  const { path } = await upload.json() as { path: string };
  const prompts = script(group.id, large);
  const instruction = "Omit personal details from the document.";
  const rows = await roomSend(group, `@everyone ${instruction}\n\n<attached-image path="${path}" />`, 2);
  expect(rows).toMatchObject([{ from: { botId: first.id }, tool: { stepTooLarge: true } }, { from: { botId: second.id }, text: "The fixture answer." }]);
  expect(prompts().map(p => [p.images, p.text.includes(instruction)])).toEqual([[1, true], [1, true]]);
  await roomSend(group, "Just the title.", 1, first.id);
  expect(prompts()[2].text).toContain("Just the title.");
  expect(prompts()[2].text).not.toContain(instruction);
  expect(prompts()[2].images).toBe(0);
  expect(prompts()[2].session).toBe("new");
}, 40_000);

it("a warm room starts fresh after a refusal and keeps earlier answers", async () => {
  const bot = await writer("Researcher");
  const { group } = await api("POST", "/api/groups", { name: "Research", memberIds: [bot.id],
    setup: { bulletin: "", defaultResponder: { kind: "member", botId: bot.id } } });
  script(bot.id, success(answered));
  await roomSend(group, "Start a bibliography.");
  const prompts = script(group.id, { ...large, rejectReload: true });
  await roomSend(group, "Compare all volumes.");
  const rows = await roomSend(group, "Just one title.");
  expect(prompts().map(p => p.session)).toEqual(["load", "new"]);
  expect(prompts()[1].text).toContain("Just one title.");
  expect(prompts()[1].text).toContain("Complete.");
  expect(prompts()[1].text).not.toContain("Compare all volumes.");
  expect(rows[0].text).toBe("The fixture answer.");
}, 40_000);

it("another engine on the same chat still sees the refused request", async () => {
  const run = await refuse(large);
  const { id, threadId } = run.bot;
  await idle(id);
  await api("PATCH", `/api/bots/${id}/tasks/${threadId}`, { modelSelection: { instanceId: "other", model: "flux-auto" } });
  await api("POST", `/api/bots/${id}/messages`, { threadId, text: "What did I ask?" });
  await idle(id);
  expect(run.prompts().map(p => [p.target, p.sameText])).toEqual([["primary", true], ["other", true]]);
}, 40_000);

it("a refused combined queue leaves neither part in the next prompt", async () => {
  const { id, threadId } = await writer("Reviewer");
  const release = flag(id + ".release");
  const started = script(id, { release });
  const send = (text: string, noSteer = false) => api("POST", `/api/bots/${id}/messages`, { threadId, text, noSteer });
  await send("First question.", true);
  await expect.poll(() => started().length, { timeout: 15_000 }).toBe(1);
  const prompts = script(threadId, large);
  const parts = ["Compare every chapter.", "Include every appendix."];
  try {
    for (const part of parts) expect((await send(part)).queued).toBe(true);
  } finally { writeFileSync(release, ""); }
  await expect.poll(() => prompts().length, { timeout: 15_000 }).toBe(1);
  await idle(id);
  expect(prompts()[0].text).toContain(parts.join("\n"));
  await send("Only chapter one.");
  await idle(id);
  expect(prompts()[1].text).toContain("Only chapter one.");
  expect(parts.filter(part => prompts()[1].text.includes(part))).toEqual([]);
}, 40_000);
