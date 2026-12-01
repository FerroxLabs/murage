import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { afterEach, describe, expect, it } from "vitest";

// q1024-bumpcua W3 (cua-driver 0.55.0 -> 0.69.2), network-free: the Linux runtime's private-daemon handshake accepts the
// replies a real 0.69.2 `serve --embedded` daemon gave. The release-bytes witnesses W1/W2 are in
// scripts/cua-driver-bump-1024.test.mjs (nightly: they need the upstream archives).
const require = createRequire(import.meta.url);
const HERE = path.dirname(fileURLToPath(import.meta.url));
const cleanups = [];
afterEach(() => { for (const dir of cleanups.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });
const tmp = () => { const dir = fs.mkdtempSync(path.join(os.tmpdir(), "murage-cua-0692-")); cleanups.push(dir); return dir; };
const outcomeOf = (promise) => promise.then((value) => value, (error) => ({ error: error.message }));

describe("q1024-bumpcua: the Linux runtime accepts the 0.69.2 daemon", () => {
  // W3 Linux runtime: the private-daemon handshake (probePrivateDaemon over the real unix socket client) accepts the
  // replies a real 0.69.2 `serve --embedded` daemon gave (electron/fixtures/cua-0.69.2-daemon-replies.json).
  it.skipIf(process.platform === "win32")("W3 the Linux runtime handshake accepts a real 0.69.2 daemon", async () => {
    const { probePrivateDaemon } = require("./cua-linux-runtime.cjs");
    const replies = JSON.parse(fs.readFileSync(path.join(HERE, "fixtures", "cua-0.69.2-daemon-replies.json"), "utf8"));
    const socketPath = path.join(tmp(), "d.sock");
    const server = net.createServer((socket) => {
      let data = "";
      socket.on("data", (chunk) => {
        data += chunk;
        const newline = data.indexOf("\n");
        if (newline < 0) return;
        const request = JSON.parse(data.slice(0, newline));
        socket.end(`${JSON.stringify(replies[request.method] ?? { ok: false })}\n`);
      });
    });
    await new Promise((resolve) => server.listen(socketPath, resolve));
    try {
      const outcome = await outcomeOf(probePrivateDaemon(socketPath, { childPid: replies.metadata.result.pid, timeoutMs: 1_500 }).then((result) => ({
        driverVersion: result?.metadata?.driver_version ?? null,
        contractVersion: result?.metadata?.contract_version ?? null,
        tools: result?.tools?.length ?? null,
      })));
      expect(outcome).toEqual({ driverVersion: "0.69.2", contractVersion: "0.9.0", tools: 66 });
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
