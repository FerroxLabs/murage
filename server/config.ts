// Config + data dirs. One file, ~/.murage/config.json, env fallbacks:
//   { "xai": {"key":"xai-…"}, "composio": {"apiKey":"ak_…"}, "box": {"token":"…"},
//     "instances": { "<instanceId>": {"driver":"grok", …} } }
import { limitWarningState, type LimitWarningState } from "./limit-warnings.ts";
import { fluxDesktopSigninOn } from "../shared/flux-desktop-signin-default.mjs";
import { randomUUID } from "node:crypto";
import { readFileSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { FILE_DISPLAYS, type FileDisplay } from "../shared/file-display.ts";

import { bundledFuigoPath, isAppImageFuigo } from "./env-path.ts";
import { writeFileAtomic } from "./atomic.ts";
import { createPrivateWindowsDirectories } from './windows-private-directory.ts';
import { isCloudHome } from "./cloud-home/role.ts";
import { assertNoCloudPlaintext, withCloudCredentials, syncCloudCredentialMemory } from "./cloud-home/credentials.ts";
import { DEFAULT_INSTANCES } from "./default-instances.ts";
import { isCloudHiddenEngine } from "./cloud-home/runnable-engines.ts";
import { EFFORT_LEVELS, type EffortLevel, type InstanceConfig, type InstanceConfigMap } from "./contracts.ts";
import { isRemoteMcpServer, mcpPendingKeys, parseAnyStoredMcpServer, parseStoredMcpServer } from "./mcp-registry.ts";
import { mcpEnvHeld, resolveHeldEnv } from "./mcp-secrets.ts";
import { parseJson, schemaIssue, type JsonObject, type JsonValue } from "./schema.ts";
import { dataDirLeasePaths } from "./data-dir-lease.ts";
import { installDataDirGuard } from "./data-dir-guard.ts";
import { installNoFollowRmSync } from "./link-removal.ts";
import { migrateLegacyDataDirectory } from "../electron/data-dir-migration.mjs";
import { tightenOwnedDirectory } from "../electron/private-directory.mjs";
import { keyIssuer } from "../electron/provider-connections.mjs";
import { readPersistedJson, PersistedStateRecoveryError } from "./persisted-state.ts";
import { notificationPreferencesSchema, type NotificationPreferences } from "../shared/notification-preferences.ts";
import { isNetlifyMcpUrl, NETLIFY_TOKEN_ENTRY } from "../shared/published-sites.ts";
import { FLUX_CLAUDE_DEFAULTS, FLUX_CONTEXT_FLOOR } from "./flux-routing.ts";
import { isFluxUrl, setFluxMemoryConfig } from "./flux-memory-headers.ts";
import { setFluxExternalMemory } from "./flux-memory-envelope.ts";
import { credentialEnv } from "./workspace-secrets.ts";

const optionalText = z.string().optional();
const SSH_ALIAS = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
const LEGACY_BROWSER_PROFILE_ID = /^[A-Za-z0-9_-]{1,40}$/;
const BROWSER_PROFILE_ID = /^[a-z0-9_-]{1,40}$/;

// rooms.turnTimeoutMinutes is a room reply's SILENCE limit: minutes without a
// single event before the turn is stopped (0.1.61). Before 0.1.61 it was an
// absolute ceiling on the whole turn (default 5, from 1), which stopped long
// work while it was still streaming. A short value was chosen under that old
// meaning, so a saved value under the minimum still loads (the whole config
// file is refused on a schema error) and is raised to it on read; a new save
// must be at least the minimum. The minimum and default stay at 20 minutes;
// the direct turns' no-activity limit (TURN_STALL_MS in index.ts) is one hour
// since 1.0.12. A room keeps its own, shorter setting, because a room runs one
// turn at a time; only while an engine tool is open is its limit at least an
// hour (ROOM_OPEN_TOOL_MINUTES, room-turn-timeout.ts).
export const DEFAULT_ROOM_TURN_TIMEOUT_MINUTES = 20;
export const MIN_ROOM_TURN_TIMEOUT_MINUTES = 20;
export const MAX_ROOM_TURN_TIMEOUT_MINUTES = 1_440;
const LEGACY_MIN_ROOM_TURN_TIMEOUT_MINUTES = 1;
/** Where a new bot's computer starts (config computer.defaultForNewBots). "this" is this computer. */
export const DEFAULT_COMPUTER_CHOICES = ["off", "this", "vm", "cloud"] as const;
export type DefaultComputerChoice = (typeof DEFAULT_COMPUTER_CHOICES)[number];
export const DEFAULT_COMPUTER_FOR_NEW_BOTS: DefaultComputerChoice = "this";
export const DEFAULT_LOCAL_VM_MODE = "shared" as const;
export const DEFAULT_LOCAL_VM_MAX_INSTANCES = 2;
export const MIN_LOCAL_VM_MAX_INSTANCES = 1;
export const MAX_LOCAL_VM_MAX_INSTANCES = 8;

export function isValidSshAlias(value: unknown): value is string {
  return typeof value === "string" && SSH_ALIAS.test(value);
}

/** Keep the persisted VPS shape deliberately smaller than an SSH connection. */
export function normalizeVpsConfig(raw: unknown): { sshAlias?: string } {
  if (raw === undefined || raw === null) return {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("vps must be an object containing an SSH config alias");
  }
  const alias = (raw as Record<string, unknown>).sshAlias;
  if (alias === undefined || alias === "") return {};
  if (!isValidSshAlias(alias)) {
    throw new Error("vps.sshAlias must be a simple SSH config alias (letters, numbers, dot, dash, or underscore)");
  }
  return { sshAlias: alias };
}

const vpsConfigSchema = z.object({
  sshAlias: z.string().refine((value) => value === "" || isValidSshAlias(value), {
    message: "must be a simple SSH config alias",
  }).optional(),
});
const roomConfigSchema = z.object({
  turnTimeoutMinutes: z
    .number()
    .int()
    .min(MIN_ROOM_TURN_TIMEOUT_MINUTES)
    .max(MAX_ROOM_TURN_TIMEOUT_MINUTES),
});
/** What an older config.json may hold: the pre-0.1.61 ceiling allowed 1. */
const storedRoomConfigSchema = z.object({
  turnTimeoutMinutes: z
    .number()
    .int()
    .min(LEGACY_MIN_ROOM_TURN_TIMEOUT_MINUTES)
    .max(MAX_ROOM_TURN_TIMEOUT_MINUTES),
});
const localVmConfigSchema = z.object({
  mode: z.enum(["shared", "per-bot"]).optional(),
  maxInstances: z
    .number()
    .int()
    .min(MIN_LOCAL_VM_MAX_INSTANCES)
    .max(MAX_LOCAL_VM_MAX_INSTANCES)
    .optional(),
});
/** A named, shareable browser session ("Work", "Client A"). */
const browserProfileSchema = z.object({
  // "guest" is the throwaway session's reserved id, never a saved profile
  // Lowercase is part of the storage contract: durable Chromium partition
  // directories would otherwise collide on case-insensitive filesystems.
  id: z.string().regex(BROWSER_PROFILE_ID).refine((id) => id !== "guest", "guest is reserved"),
  name: z.string().trim().min(1).max(40),
}).strict();
// #567 accepted mixed-case and duplicate ids. This schema exists only at the
// persisted-data boundary so an existing config can be read and migrated;
// API patches and save inputs continue to use browserProfileSchema above.
const legacyBrowserProfileSchema = z.object({
  id: z.string().regex(LEGACY_BROWSER_PROFILE_ID).refine((id) => id !== "guest", "guest is reserved"),
  name: z.string().trim().min(1).max(40),
  /** Durable partition identity. Config PATCH callers cannot choose or redirect it. */
  partitionId: z.string().regex(LEGACY_BROWSER_PROFILE_ID).refine((id) => id !== "guest", "guest is reserved").optional(),
}).strict();

interface StoredBrowserProfileMigration {
  profiles: BrowserProfile[];
  /** Exact legacy id to its first canonical entry. Duplicate legacy ids are
   * inherently ambiguous, so bots deterministically retain the first one. */
  aliases: ReadonlyMap<string, string>;
}

function suffixedBrowserProfileId(base: string, unavailable: ReadonlySet<string>): string {
  for (let suffix = 2; ; suffix += 1) {
    const ending = `-${suffix}`;
    const candidate = `${base.slice(0, 40 - ending.length)}${ending}`;
    if (candidate !== "guest" && !unavailable.has(candidate)) return candidate;
  }
}

function migrateStoredBrowserProfiles(
  profiles: Array<z.output<typeof legacyBrowserProfileSchema>>,
): StoredBrowserProfileMigration {
  const requestedPartitions = profiles.map((profile) => profile.partitionId ?? profile.id);
  const rawBases = profiles.map((profile) => profile.id.toLowerCase());

  // Canonical logical ids must be stable even if bots.json is migrated before
  // config.json is rewritten. Give an exact lowercase spelling first claim on
  // its id, then the first case variant. Generated ids avoid every legacy base
  // and partition spelling, so applying the same legacy alias map again cannot
  // reinterpret a previously migrated bot reference.
  const canonicalIds: Array<string | undefined> = Array(profiles.length).fill(undefined);
  const used = new Set<string>();
  const baseOwner = new Map<string, number>();
  rawBases.forEach((base, index) => {
    if (base === "guest") return;
    const current = baseOwner.get(base);
    if (current === undefined || (profiles[index]!.id === base && profiles[current]!.id !== base)) {
      baseOwner.set(base, index);
    }
  });
  for (const [base, index] of baseOwner) {
    canonicalIds[index] = base;
    used.add(base);
  }
  const reserved = new Set([
    "guest",
    ...rawBases,
    ...requestedPartitions.map((partitionId) => partitionId.toLowerCase()),
  ]);
  rawBases.forEach((base, index) => {
    if (canonicalIds[index] !== undefined) return;
    const id = suffixedBrowserProfileId(base, new Set([...reserved, ...used]));
    canonicalIds[index] = id;
    used.add(id);
  });

  // Chromium partition directories collide by case on Windows and default
  // macOS volumes. Pick one safe owner for every case-folded identity. Prefer
  // the profile whose canonical id matches that partition; every loser gets a
  // new partition named after its collision-safe logical id.
  const partitionWinner = new Map<string, number>();
  requestedPartitions.forEach((partitionId, index) => {
    const folded = partitionId.toLowerCase();
    const current = partitionWinner.get(folded);
    if (current === undefined) {
      partitionWinner.set(folded, index);
      return;
    }
    const score = (candidate: number) => canonicalIds[candidate] === folded ? 1 : 0;
    if (score(index) > score(current)) partitionWinner.set(folded, index);
  });

  let effectivePartitions = requestedPartitions.map((partitionId, index) =>
    partitionWinner.get(partitionId.toLowerCase()) === index ? partitionId : canonicalIds[index]!,
  );

  // An earlier implementation could produce a cycle such as
  // `foo-2 -> partition foo-2-2` and `foo-2-2 -> partition FOO-2`. The
  // partitions are distinct today, but deleting and re-adding either id would
  // join the other account. Move the *logical id owner* to a fresh id while
  // retaining both exact durable partitions. Fresh ids avoid every raw id, so
  // the old->new bot aliases below remain fixed points across repeated starts.
  const conflictingIdOwners = new Set<number>();
  canonicalIds.forEach((id, owner) => {
    effectivePartitions.forEach((partitionId, partitionOwner) => {
      if (partitionOwner !== owner && partitionId.toLowerCase() === id) conflictingIdOwners.add(owner);
    });
  });
  const unavailable = new Set([...reserved, ...used]);
  for (const owner of conflictingIdOwners) {
    const id = suffixedBrowserProfileId(rawBases[owner]!, unavailable);
    canonicalIds[owner] = id;
    unavailable.add(id);
  }
  if (conflictingIdOwners.size > 0) {
    effectivePartitions = requestedPartitions.map((partitionId, index) =>
      partitionWinner.get(partitionId.toLowerCase()) === index ? partitionId : canonicalIds[index]!,
    );
  }

  const aliases = new Map<string, string>();
  const canonical: BrowserProfile[] = profiles.map((profile, index) => {
    const id = canonicalIds[index]!;
    const partitionId = effectivePartitions[index]!;
    const migrated: BrowserProfile = { id, name: profile.name };
    if (partitionId !== id) migrated.partitionId = partitionId;
    // Exact duplicates are inherently ambiguous. Preserve the first mapping;
    // later duplicate records get isolated ids but existing bot references
    // cannot be distinguished from the first record.
    if (!aliases.has(profile.id)) aliases.set(profile.id, id);
    return migrated;
  });
  return { profiles: canonical, aliases };
}

const legacyBrowserProfilesSchema = z.array(legacyBrowserProfileSchema).max(20);
const storedBrowserProfilesSchema = legacyBrowserProfilesSchema.transform(
  (profiles) => migrateStoredBrowserProfiles(profiles).profiles,
);
const browserProfilesSchema = z.array(browserProfileSchema).max(20).superRefine((profiles, ctx) => {
  const seen = new Set<string>();
  profiles.forEach((profile, index) => {
    if (!seen.has(profile.id)) {
      seen.add(profile.id);
      return;
    }
    ctx.addIssue({
      code: "custom",
      path: [index, "id"],
      message: `browser profile id ${profile.id} is duplicated`,
    });
  });
});
const featureConfigSchema = z.object({
  botsSharedAcrossTeams: z.boolean().optional(),
  /** 1.0.9 phone tools. Off unless explicitly true; also needs a desktop host and the launch proof (server/phones/offered.ts). */
  phoneTools: z.boolean().optional(),
  /** WARM W1 D1 flag `warm.s2r`: mounted Claude S2-R + Codex reuse. On unless explicitly false (Windows: explicit true only, D55; server/drivers/warm-s2r-flag.ts). */
  warmS2r: z.boolean().optional(),
  /** Prompt-scoped ACP reuse. Defaults to on for Fuigo on desktop (server/drivers/warm-acp-reuse-flag.ts). */
  warmAcpReuse: z.boolean().optional(),
  /** 1.0.9 share and ask. Its own flag, independent of phoneTools; same host conditions (server/phones/offered.ts shareAskOffered). */
  phoneShareAsk: z.boolean().optional(),
  /** Unset: on when a Flux key is present (index.ts learningDefaultOn); an explicit false keeps the activation hold. */
  learningDefaultOn: z.boolean().optional(),
  projectsLead: z.boolean().optional(),
  projectsGoals: z.boolean().optional(),
  projectsBudgets: z.boolean().optional(),
  projectsWorkProfile: z.boolean().optional(),
  projectsBoard: z.boolean().optional(),
  projectsDigest: z.boolean().optional(),
  /** Desktop workflow recorder. On unless explicitly disabled. */
  skillRecorder: z.boolean().optional(),
  /** Desktop "Sign in with Flux" button. Off until Flux's server side is live. */
  fluxDesktopSignin: z.boolean().optional(),
  /** Show each tool run in the transcript. Off unless explicitly enabled. */
  showToolCalls: z.boolean().optional(),
  fileDisplay: z.enum(FILE_DISPLAYS).optional(),
  /** Cloud home only: let bots use a hosted computer (box). Off unless the
   * owner turns it on; turns reach it only through the home's box relay. */
  cloudBoxComputers: z.boolean().optional(),
  /** Built-in browser. On unless explicitly disabled; each bot
   * also has its own switch. */
  browser: z.boolean().optional(),
  /** Rollback switch (plan 8.1): connected apps show Featured and search
   * only, without the paged "All apps" list. */
  catalogFeaturedOnly: z.boolean().optional(),
  /** Turn-engine kill switches (server/turn-engine-flags.ts). Absent = on. */
  roomsThreadAdmission: z.boolean().optional(),
  roomsQueue: z.boolean().optional(),
  roomsMentionChain: z.boolean().optional(),
  projectsAutonomy: z.boolean().optional(),
  projectsAutoWake: z.boolean().optional(),
  projectsParallelCards: z.boolean().optional(),
  // 1.0.26 P01bs (Sean :33223): several threads at once is on for everyone with no switch, so a stored
  // projectsConcurrentThreads (an older 1.0.26 build's setting) is not a key here and is dropped on load and on PATCH
});
const instanceConfigSchema = z.object({
  driver: z.string().min(1),
  displayName: optionalText,
  accentColor: optionalText,
  environment: z.record(z.string(), z.string()).optional(),
  enabled: z.boolean().optional(),
  hidden: z.boolean().optional(),
  config: z.json().optional(),
});
const instanceConfigMapSchema = z.record(z.string(), instanceConfigSchema);
const appConfigSchema = z.object({
  automationsPaused: z.boolean().optional(),
  /** The No limits terms this install accepted (full-access.ts). One door, on the desktop proof: no generic config route. */
  noLimitsTermsVersion: z.number().int().nonnegative().optional(),
  imagePriceSeen: z.string().max(180).optional(),
  /** F33: the one Full access notice of a fresh install (automatic-default.ts). Written only at the fresh-install seed and by
   *  its own desktop door; an upgraded install never has it, so it never sees the notice. */
  automaticNotice: z.enum(["pending", "acknowledged"]).optional(),
  modelProviders: z.object({ bank: z.string().max(200000).optional() }).strict().optional(),
  telegram: z.object({ botToken: z.string().max(256).optional(), targetBotId: z.string().max(160).optional() }).strict().optional(),
  slack: z.object({ appToken: z.string().max(512).optional(), botToken: z.string().max(512).optional(),
    teamId: z.string().regex(/^[A-Z][A-Z0-9]{1,79}$/).optional(), appId: z.string().regex(/^[A-Z][A-Z0-9]{1,79}$/).optional(),
    ownerUserId: z.string().regex(/^[A-Z][A-Z0-9]{1,79}$/).optional(), targetBotId: z.string().max(180).optional() }).strict().optional(),
  discord: z.object({ botToken: z.string().max(512).optional(), applicationId: z.string().regex(/^[1-9][0-9]{0,19}$/).optional(),
    ownerUserId: z.string().regex(/^[1-9][0-9]{0,19}$/).optional(), targetBotId: z.string().max(180).optional() }).strict().optional(),
  // WhatsApp (design 7.4). Nothing here is secret: the allowlist and group list are shown in Settings. The auth key
  // never has a config home (it lives in the desktop credential document); targetBotId is set only by the link route.
  whatsapp: z.object({
    backend: z.enum(["linked-device", "cloud-api"]).optional(),
    targetBotId: z.string().max(180).optional(),
    mode: z.enum(["self-chat", "contacts"]).optional(),
    allowFrom: z.array(z.string().min(1).max(200)).max(200).optional(),
    groups: z.object({
      policy: z.enum(["disabled", "allowlist"]),
      allow: z.array(z.object({ jid: z.string().min(3).max(200).regex(/^[^\x00-\x1f\x7f\s]+$/), name: z.string().max(120).optional(), activation: z.enum(["mention", "always"]) }).strict()).max(50),
      senders: z.enum(["members", "allowlist"]),
    }).strict().optional(),
    readReceipts: z.boolean().optional(),
    quoteReplies: z.enum(["off", "groups", "all"]).optional(),
  }).strict().optional(),
  notifications: notificationPreferencesSchema.optional(),
  /** Keep receipts out of the strict spend section read by earlier builds. */
  limitWarnings: limitWarningState.optional(),
  /** The owner's monthly limit (UX-L2C): the spend gate enforces it when Flux reports account billing. `monthlyLimitUsd` null = no limit;
   * `headsUpLeft` = "<Flux resets_at>@80" or "@100", the heads-up the owner left for that Flux month. Not a secret. */
  spend: z.object({
    monthlyLimitUsd: z.number().finite().positive().max(1_000_000).nullable().optional(),
    headsUpLeft: z.string().max(80).regex(/^[0-9T:.+\-Z]{10,64}@(80|100)$/).nullable().optional(),
    /** UX-L2C-PAUSE r4: Flux's own 402 refusals (server/spend-gate.ts), by scope then limit kind. Written only by the gate, never by the config route. */
    refusals: z.record(z.string().max(200), z.record(z.string().max(40), z.object({
      limit: z.enum(["monthly_spend", "bot_monthly_spend", "monthly_tokens"]), scope: z.string().max(200), asOf: z.string().max(40), resetsAt: z.string().max(40).nullable(),
      month: z.string().max(7), budget: z.number().finite().nullable(), spent: z.number().finite().nullable(), manageUrl: z.string().max(500).nullable(), credId: z.string().max(40).nullable().optional(), keyId: z.string().max(200).nullable().optional(), botId: z.string().max(200).nullable().optional(), seq: z.number().int().nonnegative(),
    }).strict())).optional(),
    /** UX-L2C-PAUSE r6 1: the pause's identity. Fingerprints only, never a key. Written only by the gate. */
    account: z.object({
      accountId: z.string().max(200).nullable(), accountAsOf: z.string().max(40).nullable(),
      capability: z.enum(["on", "off"]), capAsOf: z.string().max(40).nullable(), capCredId: z.string().max(40).nullable(),
      noticePending: z.boolean().optional(),
    }).strict().optional(),
    /** UX-L2C-PAUSE r6 2: which Flux account each credential (by durable credId, never the key) belongs to. Written only by the gate. */
    membership: z.record(z.string().max(40), z.object({ accountId: z.string().max(200), asOf: z.string().max(40), botId: z.string().max(200).nullable().optional() }).strict()).optional(),
  }).strict().optional(),
  xai: z.object({ key: optionalText, url: optionalText }).optional(),
  /** `model` seeds the default selection; `provider` pins an OpenRouter
   * upstream (e.g. "fireworks"). Both are non-secret and optional. */
  openaiCompat: z
    .object({ key: optionalText, url: optionalText, model: optionalText, provider: optionalText })
    .optional(),
  /** Retired. Connected apps run through Flux Router only; nothing reads or
   * sends these values any more. They stay in the file, untouched, so that
   * nothing a person saved is ever deleted, and so the panel can tell someone
   * who had a key of their own that apps now go through Flux Router. */
  composio: z.object({ apiKey: optionalText, userId: optionalText, sessionId: optionalText }).optional(),
  box: z.object({ token: optionalText }).optional(),
  vps: vpsConfigSchema.optional(),
  /** Optional OpenCode key; persisted write-only and passed only to its child. */
  opencodeGo: z.object({ apiKey: optionalText }).optional(),
  /** Voice credentials and the selected voice id. `provider` picks the
   * engine: "flux" (the workspace's Flux key; the default when none is
   * chosen and no ElevenLabs key is saved), "elevenlabs" (the owner's own
   * key) or "system" (the Mac's or Windows' built-in voices, no key). */
  tts: z.object({ key: optionalText, voice: optionalText, provider: z.enum(["flux", "xai", "elevenlabs", "system"]).optional() }).optional(),
  /** OpenAI key used only by the in-process avatar image generator. */
  imageGen: z.object({ key: optionalText, enabled: z.boolean().optional(), connectionId: z.string().max(160).optional(), model: z.string().max(180).optional(), dailyProbe: z.boolean().optional() }).optional(),
  /** Optional external search credentials are write-only workspace state.
   * Absent keeps engine search. Only desktop Murage-specific key variables
   * are imported; ambient engine/MCP provider credentials remain separate. */
  webRead: z.object({ enabled: z.boolean().optional() }).strict().optional(),
  /** The provider Web search had before the Tools page switched it Off, so On can restore it. A top-level key on purpose:
   * v1.0.20's strict webSearch section rejects unknown keys (the whole config would fail to load on rollback), while it strips an unknown top-level key. */
  webSearchLast: z.enum(["engine", "auto", "flux", "tavily", "exa", "firecrawl"]).optional(),
  webSearch: z.object({ provider: z.enum(["engine", "auto", "flux", "tavily", "exa", "firecrawl", "off"]).optional(), readEnabled: z.boolean().optional(), tavilyApiKey: optionalText, exaApiKey: optionalText, firecrawlApiKey: optionalText }).strict().optional(),
  /** Murage's own HighLevel (removed in 1.0.20): the section stays in the schema only so a save never drops the owner's
   *  stored token from disk (cleanup is a 1.0.21 row, with consent). Nothing reads it. Was: the owner's Private Integration token. Write-only workspace state kept in the secret
   * store (credentials.bin / the Cloud supervisor); a location is live only after the owner checks and confirms it. */
  highlevel: z.object({ privateToken: optionalText }).strict().optional(),
  /** Flux Router key. Workspace-scoped on purpose: FLUX_API_KEY is listed in
   *  WORKSPACE_CREDENTIAL_ENV, so no spawned engine CLI ever inherits it and
   *  every route that needs it injects a copy under a harness-owned name
   *  AFTER the strip. Absent = Flux routing is simply unavailable. */
  flux: z.object({ apiKey: optionalText, memory: z.object({ enabled: z.boolean().optional(), inject: z.boolean().optional(), owner: z.boolean().optional(), spaces: z.boolean().optional(), external: z.boolean().optional() }).strict().optional(), connectionAliases: z.array(z.object({ id: z.string().regex(/^[A-Za-z0-9_-]{1,100}$/), label: z.string().min(1).max(80), enabled: z.boolean(), revision: z.string().regex(/^[A-Za-z0-9_-]{1,100}$/) }).strict()).max(1024).optional() }).optional(),
  /** In-app decision model (Flux Router /v1/decide). Everything defaults OFF.
   * `byoKey` is an advanced write-only override; the Flux key is the default
   * credential. See server/decider. */
  decider: z.object({
    enabled: z.boolean().optional(),
    provider: z.literal("flux").optional(),
    jobs: z.object({ roomRouting: z.boolean().optional() }).strict().optional(),
    byoKey: optionalText,
    baseUrl: optionalText,
  }).strict().optional(),
  /** Non-secret profile details shown in the sidebar. `timeZone` is the
   * owner's IANA zone (1.0.8, owner-time-zone.ts); empty or absent follows
   * this computer. Read leniently: a value that is not a zone follows the
   * computer instead of failing the whole config. */
  settingsDefaultMode: z.enum(["simple", "advanced"]).optional(),
  profile: z.object({ name: optionalText, email: optionalText, timeZone: optionalText }).optional(),
  /** UI language override (BCP-47, lowercase). Empty/absent = follow the
   * system language. Unknown tags degrade to English in the renderer. */
  language: optionalText,
  rooms: roomConfigSchema.optional(),
  localVm: localVmConfigSchema.optional(),
  features: featureConfigSchema.optional(),
  browserProfiles: browserProfilesSchema.optional(),
  instances: instanceConfigMapSchema.optional(),
  /** Restored installations require deliberate engine enablement. */
  engineDiscovery: z.enum(["automatic", "explicit"]).optional(),
  /** Set once 0.1.61 has pinned every Hermes instance to a profile (O12).
   *  Internal: no route can set it (appConfigPatchSchema omits it). */
  hermesProfilesPinned: z.boolean().optional(),
  /** Workspace defaults a new bot starts with (upstream #1728, triage row
   *  23). `effort: null` in a patch clears it; the section is written whole. */
  newBots: z.object({ effort: z.enum(EFFORT_LEVELS).nullable().optional(), permissionLevel: z.enum(["ask", "auto", "full", "no-limits"]).optional() }).strict().optional(),
  // Keep this outside the strict newBots object so older versions still load the file.
  newBotModel: z.object({ instanceId: z.string().trim().min(1).max(160), model: z.string().trim().min(1).max(400),
    connectionId: z.string().regex(/^[A-Za-z0-9_-]{1,120}$/).optional() }).strict().nullable().optional(),
  /** A server-owned payer receipt, outside the previous version's strict selection object. */
  newBotPayer: z.string().regex(/^[a-f0-9]{64}$/).nullable().optional(),
  /** Which computer a NEW bot starts on (CONTRACTS-B 2). Read at creation only; a bot's own Access > Computer choice wins after. */
  computer: z.object({ defaultForNewBots: z.enum(DEFAULT_COMPUTER_CHOICES).optional() }).strict().optional(),
  /** Claude Code copy import (CONTRACTS-B 1). `enabled` is the owner's switch; the rest is a receipt written only by the import route. */
  claudeCodeImport: z.object({
    enabled: z.boolean().optional(),
    lastImportedAt: z.number().int().nonnegative().nullable().optional(),
    skills: z.number().int().nonnegative().max(100000).optional(),
    servers: z.number().int().nonnegative().max(100000).optional(),
    needsKey: z.number().int().nonnegative().max(100000).optional(),
  }).strict().optional(),
  /** F5n (Q-K5) source cells (C-K5, section 5a): the owner's read switch per other-app cell and its epoch. Written only through the
   *  source route's state function (never the generic config route); a restore never carries it (W15). */
  engineSetup: z.object({
    sources: z.record(z.string().regex(/^src_[0-9a-f]{24}$/), z.object({ optIn: z.boolean(), epoch: z.number().int().nonnegative() }).strict()).optional(),
  }).strict().optional(),
  /** User-configured MCP servers, mounted into every capable engine. Kept
   * loosely typed HERE on purpose: parseStoredConfig throws away the whole
   * file on a schema error, and one bad server entry must degrade to a
   * skipped entry (customMcpServers), never to a vanished config. */
  mcpServers: z.record(z.string(), z.unknown()).optional(),
});
/** Every top-level key the config schema accepts; the persistence guard in config.test.ts is checked against it. */
export const APP_CONFIG_KEYS: readonly string[] = Object.keys(appConfigSchema.shape);
const storedAppConfigSchema = appConfigSchema.extend({
  browserProfiles: storedBrowserProfilesSchema.optional(),
  features: featureConfigSchema.extend({ fileDisplay: featureConfigSchema.shape.fileDisplay.catch(undefined) }).optional(),
  rooms: storedRoomConfigSchema.optional(),
});
const notificationPreferencesPatchSchema = notificationPreferencesSchema.extend({
  attention: notificationPreferencesSchema.shape.attention.removeDefault().optional(),
  completion: notificationPreferencesSchema.shape.completion.removeDefault().optional(),
  failures: notificationPreferencesSchema.shape.failures.removeDefault().optional(),
  memories: notificationPreferencesSchema.shape.memories.removeDefault().optional(),
  previewContent: notificationPreferencesSchema.shape.previewContent.removeDefault().optional(),
});
// The Claude Code receipt (time and counts) is written only by the import route, so a patch may carry nothing but the switch.
const appConfigPatchSchema = appConfigSchema.omit({ newBotPayer: true, instances: true, mcpServers: true, engineSetup: true, settingsDefaultMode: true, hermesProfilesPinned: true, noLimitsTermsVersion: true, automaticNotice: true, imagePriceSeen: true, limitWarnings: true }).extend({ notifications: notificationPreferencesPatchSchema.optional(), claudeCodeImport: z.object({ enabled: z.boolean() }).strict().optional() });
const isJsonObject = (value: unknown): value is JsonObject => typeof value === "object" && value !== null && !Array.isArray(value);
const jsonObjectSchema = z.record(z.string(), z.json());

export interface AppConfig {
  limitWarnings?: LimitWarningState;
  settingsDefaultMode?: "simple" | "advanced";
  /** Pause scheduled/webhook admission; manual owner work remains available. */
  automationsPaused?: boolean;
  noLimitsTermsVersion?: number;
  imagePriceSeen?: string;
  automaticNotice?: "pending" | "acknowledged";
  telegram?: { botToken?: string; targetBotId?: string };
  slack?: { appToken?: string; botToken?: string; teamId?: string; appId?: string; ownerUserId?: string; targetBotId?: string };
  discord?: { botToken?: string; applicationId?: string; ownerUserId?: string; targetBotId?: string };
  whatsapp?: {
    backend?: "linked-device" | "cloud-api"; targetBotId?: string; mode?: "self-chat" | "contacts"; allowFrom?: string[];
    groups?: { policy: "disabled" | "allowlist"; allow: Array<{ jid: string; name?: string; activation: "mention" | "always" }>; senders: "members" | "allowlist" };
    readReceipts?: boolean; quoteReplies?: "off" | "groups" | "all";
  };
  notifications?: NotificationPreferences;
  spend?: { monthlyLimitUsd?: number | null; headsUpLeft?: string | null; refusals?: Record<string, Record<string, { limit: "monthly_spend" | "bot_monthly_spend" | "monthly_tokens"; scope: string; asOf: string; resetsAt: string | null; month: string; budget: number | null; spent: number | null; manageUrl: string | null; credId?: string | null; keyId?: string | null; botId?: string | null; seq: number }>>; account?: { accountId: string | null; accountAsOf: string | null; capability: "on" | "off"; capAsOf: string | null; capCredId: string | null }; membership?: Record<string, { accountId: string; asOf: string }> };
  engineDiscovery?: "automatic" | "explicit";
  hermesProfilesPinned?: boolean;
  /** Effort for a new bot whose selection names none; absent sends none. */
  newBots?: { effort?: EffortLevel | null; permissionLevel?: "ask" | "auto" | "full" | "no-limits" };
  newBotModel?: { instanceId: string; model: string; connectionId?: string } | null;
  newBotPayer?: string | null;
  computer?: { defaultForNewBots?: DefaultComputerChoice };
  claudeCodeImport?: { enabled?: boolean; lastImportedAt?: number | null; skills?: number; servers?: number; needsKey?: number };
  engineSetup?: { sources?: Record<string, { optIn: boolean; epoch: number }> };
  mcpServers?: Record<string, unknown>;
  language?: string;
  xai?: { key?: string; url?: string };
  modelProviders?: { bank?: string };
  openaiCompat?: { key?: string; url?: string; model?: string; provider?: string };
  composio?: { apiKey?: string; userId?: string; sessionId?: string };
  box?: { token?: string };
  /** A named host from the user's SSH config. Authentication stays with SSH. */
  vps?: { sshAlias?: string };
  opencodeGo?: { apiKey?: string };
  tts?: { key?: string; voice?: string; provider?: "flux" | "xai" | "elevenlabs" | "system" };
  imageGen?: { key?: string; enabled?: boolean; connectionId?: string; model?: string;
    /** Check the default image model once a day with one small render (off by default). */
    dailyProbe?: boolean };
  webRead?: { enabled?: boolean };
  webSearchLast?: "engine" | "auto" | "flux" | "tavily" | "exa" | "firecrawl";
  webSearch?: { provider?: "engine" | "auto" | "flux" | "tavily" | "exa" | "firecrawl" | "off"; readEnabled?: boolean; tavilyApiKey?: string; exaApiKey?: string; firecrawlApiKey?: string };
  highlevel?: { privateToken?: string };
  flux?: { apiKey?: string; memory?: { enabled?: boolean; inject?: boolean; owner?: boolean; spaces?: boolean; external?: boolean }; connectionAliases?: import("../electron/flux-credential-policy.mjs").FluxAlias[] };
  decider?: { enabled?: boolean; provider?: "flux"; jobs?: { roomRouting?: boolean }; byoKey?: string; baseUrl?: string };
  profile?: { name?: string; email?: string; timeZone?: string };
  rooms?: { turnTimeoutMinutes: number };
  /** Shared preserves the historical singleton. Per-bot gives every bot a
   * separate container, durable workspace, viewer and lease. */
  localVm?: { mode?: "shared" | "per-bot"; maxInstances?: number };
  /** Product switches; each feature resolves its own default. */
  features?: {
    fileDisplay?: FileDisplay;
    botsSharedAcrossTeams?: boolean;
    phoneTools?: boolean;
    warmS2r?: boolean;
    warmAcpReuse?: boolean;
    phoneShareAsk?: boolean;
    learningDefaultOn?: boolean;
    projectsLead?: boolean; projectsGoals?: boolean; projectsBudgets?: boolean; projectsWorkProfile?: boolean; projectsBoard?: boolean; projectsDigest?: boolean; skillRecorder?: boolean; fluxDesktopSignin?: boolean; showToolCalls?: boolean; cloudBoxComputers?: boolean; browser?: boolean; catalogFeaturedOnly?: boolean;
    roomsThreadAdmission?: boolean; roomsQueue?: boolean; roomsMentionChain?: boolean; projectsAutonomy?: boolean; projectsAutoWake?: boolean; projectsParallelCards?: boolean;
  };
  /** Named browser sessions any bot can be pointed at. */
  browserProfiles?: BrowserProfile[];
  instances?: InstanceConfigMap;
}
export type BrowserProfile = z.output<typeof browserProfileSchema> & {
  /** Immutable storage identity. Omit from PATCH payloads. Older profiles default to `id`. */
  partitionId?: string;
};
export type ConfigPatch = z.output<typeof appConfigPatchSchema>;
type ConfigWritePatch = Omit<Partial<AppConfig>, "notifications"> & { notifications?: Partial<NotificationPreferences> };

/** Resolve a canonical profile record to its exact durable Electron
 * partition identity. Callers must never substitute the display/API id. */
export function browserProfilePartitionId(profile: BrowserProfile): string {
  return profile.partitionId ?? profile.id;
}

/** Every durable partition must have one owner, and no other profile may use
 * that partition's folded name as its logical id. Otherwise deleting and
 * re-adding the logical id can silently attach a bot to the retained account. */
export function browserProfileRoutingConflict(
  profiles: readonly BrowserProfile[],
): string | null {
  const logicalOwner = new Map(profiles.map((profile, index) => [profile.id.toLowerCase(), index]));
  const partitionOwner = new Map<string, number>();
  for (const [index, profile] of profiles.entries()) {
    const partitionId = browserProfilePartitionId(profile);
    const foldedPartition = partitionId.toLowerCase();
    const existingPartitionOwner = partitionOwner.get(foldedPartition);
    if (existingPartitionOwner !== undefined && existingPartitionOwner !== index) {
      return `browser profiles cannot share the durable session “${partitionId}”`;
    }
    partitionOwner.set(foldedPartition, index);
    const otherLogicalOwner = logicalOwner.get(foldedPartition);
    if (otherLogicalOwner !== undefined && otherLogicalOwner !== index) {
      return `browser profile id “${profiles[otherLogicalOwner]!.id}” is already used by another durable session`;
    }
  }
  return null;
}

/** A list replacement cannot recycle a removed partition in the same write.
 * Electron erases that partition only after commit, so allowing a new profile
 * to claim its case-folded name would race new activity against the wipe. */
export function browserProfileReplacementConflict(
  currentProfiles: readonly BrowserProfile[],
  nextProfiles: readonly BrowserProfile[],
): string | null {
  const routingConflict = browserProfileRoutingConflict(nextProfiles);
  if (routingConflict) return routingConflict;
  const currentIds = new Set(currentProfiles.map((profile) => profile.id));
  const nextIds = new Set(nextProfiles.map((profile) => profile.id));
  const removedPartitions = new Set(
    currentProfiles
      .filter((profile) => !nextIds.has(profile.id))
      .map((profile) => browserProfilePartitionId(profile).toLowerCase()),
  );
  const reused = nextProfiles.find((profile) =>
    !currentIds.has(profile.id)
    && removedPartitions.has(browserProfilePartitionId(profile).toLowerCase()));
  return reused
    ? `browser profile “${reused.name}” cannot reuse a session that is being erased; delete it first, then add the new profile`
    : null;
}

export interface BrowserProfilePartitionTarget {
  /** Canonical application identity: bot references and reuse locks use it. */
  profileId: string;
  /** Exact Electron storage identity: view routing and cleanup use it. */
  partitionId: string;
}

export function browserProfilePartitionTarget(
  config: Pick<AppConfig, "browserProfiles">,
  profileId: string,
): BrowserProfilePartitionTarget | null {
  const profile = config.browserProfiles?.find((candidate) => candidate.id === profileId);
  return profile ? { profileId: profile.id, partitionId: browserProfilePartitionId(profile) } : null;
}

export function parseStoredConfig(value: JsonValue): AppConfig {
  const parsed = storedAppConfigSchema.safeParse(value);
  if (!parsed.success) throw new Error(schemaIssue(parsed.error, "Invalid stored configuration"));
  return parsed.data;
}

/** Exact old→canonical profile ids from #567's persisted config. Store
 * hydration uses this to migrate bot references in the same write that
 * resets other transient bot state. Invalid/non-legacy config is inert. */
export function loadBrowserProfileIdAliases(): ReadonlyMap<string, string> {
  try {
    const document = z.object({ browserProfiles: legacyBrowserProfilesSchema.optional() }).safeParse(
      parseJson(readFileSync(join(DATA_DIR, "config.json"), "utf8")),
    );
    if (!document.success || !document.data.browserProfiles) return new Map();
    return migrateStoredBrowserProfiles(document.data.browserProfiles).aliases;
  } catch {
    return new Map();
  }
}

export function parseConfigPatch(value: JsonValue): ConfigPatch {
  if (value && typeof value === "object" && !Array.isArray(value) && Object.hasOwn(value, "modelProviders")) throw Object.assign(new Error("Model connections must be changed through Models settings."), { status: 400 });
  // saveConfig now knows how to write `mcpServers`, and that field decides
  // which local processes every capable bot spawns as tool servers. It is
  // therefore settable ONLY through the desktop-gated /api/mcp/servers
  // routes. PUT/PATCH /api/config is reachable from a paired phone, so it
  // refuses the field outright rather than leaning on the patch schema's
  // silent strip — a strip is a side effect of `.omit()` that a later schema
  // change could quietly undo, and this must be a code property.
  // F5n source cells: the owner's read switches for other apps change only through the source route's state function.
  if (value && typeof value === "object" && !Array.isArray(value) && Object.hasOwn(value, "engineSetup")) throw Object.assign(new Error("engineSetup is managed from Your tools, not this route"), { status: 400 });
  if (value && typeof value === "object" && !Array.isArray(value) && Object.hasOwn(value, "mcpServers")) {
    throw Object.assign(
      new Error("mcpServers is managed from the MCP servers panel on the desktop, not this route"),
      { status: 400 },
    );
  }
  // The terms decide whether a turn runs with no cards, and this route is reachable from a paired phone: same refusal.
  if (value && typeof value === "object" && !Array.isArray(value) && Object.hasOwn(value, "noLimitsTermsVersion")) {
    throw Object.assign(new Error("No limits terms are accepted in the Murage app on the desktop."), { status: 400 });
  }
  if (value && typeof value === "object" && !Array.isArray(value) && Object.hasOwn(value, "automaticNotice")) {
    throw Object.assign(new Error("The Full access notice is answered in the Murage app on the desktop."), { status: 400 });
  }
  // The owner's time zone is applied to the running server as it is saved, so
  // it has one door: PUT /api/owner/timezone (owner-time-zone.ts).
  const profile = value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, JsonValue>).profile : undefined;
  if (profile && typeof profile === "object" && !Array.isArray(profile) && Object.hasOwn(profile, "timeZone")) {
    throw Object.assign(new Error("Change the time zone in Settings, under Time zone."), { status: 400 });
  }
  const parsed = appConfigPatchSchema.safeParse(value);
  if (!parsed.success) {
    throw Object.assign(new Error(schemaIssue(parsed.error, "Invalid configuration")), { status: 400 });
  }
  // The avatar/image key slot is OpenAI's and the workspace xAI slot is xAI's.
  // A key whose own prefix names another provider would be sent to the wrong
  // one, so every door into these two slots refuses it here.
  for (const [slot, key] of [["openai", parsed.data.imageGen?.key], ["xai", parsed.data.xai?.key]] as const) {
    const issuer = key ? keyIssuer(key) : null;
    if (issuer && issuer !== slot) throw Object.assign(new Error("This key does not match the AI service you picked. Choose the right one before saving."), { status: 400 });
  }
  return parsed.data;
}

