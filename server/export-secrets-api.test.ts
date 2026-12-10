// 1.0.26 q1026-exportsecrets: a fake key in every place the owner can put one
// through the app, exported through the real routes of a booted server
// (/api/packages/export ZIP, /api/teams/export package and legacy manifest),
// with every warning acknowledged. The downloaded bytes are searched for the
// marker. ZIP entries are stored uncompressed (bot-package-archive.ts), so a
// byte search is exact.
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { readBotPackageArchive } from "./bot-package-archive.ts";
import { adversarialMegabyte } from "./testing/adversarial-scan-text.ts";
import { BASE, DESKTOP_HEADERS, STATE_ONLY_SELECTION, home, indexDisplayApis } from "./testing/index-harness.ts";
import { removeTempDirSync } from "./testing/cleanup.ts";
const { desktopApi } = indexDisplayApis();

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
  // ASTRA pre-push f679a64211: a bearer token after more than 20 spaces (the whitespace run is unbounded but deterministic).
  bearerSpaced: "Bearer" + " ".repeat(24) + MARK + fill(10),
  localPath: "/Users/fixture-owner/" + MARK + "/notes",
  // Sign-in store text (.netrc, .pgpass, .npmrc, docker auth) is not a shape here: MAIN-RULING heartbeat 07:14 (1)
  // leaves those files out by name and never reads them, and deleted the rules that cleaned their text elsewhere.
  // A whole private key, header through footer (built so the source holds no key block).
  pemKey: [["-----BEGIN", "RSA PRIVATE", "KEY-----"].join(" "), "MIIE" + MARK + fill(28), fill(32) + MARK, ["-----END", "RSA PRIVATE", "KEY-----"].join(" ")].join("\n"),
};
const SKILL_MD = "---\nname: research\ndescription: Review supplied notes.\nlicense: MIT\n---\nRead references/guide.md.\n";

interface Cell { description?: string; title?: string; routinePrompt?: string; bulletin?: string; skillFiles: Record<string, string> }
const PLACES: Array<[string, (cell: Cell, value: string) => void]> = [
  ["bot.description", (c, v) => { c.description = `Help. ${v}`; }],
  ["bot.title", (c, v) => { c.title = v.slice(0, 60); }],
  ["routine.prompt", (c, v) => { c.routinePrompt = `Check. ${v}`; }],
  ["room.bulletin", (c, v) => { c.bulletin = v; }],
  ["skill/SKILL.md", (c, v) => { c.skillFiles["SKILL.md"] = SKILL_MD + v + "\n"; }],
  ["skill/references/guide.md", (c, v) => { c.skillFiles["references/guide.md"] = v; }],
  ["skill/scripts/run.sh", (c, v) => { c.skillFiles["scripts/run.sh"] = `#!/bin/sh\nexport ${v}\n`; }],
  ["skill/config.json", (c, v) => { c.skillFiles["config.json"] = JSON.stringify({ setting: v }); }],
  ["skill/.env", (c, v) => { c.skillFiles[".env"] = v; }],
  ["skill/credentials.json", (c, v) => { c.skillFiles["credentials.json"] = v; }],
  ["skill/auth.json", (c, v) => { c.skillFiles["auth.json"] = v; }],
  ["skill/.secrets/token.txt", (c, v) => { c.skillFiles[".secrets/token.txt"] = v; }],
  ["skill/key.pem", (c, v) => { c.skillFiles["key.pem"] = v; }],
];

async function post(path: string, body: unknown) {
  const response = await fetch(`${BASE}${path}`, { method: "POST", headers: { ...DESKTOP_HEADERS, "Content-Type": "application/json" }, body: JSON.stringify(body) });
  return { status: response.status, bytes: Buffer.from(await response.arrayBuffer()) };
}
const json = (bytes: Buffer) => JSON.parse(bytes.toString("utf8"));
const hits = (bytes: Buffer) => bytes.toString("latin1").split(MARK).length - 1;

