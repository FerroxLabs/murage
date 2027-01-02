// The Inbox is scoped by the harness to the threads a companion can see, and
// the harness only believes it is talking to the companion when the private
// launch proof arrives with the request. So the door has to add that proof on
// these two routes — its own, never one a browser sent — and on no others.
import { createServer, request, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it, vi } from "vitest";
import { cookieName, createBrowserHandler, type BrowserDeviceStore } from "../src/browser.ts";

const PRIVATE_TOKEN = "c".repeat(64);
const listen = async (server: Server) => {
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  return (server.address() as AddressInfo).port;
};
const close = async (server: Server) => {
  server.closeAllConnections();
  await new Promise<void>(resolve => server.close(() => resolve()));
};
const devices: BrowserDeviceStore = {
  redeem: () => ({ error: "unused" }), openSession: () => null, closeSession: () => false, renewSession: () => null, signOutDevice: () => null,
  issuePushTokens: () => null, pushBinding: () => null, approvalIdentity: () => null, authenticatePush: () => null,
  resolveSession: value => value === "paired-session" ? {
    device: { id: "paired", name: "Fixture", cloudDesktopAccess: false }, session: { expiresAt: Date.now() + 60_000 },
    sessionId: "paired-session-record",
  } : null,
  sessionDeadline: id => id === "paired-session-record" ? Date.now() + 60_000 : null,
};

