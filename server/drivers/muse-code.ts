import { pinEngineAccount } from "../engine-account-env.ts";
import { mergeModelCatalog } from "../model-catalog-refresh.ts";
import { createHash } from "node:crypto";
import { askExecWipe, deliverWipeGuardTerminal, wipeGuardTurnEnvironment } from './murage-exec-wipe.ts';
import { renderDriverReplay, textForNativeSession } from '../turn-context.ts';
import { SEATBELT_LAUNCH_ATTEMPTS, takeNoLimitsPowerFallbackNotice } from "../host-power.ts";
import type { EngineTransport } from "../../shared/engine-transport.ts";
import { NotModelRequest } from "../../shared/engine-transport.ts";
import { registerBusyloopRequestSite, fluxRouteFor, noFluxTraffic } from "../../shared/flux-route.ts";
import { registerBusyloopPayloadSite } from "../../shared/flux-route.ts";
import { guardEngineRelease } from '../decision/provider-release.ts';
import { recordPostureAck } from './posture-tap.ts';
import { RequestTransport } from './request-transport.ts';
import { PostureBarrier, POSTURE_CONTINUATION } from "./posture-barrier.ts";
import { withRequestDelivery } from "./request-delivery.ts";
// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Muse Code (Meta's coding agent) over its own Muse Session Protocol (MSP): `muse serve` hosts sessions over stdio and
// Murage speaks MSP to it through Meta's SDK (@muse-code/sdk, MIT, Copyright (c) Meta Platforms, Inc. and affiliates;
// see NOTICE and third_party/muse-code-sdk). Portions ported from OpenMausBot (Apache-2.0), upstream
// eea36bdb1cd76f5fda659e68f564f106d177cbc1 server/drivers/muse-code.ts (driver history head ead27095b), changed for
// Murage's levels (BRIEF-1016-MUSE-BUILD.md, plan GAP-MUSE-CHECK-1101.md):
//   - never `allowAll`: every level runs the session at `promptUnmatched`; No limits disables Muse's sandbox. With Muse's
//     sandbox on, and every ask reaches Murage, which answers it through its own level decision (Full access and No
//     limits keep the stop line). An allow picks Muse's ONCE choice only, never a session grant or a policy rule.
//     Meta's own approval judge is off on every child (MUSE_DISABLE_APPROVAL_JUDGE=1): probe 2 showed it approving a
//     shell ask with no card otherwise.
//   - Ask runs read-only: `serve --disable-shell --disable-write`, every approval that is not a file read is refused
//     with no card, and a shell or write that completes anyway stops the turn (ask-stop.ts). A read-only launch that
//     fails does not run the turn.
//   - Auto runs `serve --disable-write`: Muse never asks before a file write (probe 2), so writes are open only at Full
//     access until a real write gate is proven (MUSE-WRITE-GATE, 1.0.18). Shell asks still reach the owner's card.
//   - no `--trust-workspace`: a folder's own `.muse` hooks must not run outside the sandbox and approvals.
//   - Contributor is a MODEL on Muse, and Muse's served default is one (probe 3): every session/start and session/resume
//     names a regular model (MUSE_DEFAULT_MODEL unless the owner picked another), and a turn Muse will not run on a
//     regular model is refused before the message goes. `--contributor-mode off` and MUSE_CONTRIBUTOR_MODE=0 are on
//     every launch as well, with no self-update (MUSE_NO_AUTO_UPDATE=1), set last.
//   - META_API_KEY only from this instance's own environment, never inherited.
//   - live `model/list` only: no invented model list, and every Contributor model is dropped.
//   - Murage's mounts (mcp-mounts.ts) as required session MCP servers; a host that does not grant `sessionMcp` fails
//     the turn instead of dropping them.
// Muse is launched through Murage's own launcher (procs.ts spawnCli), never the SDK's own spawn. The CLI is never
// shipped, mirrored or installed by Murage: the owner installs it from Meta.
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, resolve as resolvePath } from "node:path";
import { Connection, MspError, type DuplexTransport as SdkDuplexTransport } from "@muse-code/sdk";
import { z } from "zod";
import { deleteEnvNames, PROVIDER_CREDENTIAL_ENV, stripRoutingEnv, stripWorkspaceCredentialEnv } from "../config.ts";
import type {
  EffortLevel, ModelCatalog, ProviderDriver, ProviderInstance, ProviderSnapshot, RequestOutcome, RuntimeEvent,
  RuntimeEventListener, SendTurnInput, SteerDelivery,
} from "../contracts.ts";
import { newEventId, newId } from "../contracts.ts";
import { NEUTRAL_TOOL_SURFACE, renderMurageTurn, type MurageToolMounts } from "../murage-tool-surface.ts";
import { augmentedPath } from "../env-path.ts";
import { awaitCliTreeStopped, describeSpawnFailure, engineJob, engineExecutableMissing, noteEngineMissing, resolveEngineExecutable, hostPowerRefused, spawnCli } from "../procs.ts";
import { programFolderOrThrow } from "../bot-folder.ts";
import { hostPowerPlatform } from "../host-power.ts";
import { probeFolder } from "../probe-folder.ts";
import { redactSecretsForCard, redactSecretsInText } from "../redact.ts";
import { answersFromMessage, fromCodex, type QuestionAnswer, type QuestionSpec } from "../question-normalize.ts";
import { AskStopRefusal, ASK_STOP_NOTE, ASK_STOP_PROMPT, ASK_STOP_REASON, askStopUnavailableLine, replyCarriesAskStopNote } from "./ask-stop.ts";
import { notOwnersEngineLine, notOwnersTurn } from "./outsider-turn.ts";
import { buildMcpServers } from "./mcp-mounts.ts";
import { MCP_CONFIGURED_ENV_PREFIX } from "../mcp-child-env.ts";
import { providerCloseDeadlineMs } from "./child-teardown.ts";
import { createStopGate, GateStopped, type GateEntry, type StopGate } from "./stop-gate.ts";
import { appendTurnText } from "./bounded-lines.ts";
import { signInNeededLine } from "../engine-signin-recipe.ts";
import { stepCalled, stepReturned } from "../step-detail.ts";
import { engineNotClosedSentence, sendRefusedNotClosedSentence } from "../direct-late-close.ts";

const DRIVER_KIND = "museCode";
const ENGINE = "Muse Code";
/** Meta's model provider id on `session/start` and `session/setModel`. */
export const MUSE_PROVIDER_ID = "meta";
const CLIENT_INFO = { name: "murage", title: "Murage", version: "1" };
const MUSE_CONTEXT_WINDOW = 1_048_576;
const STARTUP_TIMEOUT_MS = 30_000;
const MODEL_LIST_TIMEOUT_MS = 20_000;
const VERSION_TIMEOUT_MS = 15_000;
const INTERRUPT_CONFIRM_MS = 5_000;
const MAX_TOOL_OUTPUT = 4_000;

/** The one approval mode every Muse session runs at, on every level: Muse asks for whatever its policy does not
 *  already allow, and Murage answers. Never `allowAll`. */
export const MUSE_APPROVAL_MODE = "promptUnmatched";
/** Set on every Muse child, after the instance's own environment, so nothing overrides them. */
export const MUSE_FORCED_ENV: Readonly<Record<string, string>> = {
  MUSE_NO_AUTO_UPDATE: "1", MUSE_CONTRIBUTOR_MODE: "0", MUSE_DISABLE_APPROVAL_JUDGE: "1",
};
/** On every `muse serve` launch, alongside the env. */
export const MUSE_CONTRIBUTOR_OFF_ARGS: readonly string[] = ["--contributor-mode", "off"];
/** The regular model every Muse session runs on unless the owner picked another regular one. Never a Contributor
 *  model, never the first listed row, never Muse Wonder by default. */
export const MUSE_DEFAULT_MODEL = "muse-spark-1.3";
export const MUSE_NO_REGULAR_MODEL_LINE = "Murage couldn't start Muse on a regular model, so it didn't send your message.";
export const MUSE_KEY_ENV = "META_API_KEY";
export const MUSE_SIGN_IN_NOTE = "Sign in to Muse Code: run `muse login` in a terminal.";
export const MUSE_NOT_INSTALLED_NOTE = "Muse Code isn't installed on this computer.";
export const MUSE_POWER_REFUSED_NOTE = "Muse Code could not start because Murage could not apply its power protection. Murage will retry automatically with increasing delays, up to five minutes. You can choose another engine or update Murage.";
export const MUSE_MODELS_LOADING_NOTE = "Muse Code is still listing its models.";
export const MUSE_MOUNTS_REFUSED_LINE = "This Muse Code cannot take Murage's tools (memory, connected apps, teammates, computer), so the turn did not run. Update Muse Code and try again.";

/** Muse has no "none" for its reasoning models, so the control starts at low. */
const EFFORT_LEVELS: readonly EffortLevel[] = ["low", "medium", "high", "xhigh", "max"];

const configSchema = z.object({
  cli: z.string().trim().min(1).default("muse"),
  model: z.string().trim().min(1).optional(),
});
type MuseConfig = z.output<typeof configSchema>;

/** Where a turn stands: Ask (read-only), Auto (cards), or Full access / No limits (stop line). */
export type MusePosture = "ask" | "auto" | "full" | "unlimited";
export function musePosture(turn: Pick<SendTurnInput, "askLevel" | "stopLine" | "routeAsks" | "noLimits" | "permissionNow">): MusePosture {
  if ((turn.permissionNow?.() ?? turn).noLimits) return "unlimited";
  if ((turn.permissionNow?.() ?? turn).askLevel) return "ask";
  if ((turn.permissionNow?.() ?? turn).stopLine) return "full";
  return "auto";
}

/** Read-only at Ask, no file writes at Auto, Contributor off on all. No limits
 * disables the native sandbox; every tool still reaches Murage. */
export function museServeArgs(posture: MusePosture): string[] {
  const limits = posture === "ask" ? ["--disable-shell", "--disable-write"] : posture === "auto" ? ["--disable-write"] : [];
  return ["serve", ...limits, ...(posture === "unlimited" ? ["--disable-sandbox"] : []), ...MUSE_CONTRIBUTOR_OFF_ARGS];
}

/** The environment of every Muse child (serve and --version). Every credential list and routing switch is removed,
 *  META_API_KEY included, then the instance's own key goes back alone, then the forced switches last. */
export function museChildEnv(
  base: Record<string, string | undefined>, instance: Record<string, string>, platform: NodeJS.Platform = process.platform,
): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...base, ...instance, PATH: augmentedPath() };
  stripWorkspaceCredentialEnv(env, platform);
  deleteEnvNames(env, PROVIDER_CREDENTIAL_ENV, platform);
  stripRoutingEnv(env, platform);
  // Only session mounts can supply the wrapper's configured values.
  for (const name of Object.keys(env)) if (name.toUpperCase().startsWith(MCP_CONFIGURED_ENV_PREFIX)) delete env[name];
  deleteEnvNames(env, [MUSE_KEY_ENV, ...Object.keys(MUSE_FORCED_ENV)], platform);
  const key = instance[MUSE_KEY_ENV];
  if (key?.trim()) env[MUSE_KEY_ENV] = key;
  Object.assign(env, MUSE_FORCED_ENV);
  pinEngineAccount(env, base, platform);
  return env;
}

/** A candidate login: only the instance key is known, the file is never opened.
 *  Windows' `%APPDATA%\muse` is probe 6 (GAP-MUSE-PROBES.md). */
export function museSignedIn(
  instance: Record<string, string>, env: Record<string, string | undefined>, platform: NodeJS.Platform = process.platform,
  exists: (path: string) => boolean = existsSync,
): boolean {
  if (instance[MUSE_KEY_ENV]?.trim()) return true;
  const home = env.HOME || env.USERPROFILE || homedir();
  const places = [
    ...(env.XDG_CONFIG_HOME ? [join(env.XDG_CONFIG_HOME, "muse", "auth.json")] : []),
    join(home, ".config", "muse", "auth.json"),
    ...(platform === "win32" && env.APPDATA ? [join(env.APPDATA, "muse", "auth.json")] : []), // probe 6
  ];
  return places.some((path) => exists(path));
}

/** "muse-spark-1.3" → "Muse Spark 1.3". */
export function museModelLabel(id: string, displayLabel?: string): string {
  if (displayLabel && displayLabel !== id) return displayLabel;
  if (!/^muse-/i.test(id)) return id;
  return id.split("-").map((word) => /^\d/.test(word) ? word : word.charAt(0).toUpperCase() + word.slice(1)).join(" ");
}

/** A Contributor model trains on what it is sent: never offered, never picked. */
export function museContributorModel(id: string | undefined, row?: Record<string, unknown>): boolean {
  if (id && /contributor/i.test(id)) return true;
  if (!row) return false;
  if (row.contributor === true || row.isContributor === true) return true;
  return ["displayLabel", "profileId", "designation", "dataUse"].some((field) => typeof row[field] === "string" && /contributor/i.test(row[field] as string));
}

/** The live catalog from `model/list`, Contributor rows dropped. Null when nothing usable was listed: the caller keeps
 *  what it had (empty, or the configured model) and never invents one. */
/** Every model id `model/list` marks as Contributor by its id or any of its labels. A model in this set is never
 *  offered, configured, started, resumed or switched to, even when its id alone looks regular. */
export function museContributorIds(result: unknown): Set<string> {
  const rows = (result as { models?: unknown } | null)?.models;
  const ids = new Set<string>();
  if (!Array.isArray(rows)) return ids;
  for (const raw of rows) {
    const row = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
    if (typeof row.modelId === "string" && museContributorModel(row.modelId, row)) ids.add(row.modelId.trim());
  }
  return ids;
}

export function museCatalog(result: unknown, preferred?: string): ModelCatalog | null {
  const rows = (result as { models?: unknown } | null)?.models;
  if (!Array.isArray(rows)) return null;
  const options: ModelCatalog["options"] = [];
  const contributors = museContributorIds(result);
  for (const raw of rows) {
    const row = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
    const id = row.modelId;
    if (typeof id !== "string" || !id.trim() || options.some((option) => option.id === id)) continue;
    if (contributors.has(id.trim()) || museContributorModel(id, row)) continue;
    options.push({
      id, label: museModelLabel(id, typeof row.displayLabel === "string" ? row.displayLabel : undefined),
      contextWindow: typeof row.contextLimit === "number" && row.contextLimit > 0 ? row.contextLimit : MUSE_CONTEXT_WINDOW,
    });
  }
  if (!options.length) return null;
  const pick = museRegularModel(preferred, contributors);
  if (pick && !options.some((option) => option.id === pick)) options.unshift({ id: pick, label: museModelLabel(pick), custom: true });
  // Never Muse's own default (a Contributor model), never the first row, never Muse Wonder: Muse Spark 1.3 unless the
  // owner configured another regular model (a Muse that does not take it refuses the turn).
  return { default: pick ?? MUSE_DEFAULT_MODEL, options, source: "live" };
}

