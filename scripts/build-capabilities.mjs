// Build the capabilities list that keeps murage_help honest.
//
// The help index answers from prose, and prose goes stale the day a feature
// ships without a page. This script reads the CODE and writes down, in
// shared/help-capabilities.ts, every thing a bot or a person can reach:
//
//   - every tool a bot has (the TOOLS and PROJECT_TOOLS in the agents proxy),
//   - every Settings page, every bot-settings section and their names,
//   - the main places in the sidebar,
//   - the labels of the permission controls,
//   - every family of harness routes, each named in the words a person uses.
//
// shared/help-capabilities.test.ts then fails when any of them is missing
// from the help index, so a new tool, setting or route cannot ship without the
// docs saying something about it.
//
// Run `node scripts/build-capabilities.mjs` after changing any of those.
// `--check` fails when the committed file is stale; the test suite runs it.
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join, relative, resolve } from "node:path";
import { readPartitions } from "./locale-partitions.mjs";
import { settingsPageWords } from "./settings-page-label.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const OUT = join(root, "shared", "help-capabilities.ts");
const read = (path) => readFileSync(join(root, path), "utf8").replace(/\r\n/g, "\n");

/** The inventory, recomputed from the sources every call and never read back
 * from the committed help-capabilities.ts. scripts/build-capability-db.mjs
 * resolves its tool, bot-settings, place and route anchors against this, so a
 * stale committed file cannot vouch for an anchor (CAPABILITY-DB-1010 M6). */
