// SR10 (LEDGER-1026, SWEEP-bricking-1210): Slack and Discord reply records that end rejected / uncertain /
// needs-review have no per-record review on these channels. At 200 of them the channel refused every new
// message ("Channel pending receipt limit") until revoke + pair. Each row drives the real service intake:
// 200 replies fail through the real drain, then the owner's next message must be accepted (time passes, or
// the owner presses Dismiss), and the warning counts go to 0 on Dismiss.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { SlackService } from "./slack/service.ts";
import { DiscordService } from "./discord/service.ts";
import { ChannelSendError } from "./durable-delivery.ts";
import { removeTempDirSync } from "../testing/cleanup.ts";

const roots: string[] = [], services: Array<{ stop(): Promise<void> }> = [];
afterEach(async () => { for (const s of services.splice(0)) await s.stop(); for (const p of roots.splice(0)) removeTempDirSync(p); });
const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
const DAY = 86_400_000;

function common(prefix: string) {
  const dir = mkdtempSync(join(tmpdir(), prefix)); roots.push(dir);
  const clock = { now: 1_000_000_000 };
  const runs = new Map<string, { id: string }>();
  const enqueue = vi.fn(({ deliveryId }: { deliveryId: string; prompt: string }) => { const r = runs.get(deliveryId) ?? { id: "run-" + deliveryId }; runs.set(deliveryId, r); return r; });
  const result = vi.fn(() => ({ status: "completed", output: "answer" }));
  return { dir, clock, enqueue, result };
}

function slack() {
  const c = common("murage-sr10-slack-");
  const callbacks: Array<(raw: unknown, ack: () => Promise<void>) => void> = [];
  const sendText = vi.fn(async ({ dmId }: { dmId: string; text: string; signal: AbortSignal }) => ({ channel: dmId, ts: "1.2" }));
  const service = new SlackService({ dataDir: c.dir, chosen: { teamId: "TEAM", appId: "APP", ownerUserId: "UOWNER", chiefBotId: "chief" },
    transport: () => ({ verifyBot: async () => ({ teamId: "TEAM", userId: "UBOT", botId: "BOT" }), sendText, stop: async () => {},
      start: async (cb: (raw: unknown, ack: () => Promise<void>) => void, h: (s: "connected") => void) => { callbacks.push(cb); h("connected"); } }),
    isCurrentChief: () => true, runs: () => ({ enqueue: c.enqueue, result: c.result }), revokeRuns: async () => {}, now: () => c.clock.now } as never);
  services.push(service);
  let id = 0;
  const send = async (text: string) => {
    const ack = vi.fn(async () => {});
    callbacks.at(-1)!({ type: "events_api", body: { type: "event_callback", team_id: "TEAM", api_app_id: "APP", event_id: "Ev" + ++id,
      event_time: Math.floor(c.clock.now / 1000), authorizations: [{ team_id: "TEAM", user_id: "UBOT", is_bot: true }],
      event: { type: "message", channel_type: "im", channel: "DOWNER", user: "UOWNER", text } } }, ack);
    await flush(); await service.tick(); await flush();
    return ack.mock.calls.length > 0;
  };
  const pair = async () => { const p = await service.pair(); await send("/pair " + p.code); sendText.mockClear(); };
  return { ...c, service, sendText, send, pair };
}

function discord() {
  const c = common("murage-sr10-discord-");
  const callbacks: Array<(raw: unknown) => void> = [];
  const sendText = vi.fn(async ({ dmId }: { dmId: string; text: string; signal: AbortSignal }) => ({ channel: dmId, messageId: "99" }));
  const service = new DiscordService({ dataDir: c.dir, chosen: { applicationId: "11", ownerUserId: "13", chiefBotId: "chief" },
    transport: () => ({ verifyBot: async () => ({ applicationId: "11", botUserId: "12" }), sendText, stop: async () => {},
      start: async (cb: (raw: unknown) => void, h: (s: "connected") => void) => { callbacks.push(cb); h("connected"); } }),
    isCurrentChief: () => true, runs: () => ({ enqueue: c.enqueue, result: c.result }), revokeRuns: async () => {}, now: () => c.clock.now } as never);
  services.push(service);
  let id = 100;
  const send = async (text: string) => {
    const before = c.enqueue.mock.calls.length;
    callbacks.at(-1)!({ applicationId: "11", botUserId: "12", id: String(++id), dmId: "14", channelType: 1, authorId: "13", authorBot: false, guildId: null,
      webhookId: null, type: 0, content: text, occurredAt: c.clock.now, attachments: 0, components: 0, forwarded: false });
    await flush(); await service.tick(); await flush();
    return c.enqueue.mock.calls.length > before;
  };
  const pair = async () => { const p = await service.pair(); await send("/pair " + p.code); sendText.mockClear(); };
  return { ...c, service, sendText, send, pair };
}

const channels = { slack, discord } as const;
const failures = {
  rejected: () => new ChannelSendError("forbidden", false),
  uncertain: () => new ChannelSendError("timeout", true),
} as const;

async function twoHundredFailed(name: keyof typeof channels, kind: keyof typeof failures) {
  const f = channels[name](); await f.pair();
  f.sendText.mockImplementation(async () => { throw failures[kind](); });
  for (let i = 0; i < 200; i++) { await f.send("question " + i); f.clock.now += 1000; }
  const status = f.service.status() as unknown as Record<string, number>;
  expect(status[kind]).toBe(200);
  f.sendText.mockReset(); f.sendText.mockImplementation((async ({ dmId }: { dmId: string }) => ({ channel: dmId, ts: "1.3", messageId: "100" })) as never);
  return f;
}

it.each([["slack", "rejected"], ["slack", "uncertain"], ["discord", "rejected"], ["discord", "uncertain"]] as const)(
  "SR10-TIME %s %s: 200 failed replies, eight days pass, the next message is accepted", async (name, kind) => {
    const f = await twoHundredFailed(name, kind);
    f.clock.now += 8 * DAY;
    const accepted = await f.send("after a week");
    expect(accepted, "the channel still refuses at the receipt limit").toBe(true);
  }, 60_000);

it.each([["slack", "rejected"], ["slack", "uncertain"], ["discord", "rejected"], ["discord", "uncertain"]] as const)(
  "SR10-DISMISS %s %s: 200 failed replies, the owner dismisses, the warning clears and the next message is accepted", async (name, kind) => {
    const f = await twoHundredFailed(name, kind);
    (f.service as unknown as { dismissFailed?: () => unknown }).dismissFailed?.();
    const status = f.service.status() as unknown as Record<string, number>;
    expect(status.uncertain + status.rejected + status.needsReview, "the warning does not clear").toBe(0);
    const accepted = await f.send("right away");
    expect(accepted, "the channel still refuses at the receipt limit").toBe(true);
    expect(f.enqueue.mock.calls.at(-1)![0].prompt).toContain("right away");
  }, 60_000);

// The Settings warning and WhatsApp's unfinished() limit both read ledger status(): a failed record past the window stops counting.
it.each([["slack", "rejected"], ["slack", "uncertain"], ["discord", "rejected"], ["discord", "uncertain"]] as const)(
  "SR10-WARN-TIME %s %s: 200 failed replies, eight days pass, the warning clears with no new message", async (name, kind) => {
    const f = await twoHundredFailed(name, kind);
    f.clock.now += 8 * DAY;
    const status = f.service.status() as unknown as Record<string, number>;
    expect(status.uncertain + status.rejected + status.needsReview, "the warning stays after the window").toBe(0);
  }, 60_000);