export function vpsSshAlias(cfg: AppConfig): string | null {
  return isValidSshAlias(cfg.vps?.sshAlias) ? cfg.vps.sshAlias : null;
}

/** A room reply's silence limit in minutes. A value saved under the old
 * absolute meaning is raised to the minimum here, on every read. */
export function roomTurnTimeoutMinutes(cfg: AppConfig): number {
  return Math.max(MIN_ROOM_TURN_TIMEOUT_MINUTES, cfg.rooms?.turnTimeoutMinutes ?? DEFAULT_ROOM_TURN_TIMEOUT_MINUTES);
}

export function localVmMode(cfg: AppConfig): "shared" | "per-bot" {
  return cfg.localVm?.mode ?? DEFAULT_LOCAL_VM_MODE;
}

export function localVmMaxInstances(cfg: AppConfig): number {
  return cfg.localVm?.maxInstances ?? DEFAULT_LOCAL_VM_MAX_INSTANCES;
}

/** Teach a skill is on by default on this computer. A Cloud home has no recorder and no
 * window that shows its switch, so there it stays off until the owner turns it on. */
export function skillRecorderEnabled(cfg: AppConfig, env: NodeJS.ProcessEnv = process.env): boolean {
  return isCloudHome(env) ? cfg.features?.skillRecorder === true : cfg.features?.skillRecorder !== false;
}

