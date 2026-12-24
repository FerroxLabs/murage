// 1.0.26 q1026-exportsecrets: the spike corpus (cl-bringbots1, spike/bringbots1)
// of a fake key in 20 places x 7 shapes, plus a whole private key block, through the functions the export
// route runs (createBotPackageExportBundle, writeBotPackageArchive), with the
// review acknowledged. Five of these places (persona, cwd, engine settings,
// resume cursors, avatar) are never exported; playbooks and connector notes
// arrive only with an installed package, so no route can plant them and they
// are witnessed here. The booted-server witness is export-secrets-api.test.ts.
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { writeBotPackageArchive } from "./bot-package-archive.ts";
import { scanBotPackageContents } from "./bot-package-scan.ts";
import { redactExportText } from "./export-secrets.ts";
import { createBotPackageExportBundle, type SelectedExportSkill } from "./package-export-bundle.ts";
import { getBotPackageExportSelectionCandidates, type BotPackageExportInput as ExportInput } from "./package-export.ts";
import { collectPackageExportSkills } from "./package-export-files.ts";
import type { BotRecord } from "./store.ts";
import { adversarialKeyMegabyte, adversarialMegabyte } from "./testing/adversarial-scan-text.ts";
import { removeTempDirSync } from "./testing/cleanup.ts";

const MARK = "FIXTUREONLY";
const fill = (n: number) => "Q7".repeat(n);
// Built at run time so the source holds no key-shaped literal.
const SHAPES: Record<string, string> = {
  anthropic: ["sk", "ant", "api03", MARK + fill(16)].join("-"),
  google: "AI" + "za" + MARK + fill(14),
  envAssign: "SERVICE_API_" + "KEY=" + MARK + fill(10),
  oauthJson: JSON.stringify({ ["refresh" + "_token"]: "1//" + MARK + fill(10) }),
  password: "pass" + "word: " + MARK + fill(6),
  urlCred: "https://owner:" + MARK + fill(6) + "@db.example.test/x",
  localPath: "/Users/fixture-owner/" + MARK + "/notes",
  // A whole private key, header through footer (built so the source holds no key block).
  pemKey: [["-----BEGIN", "RSA PRIVATE", "KEY-----"].join(" "), "MIIE" + MARK + fill(28), fill(32) + MARK, ["-----END", "RSA PRIVATE", "KEY-----"].join(" ")].join("\n"),
};

type Place = { id: string; apply(state: State, value: string): void };
interface State { bot: BotRecord; routine: ExportInput["routines"][number]; group: ExportInput["groups"][number]; skillFiles: Record<string, string>; license: string }
const SKILL_MD = "---\nname: research\ndescription: Review supplied notes.\nlicense: MIT\n---\nRead references/guide.md.\n";
const PLACES: Place[] = [
  { id: "bot.description", apply: (s, v) => { s.bot.description = `Help. ${v}`; } },
  { id: "bot.persona", apply: (s, v) => { s.bot.persona = v; } },
  { id: "bot.title", apply: (s, v) => { s.bot.title = v.slice(0, 90); } },
  { id: "bot.cwd", apply: (s, v) => { s.bot.cwd = v; } },
  { id: "bot.modelSelection", apply: (s, v) => { (s.bot.modelSelection as unknown as Record<string, unknown>).apiKey = v; } },
  { id: "bot.resumeCursors", apply: (s, v) => { s.bot.resumeCursors = { engine: v }; } },
  { id: "bot.avatarUrl", apply: (s, v) => { s.bot.avatarUrl = v; } },
  { id: "bot.requiredApp.reason", apply: (s, v) => { (s.bot as unknown as Record<string, unknown>).installedPackage = { requiredApps: [{ slug: "mail", label: "Mail", reason: v }] }; } },
  { id: "playbook.instructions", apply: (s, v) => { s.bot.playbooks = [{ key: "check", name: "Check", summary: "Review", triggers: ["check"], instructions: v }]; } },
  { id: "routine.prompt", apply: (s, v) => { s.routine.prompt = `Check. ${v}`; } },
  { id: "room.bulletin", apply: (s, v) => { s.group.bulletin = v; } },
  { id: "skill/SKILL.md", apply: (s, v) => { s.skillFiles["SKILL.md"] = SKILL_MD + v + "\n"; } },
  { id: "skill/references/guide.md", apply: (s, v) => { s.skillFiles["references/guide.md"] = v; } },
  { id: "skill/scripts/run.sh", apply: (s, v) => { s.skillFiles["scripts/run.sh"] = `#!/bin/sh\nexport ${v}\n`; } },
  { id: "skill/config.json", apply: (s, v) => { s.skillFiles["config.json"] = JSON.stringify({ setting: v }); } },
  { id: "skill/.env", apply: (s, v) => { s.skillFiles[".env"] = v; } },
  { id: "skill/credentials.json", apply: (s, v) => { s.skillFiles["credentials.json"] = v; } },
  { id: "skill/auth.json", apply: (s, v) => { s.skillFiles["auth.json"] = v; } },
  { id: "skill/.secrets/token.txt", apply: (s, v) => { s.skillFiles[".secrets/token.txt"] = v; } },
  { id: "skill/key.pem", apply: (s, v) => { s.skillFiles["key.pem"] = v; } },
  // ASTRA 4728e13e99: the skill license is copied into manifest.json.
  { id: "skill.license", apply: (s, v) => { s.license = v; } },
];

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) removeTempDirSync(root); });

