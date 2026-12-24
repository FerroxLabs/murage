// W-PONG (GHSA-37g9-w4hg-h9qr): a peer that pings and never reads makes ws < 8.23.0 queue automatic pongs without bound.
// Each Murage WebSocketServer site has one W-PONG case in its own test file (table: q1025-relprep SITES.md); the case opens a peer
// through the site's real upgrade path, stops reading, floods pings, and expects the server to drop it (8.23.0: maxPendingAutoPongs 60).
import net from "node:net";

/** One masked ping frame with a 125-byte payload (mask key 0: payload bytes unchanged). */
const PING = Buffer.concat([Buffer.from([0x89, 0x80 | 125, 0, 0, 0, 0]), Buffer.alloc(125, 0x61)]);

/** The open ws client's own TCP socket, so the flood can stop it reading for good. */
export function wpongSock(ws: unknown): net.Socket { return (ws as { _socket: net.Socket })._socket; }

/** A raw peer: completes the WebSocket handshake on url; throws unless the server answered 101. */
export async function wpongRawPeer(url: string): Promise<net.Socket> {
  const u = new URL(url); const socket = net.connect(Number(u.port), u.hostname); socket.on("error", () => {});
  await new Promise<void>((resolve, reject) => socket.once("connect", () => resolve()).once("error", reject));
  socket.write(`GET ${u.pathname}${u.search} HTTP/1.1\r\nHost: ${u.host}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n`);
  let head = ""; await new Promise<void>((resolve, reject) => {
    const onData = (chunk: Buffer) => { head += chunk.toString("latin1"); if (head.includes("\r\n\r\n")) { socket.off("data", onData); resolve(); } };
    socket.on("data", onData); socket.once("close", () => reject(new Error("W-PONG setup: closed before the handshake answer")));
  });
  if (!head.startsWith("HTTP/1.1 101")) throw new Error(`W-PONG setup: upgrade refused: ${head.split("\r\n")[0]}`);
  return socket;
}

/** Stops reading on socket (paused, data listeners removed), writes up to 400000 pings for at most 20 s, waits 3 s; reports whether the server closed it. */
export async function wpongFlood(socket: net.Socket): Promise<{ closed: boolean; sent: number }> {
  const state = { closed: socket.destroyed }; socket.on("close", () => { state.closed = true; }); socket.on("error", () => {});
  socket.pause(); socket.removeAllListeners("data");
  const chunk = Buffer.concat(Array.from({ length: 1000 }, () => PING)); const end = Date.now() + 20_000; let sent = 0;
  while (!state.closed && sent < 400_000 && Date.now() < end) {
    const ok = socket.write(chunk); sent += 1000;
    if (!ok) await new Promise<void>((resolve) => { const t = setTimeout(resolve, 200); socket.once("drain", () => { clearTimeout(t); resolve(); }); });
  }
  const settle = Date.now() + 3000; while (!state.closed && Date.now() < settle) await new Promise((resolve) => setTimeout(resolve, 20));
  if (!state.closed) socket.destroy();
  return { closed: state.closed, sent };
}
