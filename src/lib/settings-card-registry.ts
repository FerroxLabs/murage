// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Every Settings card, once (SETTINGS-LANES.md L1 step 4). Search lists these
// cards and rows, never pages; an opener resolves an alias to {section,
// anchor} and opens the page's Advanced first when the anchor's card is
// `advanced`. Words moved here from lib/settings-search.ts: a card that moves
// takes its words with it.
//
// Lane blocks: L1 seeded every card that exists today. L2, L4, L5 and L6
// replace or append inside their own block and nowhere else, and flip
// `advanced` when their page gains its Advanced section.
//
// Loaded with the modal and the palette, never on the first paint (the words).
import { EMAIL_OWNER_COPY } from "../../shared/email-copy";
import { HEALTH_COPY } from "../../shared/sentinel-view";
import { NEWS_COPY } from "./news-consent";
import { t } from "./settings-words-pack";
import type { LocaleKey } from "@/locales";
import type { SettingsCard } from "./settings-cards";
import signalPin from "../../server/channels/signal/runtime-pin.json";

// No card or search target until the runtime evidence is present. B8's server
// additionally requires the verified B4/G0 adapters before accepting a route.
export const signalSettingsEnabled = Boolean(signalPin.g0 && !JSON.stringify(signalPin).includes("G0_REQUIRED"));

// `keywords` by name: the copy rules know these are matched against what a person types and never shown.
// `idSection`: a card that moved to another page keeps its id (its address, its label, its search rank); `section` is where it renders.
const card = (id: string, section: SettingsCard["section"], anchor: string, spec: { keywords: readonly string[]; advanced?: boolean; surface?: SettingsCard["surface"]; idSection?: string }): SettingsCard => ({
  id: `${spec.idSection ?? section}.${id}`,
  section,
  advanced: spec.advanced ?? false,
  surface: spec.surface ?? "desktop",
  words: spec.keywords,
  anchor,
});

// ---- General (L4 owns the page; L1 seeds) ----
const GENERAL: SettingsCard[] = [
  // The first card of the page (SETTINGS-LOCKED-1019.md 2.5): "advanced", "simple", "show all settings" and "settings view" land here.
  card("mode", "general", "advanced-mode-heading", { keywords: ["advanced mode", "advanced", "simple", "simple mode", "show all settings", "settings view", "every setting", "fine control", "power user"], surface: "any" }),
  card("profile", "general", "profile-heading", { keywords: ["profile", "name", "email"], surface: "any" }),
  card("appearance", "general", "appearance-heading", { keywords: ["skin", "theme", "appearance", "dark", "light", "dark mode", "night mode", "light mode", "font", "fonts", "interface font", "typeface", "lettering"], surface: "any" }),
  card("sidebar-density", "general", "sidebar-density-heading", { keywords: ["sidebar", "density", "rail", "compact"] }),
  card("language", "general", "language-heading", { keywords: ["language", "translation"] }),
  card("time-zone", "general", "time-zone-heading", { keywords: ["time zone", "timezone", "zone", "clock", "daylight saving", "dst", "calendar times"] }),
  card("send-key", "general", "send-key-heading", { keywords: ["sending messages", "send", "enter", "shift enter", "return key", "new line", "newline", "keyboard"], surface: "any" }),
  card("notifications", "general", "notifications-heading", { keywords: ["notifications", "sound", "sounds", "mute", "chime", "quiet hours", "at night", "night", "do not disturb", "privacy", "previews", "alert", "alerts", "notify", "ping", "badge"] }),
  card("tips", "general", "tips-heading", { keywords: ["tips", "hints", "suggestions", "helpers"], surface: "any" }),
  card("startup", "general", "startup-heading", { keywords: ["startup", "background", "tray", "login", "sign in", "launch", "autostart", "open at login"], advanced: true }),
  card("about-me", "general", "about-me-heading", { keywords: ["about me", "profile", "who i am", "my name", "myself", "time zone", "preferences", "every bot"] }),
  card("bring-your-ai", "general", "bring-your-ai-heading", { keywords: ["bring what you already use", "bring your ai", "import", "grok bot", "chatgpt", "claude", "dots", "duet", "learn about me", "export"] }),
];

