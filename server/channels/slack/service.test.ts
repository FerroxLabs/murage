import { mkdtempSync, readFileSync, readdirSync, writeFileSync, renameSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { SlackService } from "./service.ts";
import type { SlackTransport } from "./transport.ts";
import { ChannelSendError } from "../durable-delivery.ts";
import { committedLedgerRecords } from "../delivery-ledger-store.ts";
import { ledgerFilesIn, rawText } from "../delivery-ledger-test-support.ts";
import { removeTempDirSync } from "../../testing/cleanup.ts";
const roots: string[] = [], services: SlackService[] = [];
afterEach(async () => { for (const s of services.splice(0)) await s.stop(); for (const p of roots.splice(0)) removeTempDirSync(p); vi.useRealTimers(); });
const flush = async () => { for (let i = 0; i < 15; i++) await Promise.resolve(); };
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "murage-slack-service-")); roots.push(dir);
  const callbacks: Array<(raw: unknown, ack: () => Promise<void>) => void> = [], health: Array<(s: "connected" | "disconnected" | "error") => void> = [];
  let chief = true, id = 0;
  const retained = new Map<string, { id: string }>();
  const enqueue = vi.fn(({ deliveryId }: { deliveryId: string; prompt: string }) => { const r = retained.get(deliveryId) ?? { id: "run-" + deliveryId }; retained.set(deliveryId, r); return r; });
  const result = vi.fn((_id: string) => ({ status: "completed", output: "answer" }));
  const sendText = vi.fn(async ({ dmId }: { dmId: string; text: string; signal: AbortSignal }) => ({ channel: dmId, ts: "1.2" }));
  const verifyBot = vi.fn(async () => ({ teamId: "TEAM", userId: "UBOT", botId: "BOT" }));
  const stop = vi.fn(async () => {});
  const transport = vi.fn((): SlackTransport => ({ verifyBot, sendText, stop,
    start: async (cb, h) => { callbacks.push(cb); health.push(h); h("connected"); } }));
  const revokeRuns = vi.fn(async () => {});
  const options = { dataDir: dir, chosen: { teamId: "TEAM", appId: "APP", ownerUserId: "UOWNER", chiefBotId: "chief" },
    transport, isCurrentChief: () => chief, runs: () => ({ enqueue, result }), revokeRuns, now: () => 1000000000 };
  const service = new SlackService(options); services.push(service);
  const raw = (text: string, eventId = "Ev" + ++id) => ({ type: "events_api", body: { type: "event_callback", team_id: "TEAM", api_app_id: "APP", event_id: eventId,
    event_time: 1000000, authorizations: [{ team_id: "TEAM", user_id: "UBOT", is_bot: true }],
    event: { type: "message", channel_type: "im", channel: "DOWNER", user: "UOWNER", text } } });
  const emit = async (event: unknown, ack = vi.fn(async () => {})) => { callbacks.at(-1)!(event, ack); await flush(); return ack; };
  const pair = async () => { const p = await service.pair(); await emit(raw("/pair " + p.code)); sendText.mockClear(); return p; };
  return { dir, options, service, pair, raw, emit, callbacks, health, enqueue, result, sendText, verifyBot, stop, revokeRuns, retained,
    invalidate: () => { chief = false; } };
}
it.each(["pair ", "/pair ", " /pair "])("accepts Slack composer pairing form %s only for the exact owner and challenge", async prefix => {
  const f = fixture(), p = await f.service.pair();
  const stranger = f.raw(prefix + p.code); stranger.body.event.user = "UOTHER";
  await f.emit(stranger); expect(f.service.status().paired).toBe(false);
  await f.emit(f.raw(prefix + "0".repeat(64))); expect(f.service.status().paired).toBe(false);
  await f.emit(f.raw(prefix + p.code + " extra")); expect(f.service.status().paired).toBe(false);
  await f.emit(f.raw(prefix + p.code)); expect(f.service.status().paired).toBe(true);
  expect(f.enqueue).not.toHaveBeenCalled();
  expect(f.sendText).toHaveBeenCalledTimes(1);
});
it("requires the named owner challenge and durably accepts before ACK, not model completion", async () => {
  const f = fixture(), p = await f.service.pair();
  const bad = f.raw("/pair " + p.code); bad.body.event.user = "UOTHER"; await f.emit(bad);
  expect(f.service.status().paired).toBe(false); expect(f.enqueue).not.toHaveBeenCalled();
  await f.emit(f.raw("/pair " + p.code)); expect(f.service.status().paired).toBe(true);
  expect(f.sendText).toHaveBeenCalledWith(expect.objectContaining({ text: "Slack is paired with Murage. Before chatting, link this channel account in Murage Settings → Memory. Then send your message again." }));
  f.sendText.mockClear();
  const ack = vi.fn(async () => {
    expect(rawText(ledgerFilesIn(join(f.dir, "channels/slack"))[0]!)).toContain("EvREQUEST");
    expect(f.enqueue).not.toHaveBeenCalled();
  });
  await f.emit(f.raw("hello", "EvREQUEST"), ack);
  expect(ack).toHaveBeenCalledTimes(1); expect(f.enqueue).toHaveBeenCalledTimes(1);
  expect(f.sendText.mock.calls[0][0]).toMatchObject({ dmId: "DOWNER", text: "answer" });
});
it("ACK retry and overlapping duplicate envelopes retain one model run", async () => {
  const f = fixture(); await f.pair(); const e = f.raw("hello", "EvSAME");
  await f.emit(e, vi.fn(async () => { throw new Error("lost ack"); }));
  await f.emit(e); await f.emit(e); await f.service.tick();
  expect(f.enqueue).toHaveBeenCalledTimes(1); expect(f.sendText).toHaveBeenCalledTimes(1);
});
it("rejects wrong DM, all interactive approval authority and stopped callbacks", async () => {
  const f = fixture(); await f.pair();
  const e = f.raw("hello"); e.body.event.channel = "DOTHER"; await f.emit(e);
  await f.emit({ type: "interactive", body: { actions: [{ action_id: "allow", value: "expired" }] } });
  await f.emit(f.raw("yes")); expect(f.enqueue).not.toHaveBeenCalled();
  expect(f.sendText.mock.calls[0][0].text).toContain("Review approvals in Murage");
  await f.service.revoke(); const count = f.sendText.mock.calls.length; await f.emit(f.raw("after revoke"));
  expect(f.sendText).toHaveBeenCalledTimes(count); expect(f.revokeRuns).toHaveBeenCalledTimes(1);
});
it("resumes the exact saved identity; Chief changes pause instead of rerouting", async () => {
  const f = fixture(); await f.pair(); await f.service.stop();
  const restarted = new SlackService(f.options); services.push(restarted); await restarted.resume();
  expect(restarted.status()).toMatchObject({ paired: true, enabled: true });
  f.invalidate(); await restarted.tick(); expect(restarted.status()).toMatchObject({ state: "blocked", enabled: false, error: "chief-changed" });
  expect(f.revokeRuns).toHaveBeenCalledTimes(1);
  const disk = JSON.parse(readFileSync(join(f.dir, "channels/slack/connection.json"), "utf8")); expect(disk.paused).toBe(true);
});
it("identity mismatch blocks saved pairing without sending or overwriting", async () => {
  const f = fixture(); await f.pair(); await f.service.stop();
  f.verifyBot.mockResolvedValue({ teamId: "OTHER", userId: "UBOT", botId: "BOT" });
  const restarted = new SlackService(f.options); services.push(restarted); await restarted.resume();
  expect(restarted.status()).toMatchObject({ state: "blocked", error: "identity-mismatch" }); expect(f.sendText).not.toHaveBeenCalled();
});
it("offline startup retries once per bounded clock deadline without model work", async () => {
  const f = fixture(); await f.pair(); await f.service.stop(); vi.useFakeTimers();
  f.verifyBot.mockRejectedValueOnce(new ChannelSendError("offline", false)); f.verifyBot.mockClear();
  const restarted = new SlackService(f.options); services.push(restarted); await restarted.resume();
  expect(restarted.status().state).toBe("retry"); expect(f.verifyBot).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1999); expect(f.verifyBot).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1); expect(f.verifyBot).toHaveBeenCalledTimes(2); expect(restarted.status().enabled).toBe(true);
});
it("rejects persisted binding fields inconsistent with the chosen app/owner/Chief", async () => {
  const f = fixture(); await f.pair(); await f.service.stop();
  const file = join(f.dir, "channels/slack/connection.json"), saved = JSON.parse(readFileSync(file, "utf8"));
  saved.binding.chiefBotId = "other-chief"; writeFileSync(file, JSON.stringify(saved));
  const restarted = new SlackService(f.options); services.push(restarted); await restarted.resume();
  expect(restarted.status()).toMatchObject({ state: "blocked", enabled: false });
  expect(f.sendText).not.toHaveBeenCalled(); expect(f.enqueue).not.toHaveBeenCalled();
});
it("revoke still cancels bound runs if the connection file cannot be written", async () => {
  const f = fixture(); await f.pair();
  const file = join(f.dir, "channels/slack/connection.json"); renameSync(file, file + ".original"); mkdirSync(file);
  await expect(f.service.revoke()).rejects.toThrow("needs recovery");
  expect(f.revokeRuns).toHaveBeenCalledTimes(1); expect(f.service.status()).toMatchObject({ enabled: false, state: "blocked" });
  await f.emit(f.raw("do not dispatch")); expect(f.enqueue).not.toHaveBeenCalled();
});
it("temporary disconnect keeps the saved binding authoritative but blocks transport sends", async () => {
  const f = fixture(); await f.pair();
  const saved = JSON.parse(readFileSync(join(f.dir, "channels/slack/connection.json"), "utf8"));
  f.health.at(-1)!("disconnected"); expect(f.service.isCurrent(saved.binding)).toBe(true);
  await f.service.tick(); expect(f.sendText).not.toHaveBeenCalled();
  await f.service.stop(); expect(f.service.isCurrent(saved.binding)).toBe(false);
});