/** The computer a new bot starts on; "this" unless the owner chose otherwise. Read at creation only. */
export function defaultComputerForNewBots(cfg: AppConfig): DefaultComputerChoice {
  return cfg.computer?.defaultForNewBots ?? DEFAULT_COMPUTER_FOR_NEW_BOTS;
}

export function fluxDesktopSigninEnabled(cfg: AppConfig): boolean {
  return fluxDesktopSigninOn(cfg.features);
}

export function showToolCallsEnabled(cfg: AppConfig): boolean {
  return cfg.features?.showToolCalls === true;
}

/** Workspace-level gate for the built-in browser. A bot's own
 * switch sits under it, so either can withhold the browser. */
export function builtInBrowserEnabled(cfg: AppConfig): boolean {
  return cfg.features?.browser !== false;
}

/** Whether connected apps offer the paged "All apps" list (on unless the
 * rollback switch is set). */
export function allAppsListEnabled(cfg: AppConfig): boolean {
  return cfg.features?.catalogFeaturedOnly !== true;
}

// MURAGE_DATA_DIR isolates test/soak rigs from the user's real fleet.
// Resolve physical aliases before deriving any child path. Otherwise a
// symlink followed by '..' can lock one directory and write into another.
export const DATA_DIR = dataDirLeasePaths(process.env.MURAGE_DATA_DIR ?? join(homedir(), ".murage")).canonicalDataDir;
// Resolving DATA_DIR is the dangerous act: from here a script holds the real
// path and one `rmSync(DATA_DIR, {recursive:true})` ends an installation. That
// happened. Installing the guard on the same line that derives the path means
// there is no window in which the path is known and unprotected.
// On Windows rmSync is first made to remove links as links (link-removal.ts:
// under Electron it follows a junction and deletes what it points to), then
// the guard wraps it, so the guard still decides before anything is removed.
installNoFollowRmSync();
installDataDirGuard(DATA_DIR);
const LEGACY_DATA_DIR = join(homedir(), ".opengrokbot");
export const EVENTS_DIR = join(DATA_DIR, "events");
export const NATIVE_DIR = join(DATA_DIR, "native");