// ---- Calls (1.0.19 shell: the page the notifications card's calls part moved to) ----
const CALLS: SettingsCard[] = [
  card("calls", "calls", "calls-settings-title", { keywords: ["calls", "call history", "off for today"] }),
  card("phone-calls", "calls", "phone-calls-heading", { idSection: "connections", keywords: ["phone calls", "call a business", "make a call", "vapi", "voice account", "caller", "outbound calls", "phone number"] }),
];

// ---- Bots (L4) ----
const BOT_DEFAULTS: SettingsCard[] = [
  card("file-display", "rules", "file-display-heading", { idSection: "botDefaults", keywords: ["files", "saved files", "preview", "summary", "file cards"] }),
  card("tool-calls", "rules", "tool-calls-heading", { idSection: "botDefaults", keywords: ["tool calls", "tools", "show tool calls"], advanced: true }),
  card("project-autonomy", "rules", "project-autonomy-heading", { idSection: "botDefaults", keywords: ["autonomy", "project autonomy", "projects"], advanced: true }),
  card("channel-turns", "rules", "room-turn-timeout", { idSection: "botDefaults", keywords: ["channel turns", "turn", "timeout", "quiet"], advanced: true }),
  card("room-routing", "rules", "room-routing-label", { idSection: "botDefaults", keywords: ["routing", "who answers", "channels", "rooms"], advanced: true }),
  card("starter-profiles", "rules", "starter-profiles-heading", { idSection: "botDefaults", keywords: ["starter profiles", "starter", "crew"] }),
  card("hidden-bots", "rules", "hidden-bots-heading", { idSection: "botDefaults", keywords: ["hidden bots", "unhide", "show hidden", "delete hidden bot"] }),
  card("house-rules", "rules", "house-rules-heading", { idSection: "botDefaults", keywords: ["house rules", "constitution", "soul", "rules", "principles", "guidance", "values", "tone", "every bot"] }),
];

// ---- Skills (L1) ----
const SKILLS: SettingsCard[] = [
  card("recorder", "skills", "skill-recorder-heading", { keywords: ["teach", "teach a skill", "skill recorder", "record", "workflow", "learn", "early", "experimental"] }),
  card("library", "skills", "skills-settings-title", { keywords: ["skills", "skill", "import", "library", "instructions"] }),
  card("scan-rules", "skills", "skill-scan-rules-heading", { keywords: ["scan", "scan rules", "import check"], advanced: true }),
  card("claude-code", "skills", "claude-code-import-heading", { idSection: "connections", keywords: ["claude code", "claude code setup", "import", "copy", "bring", "sync"], advanced: true }),
];

// ---- Memory (L2) ----
const MEMORY: SettingsCard[] = [
  card("overview", "memory", "memory-heading", { keywords: ["memory", "learning", "learned", "remember", "switch"] }),
  card("notes", "memory", "memory-notes-heading", { keywords: ["saved notes", "notes", "forget a note", "forget", "keep", "don't keep", "waiting", "approve", "decline", "what it remembers"] }),
  card("browser", "memory", "memory-browser-heading", { keywords: ["search records", "find a memory", "forget", "delete", "review", "waiting", "inspect", "filters", "important", "recent", "facts", "notes", "what it knows", "history", "smart search", "erase", "wipe", "remove", "conflicts", "paging", "next page", "previous page"] }),
  card("how-it-learns", "memory", "memory-how-heading", { keywords: ["learn as we talk", "review before using", "learn from chats", "learn from channels", "facts", "procedures"] }),
  card("bots", "memory", "memory-bots-heading", { keywords: ["bots", "pause", "each bot", "paused"] }),
  card("learned", "memory", "memory-learned-heading", { keywords: ["what it learned", "keep", "undo", "history", "skipped", "try again"] }),
  card("people", "memory", "memory-people-heading", { keywords: ["people", "humans", "who is who", "link"] }),
  card("import", "memory", "memory-import-heading", { keywords: ["import", "notes", "notebook", "memory.md", "bring in"] }),
  card("mode", "memory", "memory-mode-heading", { keywords: ["memory mode", "capture only", "paused", "off", "learn facts", "how you like things done", "procedures"], advanced: true }),
  card("connection", "memory", "memory-connection-heading", { keywords: ["learning connection", "flux fast", "connection", "extractor"], advanced: true }),
  card("audience", "memory", "memory-audience-heading", { keywords: ["audience", "audience access", "folder memory", "share"], advanced: true }),
  card("procedures", "memory", "memory-procedures-heading", { keywords: ["procedure reviews", "procedures", "evaluation", "test run", "improvements"], advanced: true }),
  card("reindex", "memory", "memory-reindex-heading", { keywords: ["rebuild search index", "reindex", "rebuild", "search index", "smart search", "search is missing", "indexing", "embeddings"], advanced: true }),
  card("health", "memory", "memory-health-heading", { keywords: ["health", "smart search", "index", "indexed", "backlog", "queued", "storage", "reclaim", "exclude", "excluded conversations", "policy history"], advanced: true }),
];