it("Cloud refuses raw sign-in codes before Slack persistence or enqueue", async () => {
  vi.stubEnv("MURAGE_CLOUD_ROLE", "home");
  try {
    const f = fixture(); await f.pair();
    const code = "4/fixtureCodeSecret0123456789";
    await f.emit(f.raw(code));
    expect(f.enqueue).not.toHaveBeenCalled();
    for (const file of readdirSync(join(f.dir, "channels/slack"))) expect(readFileSync(join(f.dir, "channels/slack", file), "utf8")).not.toContain(code);
    expect(f.sendText).toHaveBeenCalledWith(expect.objectContaining({ text: "That looks like a sign-in code. Paste it in the sign-in dialog, not here." }));
  } finally { vi.unstubAllEnvs(); }
});

it("a reconnect while a reply waits for its receipt sends the next reply once and keeps newer messages", async () => {
  const f = fixture(); await f.pair();
  f.result.mockReturnValue({ status: "running", output: "" });
  await f.emit(f.raw("first", "EvONE")); await f.emit(f.raw("second", "EvTWO"));
  f.result.mockImplementation((id: string) => ({ status: "completed", output: "answer " + id.split(":").at(-1) }));
  let receipt!: (sent: { channel: string; ts: string }) => void;
  f.sendText.mockImplementationOnce(() => new Promise(resolve => { receipt = resolve; }));
  vi.useFakeTimers();
  void f.service.tick(); await flush();
  const texts = () => f.sendText.mock.calls.map(call => call[0].text);
  expect(texts()).toEqual(["answer EvONE"]);
  f.health.at(-1)!("disconnected");
  await vi.advanceTimersByTimeAsync(2000); expect(f.service.status()).toMatchObject({ state: "connected", enabled: true });
  await f.service.tick(); await f.emit(f.raw("third", "EvTHREE"));
  expect(texts()).toEqual(["answer EvONE", "answer EvTWO", "answer EvTHREE"]);
  // The first reply's receipt arrives only now, on the connection that was replaced.
  receipt({ channel: "DOWNER", ts: "1.3" }); await flush();
  expect(texts()).toEqual(["answer EvONE", "answer EvTWO", "answer EvTHREE"]);
  // The settled second reply left the records when the third message came in.
  const records = committedLedgerRecords(ledgerFilesIn(join(f.dir, "channels/slack"))[0]!) as Array<{ deliveryId: string; state: string }>;
  expect(records.map(r => [r.deliveryId.split(":").at(-1), r.state])).toEqual([["EvONE", "uncertain"], ["EvTHREE", "sent"]]);
});

