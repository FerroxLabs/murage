// The real Slack SDK against a local stand-in for Slack. The service owns every
// reconnect, so it has to hear about each ended connection exactly as before.
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, expect, it, vi } from "vitest";
import { WebSocketServer, type WebSocket } from "ws";
import { SlackSocketTransport, type SlackSDKFactory } from "./transport.ts";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });

async function slack(options: { hello?: boolean } = {}) {
  const sockets: WebSocket[] = [], acks: string[] = [];
  let opens = 0;
  const http: Server = createServer((request, response) => {
    if (request.url?.endsWith("apps.connections.open")) opens += 1;
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify({ ok: true, url: `ws://127.0.0.1:${(http.address() as AddressInfo).port}/link` }));
  });
  const wss = new WebSocketServer({ server: http });
  wss.on("connection", socket => {
    sockets.push(socket);
    socket.on("message", raw => acks.push(String(raw)));
    if (options.hello !== false) socket.send(JSON.stringify({ type: "hello", num_connections: 1 }));
  });
  await new Promise<void>(resolve => http.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise<void>(resolve => { for (const s of wss.clients) s.terminate(); wss.close(); http.close(() => resolve()); http.closeAllConnections(); }));
  const slackApiUrl = `http://127.0.0.1:${(http.address() as AddressInfo).port}/api/`;
  // The options of the product's own factory, pointed at the stand-in.
  const factory: SlackSDKFactory = async (appToken, botToken, safeError) => {
    const [{ SocketModeClient }, { WebClient, LogLevel }] = await Promise.all([import("@slack/socket-mode"), import("@slack/web-api")]);
    const logger = { debug: () => {}, info: () => {}, warn: () => {}, error: safeError, getLevel: () => LogLevel.ERROR, setLevel: () => {}, setName: () => {} };
    const clientOptions = { slackApiUrl, retryConfig: { retries: 0 }, rejectRateLimitedCalls: true, timeout: 10_000, maxRequestConcurrency: 1, allowAbsoluteUrls: false, logger };
    return { socket: new SocketModeClient({ appToken, autoReconnectEnabled: false, logger, clientOptions }), web: new WebClient(botToken, clientOptions) } as never;
  };
  const transport = new SlackSocketTransport({ appToken: "fake-app", botToken: "fake-bot", factory });
  cleanups.push(() => transport.stop());
  return { transport, sockets, acks, opens: () => opens, live: () => wss.clients.size };
}

it("delivers and acknowledges an event, and reports Slack ending the connection without reconnecting itself", async () => {
  const s = await slack(), health: string[] = [], events: unknown[] = [];
  await s.transport.start((event, ack) => { events.push(event); void ack(); }, state => health.push(state));
  expect(health).toEqual(["connected"]);
  s.sockets[0]!.send(JSON.stringify({ type: "events_api", envelope_id: "E1", accepts_response_payload: false, payload: { event: { type: "message", text: "hi" } } }));
  await vi.waitFor(() => expect(s.acks.map(ack => JSON.parse(ack).envelope_id)).toEqual(["E1"]));
  expect(events).toEqual([{ type: "events_api", body: { event: { type: "message", text: "hi" } } }]);

  s.sockets[0]!.send(JSON.stringify({ type: "disconnect", reason: "refresh_requested" }));
  await vi.waitFor(() => expect(health).toContain("disconnected"));
  await vi.waitFor(() => expect(s.live()).toBe(0));
  expect(health).toEqual(["connected", "disconnected"]);
  expect(s.opens()).toBe(1);
});

it("reports a dropped connection as disconnected", async () => {
  const s = await slack(), health: string[] = [];
  await s.transport.start(() => {}, state => health.push(state));
  s.sockets[0]!.terminate();
  await vi.waitFor(() => expect(health).toContain("disconnected"));
  expect(s.opens()).toBe(1);
});

it("leaves no connection behind when it is stopped while still connecting", async () => {
  const s = await slack({ hello: false });
  const started = s.transport.start(() => {}, () => {}).then(() => "done", () => "done");
  await vi.waitFor(() => expect(s.sockets).toHaveLength(1));
  await s.transport.stop();
  expect(await started).toBe("done");
  await vi.waitFor(() => expect(s.live()).toBe(0));
});
