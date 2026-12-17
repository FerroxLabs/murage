// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// q1025-forgetwit (owner: q1025-forgetwit for the rows; the fix that turns them GREEN: q1025-forgetblank, porting Cloud fd-forgetsimple4;
// ruling MAIN :17422). TEST-ONLY witness rows, expected RED until that fix lands: after the owner Forgets a project-room message through
// the real server (POST /api/memory/action), the project's reads show none of its words: the project overview's brief (R5a), the brief
// versions list (R5b) and the brief version read (R5c) (project-routes.ts), and the installation archive written before the Forget,
// restored over this installation (installation-restore.ts restoreInstallation), reviewed, activated and started, shows none either (R6). The project, the bot and the owner's message
// go through the real routes; the lead's "Where the work is" note citing the message is written with leadProjectBriefUpdate, as the lead's
// brief tool does, on the server's own database file (fixture state, not the path under test).
// RED on v6a 667b31e785 and on the forgetblank tip b8bb40755a: R5a, R5c, R6 (expected; receipts in the lane's receipts.tsv). GUARD, GREEN on both (not a witness): R5b (the versions list
// answers version, author, change and time only, project-routes.ts versions).
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { activateInstallation, reviewInstallation } from "./installation-activation.ts";
import { writeInstallationArchive } from "./installation-archive.ts";
import { restoreInstallation } from "./installation-restore.ts";
import { leadProjectBriefUpdate } from "./project-briefs.ts";
import { LEGACY_PROJECT_TEXT_WITHHELD } from "./project-records.ts";
import { removeTempDirSync } from "./testing/cleanup.ts";