it("a reconnect while a limit notice waits for its receipt does not send the notice again", async () => {
  const f = fixture(); await f.pair();
  const waiting = { status: "queued", output: "", notice: "The engine is at its limit. This starts when it resets." };
  f.result.mockReturnValue(waiting);
  let receipt!: (sent: { channel: string; ts: string }) => void;
  f.sendText.mockImplementationOnce(() => new Promise(resolve => { receipt = resolve; }));
  vi.useFakeTimers();
  await f.emit(f.raw("first", "EvONE"));
  const texts = () => f.sendText.mock.calls.map(call => call[0].text);
  expect(texts()).toEqual([waiting.notice]);
  f.health.at(-1)!("disconnected");
  await vi.advanceTimersByTimeAsync(2000); expect(f.service.status()).toMatchObject({ state: "connected", enabled: true });
  await f.service.tick();
  receipt({ channel: "DOWNER", ts: "1.3" }); await flush();
  await f.service.tick();
  expect(texts()).toEqual([waiting.notice]);
});

it("delivers a long Slack answer in order once across a retry of the second part", async () => {
  const f = fixture(); await f.pair();
  const output = "x".repeat(3975) + "🌱" + "x".repeat(12000) + "last";
  f.result.mockReturnValue({ status: "completed", output });
  f.sendText.mockResolvedValueOnce({ channel: "DOWNER", ts: "1.1" }).mockRejectedValueOnce(new ChannelSendError("offline", false));
  const message = f.raw("long answer");
  await f.emit(message); await f.service.tick();
  expect(f.sendText).toHaveBeenCalledTimes(2);
  f.options.now = () => 1000010000;
  await f.service.stop();
  const restarted = new SlackService(f.options); services.push(restarted); await restarted.resume(); await restarted.tick();
  await f.emit(message); await restarted.tick();
  const parts = f.sendText.mock.calls.map(([input]) => input.text);
  expect(parts[1]).toBe(parts[2]);
  parts.splice(1, 1);
  expect(parts.every(part => part.length <= 4000 && !/\p{Surrogate}/u.test(part))).toBe(true);
  expect(parts.map(part => part.replace(/^\(\d+\/\d+\)\n/, "")).join("")).toBe(output);
  expect(f.enqueue).toHaveBeenCalledTimes(1);
});