describe("the browser door's Inbox", () => {
  it("forwards its own launch proof on the two Inbox routes and nowhere else", async () => {
    const seen: Array<{ url: string; headers: IncomingHttpHeaders }> = [];
    const harness = createServer((req, res) => {
      seen.push({ url: req.url ?? "", headers: req.headers });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });
    const harnessPort = await listen(harness);
    const door = createServer(createBrowserHandler({
      harnessPort, companionToken: PRIVATE_TOKEN,
      identity: () => ({ scheme: "http", hosts: new Set(["127.0.0.1"]) }), devices,
    }));
    const port = await listen(door);
    const headers = {
      "content-type": "application/json", origin: `http://127.0.0.1:${port}`,
      cookie: `${cookieName("http")}=paired-session`, "x-murage-companion-token": "attacker-supplied-proof",
    };
    try {
      const listed = await fetch(`http://127.0.0.1:${port}/api/inbox?view=decisions&pageSize=1`, { headers });
      expect(listed.status).toBe(200);
      expect(seen.at(-1)!.url).toBe("/api/inbox?view=decisions&pageSize=1");
      expect(seen.at(-1)!.headers["x-murage-companion-token"]).toBe(PRIVATE_TOKEN);
      expect(seen.at(-1)!.headers["x-murage-companion"]).toBe("1");
      expect(await listed.text()).not.toContain(PRIVATE_TOKEN);

      const marked = await fetch(`http://127.0.0.1:${port}/api/inbox/state`, { method: "POST", headers, body: "{}" });
      expect(marked.status).toBe(200);
      expect(seen.at(-1)!.headers["x-murage-companion-token"]).toBe(PRIVATE_TOKEN);

      const other = await fetch(`http://127.0.0.1:${port}/api/bots`, { headers });
      expect(other.status).toBe(200);
      expect(seen.at(-1)!.headers["x-murage-companion-token"]).toBeUndefined();
    } finally { await close(door); await close(harness); }
  });

  it("forwards its own launch proof on a call's two routes too", async () => {
    const seen: Array<{ url: string; headers: IncomingHttpHeaders }> = [];
    const harness = createServer((req, res) => {
      seen.push({ url: req.url ?? "", headers: req.headers });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });
    const harnessPort = await listen(harness);
    const door = createServer(createBrowserHandler({
      harnessPort, companionToken: PRIVATE_TOKEN,
      identity: () => ({ scheme: "http", hosts: new Set(["127.0.0.1"]) }), devices,
    }));
    const port = await listen(door);
    const headers = {
      "content-type": "application/json", origin: `http://127.0.0.1:${port}`,
      cookie: `${cookieName("http")}=paired-session`, "x-murage-companion-token": "attacker-supplied-proof",
    };
    try {
      for (const route of ["voice-host", "call-note"]) {
        const answer = await fetch(`http://127.0.0.1:${port}/api/bots/bot_1/${route}`, { method: "POST", headers, body: "{}" });
        expect(answer.status, route).toBe(200);
        expect(seen.at(-1)!.url).toBe(`/api/bots/bot_1/${route}`);
        expect(seen.at(-1)!.headers["x-murage-companion-token"], route).toBe(PRIVATE_TOKEN);
      }
    } finally { await close(door); await close(harness); }
  });

  it("replaces a browser's proof with its own on an image upload", async () => {
    const seen: Array<{ url: string; headers: IncomingHttpHeaders; bytes: number }> = [];
    const harness = createServer((req, res) => {
      let bytes = 0;
      req.on("data", (chunk: Buffer) => { bytes += chunk.length; });
      req.on("end", () => {
        seen.push({ url: req.url ?? "", headers: req.headers, bytes });
        res.writeHead(201, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
      });
    });
    const harnessPort = await listen(harness);
    const door = createServer(createBrowserHandler({
      harnessPort, companionToken: PRIVATE_TOKEN,
      identity: () => ({ scheme: "http", hosts: new Set(["127.0.0.1"]) }), devices,
    }));
    const port = await listen(door);
    try {
      const uploaded = await fetch(`http://127.0.0.1:${port}/api/attachments?threadId=thread_1`, {
        method: "POST", body: Buffer.alloc(2048, 7),
        headers: {
          "content-type": "image/png", origin: `http://127.0.0.1:${port}`,
          cookie: `${cookieName("http")}=paired-session`, "x-murage-companion-token": "attacker-supplied-proof",
        },
      });
      expect(uploaded.status).toBe(201);
      expect(seen.at(-1)!.url).toBe("/api/attachments?threadId=thread_1");
      expect(seen.at(-1)!.headers["x-murage-companion-token"]).toBe(PRIVATE_TOKEN);
      expect(seen.at(-1)!.bytes).toBe(2048);
      expect(await uploaded.text()).not.toContain(PRIVATE_TOKEN);
    } finally { await close(door); await close(harness); }
  });

  it("explains an image upload refused because the sidecar was launched without the proof", async () => {
    const door = createServer(createBrowserHandler({
      harnessPort: 1, identity: () => ({ scheme: "http", hosts: new Set(["127.0.0.1"]) }), devices,
    }));
    const port = await listen(door);
    try {
      const response = await fetch(`http://127.0.0.1:${port}/api/attachments?threadId=thread_1`, {
        method: "POST", body: "x",
        headers: { "content-type": "image/png", origin: `http://127.0.0.1:${port}`, cookie: `${cookieName("http")}=paired-session` },
      });
      expect(response.status).toBe(503);
      expect(await response.text()).toContain("sending images requires");
    } finally { await close(door); }
  });

  it("explains a call refused because the sidecar was launched without the proof", async () => {
    const door = createServer(createBrowserHandler({
      harnessPort: 1, identity: () => ({ scheme: "http", hosts: new Set(["127.0.0.1"]) }), devices,
    }));
    const port = await listen(door);
    try {
      const response = await fetch(`http://127.0.0.1:${port}/api/bots/bot_1/voice-host`, {
        method: "POST", body: "{}",
        headers: { "content-type": "application/json", origin: `http://127.0.0.1:${port}`, cookie: `${cookieName("http")}=paired-session` },
      });
      expect(response.status).toBe(503);
      expect(await response.text()).toContain("calls require");
    } finally { await close(door); }
  });

  it("explains presence refused because the sidecar was launched without the proof, in a plain sentence", async () => {
    const door = createServer(createBrowserHandler({
      harnessPort: 1, identity: () => ({ scheme: "http", hosts: new Set(["127.0.0.1"]) }), devices,
    }));
    const port = await listen(door);
    try {
      const response = await fetch(`http://127.0.0.1:${port}/api/presence`, {
        method: "POST", body: "{}",
        headers: { "content-type": "application/json", origin: `http://127.0.0.1:${port}`, cookie: `${cookieName("http")}=paired-session` },
      });
      expect(response.status).toBe(503);
      expect(await response.json()).toEqual({ error: "Presence needs Murage and its companion to be started together by the desktop app or murage start." });
    } finally { await close(door); }
  });

  it("explains itself when the sidecar was launched without the proof", async () => {
    const door = createServer(createBrowserHandler({
      harnessPort: 1, identity: () => ({ scheme: "http", hosts: new Set(["127.0.0.1"]) }), devices,
    }));
    const port = await listen(door);
    try {
      const response = await fetch(`http://127.0.0.1:${port}/api/inbox`, {
        headers: { origin: `http://127.0.0.1:${port}`, cookie: `${cookieName("http")}=paired-session` },
      });
      expect(response.status).toBe(503);
      expect(await response.text()).toContain("started together");
    } finally { await close(door); }
  });
});

// A phone on cellular sends a 10 MiB photo for as long as the link needs. The
// harness wait must measure the harness, not the upload; while the body is
// still going up, only silence counts.
describe("an upload through the door", () => {
  const TIMEOUT = 300;
  /** A door with short clocks in front of a harness that answers once the
   * whole body is in, after `answerAfterMs`. */
  const rig = async (answerAfterMs = 0, onProgress?: (bytes: number) => void) => {
    const received: number[] = [];
    const harness = createServer((req, res) => {
      let bytes = 0;
      req.on("data", (chunk: Buffer) => {
        bytes += chunk.length;
        onProgress?.(bytes);
      });
      const answer = () => {
        received.push(bytes);
        res.writeHead(201, { "content-type": "application/json" });
        res.end(JSON.stringify({ bytes }));
      };
      req.on("end", () => { if (answerAfterMs) setTimeout(answer, answerAfterMs); else answer(); });
    });
    const harnessPort = await listen(harness);
    const door = createServer(createBrowserHandler({
      harnessPort, companionToken: PRIVATE_TOKEN, headersTimeoutMs: TIMEOUT, bodyIdleTimeoutMs: TIMEOUT,
      identity: () => ({ scheme: "http", hosts: new Set(["127.0.0.1"]) }), devices,
    }));
    const port = await listen(door);
    return { port, received, done: async () => { await close(door); await close(harness); } };
  };
  const startUpload = (port: number) => {
    const req = request({
      host: "127.0.0.1", port, method: "POST", path: "/api/attachments?threadId=thread_1",
      headers: { "content-type": "image/png", origin: `http://127.0.0.1:${port}`, cookie: `${cookieName("http")}=paired-session` },
    });
    const answer = new Promise<{ status: number; body: string }>((resolve, reject) => {
      req.once("response", res => {
        let body = "";
        res.on("data", (c) => { body += c; });
        res.once("end", () => { resolve({ status: res.statusCode ?? 0, body }); req.destroy(); });
        res.once("error", reject);
      });
      req.once("error", reject);
    });
    return { req, answer };
  };
  /** Send `chunks` of 1 KiB, `gapMs` apart, then optionally stop without ending. */
  const upload = (port: number, chunks: number, gapMs: number, end = true) => {
    const { req, answer } = startUpload(port);
    let sent = 0;
    const next = () => {
      if (sent === chunks) { if (end) req.end(); return; }
      sent += 1;
      req.write(Buffer.alloc(1024, 7));
      setTimeout(next, gapMs);
    };
    next();
    return answer;
  };

  it("lets a slow upload take far longer than the harness wait, as long as bytes keep arriving", async ({ onTestFinished }) => {
    let onProgress: (bytes: number) => void = () => {};
    const { port, received, done } = await rig(0, bytes => onProgress(bytes));
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const { req, answer } = startUpload(port);
    onTestFinished(async () => {
      req.destroy();
      vi.useRealTimers();
      await done();
    });
    const started = Date.now();
    for (let chunk = 1; chunk <= 8; chunk++) {
      const forwarded = new Promise<null>(resolve => {
        onProgress = bytes => { if (bytes >= chunk * 1024) resolve(null); };
      });
      req.write(Buffer.alloc(1024, 7));
      // The socket has to deliver these bytes before the idle clock moves again.
      expect(await Promise.race([forwarded, answer]), "response before all chunks arrived").toBeNull();
      vi.advanceTimersByTime(200);
    }
    req.end();
    const response = await answer;
    expect(Date.now() - started).toBeGreaterThan(TIMEOUT * 4);
    expect(response.status).toBe(201);
    expect(JSON.parse(response.body)).toEqual({ bytes: 8 * 1024 });
    expect(received).toEqual([8 * 1024]);
  });

  it("gives up on an upload that stops sending bytes", async () => {
    const { port, received, done } = await rig();
    try {
      const answer = await upload(port, 2, 50, false);
      expect(answer.status).toBe(408);
      expect(answer.body).toContain("the upload stopped arriving");
      expect(received).toEqual([]);
    } finally { await done(); }
  });

  it("still gives up on a harness that takes too long once it has the whole upload", async () => {
    const { port, done } = await rig(TIMEOUT * 3);
    try {
      const answer = await upload(port, 3, 100);
      expect(answer.status).toBe(504);
    } finally { await done(); }
  });
});