export function ensureDirs(windowsOptions: Parameters<typeof createPrivateWindowsDirectories>[1] = {}) {
  // one-time migration from the pre-rename data dir — bots, transcripts,
  // config and keys all carry over
  migrateLegacyDataDirectory({ dataDir: DATA_DIR, legacyDataDir: LEGACY_DATA_DIR, enabled: process.env.MURAGE_DATA_DIR === undefined });
  if(process.platform==='win32')createPrivateWindowsDirectories([DATA_DIR,EVENTS_DIR,NATIVE_DIR], { ...windowsOptions, retryProtection: true });
  else for (const dir of [DATA_DIR, EVENTS_DIR, NATIVE_DIR]) mkdirSync(dir, { recursive: true, mode: 0o700 });
  // A folder made before this (or under a umask of 002) can be writable by the
  // user's group, which the closed-app backup correctly refuses. Group and
  // other READ goes too: the records inside are owner only (upstream #1620).
  tightenOwnedDirectory(DATA_DIR, { mask: 0o077 });
}

/** S5-DATADIR-PATHS sites 6/7: server/config-paths.ts registers an in-memory overlay (a refused managed cli is treated
 * as missing). A getter, so config.ts never imports the data-root modules (they import it). */
let instanceConfigOverlay: ((instances: InstanceConfigMap) => InstanceConfigMap) | undefined;
export function setInstanceConfigOverlay(overlay: (instances: InstanceConfigMap) => InstanceConfigMap): void { instanceConfigOverlay = overlay; }