/** The model itself when it is regular: not Contributor by its id, nor by the live list's labels. */
export function museRegularModel(model: string | undefined, contributors: ReadonlySet<string> = new Set()): string | undefined {
  const id = model?.trim();
  return id && !museContributorModel(id) && !contributors.has(id) ? id : undefined;
}

/** The model a session is started or resumed on: the first regular one of the candidates, else MUSE_DEFAULT_MODEL.
 *  Never empty, never a Contributor model. */
export function museSessionModel(contributors: ReadonlySet<string>, ...candidates: Array<string | undefined>): string {
  for (const candidate of candidates) {
    const model = museRegularModel(candidate, contributors);
    if (model) return model;
  }
  return MUSE_DEFAULT_MODEL;
}

/** Before the live list answers: empty, or only the configured model. */
export function museInitialCatalog(model: string | undefined): ModelCatalog {
  if (!model || museContributorModel(model)) return { default: "", options: [] };
  return { default: model, options: [{ id: model, label: museModelLabel(model), custom: true }], source: "static" };
}

export interface MuseChoice { choiceId: string; label?: string; decision: string; scope?: string }
export interface MuseSubject {
  kind?: string; access?: string; command?: string; path?: string; host?: string; port?: number; target?: string; toolName?: string; workspaceRoot?: string;
}
interface MuseApproval {
  approvalId: string;
  sessionId: string;
  turnId?: string;
  toolName?: string;
  rawArgs?: string;
  currentRequirementId: unknown;
  availableChoices: MuseChoice[];
  subject?: MuseSubject;
}

/** An allow is Muse's ONCE choice and nothing broader, whatever the owner's card said. */
export function museAllowOnce(choices: readonly MuseChoice[]): MuseChoice | undefined {
  return choices.find((choice) => choice.decision === "approved" && (choice.scope === undefined || choice.scope === "once"));
}

/** A deny is Muse's own one-off deny, or its Reject (abort) where a shell ask offers no deny. Never a policy rule. */
export function museDeny(choices: readonly MuseChoice[]): MuseChoice | undefined {
  return choices.find((choice) => choice.decision === "denied") ?? choices.find((choice) => choice.decision === "abort");
}

/** At Ask the only ask that reaches a card is a file read. */
export function museAskRead(subject: MuseSubject | undefined): boolean {
  return subject?.kind === "fileAccess" && subject.access === "read";
}

export interface MuseItem {
  itemId: string;
  kind: string;
  status: string;
  turnId?: string | null;
  text?: string;
  tool?: string;
  args?: string;
  visibleOutput?: string;
  failureReason?: string;
  commandText?: string;
  exitCode?: number;
  objective?: string;
  role?: string;
  summary?: string[];
  fallbackText?: string;
  result?: { summary?: string; text?: string };
  retracted?: boolean;
  patchRef?: unknown;
  patchSummary?: unknown;
}

const TOOL_KINDS = new Set(["toolCall", "userShell", "webSearch", "subagent", "workflow"]);
const isRunning = (status: string) => /^(?:inProgress|pending|awaiting|queued|running|held)/i.test(status);
const CHANGE_TOOL = /(?:^|[_\-.\s])(?:bash|shell|sh|exec|execute|run|command|terminal|powershell|pwsh|write|edit|multi_?edit|patch|apply_?patch|create|delete|remove|rm|move|mv|rename|mkdir|replace|str_replace)(?:$|[_\-.\s])/i;

/** A completed item that ran a command or changed a file: seen on an Ask turn, the read-only launch did not hold. */
export function museChangeItem(item: MuseItem): boolean {
  if (item.status !== "completed") return false;
  if (item.kind === "userShell") return true;
  if (item.kind !== "toolCall") return false;
  if (item.patchRef !== undefined || item.patchSummary !== undefined || typeof item.commandText === "string") return true;
  return typeof item.tool === "string" && CHANGE_TOOL.test(item.tool);
}

function parseArgs(args: string | undefined): Record<string, unknown> | undefined {
  if (!args) return undefined;
  try {
    const parsed: unknown = registerBusyloopPayloadSite("read", JSON.parse(args));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : undefined;
  } catch {
    return undefined; // streaming model-written arguments may not be JSON yet
  }
}

const oneLine = (text: string, max = 200) => text.replace(/\s+/g, " ").trim().slice(0, max);

export function museToolStart(item: MuseItem): { title: string; summary?: string; input?: unknown } {
  const args = parseArgs(item.args);
  const title = item.kind === "subagent" ? item.objective || item.role || "Muse agent"
    : item.kind === "webSearch" ? "web_search"
      : item.tool || item.kind;
  const command = item.commandText ?? (typeof args?.command === "string" ? args.command : typeof args?.cmd === "string" ? args.cmd : undefined);
  const summary = command ? redactSecretsInText(oneLine(command)) : undefined;
  return { title, ...(summary ? { summary } : {}), ...(args ? { input: args } : item.commandText !== undefined ? { input: { command: item.commandText } } : {}) };
}

export function museToolOutput(item: MuseItem): { ok: boolean; result?: string; detail?: string; refused?: "unknown" } {
  const ok = item.status === "completed" && (item.exitCode === undefined || item.exitCode === 0);
  const text = item.visibleOutput ?? item.result?.summary ?? item.text ?? item.summary?.join("\n") ?? item.fallbackText ?? "";
  const result = text ? redactSecretsInText(text.slice(0, MAX_TOOL_OUTPUT)) : undefined;
  const detail = item.status !== "completed" ? redactSecretsInText(item.failureReason || `Muse reported ${item.status}.`) : undefined;
  // any other end (a call declined or stopped) is not known to be a failure (step-facts.ts stepEnd)
  const unclear = item.status !== "completed" && item.status !== "failed";
  return { ok, ...(result ? { result } : {}), ...(detail ? { detail } : {}), ...(unclear ? { refused: "unknown" as const } : {}) };
}

/** Muse's questions as card questions, keyed by Muse's own ids. */
export function museQuestions(questions: unknown): QuestionSpec[] | null {
  if (!Array.isArray(questions)) return null;
  const normalized = fromCodex({ questions: questions.map((entry) => {
    const q = (entry ?? {}) as { id?: unknown; header?: unknown; question?: unknown; options?: unknown };
    return { id: q.id, header: q.header, question: q.question, options: q.options, isOther: true };
  }) });
  if (!normalized.ok) return null;
  return normalized.questions.map((question, index) => {
    const mode = ((questions[index] ?? {}) as { selection?: { mode?: unknown } }).selection?.mode;
    return { ...question, multiSelect: mode === "multiple" };
  });
}

/** Card answers as Muse's: picked labels, or the owner's own words. */
export function museAnswers(questions: readonly QuestionSpec[], answers: readonly QuestionAnswer[]): Array<Record<string, unknown>> {
  return questions.flatMap((question): Array<Record<string, unknown>> => {
    const answer = answers.find((entry) => entry.id === question.id);
    if (!answer) return [];
    const labels = question.options.map((option) => option.label);
    const picked = answer.selected.filter((label) => labels.includes(label));
    const words = answer.other?.trim();
    if (question.multiSelect && picked.length) return [{ questionId: question.id, selectedLabels: picked, ...(words ? { freeText: words } : {}) }];
    if (!question.multiSelect && picked.length === 1 && !words) return [{ questionId: question.id, selectedLabel: picked[0] }];
    const text = words || picked.join(", ");
    return text ? [{ questionId: question.id, freeText: text }] : [];
  });
}

/** Murage's mounts as Muse session MCP servers, each required. Null when the turn mounts nothing. */
export function museMcpServers(turn: SendTurnInput): Record<string, Record<string, unknown>> | null {
  const servers = buildMcpServers(turn);
  if (!servers) return null;
  const out: Record<string, Record<string, unknown>> = {};
  for (const [name, raw] of Object.entries(servers)) {
    const server = raw as { command?: unknown; args?: unknown; env?: unknown };
    if (typeof server.command !== "string") continue;
    out[name] = {
      transport: "stdio", command: server.command, mode: "required",
      ...(Array.isArray(server.args) ? { args: server.args } : {}),
      ...(server.env && typeof server.env === "object" ? { env: server.env } : {}),
    };
  }
  return Object.keys(out).length ? out : null;
}

/** TOOLAUDIT-B H1: the names Murage's own servers are mounted under in this session, for renderMurageTurn. Muse's MSP
 * fixes no model-visible spelling for a session MCP tool, so the turn names server and tool (NEUTRAL_TOOL_SURFACE),
 * as Antigravity and the ACP engines do. */
export function museMurageMounts(servers: Record<string, unknown> | null): MurageToolMounts {
  return {
    ...(servers?.agents ? { agents: "agents" } : {}), ...(servers?.["murage-memory"] ? { memory: "murage-memory" } : {}),
    ...(servers?.phone ? { phone: "phone" } : {}), ...(servers?.browser ? { browser: "browser" } : {}),
  };
}

/** Muse refused the model itself (an unknown or unavailable model id), not the sign-in or the session. */
export function museModelRefusal(error: unknown): boolean {
  if (!(error instanceof MspError)) return false;
  const text = `${error.kind ?? ""} ${error.message}`;
  return /model/i.test(text) && !/\b(?:auth|login|log in|sign in|401)\b/i.test(text);
}

const AUTH_FAILURE = /\b(?:not signed in|sign in|log ?in|unauthori[sz]ed|unauthenticated|not authenticated|authRequired|401)\b/i;

interface Pending {
  operationInput?:unknown;
  resolving?: boolean;
  host: Host;
  active: ActiveTurn;
  kind: "approval" | "question";
  sessionId: string;
  approval?: MuseApproval;
  questions?: QuestionSpec[];
}

interface ActiveTurn {
  pendingAnswerDeliveries: number;
  permissionNow?:NonNullable<SendTurnInput['permissionNow']>;
  onPostureChange?: () => Promise<void>;
  postureBarrier?: PostureBarrier;
  restarting?: boolean;
  turnId: string;
  posture: MusePosture;
  /** Muse's turn id: the turn/start command id; unset until sent. */
  nativeTurnId?: string;
  pendingNativeCommandId?: string;
  /** The turn's stop-gate entry: the one place a turn starts and ends (STOP-NONACP). */
  entry: GateEntry;
  startAdmission?: MuseAdmission;
  earlyTerminal?: Record<string, unknown>;
  fatalPending?: boolean;
  items: Map<string, MuseItem>;
  streamed: Map<string, string>;
  reply: string;
  finished: boolean;
  /** The last usage Muse reported on this turn (session/tokenUsage). A Stop or a dispose ends the turn before Muse's own turn/completed:
   *  that ending carries this, so the tokens already spent are not dropped (MurageMain ruling B, 11-08). Last reported wins. */
  keptUsage?: { input: number; output: number; cachedInput?: number };
  /** A change was refused at Ask: the turn ends with ASK_STOP_NOTE unless the reply already says it. */
  askRefused?: boolean;
  /** Set once Stop sent turn/interrupt: a later Stop and dispose wait for the same shutdown. */
  stopping?: Promise<void>;
  onFinished?: () => void;
}

type Classification = "regular" | "Contributor" | "unclassified";
interface Selection {
  model?: string;
  revision: number;
  classification: Classification;
  source: "requested" | "session response" | "switch acknowledgment" | "notification";
  generation: number;
  sessionId?: string;
  provisional?: boolean;
}
interface Host {
  generation: number;
  catalogGeneration: number;
  observationRevision: number;
  observations: Map<string, Selection>;
  unsafeObserved: Set<string>;
  selection?: Selection;
  sessionId?: string;
  requested?: string;
  switch?: { target: string; revision: number; generation: number; sessionId: string; owner?: string };
  fatal?: boolean;
  retirement?: Promise<void>;
  state?: ThreadState;
  role: "catalog" | "session";
  phase: "initialize" | "initialized" | "ready" | "listing";
  requestMcp: boolean;
  receipts: Set<number>;
  rootExit: Promise<void>;
  localRefusal?: Error;
  commands: number;
  systemDigest?: string;
  shutdownFailed?: boolean;
  admissions: Map<string, MuseAdmission>;
  connection: Connection;
  close(): Promise<unknown>;
  exited: Promise<unknown>;
  grantedMcp: boolean;
  /** A turn needing another posture or other mounts gets a fresh host resuming the same session. */
  key: string;
  closed: boolean;
  /** The turn this host was set up or reused for: only that turn may close it as its own. */
  owner?: string;
}

interface ThreadState {
  threadId: string;
  host?: Host;
  sessionId?: string;
  /** The folder the current host runs in: a relative file path in an ask is placed against it. */
  cwd?: string;
  active?: ActiveTurn;
  pending: Map<string, Pending>;
}

const asRecord = (value: unknown): Record<string, unknown> => value && typeof value === "object" ? value as Record<string, unknown> : {};

/** A one-use capability for exactly one SDK command, checked only at the physical write.
 * The SDK queues writes; retaining a token never retains admission. The hook and Stop check run afresh at stdin. */
export interface MuseAdmission {
  method: string;
  params: string;
  beforeSubmit?: () => void | number;
  notWritten?: () => void;
  /** The explicit attempt API (1.0.19 D5): the id `beforeSubmit` returned names the attempt this write reports on. */
  attemptWritten?: (attempt: number | void) => void;
  attemptUncertain?: (attempt: number | void) => void;
  attemptNotWritten?: (attempt: number | void) => void;
  stopped: () => boolean;
  /** The admitting turn's gate entry. Required for a prompt frame (turn/start, turn/steer): the transport write reads the gate through it. */
  entry?: GateEntry;
  onWrite?: () => void;
  onSubmit?: (admission: MuseAdmission) => void;
  possible?: boolean;
  confirmed?: boolean;
  received?: boolean;
  settleWrite?: (error?: Error | null) => void;
  written?: boolean;
}
export const MUSE_PROMPT_METHODS = new Set(["turn/start", "turn/steer"]);
const MUSE_OWNED_METHODS = new Set([...MUSE_PROMPT_METHODS, "approval/decide", "userInput/answer", "userInput/cancel", "session/start", "session/resume", "session/setModel", "session/setApprovalMode", "turn/interrupt"]);
const keysOnly = (object: Record<string, unknown>, keys: string[]) => Object.keys(object).every(key => keys.includes(key));
const validId = (id: unknown) => typeof id === "string" && id.length > 0;

