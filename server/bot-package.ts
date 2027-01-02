import { z } from "zod";
import { createHash } from "node:crypto";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";

import { BOT_DESCRIPTION_PORTABLE_MAX } from "../shared/bot-profile.ts";
import { ROUTINE_INSTRUCTIONS_MAX } from "../shared/routine-instructions.ts";
import { schemaIssue, type JsonValue } from "./schema.ts";
import type { EmberColor } from "./store.ts";
import type { TeamManifestMember } from "./team-manifest.ts";

export const BOT_PACKAGE_FORMAT = "murage.package" as const;
export const BOT_PACKAGE_VERSION = 1 as const;
export const EMBERBOT_MARKDOWN_VERSION = 1 as const;
/** Compatibility for existing integrations; new exports use emberbot. */
export const BOTMRR_MARKDOWN_VERSION = EMBERBOT_MARKDOWN_VERSION;

const COLORS = [
  "green",
  "blue",
  "red",
  "orange",
  "purple",
  "cyan",
  "pink",
  "yellow",
  "teal",
  "coral",
] as const satisfies readonly EmberColor[];

const requiredText = (max: number) =>
  z.string({ error: "must be text" }).trim().min(1, { message: "is required" }).max(max, { message: "is too long" });

const optionalText = (max: number) =>
  z
    .union([z.string({ error: "must be text" }), z.null(), z.undefined()])
    .transform((value) => value?.trim() || undefined)
    .refine((value) => value === undefined || value.length <= max, { message: "is too long" })
    .optional();

const key = requiredText(64).regex(/^[a-z0-9][a-z0-9_-]*$/, {
  message: "may only contain lowercase letters, numbers, - and _",
});
const MAX_DATE_MS = 8_640_000_000_000_000;

const packageSchema = z.object({
  format: z.literal(BOT_PACKAGE_FORMAT, { error: "This is not a Murage package" }),
  version: z.literal(BOT_PACKAGE_VERSION, { error: "Package version is not supported" }),
  package: z.object({
    id: requiredText(80).regex(/^[a-z0-9][a-z0-9-]*$/, { message: "must be a lowercase slug" }),
    release: requiredText(30).regex(/^\d+\.\d+\.\d+$/, { message: "must be semantic versioning" }),
    name: requiredText(100),
    tagline: requiredText(160),
    summary: requiredText(2_000),
    category: requiredText(80),
    author: z.object({ name: requiredText(100), url: optionalText(500) }),
    license: requiredText(80),
    featured: z.boolean().optional(),
    tags: z.array(requiredText(80)).max(30).optional(),
    outcomes: z.array(requiredText(240)).min(1).max(12),
    setupMinutes: z.number().int().min(1).max(240),
    requirements: z.object({
      apps: z.array(z.object({
        slug: key,
        label: requiredText(100),
        reason: requiredText(240),
        optional: z.boolean().optional(),
      })).max(30),
      capabilities: z.array(requiredText(80)).max(20),
      platforms: z.array(requiredText(80)).max(10).optional(),
    }),
    agents: z.array(z.object({
      key,
      name: requiredText(100),
      title: optionalText(200),
      description: optionalText(BOT_DESCRIPTION_PORTABLE_MAX),
      /** Portable intent only; importing never grants coordination authority. */
      role: z.enum(["individual", "member", "leader", "chief"]).optional(),
      team: optionalText(200),
      appearance: z.object({
        color: z.enum(COLORS, { error: "is not supported" }),
        mascotExpression: optionalText(80),
        mascotBody: optionalText(40),
        // H63: a prop id this build cannot use (a newer release, any length) is dropped, never a failed import.
        mascotProp: optionalText(40).catch(undefined),
      }),
      playbooks: z.array(key).max(40).optional(),
      /** Bot email (1.0.9, section 7): this bot had an address where it came from. Import keeps email off and offers one. */
      emailIntent: z.literal("was-on").optional(),
      skills: z.array(key).max(200).optional(),
      /** "draft-only": the installed bot prepares drafts and can never send.
       * Install stamps `draftOnly` on the bot, and the connected-app relay
       * then refuses every app action that is not a verified read
       * (server/bot-access.ts). It only ever narrows what a bot may do. */
      outbound: z.literal("draft-only").optional(),
    })).min(1).max(200),
    chiefOfStaff: key.optional(),
    rooms: z.array(z.object({
      key,
      name: requiredText(100),
      members: z.array(key).min(1).max(200),
      bulletin: optionalText(12_000),
      team: optionalText(200),
      defaultResponder: z.discriminatedUnion("kind", [
        z.object({ kind: z.literal("agent"), agent: key }),
        z.object({ kind: z.literal("everyone") }),
        z.object({ kind: z.literal("mentions") }),
      ]),
    })).max(30).optional(),
    routines: z.array(z.object({
      key,
      name: requiredText(80),
      agent: key,
      prompt: requiredText(ROUTINE_INSTRUCTIONS_MAX),
      runOn: z.enum(["ember", "cloud"]),
      schedule: z.discriminatedUnion("type", [
        z.object({ type: z.literal("once"), at: z.number().int() }),
        z.object({
          type: z.literal("daily"),
          time: requiredText(5).regex(/^([01]\d|2[0-3]):[0-5]\d$/, { message: "must use HH:MM" }),
          weekdays: z.array(z.number().int().min(0).max(6)).min(1).max(7),
        }),
        z.object({
          type: z.literal("interval"),
          everyMinutes: z.number().int().min(5).max(1_440),
          anchorAt: z.number().int().nonnegative().max(MAX_DATE_MS),
        }),
      ]),
      durationMinutes: z.number().int().min(5).max(240),
      timeoutMinutes: z.number().int().min(5).max(240).optional(),
      enabledAfterInstall: z.literal(false),
      for: z.literal("chief").optional(),
      ask: z.array(z.object({ key, question: requiredText(240), default: requiredText(2000) })).max(3).optional(),
      carryLastReport: z.boolean().optional(),
      without: z.record(key, requiredText(500).regex(/^[^\r\n\u2028\u2029]+$/)).optional(),
    })).max(50).optional(),
    playbooks: z.array(z.object({
      key,
      name: requiredText(100),
      summary: requiredText(300),
      triggers: z.array(requiredText(100)).min(1).max(30),
      instructions: requiredText(24_000),
    })).max(80).optional(),
    examples: z.array(z.object({
      title: requiredText(120),
      input: requiredText(4_000),
      output: requiredText(8_000),
    })).max(12).optional(),
  }),
});

