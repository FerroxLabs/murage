// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The capability database (CAPABILITY-DB-1010): the YAML under
// shared/capabilities is valid, the generated shared/capability-db.ts is fresh,
// every settings path is one the app renders and belongs to the thing the
// entry's anchor names, and `rev` moves only when a fact moves.
import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { parse, stringify } from "yaml";
import { capabilityFactLine } from "./capability-facts.ts";
import { CAPABILITY_DB_REV, CAPABILITY_ENTRIES } from "./capability-db.ts";
import { removeTempDirSync } from "../server/testing/cleanup.ts";
import { SECTION_PAGES } from "../src/lib/settings-pages";
import { settingsPageLabel, settingsSectionLabel } from "../src/lib/settings-sections";
import { SETTINGS_CARDS, cardLabel } from "../src/lib/settings-card-registry";
import en from "../src/locales/en.json";
import { commandCodeSupport } from "../server/drivers/acp/command-code.ts";
import { kiroSupport } from "../server/drivers/acp/kiro.ts";
import { ompSupport } from "../server/drivers/acp/omp.ts";

const root = fileURLToPath(new URL("..", import.meta.url));
const script = join(root, "scripts", "build-capability-db.mjs");
const SOURCE = join(root, "shared", "capabilities");
const scratch = mkdtempSync(join(tmpdir(), "capdb-"));
afterAll(() => removeTempDirSync(scratch));

function run(args: string[]): { ok: boolean; out: string } {
  try {
    return { ok: true, out: execFileSync(process.execPath, [script, ...args], { cwd: root, encoding: "utf8", stdio: "pipe" }) };
  } catch (error) {
    const failure = error as { stdout?: string; stderr?: string };
    return { ok: false, out: `${failure.stdout ?? ""}${failure.stderr ?? ""}` };
  }
}

let fixtureCount = 0;
/** A copy of the real YAML with one change, checked against a fresh generated file of its own. */
function checkFixture(mutate: (files: Map<string, { schema: number; entries: Record<string, unknown>[]; retired?: unknown[] }>) => void) {
  const dir = join(scratch, `src-${fixtureCount += 1}`);
  cpSync(SOURCE, dir, { recursive: true });
  const files = new Map(readdirSync(dir).filter((name) => name.endsWith(".yaml")).map((name) => [name, parse(readFileSync(join(dir, name), "utf8"))]));
  mutate(files);
  for (const [name, doc] of files) writeFileSync(join(dir, name), stringify(doc));
  const out = join(scratch, `db-${fixtureCount}.ts`);
  const written = run(["--src", dir, "--out", out]);
  if (!written.ok) return written;
  return run(["--check", "--src", dir, "--out", out]);
}
const entry = (files: Map<string, { entries: Record<string, unknown>[] }>, id: string) => {
  for (const doc of files.values()) {
    const found = doc.entries.find((candidate) => candidate.id === id);
    if (found) return found;
  }
  throw new Error(`no entry ${id}`);
};

const SLICE = [
  "apps.bot-email", "apps.browser-upload", "apps.chat-approval-buttons", "apps.own-browser", "apps.web-read", "apps.webhook-routines", "bots.automatic-mode", "bots.channel-turns", "bots.rename-chief",
  "engines.bundled-fuigo", "engines.command-code", "engines.connect-provider", "engines.continue-with-chatgpt-grok", "engines.default-models", "engines.devin", "engines.grok-images", "engines.kiro", "engines.muse-code", "engines.omp", "engines.openai-compatible-tools", "engines.set-up-claude-code", "engines.set-up-from-the-app", "engines.use-my-subscription",
  "install-account.policy-lock", "install-account.ubuntu-computer-control", "limits.plan-usage", "limits.spending-per-bot",
  "memory.learn-about-me", "memory.pin", "memory.unreachable",
  "settings.needs-you", "settings.notification-chooser", "settings.phone-app", "settings.review-and-approve-all", "settings.search-chief-fallback", "settings.whats-new",
  "skills.claude-code-import", "skills.library",
];

// Every bullet under "## New" in release-notes/1.0.19.md, by its bold title, and the capability entries that answer it.
const NEW_IN_1019: Record<string, string[]> = {
  "The whole library, within reach.": ["skills.library"],
  "Read before you add.": ["skills.library"],
  "Settings, all in one place.": ["settings.search-chief-fallback"],
  "Pick how Murage reaches you.": ["settings.notification-chooser"],
  "Read beyond the search result.": ["apps.web-read"],
  "Review the whole change.": ["settings.review-and-approve-all"],
  "Bring your Claude Code setup.": ["skills.claude-code-import"],
};