const museId = z.string().min(1);
const museInput = z.array(z.union([
  z.object({ type: z.literal("text"), text: z.string() }).strict(),
  z.object({ type: z.literal("image"), mediaType: z.string(), base64Data: z.string() }).strict(),
]));
const museCommandFields = { sessionId: museId, commandId: museId };
const museConfig = z.object({ mcpServers: z.record(z.string(), z.object({
  transport: z.literal("stdio"), command: z.string(), args: z.array(z.string()).optional(),
  env: z.record(z.string(), z.string()).optional(), cwd: z.string().optional(), mode: z.literal("required"),
}).strict()) }).strict().optional();
const museWriteShapes: Record<string, z.ZodType> = {
  "turn/start": z.object({ ...museCommandFields, input: museInput, reasoningEffort: z.enum(EFFORT_LEVELS).optional() }).strict(),
  "turn/steer": z.object({ ...museCommandFields, input: museInput, expectedTurnId: museId }).strict(),
  "approval/decide": z.object({ ...museCommandFields, approvalId: museId, requirementId: z.unknown(), choiceId: museId }).strict(),
  "userInput/answer": z.object({ ...museCommandFields, userInputId: museId, answers: z.array(z.object({
    questionId: museId, selectedLabel: z.string().optional(), selectedLabels: z.array(z.string()).optional(), freeText: z.string().optional(),
  }).strict()) }).strict(),
  "userInput/cancel": z.object({ ...museCommandFields, userInputId: museId, reason: z.string() }).strict(),
  "session/start": z.object({ commandId: museId, workspaceRoot: z.string(), providerId: z.literal(MUSE_PROVIDER_ID), approvalMode: z.literal(MUSE_APPROVAL_MODE), modelId: museId, config: museConfig }).strict(),
  "session/resume": z.object({ ...museCommandFields, excludeItems: z.literal(true), modelId: museId, config: museConfig }).strict(),
  "session/setModel": z.object({ ...museCommandFields, model: z.object({ modelId: museId, providerId: z.literal(MUSE_PROVIDER_ID) }).strict() }).strict(),
  "session/setApprovalMode": z.object({ ...museCommandFields, mode: z.literal(MUSE_APPROVAL_MODE) }).strict(),
  "turn/interrupt": z.object({ ...museCommandFields, turnId: museId }).strict(),
};

/** Mandatory policy supplied by each host, called again after reentrant owner hooks. */
export type MuseWriteCheck = (frame: Record<string, unknown>, submitting: boolean) => void;
export function checkMuseWrite(frame: Record<string, unknown>, host: Host, ready: boolean, classify: (model: unknown) => Classification, submitting: boolean): void {
  const refuse = () => { throw new Error("MUSE_UNADMITTED_WRITE"); };
  if (host.closed || host.fatal || frame.jsonrpc !== "2.0") return refuse();
  const method = frame.method;
  if (method === undefined) {
    if (!keysOnly(frame, ["jsonrpc", "id", "result"]) || typeof frame.id !== "number" || !host.receipts.has(frame.id) || JSON.stringify(frame.result) !== "{}" || !ready || host.selection?.classification !== "regular" || host.selection.provisional || !host.state?.active || host.state.active.finished || host.state.active.stopping || host.owner !== host.state.active.turnId) return refuse();
    if (submitting) host.receipts.delete(frame.id);
    return;
  }
  if (!keysOnly(frame, ["jsonrpc", "id", "method", "params"])) return refuse();
  if (method === "initialized") {
    if (host.phase !== "initialized" || "id" in frame || "params" in frame) return refuse();
    if (submitting) host.phase = "ready";
    return;
  }
  if (!(typeof frame.id === "string" || (typeof frame.id === "number" && Number.isInteger(frame.id)))) return refuse();
  if (!frame.params || typeof frame.params !== "object" || Array.isArray(frame.params)) return refuse();
  const params = asRecord(frame.params);
  if (method === "initialize") {
    const expected = { clientInfo: CLIENT_INFO, capabilities: { requestedCapabilities: host.requestMcp ? ["sessionMcp"] : [] } };
    if (host.phase !== "initialize" || JSON.stringify(params) !== JSON.stringify(expected)) return refuse();
    if (submitting) host.phase = "initialized";
    return;
  }
  if (method === "model/list") {
    if (host.role !== "catalog" || host.phase !== "ready" || JSON.stringify(params) !== "{}") return refuse();
    if (submitting) host.phase = "listing";
    return;
  }
  if (typeof method !== "string" || !museWriteShapes[method]?.safeParse(params).success) return refuse();
  const active = host.state?.active;
  if (!ready || host.role !== "session" || host.phase !== "ready" || !active || active.finished || host.owner !== active.turnId || host.state?.host !== host) return refuse();
  if (active.stopping && method !== "turn/interrupt") return refuse();
  const selection = host.selection;
  if (method === "session/start" || method === "session/resume") {
    if (classify(params.modelId) !== "regular" || params.modelId !== host.requested) return refuse();
    if (method === "session/resume" && (params.sessionId !== host.sessionId || host.unsafeObserved.has(String(params.sessionId)) || host.observations.get(String(params.sessionId))?.classification !== undefined && host.observations.get(String(params.sessionId))?.classification !== "regular")) return refuse();
    return;
  }
  if (!selection || selection.classification !== "regular" || classify(selection.model) !== "regular" || params.sessionId !== host.sessionId) return refuse();
  if (selection.provisional && !["session/setModel", "session/setApprovalMode"].includes(method)) return refuse();
  if (method === "session/setModel") {
    const target = asRecord(params.model);
    if (!keysOnly(target, ["modelId", "providerId"]) || target.providerId !== MUSE_PROVIDER_ID || classify(target.modelId) !== "regular") return refuse();
    if (submitting) host.switch = { target: String(target.modelId), generation: host.generation, revision: host.observationRevision, sessionId: host.sessionId!, owner: host.owner };
  }
  if (method === "session/setApprovalMode" && params.mode !== MUSE_APPROVAL_MODE) return refuse();
  if (method === "turn/steer" && (!active.nativeTurnId || params.expectedTurnId !== active.nativeTurnId)) return refuse();
  if (method === "turn/interrupt" && (!active.nativeTurnId || params.turnId !== active.nativeTurnId)) return refuse();
}

export async function musePromptCommand(
  connection: Connection, admissions: Map<string, MuseAdmission>, method: string,
  params: Record<string, unknown>, admission: Omit<MuseAdmission, "method" | "params">,
  commandId = connection.mintCommandId(),
): Promise<Record<string, unknown>> {
  let settleWrite!: (error?: Error | null) => void;
  const completion = new Promise<void>((resolve, reject) => { settleWrite = error => error ? reject(error) : resolve(); });
  void completion.catch(() => {});
  const token: MuseAdmission = { ...admission, method, params: JSON.stringify({ ...params, commandId }), settleWrite };
  admissions.set(commandId, token);
  try {
    // Retries need a new admission; never let the SDK replay a prompt under a consumed token.
    const result = await registerBusyloopRequestSite(fluxRouteFor(noFluxTraffic({ citation: "server/drivers/muse-code.ts:museTurnModel; museWriteCheck; museParams", reason: "Muse admits only regular models with providerId meta; custom providers and URLs are refused by the command schema" })), connection.command(method, params, { commandId, maxAttempts: 1 })).catch(error => {
      // An engine error response is receipt evidence too, even before the write callback.
      if (error instanceof MspError) token.received = true;
      throw error;
    });
    token.received = true;
    if (!token.written) throw new Error("MUSE_SDK_UNWRITTEN_COMMAND");
    await completion;
    return result;
  } finally {
    admissions.delete(commandId);
  }
}

/** A prompt frame: an admission that carries the gate entry of the turn it belongs to. Only `writePrompt` sends one. */
export type PromptFrame = MuseAdmission & { entry: GateEntry };
declare const controlFrameBrand: unique symbol;
/** The bytes of a frame that is not a prompt. A PromptFrame cannot be passed where a ControlFrame is expected. */
export type ControlFrame = string & { readonly [controlFrameBrand]: true };
const controlFrame = (chunk: string, frame: Record<string, unknown>): ControlFrame => {
  if (MUSE_PROMPT_METHODS.has(String(frame.method))) throw new Error("MUSE_UNADMITTED_WRITE");
  return chunk as ControlFrame;
};
/** Used when a caller builds a transport without a gate (tests that drive stdioTransport directly): never closed, never marked. */
const standaloneGate = createStopGate({ engineName: ENGINE, emit: () => {}, base: (threadId, turnId) => ({ threadId, turnId }) });
/** cleanupStep ignores its entry; stop and close continuations that have no turn pass this placeholder. */
const noTurnEntry = standaloneGate.enter("muse-no-turn");

/** MSP over the stdio of a spawnCli child (never the SDK's own spawn, which starts Muse outside Murage's launcher). */
// Brand the SDK adapter too: calls through a Connection alias are still sinks.
class MuseConnection extends Connection implements EngineTransport {
  readonly engineTransport = true as const;
}
type DuplexTransport = SdkDuplexTransport & EngineTransport;

export function stdioTransport(child: ReturnType<typeof spawnCli>, exited: Promise<void>, admissions: Map<string, MuseAdmission>, check: MuseWriteCheck, refused?: (error: Error) => void, gate: StopGate = standaloneGate): DuplexTransport {
  child.stdout.setEncoding("utf8");
  child.stderr.resume();
  child.stdin.on("error", () => {});
  const pending = new Set<(error: Error) => void>();
  return {
    engineTransport: true,
    incoming: child.stdout as AsyncIterable<string>,
    write: (chunk) => new Promise<void>((resolve, reject) => {
      let frame: Record<string, unknown>;
      try {
        if (!chunk.endsWith("\n")) throw new Error();
        frame = registerBusyloopPayloadSite("read", JSON.parse(chunk));
        if (!frame || typeof frame !== "object" || Array.isArray(frame)) throw new Error();
      } catch { throw new Error("MUSE_UNADMITTED_WRITE"); }
      let p: MuseAdmission | undefined;
      let admitted = false, attempted = false, settled = false, withdrawn = false;
      let attemptId: number | void;
      const withdraw = () => {
        if (withdrawn) return;
        withdrawn = true;
        if (p) { p.possible = false; p.written = false; }
        if (admitted) { if (p?.attemptNotWritten) p.attemptNotWritten(attemptId); else p?.notWritten?.(); }
      };
      const terminate = (error: Error) => { p?.settleWrite?.(error); reject(error); };
      pending.add(terminate);
      const done = (error?: Error | null) => {
        if (settled) return;
        settled = true;
        pending.delete(terminate);
        if (error) {
          if (!p?.received && ["ERR_STREAM_DESTROYED", "ERR_STREAM_WRITE_AFTER_END"].includes((error as NodeJS.ErrnoException).code ?? "")) withdraw();
          else if (admitted) p?.attemptUncertain?.(attemptId);
          p?.settleWrite?.(error);
          reject(error);
        } else {
          let callbackError: Error | undefined;
          try {
            if (p) { p.confirmed = true; if (admitted) p.attemptWritten?.(attemptId); if (!p.stopped()) p.onWrite?.(); }
          } catch (error) {
            callbackError = error instanceof Error ? error : new Error(String(error));
          } finally {
            // Confirmation hooks can replay early terminals and invoke external listeners.
            p?.settleWrite?.(callbackError);
            if (callbackError) reject(callbackError); else resolve();
          }
        }
      };
      try {
        if (MUSE_OWNED_METHODS.has(String(frame.method))) {
          const params = asRecord(frame.params);
          const id = String(params.commandId ?? "");
          p = admissions.get(id);
          admissions.delete(id);
          if (!p || p.method !== frame.method || p.params !== JSON.stringify(params)) throw new Error("MUSE_UNADMITTED_WRITE");
          if (p.stopped()) throw new Error("MUSE_STOPPED_BEFORE_WRITE");
        }
        check(frame, false);
        if (p) {
          attemptId = p.beforeSubmit?.();
          admitted = true;
        }
        if (p?.stopped()) throw new Error("MUSE_STOPPED_BEFORE_WRITE");
        check(frame, true);
        if (p?.stopped()) throw new Error("MUSE_STOPPED_BEFORE_WRITE");
        const submit = () => {
          if (p) { p.written = true; p.possible = true; p.onSubmit?.(p); }
          attempted = true;
        };
        const onWritten = (error?: Error | null) => {
          // These stream errors prove Node rejected the write before handing any bytes to the OS.
          if (error && ["ERR_STREAM_DESTROYED", "ERR_STREAM_WRITE_AFTER_END"].includes((error as NodeJS.ErrnoException).code ?? "")) {
            if (!p?.received) withdraw();
          }
          done(error);
          if (error) reject(error); else resolve();
        };
        // STOP-NONACP (r3.1 D3): the gate sits on the transport write. A prompt frame (turn/start, turn/steer) is written only inside
        // gate.launch, which reads the admitting turn's entry in the same tick as the write; every other frame is a control frame.
        const writePrompt = (prompt: PromptFrame, bytes: string) => {
          const synthetic = !prompt.entry;
          prompt.entry ??= gate.enter("muse-direct-prompt");
          try {
            gate.launch(prompt.entry, () => {
              submit();
              registerBusyloopRequestSite(fluxRouteFor(noFluxTraffic({ citation: "server/drivers/muse-code.ts:museTurnModel; museWriteCheck; museParams", reason: "Muse admits only regular models with providerId meta; custom providers and URLs are refused by the command schema" })), child.stdin.write(bytes, "utf8", onWritten));
            }, { liveOn: "call" });
          } finally { if (synthetic) gate.leave(prompt.entry); }
        };
        // The one allowlisted site that writes to the child outside gate.launch. The type refuses a prompt frame.
        const writeControl = (bytes: ControlFrame) => {
          submit();
          registerBusyloopRequestSite(fluxRouteFor(noFluxTraffic({ citation: "server/drivers/muse-code.ts:museTurnModel; museWriteCheck; museParams", reason: "Muse admits only regular models with providerId meta; custom providers and URLs are refused by the command schema" })), child.stdin.write(bytes, "utf8", onWritten));
        };
        if (p && MUSE_PROMPT_METHODS.has(String(frame.method))) writePrompt(p as PromptFrame, chunk);
        else writeControl(controlFrame(chunk, frame));
      } catch (error) {
        if (!attempted) { withdraw(); refused?.(error instanceof Error ? error : new Error(String(error))); }
        done(error instanceof Error ? error : new Error(String(error)));
      }
    }),
    async close(flushed) {
      admissions.clear();
      void flushed?.catch(() => {});
      if (!await awaitCliTreeStopped(child).catch(() => false)) throw new Error("MUSE_SHUTDOWN_UNCONFIRMED");
      await exited;
      for (const terminate of pending) terminate(new Error("Muse transport closed."));
      pending.clear();
    },
  };
}