export type ParsedBotPackage = z.infer<typeof packageSchema>;
export type BotPackageDefinition = ParsedBotPackage["package"];
export type PackageRoutine = NonNullable<BotPackageDefinition["routines"]>[number];
export type BotPackageAgent = BotPackageDefinition["agents"][number];
export type BotPackagePlaybook = NonNullable<BotPackageDefinition["playbooks"]>[number];

/** The public package guidance assigned to one agent. Keeping this association
 * beside the package parser prevents catalogue and apply paths from treating a
 * team's union of playbooks as one bot's instructions. */
export function packageAgentPlaybooks(
  pkg: BotPackageDefinition,
  agent: BotPackageAgent,
): BotPackagePlaybook[] {
  const assigned = new Set(agent.playbooks ?? []);
  return (pkg.playbooks ?? []).filter((playbook) => assigned.has(playbook.key));
}

/** Binds an adapt-existing review to exactly the persona, declared skills and
 * assigned playbooks that route is permitted to change. */
export function packageAgentProfileReviewHash(pkg: BotPackageDefinition, agent: BotPackageAgent): string {
  return createHash("sha256")
    .update(JSON.stringify({ id: pkg.id, release: pkg.release, agent, playbooks: packageAgentPlaybooks(pkg, agent) }))
    .digest("hex");
}

/** Bot learning (lessons, outcomes, feedback, episodes, per-bot learning
 * settings and anything derived from prospects) is never part of a package.
 * The schema strips unknown fields on parse; this also refuses a package that
 * carries these keys, so a hand-edited or buggy export is caught loudly. */
export const PACKAGE_LEARNING_KEYS = ["learning", "prospectLearning", "prospectDerived", "lessons", "outcomes_log", "feedback", "episodes", "learningLocal", "memory_feedback", "memory_outcomes", "memory_lessons"] as const;
const LEARNING_LOCAL_MARK = /(^|[\\/])learning-local([\\/]|$)/;
export function isLearningLocalPath(path: string): boolean { return LEARNING_LOCAL_MARK.test(path); }
export function assertNoLearningData(value: unknown, path = "package"): void {
  if (Array.isArray(value)) { value.forEach((item, i) => assertNoLearningData(item, `${path}[${i}]`)); return; }
  if (!value || typeof value !== "object") return;
  for (const [name, child] of Object.entries(value)) {
    if ((PACKAGE_LEARNING_KEYS as readonly string[]).includes(name)) throw new Error(`Learning data is not part of a package (${path}.${name})`);
    assertNoLearningData(child, `${path}.${name}`);
  }
}
/** True when a skill's frontmatter marks it as learned from prospect or
 * customer messages; such a skill never leaves this computer. */