const WORD = "brambleturn";
const posixOnly = describe.skipIf(process.platform === "win32");
let fixture: VerificationServer, headers: Record<string, string>;
const api = async (method: string, path: string, body?: unknown) => {
  const response = await fetch(`${fixture.info.url}${path}`, { method, headers: { "content-type": "application/json", ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const value = await response.json().catch(() => null) as any;
  if (response.status >= 300) throw new Error(`${method} ${path} answered ${response.status} ${JSON.stringify(value)}`);
  return value;
};
const open = (readOnly = true) => { const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly }); db.exec("PRAGMA busy_timeout=10000"); return db; };
const shows = (value: unknown) => JSON.stringify(value).includes(WORD);

posixOnly("a forgotten project-room message leaves no words in the project's reads", () => {
  beforeAll(async () => {
    fixture = await launchVerificationServer(process.env);
    headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string }).secret };
    expect((await api("GET", "/api/memory/status")).mode).toBe("active");
  }, 60_000);
  afterAll(async () => { await fixture?.close(); });

  it("project overview, brief versions and a restored pre-Forget backup show none of the forgotten message's words", { timeout: 420_000 }, async () => {
    const model = (await api("GET", "/api/instances")).instances.find((engine: any) => engine.instanceId === "verification").models.options[0].id;
    const lead = (await api("POST", "/api/bots", { name: "Fixture lead", modelSelection: { instanceId: "verification", model } })).bot as { id: string };
    await api("PATCH", `/api/bots/${lead.id}`, { computer: "off", browser: false, composio: false });
    const group = (await api("POST", "/api/projects", { clientId: "fixture-forgetwit-project", purpose: "Plan the launch party", mode: "chat", members: [lead.id], leadBotId: lead.id })).group as { id: string; threadId: string };
    await api("POST", `/api/groups/${group.id}/messages`, { text: `The launch party is on Friday at the ${WORD} hall.` });
    // the owner's message as memory holds it (its capture), polled on the server's own file
    let source: { id: string; messageId: string } | undefined;
    await expect.poll(() => {
      const db = open();
      try { const row = db.prepare("SELECT s.id,s.message_id FROM memory_sources s JOIN memory_source_versions v ON v.source_id=s.id AND v.revision=s.revision WHERE s.thread_id=? AND s.speaker='owner' AND instr(v.payload,?)>0 LIMIT 1").get(group.threadId, WORD);
        source = row ? { id: String(row.id), messageId: String(row.message_id) } : undefined; return Boolean(source); } finally { db.close(); }
    }, { timeout: 60_000 }).toBe(true);
    // the lead's note citing the message (the lead's brief tool)
    const db = open(false);
    try { expect(leadProjectBriefUpdate(db, { groupId: group.id, leadBotId: lead.id, note: { text: `Party venue: the ${WORD} hall, Friday.` }, sourceMessageIds: [source!.messageId], now: Date.now() }).ok).toBe(true); } finally { db.close(); }
    const reads = async () => {
      const versions = (await api("GET", `/api/groups/${group.id}/project/brief/versions`)).versions as Array<{ version: number }>;
      // a version that may quote a Forget answers 409 with the withheld sentence and no words (project-routes.ts:159, commit d0734b8f3e;
      // DESIGN-PROJECTS-1026-r4.md:324 "a block whose row is stale shows no words"): that answer is what this read shows; any other refusal throws
      const version = async (n: number) => {
        const response = await fetch(`${fixture.info.url}/api/groups/${group.id}/project/brief/versions/${n}`, { headers: { "content-type": "application/json", ...headers } });
        const value = await response.json().catch(() => null) as any;
        if (response.status === 409 && value?.error === "not_allowed" && value?.reason === LEGACY_PROJECT_TEXT_WITHHELD) return value;
        if (response.status >= 300) throw new Error(`GET brief version ${n} answered ${response.status} ${JSON.stringify(value)}`);
        return value.brief;
      };
      return { overview: (await api("GET", `/api/groups/${group.id}/project`)).brief, versions, version: await Promise.all(versions.map(row => version(row.version))) };
    };
    const before = await reads();
    // preconditions: the overview and a brief version showed the note before the Forget, so each row below reads a real path
    expect(shows(before.overview) && shows(before.version), "before the Forget: overview and brief version show the note").toBe(true);

    const root = mkdtempSync(join(tmpdir(), "murage-forgetwit-restore-"));
    const reconnect = async () => { headers = { ...headers, "x-murage-surface-secret": (await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string }).secret }; };
    try {
      // the owner's backup before the Forget: the installation archive, written offline as the app's backup writes it
      await fixture.stop();
      const saved = await writeInstallationArchive(fixture.info.dataDir, join(root, "before-forget.zip"));
      await fixture.restart(); await reconnect();
      await api("POST", "/api/memory/action", { action: "forget", kind: "source", id: source!.id });
      // the Forget's commit marks the note stale (forgotten-messages-hook.ts): wait for that, then read
      await expect.poll(() => { const look = open(); try { return String(look.prepare("SELECT where_work_is AS w FROM project_briefs WHERE group_id=? ORDER BY version DESC LIMIT 1").get(group.id)?.w ?? "").includes('"stale":true'); } finally { look.close(); } }, { timeout: 60_000 }).toBe(true);
      const after = await reads();

      // the behavioural rows (MAIN :17422), each on its own line
      expect.soft(shows(after.overview), "R5a project overview brief shows the forgotten note").toBe(false);
      expect.soft(shows(after.versions), "R5b (guard) brief versions list shows the forgotten note").toBe(false);
      expect.soft(shows(after.version), "R5c brief version read shows the forgotten note").toBe(false);

      // R6: the pre-Forget archive restored over this installation (installation-restore.ts restoreInstallation, the recovery command's
      // entry, which merges this installation's deletions), reviewed and activated, and the restored app started: its project overview
      await fixture.stop();
      // the fixture's own loader files in the data folder (scripts/control-murage.ts), not app data: the restore swaps the folder without them
      const plumbed = readdirSync(fixture.info.dataDir).filter(name => name.startsWith(".verification")).map(name => [join(fixture.info.dataDir, name), readFileSync(join(fixture.info.dataDir, name))] as const);
      await restoreInstallation(fixture.info.dataDir, saved.path, saved.sha256);
      const review = reviewInstallation(fixture.info.dataDir);
      const activated = activateInstallation(fixture.info.dataDir, review.reviewHash);
      expect(activated.status, `the restored copy activates (review ${review.status})`).toBe("reviewed-engines-disabled");
      for (const [path, bytes] of plumbed) if (!existsSync(path)) writeFileSync(path, bytes);
      await fixture.restart().catch((cause: Error) => { const log = /see (\S+\.log)/.exec(cause.message)?.[1]; throw new Error(`${cause.message}\n${log ? readFileSync(log, "utf8").slice(-3000) : ""}`); });
      await reconnect();
      const restored = await reads();
      expect(restored.version.length, "the restored app serves the project's brief").toBeGreaterThan(0);
      expect.soft(shows(restored.overview), "R6 restored pre-Forget backup's project overview shows the forgotten note").toBe(false);
    } finally { removeTempDirSync(root); }
  });
});