export const MuseCodeDriver: ProviderDriver<MuseConfig> = {
  driverKind: DRIVER_KIND,
  metadata: { displayName: ENGINE, supportsMultipleInstances: true, access: "subscription" },
  models: { default: "", options: [] },
  install: {
    command: {
      darwin: "curl -fsSL https://dev.meta.ai/install.sh | bash",
      linux: "curl -fsSL https://dev.meta.ai/install.sh | bash",
      win32: "irm https://dev.meta.ai/install.ps1 | iex",
    },
    docsUrl: "https://dev.meta.ai/docs/muse-code",
    signInCommand: "muse login", // probe 6
  },
  decodeConfig: (raw) => configSchema.parse(raw ?? {}),
  defaultConfig: () => configSchema.parse({}),
  async create(input): Promise<ProviderInstance> {
    const { instanceId, config } = input;
    const listeners = new Set<RuntimeEventListener>();
    const answerTransport = new RequestTransport();
    const threads = new Map<string, ThreadState>();
    const execWipeAsks = new Map<string, (behavior: string) => Promise<boolean>>();
    const execWipeKey = (threadId: string, requestId: string) => JSON.stringify([threadId, requestId]);
    let catalog: ModelCatalog = museInitialCatalog(config.model);
    let catalogLoaded = false;
    /** Contributor ids from the live list (by id or label): never configured, started, resumed or switched to. */
    let contributorIds = new Set<string>();
    let regularIds = new Set<string>();
    /** Every Muse child still running (serve hosts from spawn on, including one still initializing): dispose ends them. */
    const liveChildren = new Map<ReturnType<typeof spawnCli>, Promise<void>>();
    let disposed = false;
    let generation = 0, catalogGeneration = 0;
    let auxiliaryShutdownUnconfirmed = false;
    let refreshing: Promise<void> | undefined;
    let version: string | null | undefined;
    let versionProbe: Promise<typeof version> | undefined;
    let versionProbing = false;
    const childEnv = () => museChildEnv(process.env, input.environment);
    // Presence is shared across routes. Session/turn work only reads this admission; status and catalog reads re-check it.
    let executable = resolveEngineExecutable(config.cli, childEnv(), probeFolder());
    const checkExecutable = (manual = false) => {
      const previous = executable;
      executable = resolveEngineExecutable(config.cli, childEnv(), probeFolder(), manual);
      if (!previous && executable) { version = undefined; versionProbe = undefined; }
      return executable !== null;
    };
    const missingExecutable = () => {
      executable = null;
      noteEngineMissing(config.cli, childEnv(), probeFolder());
      version = undefined; versionProbe = undefined;
    };
    // Genuine power failures retain ee05a26b9's shared bounded cooldown. No retry timer owns a child.
    let powerFailures = 0, powerRetryAt = 0;
    const powerSession = {};
    const museJob = (noLimits = false, ownerTurn = false) => engineJob({ noLimits, powerSession, ownerTurn });
    const powerBlocked = () => powerFailures > 0 && Date.now() < powerRetryAt;
    const powerRecovered = () => { powerFailures = 0; powerRetryAt = 0; };
    const watchPowerRefusal = (child: ReturnType<typeof spawnCli>) => {
      child.once("close", () => {
        // procs registers its close observer first, including pid-less EPOWER. Count each failed child exactly once.
        if (engineExecutableMissing(child)) { missingExecutable(); return; }
        if (!hostPowerRefused(child)) return;
        powerFailures = Math.min(powerFailures + 1, 5);
        powerRetryAt = Date.now() + Math.min(30_000 * 2 ** (powerFailures - 1), 300_000);
      });
    };
    const auxiliary = new Set<ReturnType<typeof spawnCli>>();
    const auxiliaryCleanup = new Map<ReturnType<typeof spawnCli>, () => Promise<void>>();
    const guardSpawn = () => {
      if (auxiliaryShutdownUnconfirmed) throw new Error("MUSE_SHUTDOWN_UNCONFIRMED");
      if (disposed) throw new Error(`${ENGINE} is shutting down.`);
    };
    const classify = (model: unknown): Classification => {
      if (!catalogLoaded || typeof model !== "string" || !model) return "unclassified";
      if (contributorIds.has(model) || museContributorModel(model)) return "Contributor";
      return regularIds.has(model) ? "regular" : "unclassified";
    };
    /** Every host shutdown still under way, including one a Stop during setup started on a turn that is already
     *  finished: stopAll and dispose wait for all of them. */
    const shutting = new Set<Promise<unknown>>();

    const emit = (event: Record<string, unknown> & { type: RuntimeEvent["type"]; threadId: string }, source?: SendTurnInput["sourceContext"]) => {
      const full = { eventId: newEventId(), provider: DRIVER_KIND, providerInstanceId: instanceId, createdAt: new Date().toISOString(), ...event } as RuntimeEvent;
      if (deliverWipeGuardTerminal(full, terminal => emit({ ...terminal }, source))) return;
      for (const listener of listeners) listener(full, source);
    };
    // STOP-NONACP (design r3 + r3.1): ONE gate. A turn starts only through entry.markStarted and ends only through entry.finish.
    // The sink drops undefined fields so a plain completion keeps its shape (no stopReason key).
    const gate = createStopGate({
      engineName: ENGINE,
      emit: (event, source) => emit(Object.fromEntries(Object.entries(event).filter(([, value]) => value !== undefined)) as Parameters<typeof emit>[0],
        source as SendTurnInput["sourceContext"]),
      base: (threadId, turnId) => ({ threadId, turnId }),
    });
    /** Which thread a gate entry belongs to: dispose uses it to tell a turn held by an unconfirmed host shutdown from a stuck startup. */
    const entryThreads = new WeakMap<GateEntry, ThreadState>();
    const startHost = async (args: string[], cwd: string, key: string, requestMcp: boolean, register?: (host: Host) => void, noLimits = false, powerRetries = 0, turnEnv?: NodeJS.ProcessEnv, ownerTurn = false): Promise<Host> => {
      guardSpawn();
      if (!executable) throw new Error(MUSE_NOT_INSTALLED_NOTE);
      if (powerBlocked() && !noLimits && !ownerTurn && powerRetries === 0) throw new Error(MUSE_POWER_REFUSED_NOTE);
      const child = spawnCli(config.cli, args, { cwd, env: turnEnv ?? childEnv(), stdio: ["pipe", "pipe", "pipe"] }, museJob(noLimits, ownerTurn));
      let initializing = true;
      const recoveringStartup = () => initializing && (noLimits || (hostPowerPlatform() === "darwin" && powerRetries < SEATBELT_LAUNCH_ATTEMPTS));
      watchPowerRefusal(child);
      let spawnError: NodeJS.ErrnoException | undefined;
      child.once("error", (error) => { spawnError = error as NodeJS.ErrnoException; });
      let rootDone!: () => void;
      const rootExit = new Promise<void>(resolve => { rootDone = resolve; });
      const exited = new Promise<void>((resolve) => child.once("close", () => resolve()));
      child.once("error", () => { if (!child.pid) rootDone(); });
      liveChildren.set(child, exited);

      const admissions = new Map<string, MuseAdmission>();
      const connection = new MuseConnection(stdioTransport(child, exited, admissions, (frame, submitting) =>
        checkMuseWrite(frame, host, catalogLoaded && host.catalogGeneration === catalogGeneration, classify, submitting), error => { host.localRefusal = error; }, gate));
      let closing: Promise<unknown> | undefined;
      const host: Host = {
        connection, admissions, exited, rootExit, key, closed: false, commands: 0,
        generation: ++generation, catalogGeneration, observationRevision: 0, observations: new Map(), unsafeObserved: new Set(),
        role: key === "models" ? "catalog" : "session", phase: "initialize", requestMcp, receipts: new Set(),
        grantedMcp: false,
        // Join one shutdown at a time. A thread host whose stop could not confirm must be checked again on retry.
        close: () => {
          host.closed = true;
          admissions.clear();
          if (!closing) {
            const done = closing = connection.close().then(async () => {
              await rootExit; await exited;
              liveChildren.delete(child); auxiliary.delete(child); auxiliaryCleanup.delete(child);
            }, (error) => {
              if (host.role === "catalog") auxiliaryShutdownUnconfirmed = true;
              else closing = undefined;
              host.shutdownFailed = true;
              throw error;
            });
            shutting.add(done);
            void done.then(() => shutting.delete(done), () => shutting.delete(done));
          }
          return closing;
        },
      };
      if (host.role === "catalog") {
        auxiliary.add(child);
        auxiliaryCleanup.set(child, async () => { await host.close(); });
      }
      register?.(host);
      child.once("exit", () => {
        // No limits initialization may recover a wrapper refusal at close,
        // after procs has classified its complete stderr.
        if (!host.closed && !recoveringStartup()) void retireHost(host, "Muse Code stopped unexpectedly.").catch(() => {});
        rootDone();
      });
      attach(host, recoveringStartup);
      connection.onServerRequest(async request => {
        if (!["approval/request", "userInput/request"].includes(request.method) || host.fatal || host.closed || host.selection?.classification !== "regular" || host.selection.provisional || asRecord(request.params).sessionId !== host.sessionId) {
          void retireHost(host, MUSE_NO_REGULAR_MODEL_LINE).catch(() => {});
          throw new Error("Muse request unavailable.");
        }
        host.receipts.add(Number(request.id));
        return {};
      });
      let timer: NodeJS.Timeout | undefined;
      try {
        const initialized = await Promise.race([
          NotModelRequest("Muse protocol initialization or model/list catalog query; no command launches inference", connection.request("initialize", { clientInfo: CLIENT_INFO, capabilities: { requestedCapabilities: requestMcp ? ["sessionMcp"] : [] } })),
          exited.then(() => { throw new Error(`${ENGINE} closed before it started.`); }),
          new Promise<never>((_resolve, reject) => {
            timer = setTimeout(() => reject(new Error(`${ENGINE} did not start within 30 seconds.`)), STARTUP_TIMEOUT_MS);
            timer.unref?.();
          }),
        ]);
        NotModelRequest("Muse protocol initialization or model/list catalog query; no command launches inference", connection.notify("initialized"));
        await connection.flush();
        initializing = false;
        const granted = initialized.grantedCapabilities;
        host.grantedMcp = Array.isArray(granted) && granted.includes("sessionMcp");
        powerRecovered();
        return host;
      } catch (error) {
        if (hostPowerPlatform() === "darwin") await host.close(); // so the child's close has classified a sandbox-exec refusal
        // sandbox-exec refused a launch (child.pid: it really ran) after its probe passed: the next launch of this session takes
        // the next narrower power block rule set (procs recordSeatbeltLaunchRefusal), never a refused turn for this alone.
        const retryPower = powerRetries < SEATBELT_LAUNCH_ATTEMPTS && hostPowerPlatform() === "darwin" && child.pid !== undefined && hostPowerRefused(child);
        const previousState = host.state, previousActive = previousState?.active, previousSession = previousState?.sessionId;
        if (retryPower) host.owner = undefined;
        await retireHost(host, spawnError ? describeSpawnFailure(spawnError, config.cli).message : "Muse Code startup failed.");
        if (engineExecutableMissing(child)) throw new Error(MUSE_NOT_INSTALLED_NOTE);
        if (retryPower) {
          if (previousActive && (previousState?.active !== previousActive || previousActive.finished || previousActive.stopping || gate.why(previousActive.entry) !== null)) throw new Error(`${ENGINE} was stopped while it was starting.`);
          if (previousState && previousState.host === undefined) previousState.sessionId = previousSession;
          powerRecovered();
          return startHost(args, cwd, key, requestMcp, register, noLimits, powerRetries + 1, turnEnv, ownerTurn);
        }
        if (hostPowerRefused(child)) throw new Error(MUSE_POWER_REFUSED_NOTE);
        throw spawnError ? new Error(describeSpawnFailure(spawnError, config.cli).message) : error;
      } finally {
        if (timer) clearTimeout(timer);
      }
    };

    const refreshModels = (options?: { manual?: boolean; noLimits?: boolean; ownerTurn?: boolean }): Promise<void> => {
      if (refreshing) return refreshing;
      // Registry scans (manual or periodic) must not revoke the catalogue authorizing a live session.
      if (options?.manual !== undefined && [...threads.values()].some(state => state.active)) return Promise.resolve();
      if (!checkExecutable(options?.manual === true)) return Promise.resolve();
      if (powerBlocked() && !options?.noLimits && !options?.ownerTurn) return Promise.resolve();
      catalogLoaded = false;
      regularIds.clear();
      const current = ++catalogGeneration;
      for (const state of threads.values()) if (state.host) {
        if (state.host.selection) state.host.selection.classification = "unclassified";
        void retireHost(state.host, MUSE_NO_REGULAR_MODEL_LINE).catch(() => {});
      }
      const work = async () => {
        guardSpawn();
        const cwd = mkdtempSync(join(tmpdir(), "murage-muse-models-"));
        let host: Host | undefined;
        let result: unknown;
        try {
          host = await startHost(["serve", "--disable-shell", "--disable-write", "--no-session-log", ...MUSE_CONTRIBUTOR_OFF_ARGS], cwd, "models", false, launch => { host = launch; }, options?.noLimits, 0, undefined, options?.ownerTurn);
          let timer: NodeJS.Timeout | undefined;
          result = await Promise.race([
            NotModelRequest("Muse protocol initialization or model/list catalog query; no command launches inference", host.connection.request("model/list", {})),
            new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new Error("Muse model list unavailable.")), MODEL_LIST_TIMEOUT_MS); timer.unref?.(); }),
          ]).finally(() => { if (timer) clearTimeout(timer); });
        } catch (error) {
          if (auxiliaryShutdownUnconfirmed) throw new Error("MUSE_SHUTDOWN_UNCONFIRMED");
        } finally {
          if (host) await host.close();
          if (dirname(cwd) === resolvePath(tmpdir()) && basename(cwd).startsWith("murage-muse-models-")) rmSync(cwd, { recursive: true, force: true });
        }
        if (current !== catalogGeneration || disposed || auxiliaryShutdownUnconfirmed) return;
        const rows = asRecord(result).models;
        if (!Array.isArray(rows) || rows.some(row => {
          const id = asRecord(row).modelId;
          return typeof id !== "string" || !id || id.trim() !== id;
        })) return;
        contributorIds = museContributorIds(result);
        regularIds = new Set(rows.flatMap(row => {
          const id = asRecord(row).modelId;
          return typeof id === "string" && id.trim() === id && id && !contributorIds.has(id) && !museContributorModel(id, asRecord(row)) ? [id] : [];
        }));
        // Keep display names only. A turn still requires current regularIds membership.
        const listed = museCatalog(result, config.model) ?? { default: "", options: [], source: "live" };
        catalog = mergeModelCatalog({ ...catalog, options: catalog.options.filter(row => !contributorIds.has(row.id)) }, listed);
        catalogLoaded = true;
      };
      // Publish before work can await or invoke callbacks.
      refreshing = Promise.resolve().then(work).finally(() => { refreshing = undefined; });
      return refreshing;
    };

    const probeVersion = (): Promise<typeof version> => {
      guardSpawn();
      if (versionProbe) return versionProbe;
      versionProbing = true;
      versionProbe = Promise.resolve().then(async () => {
        guardSpawn();
        if (!executable || powerBlocked()) return null;
        let child: ReturnType<typeof spawnCli>;
        try { child = spawnCli(config.cli, ["--version"], { cwd: probeFolder(), env: childEnv(), stdio: ["ignore", "pipe", "pipe"] }, museJob()); }
        catch { return null; }
        watchPowerRefusal(child);
        let rootDone!: () => void;
        const rootExit = new Promise<void>(resolve => { rootDone = resolve; });
        const closed = new Promise<void>(resolve => child.once("close", () => resolve()));
        liveChildren.set(child, closed); auxiliary.add(child);
        let cleanup: Promise<void> | undefined;
        const clean = () => cleanup ??= (async () => {
          if (!child.pid) {
            await closed; liveChildren.delete(child); auxiliary.delete(child); auxiliaryCleanup.delete(child); return;
          }
          if (!await awaitCliTreeStopped(child).catch(() => false)) {
            auxiliaryShutdownUnconfirmed = true;
            throw new Error("MUSE_SHUTDOWN_UNCONFIRMED");
          }
          await rootExit; await closed;
          liveChildren.delete(child); auxiliary.delete(child); auxiliaryCleanup.delete(child);
        })();
        auxiliaryCleanup.set(child, clean);
        let out = "", failed = false, timedOut = false;
        child.stdout.setEncoding("utf8"); child.stderr.resume();
        child.stdout.on("data", (chunk: string) => { out = (out + chunk).slice(0, 4096); });
        let timer: NodeJS.Timeout | undefined;
        await new Promise<void>(resolve => {
          child.once("exit", () => { rootDone(); resolve(); });
          child.once("error", () => { failed = true; if (!child.pid) rootDone(); resolve(); });
          timer = setTimeout(() => { timedOut = true; resolve(); }, VERSION_TIMEOUT_MS); timer.unref?.();
        });
        if (timer) clearTimeout(timer);
        await clean();
        if (hostPowerRefused(child)) return null;
        if (timedOut || (child.exitCode === 0 && !out.trim())) return undefined;
        if (failed || child.exitCode !== 0) return null;
        powerRecovered();
        return /(\d+\.\d+\.\d+[\w.-]*)/.exec(out)?.[1] ?? out.trim();
      });
      void versionProbe.then(() => { versionProbing = false; }, () => { versionProbing = false; });
      const probe = versionProbe;
      void probe.then(result => {
        // An unanswered or failed check is retryable only after the probe has confirmed cleanup (or never spawned).
        if (result == null && versionProbe === probe) versionProbe = undefined;
      }, () => {});
      return versionProbe;
    };

    const threadOf = (threadId: string) => {
      let state = threads.get(threadId);
      if (!state) threads.set(threadId, state = { threadId, pending: new Map() });
      return state;
    };

    const finishTurn = (state: ThreadState, active: ActiveTurn, completed: { ok: boolean; stopReason?: string; usage?: { input: number; output: number; cachedInput?: number }; error?: Record<string, unknown>; final?: boolean }) => {
      if (active.finished || active.fatalPending) return;
      active.finished = true;
      active.onFinished?.();
      if (state.active === active) state.active = undefined;
      const unresolved = [...state.pending.keys()];
      state.pending.clear();
      for (const requestId of unresolved) {
        emit({ type: "request.resolved", threadId: state.threadId, turnId: active.turnId, requestId, behavior: "deny", source: "system" });
      }
      if (active.askRefused && !replyCarriesAskStopNote(active.reply)) {
        const itemId = `ask-stop-${active.turnId}`;
        emit({ type: "item.started", threadId: state.threadId, turnId: active.turnId, itemId, itemType: "tool", origin: "murage", title: ASK_STOP_NOTE, toolKind: "notice" });
        emit({ type: "item.completed", threadId: state.threadId, turnId: active.turnId, itemId, itemType: "tool", ok: true });
      }
      // The ending goes through the gate, which reads the mark AT EMISSION. An asked Stop on a live turn keeps Muse's own ending
      // (interrupted, completed, a failure card): `final`. A closing mark on a live turn is never kept: it ends with the engine-closed line.
      const e = active.entry;
      const keepsOutcome = (e.asked && e.live) || completed.final === true;
      // Muse's own turn/completed usage wins; under a mark (a Stop, Stop All, reset or dispose) the last usage it reported is the one usage.
      const usage = completed.usage ?? (gate.why(e) !== null ? active.keptUsage : undefined);
      e.finish({
        ok: completed.ok,
        stopReason: completed.stopReason as string, // absent on a plain completion; the sink drops the undefined key
        ...(completed.error ? { error: completed.error } : {}),
        ...(usage ? { extra: { usage } } : {}),
        ...(keepsOutcome ? { final: true as const } : {}),
      });
    };

    const failTurn = (state: ThreadState, active: ActiveTurn, message: string, extra: Record<string, unknown> = {}, final = false) => {
      if (active.finished) return;
      // Installation absence before delivery is an unavailable engine, with no chat warning card.
      if (!executable && !active.nativeTurnId && !active.pendingNativeCommandId) {
        finishTurn(state, active, { ok: false, stopReason: "refused", final });
        return;
      }
      const auth = AUTH_FAILURE.test(message);
      // The failure card travels in the verdict; finish emits it (or, under a mark, the stopped pair / the engine-closed line instead).
      finishTurn(state, active, { ok: false, stopReason: "error", final, error: {
        message: auth ? signInNeededLine(DRIVER_KIND, "Muse Code", MUSE_SIGN_IN_NOTE) : redactSecretsInText(message), ...(auth ? { authRequired: true, setup: true } : {}), ...extra } });
    };

    const closeHost = async (state: ThreadState) => {
      const host = state.host;
      await host?.close();
      if (state.host === host) state.host = undefined;
    };

    /** The Ask hard stop: a change ran anyway, so the host ends at once and the turn ends with the note. */
    const haltForAskStop = (state: ThreadState, active: ActiveTurn) => {
      if (active.finished) return;
      active.askRefused = true;
      active.stopping ??= closeHost(state).then(() => finishTurn(state, active, { ok: true, stopReason: ASK_STOP_REASON }));
      void active.stopping.catch(() => {});
    };

    const ownedCommand = async (state: ThreadState, host: Host, active: ActiveTurn, method: string, params: Record<string, unknown>,beforeSubmit?:()=>void,onWrite?:()=>void) => {
      host.commands++;
      try {
        return await musePromptCommand(host.connection, host.admissions, method, params, {
          beforeSubmit,onWrite,
          stopped: () => host.closed || state.host !== host || host.owner !== active.turnId || state.active !== active || active.finished || Boolean(active.stopping),
        });
      } finally { host.commands--; }
    };
    const decide = (state: ThreadState, approval: MuseApproval, choice: MuseChoice, host = state.host!, active = state.active!,beforeSubmit?:()=>void,onWrite?:()=>void) =>
      ownedCommand(state, host, active, "approval/decide", {
        sessionId: approval.sessionId, approvalId: approval.approvalId,
        requirementId: approval.currentRequirementId, choiceId: choice.choiceId,
      },beforeSubmit,onWrite);

    const onApproval = (state: ThreadState, active: ActiveTurn, approval: MuseApproval) => {
      const subject = approval.subject ?? {};
      if (active.posture === "ask" && !museAskRead(subject)) {
        // Refused before it runs, with no card. With nothing to refuse it by, the turn stops.
        active.askRefused = true;
        const deny = museDeny(approval.availableChoices);
        if (!deny) return haltForAskStop(state, active);
        void decide(state, approval, deny).catch(() => haltForAskStop(state, active));
        return;
      }
      const shell = subject.kind === "shell" && typeof subject.command === "string" ? subject.command : undefined;
      const tool = approval.toolName || subject.toolName || subject.kind || "tool";
      const args = parseArgs(approval.rawArgs);
      const filePath = subject.kind === "fileAccess" && subject.path ? resolvePath(subject.workspaceRoot ?? state.cwd ?? process.cwd(), subject.path) : undefined;
      const operationInput=shell!==undefined?{command:shell,...(active.permissionNow?.().noLimits?{cwd:state.cwd}:{})}:active.permissionNow?.().noLimits&&filePath?{...(args??subject),path:filePath,cwd:state.cwd}:args??subject;
      // Whole, as Muse sent it: Approve all and the card show exactly what runs. For anything but a command or a file, the arguments say what it does.
      const host = subject.host && subject.port !== undefined ? `${subject.host}:${subject.port}` : subject.host;
      const target = shell ?? subject.path ?? host ?? subject.target;
      const called = shell !== undefined || subject.kind === "fileAccess" ? "" : args ? JSON.stringify(redactSecretsForCard(args)) : redactSecretsInText(approval.rawArgs ?? "");
      state.pending.set(approval.approvalId,{host:state.host!,active,kind:'approval',sessionId:approval.sessionId,approval,operationInput});
      emit({
        type: "request.opened", threadId: state.threadId, turnId: active.turnId, requestId: approval.approvalId, requestType: "permission",
        executionCwd: state.cwd,
        tool: shell !== undefined ? "shell" : tool,
        summary: redactSecretsInText(target ?? approval.toolName ?? `${ENGINE} asks to continue`),
        ...(called && called !== "{}" ? { toolInput: target === undefined ? called : `${redactSecretsInText(target)}\n${called}` } : {}),
        toolCall: {name:shell!==undefined?"shell":tool,input:operationInput},
        ...(subject.kind ? { toolKind: subject.kind === "shell" ? "execute" : subject.kind === "fileAccess" ? (subject.access === "read" ? "read" : "edit") : subject.kind } : {}),
        ...(filePath ? { filePaths: [filePath] } : {}),
        ...(shell !== undefined && process.platform === "win32" ? { commandShell: "pwsh" } : {}),
      });
    };

    const onNotification = (state: ThreadState, host: Host, method: string, params: Record<string, unknown>) => {
      if (host.closed || host.fatal || state.host !== host || params.sessionId !== host.sessionId || state.active?.restarting) return;
      const active = state.active;
      const threadId = state.threadId;
      // A correlated native notification is delivery evidence even before an ack.
      // A later stream error cannot withdraw an admission the engine already used.
      const receivedTurnId = params.turnId ?? asRecord(params.item).turnId;
      if (active?.startAdmission && receivedTurnId === active.pendingNativeCommandId) active.startAdmission.received = true;
      switch (method) {

        case "item/started":
        case "item/updated":
        case "item/completed": {
          const item = params.item as MuseItem | undefined;
          if (!active || !item || item.turnId !== (active.nativeTurnId ?? active.pendingNativeCommandId)) return;
          const seen = active.items.get(item.itemId);
          active.items.set(item.itemId, item);
          if (item.kind === "agentMessage") {
            if (item.status !== "completed" || item.retracted) return;
            const text = item.text ?? "";
            const streamed = active.streamed.get(item.itemId) ?? "";
            if (text.startsWith(streamed) && text.length > streamed.length) {
              emit({ type: "content.delta", threadId, turnId: active.turnId, itemId: item.itemId, streamKind: "assistant_text", delta: text.slice(streamed.length) });
            }
            if (text) {
              active.reply = appendTurnText(active.reply, `${text}\n`);
              emit({ type: "item.completed", threadId, turnId: active.turnId, itemId: item.itemId, itemType: "assistant_text", origin: "engine", text });
            }
          } else if (item.kind === "reasoning") {
            if (!seen) emit({ type: "item.started", threadId, turnId: active.turnId, itemId: item.itemId, itemType: "reasoning" });
          } else if (TOOL_KINDS.has(item.kind)) {
            const at = { threadId, turnId: active.turnId, itemId: item.itemId }, start = museToolStart(item);
            // a helper is titled with its task, which is no name
            if (!seen) stepCalled(at, item.kind === "subagent" ? undefined : { tool: start.title, input: start.input });
            if (!seen) emit({ type: "item.started", threadId, turnId: active.turnId, itemId: item.itemId, itemType: "tool", origin: "engine", ...start });
            if (!isRunning(item.status) && (!seen || isRunning(seen.status))) {
              const answer = museToolOutput(item);
              stepReturned(at, answer.result);
              emit({ type: "item.completed", threadId, turnId: active.turnId, itemId: item.itemId, itemType: "tool", ...answer });
            }
            if (item.status === "completed") active.postureBarrier?.boundary();
            if (active.posture === "ask" && museChangeItem(item)) haltForAskStop(state, active);
          }
          return;
        }
        case "item/delta": {
          if (!active || typeof params.itemId !== "string" || typeof params.delta !== "string") return;
          const item = active.items.get(params.itemId);
          if (item?.kind === "agentMessage" && (params.field === undefined || params.field === "text")) {
            active.streamed.set(params.itemId, (active.streamed.get(params.itemId) ?? "") + params.delta);
            emit({ type: "content.delta", threadId, turnId: active.turnId, itemId: params.itemId, streamKind: "assistant_text", delta: params.delta });
          } else if (item?.kind === "reasoning") {
            emit({ type: "content.delta", threadId, turnId: active.turnId, itemId: params.itemId, streamKind: "reasoning_text", delta: params.delta });
          }
          return;
        }
        case "turn/retryScheduled":
          if (active && params.turnId === (active.nativeTurnId ?? active.pendingNativeCommandId)) {
            emit({ type: "turn.retrying", threadId, turnId: active.turnId, attempt: Number(params.nextAttempt) || 1,
              delayMs: Number(params.retryDelayMs) || 0, reason: String(params.reason ?? "retry") });
          }
          return;
        case "session/tokenUsage": {
          const usage = asRecord(params.usage);
          if (typeof usage.inputTokens !== "number") return;
          if (active && !active.finished) {
            active.keptUsage = { input: usage.inputTokens, output: Number(usage.outputTokens) || 0, ...(typeof usage.cachedTokens === "number" ? { cachedInput: usage.cachedTokens } : {}) };
          }
          emit({ type: "thread.token-usage.updated", threadId, ...(active ? { turnId: active.turnId } : {}),
            input: usage.inputTokens, output: Number(usage.outputTokens) || 0,
            ...(typeof usage.cachedTokens === "number" ? { cachedInput: usage.cachedTokens } : {}) });
          return;
        }
        case "turn/completed": {
          if (active?.fatalPending) { void retireHost(host, "Muse Code protocol error.").catch(() => {}); return; }
          if (!active || params.turnId !== (active.nativeTurnId ?? active.pendingNativeCommandId)) return;
          const usage = asRecord(params.usage);
          const tokens = typeof usage.inputTokens === "number"
            ? { input: usage.inputTokens, output: Number(usage.outputTokens) || 0, ...(typeof usage.cachedTokens === "number" ? { cachedInput: usage.cachedTokens } : {}) }
            : undefined;
          if (!active.nativeTurnId || active.pendingAnswerDeliveries > 0) {
            // MSP may put the command ack and terminal in the same chunk.
            // Publish the acknowledged answer before retiring its request.
            active.earlyTerminal = params; return;
          }
          const terminal = String(params.terminal);
          if (active.postureBarrier?.changing) { active.postureBarrier.boundary(); return; }
          if (terminal === "completed") finishTurn(state, active, { ok: true, usage: tokens });
          else if (terminal === "cancelled") finishTurn(state, active, { ok: false, stopReason: "interrupted", usage: tokens });
          else void retireHost(host, "Muse Code turn failed.").catch(() => {});
          return;
        }
        case "approval/requested": {
          const approval = params as unknown as MuseApproval;
          if (!active || active.stopping || params.turnId !== (active.nativeTurnId ?? active.pendingNativeCommandId) || !Array.isArray(approval.availableChoices) || typeof approval.approvalId !== "string") return;
          onApproval(state, active, approval);
          return;
        }
        case "approval/resolved": {
          const approvalId = String(params.approvalId ?? "");
          if (state.pending.delete(approvalId)) {
            emit({ type: "request.resolved", threadId, ...(active ? { turnId: active.turnId } : {}), requestId: approvalId,
              behavior: String(params.decision ?? "").startsWith("approved") ? "allow" : "deny", source: "system" });
          }
          return;
        }
        case "userInput/requested": {
          if (!active || active.stopping || params.turnId !== (active.nativeTurnId ?? active.pendingNativeCommandId) || typeof params.userInputId !== "string") return;
          const questions = museQuestions(params.questions);
          if (!questions?.length) return;
          state.pending.set(params.userInputId, { host, active, kind: "question", sessionId: String(params.sessionId), questions });
          emit({ type: "request.opened", threadId, turnId: active.turnId, requestId: params.userInputId, requestType: "question",
            tool: String(params.toolName ?? "ask_user"), summary: questions[0]!.question, questions });
          return;
        }
      }
    };

    const retireHost = (host: Host, cause: string): Promise<void> => {
      if (host.retirement) return host.retirement;
      if (host.closed && host.state?.active?.stopping && !host.fatal) return host.state.active.stopping;
      host.fatal = true;
      const state = host.state;
      const active = state?.active && state.active.turnId === host.owner ? state.active : undefined;
      // A failure that began before any Stop or dispose reached the turn is the turn's real ending: it stands (final) even if a Stop lands
      // while the host is still shutting down. A failure that begins after a mark loses to the mark.
      const predatesMark = active ? gate.why(active.entry) === null : false;
      let resolve!: () => void, reject!: (error: unknown) => void;
      host.retirement = new Promise<void>((yes, no) => { resolve = yes; reject = no; });
      if (active) { active.fatalPending = true; active.stopping = host.retirement; }
      host.admissions.clear(); host.receipts.clear(); host.switch = undefined;
      if (host.selection) host.selection.classification = "unclassified";
      const pending = state ? [...state.pending.keys()] : [];
      state?.pending.clear();
      // Ownership is published before cleanup, event callbacks, or promise continuations.
      void (async () => {
        try {
          for (const requestId of pending) if (state) {
            try { emit({ type: "request.resolved", threadId: state.threadId, requestId, behavior: "deny", source: "system" }); }
            catch { /* A listener cannot prevent captured-host termination or the other resolutions. */ }
          }
          await gate.cleanupStep(active?.entry ?? noTurnEntry, host.close());
          if (state?.host === host) { state.host = undefined; state.sessionId = undefined; }
          if (state && active) {
            active.fatalPending = false;
            failTurn(state, active, active.posture === "ask" && host.phase !== "ready" ? askStopUnavailableLine(ENGINE) : cause, {}, predatesMark);
          }
          resolve();
        } catch (error) { host.shutdownFailed = true; reject(error); }
      })();
      void host.retirement.catch(() => {});
      return host.retirement;
    };

    const observe = (host: Host, params: Record<string, unknown>) => {
      const revision = ++host.observationRevision;
      if (host.fatal || host.closed) return;
      const sessionId = params.sessionId;
      if (!validId(sessionId) || (!host.observations.has(String(sessionId)) && host.observations.size >= 128)) {
        void retireHost(host, MUSE_NO_REGULAR_MODEL_LINE).catch(() => {}); return;
      }
      const selection: Selection = { model: typeof params.modelId === "string" ? params.modelId : undefined,
        revision, classification: classify(params.modelId), source: "notification", generation: host.generation, sessionId: String(sessionId) };
      host.observations.set(String(sessionId), selection);
      if (selection.classification !== "regular") host.unsafeObserved.add(String(sessionId));
      if (sessionId === host.sessionId) {
        host.selection = selection;
        if (selection.classification !== "regular") void retireHost(host, MUSE_NO_REGULAR_MODEL_LINE).catch(() => {});
      }
    };

    const attach = (host: Host, recoveringStartup: () => boolean = () => false) => {
      host.connection.onNotification(notification => {
        try {
          const params = asRecord(notification.params);
          if (notification.method === "session/modelChanged") { observe(host, params); return; }
          if (!host.closed && !host.fatal && host.state) onNotification(host.state, host, notification.method, params);
        } catch {
          void retireHost(host, "Muse Code notification failed.").catch(() => {});
        }
      });
      host.connection.onProtocolError(() => { void retireHost(host, "Muse Code protocol error.").catch(() => {}); });
      void host.connection.closed.then(() => {
        if (!host.closed && !recoveringStartup()) void retireHost(host, host.localRefusal?.message ?? "Muse Code connection closed.").catch(() => {});
      });
    };

    const bindSelection = (host: Host, sessionId: string, model: unknown, revision: number, source: Selection["source"], provisional = false) => {
      if (host.closed || host.fatal) throw new Error(MUSE_NO_REGULAR_MODEL_LINE);
      host.sessionId = sessionId;
      const observed = host.observations.get(sessionId);
      if (host.unsafeObserved.has(sessionId) || classify(model) !== "regular") {
        void retireHost(host, MUSE_NO_REGULAR_MODEL_LINE).catch(() => {});
        throw new Error(MUSE_NO_REGULAR_MODEL_LINE);
      }
      host.selection = observed && observed.revision > revision ? observed : {
        model: typeof model === "string" ? model : undefined, classification: classify(model), revision,
        source, generation: host.generation, sessionId, provisional,
      };
      if (host.selection.classification !== "regular") {
        void retireHost(host, MUSE_NO_REGULAR_MODEL_LINE).catch(() => {});
        throw new Error(MUSE_NO_REGULAR_MODEL_LINE);
      }
    };
    const switchModel = async (state: ThreadState, host: Host, active: ActiveTurn, model: string) => {
      const result = await gate.step(active.entry, ownedCommand(state, host, active, "session/setModel", { sessionId: host.sessionId, model: { modelId: model, providerId: MUSE_PROVIDER_ID } }));
      const pending = host.switch;
      if (host.closed || host.fatal || state.active !== active || host.owner !== active.turnId || !pending || pending.generation !== host.generation || pending.owner !== host.owner || pending.sessionId !== host.sessionId) throw new Error(MUSE_NO_REGULAR_MODEL_LINE);
      host.switch = undefined;
      const response = asRecord(result.session);
      const explicit = Object.hasOwn(result, "modelId") ? result.modelId : Object.hasOwn(response, "modelId") ? response.modelId : model;
      bindSelection(host, pending.sessionId, explicit, pending.revision, "switch acknowledgment");
    };

    const museTurnModel = (model: string | undefined) => {
      const regular = museRegularModel(model, contributorIds);
      return regular && regularIds.has(regular) ? regular : undefined;
    };

    /** Muse goes on working until it confirms the interrupt; a turn it does not confirm stops only with its host. */
    const endUnconfirmed = async (state: ThreadState, active: ActiveTurn): Promise<void> => {
      if (active.finished || state.active !== active) return;
      await gate.cleanupStep(active.entry, closeHost(state));
      if (active.finished || active.fatalPending) return;
      // STOP-NONACP (MurageMain ruling, the STOP-FENCE goal line): a Stop before any prompt was written to Muse ends as the stopped pair
      // (turn.started, then ok:true "cancelled"), never ok:false "interrupted". Only a turn Muse was already sent stays unconfirmed.
      // The gate reads the mark at emission: an asked Stop gets the pair, a dispose nobody asked for gets the engine-closed line.
      if (!active.nativeTurnId && !active.pendingNativeCommandId) {
        active.entry.markStarted();
        finishTurn(state, active, { ok: true, stopReason: "cancelled" });
        return;
      }
      finishTurn(state, active, { ok: false, stopReason: "interrupted" });
    };

    const ensureSession = async (state: ThreadState, turn: SendTurnInput, active: ActiveTurn): Promise<{ started: boolean; restored?: string; host: Host; mounts: MurageToolMounts }> => {
      const e = active.entry;
      await gate.step(e, initialModels);
      // OVERREACH #5: the owner's own turn never waits on the power block: a catalog the wrapped refresh could not load is loaded unwrapped.
      if (turn.hostPowerOwnerTurn === true && !catalogLoaded) { powerRecovered(); await gate.step(e, refreshModels({ ownerTurn: true })); }
      else if (active.posture === "unlimited" && !catalogLoaded) { powerRecovered(); await gate.step(e, refreshModels({ noLimits: true })); }
      guardSpawn();
      if (active.finished || active.stopping || state.active !== active) throw new Error(`${ENGINE} was stopped while it was starting.`);
      const selected = turn.model !== undefined ? museTurnModel(turn.model) : museTurnModel(catalog.default) ?? museTurnModel(MUSE_DEFAULT_MODEL);
      if (!selected) throw new Error(MUSE_NO_REGULAR_MODEL_LINE);
      const cwd = programFolderOrThrow(turn);
      state.cwd = cwd;
      const mcpServers = museMcpServers(turn);
      const mounts = museMurageMounts(mcpServers);
      const args = museServeArgs(active.posture);
      const turnEnv = await gate.step(e, wipeGuardTurnEnvironment({
        turn, turnId: active.turnId, env: childEnv(), signal: e.signal,
        isLive: () => state.active === active && !active.finished && !active.stopping && !e.done,
        subscribe: listener => { listeners.add(listener); return () => { listeners.delete(listener); }; },
        askWipe: (request, signal) => askExecWipe({
          provider: DRIVER_KIND,
          emit: event => emit({ ...event }),
          register: (id, finish) => { execWipeAsks.set(execWipeKey(state.threadId, id), finish); },
          remove: id => { execWipeAsks.delete(execWipeKey(state.threadId, id)); },
          confirm: id => { answerTransport.confirm(state.threadId, id, Promise.resolve(true)); },
          canAllow: (id, input) => answerTransport.guardRelease(state.threadId, id,
            () => guardEngineRelease({ threadId: state.threadId, turnId: active.turnId, requestId: id, providerInstanceId: instanceId }, input)),
        }, state.threadId, active.turnId,
        () => state.active === active && !active.finished && !active.stopping && !e.done, request, signal),
      }));
      const key = JSON.stringify([cwd, args, mcpServers, ...(turnEnv.MURAGE_WIPE_GUARD ? [turnEnv.MURAGE_WIPE_GUARD] : []), ...(turn.hostPowerOwnerTurn === true ? [{ ownerTurn: 1 }] : [])]);
      // Stop (and a newer turn) can land while an old host shuts down: a turn that lost the thread touches nothing.
      const lostThread = () => active.finished || Boolean(active.stopping) || state.active !== active;
      if (turn.sessionReset) {
        await gate.step(e, closeHost(state));
        if (lostThread()) throw new Error(`${ENGINE} was stopped while it was starting.`);
        state.sessionId = undefined;
      }
      const cursor = !turn.sessionReset && typeof turn.resumeCursor === "string" ? turn.resumeCursor : undefined;
      if (state.host && !state.host.closed && !state.host.fatal && state.host.commands === 0 && state.host.key === key && state.sessionId && (!cursor || cursor === state.sessionId)) {
        state.host.owner = active.turnId;
        return { started: false, restored: state.sessionId, host: state.host, mounts };
      }
      await gate.step(e, closeHost(state));
      if (lostThread()) throw new Error(`${ENGINE} was stopped while it was starting.`);
      let host: Host;
      try {
        // A mark that lands while the host starts reaps the host it started (onStopped), then the step throws GateStopped.
        host = await gate.step(e, startHost(args, cwd, key, mcpServers !== null, (launch) => { launch.owner = active.turnId; launch.state = state; launch.requested = selected; launch.selection = { model: selected, classification: classify(selected), revision: 0, generation: launch.generation, source: "requested", provisional: true }; state.host = launch; }, active.posture === "unlimited", 0, turnEnv, turn.hostPowerOwnerTurn === true),
          { onStopped: (started) => { void started.close().catch(() => {}); } });
      } catch (error) {
        if (error instanceof GateStopped) throw error;
        // A turn whose read-only launch fails does not run.
        if (active.posture === "ask") throw new Error(askStopUnavailableLine(ENGINE));
        throw error;
      }
      if (active.posture === "unlimited") {
        const title = takeNoLimitsPowerFallbackNotice(powerSession);
        if (title) {
          const itemId = `power-fallback-${active.turnId}`;
          emit({ type: "item.started", threadId: turn.threadId, turnId: active.turnId, itemId, itemType: "tool", origin: "murage", toolKind: "notice", title });
          emit({ type: "item.completed", threadId: turn.threadId, turnId: active.turnId, itemId, itemType: "tool", ok: true });
        }
      }
      if (state.active !== active || active.finished || active.stopping) {
        await gate.step(e, host.close().catch(() => {}));
        throw new Error(`${ENGINE} was stopped while it was starting.`);
      }
      if (mcpServers && !host.grantedMcp) {
        await gate.step(e, retireHost(host, MUSE_MOUNTS_REFUSED_LINE));
        throw new Error(MUSE_MOUNTS_REFUSED_LINE);
      }
      host.owner = active.turnId;
      state.host = host;

      // A Stop (or a newer turn) can land during any await below: a late answer then writes nothing to the thread, and
      // only this turn's own host is closed.
      const stale = () => active.finished || Boolean(active.stopping) || state.active !== active || state.host !== host;
      const stopped = () => new Error(`${ENGINE} was stopped while it was starting.`);
      // Contributor is a model on Muse and its served default is one: every start and resume names a regular model.
      // A host is reusable only once its session runs at Murage's approval mode: any failure before that closes it, so the
      // next turn launches again and sets the mode again instead of taking the reuse shortcut under an unknown policy.
      try {
        await gate.step(e, initialModels);
        if (stale()) throw stopped();
        const model = selected;
        if (!catalogLoaded || !model) throw new Error(MUSE_NO_REGULAR_MODEL_LINE);
        const sessionConfig = mcpServers ? { config: { mcpServers } } : {};
        const resumeId = cursor ?? state.sessionId;
        if (resumeId) {
          let resumed = false;
          try {
            host.sessionId = resumeId;
            const response = await gate.step(e, ownedCommand(state, host, active, "session/resume", { sessionId: resumeId, excludeItems: true, modelId: model, ...sessionConfig }));
            const data = asRecord(response.session);
            bindSelection(host, resumeId, Object.hasOwn(data, "modelId") ? data.modelId : model, -1, "session response", !Object.hasOwn(data, "modelId"));
            resumed = true;
          } catch (error) {
            const kind = error instanceof MspError ? error.kind : undefined;
            if (kind !== "sessionNotFound" && kind !== "notFound") throw error;
          }
          if (resumed) {
            if (stale()) throw stopped();
            await gate.step(e, ownedCommand(state, host, active, "session/setApprovalMode", { sessionId: resumeId, mode: MUSE_APPROVAL_MODE }));
            if (stale()) throw stopped();
            // A resumed session keeps the model it had (probe 3), so the regular model is set again, explicitly.
            await gate.step(e, switchModel(state, host, active, model)
              .catch((error: unknown) => { throw error instanceof GateStopped ? error : new Error(MUSE_NO_REGULAR_MODEL_LINE); }));
            if (stale()) throw stopped();
            state.sessionId = resumeId;

            return { started: true, restored: resumeId, host, mounts };
          }
          if (stale()) throw stopped();
        }
        const started = asRecord(await gate.step(e, ownedCommand(state, host, active, "session/start", {
          workspaceRoot: cwd, providerId: MUSE_PROVIDER_ID, approvalMode: MUSE_APPROVAL_MODE, modelId: model, ...sessionConfig,
        }).catch((error: unknown) => { throw museModelRefusal(error) ? new Error(MUSE_NO_REGULAR_MODEL_LINE) : error; })));
        if (stale()) throw stopped();
        const session = asRecord(started.session);
        if (typeof session.sessionId !== "string") throw new Error(`${ENGINE} started a session without an id.`);
        bindSelection(host, session.sessionId, session.modelId, -1, "session response");
        state.sessionId = session.sessionId;

        return { started: true, host, mounts };
      } catch (error) {
        await gate.step(e, retireHost(host, error instanceof Error ? error.message : "Muse setup failed."));
        throw error;
      }
    };

    /** A turn that ended (or lost the thread) before Muse had a turn of its own stops here. It closes the host only when
     *  that host is still the thread's and was set up or reused for THIS turn: a newer turn's host, idle or busy, stays.
     *  Synchronous, so no Stop can land between this check and what the caller does next. */
    const stoppedBeforeTurn = (state: ThreadState, active: ActiveTurn, host: Host): boolean => {
      if (!active.finished && !active.stopping && !host.fatal && state.active === active && state.host === host) return false;
      if (state.host === host && host.owner === active.turnId && !active.nativeTurnId) void closeHost(state);
      return true;
    };

    const runTurn = async (state: ThreadState, turn: SendTurnInput, active: ActiveTurn, continuation = false) => {
      active.permissionNow=turn.permissionNow??(()=>turn);
      const threadId = turn.threadId;
      const e = active.entry;
      try {
        // SR11 (ASTRA n4:22407): a send past sendTurn's check that meets a failed catalog close inside ensureSession has not reached Muse (turn/start is below): W4, not the bare code.
        // A posture continuation follows a message Muse already has, so it reads W3, never W4's "not sent" (ASTRA r8 Medium);
        // the caller says so, never the text: an owner's first send of the same words is still not sent (ASTRA/FABLE r9 Medium).
        let session: Awaited<ReturnType<typeof ensureSession>>;
        try { session = await gate.step(e, ensureSession(state, turn, active)); } catch (error) {
          const sentence = continuation ? engineNotClosedSentence(ENGINE) : sendRefusedNotClosedSentence(ENGINE);
          throw error instanceof Error && error.message === "MUSE_SHUTDOWN_UNCONFIRMED" ? Object.assign(new Error(sentence), { code: "MUSE_SHUTDOWN_UNCONFIRMED" }) : error;
        }
        const host = session.host;
        if (stoppedBeforeTurn(state, active, host)) return;
        const sessionId = state.sessionId!;
        if (session.started) emit({ type: "session.started", threadId, turnId: active.turnId, sessionId, model: host.selection?.model ?? turn.model ?? null });
        const model = museTurnModel(turn.model);
        if (model && model !== host.selection?.model) {
          // The owner's regular model, or no message at all.
          await gate.step(e, switchModel(state, host, active, model)
            .catch((error: unknown) => { throw error instanceof GateStopped ? error : new Error(MUSE_NO_REGULAR_MODEL_LINE); }));
          if (stoppedBeforeTurn(state, active, host)) return;

        }
        if (!museTurnModel(host.selection?.model)) throw new Error(MUSE_NO_REGULAR_MODEL_LINE);
        // Native history cannot contain replies delivered by Murage between
        // turns. Carry the server's conversation context on resumed turns too.
        // TOOLAUDIT-B H1: tool references written with murageTool() become names of this session's mounts (or drop out).
        const rendered = renderMurageTurn(turn, NEUTRAL_TOOL_SURFACE, session.mounts);
        const current = turn.transcript?.length ? [renderDriverReplay(turn.transcript, turn.replayMetadata), "", "[Latest message:]", rendered.text].join("\n")
          : textForNativeSession(rendered, continuation ? undefined : session.restored);
        // A kept host has the previous instructions, which the owner can edit between turns.
        const systemDigest = rendered.system && createHash("sha256").update(rendered.system).digest("hex");
        let text = rendered.system && host.systemDigest !== systemDigest ? `${rendered.system}\n\n${current}` : current;
        if (active.posture === "ask") text = `${ASK_STOP_PROMPT}\n\n${text}`;
        const images = (turn.images ?? []).map((image) => ({ type: "image", mediaType: image.mimeType, base64Data: image.data }));
        if (stoppedBeforeTurn(state, active, host)) return;
        e.markStarted();
        const effort = turn.effort && turn.effort !== "none" ? turn.effort : undefined;
        if (stoppedBeforeTurn(state, active, host)) return;
        const commandId = host.connection.mintCommandId();
        host.commands++;
        try {
          await gate.step(e, musePromptCommand(host.connection, host.admissions, "turn/start", {
            sessionId, input: [{ type: "text", text }, ...images], ...(effort ? { reasoningEffort: effort } : {}),
          }, {
            entry: e,
            beforeSubmit: () => {
              if (!museTurnModel(host.selection?.model)) throw new Error(MUSE_NO_REGULAR_MODEL_LINE);
              return turn.beforeSubmit?.();
            }, notWritten: turn.notWritten, attemptWritten: turn.attemptWritten, attemptUncertain: turn.attemptUncertain, attemptNotWritten: turn.attemptNotWritten,
            stopped: () => host.closed || Boolean(active.stopping) || stoppedBeforeTurn(state, active, host),
            onSubmit: admission => { active.pendingNativeCommandId = commandId; active.startAdmission = admission; },
            onWrite: () => {
              if (state.active !== active || host.fatal || active.stopping || active.finished) return;
              host.systemDigest = systemDigest;
              active.nativeTurnId = commandId;
              if (active.earlyTerminal) { const terminal = active.earlyTerminal; active.earlyTerminal = undefined; onNotification(state, host, "turn/completed", terminal); }
            },
          }, commandId));
        } catch (error) {
          // A refused/invalid write poisons the SDK connection. Retire only this turn's host. A mark that landed after the write
          // (GateStopped from the step) is not a write failure: the stop path owns the host and the ending.
          if (!(error instanceof GateStopped) && state.host === host && host.owner === active.turnId) await gate.step(e, retireHost(host, error instanceof Error ? error.message : "Muse command failed."));
          throw error;
        } finally { host.commands--; }
      } catch (error) {
        // A mark with a stop on its way: that stop (interruptTurn, resetSession, stopAll, dispose) closes the host and ends the turn.
        if (error instanceof GateStopped && active.stopping) return;
        const captured = state.host;
        if (captured && captured.owner === active.turnId && !active.finished) {
          await gate.step(e, retireHost(captured, error instanceof Error ? error.message : "Muse command failed.").catch(() => {}));
          return;
        }
        if (active.stopping || state.host?.shutdownFailed) return;
        failTurn(state, active, error instanceof Error ? error.message : String(error));
      }
    };

    /** Ends every turn's host and waits for every shutdown. NOT an asked Stop by itself: stopAll marks asked first, dispose marks closing first. */
    const stopEverything = async (): Promise<void> => {
      const results = await Promise.allSettled([...threads.values()].map(async (state) => {
        if (state.active) await (state.active.stopping ??= endUnconfirmed(state, state.active));
        await closeHost(state);
      }));
      // A host a setup Stop detached, the Ask stop's host and the model list's host all finish shutting down too.
      while (shutting.size) await Promise.allSettled([...shutting]);
      if (results.some(result => result.status === "rejected") || auxiliaryShutdownUnconfirmed) throw new Error("MUSE_SHUTDOWN_UNCONFIRMED");
    };

    const resetThread = async (threadId: string): Promise<void> => {
      gate.ask(threadId);
      const state = threads.get(threadId);
      if (!state) return;
      if (state.active) await (state.active.stopping ??= endUnconfirmed(state, state.active));
      await closeHost(state);
      state.sessionId = undefined;
    };

    const adapter: ProviderInstance["adapter"] = {
      provider: DRIVER_KIND,
      capabilities: {
        sessionModelSwitch: "in-session",
        agentsMcp: true,
        memoryMcp: true,
        customMcp: true,
        computerMcp: true,
        browserMcp: true,
        composioMcp: true,
        phoneMcp: true,
        images: true,
        imagesInline: true,
        effortLevels: EFFORT_LEVELS,
        queueing: true,
      },
      mcpToolSurface: NEUTRAL_TOOL_SURFACE,
      async sendTurn(turn) {
        // Its reads at Ask are not proven to ask: it never answers someone other than the owner (outsider-turn.ts).
        if (notOwnersTurn(turn)) throw new AskStopRefusal(notOwnersEngineLine(ENGINE, turn.botName));
        if ((turn.permissionNow?.() ?? turn).noLimits === true) powerRecovered();
        // SR11: an engine child of this driver never confirmed its close; the send says so instead of guardSpawn's bare code.
        if (auxiliaryShutdownUnconfirmed) throw Object.assign(new Error(sendRefusedNotClosedSentence(ENGINE)), { code: "MUSE_SHUTDOWN_UNCONFIRMED" });
        guardSpawn();
        if (!executable) throw new Error(MUSE_NOT_INSTALLED_NOTE);
        const state = threadOf(turn.threadId);
        if (state.host?.shutdownFailed) throw Object.assign(new Error(sendRefusedNotClosedSentence(ENGINE)), { code: "MUSE_SHUTDOWN_UNCONFIRMED" });
        if (state.host?.fatal) throw new Error(sendRefusedNotClosedSentence(ENGINE));
        if (state.active && !state.active.finished) throw new Error(`${ENGINE} is still working on this thread.`);
        const turnId = newId();
        const e = gate.enter(turn.threadId, { turnId, source: turn.sourceContext });
        entryThreads.set(e, state);
        return gate.run(e, async () => {
          const active: ActiveTurn = { pendingAnswerDeliveries: 0, turnId, get posture() { return musePosture(turn); }, items: new Map(), streamed: new Map(), reply: "", finished: false, entry: e };
          const barrier = new PostureBarrier();
          let applied = musePosture(turn);
          active.onPostureChange = async () => {
            if (active.finished || active.stopping || applied === musePosture(turn)) return;
            if (!barrier.changing) active.postureBarrier = barrier;
            try { await gate.step(e, barrier.change(async () => {
              if (active.finished || active.stopping || state.active !== active) return;
              active.restarting = true;
              try {
                const host = state.host;
                if (host && active.nativeTurnId) {
                  await gate.step(e, musePromptCommand(host.connection, host.admissions, "turn/interrupt",
                    { sessionId: state.sessionId, turnId: active.nativeTurnId }, { stopped: () => host.closed }));
                }
                for (const requestId of state.pending.keys()) emit({ type: "request.resolved", threadId: state.threadId,
                  turnId, requestId, behavior: "deny", source: "system" });
                state.pending.clear();
                await gate.step(e, closeHost(state));
                if (gate.why(e) !== null || active.finished) return;
                active.nativeTurnId = undefined; active.pendingNativeCommandId = undefined; active.earlyTerminal = undefined;
                // Only the old turn supplies a boundary. The replacement can finish before runTurn returns.
                active.postureBarrier = undefined;
                applied = musePosture(turn);
              } finally { active.restarting = false; }
              await gate.step(e, runTurn(state, { ...turn, text: POSTURE_CONTINUATION }, active, true));
              recordPostureAck(DRIVER_KIND, instanceId, state.threadId, turnId, turn.permissionNow?.() ?? turn, 'replacement-session');
            })); } catch (error) {
              if (!(error instanceof GateStopped)) throw error;
            }
          };
          // A terminal is on its way while a Stop (endUnconfirmed / active.stopping) runs: a startup that ends then is not abandoned.
          e.terminalPending = () => Boolean(active.stopping) && !active.finished;
          // the gate's settleOutstanding after a drain timeout carries the last usage the host reported (ruling U): a sync getter, nothing awaited
          // A closing mark reaching a live turn starts the same stop dispose would; an asked Stop is driven by interruptTurn itself.
          // The prompt write (gate.launch, liveOn call) makes the entry live later, so markLive stays off here.
          gate.bindLive(e, {
            kept: () => (active.keptUsage ? { usage: active.keptUsage } : undefined),
            markLive: false,
            stop: (why) => {
              if (why !== "closing" || active.stopping || active.finished) return;
              active.stopping = endUnconfirmed(state, active);
              void active.stopping.catch(() => {});
            },
          });
          state.active = active;
          gate.handoff(e, () => runTurn(state, turn, active), (error) => {
            // runTurn handles its own failures; anything that escapes ends the turn here, never silently.
            failTurn(state, active, error instanceof Error ? error.message : String(error));
            return null;
          });
          return { turnId };
        }, () => null);
      },
      async onPostureChange(threadId) { await threads.get(threadId)?.active?.onPostureChange?.(); },
      async interruptTurn(threadId) {
        gate.ask(threadId);
        const state = threads.get(threadId);
        const active = state?.active;
        if (!state || !active || active.finished) return;
        if (active.stopping) {
          if (state.host?.shutdownFailed && !active.fatalPending) active.stopping = endUnconfirmed(state, active);
        } else if (state.host && !state.host.fatal && state.host.selection?.classification === "regular" && state.sessionId && active.nativeTurnId) {
          const host = state.host;
          const interruptMethod = "turn/interrupt";
          const interrupt = musePromptCommand(host.connection, host.admissions, interruptMethod, { sessionId: state.sessionId, turnId: active.nativeTurnId }, {
            stopped: () => host.closed || Boolean(host.fatal) || state.active !== active || active.finished,
          });
          const ended = new Promise<void>((resolve) => { active.onFinished = resolve; });
          active.stopping = Promise.race([
            interrupt.then(() => ended), // turn/completed (cancelled) settles it
            new Promise((resolve) => setTimeout(resolve, INTERRUPT_CONFIRM_MS).unref?.()),
          ]).catch(() => {}).then(() => endUnconfirmed(state, active));
        } else {
          // Before Muse accepts a turn, close the host that carries its key.
          active.stopping = endUnconfirmed(state, active);
        }
        // Acknowledgement leaves the turn running until turn/completed or confirmed host shutdown.
        await active.stopping;
        return active.finished ? { closeConfirmed: true } : { closeConfirmed: false, reason: "stop-failed" };
      },
      async respondToRequest(threadId, requestId, decision): Promise<RequestOutcome> {
        const execWipe = execWipeAsks.get(execWipeKey(threadId, requestId));
        if (execWipe) {
          if (decision.behavior !== 'allow' && decision.behavior !== 'deny') return 'unavailable';
          if (!await execWipe(decision.behavior)) return 'unavailable';
          return decision.behavior === 'allow' ? 'allowed-once' : 'rejected';
        }
        const state = threads.get(threadId);
        const pending = state?.pending.get(requestId);
        if (!state?.host || !pending || pending.host !== state.host || pending.active !== state.active || pending.active.stopping || pending.active.finished || pending.resolving) return "unavailable";
        // Each ask is answered once: a second answer finds nothing.
        pending.resolving = true;
        pending.active.pendingAnswerDeliveries++;
        const turnId = state.active?.turnId;
        let nativeConfirmed = false;
        const resolved = (behavior: "deny" | "allow" | "answer", source: "system" | "user") => {
          if (state.pending.get(requestId) !== pending) return;
          state.pending.delete(requestId);
          // In-process tool loop: consuming this decision is the native receipt.
          answerTransport.confirm(threadId, requestId, Promise.resolve(true));
          nativeConfirmed = true;
          emit({ type: "request.resolved", threadId, ...(turnId ? { turnId } : {}), requestId, behavior, source });
        };
        let releaseHeld=false;
        try {
          if (pending.kind === "approval" && pending.approval) {
            const choices = pending.approval.availableChoices;
            if (decision.behavior === "allow") {
              if(pending.active.permissionNow?.().noLimits===true&&!answerTransport.guardRelease(threadId,requestId,()=>guardEngineRelease({threadId,requestId,turnId:pending.active.turnId,providerInstanceId:instanceId},pending.operationInput))){pending.resolving=false;return 'unavailable';}
              const once = museAllowOnce(choices);
              if (!once) {
                // No one-off allow on offer: nothing broader is ever picked, so the ask is refused.
                const deny = museDeny(choices);
                if (deny) await decide(state, pending.approval, deny, pending.host, pending.active);
                resolved("deny", "system");
                return "unavailable";
              }
              await decide(state, pending.approval, once, pending.host, pending.active,()=>{if(pending.active.permissionNow?.().noLimits===true&&!answerTransport.guardRelease(threadId,requestId,()=>guardEngineRelease({threadId,requestId,turnId:pending.active.turnId,providerInstanceId:instanceId},pending.operationInput))){releaseHeld=true;throw new Error('protected-release-held');}});
              resolved("allow", "user");
              return "allowed-once";
            }
            const deny = museDeny(choices);
            if (!deny) return "unavailable";
            await decide(state, pending.approval, deny, pending.host, pending.active);
            resolved("deny", "user");
            return "rejected";
          }
          const questions = pending.questions ?? [];
          const answers = decision.behavior === "answer"
            ? decision.answers ?? (decision.message ? answersFromMessage(questions, decision.message) : null)
            : null;
          if (!answers?.length) {
            await ownedCommand(state, pending.host, pending.active, "userInput/cancel", { sessionId: pending.sessionId, userInputId: requestId,
              reason: "The person closed this question without answering." });
            resolved("deny", "user");
            return "rejected";
          }
          await ownedCommand(state, pending.host, pending.active, "userInput/answer", { sessionId: pending.sessionId, userInputId: requestId, answers: museAnswers(questions, answers) });
          resolved("answer", "user");
          return "answered";
        } catch {
          if(releaseHeld){pending.resolving=false;return "unavailable";}
          resolved("deny", "system");
          return "unavailable";
        } finally {
          pending.resolving = false;
          const active = pending.active;
          // The outer strict API must publish its accepted native receipt before
          // a terminal retires AnswerDelivery. Waiting here would deadlock that
          // wrapper, which is awaiting this method's return.
          const settlement = nativeConfirmed ? answerTransport.deliverySettled(threadId, requestId) : Promise.resolve();
          void settlement.then(() => {
            active.pendingAnswerDeliveries--;
            if (state.active !== active || active.finished || active.stopping) return;
            if (active.earlyTerminal && active.pendingAnswerDeliveries === 0) {
              const terminal = active.earlyTerminal; active.earlyTerminal = undefined;
              onNotification(state, pending.host, "turn/completed", terminal);
            }
          });
        }
      },
      async steer(threadId, text, beforeWrite): Promise<SteerDelivery> {
        const state = threads.get(threadId);
        const active = state?.active;
        if (!state?.host || !state.sessionId || !active?.nativeTurnId || active.finished) return "rejected";
        const host = state.host;
        let written = false;
        host.commands++;
        try {
          await musePromptCommand(host.connection, host.admissions, "turn/steer", {
            sessionId: state.sessionId, expectedTurnId: active.nativeTurnId,
            input: [{ type: "text", text: active.posture === "ask" ? `${ASK_STOP_PROMPT}\n\n${text}` : text }],
          }, {
            entry: active.entry,
            beforeSubmit: () => {
              if (!museTurnModel(host.selection?.model)) throw new Error(MUSE_NO_REGULAR_MODEL_LINE);
              beforeWrite?.();
            },
            stopped: () => host.closed || state.host !== host || state.active !== active || active.finished || Boolean(active.stopping),
            onSubmit: () => { written = true; },
            notWritten: () => { written = false; },
          });
          return "delivered";
        } catch (error) {
          if (state.host === host && host.owner === active.turnId) {
            try { await retireHost(host, error instanceof Error ? error.message : "Muse steer failed."); } catch { return "uncertain"; }
          }
          return written ? "uncertain" : "rejected";
        } finally { host.commands--; }
      },
      resetSession: resetThread,
      async closeThread(threadId) {
        if (gate.hasOpen(threadId)) return false;
        await resetThread(threadId);
        const state = threads.get(threadId);
        return !gate.hasOpen(threadId) && !state?.active && !state?.host;
      },
      hasSession: (threadId) => Boolean(threads.get(threadId)?.sessionId),
      async stopAll() {
        gate.ask();
        return stopEverything();
      },
      onEvent(listener) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    };

    const initialModels = refreshModels();
    void initialModels.catch(() => {});
    return withRequestDelivery({
      instanceId,
      driverKind: DRIVER_KIND,
      displayName: input.displayName,
      enabled: input.enabled,
      get models() { return catalog; },
      refreshModels,
      adapter,
      async snapshot(): Promise<ProviderSnapshot> {
        guardSpawn();
        const wasMissing = !executable;
        if (!checkExecutable()) return { state: "unavailable", reason: MUSE_NOT_INSTALLED_NOTE, authenticated: false };
        if (wasMissing) await refreshModels();
        const powerStatus = (): ProviderSnapshot => ({ state: "unavailable", reason: MUSE_POWER_REFUSED_NOTE, authenticated: false });
        if (powerBlocked()) return powerStatus();
        // A prior successful version must not hide a later catalog/session refusal. Retry the probe at the deadline.
        if (powerFailures && !versionProbing) { version = undefined; versionProbe = undefined; }
        version ??= await probeVersion();
        if (!executable) return { state: "unavailable", reason: MUSE_NOT_INSTALLED_NOTE, authenticated: false };
        if (powerFailures) return powerStatus();
        if (version === undefined) return { state: "unavailable", authUnverified: true };
        if (version === null) {
          version = undefined;
          return { state: "unavailable", reason: "Muse Code did not start when Murage checked its version; check the engine installation", setupAction: "repair" };
        }
        if (!museSignedIn(input.environment, childEnv())) {
          // Installed but signed out (SE27): available and not signed in, so the setup card shows Murage's own Sign in, not Install.
          return { state: "available", reason: signInNeededLine(DRIVER_KIND, "Muse Code", MUSE_SIGN_IN_NOTE), authenticated: false, version };
        }
        return {
          state: "available", version,
          ...(input.environment[MUSE_KEY_ENV]?.trim() ? { authenticated: true, billing: "metered" as const } : { authUnverified: true as const }),
          ...(!catalogLoaded ? { versionNote: MUSE_MODELS_LOADING_NOTE } : {}),
        };
      },
      async dispose() {
        disposed = true;
        // STOP-NONACP dispose order: close the gate (closing for every turn now and later), stop the live handles, drain bounded,
        // settle what is still open as closing, then the existing reap decides listeners.clear().
        gate.close();
        const reaping = Promise.allSettled([
          stopEverything(),
          ...[...auxiliaryCleanup.values()].map(clean => clean()),
          ...(versionProbe ? [versionProbe] : []),
        ]);
        // Muse's live stop IS the reap (stopEverything ends each turn after its host is confirmed closed), so the drain races it. Two kinds of
        // open turn never settle from the gate: an asked Stop on a live turn (its ending, interrupted, is emitted only once the host is
        // confirmed closed: "disposes only once the host of an acknowledged interrupt has ended"), and a turn held by a host shutdown that
        // was never confirmed (no turn.completed, so the thread's ownership is retained: the L12 T08/T11 tests). Everything else open at the
        // bound ends as closing now, even if a host close is hung.
        const settleable = (e: GateEntry) => !(e.asked && e.live) && !entryThreads.get(e)?.host?.shutdownFailed;
        const open = await Promise.race([gate.drain(providerCloseDeadlineMs()), reaping.then(() => gate.drain(0))]);
        gate.settleOutstanding(open.filter(settleable));
        const results = await reaping;
        gate.settleOutstanding((await gate.drain(0)).filter(settleable));
        if (results.some(result => result.status === "rejected") || liveChildren.size) throw new Error("MUSE_SHUTDOWN_UNCONFIRMED");
        threads.clear();
        listeners.clear();
      },
    }, answerTransport);
  },
};