export function skillIsProspectDerived(frontmatter: unknown): boolean {
  return Boolean(frontmatter) && typeof frontmatter === "object" && (frontmatter as { prospectDerived?: unknown }).prospectDerived === true;
}

export function isBotPackage(value: unknown): boolean {
  if (typeof value === "string") return /^---\r?\n[\s\S]*?\b(?:emberbot|botmrr):\s*1\b/m.test(value);
  return Boolean(value) && typeof value === "object" && !Array.isArray(value) &&
    (value as { format?: unknown }).format === BOT_PACKAGE_FORMAT;
}

function markdownDocument(markdown: string): ParsedBotPackage {
  if (Buffer.byteLength(markdown) > 1_000_000) throw new Error("The bot playbook is too large");
  const frontmatter = markdown.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!frontmatter) throw new Error("This Markdown is missing YAML frontmatter");
  let metadata: unknown;
  try {
    metadata = parseYaml(frontmatter[1]);
  } catch {
    throw new Error("This Markdown has invalid YAML frontmatter");
  }
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) {
    throw new Error("This Markdown is missing its EmberBot blueprint");
  }
  const { emberbot, botmrr, ...definition } = metadata as Record<string, unknown>;
  if (emberbot !== undefined && botmrr !== undefined) throw new Error("Use one Markdown format marker, not both");
  if ((emberbot ?? botmrr) !== EMBERBOT_MARKDOWN_VERSION) throw new Error("EmberBot Markdown version is not supported");
  for (const heading of ["Activation", "Mission", "Outcomes", "Connections", "Team", "Chief of Staff", "Completion rule"]) {
    if (!markdown.includes(`## ${heading}`)) throw new Error(`This Markdown is missing its ${heading} section`);
  }
  return {
    format: BOT_PACKAGE_FORMAT,
    version: BOT_PACKAGE_VERSION,
    package: definition as BotPackageDefinition,
  };
}

/** Parse and cross-reference one complete, portable package. Unknown fields
 * are stripped; ids, grants, credentials, paths, model selections, and
 * runtime state therefore cannot ride through the package boundary. */
export function parseBotPackage(value: JsonValue | ParsedBotPackage): ParsedBotPackage {
  const source = typeof value === "string" ? markdownDocument(value) : value;
  assertNoLearningData(source);
  const parsed = packageSchema.safeParse(source);
  if (!parsed.success) throw new Error(schemaIssue(parsed.error, "This is not a bot package"));
  const pkg = parsed.data.package;

  const unique = (values: string[], label: string) => {
    const seen = new Set<string>();
    for (const value of values) {
      if (seen.has(value)) throw new Error(`Duplicate ${label} key: ${value}`);
      seen.add(value);
    }
    return seen;
  };
  const agents = unique(pkg.agents.map((agent) => agent.key), "agent");
  const playbooks = unique((pkg.playbooks ?? []).map((playbook) => playbook.key), "playbook");
  unique((pkg.rooms ?? []).map((room) => room.key), "room");
  unique((pkg.routines ?? []).map((routine) => routine.key), "routine");

  if (pkg.chiefOfStaff && !agents.has(pkg.chiefOfStaff)) {
    throw new Error(`Unknown Chief of Staff: ${pkg.chiefOfStaff}`);
  }
  for (const agent of pkg.agents) {
    for (const playbook of agent.playbooks ?? []) {
      if (!playbooks.has(playbook)) throw new Error(`Agent ${agent.key} references unknown playbook: ${playbook}`);
    }
  }
  for (const room of pkg.rooms ?? []) {
    const members = unique(room.members, `member in room ${room.key}`);
    for (const member of members) {
      if (!agents.has(member)) throw new Error(`Room ${room.key} references unknown agent: ${member}`);
    }
    if (room.defaultResponder.kind === "agent" && !members.has(room.defaultResponder.agent)) {
      throw new Error(`Room ${room.key} has an unknown default responder`);
    }
  }
  for (const routine of pkg.routines ?? []) {
    if (routine.ask) {
      const questions = unique(routine.ask.map(item => item.key), "question");
      for (const match of routine.prompt.matchAll(/\{\{([^{}]*)\}\}/g)) {
        if (!questions.has(match[1]!)) throw new Error("Unknown routine question");
      }
      for (const name of questions) if (!routine.prompt.includes("{{" + name + "}}")) throw new Error("Unused routine question");
    }
    for (const slug of Object.keys(routine.without ?? {})) {
      if (!pkg.requirements.apps.some(app => app.slug === slug)) throw new Error("Unknown routine app");
    }
    if (!agents.has(routine.agent)) throw new Error(`Routine ${routine.key} references unknown agent: ${routine.agent}`);
  }
  return parsed.data;
}