// ---- Models & engines (L4) ----
const MODELS: SettingsCard[] = [
  card("flux", "models", "flux-router-heading", { keywords: ["flux router", "flux", "router", "models & engines", "monthly limit", "i have a key", "monatslimit", "ich habe einen schlüssel"] }),
  card("signin", "subscriptions", "signin-heading", { keywords: ["subscriptions", "sign in", "chatgpt", "claude", "grok", "plan", "accounts"] }),
  card("bots", "whoPays", "who-pays-heading", { keywords: ["who pays", "payer", "account", "per bot", "new bot payer", "new bot account", "a new bot is paid by", "konto für neue bots"] }),
  card("providers", "providers", "models-heading", { idSection: "models", keywords: ["model", "models", "providers", "keys", "api key", "catalog", "flux", "pricing", "openai", "anthropic", "gemini", "google", "local models", "secret", "ai", "provider key"] }),
  card("engines", "engines", "engines-heading", { idSection: "models", keywords: ["models", "claude", "grok", "providers", "cli", "flux", "flux router", "router", "opencode", "keys", "accounts", "engines", "ai"] }),
  card("paste-keys", "providers", "paste-any-keys", { idSection: "models", keywords: ["paste", "paste keys", "env", "add keys", "add a key", "replace keys", "api key", "secret"] }),
  card("existing-keys", "providers", "existing-keys-heading", { idSection: "models", keywords: ["existing keys", "default keys", "opencode", "default connections"] }),
  card("catalogs", "engines", "model-catalogs-heading", { idSection: "models", keywords: ["model catalogs", "catalog", "model list", "search models", "context", "chat models"], advanced: true }),
  card("local-servers", "localModels", "local-models-heading", { idSection: "models", keywords: ["local model servers", "local models", "local servers", "ollama", "llama", "lm studio", "model server", "vllm", "offline", "on this computer", "local ai"] }),
  card("claude-accounts", "subscriptions", "claude-accounts-heading", { idSection: "models", keywords: ["claude accounts", "several claude accounts", "second account", "config directory", "work account"], advanced: true }),
  // Moved here from How every bot behaves (1.0.19 page 6); the id stays botDefaults.new-bot-effort.
  card("new-bot-effort", "whoPays", "new-bot-effort-heading", { idSection: "botDefaults", keywords: ["new bots", "effort", "default", "defaults"], advanced: true }),
  card("command-lines", "engines", "engine-command-lines-heading", { idSection: "models", keywords: ["command line", "set cli", "cli", "binary", "path", "reset", "wrapper"], advanced: true }),
];