export function buildInventory() {
const { main: en } = readPartitions();
const items = [];
const add = (kind, name, term, source, alt) => items.push(alt ? { kind, name, term, alt, source } : { kind, name, term, source });

// 1. Bot tools. Top-level entries of TOOLS look like `{ name: "x", ...` or
// `{\n    name: "x",`; the project tools live in their own schema file.
const proxy = read("server/drivers/agents-proxy.ts");
const toolsStart = proxy.indexOf("const TOOLS = [");
const toolsEnd = proxy.indexOf("\n];", toolsStart);
if (toolsStart < 0 || toolsEnd < 0) throw new Error("agents-proxy.ts: cannot find the TOOLS array");
const toolSlice = proxy.slice(toolsStart, toolsEnd);
for (const match of toolSlice.matchAll(/^ {2}\{\s*name: "([a-z_]+)"/gm)) add("tool", match[1], match[1], "server/drivers/agents-proxy.ts");
for (const match of proxy.matchAll(/const PROJECT_PROPOSE_TOOL = \{\s*name: "([a-z_]+)"/g)) add("tool", match[1], match[1], "server/drivers/agents-proxy.ts");
for (const match of read("server/drivers/project-tool-schemas.ts").matchAll(/^ {2}\{\s*name: "([a-z_]+)"/gm)) add("tool", match[1], match[1], "server/drivers/project-tool-schemas.ts");
// The phone call tools live in their own schema file and are listed only on owner turns with phone calls set up (BOT-CALLS-1020).
for (const match of read("server/drivers/phone-tool-schemas.ts").matchAll(/^ {2}\{\s*name: "([a-z_]+)"/gm)) add("tool", match[1], match[1], "server/drivers/phone-tool-schemas.ts");

// 2. App settings pages: the id is a contract, the label is what people read.
// The sidebar shows settingsPageLabel() = settings.page.<id> for each
// SECTION_PAGES entry (settings-sections.ts settingsPageLabel), so that is the
// term. The older settings.section.<id> word, where a page has one, is kept as
// `alt`: the docs may still use it. The 1.0.3 aliases (aboutMe, houseRules,
// engines, ...) are not pages; each keeps its own settings.section.<id> word.
const pagesSource = read("src/lib/settings-pages.ts");
const pageWords = settingsPageWords(read("src/lib/settings-sections.ts"), en);
const pagesStart = pagesSource.indexOf("export const SECTION_PAGES");
const aliasesStart = pagesSource.indexOf("export const SECTION_ALIASES");
if (pagesStart < 0 || aliasesStart < 0) throw new Error("settings-pages.ts: cannot find SECTION_PAGES or SECTION_ALIASES");
for (const match of pagesSource.slice(pagesStart, aliasesStart).matchAll(/^ {2}\{ id: "([A-Za-z]+)", group:/gm)) {
  const label = pageWords.label(match[1]);
  if (!label) throw new Error(`settings page ${match[1]} has no label: ${pageWords.describe(match[1])}`);
  const legacy = pageWords.legacy(match[1]);
  add("settings-page", match[1], label, "src/lib/settings-pages.ts", legacy && legacy !== label ? legacy : undefined);
}
const aliasesEnd = pagesSource.indexOf("\n};", aliasesStart);
for (const match of pagesSource.slice(aliasesStart, aliasesEnd).matchAll(/^ {2}([A-Za-z]+): \{ section: "/gm)) {
  const label = pageWords.section(match[1]);
  if (!label) throw new Error(`settings alias ${match[1]} has no label: ${pageWords.describeSection(match[1])}`);
  add("settings-page", match[1], label, "src/lib/settings-pages.ts");
}

// 3. Bot settings sections. A GATED section (GATED_BOT_SETTINGS: shown only while a server feature says it is on, e.g. bot email's dark
// launch) is left out, so the help never names a section the product does not show yet.
const botSections = read("src/components/bot-settings-sections.ts");
const gatedMatch = /export const GATED_BOT_SETTINGS[^=]*= new Set\(\[([^\]]*)\]\)/.exec(botSections);
if (!gatedMatch) throw new Error("bot-settings-sections.ts: cannot find GATED_BOT_SETTINGS");
const gatedSections = new Set([...gatedMatch[1].matchAll(/"([a-z]+)"/g)].map((match) => match[1]));
for (const match of botSections.matchAll(/\{ id: "([a-z]+)", label: "([^"]+)"/g)) {
  if (gatedSections.has(match[1])) continue;
  add("bot-settings", match[1], match[2], "src/components/bot-settings-sections.ts");
}

// 4. The places in the sidebar.
for (const key of ["nav.routines", "nav.files", "nav.apps", "nav.mapName", "nav.teachSkill"]) {
  if (!en[key]) throw new Error(`missing locale key ${key}`);
  add("place", key, en[key], "src/locales/en.json");
}

// 5. Labels of the permission controls, exported as plain constants.
for (const match of read("src/lib/permission-mode.ts").matchAll(/^export const ([A-Z_]+_LABEL) = "([^"]+)"/gm)) {
  add("label", match[1], match[2], "src/lib/permission-mode.ts");
}

// 6. Route families. Every `/api/<family>` the harness serves must be either
// named in the words a person uses (ROUTE_TERMS) or listed as plumbing
// (ROUTE_PLUMBING). A new family is neither, which fails this script until
// someone decides which it is: that decision is the point.
const ROUTE_TERMS = {
  "delegation-packs": "delegation",
  // /api/feedback: Tell us what to make easier, from the help panel (UX L-FB)
  feedback: "feedback",
  // /api/help/search: the help panel (UX L4A)
  help: "help",
  "about-me": "about me",
  publish: "publishing sites",
  artifacts: "files",
  attachments: "attachments",
  // /api/backup/status, run, stop and before-update: the owner reads the last backup, backs up now or stops it (route-policy.ts owner rows), and the updater backs up first
  backup: "backups",
  "backup-failure-notice": "backups",
  "backup-restart": "backups",
  "backup-waiting": "backups",
  bots: "bots",
  // /api/sentinel/summary and /api/sentinel/issues: the owner's Health card (1.0.9 Sentinel)
  sentinel: "health checks",
  // /api/engine-health: the Health line for the engines (UX L2A)
  "engine-health": "health checks",
  cloud: "your own server",
  // /api/data-dir: Settings > Data folder, the data roots and the owner confirming a moved linked root (S5 DR7)
  "data-dir": "data folder",
  // /api/browser/linux-sandbox/enable: the Linux "Enable browser" button (1505df2ae)
  browser: "browser",
  "browser-extension": "browser extension",
  "calendar-calls": "calls",
  // /api/chats: the All chats page and the bot chat pop-up list (1.0.6 chats slice 1, 47456b4dd)
  chats: "chats",
  // /api/move-in/found and /api/move-in/grok: first-run move-in from another app on this computer (FR19c)
  "move-in": "moving in from another app",
  "cli-candidates": "engines",
  "cli-test": "engines",
  connectors: "connected apps",
  // c9f99951c2: owner reconnect dialog; incidents are part of connected apps.
  "connector-incidents": "connected apps",
  signal: "Signal",
  decisions: "decisions",
  discord: "Discord",
  "engine-setup-check": "engines",
  "engine-setup-command": "engines",
  files: "files",
  "flux-connection": "Flux",
  "folder-trust": "working folder",
  groups: "channels",
  "house-rules": "house rules",
  images: "image generation",
  inbox: "inbox",
  library: "templates",
  "local-computer": "local computer",
  mcp: "MCP servers",
  "mcp-grants": "script access",
  memory: "memory",
  mobile: "phone",
  // /api/news: Settings > About > Get Murage news, and the first-run sign-up's status (1.0.7 first-run news, 4741f41c1)
  news: "Murage news",
  owner: "time zone",
  packages: "templates",
  // /api/phone-calls: Settings > Bots > Phone calls, where the owner sets up and reads the calls bots place (1.0.20 BOT-CALLS-1020)
  "phone-calls": "phone calls",
  // /api/phones: the phone tools card, Share to Murage targets and Ask Murage (1.0.9 phone tools, 9f6b1e18f)
  phones: "phone tools",
  // Settings > Usage shows the plan use last reported by an engine.
  "plan-usage": "usage",
  // Desktop Permissions controls for the No limits inheritance choice.
  permissions: "permissions",
  projects: "projects",
  "provider-connections": "engines",
  "routine-runs": "routines",
  routines: "routines",
  search: "search",
  "section-context": "team instructions",
  "sidebar-sections": "teams",
  skills: "skills",
  slack: "Slack",
  "starter-profiles": "templates",
  storage: "storage",
  "team-library": "templates",
  // /api/concierge-offer: the owner answers the Meet Concierge card (H67, server/concierge-offer.ts)
  "concierge-offer": "templates",
  "team-map": "team map",
  "team-sections": "teams",
  teams: "teams",
  telegram: "Telegram",
  "thread-snoozes": "snooze",
  // Includes /api/tts/call/reply and desktop /api/tts/reply with session, cancel and target metadata.
  tts: "voice",
  voice: "voice",
  "whats-new": "what's new",
  webhooks: "webhooks",
  whatsapp: "WhatsApp",
};
const ROUTE_PLUMBING = new Set([
  // H211 (b2): the wordless Forget stamp the owner's page reads before an automatic retry; no surface of its own.
  "forget-stamp",
  // Signal activation is held behind the reviewed G0 prerequisite; no released Settings surface yet.
  "signal",
  // Owner-authenticated prepared-context inspection; no standalone navigation surface.
  "delegation-packs",
  // The one-time 1.0.20 line (HighLevel moved to connected apps); the app shows it, no Settings surface.
  "notices",
  // The one Automatic-mode notice's Got it / Learn more answer; the app shows it, no Settings surface.
  "automatic-notice",
  // Profile names for the Claude account's Bedrock block (a field of the account's own sign-in card), no page of its own.
  "bedrock",
  // The sidebar's chief-transfer sheet (preview, outcome, move); desktop only, reached from the sheet, not from navigation.
  "chief-transfer",
  // 1.0.25 remotedm: the remote-control feed and pause, shown in the notice in Needs you and on a bot's Overview; no Settings surface.
  "remote-control",
  // The payer quote used by the existing account dialogs.
  "settings",
  "announcements", "automation-admission", "config", "desktop", "desktop-secret", "deletion-preview", "deletions", "diagnostics",
  "engine-signin-probe", "engine-signin-recipe", "events", "flux-credit", "grok-plan", "health", "hermes", "instances", "internal", "no-limits", "owner-prefs", "presence", "restore-holds", "setup", "shared-results", "spend", "subscribe", "terms",
]);
const seenFamilies = new Set();
for (const match of read("server/index.ts").matchAll(/"\/api\/([a-z][a-z-]*)/g)) seenFamilies.add(match[1]);
const unmapped = [...seenFamilies].filter((family) => !(family in ROUTE_TERMS) && !ROUTE_PLUMBING.has(family)).sort();
if (unmapped.length) {
  throw new Error(`New route families need a place in scripts/build-capabilities.mjs (ROUTE_TERMS if a person can reach it, ROUTE_PLUMBING if not): ${unmapped.join(", ")}`);
}
for (const family of [...seenFamilies].filter((name) => name in ROUTE_TERMS).sort()) add("route", `/api/${family}`, ROUTE_TERMS[family], "server/index.ts");

// 7. What an engine cannot do: a bot says it from the primer, so the help has to carry the same fact for the person who asks.
const primerSource = read("server/capabilities-primer.ts");
if (!primerSource.includes("export const CODEX_WINDOWS_PIPE_LINE")) throw new Error("capabilities-primer.ts: cannot find CODEX_WINDOWS_PIPE_LINE");
add("limit", "CODEX_WINDOWS_PIPE_LINE", "named pipe", "server/capabilities-primer.ts");

const key = (item) => `${item.kind}\u0000${item.name}`;
return [...new Map(items.map((item) => [key(item), item])).values()];
}

function main() {
let unique;
try {
  unique = buildInventory();
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}

const generated = `// GENERATED by scripts/build-capabilities.mjs — do not edit by hand.
// Source: the tool lists, settings sections, locale labels and route families
// named in each entry. Run \`node scripts/build-capabilities.mjs\` after changing
// them; \`--check\` in the test suite fails when this file is stale.
export type CapabilityKind = "tool" | "settings-page" | "bot-settings" | "place" | "label" | "route" | "limit";

/** One thing the product can do, and the word the help must use for it. */
export interface Capability {
  readonly kind: CapabilityKind;
  /** The code-side name (a tool name, a section id, a locale key or a route). */
  readonly name: string;
  /** The words the help index has to contain, as a person would say them. */
  readonly term: string;
  /** An older word for the same thing the help may use instead (a page's pre-1.0.3 section name). */
  readonly alt?: string;
  /** Where the code says so. */
  readonly source: string;
}

export const HELP_CAPABILITIES: readonly Capability[] = ${JSON.stringify(unique, null, 2)};
`;

if (process.argv.includes("--check")) {
  const current = readFileSync(OUT, "utf8").replace(/\r\n/g, "\n");
  if (current !== generated) {
    console.error("shared/help-capabilities.ts is stale — run `node scripts/build-capabilities.mjs`");
    process.exit(1);
  }
  console.log(`capabilities up to date (${unique.length} entries)`);
} else {
  writeFileSync(OUT, generated);
  console.log(`wrote ${relative(root, OUT)} (${unique.length} entries)`);
}
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) main();