const list = (values: string[]) => values.map((value) => `- ${value}`).join("\n");

/** Render the public artifact. The frontmatter enables deterministic imports;
 * the body describes the selected roles without assigning new authority. */
export function renderBotPackageMarkdown(document: ParsedBotPackage): string {
  const pkg = parseBotPackage(document).package;
  const frontmatter = stringifyYaml({ emberbot: EMBERBOT_MARKDOWN_VERSION, ...pkg }, { lineWidth: 0 }).trim();
  const agents = pkg.agents.map((agent) => [
    `### ${agent.name}: ${agent.title || "Specialist"}`,
    `**Role key:** \`${agent.key}\``,
    `**Role:** ${agent.role === "chief" ? "Chief of Staff" : agent.role === "leader" ? "Team leader" : agent.role === "individual" ? "Individual bot" : pkg.chiefOfStaff === agent.key ? "Chief of Staff (blueprint intent)" : "Team member"}${agent.team ? ` · ${agent.team}` : ""}`,
    agent.playbooks?.length ? `**Use these playbooks:** ${agent.playbooks.map((key) => `\`${key}\``).join(", ")}` : "",
    "",
    agent.description,
  ].filter(Boolean).join("\n\n")).join("\n\n");
  const rooms = (pkg.rooms ?? []).map((room) => [
    `### ${room.name}`,
    `**Members:** ${room.members.map((key) => `\`${key}\``).join(", ")}`,
    `**Default responder:** ${room.defaultResponder.kind === "agent" ? `\`${room.defaultResponder.agent}\`` : room.defaultResponder.kind}`,
    "",
    room.bulletin,
  ].join("\n\n")).join("\n\n");
  const routines = (pkg.routines ?? []).map((routine) => [
    `### ${routine.name}`,
    `**Owner:** \`${routine.agent}\`  `,
    `**Schedule:** ${
      routine.schedule.type === "daily"
        ? `${routine.schedule.time} on weekdays ${routine.schedule.weekdays.join(", ")}`
        : routine.schedule.type === "interval"
          ? `every ${routine.schedule.everyMinutes} minutes from ${new Date(routine.schedule.anchorAt).toISOString()}`
          : `once at ${routine.schedule.at}`
    }  `,
    `**Run limit:** ${routine.timeoutMinutes === undefined ? "none" : `${routine.timeoutMinutes} minutes`}  `,
    "**Initial state:** paused until the user enables it",
    "",
    routine.prompt,
  ].join("\n")).join("\n\n");
  const playbooks = (pkg.playbooks ?? []).map((playbook) => [
    `### ${playbook.name}`,
    `**Playbook key:** \`${playbook.key}\`  `,
    `**Use when:** ${playbook.triggers.join(", ")}`,
    "",
    playbook.summary,
    "",
    playbook.instructions,
  ].join("\n")).join("\n\n");
  const examples = (pkg.examples ?? []).map((example) => [
    `### ${example.title}`,
    "**Ask**",
    "",
    example.input,
    "",
    "**Expected result**",
    "",
    example.output,
  ].join("\n")).join("\n\n");
  const connections = pkg.requirements.apps.length
    ? pkg.requirements.apps.map((app) => `- **${app.label}${app.optional ? " (optional)" : ""}:** ${app.reason}`).join("\n")
    : "- No connected apps are required.";

  return `---\n${frontmatter}\n---\n\n# ${pkg.name}\n\n${pkg.tagline}\n\n> **Selected bot blueprint.** Review the roles and contents before use. Murage can import this Markdown definition; skill files are available only in ZIP packages.\n\n## Activation\n\nRead the whole document before acting. Confirm the user's goal and use only the roles explicitly described below. A single bot remains that bot; being first in this file does not make it a Chief or team leader. Preserve names, instructions, team relationships and selected playbooks. Importing records the intended roles; the user must assign Chief or leader authority through the normal role controls.\n\nNever request pasted passwords or secret keys. Use the platform's normal connection flow. Do not send messages, publish content, spend money, delete data, or enable a schedule without the user's explicit approval. All routines start paused.\n\nCredentials, conversations, private memory, engine sessions and permission grants are excluded. Connected apps must be configured separately. File-based skills are not embedded in this Markdown.\n\n## Mission\n\n${pkg.summary}\n\n## Outcomes\n\n${list(pkg.outcomes)}\n\n## Connections\n\n${connections}\n\n## Team\n\n${agents}\n\n## Chief of Staff\n\n${pkg.chiefOfStaff ? `The selected blueprint names \`${pkg.chiefOfStaff}\` as Chief of Staff. This is role intent, not permission or automatic promotion on import.` : "No Chief of Staff is included in this selection. Do not infer one from the order of the bots."}\n${rooms ? `\n## Shared rooms\n\n${rooms}\n` : ""}${routines ? `\n## Suggested routines\n\n${routines}\n` : ""}${playbooks ? `\n## Playbooks\n\n${playbooks}\n` : ""}${examples ? `\n## Example job\n\n${examples}\n` : ""}\n## Completion rule\n\nReturn one clear result to the user, distinguish evidence from inference, cite source links when the work uses external material, and state what still needs human approval or a connected app.\n`;
}