function build(place: Place, value: string) {
  const state: State = {
    bot: { id: "one", threadId: "thread-one", name: "Scout", title: "Research", description: "Help", color: "green", notifications: true, unread: false,
      modelSelection: { instanceId: "engine-one", model: "model-one" }, resumeCursors: {}, createdAt: 1 } as BotRecord,
    routine: { id: "routine-one", botId: "one", target: "bot", name: "Check", prompt: "Check task", runOn: "ember", enabled: true, schedule: { type: "once", at: 1 }, durationMinutes: 30, nextRunAt: 1, createdAt: 1, updatedAt: 1 } as ExportInput["routines"][number],
    group: { id: "room", threadId: "thread-room", name: "Room", memberIds: ["one"], defaultResponder: { kind: "member", botId: "one" }, bulletin: "Review", unread: false, createdAt: 1 } as ExportInput["groups"][number],
    skillFiles: { "SKILL.md": SKILL_MD, "references/guide.md": "Compare notes.\n" }, license: "MIT",
  };
  place.apply(state, value);
  const workspace = mkdtempSync(join(tmpdir(), "export-secrets-ws-")); roots.push(workspace);
  for (const [path, content] of Object.entries(state.skillFiles)) {
    const file = join(workspace, "skills", "research", path);
    mkdirSync(join(file, ".."), { recursive: true }); writeFileSync(file, content);
  }
  const input: ExportInput = { name: "My bots", bots: [state.bot], groups: [state.group], routines: [state.routine] };
  return { input, workspace, license: state.license };
}

/** The download path: everything selected, warnings acknowledged. */
async function downloadPath(input: ExportInput, workspace: string, license: string) {
  const candidates = getBotPackageExportSelectionCandidates(input);
  const collected = collectPackageExportSkills(workspace, ["research"], undefined, { leaveOutSecretFiles: true });
  const skills: SelectedExportSkill[] = [{ botId: "one", key: "research", name: "research", license, dependencies: null, payloads: collected.payloads }];
  const selection = { botIds: ["one"], playbookKeys: candidates.bots[0].playbookKeys, routineIds: candidates.routines.filter(r => r.supported).map(r => r.id) };
  let bundle: ReturnType<typeof createBotPackageExportBundle>;
  try { bundle = createBotPackageExportBundle({ exportInput: { ...input, selection }, skills }); }
  catch { return "refused"; }
  if (bundle.scan.blocked) return "blocked";
  return (await hits(bundle)) ? (bundle.scan.reviewRequired ? "LEAK-after-review" : "LEAK") : "clean";
}
async function hits(bundle: { manifest: unknown; payloads: ReadonlyMap<string, Uint8Array> }) {
  const dir = mkdtempSync(join(tmpdir(), "export-secrets-zip-")); roots.push(dir);
  const zip = join(dir, "bundle.zip");
  await writeBotPackageArchive(zip, bundle);
  // Entries are stored uncompressed (bot-package-archive.ts), so a byte grep is exact.
  return readFileSync(zip).toString("latin1").split(MARK).length - 1;
}

describe("q1026-exportsecrets: spike corpus through the export bundle", () => {
  it("no cell of 21 places x 8 key shapes (the spike's 7 and a whole private key) leaks a marker byte, warnings acknowledged", async () => {
    const leaks: string[] = [];
    let cells = 0;
    for (const place of PLACES) for (const [shape, value] of Object.entries(SHAPES)) {
      const { input, workspace, license } = build(place, value);
      cells++;
      const outcome = await downloadPath(input, workspace, license);
      if (outcome.startsWith("LEAK")) leaks.push(`${place.id} ${shape} ${outcome}`);
    }
    expect(cells).toBe(168);
    expect(leaks).toEqual([]);
  });
});

describe("q1026-exportsecrets: every export rule is linear (FABLE :15601, MAIN-RULING heartbeat 07:14 (1))", () => {
  it("a 1 MB adversarial file is cleaned and scanned in under 200 ms each", { timeout: 300_000 }, () => {
    const text = adversarialMegabyte();
    const best = (run: () => unknown) => Math.min(...[0, 1, 2].map(() => { const started = performance.now(); run(); return performance.now() - started; }));
    const scanMs = best(() => scanBotPackageContents([{ path: "references/guide.md", content: text }]));
    const cleanMs = best(() => redactExportText(text)), keyMs = best(() => redactExportText(adversarialKeyMegabyte()));
    expect({ bytes: text.length >= 1024 * 1024, scanFast: scanMs < 200, cleanFast: cleanMs < 200, keyFast: keyMs < 200 }).toEqual({ bytes: true, scanFast: true, cleanFast: true, keyFast: true });
  });
});