export function loadConfig(): AppConfig {
  const cfg = loadConfigWithoutOverlay();
  if (instanceConfigOverlay && cfg.instances) cfg.instances = instanceConfigOverlay(cfg.instances as InstanceConfigMap) as AppConfig["instances"];
  return cfg;
}

function loadConfigWithoutOverlay(): AppConfig {
  let cfg: AppConfig = {};
  const file = join(DATA_DIR, "config.json");
  const saved = readPersistedJson(file, path => readFileSync(path, "utf8"));
  if (saved !== undefined) {
    try { cfg = parseStoredConfig(saved as JsonValue); }
    catch { throw new PersistedStateRecoveryError(file, "invalid-shape"); }
  }
  cfg.settingsDefaultMode ??= saved === undefined ? "simple" : "advanced";
  // A webSearch.readEnabled a dev build wrote reads as the one stored switch (webRead.enabled); the next save rewrites the file v1.0.20-safe.
  if (cfg.webSearch && cfg.webSearch.readEnabled !== undefined) {
    // fail closed: a leftover Off wins over a stored On (the dev build that wrote it was the later write; backup/restore agree, projectWebReadPermission)
    if (cfg.webSearch.readEnabled === false) cfg.webRead = { ...cfg.webRead, enabled: false };
    delete cfg.webSearch.readEnabled;
  }
  if (process.env.MURAGE_CLOUD_ROLE === "home") {
    assertNoCloudPlaintext(cfg);
    // The saved Flux Memory switches apply on a cloud home too: without this a
    // restart fell back to the defaults (memory on) the owner had turned off.
    applyFluxMemorySwitches(cfg);
    return withCloudCredentials(cfg);
  }
  // The held secrets win over the file for every credential. The desktop shell keeps
  // these secrets OS-encrypted and hands them to this process over the parent
  // port (credentialEnv, workspace-secrets.ts; never its environment, H110), leaving
  // config.json without the plaintext field — so the file value is the dev-mode
  // (no desktop shell) fallback, not the primary. Anything that saves a credential
  // mid-session must keep credentialEnv in step (syncCredentialEnv below), or the
  // value delivered at boot would shadow the save until the next launch.
  cfg.xai = { ...cfg.xai };
  if (credentialEnv.XAI_API_KEY !== undefined) cfg.xai.key = credentialEnv.XAI_API_KEY;
  cfg.modelProviders = { ...cfg.modelProviders };
  if (credentialEnv.MURAGE_MODEL_PROVIDER_CONNECTIONS !== undefined) cfg.modelProviders.bank = credentialEnv.MURAGE_MODEL_PROVIDER_CONNECTIONS;
  cfg.openaiCompat = { ...cfg.openaiCompat };
  if (credentialEnv.OPENAI_COMPAT_API_KEY !== undefined) cfg.openaiCompat.key = credentialEnv.OPENAI_COMPAT_API_KEY;
  if (process.env.OPENAI_COMPAT_URL !== undefined) cfg.openaiCompat.url = process.env.OPENAI_COMPAT_URL;
  if (process.env.OPENAI_COMPAT_MODEL !== undefined) cfg.openaiCompat.model = process.env.OPENAI_COMPAT_MODEL;
  if (process.env.OPENAI_COMPAT_PROVIDER !== undefined) cfg.openaiCompat.provider = process.env.OPENAI_COMPAT_PROVIDER;
  // 0.1.55 and earlier froze the workspace URL into the default connection
  // whenever any engine was switched on or off or given a CLI path. When
  // Settings holds an endpoint, the workspace key belongs to that endpoint:
  // follow it at runtime (the next instances write persists the repair).
  if (cfg.openaiCompat.url && cfg.instances && Object.hasOwn(cfg.instances, "openaiCompat")) {
    const repaired = withoutFrozenWorkspaceUrl(cfg.instances.openaiCompat);
    if (repaired) cfg.instances = { ...cfg.instances, openaiCompat: repaired as unknown as InstanceConfig };
  }
  cfg.composio = { ...cfg.composio };
  cfg.box = { ...cfg.box };
  if (credentialEnv.BOX_TOKEN !== undefined) cfg.box.token = credentialEnv.BOX_TOKEN;
  cfg.opencodeGo = { ...cfg.opencodeGo };
  if (credentialEnv.OPENCODE_API_KEY !== undefined) cfg.opencodeGo.apiKey = credentialEnv.OPENCODE_API_KEY;
  cfg.tts = { ...cfg.tts };
  if (credentialEnv.MURAGE_TTS_KEY !== undefined) cfg.tts.key = credentialEnv.MURAGE_TTS_KEY;
  cfg.imageGen = { ...cfg.imageGen };
  if (credentialEnv.MURAGE_OPENAI_IMAGE_KEY !== undefined) cfg.imageGen.key = credentialEnv.MURAGE_OPENAI_IMAGE_KEY;
  if (credentialEnv.MURAGE_TELEGRAM_BOT_TOKEN !== undefined) cfg.telegram = { ...cfg.telegram, botToken: credentialEnv.MURAGE_TELEGRAM_BOT_TOKEN };
  if (credentialEnv.MURAGE_SLACK_APP_TOKEN !== undefined) cfg.slack = { ...cfg.slack, appToken: credentialEnv.MURAGE_SLACK_APP_TOKEN };
  if (credentialEnv.MURAGE_SLACK_BOT_TOKEN !== undefined) cfg.slack = { ...cfg.slack, botToken: credentialEnv.MURAGE_SLACK_BOT_TOKEN };
  if (credentialEnv.MURAGE_DISCORD_BOT_TOKEN !== undefined) cfg.discord = { ...cfg.discord, botToken: credentialEnv.MURAGE_DISCORD_BOT_TOKEN };
  if (credentialEnv.MURAGE_TAVILY_SEARCH_KEY !== undefined || credentialEnv.MURAGE_EXA_SEARCH_KEY !== undefined || credentialEnv.MURAGE_FIRECRAWL_SEARCH_KEY !== undefined) {
    cfg.webSearch = { ...cfg.webSearch };
    if (credentialEnv.MURAGE_TAVILY_SEARCH_KEY !== undefined) cfg.webSearch.tavilyApiKey = credentialEnv.MURAGE_TAVILY_SEARCH_KEY;
    if (credentialEnv.MURAGE_EXA_SEARCH_KEY !== undefined) cfg.webSearch.exaApiKey = credentialEnv.MURAGE_EXA_SEARCH_KEY;
    if (credentialEnv.MURAGE_FIRECRAWL_SEARCH_KEY !== undefined) cfg.webSearch.firecrawlApiKey = credentialEnv.MURAGE_FIRECRAWL_SEARCH_KEY;
  }
  cfg.flux = { ...cfg.flux };
  if (credentialEnv.FLUX_API_KEY !== undefined) cfg.flux.apiKey = credentialEnv.FLUX_API_KEY;
  if (credentialEnv.MURAGE_FLUX_CONNECTION_ALIASES !== undefined) cfg.flux.connectionAliases = appConfigSchema.shape.flux.unwrap().shape.connectionAliases.parse(JSON.parse(credentialEnv.MURAGE_FLUX_CONNECTION_ALIASES));
  applyFluxMemorySwitches(cfg);
  return cfg;
}

/** Flux Memory switches: the saved ones; MURAGE_FLUX_MEMORY* env still overrides them.
 * Every loadConfig() return path calls this, the cloud home's included. */
function applyFluxMemorySwitches(cfg: AppConfig): void {
  setFluxMemoryConfig(cfg.flux?.memory);
  setFluxExternalMemory(cfg.flux?.memory?.external);
}

/** After saveConfig() writes a credential, the held secrets (credentialEnv; process.env
 * itself only without a desktop parent) must follow the newest value — loadConfig() prefers env, so the secret injected
 * at boot would otherwise shadow the save until relaunch: the UI would show
 * "saved" while every turn still used the old key. An empty string means the
 * user cleared the credential, so the var is dropped and the (now empty)
 * file value is authoritative again. Fields absent from the patch are
 * untouched. */
export function syncCredentialEnv(patch: ConfigWritePatch): void {
  if (process.env.MURAGE_CLOUD_ROLE === "home") { syncCloudCredentialMemory(patch); return; }
  const secrets: Array<[value: string | undefined, name: string]> = [
    [patch.modelProviders?.bank, "MURAGE_MODEL_PROVIDER_CONNECTIONS"],
    [patch.xai?.key, "XAI_API_KEY"],
    [patch.openaiCompat?.key, "OPENAI_COMPAT_API_KEY"],
    [patch.box?.token, "BOX_TOKEN"],
    [patch.opencodeGo?.apiKey, "OPENCODE_API_KEY"],
    [patch.tts?.key, "MURAGE_TTS_KEY"],
    [patch.imageGen?.key, "MURAGE_OPENAI_IMAGE_KEY"],
    [patch.telegram?.botToken, "MURAGE_TELEGRAM_BOT_TOKEN"],
    [patch.slack?.appToken, "MURAGE_SLACK_APP_TOKEN"],
    [patch.slack?.botToken, "MURAGE_SLACK_BOT_TOKEN"],
    [patch.discord?.botToken, "MURAGE_DISCORD_BOT_TOKEN"],
    [patch.webSearch?.tavilyApiKey, "MURAGE_TAVILY_SEARCH_KEY"],
    [patch.webSearch?.exaApiKey, "MURAGE_EXA_SEARCH_KEY"],
    [patch.webSearch?.firecrawlApiKey, "MURAGE_FIRECRAWL_SEARCH_KEY"],
    [patch.flux?.apiKey, "FLUX_API_KEY"],
  ];
  for (const [value, name] of secrets) {
    if (value === undefined) continue;
    if (value) credentialEnv[name] = value;
    else delete credentialEnv[name];
  }
  // loadConfig() also prefers env for url/model/provider, so a saved value
  // must follow the same set-when-truthy / delete-when-cleared rule as keys.
  const settings: Array<[value: string | undefined, name: string]> = [
    [patch.openaiCompat?.url, "OPENAI_COMPAT_URL"],
    [patch.openaiCompat?.model, "OPENAI_COMPAT_MODEL"],
    [patch.openaiCompat?.provider, "OPENAI_COMPAT_PROVIDER"],
  ];
  for (const [value, name] of settings) {
    if (value === undefined) continue;
    if (value) process.env[name] = value;
    else delete process.env[name];
  }
}

export { WORKSPACE_CREDENTIAL_ENV, deleteEnvNames, stripWorkspaceCredentialEnv } from "./workspace-credential-env.ts";
import { deleteEnvNames, stripWorkspaceCredentialEnv } from "./workspace-credential-env.ts";

/** Env names a provider CLI might read as its own billing identity. A spawned
 * engine keeps only what its driver explicitly allows: a foreign key riding
 * along in `...process.env` must not flip a subscription CLI onto
 * pay-as-you-go billing the user never granted. */
export const PROVIDER_CREDENTIAL_ENV = [
  "ANTHROPIC_API_KEY",
  "DEEPSEEK_API_KEY",
  "FACTORY_API_KEY",
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "KIMI_API_KEY",
  "MOONSHOT_API_KEY",
  "MINIMAX_API_KEY",
  "MISTRAL_API_KEY",
  "OPENAI_API_KEY",
  "OPENCODE_API_KEY",
  "XAI_API_KEY",
  "CURSOR_API_KEY",
  "CURSOR_AUTH_TOKEN",
  "CLINE_API_KEY",
  "META_API_KEY",
  "COMMAND_CODE_API_KEY",
  "KIRO_API_KEY",
  "WINDSURF_API_KEY",
] as const;