// ---- Tools (L4) ----
const TOOLS: SettingsCard[] = [
  card("search", "tools", "search-settings-heading", { idSection: "webSearch", keywords: ["search", "web search", "web", "internet", "tavily", "exa", "brave", "look up", "lookup", "google"] }),
  card("images", "tools", "image-settings-heading", { idSection: "webSearch", keywords: ["images", "image", "picture", "pictures", "photo", "photos", "gpt image", "image generation", "generate", "draw", "reference", "references", "reference packs", "packs", "prompt blocks", "blocks", "library"] }),
  card("voice", "tools", "voice-settings-heading", { idSection: "webSearch", keywords: ["voice", "transcription", "transcribe", "assemblyai", "voice notes", "speech", "dictation", "narration", "dictate", "speak", "talk"] }),
  card("provider-keys", "tools", "search-keys-heading", { idSection: "webSearch", keywords: ["search keys", "provider keys", "tavily", "exa", "firecrawl", "api key", "web search key"], advanced: true }),
  card("daily-check", "tools", "image-daily-check-heading", { idSection: "webSearch", keywords: ["daily check", "image check", "daily image check", "probe", "test image model"], advanced: true }),
  // A transcription key saved by an older version (Sean 11-06): Advanced, rendered only while it is in use with no engine
  // that transcribes, and never a search result (OWN_TRANSCRIPTION_KEY_ANCHOR in settings-search).
  card("voice-key", "tools", "voice-key-heading", { idSection: "webSearch", keywords: ["own transcription key"], advanced: true }),
];

// ---- Connected apps and Messaging apps (L1) ----
const REACH: SettingsCard[] = [
  card("apps", "connections", "connections-heading", { keywords: ["connected apps", "apps", "connections", "integrations", "gmail", "notion", "keys", "api"] }),
  card("bot-email", "connections", "bot-email-heading", { keywords: ["bot email", "email", "mail", "inbox", "address", "agentmail", "send email", "flux"] }),
  card("mcp", "mcp", "mcp-servers-heading", { idSection: "connections", keywords: ["mcp", "mcp servers", "servers", "connected tools details"] }),
  card("manual", "mcp", "mcp-manual-heading", { keywords: ["mcp command", "mcp arguments", "mcp environment", "key header"], advanced: true }),
  card("telegram", "messaging", "telegram-settings-title", { idSection: "channels", keywords: ["telegram", "bot token", "botfather", "pair", "messaging", "channels"] }),
  card("slack", "messaging", "slack-settings-title", { idSection: "channels", keywords: ["slack", "bot token", "app token", "app keys", "messaging", "channels"] }),
  card("discord", "messaging", "discord-settings-title", { idSection: "channels", keywords: ["discord", "messaging", "channels"] }),
  card("whatsapp", "messaging", "whatsapp-settings-title", { idSection: "channels", keywords: ["whatsapp", "messaging", "channels"] }),
  ...(signalSettingsEnabled ? [card("signal", "messaging", "signal-settings-title", { idSection: "channels", keywords: ["signal", "Note to Self", "connect phone messages", "messaging", "channels"] })] : []),
  card("slack-setup", "messaging", "slack-app-setup-heading", { idSection: "channels", keywords: ["slack", "private app", "socket mode", "tokens"], advanced: true }),
  card("discord-setup", "messaging", "discord-app-setup-heading", { idSection: "channels", keywords: ["discord", "private app", "application"], advanced: true }),
  card("allow-lists", "messaging", "whatsapp-allow-heading", { idSection: "channels", keywords: ["allow list", "allowed", "who can message", "contacts", "whatsapp"], advanced: true }),
  card("whatsapp-groups", "messaging", "whatsapp-groups-heading", { idSection: "channels", keywords: ["groups", "whatsapp groups", "group chats"], advanced: true }),
];

