// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// Owners: catch-up + witnesses = q1024-revokecatchup; the real server start (index.ts), the desktop harness (testing/desktop-shell.ts) and
// the fake Claude CLI keep their owners. Ruling = MAIN n4:10349 (option (d)) + n4:10533 (no once-mark; booted-server crash/owner-turn witness).
// End to end on the real start: node server/index.ts on a data directory whose messages.db carries an owed revoke backlog (the backlog of
// revoke-catchup-1024.test.ts, larger). Start 1 (a plain server) is killed with SIGKILL in the middle of its catch-up. Start 2 (the desktop
// harness, the fake Claude CLI as the engine) is a second 1.0.24 start WITH work owed: it finishes the walk at that start, outside the pace,
// while an owner turn sent right after it is healthy is answered. The walk's end state is read on the file: no job owed, nothing pending,
// and no revoked line shown to the content or member reader.
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { refsLookup } from "./deny-read.ts";
import { seedRevokeBacklog } from "./testing/revoke-catchup-backlog.ts";
import { CONTENT, MEMBER, WritetimeFixture } from "./testing/writetime-fixture.ts";
import { removeTempDir } from "../testing/cleanup.ts";
import { startDesktopShell } from "../testing/desktop-shell.ts";
import { freePortBlock } from "../testing/ports.ts";
import { healthOk, sleep, startServer, waitExited } from "../testing/strict-fs.ts";

const SERVER_DIR = join(dirname(fileURLToPath(import.meta.url)), "..");
const FAKE_CLAUDE = join(SERVER_DIR, "testing", "fake-claude-cli.ts");
// paced (the base, SELF-OVERLOAD-105) this backlog takes many minutes; caught up it is seconds of slices at the kept duty pause
const SHAPE = { inherit: 6000, thread: 4, line: 1, bulkMark: 60, bulkFlow: 6 };
const CATCHUP_S = 120;
const posixOnly = describe.skipIf(process.platform === "win32");

const count = (db: DatabaseSync, sql: string) => Number(Object.values(db.prepare(sql).get() ?? { n: Number.NaN })[0]);
const owed = (db: DatabaseSync) => count(db, "SELECT count(*) AS n FROM memory_revoke_jobs WHERE state IN ('active','undoing','seeding')");
const pending = (db: DatabaseSync) => count(db, "SELECT count(*) AS n FROM memory_deny_pending") + count(db, "SELECT count(*) AS n FROM memory_deny_pending_scope");
type Probe = { thread: string; id: string };
const shown = (db: DatabaseSync, probes: readonly Probe[]) => [CONTENT, MEMBER].flatMap((reader, n) => probes
  .filter(p => refsLookup(db, [{ kind: "line", threadId: p.thread, messageId: p.id }], reader).state === "shown").map(p => `${n ? "member" : "content"}:${p.thread}/${p.id}`)).sort();

posixOnly("the start's catch-up on the real server: killed mid-walk, the next start finishes it while an owner turn is answered", () => {
  it("B1 SIGKILL mid catch-up, then a second start with work owed resumes it outside the pace and serves an owner turn during it", async () => {
    chmodSync(FAKE_CLAUDE, 0o755);
    const home = mkdtempSync(join(tmpdir(), "murage-rcboot-")), data = join(home, ".murage"), file = join(data, "messages.db");
    try {
      mkdirSync(data, { recursive: true });
      writeFileSync(join(data, "config.json"), JSON.stringify({ engineDiscovery: "explicit", instances: { claude: { driver: "claudeAgent", config: { cli: FAKE_CLAUDE } } } }));
      // start 0: the real server makes its files; a clean stop
      const port = await freePortBlock([0, 1]);
      const first = startServer(home, port);
      expect(await healthOk(port, first), first.out().slice(-4000)).toBe(true);
      first.child.kill("SIGTERM"); expect(await waitExited(first), first.out().slice(-4000)).toBe(true);
      // the owed backlog, written into the app's own messages.db as an earlier build left it
      const seedDb = new DatabaseSync(file);
      let probes: Probe[];
      try { const x = new WritetimeFixture(seedDb).cert(true); probes = seedRevokeBacklog(x, SHAPE).filter(p => p.thread !== "control"); }
      finally { seedDb.close(); }
      const look = new DatabaseSync(file, { readOnly: true });
      try {
        const total = owed(look), shownBefore = shown(look, probes);
        // start 1: killed with SIGKILL once its walk is under way (or after CATCHUP_S / 4 s, whatever it did)
        const one = startServer(home, port);
        expect(await healthOk(port, one), one.out().slice(-4000)).toBe(true);
        const t1 = Date.now();
        while (Date.now() - t1 < CATCHUP_S * 250 && owed(look) > total * 0.6) await sleep(50);
        one.child.kill("SIGKILL"); await waitExited(one);
        const leftAtKill = owed(look), armed1 = one.out().includes("finishing the revoke walk left owed");
        // start 2: the desktop harness, an owner turn right after it is healthy
        const shell = await startDesktopShell({ home });
        try {
          const t2 = Date.now(), owedAtStart2 = owed(look);
          const created = await shell.desktop("POST", "/api/bots", { name: "Catch-up owner", modelSelection: { instanceId: "claude", model: "claude-sonnet-5" } });
          expect(created.status, JSON.stringify(created.body)).toBe(201);
          const bot = created.body.bot as { id: string; threadId: string };
          const sent = await shell.desktop("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "hello during the catch-up" });
          expect(sent.status, JSON.stringify(sent.body)).toBe(202);
          let repliedMs = Number.NaN, owedAtReply = Number.NaN, drainedMs = Number.NaN;
          while (Date.now() - t2 < CATCHUP_S * 1000 && (Number.isNaN(repliedMs) || Number.isNaN(drainedMs))) {
            if (Number.isNaN(repliedMs)) {
              const messages = ((await shell.desktop("GET", `/api/threads/${bot.threadId}/messages?limit=50`)).body.messages ?? []) as Array<{ role?: string; text?: string }>;
              if (messages.some(m => m.role === "bot" && typeof m.text === "string" && m.text.includes("hello from fake claude"))) { repliedMs = Date.now() - t2; owedAtReply = owed(look); }
            }
            if (Number.isNaN(drainedMs) && owed(look) === 0 && pending(look) === 0) drainedMs = Date.now() - t2;
            await sleep(100);
          }
          const result = {
            killedMidWalk: armed1 && leftAtKill > 0 && leftAtKill < total,
            resumedAtStart2: owedAtStart2 === leftAtKill && !Number.isNaN(drainedMs),
            ownerTurnAnsweredDuringCatchup: !Number.isNaN(repliedMs) && owedAtReply > 0,
            owed: owed(look), pending: pending(look), shownAfter: shown(look, probes),
          };
          console.info(`CATCHUP B1 total=${total} armed1=${armed1} leftAtKill=${leftAtKill} owedAtStart2=${owedAtStart2} repliedMs=${repliedMs} owedAtReply=${owedAtReply} drainedMs=${drainedMs}`);
          expect(result).toEqual({ killedMidWalk: true, resumedAtStart2: true, ownerTurnAnsweredDuringCatchup: true, owed: 0, pending: 0, shownAfter: shownBefore });
        } finally { await shell.stop(); }
      } finally { look.close(); }
    } finally { await removeTempDir(home); }
  }, 600_000);
});