/** Strip every credential from the env of a pre-save CLI probe or a Claude
 * update child: the whole workspace list, the whole vendor-key list, and the
 * ambient Anthropic bearer token. A wrapper chosen in Settings runs with only
 * what it needs to start. Adapted from OpenMausBot #2027 (1542d09b, merge
 * 48b8b534). */
export function stripCliProbeCredentialEnv(env: Record<string, string | undefined>, platform: NodeJS.Platform = process.platform): void {
  stripWorkspaceCredentialEnv(env, platform);
  deleteEnvNames(env, [...PROVIDER_CREDENTIAL_ENV, "ANTHROPIC_AUTH_TOKEN"], platform);
}

/** Routing switches a third-party CLI reads to pick its endpoint or model.
 *
 * These are not credentials, so they belong to neither strip list above and
 * are deliberately NOT allowlistable: `credentialEnv` grants a driver a
 * *key*, never the right to be pointed somewhere else. Every spawn path
 * spreads `...process.env`, so a leftover overlay from a provider switcher
 * (cc-switch and friends export these into the user's shell, and the desktop
 * shell inherits that shell) silently redirects every turn of a CLI the user
 * believes is on its own subscription login — and an ambient
 * `ANTHROPIC_AUTH_TOKEN` defeats the `delete env.ANTHROPIC_API_KEY` guard in
 * the claude driver, since Claude Code accepts either as the same Bearer
 * identity. The harness re-sets whichever of these it means to set, after
 * the strip (`applyClaudeInject` / `applyOpenAIInject` in local-inject.ts).
 *
 * Every name here has a writer or a reader in this repo, except where noted:
 *   ANTHROPIC_BASE_URL    written local-inject.ts:417, read claude.ts:780
 *   ANTHROPIC_AUTH_TOKEN  written local-inject.ts:418
 *   ANTHROPIC_MODEL       written local-inject.ts:420, read claude.ts:168
 *   OPENAI_BASE_URL       written local-inject.ts:402
 *   OPENAI_MODEL          defensive only — no reader or writer in this repo,
 *                         kept because an OpenAI-compatible CLI may honour it
 *                         and nothing here can be broken by dropping it.
 *
 * Deliberately absent (each is a required *input*, not an ambient overlay):
 * `UNSLOTH_STUDIO_AUTH_TOKEN` (read by hostApiKey, local-inject.ts:113),
 * `CLAUDE_CONFIG_DIR` (read at claude.ts:130), `MURAGE_LOCAL_*_API_KEY`
 * (written per-turn at local-inject.ts:140-141), and `KIMI_MODEL_*` (already
 * handled by stripKimiModelEnv at kimi.ts:451). */
export const ROUTING_ENV = [
  "ANTHROPIC_BASE_URL",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_MODEL",
  "OPENAI_BASE_URL",
  "OPENAI_MODEL",
] as const;

/** Drop every ambient routing switch from a child-process env (in place).
 * Runs *before* the harness applies its own routing, never after. */
export function stripRoutingEnv(env: Record<string, string | undefined>, platform: NodeJS.Platform = process.platform): void {
  // Native providers (including Bedrock) use their own mappings under these same names.
  if (env.ANTHROPIC_BASE_URL && isFluxUrl(env.ANTHROPIC_BASE_URL)) {
    deleteEnvNames(env, FLUX_CLAUDE_DEFAULTS, platform);
    if (env.CLAUDE_CODE_MAX_CONTEXT_TOKENS === String(FLUX_CONTEXT_FLOOR)) delete env.CLAUDE_CODE_MAX_CONTEXT_TOKENS;
  }
  deleteEnvNames(env, ROUTING_ENV, platform);
}

/** Name prefixes of the provider namespaces a turn's settings own: every
 * Anthropic and OpenAI routing, model and credential switch. */
export const PROVIDER_ENV_PREFIXES = ["ANTHROPIC_", "OPENAI_"] as const;

/** The strip a driver applies to the owner's CAPTURED shell map before its
 * own names are layered on (in place). The capture can hold names Murage's
 * own process never had (a Finder launch), so the strip the driver applied
 * to `process.env` cannot have seen them: every workspace credential, every
 * vendor key, every routing switch and every ANTHROPIC_* and OPENAI_* name
 * goes, and the driver writes back the values its turn settings decided. */
export function stripCapturedProviderEnv(env: Record<string, string | undefined>, platform: NodeJS.Platform = process.platform): void {
  stripCliProbeCredentialEnv(env, platform);
  stripRoutingEnv(env, platform);
  for (const name of Object.keys(env)) {
    const folded = platform === "win32" ? name.toUpperCase() : name;
    if (PROVIDER_ENV_PREFIXES.some((prefix) => folded.startsWith(prefix))) delete env[name];
  }
}

/** Bumped by every save that touches the Flux section (a key saved, rotated, selected or removed), before and after the
 * write. The monthly meter's key fingerprint hashes it (server/flux-limits.ts), so no answer read before the save can
 * match after it, even for the same key. In memory only; a restart starts again with the key in the hash. */
let fluxKeyEpochValue = 0;
export const fluxKeyEpoch = (): number => fluxKeyEpochValue;
const fluxKeySavedListeners = new Set<() => void>();
/** Called after every save that touches the Flux section, rollbacks and sign-ins included (the server tells every open
 *  window the new key fingerprint). Returns the unsubscribe. */
export function onFluxKeySaved(listener: () => void): () => void {
  fluxKeySavedListeners.add(listener);
  return () => { fluxKeySavedListeners.delete(listener); };
}

/** Merge a partial config into ~/.murage/config.json (secrets never
 * echoed back — callers report configured-or-not booleans only). */
export function saveConfig(patch: ConfigWritePatch): void {
  if (!patch.flux) return writeConfigPatch(patch);
  fluxKeyEpochValue++;
  try { writeConfigPatch(patch); } finally {
    fluxKeyEpochValue++;
    for (const listener of fluxKeySavedListeners) { try { listener(); } catch { /* a listener never breaks a save */ } }
  }
}

/** Owner-surface identity stays outside the runtime config read by engines and providers. */
export function loadProfileSubject(create: boolean): string | undefined {
  const file = join(DATA_DIR, "config.json");
  const saved = readPersistedJson(file, path => readFileSync(path, "utf8"));
  const profile = isJsonObject(saved) && isJsonObject(saved.profile) ? saved.profile : undefined;
  if (typeof profile?.subject === "string" && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(profile.subject)) return profile.subject;
  if (!create) return undefined;
  const subject = randomUUID();
  writeConfigPatch({}, subject);
  return subject;
}

function writeConfigPatch(patch: ConfigWritePatch, profileSubject?: string): void {
  if (process.env.MURAGE_CLOUD_ROLE === "home") assertNoCloudPlaintext(patch);
  const p = join(DATA_DIR, "config.json");
  let disk: JsonObject = {};
  // Only a genuinely missing file is a first write. A file that exists but
  // cannot be read, or is not a JSON object, holds settings we cannot see;
  // writing a fresh file over it would silently drop them. Refuse the save
  // and leave the bytes exactly as they are, the same way loadConfig does.
  const saved = readPersistedJson(p, path => readFileSync(path, "utf8"));
  if (saved !== undefined) {
    const parsed = jsonObjectSchema.safeParse(saved);
    if (!parsed.success) throw new PersistedStateRecoveryError(p, "invalid-shape");
    disk = parsed.data;
  }
  disk.settingsDefaultMode ??= saved === undefined ? "simple" : "advanced";
  const checkedPatch = appConfigSchema.partial().extend({ notifications: notificationPreferencesPatchSchema.optional() }).parse(patch);
  // A write is the durable migration point. Preserve every other raw key in
  // config.json, but never write #567's mixed-case or duplicate profile ids
  // back after we have successfully recognized the legacy list.
  const storedProfiles = storedBrowserProfilesSchema.safeParse(disk.browserProfiles);
  if (storedProfiles.success) disk.browserProfiles = storedProfiles.data;
  if (checkedPatch.limitWarnings !== undefined) disk.limitWarnings = checkedPatch.limitWarnings;
  const currentLimit = isJsonObject(disk.spend) ? disk.spend.monthlyLimitUsd : undefined;
  if (checkedPatch.spend?.monthlyLimitUsd !== undefined && (currentLimit ?? null) !== checkedPatch.spend.monthlyLimitUsd && isJsonObject(disk.limitWarnings)) {
    disk.limitWarnings.flux = null;
  }
  for (const key of ["modelProviders", "xai", "openaiCompat", "composio", "box", "opencodeGo", "tts", "imageGen", "telegram", "slack", "discord", "whatsapp", "webRead", "webSearch", "highlevel", "notifications", "spend", "flux", "profile", "rooms", "localVm", "features", "decider", "computer", "claudeCodeImport"] as const) {
    const section = checkedPatch[key];
    if (!section) continue;
    const current = jsonObjectSchema.safeParse(disk[key]);
    const merged: JsonObject = current.success ? { ...current.data } : {};
    Object.assign(merged, section);
    disk[key] = merged;
  }
  // Page reading has ONE stored home: top-level webRead.enabled, which v1.0.20 strips. v1.0.20's strict webSearch section rejects any other
  // key (the whole config would fail to load on rollback), so a webSearch.readEnabled save, or one left by a dev build, moves here.
  if (isJsonObject(disk.webSearch) && Object.hasOwn(disk.webSearch, "readEnabled")) {
    const moved = disk.webSearch.readEnabled;
    delete disk.webSearch.readEnabled;
    const patchedReadEnabled = checkedPatch.webSearch?.readEnabled !== undefined;
    // an explicit webRead.enabled in this save always wins; else this save's webSearch.readEnabled; a leftover from a dev build only ever moves Off (fail closed), never re-enables
    const keepsOwn = checkedPatch.webRead?.enabled !== undefined || (!patchedReadEnabled && moved !== false);
    if (typeof moved === "boolean" && !keepsOwn) disk.webRead = { ...(isJsonObject(disk.webRead) ? disk.webRead : {}), enabled: moved };
  }
  if (checkedPatch.vps !== undefined) disk.vps = normalizeVpsConfig(checkedPatch.vps);
  // Custom MCP mutations arrive only from the desktop-gated /api/mcp/servers
  // routes (parseConfigPatch refuses the field on the generic config route),
  // but saveConfig stays the single atomic persistence boundary. The whole
  // map is the unit of change, so a delete arrives as the shorter map.
  if (checkedPatch.mcpServers !== undefined) {
    disk.mcpServers = jsonObjectSchema.parse(checkedPatch.mcpServers);
  }
  // The source-cell map is the unit of change too (an opt-out or a startup prune arrives as the whole map).
  if (checkedPatch.engineSetup?.sources !== undefined) {
    const current = jsonObjectSchema.safeParse(disk.engineSetup);
    disk.engineSetup = { ...(current.success ? current.data : {}), sources: jsonObjectSchema.parse(checkedPatch.engineSetup.sources) };
  }
  // scalar, not a section: the merge loop above only walks objects
  if (checkedPatch.language !== undefined) disk.language = checkedPatch.language;
  if (checkedPatch.settingsDefaultMode !== undefined) disk.settingsDefaultMode = checkedPatch.settingsDefaultMode;
  // scalar, not a section: held only in memory it vanished at the next config reload (refreshCfg drops keys the file lacks)
  if (checkedPatch.webSearchLast !== undefined) disk.webSearchLast = checkedPatch.webSearchLast;
  if (checkedPatch.automationsPaused !== undefined) disk.automationsPaused = checkedPatch.automationsPaused;
  // scalar too: the schema and patch validation accept it, but without this line a requested "explicit" was dropped and refreshCfg wiped the in-memory value
  if (checkedPatch.engineDiscovery !== undefined) disk.engineDiscovery = checkedPatch.engineDiscovery;
  if (checkedPatch.hermesProfilesPinned !== undefined) disk.hermesProfilesPinned = checkedPatch.hermesProfilesPinned;
  if (checkedPatch.noLimitsTermsVersion !== undefined) disk.noLimitsTermsVersion = checkedPatch.noLimitsTermsVersion;
  if (checkedPatch.imagePriceSeen !== undefined) disk.imagePriceSeen = checkedPatch.imagePriceSeen;
  if (checkedPatch.automaticNotice !== undefined) disk.automaticNotice = checkedPatch.automaticNotice;
  if (checkedPatch.newBotModel !== undefined) disk.newBotModel = checkedPatch.newBotModel;
  if (checkedPatch.newBotPayer !== undefined) disk.newBotPayer = checkedPatch.newBotPayer;
  if (checkedPatch.newBots !== undefined) {
    const current = jsonObjectSchema.safeParse(disk.newBots);
    const merged: JsonObject = { ...(current.success ? current.data : {}), ...checkedPatch.newBots };
    // The effort row clears only its own default; sibling defaults survive every partial save.
    if (merged.effort === null) delete merged.effort;
    disk.newBots = merged;
  }
  // the whole list is the unit of change: an add or a delete arrives as the
  // new list, never as a per-item merge
  if (checkedPatch.browserProfiles !== undefined) {
    // A logical id can be reused after deletion. Only a retained profile owns the old partition.
    const existingProfiles = new Map(
      (storedProfiles.success ? storedProfiles.data : []).map((profile) => [profile.id, profile]),
    );
    const nextProfiles: BrowserProfile[] = checkedPatch.browserProfiles.map((profile) => {
      const existing = existingProfiles.get(profile.id);
      const partitionId = existing ? existing.partitionId : randomUUID();
      return partitionId ? { ...profile, partitionId } : profile;
    });
    const routingConflict = browserProfileReplacementConflict(
      storedProfiles.success ? storedProfiles.data : [],
      nextProfiles,
    );
    if (routingConflict) throw Object.assign(new Error(routingConflict), { status: 409 });
    disk.browserProfiles = nextProfiles;
  }
  if (checkedPatch.instances) {
    const currentInstances = jsonObjectSchema.safeParse(disk.instances);
    const diskInstances: JsonObject = currentInstances.success ? currentInstances.data : {};
    for (const [instanceId, entry] of Object.entries(checkedPatch.instances)) {
      const current = jsonObjectSchema.safeParse(diskInstances[instanceId]);
      const merged: JsonObject = current.success ? { ...current.data } : {};
      Object.assign(merged, entry);
      // Keep an explicit bundle selection distinct from the default, which may prefer PATH.
      if (entry.driver === "fuigoAgent" && isJsonObject(merged.config) && typeof merged.config.cli === "string"
        && isAppImageFuigo(merged.config.cli, bundledFuigoPath())) {
        const { cli, ...rest } = merged.config;
        merged.config = { ...rest, bundledFuigo: true };
      }
      diskInstances[instanceId] = merged;
    }
    disk.instances = diskInstances;
  }
  // Saving the workspace URL in Settings reconnects the default connection
  // that rides the workspace key, repairing an endpoint an older version froze
  // there. A connection with its own key, or an explicit instances patch, is
  // left exactly as written.
  if (checkedPatch.openaiCompat?.url !== undefined && checkedPatch.instances?.openaiCompat === undefined) {
    const instances = jsonObjectSchema.safeParse(disk.instances);
    const repaired = withoutFrozenWorkspaceUrl(instances.success ? instances.data.openaiCompat : undefined);
    if (instances.success && repaired) disk.instances = { ...instances.data, openaiCompat: repaired };
  }
  if (profileSubject) disk.profile = { ...(isJsonObject(disk.profile) ? disk.profile : {}), subject: profileSubject };
  if (process.env.MURAGE_CLOUD_ROLE === "home") assertNoCloudPlaintext(disk);
  mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
  writeFileAtomic(p, JSON.stringify(disk, null, 2), { mode: 0o600 });
}