export function packageAgentAsMember(agent: BotPackageAgent): TeamManifestMember {
  return {
    key: agent.key,
    name: agent.name,
    title: agent.title ?? "",
    description: agent.description ?? "",
    appearance: {
      color: agent.appearance.color,
      ...(agent.appearance.mascotExpression ? { mascotExpression: agent.appearance.mascotExpression } : {}),
      ...(agent.appearance.mascotBody ? { mascotBody: agent.appearance.mascotBody } : {}),
      ...(agent.appearance.mascotProp ? { mascotProp: agent.appearance.mascotProp } : {}),
    },
  };
}

export function routineData(value: unknown): string {
  return JSON.stringify(value).replaceAll("<", "\\u003c").replaceAll(">", "\\u003e")
    .replaceAll("\u2028", "\\u2028").replaceAll("\u2029", "\\u2029");
}

/** Expand only the original blanks. Neither a default nor an answer can introduce another blank. */
export function packageRoutineInput(routine: PackageRoutine, botId: string, answers: unknown = {}) {
  const values = z.record(z.string(), requiredText(2000)).parse(answers);
  const questions = routine.ask ?? [];
  if (Object.keys(values).some(key => !questions.some(q => q.key === key))) throw new Error("Unknown answer");
  const quoted = new Map(questions.map(q => [q.key, routineData(Object.hasOwn(values, q.key) ? values[q.key] : q.default)]));
  let size = 0;
  let prompt = !questions.length ? routine.prompt : routine.prompt.replace(/\{\{([^{}]+)\}\}/g, (_, key) => {
    const value = quoted.get(key)!;
    if ((size += value.length) > ROUTINE_INSTRUCTIONS_MAX) throw new Error("Routine answers are too long");
    return value;
  });
  if (routine.without) prompt += "\nMissing app alternatives by app name (data): " + routineData(routine.without);
  if (prompt.length > ROUTINE_INSTRUCTIONS_MAX) throw new Error("Routine instructions are too long");
  const ready = routine.for || routine.ask || routine.without || routine.carryLastReport !== undefined;
  return {
    name: routine.name, prompt, botId, runOn: routine.runOn, enabled: false, schedule: structuredClone(routine.schedule),
    durationMinutes: routine.durationMinutes,
    ...(routine.timeoutMinutes === undefined ? {} : { timeoutMinutes: routine.timeoutMinutes }),
    ...(routine.carryLastReport && routine.schedule.type !== "once" ? { carryLastReport: true as const } : {}),
    ...(ready ? { permissionMode: "ask" as const, permissionExplicit: true, readyMade: "package" } : {}),
  };
}
