import { EMBER_AVATAR_STATES, type EmberAvatarState } from "@/components/EmberAvatar";
import { hostStoppedReason } from "../../shared/host-stop";
import { sendNoticeCode } from "../../shared/send-notice";
import { EMBER_COLOR_HEX } from "../../shared/ember-colors";

/** The mascot's behaviour vocabulary — EmberAvatar's 39 states, under the
 * app's historical names. */
export type EmberState = EmberAvatarState;
export const EMBER_STATES = EMBER_AVATAR_STATES;

/** EmberAvatar ships French group labels; the app shows these instead. The
 * memberships mirror its STATE_GROUPS exactly. */
export const STATE_GROUPS = {
  Lifecycle: ["sleeping", "waking", "idle", "listening", "thinking", "searching", "working"],
  Reactions: [
    "excited",
    "surprised",
    "suspicious",
    "angry",
    "drowsy",
    "happy",
    "curious",
    "confused",
    "bored",
    "proud",
    "shy",
    "sad",
    "laughing",
    "scared",
    "playful",
    "celebrate",
  ],
  "Agent morphs": ["orbit", "radar", "progress"],
  "Product cycle": [
    "spawning",
    "humming",
    "loading",
    "dictating",
    "writing",
    "sending",
    "receiving",
    "uploading",
    "notifying",
    "alerting",
    "dragging",
    "bouncing",
    "powering-down",
  ],
} satisfies Record<string, EmberState[]>;

export const EMBER_COLOR_NAMES = [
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
] as const;

export type EmberColor = (typeof EMBER_COLOR_NAMES)[number];

export const EMBER_COLORS: Record<EmberColor, string> = EMBER_COLOR_HEX;

export const EMBER_MOTIONS = [
  "arrive",
  "switch",
  "customize",
  "alert",
  "thinking",
  "working",
  "launch",
  "success",
  "celebrate",
  "blink",
  "surprise",
  "failure",
] as const;

export type EmberMotion = "none" | (typeof EMBER_MOTIONS)[number];

/**
 * The face used to be ten hand-drawn SVGs; it is now the engine's 39 states.
 * Bots saved under the old vocabulary still carry one of these ten names, so
 * they are translated on read rather than migrated in place — a bot's stored
 * face should survive a downgrade too.
 */
interface LegacyStates {
  [state: string]: EmberState;
}

const LEGACY_STATES: LegacyStates = {
  deadpan: "idle",
  friendly: "happy",
  focused: "working",
  thinking: "thinking",
  excited: "excited",
  sleepy: "drowsy",
  surprised: "surprised",
  skeptical: "suspicious",
  worried: "scared",
  mischievous: "playful",
};

const KNOWN_STATES = new Set<string>(EMBER_STATES);

/** Resolves any stored value — current, legacy or junk — to a real state. */
export function normalizeState(value: string | null | undefined): EmberState | null {
  if (!value) return null;
  if (KNOWN_STATES.has(value)) return value as EmberState;
  return LEGACY_STATES[value] ?? null;
}

/**
 * The states worth offering in the appearance picker.
 *
 * The engine carries 39, but many are transient beats the app drives itself
 * (`sending`, `alerting`, `powering-down`) and make no sense as a bot's resting
 * face. More importantly, states share resting faces: `happy`, `excited` and
 * `playful` all rest on expression 2, and `curious`, `surprised` and `scared`
 * all rest on 3 — they differ in which faces they *drift* to, which a static
 * swatch cannot show. Offering them all gave 15 buttons showing 8 pictures.
 *
 * Across all 39 states there are only 11 distinct resting faces, so this is one
 * state per face, chosen for the clearest name. Every swatch looks different.
 */
export const PICKABLE_STATES = [
  "idle", // expression 0
  "happy", // 2
  "curious", // 3
  "drowsy", // 4
  "working", // 7
  "thinking", // 8
  "listening", // 10
  "sleeping", // 13
  "suspicious", // 14
  "proud", // 15
] satisfies EmberState[];

type MascotMessage = {
  kind: string;
  tool?: { name?: string; ok?: boolean; notRun?: true };
};

/** A settled, not-successful activity that is really a failure. A host-stop
 * notice (shared/host-stop.ts) is ok:false too, but it is a neutral stop —
 * the transcript shows a StoppedRow, not a red card — and the face must not
 * flinch at it. A step the engine never ran is neutral too. */
export function activityFailed(message: Pick<MascotMessage, "kind" | "tool"> | undefined): boolean {
  return message?.kind === "activity" && message.tool?.ok === false && !message.tool.notRun && hostStoppedReason(message.tool.name) === undefined && sendNoticeCode(message.tool.name) === undefined;
}

export type MascotBotProfile = {
  name: string;
  title?: string;
  description?: string;
  mascotExpression?: string | null;
  busy?: boolean;
  unread?: boolean;
  messages?: MascotMessage[];
  /** The conversation's sidebar line (shared/sidebar-line.ts): what the face reads when present, since a conversation not opened holds no rows. */
  sidebarLine?: MascotMessage;
};

/**
 * Selects a state from live state first, then from what the bot is about.
 * The keyword groups deliberately overlap as little as possible so a bot's
 * visual identity stays stable while its title and description are edited.
 */
export function stateForBot(bot: MascotBotProfile): EmberState {
  const pinned = normalizeState(bot.mascotExpression);
  if (pinned) return pinned;

  const last = bot.sidebarLine ?? bot.messages?.[bot.messages.length - 1];

  if (activityFailed(last)) return "alerting";
  if (bot.busy) return "working";
  if (bot.unread) return "notifying";
  if (last?.kind === "options") return "curious";

  const profile = `${bot.name} ${bot.title ?? ""} ${bot.description ?? ""}`.toLowerCase();
  const matches = (words: RegExp) => words.test(profile);

  if (matches(/\b(code|coding|developer|development|engineer|engineering|build|debug|program|software)\b/)) {
    return "working";
  }
  if (matches(/\b(research|researcher|search|investigate|strategy|strategist|study|learn|knowledge)\b/)) {
    return "searching";
  }
  if (matches(/\b(marketing|growth|launch|campaign|social|sales|outreach|brand)\b/)) {
    return "excited";
  }
  if (matches(/\b(overnight|night|background|async|queue|batch|long-running)\b/)) {
    return "drowsy";
  }
  if (matches(/\b(monitor|monitoring|incident|alert|watch|status|uptime)\b/)) {
    return "radar";
  }
  if (matches(/\b(review|reviewer|audit|critic|critique|quality|qa|test|legal)\b/)) {
    return "suspicious";
  }
  if (matches(/\b(security|secure|compliance|risk|privacy|finance|financial)\b/)) {
    return "scared";
  }
  if (matches(/\b(design|designer|creative|brainstorm|art|illustration|music|story)\b/)) {
    return "playful";
  }
  if (matches(/\b(support|help|success|onboarding|coach|teacher|guide|welcome)\b/)) {
    return "happy";
  }

  return "idle";
}

/** Motion means something is happening: a resting bot holds a resting pose.
 * One rule for the sidebar rows and the chat header, so the two cannot drift. */
export function isMascotAnimated(
  signals: { busy?: boolean; unread?: boolean },
  motionKind: string | undefined,
): boolean {
  return Boolean(signals.busy) || Boolean(signals.unread) || (motionKind ?? "none") !== "none";
}