/** Set one instance's `config.cli` ("" clears the override back to the
 * driver default). Creating the instance entry is fine — a config-less
 * entry rides driver.defaultConfig(). Returns false for unknown instances
 * when the fleet is explicitly configured. The returned map must stay
 * PERSISTABLE: instanceConfigs() injects credential env into consuming
 * drivers' entries for the live fleet, so those injected keys are stripped
 * back out before the map is returned — otherwise saving an override would
 * copy xai/box/opencodeGo secrets into the instances section of
 * config.json. */
export function withInstanceCli(
  cfg: AppConfig,
  instanceId: string,
  cli: string,
): InstanceCliUpdate {
  const next: AppConfig = structuredClone(cfg);
  const map = persistableInstanceConfigs(next);
  // hasOwn, not truthiness: map is a plain object literal, so
  // map["__proto__"] resolves to Object.prototype — truthy — and the
  // assignment below would poison EVERY object in the process (instanceId
  // comes off the URL, where `__proto__` passes the route's [\w.-]+ regex)
  if (!Object.hasOwn(map, instanceId)) return { ok: false, config: cfg };
  const entry = map[instanceId];
  const cliKey = cli.trim();
  const currentConfig = jsonObjectSchema.safeParse(entry.config);
  if (entry.driver === "fuigoAgent" && currentConfig.success && currentConfig.data.bundledFuigo === true) {
    delete currentConfig.data.bundledFuigo;
    entry.config = currentConfig.data;
  }
  if (cliKey) {
    const nextConfig: JsonObject = currentConfig.success ? { ...currentConfig.data } : {};
    nextConfig.cli = cliKey;
    entry.config = nextConfig;
  } else if (currentConfig.success && Object.hasOwn(currentConfig.data, "cli")) {
    const rest = { ...currentConfig.data };
    delete rest.cli;
    entry.config = Object.keys(rest).length ? rest : undefined;
  }
  next.instances = map;
  return { ok: true, config: next };
}

/** Add or replace whole instance entries (Hermes profile pins and imports)
 * through the same persistable map the CLI and enable writes use, so no
 * injected workspace secret is written back. `update` receives the persisted
 * entry, or undefined for a new id. */
export function withInstanceEntries(
  cfg: AppConfig,
  updates: ReadonlyMap<string, (current: InstanceConfig | undefined) => InstanceConfig>,
): AppConfig {
  const next: AppConfig = structuredClone(cfg);
  const map = persistableInstanceConfigs(next);
  for (const [instanceId, update] of updates) {
    map[instanceId] = update(Object.hasOwn(map, instanceId) ? map[instanceId] : undefined);
  }
  next.instances = map;
  return next;
}

/** The fleet instanceConfigs() materializes, with each entry's `config` and
 * `environment` exactly as the caller saved them. instanceConfigs() injects
 * workspace values into the live map (credential env, and the OpenAI-compatible
 * URL, model and provider); an engine toggle or CLI save must not write those
 * back, or the endpoint in use today is frozen into the instance, a later
 * Settings change no longer reaches it, and a replacement key is sent to the
 * previous host. */
export function persistableInstanceConfigs(cfg: AppConfig): InstanceConfigMap {
  const map = instanceConfigs(cfg);
  for (const [id, entry] of Object.entries(map)) {
    const owned = cfg.instances && Object.hasOwn(cfg.instances, id) ? cfg.instances[id] : undefined;
    delete entry.config;
    delete entry.environment;
    if (owned?.config !== undefined) entry.config = structuredClone(owned.config);
    if (owned?.environment === undefined) continue;
    // A workspace secret an older version may have written here stays out.
    const injected = injectedEnvironment(cfg, entry.driver);
    const environment = Object.fromEntries(Object.entries(owned.environment).filter(([k, v]) => injected.get(k) !== v));
    if (Object.keys(environment).length) entry.environment = environment;
  }
  return map;
}

/** Config of the default OpenAI-compatible connection when it rides the
 * workspace key — the connection whose endpoint Settings owns. Undefined for
 * any other shape, including one that brings its own key. */
function workspaceKeyedConnectionConfig(entry: unknown): JsonObject | undefined {
  const parsed = jsonObjectSchema.safeParse(entry);
  if (!parsed.success || parsed.data.driver !== "openai-compat") return undefined;
  const config = jsonObjectSchema.safeParse(parsed.data.config);
  const environment = jsonObjectSchema.safeParse(parsed.data.environment);
  if (!config.success || config.data.key) return undefined;
  if (config.data.apiKeyEnv && config.data.apiKeyEnv !== "OPENAI_COMPAT_API_KEY") return undefined;
  if (environment.success && Object.hasOwn(environment.data, "OPENAI_COMPAT_API_KEY")) return undefined;
  return config.data;
}

/** The default connection with its frozen endpoint removed, or undefined when
 * there is nothing to repair. */
function withoutFrozenWorkspaceUrl(entry: unknown): JsonObject | undefined {
  const config = workspaceKeyedConnectionConfig(entry);
  if (!config || !Object.hasOwn(config, "url")) return undefined;
  const rest = { ...config };
  delete rest.url;
  return { ...(entry as JsonObject), config: rest };
}

export function withInstanceEnabled(cfg: AppConfig, instanceId: string, enabled: boolean): InstanceCliUpdate {
  const next = structuredClone(cfg);
  const map = persistableInstanceConfigs(next);
  if (!Object.hasOwn(map, instanceId) || typeof enabled !== "boolean") return { ok: false, config: cfg };
  map[instanceId].enabled = enabled;
  next.instances = map;
  return { ok: true, config: next };
}

/** 1.0.18 U22 G20: hide an engine from every model list, or bring it back. Unhiding stores hidden: false, not a
 *  dropped key: the config write merges each instance entry over the one on disk, so a dropped key would leave the
 *  stored hidden: true in place and the engine would come back hidden after a restart (Astra r1 Medium). */
export function withInstanceHidden(cfg: AppConfig, instanceId: string, hidden: boolean): InstanceCliUpdate {
  const next = structuredClone(cfg);
  const map = persistableInstanceConfigs(next);
  if (!Object.hasOwn(map, instanceId) || typeof hidden !== "boolean") return { ok: false, config: cfg };
  map[instanceId].hidden = hidden;
  next.instances = map;
  return { ok: true, config: next };
}

interface InstanceCliUpdate {
  ok: boolean;
  config: AppConfig;
}

const sameUrl = (a: string, b: string) => a.trim().replace(/\/+$/u, "") === b.trim().replace(/\/+$/u, "");

/** Whether an instance brings its own endpoint or credential, so the shared
 * workspace key for its driver must never reach it: that key would be sent to
 * the instance's own host (a third-party router or proxy). An instance on the
 * workspace's own endpoint with nothing of its own still gets the key.
 * Adapted from OpenMausBot #2053 (658763e9) and #2107 (4936cef1); the Claude
 * and Mistral halves are left out because Murage injects no such key. */
export function instanceOwnsRouting(cfg: AppConfig, entry: { driver: string; config?: unknown; environment?: Record<string, string> }): boolean {
  const config = typeof entry.config === "object" && entry.config !== null && !Array.isArray(entry.config)
    ? entry.config as Record<string, unknown>
    : {};
  const own = (value: unknown) => typeof value === "string" && value.trim() !== "";
  const ownUrl = (...workspace: Array<string | undefined>) => own(config.url)
    && !workspace.some((url) => url !== undefined && sameUrl(config.url as string, url));
  switch (entry.driver) {
    case "openai-compat":
      return own(config.key) || own(entry.environment?.OPENAI_COMPAT_API_KEY)
        || (own(config.apiKeyEnv) && config.apiKeyEnv !== "OPENAI_COMPAT_API_KEY")
        || ownUrl(cfg.openaiCompat?.url || process.env.OPENAI_COMPAT_URL || "https://openrouter.ai/api/v1");
    case "grok":
      return own(entry.environment?.XAI_API_KEY) || (own(config.apiKeyEnv) && config.apiKeyEnv !== "XAI_API_KEY")
        || ownUrl("https://api.x.ai/v1", cfg.xai?.url);
    default:
      return false;
  }
}