describe("capability database", () => {
  it.each(["bots.automatic-mode", "install-account.policy-lock"])("%s points to the four levels shown in Bot settings", (id) => {
    const record = CAPABILITY_ENTRIES.find(entry => entry.capability === id);
    expect(record?.where).toBe("Bot settings → Permissions → Level for new chats");
    expect(capabilityFactLine(record!)).toContain(record!.where);
    for (const label of ["Ask", "Auto", "Full access", "No limits"]) expect(record?.answer).toContain(label);
  });

  it("reads localized, shared and literal card names from the rendered registry", async () => {
    const { buildNavigation } = await import("../scripts/build-capability-db.mjs");
    const { cards } = buildNavigation();
    expect(cards.get("memory/browser")?.label).toBe("Open memory");
    expect(cards.get("general/send-key")?.label).toBe("Sending messages");
    expect(cards.get("connections/bot-email")?.label).toBe("Bot email");
    expect(cards.get("connections/phone-calls")?.label).toBe("Phone calls");
    expect(cards.get("about/health")?.label).toBe("Health");
    expect(cards.get("usage/spend-limit")?.label).toBe("Monthly spending notice");
  });

  it("reads every current Settings page and preserves each card's stable identity and actual page", async () => {
    const { buildNavigation } = await import("../scripts/build-capability-db.mjs");
    const navigation = buildNavigation();
    expect([...navigation.pages.values()]).toEqual(SECTION_PAGES.map((page) => ({
      id: page.id, label: settingsPageLabel(page.id), desktopOnly: Boolean(page.desktopOnly),
    })));
    expect([...navigation.cards.keys()].sort()).toEqual(SETTINGS_CARDS.map((card) => card.id.replace(".", "/")).sort());
    for (const card of SETTINGS_CARDS) {
      expect(navigation.cards.get(card.id.replace(".", "/")), card.id).toEqual({
        id: card.id, page: card.section, anchor: card.anchor, advanced: card.advanced, surface: card.surface,
        label: cardLabel(card),
      });
    }
    expect(navigation.paths.get("Settings → Computer & browser → Built-in browser")).toEqual({
      owner: "card:companion/browser", page: "computer", desktopOnly: true,
    });
    expect(navigation.paths.has("Settings → Phone and other devices → Built-in browser")).toBe(false);
  });

  // RC0 (1.0.23) failed `--check` with "settings page overview has no settings.page.overview label": v10 keeps the words of
  // Overview, Bots and Tools in code (V10_ENGLISH) and Rules and Messaging borrow an older page's key (WORDS_OF), so a reader that
  // looks up settings.page.<id> alone has no label. Each row drives the shipped reader and the sidebar's own label function.
  // A reader that cannot name a page throws; surface that as the value under test, so the failure is the assertion.
  const read = <T,>(fn: () => T): T | string => { try { return fn(); } catch (error) { return `threw: ${(error as Error).message}`; } };
  const PAGE_IDS = ["overview", "bots", "tools", "rules", "messaging"] as const;
  it.each(PAGE_IDS)("the database's navigation names the %s page as the sidebar renders it", async (id) => {
    const { buildNavigation } = await import("../scripts/build-capability-db.mjs");
    expect(read(() => buildNavigation().pages.get(id)?.label)).toBe(settingsPageLabel(id));
  });
  it.each(PAGE_IDS)("the help inventory names the %s page as the sidebar renders it", async (id) => {
    const { buildInventory } = await import("../scripts/build-capabilities.mjs");
    expect(read(() => buildInventory().find((entry: { kind: string; name: string }) => entry.kind === "settings-page" && entry.name === id)?.term)).toBe(settingsPageLabel(id));
  });
  it("the help inventory names the providers alias as the sidebar renders its section", async () => {
    const { buildInventory } = await import("../scripts/build-capabilities.mjs");
    expect(read(() => buildInventory().find((entry: { kind: string; name: string }) => entry.kind === "settings-page" && entry.name === "providers")?.term)).toBe(settingsSectionLabel("providers"));
  });

  it("classifies every route family the harness serves and keeps every anchor live (the release gate's own command)", () => {
    // The route-family and anchor checks run inside --check; each of these once failed it on a dev/1024 tip.
    const result = run(["--check"]);
    expect(result.out).not.toMatch(/New route families|no such bot tool|no longer contains/);
    expect(result.out).toContain("capability db up to date");
  });

  it("names the owner's Back up now routes (/api/backup/*) in the words a person uses (MAIN-RULING RELEASE BLOCKER CAPDB)", async () => {
    // Rehearsal 1.0.26 failed the release job's --check on the new backup family; Settings > Backups reaches it, so it is not plumbing.
    const result = run(["--check"]);
    expect(result.out).not.toContain("New route families");
    const { buildInventory } = await import("../scripts/build-capabilities.mjs");
    expect(buildInventory().find((entry: { kind: string; name: string }) => entry.kind === "route" && entry.name === "/api/backup")?.term).toBe("backups");
  });

  it("is valid and the generated file is fresh (recomputed from the sources, never the committed inventory)", () => {
    const result = run(["--check"]);
    expect(result.out).toContain("capability db up to date");
    expect(result.ok).toBe(true);
  });

  it("holds exactly the reviewed entries", () => {
    expect(CAPABILITY_ENTRIES.map((record) => record.capability).sort()).toEqual(SLICE);
    for (const record of CAPABILITY_ENTRIES) expect(record.id).toBe(`cap:${record.capability}`);
    expect(CAPABILITY_DB_REV).toMatch(/^[0-9a-f]{64}$/);
  });

  it("has a since-1.0.19 entry for every feature marked New in the 1.0.19 release notes", () => {
    const notes = readFileSync(join(root, "release-notes", "1.0.19.md"), "utf8");
    const section = notes.split(/^## New\s*$/m)[1]?.split(/^## /m)[0] ?? "";
    const titles = [...section.matchAll(/^- \*\*(.+?)\*\*/gm)].map((match) => match[1]);
    expect(titles.length).toBeGreaterThan(0);
    // A new New bullet with no mapping here fails: add the entry, then name it.
    expect(titles.sort()).toEqual(Object.keys(NEW_IN_1019).sort());
    const yamlEntries = readdirSync(join(root, "shared", "capabilities")).filter((file) => file.endsWith(".yaml"))
      .flatMap((file) => parse(readFileSync(join(root, "shared", "capabilities", file), "utf8")).entries as { id: string; since?: string; verified?: string }[]);
    for (const id of new Set(Object.values(NEW_IN_1019).flat())) {
      expect(CAPABILITY_ENTRIES.some((candidate) => candidate.capability === id), id).toBe(true);
      const source = yamlEntries.find((candidate) => candidate.id === id);
      expect(String(source?.since), id).toBe("1.0.19");
      expect(String(source?.verified), id).toBe("1.0.19");
    }
  });

  const row = (id: string) => {
    const found = CAPABILITY_ENTRIES.find((candidate) => candidate.capability === id);
    expect(found, id).toBeDefined();
    return found!;
  };

  it("pins the answer and applicability for skills.library", () => {
    const skills = row("skills.library");
    expect(skills.status).toBe("can");
    expect(skills.answer).toContain("2,236 skills across 141 topics");
    expect(skills.answer).toContain("Save as my copy");
    expect(skills.answer).toContain("Go back to the original");
    expect(skills.limits).toContain("Skill Guard checks a skill before a bot can use it");
    expect(skills.limits).toContain("desktop app only");
    expect(skills.platforms).toEqual(["mac", "windows", "linux"]);
    expect(skills.engines).toEqual(["all"]);
  });

  it("pins the answer and applicability for apps.web-read", () => {
    const web = row("apps.web-read");
    expect(web.status).toBe("can");
    expect(web.answer).toContain("read it with Murage");
    expect(web.limits).toContain("16,000 characters");
    expect(web.limits).toContain("untrusted text");
    expect(web.limits).toMatch(/OpenClaw and Box Agent read pages with their own tools/);
    expect(web.engines).not.toContain("openclaw");
    expect(web.engines).not.toContain("all");
    for (const engine of ["fuigo", "claude", "codex", "gemini"]) expect(web.engines).toContain(engine);
    expect(web.applies).not.toMatch(/OpenClaw|Box Agent|every engine/);
    expect(web.limits).toContain("so may some agent engines");
  });

  it("pins the answer and applicability for engines.default-models", () => {
    const models = row("engines.default-models");
    expect(models.answer).toContain("Claude Sonnet 5.5");
    expect(models.answer).toContain("Claude Fable 5.2 (whether your Claude Code version accepts it is separate)");
    expect(models.answer).toContain("GPT-6.1 Sol");
    expect(models.limits).toContain("Fuigo 1.0.57");
    expect(models.platforms).toEqual(["mac", "windows", "linux", "cloud"]);
    expect(models.engines).toEqual(["claude", "codex"]);
    const modelSource = parse(readFileSync(join(SOURCE, "engines.yaml"), "utf8")).entries
      .find((candidate: { id: string }) => candidate.id === "engines.default-models");
    expect(String(modelSource?.verified)).toBe("1.0.19");
  });

  it("pins the answer and applicability for settings.search-chief-fallback", () => {
    const search = row("settings.search-chief-fallback");
    expect(search.status).toBe("can");
    expect(search.answer).toContain("ask your Chief of Staff");
    expect(search.limits).toContain("only once you have a bot to ask");
    expect(search.engines).toEqual(["all"]);
  });

  it("pins the answer and applicability for settings.notification-chooser", () => {
    const chooser = row("settings.notification-chooser");
    expect(chooser.status).toBe("can");
    expect(chooser.answer).toContain("It lists what your computer supports");
    expect(chooser.limits).toContain("The chooser is in the desktop app");
    expect(chooser.platforms).toEqual(["mac", "windows", "linux"]);
  });

  it("pins the answer and applicability for settings.review-and-approve-all", () => {
    const review = row("settings.review-and-approve-all");
    expect(review.status).toBe("can");
    expect(review.answer).toMatch(/Approve all/);
    expect(review.limits).toContain("desktop app and the owner's phone app, never a browser");
  });

  it("qualifies the notification chooser: the pill is Mac only, not every unsupported option is listed (review 1019-n2 Low)", () => {
    const record = CAPABILITY_ENTRIES.find((candidate) => candidate.capability === "settings.notification-chooser");
    expect(record?.limits).toMatch(/menu bar pill/i);
    expect(record?.limits).toMatch(/Mac only/);
    expect(record?.limits).not.toMatch(/^An option your computer cannot do is shown with the reason, and/);
  });

  it("says webhook routines exist and that the desktop link is local only (WEBHOOK-SELF-KNOWLEDGE-1015)", () => {
    const record = CAPABILITY_ENTRIES.find((candidate) => candidate.capability === "apps.webhook-routines");
    expect(record?.status).toBe("partial");
    expect(record?.answer).toContain("webhook routine gives a bot a link");
    expect(record?.limits).toContain("listens on this computer only, so outside services such as Stripe cannot reach it yet");
    expect(record?.platforms).toEqual(["mac", "windows", "linux"]);
    // The bot reads the same fact where it makes one: the propose_routine description.
    expect(readFileSync(join(root, "server", "drivers", "agents-proxy.ts"), "utf8")).toContain("On the desktop app that link listens on this computer only");
  });

  it("rejects a Settings path under the wrong parent", () => {
    const result = checkFixture((files) => { entry(files, "bots.channel-turns").settings_path = "Settings → Memory → Advanced → Channel turn timeout"; });
    expect(result.ok).toBe(false);
    expect(result.out).toContain("is not a path the app renders");
  });

  it("rejects a real label borrowed by an entry whose anchor is another card on the same page", () => {
    const result = checkFixture((files) => {
      const record = entry(files, "bots.channel-turns");
      record.anchors = ["settings-card:botDefaults/new-bot-effort"];
    });
    expect(result.ok).toBe(false);
    expect(result.out).toContain("belongs to card:botDefaults/channel-turns");
  });

  it("accepts a moved card's current page with its stable anchor", () => {
    const result = checkFixture((files) => {
      entry(files, "apps.own-browser").settings_path = "Settings → Computer & browser";
    });
    expect(result.out).toContain("capability db up to date");
    expect(result.ok).toBe(true);
  });

  it("rejects a moved card's former page even though the page and stable anchor still exist", () => {
    const result = checkFixture((files) => {
      entry(files, "apps.own-browser").settings_path = "Settings → Phone and other devices";
    });
    expect(result.ok).toBe(false);
    expect(result.out).toContain("is on page companion, but the card anchor is on computer");
  });

  it("keeps a moved desktop card unavailable to phone platforms", () => {
    const result = checkFixture((files) => {
      entry(files, "apps.own-browser").platforms = ["all"];
    });
    expect(result.ok).toBe(false);
    expect(result.out).toContain("is desktop only");
  });

  it("rejects a reused id", () => {
    const result = checkFixture((files) => {
      const doc = [...files.values()].find((candidate) => candidate.entries.some((record) => record.id === "memory.pin"))!;
      doc.entries.push({ ...entry(files, "memory.pin") });
    });
    expect(result.ok).toBe(false);
    expect(result.out).toContain("is used again");
  });

  it("rejects a cannot entry with no ask_your_bot step (House Rule 4)", () => {
    const result = checkFixture((files) => { entry(files, "install-account.policy-lock").ask_your_bot = ""; });
    expect(result.ok).toBe(false);
    expect(result.out).toContain("needs ask_your_bot");
  });

  it("rejects a phone platform on a desktop-only Settings path", () => {
    const result = checkFixture((files) => { entry(files, "memory.learn-about-me").platforms = ["all"]; });
    expect(result.ok).toBe(false);
    expect(result.out).toContain("is desktop only");
  });

  it("rejects copy that breaks the rules", () => {
    const result = checkFixture((files) => { entry(files, "memory.pin").answer = "It is safe and free — always."; });
    expect(result.ok).toBe(false);
    expect(result.out).toMatch(/dash/);
    expect(result.out).toMatch(/"safe"/);
    expect(result.out).toMatch(/"free"/);
  });

  it("rejects a stale generated file", () => {
    const out = join(scratch, "stale.ts");
    expect(run(["--out", out]).ok).toBe(true);
    writeFileSync(out, readFileSync(out, "utf8").replace(/"rev": "[0-9a-f]{64}"/, `"rev": "${"0".repeat(64)}"`));
    const result = run(["--check", "--out", out]);
    expect(result.ok).toBe(false);
    expect(result.out).toContain("is stale");
  });
});

describe("rev moves only when an answer-relevant fact moves", () => {
  it("is identical across rebuilds, version and verified bumps, and reformatting", async () => {
    const { buildDatabase, entryRev } = await import("../scripts/build-capability-db.mjs");
    const first = await buildDatabase();
    const second = await buildDatabase();
    expect(second.entries.map((record: { rev: string }) => record.rev)).toEqual(first.entries.map((record: { rev: string }) => record.rev));
    const base = first.entries.find((record: { id: string }) => record.id === "memory.learn-about-me");
    expect(entryRev({ ...base, verified: "9.9.9", since: "0.0.1", doc: "other", questions: ["a", "b", "c"], internal: "note" })).toBe(base.rev);
    expect(entryRev({ ...base, answer: `  ${base.answer.replace(/ /g, "\n ")}  ` })).toBe(base.rev);
    expect(entryRev({ ...base, platforms: [...base.platforms].reverse() })).toBe(base.rev);
  });

  it("changes when status, answer, limits, ask_your_bot, settings_path, platforms or engines change", async () => {
    const { buildDatabase, entryRev } = await import("../scripts/build-capability-db.mjs");
    const base = (await buildDatabase()).entries.find((record: { id: string }) => record.id === "limits.spending-per-bot");
    const changes = [
      { status: "cannot" }, { answer: `${base.answer} More.` }, { limits: `${base.limits} Also this.` },
      { ask_your_bot: `${base.ask_your_bot} Again.` }, { settings_path: "Settings → Bots" }, { platforms: ["mac"] }, { engines: ["fuigo"] },
    ];
    for (const change of changes) expect(entryRev({ ...base, ...change }), JSON.stringify(change)).not.toBe(base.rev);
  });
});

describe("export and diff", () => {
  it("exports without internal fields and with the app's valid paths, and a bootstrap diff reports every entry as added", () => {
    const file = join(scratch, "export.json");
    expect(run(["--export", file, "--sha", "abc123"]).ok).toBe(true);
    const exported = JSON.parse(readFileSync(file, "utf8"));
    expect(exported.db_rev).toBe(CAPABILITY_DB_REV);
    expect(exported.sha).toBe("abc123");
    expect(exported.entries).toHaveLength(SLICE.length);
    expect(JSON.stringify(exported)).not.toContain("\"internal\"");
    for (const record of exported.entries) expect(record.applies).toMatch(/^Applies to /);
    expect(exported.valid_paths).toEqual(expect.arrayContaining([
      "Settings → How every bot behaves → Advanced → Time limit for bot activity in channels", "Settings → Memory → Learn about me", "Team map", "Routines", "Connected apps", "Tools",
    ]));
    const diff = run(["--diff", join(scratch, "no-previous.json"), "--current", file]);
    expect(diff.ok).toBe(true);
    expect(diff.out).toContain(`+${SLICE.length} added`);
  });

  it("fails when an id from the previous export is neither an entry nor retired", () => {
    const file = join(scratch, "export2.json");
    expect(run(["--export", file]).ok).toBe(true);
    const previous = JSON.parse(readFileSync(file, "utf8"));
    previous.entries.push({ ...previous.entries[0], id: "memory.gone" });
    previous.entries[1] = { ...previous.entries[1], rev: "0".repeat(64) };
    const previousFile = join(scratch, "previous.json");
    writeFileSync(previousFile, JSON.stringify(previous));
    const diff = run(["--diff", previousFile, "--current", file]);
    expect(diff.ok).toBe(false);
    expect(diff.out).toContain("memory.gone");
    expect(diff.out).toContain("Facts changed");
  });

  it("keeps retired ids retired: a dropped tombstone or a reused retired id fails", () => {
    const file = join(scratch, "export3.json");
    expect(run(["--export", file]).ok).toBe(true);
    const previous = JSON.parse(readFileSync(file, "utf8"));
    previous.retired = [{ id: "memory.old-thing", version: "1.0.9", why: "replaced" }, { id: "memory.pin", version: "1.0.9", why: "test" }];
    const previousFile = join(scratch, "previous-retired.json");
    writeFileSync(previousFile, JSON.stringify(previous));
    const diff = run(["--diff", previousFile, "--current", file]);
    expect(diff.ok).toBe(false);
    expect(diff.out).toContain("memory.old-thing");
    expect(diff.out).toContain("retired id(s) reused as entries: memory.pin");
  });

  it("ships the export as a named release asset that the installed updater's checksum file never lists", () => {
    const workflow = readFileSync(join(root, ".github", "workflows", "release.yml"), "utf8");
    expect(workflow).toContain('node scripts/build-capability-db.mjs --export "release/capability-db-$v.json" --sha "$CANDIDATE_SHA"');
    expect(workflow).not.toMatch(/releases\/latest[^\n]*\|\| true/);
    expect(workflow).toContain("release/capability-db-*.json");
    expect(workflow).toMatch(/required=\([\s\S]*"capability-db-\$VERSION\.json"[\s\S]*?\)/);
    expect(workflow).toContain("sha256sum Murage-$v-amd64.deb Murage-$v-x86_64.AppImage > SHA256SUMS-ubuntu-x64.txt");
    expect(workflow).toContain("--diff \"$previous\" --current \"assets/capability-db-$VERSION.json\"");
    const verifier = readFileSync(join(root, "scripts", "verify-linux-package.mjs"), "utf8");
    for (const where of ["resources", "debResources", "appImageResources"]) expect(verifier).toContain(`verifyCapabilityDb(${where})`);
  });
  // 1.0.23 RC0: the 4 new ACP engines passed --check on a bare id in ENGINES with no entry. Each row is driven through the
  // generated database a person's bot reads, and through the adapter's own support object where one is exported.
  /** The anchors live in the YAML only; the generated records drop them. */
  const yamlAnchors = (capability: string): string[] => {
    const area = capability.split(".")[0]!;
    const file = parse(readFileSync(join(SOURCE, `${area}.yaml`), "utf8")) as { entries: { id: string; anchors: string[] }[] };
    return file.entries.find((candidate) => candidate.id === capability)?.anchors ?? [];
  };
  const NEW_ENGINES = [
    { id: "commandcode", entry: "engines.command-code", file: "command-code", support: commandCodeSupport, signIn: "cmd login", key: "COMMAND_CODE_API_KEY", mode: { source: /COMMAND_CODE_MODE = "default"/, says: "ask mode" } },
    { id: "kiro", entry: "engines.kiro", file: "kiro", support: kiroSupport, signIn: "kiro-cli login", key: "KIRO_API_KEY", mode: { source: /KIRO_AUTOPILOT = "off"/, says: "Autopilot off" } },
    { id: "omp", entry: "engines.omp", file: "omp", support: ompSupport, signIn: "omp login", key: undefined, mode: { source: /^(?![\s\S]*session\/set_(mode|config_option))/, says: "has no permission mode" } },
    { id: "devin", entry: "engines.devin", file: "devin", support: undefined, signIn: "devin auth login", key: "WINDSURF_API_KEY", mode: { source: /PERMISSION_MODE = "ask"/, says: "Ask mode" } },
  ] as const;

  it.each(NEW_ENGINES)("has a real, desktop-only entry for $id read from its adapter", ({ id, entry, file, support, signIn, key, mode }) => {
    const anchors = yamlAnchors(entry);
    const found = CAPABILITY_ENTRIES.find((candidate) => candidate.engines.includes(id as never));
    expect(found?.id).toBe(`cap:${entry}`);
    expect(found?.status).toBe("can");
    expect(found?.platforms).not.toContain("cloud");
    expect(found?.answer).toContain(signIn);
    if (key) expect(found?.answer).toContain(key);
    expect(anchors.some((anchor) => anchor.startsWith(`file:server/drivers/acp/${file}.ts#`))).toBe(true);
    const source = readFileSync(join(root, "server", "drivers", "acp", `${file}.ts`), "utf8");
    const sendsImages = /\bimages: true\b/.test(source);
    expect(/send it images/.test(found?.answer ?? "")).toBe(sendsImages);
    expect(/sends it no images/.test(found?.limits ?? "")).toBe(!sendsImages);
    // Effort reaches the picker as a model variant, only when the CLI offers one: never claim it cannot be set.
    expect(source).toContain("modelVariants: true");
    expect(found?.limits).toMatch(/a reasoning level shows only when .+ offers one with a model/);
    expect(`${found?.answer} ${found?.limits}`).not.toMatch(/cannot set a reasoning/);
    expect(source).toMatch(mode.source);
    expect(found?.answer).toContain(mode.says);
    if (support) {
      expect(support.images === true).toBe(sendsImages);
      expect(support.install?.signInCommand).toBe(signIn);
    }
  });

  it("names every engine id the check knows, apart from the one that never had an entry", () => {
    const named = new Set(CAPABILITY_ENTRIES.flatMap((entry) => entry.engines as string[]));
    const ids = readFileSync(script, "utf8").match(/export const ENGINES = \[([^\]]+)\]/)![1]!.match(/"([^"]+)"/g)!.map((id) => id.slice(1, -1));
    // q1024-toolgaps M3: no entry names pi since its two (web_read, Ubuntu local control) need Murage mounts that R4 withholds from pi
    expect(ids.filter((id) => !named.has(id))).toEqual(["pi", "openclaw"]);
  });

  it("says nothing of an Unofficial Grok badge, which 1.0.21 removed from the sign-in", () => {
    const text = JSON.stringify(CAPABILITY_ENTRIES.filter((entry) => entry.id === "cap:engines.continue-with-chatgpt-grok" || entry.id === "cap:engines.use-my-subscription"));
    expect(text).not.toMatch(/unofficial/i);
    expect(text).toContain("has not published");
    expect(en["modelSignIn.grok.note"]).toContain("has not published this sign-in");
  });

  it("anchors the Claude Code import's disabled reason to the line the importer still has", () => {
    const source = readFileSync(join(root, "server", "claude-code-import.ts"), "utf8");
    const token = yamlAnchors("skills.claude-code-import").find((anchor) => anchor.includes("DISABLED_REASON"))?.split("#")[1];
    expect(token).toBeTruthy();
    expect(source).toContain(token!);
  });
});

describe("plan sign-in answers", () => {
  it("say the owner changes a Claude Code bot's engine, and that the plan works on Fuigo or Codex", () => {
    for (const id of ["engines.continue-with-chatgpt-grok", "engines.use-my-subscription"]) {
      const answer = CAPABILITY_ENTRIES.find((entry) => entry.capability === id)!.answer;
      expect(answer, id).not.toMatch(/moves to Fuigo/i);
      expect(answer, id).toContain("Fuigo or Codex");
      expect(answer, id).toContain("change its engine");
    }
  });
});
