// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// Owner: q1025-remotedm. 1.0.25 remotedm (A), approvals while paused, Slack and Discord halves of
// remote-control-approvals-api-1025.test.ts: on the started server, through the real SlackService / DiscordService built by
// makeSlack / makeDiscord in server/index.ts (SDK facades over the child's IPC channel, no provider I/O), an Ask chief opens a
// permission card in the DM's channel conversation.
//   A-APPROVE-SLACK / A-APPROVE-DISCORD  paused, the card is not offered to the app's DM over several delivery ticks; resumed,
//   the same card is offered (so the offer path is live and the silence was the pause).
import type { ChildProcess } from "node:child_process";
import { expect, it } from "vitest";
import { launchVerificationServer } from "../scripts/control-murage.ts";

const apps = {
  slack: {
    env: "process.env.MURAGE_SLACK_APP_TOKEN = 'fixture-app'; process.env.MURAGE_SLACK_BOT_TOKEN = 'fixture-bot';",
    config: { slack: { appToken: "fixture-app", botToken: "fixture-bot", teamId: "TEAM", appId: "APP", ownerUserId: "UOWNER" } },
    dm: (child: ChildProcess, id: number, text: string) => child.send({ kind: "slack-fixture-event", body: {
      type: "event_callback", team_id: "TEAM", api_app_id: "APP", event_id: `Ev${id}`, event_time: Math.floor(Date.now() / 1000),
      authorizations: [{ team_id: "TEAM", user_id: "UBOT", is_bot: true }],
      event: { type: "message", channel_type: "im", channel: "DOWNER", user: "UOWNER", text } } }),
  },
  discord: {
    env: "process.env.MURAGE_DISCORD_BOT_TOKEN = 'fixture-bot';",
    config: { discord: { botToken: "fixture-bot", applicationId: "11", ownerUserId: "13" } },
    dm: (child: ChildProcess, id: number, text: string) => child.send({ kind: "discord-fixture-event", body: {
      id: String(100 + id), channelId: "14", channel: { type: 1 }, author: { id: "13", bot: false }, guildId: null, webhookId: null,
      type: 0, content: text, createdTimestamp: Date.now(), attachments: { size: 0 }, components: [] } }),
  },
} as const;

