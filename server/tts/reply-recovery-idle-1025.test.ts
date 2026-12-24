// q1025 S6 W5b (SIMPLIFY row 24), through a booted server: the 1 s recovery interval that server/index.ts used to start at boot is gone.
// A normal start of the real server, with nothing quarantined, must not call ReplyState.recoverPending at all while it idles for 3.5 s
// (base: setInterval(() => replyState.recoverPending(), 1000) called it every second). The quarantine-arms-its-own-clock side is
// server/tts/reply-recovery-timer-1025.test.ts.
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { expect, it } from "vitest";
import { removeTempDirSync } from "../testing/cleanup.ts";
import { freePortBlock } from "../testing/ports.ts";
import { healthOk, startServer, waitExited } from "../testing/strict-fs.ts";

const PRELOAD = pathToFileURL(join(import.meta.dirname, "..", "testing", "reply-recover-preload.mjs")).href;

it("S6-W5b: a booted server with nothing quarantined never runs the reply recovery clock", { timeout: 120_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), "reply-idle-")), home = join(root, "home"), data = join(home, ".murage");
  mkdirSync(data, { recursive: true }); writeFileSync(join(data, "config.json"), JSON.stringify({ instances: {} }));
  try {
    const port = await freePortBlock([0, 1], 19_971, 200);
    const run = startServer(home, port, { NODE_OPTIONS: `--import=${PRELOAD}` });
    try {
      expect(await healthOk(port, run), run.out().slice(-4000)).toBe(true);
      await new Promise(resolve => setTimeout(resolve, 3_500));
    } finally { run.child.kill("SIGTERM"); }
    expect(await waitExited(run), run.out().slice(-4000)).toBe(true);
    const calls = run.out().split("\n").filter(line => line === "REPLY-RECOVER").length;
    expect(calls).toBe(0); // base: one call per second from boot
  } finally { removeTempDirSync(root); }
});