/** One bot with the cell's content, its installed skill and (if any) routine and room. */
async function seed(cell: Cell) {
  const bot = (await desktopApi("POST", "/api/bots", { name: "Export Scout", modelSelection: STATE_ONLY_SELECTION })).body.bot;
  const patch = { ...(cell.description ? { description: cell.description } : {}), ...(cell.title ? { title: cell.title } : {}) };
  if (Object.keys(patch).length) expect((await desktopApi("PATCH", `/api/bots/${bot.id}`, patch)).status).toBe(200);
  let routineId: string | undefined, groupId: string | undefined;
  if (cell.routinePrompt) {
    const routine = await desktopApi("POST", "/api/routines", { name: "Check", prompt: cell.routinePrompt, target: "bot", botId: bot.id, runOn: "ember", enabled: true, schedule: { type: "once", at: Date.now() + 86_400_000 } });
    expect(routine.status).toBe(201); routineId = routine.body.routine.id;
  }
  if (cell.bulletin) {
    const group = await desktopApi("POST", "/api/groups", { name: "Room", memberIds: [bot.id], setup: { bulletin: cell.bulletin, defaultResponder: { kind: "member", botId: bot.id } } });
    expect(group.status).toBe(201); groupId = group.body.group.id;
  }
  const skillRoot = join(home, ".murage", "workspaces", bot.id, "skills", "research");
  for (const [path, content] of Object.entries(cell.skillFiles)) {
    mkdirSync(join(skillRoot, path, ".."), { recursive: true }); writeFileSync(join(skillRoot, path), content);
  }
  const stateRoot = join(home, ".murage", "skill-state", bot.id);
  mkdirSync(stateRoot, { recursive: true });
  writeFileSync(join(stateRoot, "skills.json"), JSON.stringify({ research: {
    description: "Review supplied notes.", enabled: false, source: "fixture", sha256: createHash("sha256").update(cell.skillFiles["SKILL.md"]).digest("hex"),
    importedAt: new Date().toISOString(), license: "MIT", warnings: [], skippedFiles: [],
  } }));
  const cleanup = async () => {
    if (routineId) await desktopApi("DELETE", `/api/routines/${routineId}`);
    if (groupId) await desktopApi("DELETE", `/api/groups/${groupId}`);
    await desktopApi("DELETE", `/api/bots/${bot.id}`);
    rmSync(join(home, ".murage", "workspaces", bot.id, "skills"), { recursive: true, force: true });
  };
  return { bot, routineId, cleanup };
}

/** Preview, then download with every warning acknowledged: the owner's click-through. */
async function exportZip(botId: string, routineId?: string) {
  const request = { name: "Export fixture", selection: { botIds: [botId], playbookKeys: [], routineIds: routineId ? [routineId] : [], skillIds: [`${botId}:research`] } };
  const preview = await post("/api/packages/export", { ...request, action: "preview" });
  expect(preview.status).toBe(200);
  return post("/api/packages/export", { ...request, action: "download", previewHash: json(preview.bytes).previewHash, acknowledgeWarnings: true });
}
async function exportPackageMarkdown(botId: string, routineId?: string) {
  const request = { format: "package", name: "Export fixture", selection: { botIds: [botId], playbookKeys: [], routineIds: routineId ? [routineId] : [] } };
  const preview = await post("/api/teams/export", { ...request, action: "preview" });
  expect(preview.status).toBe(200);
  return post("/api/teams/export", { ...request, action: "download", previewHash: json(preview.bytes).previewHash, acknowledgeWarnings: true });
}