/** The credential env instanceConfigs() injects for one driver — shared with
 * withInstanceCli() so the inject rule and the strip rule cannot drift apart.
 * Each secret goes only to the driver that actually reads it: the API-key
 * Grok driver reads XAI_API_KEY, the Computer driver reads BOX_TOKEN, and
 * OpenCode reads OPENCODE_API_KEY. Every other engine brings its own
 * login, so handing it a key it never uses would only put that key in the
 * environment of an unrelated child process. */
function injectedEnvironment(cfg: AppConfig, driver: string): Map<string, string> {
  const environment = new Map<string, string>();
  if (driver === "grok" && cfg.xai?.key) environment.set("XAI_API_KEY", cfg.xai.key);
  if (driver === "openai-compat" && cfg.openaiCompat?.key)
    environment.set("OPENAI_COMPAT_API_KEY", cfg.openaiCompat.key);
  if (driver === "openai-compat" && cfg.openaiCompat?.url)
    environment.set("OPENAI_COMPAT_URL", cfg.openaiCompat.url);
  // The Computer engine talks to the provider itself, so on a cloud home it
  // never gets the account key (hosted computers there go through the relay).
  if (driver === "boxAgent" && cfg.box?.token && process.env.MURAGE_CLOUD_ROLE !== "home") environment.set("BOX_TOKEN", cfg.box.token);
  if (driver === "opencodeGo" && cfg.opencodeGo?.apiKey) environment.set("OPENCODE_API_KEY", cfg.opencodeGo.apiKey);
  return environment;
}

// Default fleet: one instance per built-in driver (upstream
// defaultInstanceIdForDriver — instanceId defaults to the driver kind).
// Config-file keys are injected as per-instance environment so drivers
// see them without needing real process env vars — but only into the
// driver that consumes each key (injectedEnvironment above).
export function allInstanceConfigs(cfg: AppConfig): InstanceConfigMap {
  // The default `grok` instance rides the `grokAgent` driver, not the API-key
  // one: like claude and codex it needs no credential from us, just the CLI
  // installed and logged in (it shows up unavailable otherwise). The API-key
  // `grok` driver stays registered but out of the default fleet — that key is
  // a credential Milind doesn't want to manage; an `instances` entry brings
  // it back anytime.
  //
  // Google rides `antigravityAgent` (the `agy` CLI), not `geminiAgent`:
  // Google retired Gemini CLI for the free/Pro/Ultra tiers on 2026-06-18
  // (developers.googleblog.com, "transitioning Gemini CLI to Antigravity
  // CLI"), so a default `gemini` instance could only ever show unavailable.
  // The driver stays registered for enterprise licences, which keep Gemini
  // CLI — `{"instances": {"gemini": {"driver": "geminiAgent"}}}` restores it.
  const DEFAULT_FLEET = DEFAULT_INSTANCES;
  const CUSTOM_ONLY = {
    qwen: { driver: "qwenAgent" },
    hermes: { driver: "hermesAgent" },
    cline: { driver: "clineAgent" },
    muse: { driver: "museCode" },
    pi: { driver: "piAgent" },
    commandCode: { driver: "commandCodeAgent" },
    kiro: { driver: "kiroAgent" },
    omp: { driver: "ompAgent" },
    devin: { driver: "devinAgent" },
    deepseek: { driver: "deepseekAgent" },
    githubCopilot: { driver: "copilotAgent" },
  } as const;
  // New default-fleet engines that existing product configs would otherwise
  // never see. Custom-only engines stay in CUSTOM_ONLY so a one-off test map
  // is not expanded, matching the claude/grok/codex product-fleet probe.
  const PRODUCT_FLEET_ADDITIONS = {
    // Existing installs have cfg.instances on disk, so DEFAULT_FLEET is never
    // consulted for them. Without this line every user who has ever launched
    // Murage before would silently never get Fuigo.
    fuigo: { driver: "fuigoAgent" },
    cursor: { driver: "cursorAgent" },
    openaiCompat: { driver: "openai-compat" },
    ...CUSTOM_ONLY,
  } as const;
  const configured = cfg.engineDiscovery === "explicit" ? cfg.instances ?? {} : cfg.instances && Object.keys(cfg.instances).length ? cfg.instances : null;
  // The documented Gemini opt-in extends automatic discovery. A custom fleet still owns its membership.
  const addGemini = cfg.engineDiscovery !== "explicit" && configured?.gemini?.driver === "geminiAgent" && Object.keys(configured).length === 1;
  const map: InstanceConfigMap = !configured || addGemini ? { ...DEFAULT_FLEET, ...configured } : { ...configured };
  // Product fleets pick up newly shipped engines. A one-off test/shadow map
  // (no claude/grok/codex) is left exactly as written.
  if (
    cfg.engineDiscovery !== "explicit" && configured &&
    (Object.hasOwn(configured, "claude") || Object.hasOwn(configured, "grok") || Object.hasOwn(configured, "codex"))
  ) {
    for (const [id, entry] of Object.entries(PRODUCT_FLEET_ADDITIONS)) {
      if (!Object.hasOwn(map, id)) map[id] = { ...entry };
    }
  }
  for (const [id, sourceEntry] of Object.entries(map)) {
    // instanceConfigs() builds a transient runtime map. Never mutate the
    // caller's persisted entries while injecting workspace defaults: doing so
    // would turn the first workspace URL into a stale per-instance override.
    const entry = { ...sourceEntry };
    map[id] = entry;
    if (entry.driver === "fuigoAgent" && isJsonObject(entry.config) && entry.config.bundledFuigo === true && !entry.config.cli) {
      const cli = bundledFuigoPath();
      if (cli) entry.config = { ...entry.config, cli };
    }
    const environment = { ...entry.environment };
    // An instance with its own endpoint or key keeps its own credential: the
    // shared key goes only to instances that ride the workspace endpoint.
    if (!instanceOwnsRouting(cfg, entry)) {
      for (const [key, value] of injectedEnvironment(cfg, entry.driver)) environment[key] = value;
    }
    entry.environment = environment;
    // The driver URL is configuration, not a credential. Environment is
    // intentionally not consulted by ProviderRegistry when it decodes a
    // driver's config, so carry the workspace default into the transient
    // instance map while preserving a per-instance override.
    if (entry.driver === "openai-compat" && cfg.openaiCompat) {
      const defaults: Record<string, string> = {};
      if (cfg.openaiCompat.url) defaults.url = cfg.openaiCompat.url;
      if (cfg.openaiCompat.model) defaults.model = cfg.openaiCompat.model;
      if (cfg.openaiCompat.provider) defaults.provider = cfg.openaiCompat.provider;
      if (Object.keys(defaults).length) {
        const raw = entry.config;
        const current =
          typeof raw === "object" && raw !== null && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
        const merged = { ...current };
        // A per-instance value always wins over the workspace default.
        for (const [k, v] of Object.entries(defaults)) {
          if (typeof merged[k] !== "string" || !(merged[k] as string).trim()) merged[k] = v;
        }
        entry.config = merged;
      }
    }
  }
  return map;
}

/** The engines this process offers. On a Cloud home an engine the home cannot run
 * (no launcher argv rule or no image install, cloud-home/runnable-engines.ts) is left
 * out, so the registry, the picker and every engine list never carry it. The desktop
 * keeps the whole map. */
export function instanceConfigs(cfg: AppConfig, env: NodeJS.ProcessEnv = process.env): InstanceConfigMap {
  const all = allInstanceConfigs(cfg);
  if (env.MURAGE_CLOUD_ROLE !== "home") return all;
  return Object.fromEntries(Object.entries(all).filter(([, entry]) => !isCloudHiddenEngine(entry.driver)));
}

// ── user-configured MCP servers ─────────────────────────────────────────
// config.json: { "mcpServers": { "notes": { "command": "npx", "args":
// ["-y", "@x/notes-mcp"], "env": { "NOTES_TOKEN": "…" } } } }
// stdio and link entries; validate-with-skip so one bad entry never takes the
// fleet down, and each skip is logged once with a sentence that teaches.

export interface CustomMcpServer {
  command: string;
  args: string[];
  env: Record<string, string>;
}

const reportedMcpSkips = new Set<string>();
function skipMcpEntry(name: string, why: string): void {
  const key = `${name}: ${why}`;
  if (reportedMcpSkips.has(key)) return;
  reportedMcpSkips.add(key);
  console.error(`mcpServers.${JSON.stringify(name)} skipped — ${why}`);
}

export interface CustomRemoteMcpServer {
  url: string;
  transport?: "http" | "sse";
  auth: "none" | "oauth" | "header";
  /** Header NAMES only. Values are in the secret store. */
  headerNames: string[];
  local?: "this-computer" | "local-network";
  urlSecret: boolean;
}

/** Both kinds of enabled custom server. A remote entry is returned as a
 * descriptor with no header value in it; the relay reads values from the
 * secret store. Invalid entries are skipped and logged once, as for stdio. */
export function customMcpServerDescriptors(cfg: AppConfig): {
  stdio: Record<string, CustomMcpServer>;
  remote: Record<string, CustomRemoteMcpServer>;
} {
  const stdio: Record<string, CustomMcpServer> = {};
  const remote: Record<string, CustomRemoteMcpServer> = {};
  for (const [name, raw] of Object.entries(cfg.mcpServers ?? {})) {
    const parsed = parseAnyStoredMcpServer(name, raw, { envHeld: mcpEnvHeld });
    if (!parsed.ok) {
      skipMcpEntry(name, `${parsed.error} Expected { "command": "npx", "args": [...] } or { "url": "https://..." }`);
      continue;
    }
    const server = parsed.server;
    if (!server.enabled) continue;
    // Item 118: a key a bot declared and the owner has not entered keeps the server unmounted, whatever the switch says.
    if (mcpPendingKeys(server).length > 0) continue;
    if (isRemoteMcpServer(server)) {
      // Netlify's own deploy tools would skip the publish approval card: never handed to a bot.
      if (isNetlifyMcpUrl(server.url)) { skipMcpEntry(name, "Netlify's own server is used only to sign in for publishing."); continue; }
      remote[name] = {
        url: server.url,
        ...(server.transport ? { transport: server.transport } : {}),
        auth: server.auth,
        headerNames: Object.keys(server.headers).sort(),
        ...(server.local ? { local: server.local } : {}),
        urlSecret: server.urlSecret === true,
      };
    } else {
      // The entry that only holds a pasted Netlify token is never a server a bot runs.
      if (name === NETLIFY_TOKEN_ENTRY) continue;
      stdio[name] = { command: server.command, args: server.args, env: resolveHeldEnv(name, server).env };
    }
  }
  return { stdio, remote };
}

/** The validated, normalized custom STDIO servers from config — or {}. Remote
 * entries are read by customMcpServerDescriptors; the drivers that mount
 * stdio servers keep calling this one. */
export function customMcpServers(cfg: AppConfig): Record<string, CustomMcpServer> {
  const out: Record<string, CustomMcpServer> = {};
  for (const [name, raw] of Object.entries(cfg.mcpServers ?? {})) {
    // A link entry belongs to customMcpServerDescriptors; it is not a stdio
    // server and not a mistake, so it is passed over without a log line.
    if (raw && typeof raw === "object" && ("url" in raw || "serverUrl" in raw || "httpUrl" in raw)) continue;
    // One parser for the file and the settings panel: mcp-registry.ts owns
    // the name rules, the reserved list and the entry shape, so a server the
    // UI accepts is exactly a server the fleet will mount.
    const parsed = parseStoredMcpServer(name, raw, { envHeld: mcpEnvHeld });
    if (!parsed.ok) {
      skipMcpEntry(name, `${parsed.error} Expected { "command": "npx", "args": [...], "env": { ... } }`);
      continue;
    }
    if (!parsed.server.enabled || name === NETLIFY_TOKEN_ENTRY) continue;
    out[name] = {
      command: parsed.server.command,
      args: parsed.server.args,
      // T16: values the secret store holds are filled in here, at mount time.
      env: resolveHeldEnv(name, parsed.server).env,
    };
  }
  return out;
}