// ---- Phone and other devices, and Computer & browser (L4; the shell gave the computer cards a page of their own, ids kept) ----
const DEVICES: SettingsCard[] = [
  card("browser", "browser", "browser-settings-heading", { idSection: "companion", keywords: ["built-in browser", "browser", "browser switch", "browser access", "computer and browser"] }),
  card("pairing", "companion", "companion-heading", { keywords: ["companion", "phone", "phone and other devices", "pair", "mobile", "devices", "tablet", "laptop", "browser", "webui", "qr", "code", "tailscale", "remote access", "iphone", "android", "phone pairing"] }),
  card("extension", "browser", "browser-extension-heading", { keywords: ["murage for chrome", "chrome extension", "add chrome", "connect browser", "remove browser helper"] }),
  card("bot-options", "browser", "browser-bot-options-heading", { keywords: ["which browser", "my chrome", "your chrome", "ask each step", "ask once per task", "approved sites", "browser activity", "share a tab", "browser choice"] }),
  card("profiles", "browser", "browser-profiles-heading", { keywords: ["browser profiles", "browser sessions", "profile names", "sign-in"], advanced: true }),
  card("external", "browser", "browser-external-heading", { keywords: ["browser access for other agents", "external browser tools", "pair a program", "browser mcp"], advanced: true }),
  card("pairing", "remote", "remote-pairing-heading", { keywords: ["laptop", "other computer", "pair browser", "six numbers", "sign-in code", "remote access", "paired devices"] }),
  card("permissions", "computer", "computer-permissions-heading", { keywords: ["screen recording", "accessibility", "windows", "linux", "control this computer"] }),
  card("stop", "computer", "computer-stop-heading", { keywords: ["stop", "stop using this computer", "emergency stop", "screen", "keyboard", "mouse"] }),
  card("default", "computer", "default-computer-heading", { keywords: ["default computer", "new bot", "where bots work", "hosted desktops"] }),
  card("folders", "computer", "computer-folders-heading", { keywords: ["folders", "trusted folder", "saved folder decisions"], advanced: true }),
  card("script-access", "computer", "script-access-heading", { idSection: "companion", keywords: ["script access", "scripts", "script"], advanced: true }),
  card("vps", "computer", "vps-heading", { idSection: "companion", keywords: ["vps", "remote computer", "server", "ssh", "box", "cloud computer", "remote"], advanced: true }),
  card("computer", "computer", "computer-settings-heading", { idSection: "companion", keywords: ["computer", "vm", "virtual", "desktop", "local vm", "vps", "server", "ssh", "box", "cloud computer", "folders", "trusted folders", "sandbox"] }),
];

// ---- Backups (L5) ----
const BACKUPS: SettingsCard[] = [
  card("backups", "backups", "backups-heading", { keywords: ["backup", "back up", "restore", "recovery", "schedule", "s3", "off-site", "remote", "restic", "age", "key", "recovery key", "age key", "encryption key", "export"] }),
  card("storage", "backups", "storage-heading", { keywords: ["storage", "disk", "disk space", "free space", "space", "attachments", "full", "out of space"] }),
];

// ---- Usage (L6) ----
const USAGE: SettingsCard[] = [
  // Replies and tokens per bot, no money: "spend" and "cost" belong to the card that shows the amount (G9 gap check H5).
  card("by-bot", "usage", "usage-heading", { keywords: ["usage", "tokens", "replies", "by bot", "export"], surface: "any" }),
  card("learning", "usage", "usage-learning-heading", { keywords: ["learning", "memory learning", "limit", "learning limit", "monthly limit", "tokens read", "tokens written"] }),
  // Moved from Memory (SETTINGS-LOCKED-1019.md 3.16, "Monthly learning limit"): it keeps its id, its address and its anchor.
  card("limit", "usage", "memory-limit-heading", { keywords: ["monthly limit", "learning limit", "ceiling", "tokens", "usage", "spend", "flux balance"], advanced: true, idSection: "memory" }),
  card("spend-limit", "usage", "spend-limit-heading", { keywords: ["warn me when a limit is close", "limit warnings", "warnen wenn ein limit nah ist", "spending notice", "monthly spend", "monthly amount", "flux chat spend", "budget", "heads up", "dollars", "usd", "spend", "spent", "what have i spent", "how much have i spent", "cost", "billing", "money", "bill"], surface: "any" }),
  card("by-routine", "usage", "usage-by-routine-heading", { keywords: ["by routine", "routines", "routine usage", "routine tokens", "routine replies"], surface: "any" }),
  card("account", "usage", "plan-usage-heading", { keywords: ["account usage", "plan usage", "plan", "window", "reset", "subscription", "claude usage", "codex usage"], surface: "any" }),
];

