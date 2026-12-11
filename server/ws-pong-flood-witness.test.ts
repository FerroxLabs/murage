// W-PONG (GHSA-37g9-w4hg-h9qr) for the Chrome proxy's WebSocket server (user-chrome-proxy.ts:56); helper server/testing/wpong.ts.
// Real path: UserChromeProxy.start (user-chrome-proxy.ts:89) boots the production http server; its upgrade handler (:109-116) hands
// the socket to the proxy's own WebSocketServer. The peer floods masked pings on the engine URL and never reads.
// Expect: the server drops the peer (ws 8.23.0 terminates after maxPendingAutoPongs=60 unflushed pongs). ws 8.21.3 keeps it open.
import { afterEach, expect, it, vi } from "vitest";
import { WebSocketServer } from "ws";
import { UserChromeProxy } from "./user-chrome-proxy.ts";
import { wpongFlood, wpongRawPeer } from "./testing/wpong.ts";

const closers: (() => Promise<void> | void)[] = [];
afterEach(async () => { for (const close of closers.splice(0).reverse()) await close(); vi.restoreAllMocks(); });

async function allowedChrome() {
  const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await new Promise<void>((resolve) => wss.once("listening", () => resolve()));
  wss.on("connection", (socket) => socket.on("message", (raw) => {
    const message = JSON.parse(raw.toString()) as { id?: number; method?: string };
    socket.send(JSON.stringify({ id: message.id, result: message.method === "Target.getTargets" ? { targetInfos: [] } : { product: "Chrome/144" } }));
  }));
  closers.push(() => new Promise<void>((resolve) => { for (const c of wss.clients) c.terminate(); wss.close(() => resolve()); }));
  return `ws://127.0.0.1:${(wss.address() as { port: number }).port}/devtools/browser/fixture-browser`;
}

it("W-PONG user-chrome-proxy.ts:56 a peer that floods pings and never reads is dropped", async () => {
  vi.spyOn(console, "log").mockImplementation(() => {}); vi.spyOn(console, "error").mockImplementation(() => {});
  const proxy = await UserChromeProxy.start(await allowedChrome(), 5000); closers.push(() => proxy.close());
  const socket = await wpongRawPeer(proxy.engineUrl);   // setup: throws unless the production upgrade path answered 101
  closers.push(() => { socket.destroy(); });
  const r = await wpongFlood(socket);
  expect(r.closed, `peer kept after ${r.sent} unread pings`).toBe(true);   // W-PONG assertion
}, 60_000);