async function paired(app: keyof typeof apps, script = "") {
  const fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
    ${apps[app].env}
    ${script}
    await import(${JSON.stringify(new URL(`./testing/${app}-sdk-preload.mjs`, import.meta.url).href)});
  ` });
  try {
    const traces: any[] = [];
    fixture.child.on("message", value => { if ((value as any)?.kind === `${app}-fixture`) traces.push(value); });
    // A permission card is a send carrying the murage:<nonce>:a|d action ids (slack blocks, discord components).
    const cards = () => traces.filter(trace => trace.op === "send" && JSON.stringify(trace).includes("murage:"));
    const proof = await (await fetch(new URL("/api/desktop-secret", fixture.info.url))).json() as { secret: string };
    const headers = { "content-type": "application/json", "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
    const api = async (method: string, path: string, body?: unknown) => {
      const response = await fetch(new URL(path, fixture.info.url), { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
      return { status: response.status, body: await response.json() as any };
    };
    const ok = async (method: string, path: string, body?: unknown) => {
      const result = await api(method, path, body);
      expect(result.status, `${method} ${path}: ${JSON.stringify(result.body)}`).toBeLessThan(300);
      return result.body;
    };
    const model = (await ok("GET", "/api/instances")).instances.find((entry: any) => entry.instanceId === "verification").models.options[0].id;
    const chief = (await ok("POST", "/api/bots", { name: "Approval fixture chief", modelSelection: { instanceId: "verification", model } })).bot;
    await ok("PATCH", `/api/bots/${chief.id}`, { computer: "off", browser: false, composio: false, chiefOfStaff: true, chiefScope: "workspace", autoApprove: false });
    await ok("PATCH", "/api/config?secretStorage=external", apps[app].config);
    const pair = await ok("POST", `/api/${app}/pair`, { targetBotId: chief.id });
    apps[app].dm(fixture.child, 1, `/pair ${pair.code}`);
    await expect.poll(async () => (await ok("GET", `/api/${app}/status`)).paired, { timeout: 20_000 }).toBe(true);
    const binding = (await ok("POST", "/api/memory/action", { action: "humans" })).bindings[0];
    await ok("POST", "/api/memory/action", { action: "human-link", bindingId: binding.id, expectedRevision: binding.revision, as: "owner" });

    return { fixture, ok, api, chief, cards, traces };
  } catch (error) { await fixture.close(); throw error; }
}

it("the Slack DM gets the whole answer while the run keeps a short summary", async () => {
  const answer = "Paragraph ".repeat(950) + "last.";
  const { fixture, ok, traces } = await paired("slack", `
    process.env.FAKE_CLAUDE_SCRIPT = ${JSON.stringify(JSON.stringify([[["text", answer]]]))};
    process.env.FAKE_CLAUDE_SCRIPT_STATE = process.env.MURAGE_DATA_DIR + "/script-turn";
  `);
  try {
    apps.slack.dm(fixture.child, 2, "long reply");
    const replies = () => traces.filter(t => t.op === "send" && t.text.includes("Paragraph")).map(t => t.text);
    await expect.poll(() => replies().length, { timeout: 30_000 }).toBeGreaterThan(0);
    const run = (await ok("GET", "/api/routines")).runs.find((r: any) => r.triggerSource === "channel");
    expect(run.output).toBe(answer.slice(0, 2000));
    const total = Number(replies()[0].match(/^\(1\/(\d+)\)/)?.[1] ?? 1);
    await expect.poll(() => replies().length, { timeout: 30_000 }).toBe(total);
    expect(replies().map(text => text.replace(/^\(\d+\/\d+\)\n/, "")).join("")).toBe(answer);
  } finally { await fixture.close(); }
}, 180_000);

it.each(["slack", "discord"] as const)("A-APPROVE-%s: paused, the DM is offered no card; resumed, the same card is offered", async (app) => {
  const { fixture, api, ok, chief, cards } = await paired(app);
  try {
    // A DM opens the channel conversation the cards are offered from.
    apps[app].dm(fixture.child, 2, "REMOTE_APPROVE_HELLO hello");
    let threadId = "";
    await expect.poll(async () => {
      const run = ((await ok("GET", "/api/routines")).runs as any[])
        .find(item => item.triggerSource === "channel" && String(item.prompt ?? "").includes("REMOTE_APPROVE_HELLO"));
      threadId = run?.threadId ?? "";
      return run && !["queued", "running", "waiting"].includes(run.status);
    }, { timeout: 30_000, interval: 200 }).toBe(true);

    // Not ok(): on a build without the pause route the 404 is ignored, so the run reaches the offer assertion below.
    await api("POST", "/api/remote-control", { channel: app, paused: true });
    expect((await api("POST", `/api/bots/${chief.id}/messages`, { threadId, text: "__fixture_permission_tool__ REMOTE_APPROVE_CARD" })).status).toBe(202);
    await expect.poll(async () => ((await ok("GET", `/api/threads/${threadId}/messages?limit=50`)).messages as any[])
      .some(message => message.card?.requestHandle && !message.card.answered && !message.card.dismissed), { timeout: 30_000, interval: 200 }).toBe(true);
    // The service publishes offers on every 1 s delivery tick: six ticks pass with the card open, none offers it to the paused DM.
    await new Promise(resolve => setTimeout(resolve, 6_000));
    expect(cards()).toEqual([]);

    // Resumed, the same card is offered: the offer path is live, so the silence above was the pause.
    await api("POST", "/api/remote-control", { channel: app, paused: false });
    await expect.poll(() => cards().length, { timeout: 30_000, interval: 200 }).toBe(1);
  } finally { await fixture.close(); }
}, 180_000);