// ---- About & updates (L4 owns the page; L1 seeds) ----
const ABOUT: SettingsCard[] = [
  // Version and updates is one card (SETTINGS-LOCKED-1019.md 3.17): it holds what used to be Updates and Previous version.
  card("version", "about", "about-version-heading", { keywords: ["about & updates", "copy version", "version", "app version", "about", "help", "updates", "update", "previous version", "go back", "downgrade", "older version", "reinstall", "roll back"], surface: "any" }),
  card("whats-new", "about", "whats-new-heading", { keywords: ["what's new", "whats new", "release notes"], surface: "any" }),
  card("diagnostics", "about", "diagnostics-heading", { keywords: ["diagnostics", "logs", "support"], surface: "any", advanced: true }),
  card("setup", "about", "setup-heading", { keywords: ["setup", "first run", "get set up", "walkthrough"] }),
  card("shortcuts", "about", "shortcuts-heading", { keywords: ["keyboard", "shortcuts"], surface: "any" }),
  card("news", "about", "news-heading", { keywords: ["news", "newsletter", "setup guide", "release emails", "new releases", "subscribe", "email me", "announcements", "notices"] }),
  card("health", "repair", "health-heading", { idSection: "about", keywords: ["health", "status", "problems", "issues", "is it working", "checks", "sentinel", "recovered"], surface: "any" }),
];

export const SETTINGS_CARDS: readonly SettingsCard[] = [
  ...GENERAL, ...CALLS, ...BOT_DEFAULTS, ...SKILLS, ...MEMORY, ...MODELS, ...TOOLS, ...REACH, ...DEVICES, ...BACKUPS, ...USAGE, ...ABOUT,
];

/** Anchors of rows that now sit inside a merged card (About: Updates and Previous version inside Version and updates,
 *  Announcements inside News from us). A stub reads the merged card; an opener keeps the inner row's anchor. */
export const MERGED_CARD_ANCHORS: Readonly<Record<string, string>> = {
  "flux-router-key": "flux-router-heading",
  "external-browser-title": "browser-external-heading",
  "updates-heading": "about-version-heading",
  "previous-version-heading": "about-version-heading",
  "announcements-heading": "news-heading",
  // Phone and other devices is one card; these are its rows people look for by name.
  "phone-secure-link": "companion-heading",
  "phone-wifi-pairing": "companion-heading",
  "phone-keep-awake": "companion-heading",
  "phone-tools-heading": "companion-heading",
};

/** Published card addresses whose controls now live inside another card. */
export const SETTINGS_CARD_ALIASES: Readonly<Record<string, string>> = {
  "about.updates": "updates-heading",
  "about.previous-version": "previous-version-heading",
  "about.announcements": "announcements-heading",
  "companion.secure-link": "phone-secure-link",
  "companion.wifi-pairing": "phone-wifi-pairing",
  "companion.keep-awake": "phone-keep-awake",
  "companion.phone-tools": "phone-tools-heading",
};

/** What a person might type for a row inside a card, beside its id's own words: matched, never shown. `advanced`: a row behind
 *  a fold, so it comes after the cards in view ("tool" still leads with Show tool calls). */
export const MERGED_ROW_WORDS: Readonly<Record<string, { keywords: readonly string[]; advanced?: boolean }>> = {
  "companion.secure-link": { keywords: ["phone app", "remote access", "allow remote access", "tailscale", "https", "away from home"] },
  "companion.wifi-pairing": { keywords: ["wifi", "wi-fi", "same wifi", "same network", "local network", "home network", "pair on wifi"] },
  "companion.keep-awake": { keywords: ["sleep", "lid", "stay on", "computer asleep", "awake while bots work", "while bots work", "battery"] },
  "companion.phone-tools": { advanced: true, keywords: ["share and ask", "new on your phone", "preview"] },
};

const LEGACY_BROWSER_CARD_IDS: Readonly<Record<string, string>> = {
  "computer.browser": "browser-settings-heading",
  "browser.browser": "browser-settings-heading",
  "computer.browser-profiles": "browser-profiles-heading",
  "computer.browser-external": "browser-external-heading",
};

/** Resolve a card id or DOM anchor, retaining the inner row and its owning card's visibility rules. */
export function resolveSettingsCard(idOrAnchor: string): SettingsCard | undefined {
  const direct = SETTINGS_CARDS.find((card) => card.id === idOrAnchor || card.anchor === idOrAnchor);
  if (direct) return direct;
  const anchor = Object.hasOwn(SETTINGS_CARD_ALIASES, idOrAnchor) ? SETTINGS_CARD_ALIASES[idOrAnchor]
    : Object.hasOwn(LEGACY_BROWSER_CARD_IDS, idOrAnchor) ? LEGACY_BROWSER_CARD_IDS[idOrAnchor] : idOrAnchor;
  const parent = Object.hasOwn(MERGED_CARD_ANCHORS, anchor) ? MERGED_CARD_ANCHORS[anchor] : anchor;
  const card = SETTINGS_CARDS.find((entry) => entry.anchor === parent);
  return card ? { ...card, anchor } : undefined;
}