describe("q1026-exportsecrets: no planted key leaves through any export route", () => {
  it("downloads hold 0 marker bytes for every place and key shape, warnings acknowledged", { timeout: 600_000 }, async () => {
    const leaks: string[] = [];
    let cells = 0;
    for (const [place, apply] of PLACES) for (const [shape, value] of Object.entries(SHAPES)) {
      const cell: Cell = { skillFiles: { "SKILL.md": SKILL_MD, "references/guide.md": "Compare notes.\n" } };
      apply(cell, value);
      const { bot, routineId, cleanup } = await seed(cell);
      try {
        cells++;
        const zip = await exportZip(bot.id, routineId);
        if (hits(zip.bytes)) leaks.push(`packages/export ${place} ${shape} status=${zip.status}`);
        const markdown = await exportPackageMarkdown(bot.id, routineId);
        if (hits(markdown.bytes)) leaks.push(`teams/export package ${place} ${shape} status=${markdown.status}`);
        const legacy = await post("/api/teams/export", { name: "Export fixture" });
        if (hits(legacy.bytes)) leaks.push(`teams/export legacy ${place} ${shape} status=${legacy.status}`);
      } finally { await cleanup(); }
    }
    expect(cells).toBe(PLACES.length * Object.keys(SHAPES).length);
    expect(leaks).toEqual([]);
  });

  it("never packs key, certificate or sign-in files from a skill folder, whatever they hold", async () => {
    const harmless = "fixture only\n";
    const skillFiles = { "SKILL.md": SKILL_MD, "references/guide.md": "Compare notes.\n", ".env": harmless, ".env.local": harmless, "credentials.json": "{}",
      "credentials-prod.json": "{}", "auth.json": "{}", "key.pem": harmless, "server.key": harmless, "id_rsa": harmless, ".secrets/token.txt": harmless,
      "tokens.json": "{}", "cookies.json": "{}", "oauth-client.json": "{}", "secrets.yaml": harmless, "config/token.ini": harmless };
    const { bot, cleanup } = await seed({ skillFiles });
    const root = mkdtempSync(join(home, "export-secrets-files-"));
    try {
      const zip = await exportZip(bot.id);
      expect(zip.status).toBe(200);
      writeFileSync(join(root, "download.zip"), zip.bytes);
      const intake = await readBotPackageArchive(join(root, "download.zip"));
      expect([...intake.payloads.keys()].sort()).toEqual(["skills/research/SKILL.md", "skills/research/references/guide.md"]);
    } finally { await cleanup(); removeTempDirSync(root); }
  });

  it("removes a whole private key, never only its header, from kept skill files and inline values", async () => {
    // FABLE/ASTRA d9fc1a5be3 + MAIN-RULING :15382: masking only the header let the body ship in a 200.
    const block = (type: string) => [`-----BEGIN ${type}PRIVATE KEY-----`, "MIIE" + MARK + fill(28), fill(32) + MARK, `-----END ${type}PRIVATE KEY-----`].join("\n");
    const skillFiles = { "SKILL.md": SKILL_MD, "references/guide.md": `Before the key.\n${block("")}\nAfter the key.\n`, "deploy_key": block("OPENSSH ") + "\n",
      "service-account.json": JSON.stringify({ type: "service_account", ["private" + "_key"]: block("") + "\n", project: "fixture" }), "notes.md": `Cut short:\n${block("EC ").split("\n").slice(0, 3).join("\n")}\n` };
    const { bot, cleanup } = await seed({ description: `Inline ${block("RSA ").replaceAll("\n", " ")} done.`, skillFiles });
    const root = mkdtempSync(join(home, "export-secrets-pem-"));
    try {
      const request = { name: "Export fixture", selection: { botIds: [bot.id], playbookKeys: [], routineIds: [], skillIds: [`${bot.id}:research`] } };
      const preview = json((await post("/api/packages/export", { ...request, action: "preview" })).bytes);
      const zip = await exportZip(bot.id);
      const legacy = await post("/api/teams/export", { name: "Export fixture" });
      const text = (bytes: Buffer) => bytes.toString("latin1");
      expect({ zip: zip.status, hits: hits(zip.bytes) + hits(legacy.bytes), keyText: /PRIVATE KEY/.test(text(zip.bytes) + text(legacy.bytes)), scanFindings: preview.scan.findings.length }).toEqual({ zip: 200, hits: 0, keyText: false, scanFindings: 0 });
      writeFileSync(join(root, "download.zip"), zip.bytes);
      const intake = await readBotPackageArchive(join(root, "download.zip"));
      const kept = Object.fromEntries([...intake.payloads].map(([path, bytes]) => [path.replace("skills/research/", ""), bytes.toString("utf8")]));
      expect(kept["references/guide.md"]).toBe("Before the key.\n[removed]\nAfter the key.\n");
      expect(JSON.parse(kept["service-account.json"])).toEqual({ type: "service_account", ["private" + "_key"]: "[removed]\n", project: "fixture" });
    } finally { await cleanup(); removeTempDirSync(root); }
  });

  it("a key in a skill file's name never ships in the ZIP", async () => {
    // ASTRA 790e0776a4 + MAIN-RULING heartbeat 00:44 (4): the final scan lacked the Google key shape the filter removes,
    // so a key in a file name shipped in manifest.json and the archive path; the license fix had no route witness.
    const keyName = { skillFiles: { "SKILL.md": SKILL_MD, "references/guide.md": "Compare notes.\n", [`references/${SHAPES.google}.md`]: "notes\n" } };
    const named = await seed(keyName);
    try {
      const zip = await exportZip(named.bot.id);
      expect({ shipped: zip.status === 200, hits: hits(zip.bytes) }).toEqual({ shipped: false, hits: 0 });
    } finally { await named.cleanup(); }
  });

  it("a key in a skill's license is removed from the downloaded manifest.json", async () => {
    // The manifest license is read from SKILL.md frontmatter (package-export-files.ts:112).
    const licensed = await seed({ skillFiles: { "SKILL.md": SKILL_MD.replace("license: MIT", `license: MIT, ${SHAPES.google}`), "references/guide.md": "Compare notes.\n" } });
    const root = mkdtempSync(join(home, "export-secrets-license-"));
    try {
      const zip = await exportZip(licensed.bot.id);
      expect({ status: zip.status, hits: hits(zip.bytes) }).toEqual({ status: 200, hits: 0 });
      writeFileSync(join(root, "download.zip"), zip.bytes);
      expect((await readBotPackageArchive(join(root, "download.zip"))).manifest.skills.map(skill => skill.license)).toEqual(["MIT, [removed]"]);
    } finally { await licensed.cleanup(); removeTempDirSync(root); }
  });

  // MAIN-RULING heartbeat 07:14 (1): known credential files leave nothing, are never read, and the export lists
  // them as left out. One row per file type: MAIN's named stores, then the bring-bots sign-in list.
  const STORES: Array<[string, string, string]> = [
    ["netrc", ".netrc", `machine git.example.test login owner password "two words ${MARK}"\n`],
    ["windows netrc", "_netrc", `default password ${MARK}x\n`],
    ["pgpass", ".pgpass", `db.example.test:5432:app:owner:${MARK}pw\n`],
    ["git-credentials", ".git-credentials", `https://owner:${MARK}tok@git.example.test\n`],
    ["npmrc", ".npmrc", `//registry.example.test/:_authToken="${MARK}abc"\n`],
    // ASTRA :15600 / FABLE :15601: a newline before the auth value, and a backslash run that froze the old rule.
    ["docker config", ".docker/config.json", `{"auths":{"one.registry.example.test":{"email":"${"x".repeat(4200)}"},"two.registry.example.test":{"auth":\n"${Buffer.from(`reg:${MARK}abc`).toString("base64")}"}},"note":"${"\\".repeat(4000)}auth"}\n`],
    ["aws credentials", ".aws/credentials", `[default]\naws_secret_access_key = ${MARK}abc\n`],
    ["gh hosts", ".config/gh/hosts.yml", `github.example.test:\n  oauth_token: ${MARK}abc\n`],
    ["env", ".env", `SERVICE_PASSWORD=${MARK}x\n`],
    ["pem", "key.pem", `${MARK}\n`],
    ["key", "server.key", `${MARK}\n`],
    ["ssh key", "id_ed25519", `${MARK}\n`],
    ["pkcs12", "cert.p12", `${MARK}\n`],
    ["pfx", "cert.pfx", `${MARK}\n`],
    ["java keystore", "store.jks", `${MARK}\n`],
    ["keepass", "vault.kdbx", `${MARK}\n`],
    ["credentials", "credentials.json", `{"x":"${MARK}"}\n`],
    ["tokens", "tokens.json", `{"x":"${MARK}"}\n`],
    ["oauth", "oauth-client.json", `{"x":"${MARK}"}\n`],
    ["cookies", "cookies.txt", `${MARK}\n`],
    ["secrets", "secrets.yaml", `x: ${MARK}\n`],
    ["passwords", "passwords.txt", `${MARK}\n`],
    ["api keys", "api_keys.txt", `${MARK}\n`],
    // Self-review r8 H1: a key name with a prefix, as bring-bots SIGN_IN_FILE reads it (a PuTTY key has no PEM header).
    ["prefixed ssh key", "work-id_rsa.ppk", `${MARK}\n`],
  ];
  const plain = (bytes: Buffer) => hits(bytes) + hits(Buffer.from(bytes.toString("latin1").replace(/[A-Za-z0-9+/]{12,}={0,2}/g, token => Buffer.from(token, "base64").toString("latin1"))));

  // A file inside a credential folder (.docker, .aws, .config) is left out with its folder, which is listed unread.
  it.each(STORES)("leaves the %s file (%s) out whole and lists it as left out", { timeout: 60_000 }, async (_type, name, content) => {
    const { bot, cleanup } = await seed({ skillFiles: { "SKILL.md": SKILL_MD, "references/guide.md": "Compare notes.\n", [name]: content } });
    const root = mkdtempSync(join(home, "export-secrets-store-"));
    try {
      const request = { name: "Export fixture", selection: { botIds: [bot.id], playbookKeys: [], routineIds: [], skillIds: [`${bot.id}:research`] } };
      const preview = json((await post("/api/packages/export", { ...request, action: "preview" })).bytes);
      const zip = await exportZip(bot.id);
      writeFileSync(join(root, "download.zip"), zip.bytes);
      const files = zip.status === 200 ? [...(await readBotPackageArchive(join(root, "download.zip"))).payloads.keys()].sort() : [];
      expect({ leftOut: preview.summary?.leftOut, status: zip.status, files, hits: plain(zip.bytes) }).toEqual({ leftOut: [`skills/research/${name.split("/")[0]}`], status: 200, files: ["skills/research/SKILL.md", "skills/research/references/guide.md"], hits: 0 });
    } finally { await cleanup(); removeTempDirSync(root); }
  });

  it("never opens a credential file or folder: a linked .netrc and a link inside .git are left out and listed", async () => {
    // Self-review r8 H2: the snapshot read every file (and refused links) before the name filter ran.
    const { bot, cleanup } = await seed({ skillFiles: { "SKILL.md": SKILL_MD, "references/guide.md": "Compare notes.\n", ".git/HEAD": "ref: x\n" } });
    const skillRoot = join(home, ".murage", "workspaces", bot.id, "skills", "research");
    const outside = join(home, "export-secrets-outside.txt");
    writeFileSync(outside, `machine h.example.test login owner password ${MARK}\n`);
    symlinkSync(outside, join(skillRoot, ".netrc")); symlinkSync(outside, join(skillRoot, ".git", "config"));
    const root = mkdtempSync(join(home, "export-secrets-unread-"));
    try {
      const request = { name: "Export fixture", selection: { botIds: [bot.id], playbookKeys: [], routineIds: [], skillIds: [`${bot.id}:research`] } };
      const preview = await post("/api/packages/export", { ...request, action: "preview" });
      const previewBody = json(preview.bytes);
      const zip = preview.status === 200 ? await post("/api/packages/export", { ...request, action: "download", previewHash: previewBody.previewHash, acknowledgeWarnings: true }) : preview;
      writeFileSync(join(root, "download.zip"), zip.bytes);
      const files = zip.status === 200 ? [...(await readBotPackageArchive(join(root, "download.zip"))).payloads.keys()].sort() : [];
      expect({ preview: preview.status, leftOut: previewBody.summary?.leftOut, status: zip.status, files, hits: hits(zip.bytes) }).toEqual({ preview: 200, leftOut: ["skills/research/.git", "skills/research/.netrc"], status: 200, files: ["skills/research/SKILL.md", "skills/research/references/guide.md"], hits: 0 });
    } finally { await cleanup(); removeTempDirSync(root); rmSync(outside, { force: true }); }
  });

  it("a key named inside a long value with no digit is still removed", async () => {
    // ASTRA pre-push e036b72e7f: the cleaner consumed a digit-free value whole and skipped the token named inside it.
    const { bot, cleanup } = await seed({ skillFiles: { "SKILL.md": SKILL_MD, "references/guide.md": `key=${"a".repeat(510)}token=1${MARK}${fill(8)}\n` } });
    try {
      const zip = await exportZip(bot.id);
      expect({ status: zip.status, hits: hits(zip.bytes) }).toEqual({ status: 200, hits: 0 });
    } finally { await cleanup(); }
  });

  it("a key named where a long value's old length cap ended is still removed", async () => {
    // ASTRA pre-push bed4ab246d: a 449-character value cap ended right after a nested "token=", leaving its value.
    const { bot, cleanup } = await seed({ skillFiles: { "SKILL.md": SKILL_MD, "references/guide.md": `key=1${"a".repeat(442)}token=${MARK}${fill(8)}\n` } });
    try {
      const zip = await exportZip(bot.id);
      expect({ status: zip.status, hits: hits(zip.bytes) }).toEqual({ status: 200, hits: 0 });
    } finally { await cleanup(); }
  });

  it.each([
    ["password after a short named value", `key=1password= ${MARK}${fill(8)}\n`],
    ["quoted secret after a short named value", `token=ab1secret=\t"${MARK}${fill(8)}"\n`],
    ["password after a long named value", `key=1${"a".repeat(20)}password= ${MARK}${fill(8)}\n`],
    ["quoted password after a long named value", `key=1${"a".repeat(20)}password="${MARK}${fill(8)}"\n`],
    ["JSON token after a long named value", `{"api_key":"1${"b".repeat(20)}token\\":\\"${MARK}${fill(8)}"}\n`],
  ])("a key named inside a named value is still removed: %s", async (_name, guide) => {
    // ASTRA :15662 (463274e04a) and pre-push 4f9345ba27: an outer match, short or long, consumed the nested name and its
    // value stayed behind.
    const { bot, cleanup } = await seed({ skillFiles: { "SKILL.md": SKILL_MD, "references/guide.md": guide } });
    try {
      const zip = await exportZip(bot.id);
      expect({ status: zip.status, hits: hits(zip.bytes) }).toEqual({ status: 200, hits: 0 });
    } finally { await cleanup(); }
  });

  it("refuses a text file too large to scan instead of scanning it", { timeout: 120_000 }, async () => {
    const { bot, cleanup } = await seed({ skillFiles: { "SKILL.md": SKILL_MD, "references/guide.md": "Compare notes.\n", "references/big.md": "a ".repeat(5 * 1024 * 1024 + 1) } });
    try {
      const request = { name: "Export fixture", selection: { botIds: [bot.id], playbookKeys: [], routineIds: [], skillIds: [`${bot.id}:research`] } };
      const preview = json((await post("/api/packages/export", { ...request, action: "preview" })).bytes);
      expect({ blocked: preview.scan.blocked, findings: preview.scan.findings.map((finding: { path: string; rule: string }) => `${finding.path} ${finding.rule}`) }).toEqual({ blocked: true, findings: ["skills/research/references/big.md file-too-large-to-scan"] });
    } finally { await cleanup(); }
  });

  it("a 1 MB adversarial kept file is cleaned and scanned on the export route in bounded time", { timeout: 300_000 }, async () => {
    // FABLE :15601: a backslash run before "auth" cost run^2 x 4096 steps on the server's main thread.
    const { bot, cleanup } = await seed({ skillFiles: { "SKILL.md": SKILL_MD, "references/guide.md": adversarialMegabyte() } });
    try {
      const request = { name: "Export fixture", selection: { botIds: [bot.id], playbookKeys: [], routineIds: [], skillIds: [`${bot.id}:research`] } };
      const started = performance.now();
      const preview = await post("/api/packages/export", { ...request, action: "preview" });
      const elapsed = performance.now() - started;
      expect({ status: preview.status, fast: elapsed < 2_000 }).toEqual({ status: 200, fast: true });
    } finally { await cleanup(); }
  });

  it("a normal bot comes across intact: text, skill files, routine and room unchanged", async () => {
    // Ordinary words near secret names, a home-relative path and code reading a key from the environment all stay as written.
    const guide = "Compare notes in ~/notes. The API key comes from settings; token = os.environ[\"SERVICE_TOKEN\"]. See https://example.test/home/guide. Retry with key=3 and max_token=4096.\n";
    const run = "#!/bin/sh\necho \"password: ask the owner\"\n";
    const cell: Cell = { description: "Researches supplied notes and keeps the key points.", title: "Research lead", routinePrompt: "Check the token budget notes.", bulletin: "Share findings here.",
      skillFiles: { "SKILL.md": SKILL_MD, "references/guide.md": guide, "scripts/run.sh": run, "config.json": JSON.stringify({ setting: "weekly", keyCount: 3 }) } };
    const { bot, routineId, cleanup } = await seed(cell);
    const root = mkdtempSync(join(home, "export-secrets-clean-"));
    try {
      const zip = await exportZip(bot.id, routineId);
      expect(zip.status).toBe(200);
      writeFileSync(join(root, "download.zip"), zip.bytes);
      const intake = await readBotPackageArchive(join(root, "download.zip"));
      expect(Object.fromEntries([...intake.payloads].map(([path, bytes]) => [path, bytes.toString("utf8")]))).toEqual(
        Object.fromEntries(Object.entries(cell.skillFiles).map(([path, content]) => [`skills/research/${path}`, content])));
      const pkg = intake.manifest.definition.package;
      expect(pkg.agents.map(agent => [agent.description, agent.title, agent.skills])).toEqual([[cell.description, cell.title, ["research"]]]);
      expect(pkg.routines?.map(routine => routine.prompt)).toEqual([cell.routinePrompt]);
      expect(pkg.rooms?.map(room => room.bulletin)).toEqual([cell.bulletin]);
      const importOptions = await desktopApi("POST", "/api/packages/import", { action: "options", archivePath: join(root, "download.zip") });
      expect(importOptions.status).toBe(200);
      expect(importOptions.body.scan.blocked).toBe(false);
    } finally { await cleanup(); removeTempDirSync(root); }
  });
});
