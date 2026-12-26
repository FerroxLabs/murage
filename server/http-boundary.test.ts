import { request } from "node:http";
import { connect } from "node:net";
import { describe, expect, it } from "vitest";
import WebSocket from "ws";

import { launchVerificationServer } from "../scripts/control-murage.ts";

// fetch normalizes/rejects malformed URLs before sending them. Keep the raw
// request target intact, and exercise the real Node listener in its own process.
async function rawGet(port: number, path: string, headers: Record<string, string> = {}) {
  return new Promise<{ status: number; body: string }>((resolve, reject) => {
    const req = request({ hostname: "127.0.0.1", port, path, headers, agent: false }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => { body += chunk; });
      res.on("end", () => resolve({ status: res.statusCode!, body }));
      res.on("error", reject);
    });
    req.setTimeout(3_000, () => req.destroy(new Error("request timed out")));
    req.on("error", reject);
    req.end();
  });
}

describe("malformed request targets stay inside the HTTP boundary", () => {
  it.each([
    { listener: "harness", offset: 0, health: "/api/health", app: "murage" },
    { listener: "webhooks", offset: 1, health: "/health", app: "murage-webhooks" },
  ])("$listener survives malformed targets and still serves health", async ({ offset, health, app }) => {
    const fixture = await launchVerificationServer();
    console.info("HTTP boundary fixture", fixture.info);
    const port = Number(new URL(fixture.info.url).port) + offset;
    try {
      for (const target of ["http://[", "http://127.0.0.1:bad/", "//["]) {
        const response = await rawGet(port, target);
        expect(response.status).toBe(400);
        expect(JSON.parse(response.body)).toEqual({ error: "Invalid request target" });
        const healthy = await rawGet(port, health);
        expect(healthy.status).toBe(200);
        expect(JSON.parse(healthy.body)).toMatchObject({ app });
        expect(fixture.child.exitCode).toBeNull();
        expect(fixture.child.signalCode).toBeNull();
        if (offset === 0) expect(JSON.parse(healthy.body).pid).toBe(fixture.info.pid);
      }
      // Valid absolute-form targets continue to route normally.
      expect((await rawGet(port, `http://localhost:${port}${health}?probe=1`)).status).toBe(200);
      expect((await rawGet(port, "/no-such-boundary-test-route")).status).toBe(404);
      if (offset === 0) {
        expect((await rawGet(port, health, { host: "evil.example" })).status).toBe(403);
        expect((await rawGet(port, health, { origin: "https://evil.example" })).status).toBe(403);
      }
    } finally {
      await fixture.close();
    }
  }, 30_000);

  // The upgrade listener parses the address before any path, origin or ticket check, so a throw there ended the server and every running turn.
  it("a malformed upgrade address closes that connection only: an open call stays open and a new one opens and stays open", async () => {
    const fixture = await launchVerificationServer();
    const port = Number(new URL(fixture.info.url).port);
    const upgrade = (target: string) => new Promise<string>((resolve) => {
      let seen = "";
      const socket = connect(port, "127.0.0.1", () => socket.write(`GET ${target} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n`));
      socket.setTimeout(3_000, () => { seen += "[left open]"; socket.destroy(); });
      socket.on("data", (chunk) => { seen += chunk.toString("latin1"); });
      socket.on("error", () => {});
      socket.once("close", () => resolve(seen));
    });
    const desktop = { "content-type": "application/json", "x-murage-surface": "desktop", "x-murage-surface-secret": ((await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json()) as { secret: string }).secret };
    const post = async (path: string, body: unknown): Promise<any> => {
      const response = await fetch(fixture.info.url + path, { method: "POST", headers: desktop, body: JSON.stringify(body) });
      expect(response.status, path).toBeLessThan(300);
      return response.json();
    };
    const sockets: WebSocket[] = [];
    // A good upgrade the product really keeps open: a bot's call channel, which answers each numbered message.
    const openCall = async (name: string) => {
      const { bot } = await post("/api/bots", { name });
      const { callId } = await post("/api/calls/sessions", { botId: bot.id, threadId: bot.threadId, device: "desktop:fixture" });
      const { ticket } = await post(`/api/calls/sessions/${callId}/ticket`, { device: "desktop:fixture" });
      const socket = new WebSocket(`ws://127.0.0.1:${port}/api/calls/sessions/${callId}/live?ticket=${ticket}`, { headers: desktop });
      sockets.push(socket);
      const answered: unknown[] = [];
      let ended: string | undefined;
      socket.on("message", (bytes) => { answered.push(JSON.parse(bytes.toString()).seq); });
      socket.on("error", (error) => { ended ??= String(error); });
      socket.on("close", (code) => { ended ??= `closed ${code}`; });
      await expect.poll(() => ended ?? socket.readyState, { timeout: 3_000 }).toBe(WebSocket.OPEN);
      let seq = 0;
      return async () => {
        const mine = ++seq;
        if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ seq: mine }));
        await expect.poll(() => ended ?? (answered.includes(mine) ? "answered" : "silent"), { timeout: 3_000 }).toBe("answered");
        expect(socket.readyState).toBe(WebSocket.OPEN);
      };
    };
    try {
      const before = await openCall("Before");
      for (const target of ["//", "//[", "http://["]) {
        expect(await upgrade(target), target).not.toContain("[left open]");
        const healthy = await rawGet(port, "/api/health");
        expect({ target, status: healthy.status, pid: JSON.parse(healthy.body).pid, exit: fixture.child.exitCode }).toEqual({ target, status: 200, pid: fixture.info.pid, exit: null });
        await before();
      }
      const after = await openCall("After");
      await after();
      for (const target of ["//", "/", "/api/voice/stream"]) {
        await upgrade(target);
        expect((await rawGet(port, "/api/health")).status).toBe(200);
        await before();
        await after();
      }
    } finally {
      for (const socket of sockets) socket.terminate();
      await fixture.close();
    }
  }, 30_000);
});