/** Anchors a card owes the DOM that the lane owning that page has not rendered yet. Each lane deletes its entries as
 *  it renders the ids; L7's gate asserts the map is empty. (A search "Open" on one of these lands on its page.) */
export const ANCHORS_OWED: Readonly<Record<string, string>> = {};

/** Cards whose name already lives with the card's own copy (SETTINGS-UX-1011 S2), read from there so the two never drift. */
const CARD_NAMES: Readonly<Record<string, () => string>> = {
  "computer.permissions": () => t("settings.computer.this" as LocaleKey),
  "computer.stop": () => t("settings.computer.stop" as LocaleKey),
  "computer.default": () => t("settings.computer.defaultTitle" as LocaleKey),
  "computer.folders": () => t("settings.computer.folders" as LocaleKey),
  "browser.extension": () => t("settings.chrome.name" as LocaleKey),
  "browser.bot-options": () => t("settings.chrome.botTitle" as LocaleKey),
  "browser.profiles": () => t("browser.BrowserChoice.11"),
  "browser.external": () => t("settings.chrome.external" as LocaleKey),
  "remote.pairing": () => t("settings.devices.laptop.title" as LocaleKey),
  "models.local-servers": () => t("settings.ai.servers"),
  "models.flux": () => t("settings.ai.models"),
  "subscriptions.signin": () => t("settings.ai.subscriptions"),
  "whoPays.bots": () => t("settings.ai.whoPays"),
  "botDefaults.file-display": () => t("fileDisplay.title"),
  "memory.browser": () => t("memorySettings.openMemory"),
  "channels.signal": () => "Signal",
  "mcp.manual": () => t("settings.l1.mcp.title"),
  "connections.bot-email": () => EMAIL_OWNER_COPY.sectionTitle,
  // The screen's own words load with it (src/locales/lazy/phone-calls); search names the card in English, as Bot email does.
  "connections.phone-calls": () => "Phone calls",
  "general.tips": () => t("ux.helpers.tips"),
  "general.send-key": () => t("settings.sendKey.title"),
  "usage.spend-limit": () => t("ux.l2c.usage.title"),
  "usage.by-routine": () => t("settings.l6.usage.byRoutine"),
  "usage.account": () => t("settings.l6.usage.plan.title"),
  "about.news": () => NEWS_COPY.title,
  "about.health": () => HEALTH_COPY.title,
};

/** The name people type for a card whose plain label does not say it: "Connected tools details" is what "mcp" means.
 *  Typed whole it ranks as the label does, so that card leads its own name even from under Advanced. Also in the card's
 *  `keywords`. Matched, never shown; under `keywords` for the same reason as the registry's. */
const CARD_NAME_WORDS: Readonly<Record<string, { keywords: readonly string[] }>> = {
  "connections.mcp": { keywords: ["mcp"] },
  "models.providers": { keywords: ["model"] },
  // A bot's Model row is its engine (MURAGE-UX-BAR: "engine" stays the plain word): "rex engine" opens it, not the
  // "When this engine is at its limit" row below it.
  "bot.model.model": { keywords: ["engine"] },
  // Approvals is whether a bot asks: "stop asking me" (the bar's own example) opens it, not "Ask before contacting peers".
  "bot.permissions.level": { keywords: ["ask", "no limits"] },
};

export const cardNameWords = (id: string): readonly string[] => CARD_NAME_WORDS[id]?.keywords ?? [];

/** What a card is called in search results and the palette. */
export function cardLabel(card: Pick<SettingsCard, "id">): string {
  const named = CARD_NAMES[card.id];
  if (named) return named();
  return t(`settings.l1.card.${card.id}` as LocaleKey);
}
