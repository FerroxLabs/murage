// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// GROKPLANWAY-1029: a Grok plan runs through Grok's own program (the grokAgent driver). Bots that still use Murage's earlier Grok
// plan sign-in move over after one press of the owner: same model, same chats. The press is for the one account the card named, and holds
// only while Grok's own program is signed in to it. What is busy moves when it is idle, a bot with a model that is missing there stays as it
// is, and the earlier sign-in is removed only once nothing uses it. The owner's press is kept in one small file, so a restart carries on; a
// release that does not know the file ignores it.
import { existsSync, readFileSync, rmSync } from "node:fs";
import { z } from "zod";
import { registerBusyloopPayloadSite } from "../shared/flux-route.ts";
import { SIGNIN_CONNECTION_IDS } from "../electron/model-signin-presets.mjs";
import { writeFileAtomic } from "./atomic.ts";
import { EFFORT_LEVELS, type EffortLevel, type ModelSelection } from "./contracts.ts";
import type { GrokPlanMoveReading } from "../shared/setup.ts";
import type { BotRecord, TaskRecord } from "./store.ts";

export const OLD_GROK_PLAN = SIGNIN_CONNECTION_IDS.supergrok;
/** The learning connection Settings saves for the earlier sign-in (memory/extractor-connections.ts). */
export const OLD_GROK_LEARNING = `provider:${OLD_GROK_PLAN}`;
/** `waits`: the bots whose model was missing there at the press, with that model. They stay until the owner chooses, whatever is listed later.
 *  `named`: what the card named and has not moved yet. Only that moves; what is put on the earlier sign-in later is asked about again. */
const pressSchema = z.object({ instanceId: z.string().min(1).max(180), revision: z.string().min(1).max(100), account: z.string().min(1).max(100), waits: z.array(z.string()), named: z.array(z.string()) });
type Press = z.infer<typeof pressSchema>;

/** Grok's own program, signed in with a plan. */
export interface GrokProgram { instanceId: string; account: string; models: ReadonlySet<string>; efforts: readonly EffortLevel[] }
export interface GrokPlanMoveDeps {
  file: string;
  /** "Not now", for one earlier sign-in. */
  laterFile: string;
  /** The earlier sign-in; null: there is none; undefined: the desktop has not said yet. */
  earlier(): { revision: string; works?: boolean } | null | undefined;
  /** null: not signed in with a plan there; undefined: that could not be read just now; "update": too old to run bots. */
  program(instanceId: string): Promise<GrokProgram | "update" | null | undefined>;
  bots(): readonly BotRecord[];
  /** A turn or a waiting message of this bot still belongs to the earlier sign-in. */
  busy(bot: BotRecord): boolean;
  /** What a chat on its limit backup goes back to. */
  limitReturn(rowId: string): "following" | ModelSelection | undefined;
  moveBot(botId: string, patch: Partial<Pick<BotRecord, "modelSelection" | "limitBackup">>): void;
  moveChat(botId: string, threadId: string, modelSelection: ModelSelection): void;
  learning(): string | null;
  moveLearning(instanceId: string): Promise<void>;
  defaultUsesEarlier?(): boolean;
  /** A turn still runs on the earlier sign-in. */
  running(): boolean;
  removeEarlier(): void;
}

const LEARNING = "learning";
const earlierPlan = (selection: ModelSelection | null | undefined): boolean => selection?.connectionId === OLD_GROK_PLAN;
/** The level of Grok's own program nearest to the one the bot has; of two equally near, the lower one. */
const nearestEffort = (effort: EffortLevel, has: readonly EffortLevel[]): EffortLevel | undefined => {
  const at = (level: EffortLevel) => EFFORT_LEVELS.indexOf(level);
  return [...has].sort((a, b) => Math.abs(at(a) - at(effort)) - Math.abs(at(b) - at(effort)) || at(a) - at(b))[0];
};
const waiting = (bot: BotRecord, selection: ModelSelection): string => `${bot.id} ${selection.model}`;
const chatsOf = (bot: BotRecord): readonly TaskRecord[] => bot.tasks ?? [];
const useOf = (bot: BotRecord, { threadId, selection }: { selection: ModelSelection; threadId?: string }): string =>
  JSON.stringify([bot.id, threadId, selection.instanceId, selection.model]);

export class GrokPlanMove {
  private readonly deps: GrokPlanMoveDeps;
  private stepping: Promise<void> | undefined;
  private pressNumber = 0;
  constructor(deps: GrokPlanMoveDeps) { this.deps = deps; }

  /** Every selection of this bot that names the earlier sign-in, and the chat that holds it. */
  private selections(bot: BotRecord): Array<{ selection: ModelSelection; threadId?: string }> {
    const chats = chatsOf(bot).flatMap(({ threadId, modelSelection, limitFailover }) => {
      const was = limitFailover ? this.deps.limitReturn(limitFailover) : undefined;
      return [{ selection: modelSelection, threadId }, { selection: was === "following" ? undefined : was, threadId }];
    });
    return [{ selection: bot.modelSelection }, ...chats, { selection: bot.limitBackup?.selection }, { selection: bot.staged?.intended.modelSelection },
      { selection: bot.pendingRevision?.fields.modelSelection }].filter((each): each is { selection: ModelSelection; threadId?: string } => earlierPlan(each.selection));
  }
  /** What the owner has to choose again: the first selection of this bot that Grok's own program does not have, or did not have at the press. */
  private missing(bot: BotRecord, models: ReadonlySet<string>, press: Press | undefined) {
    return this.selections(bot).find(({ selection }) => !models.has(selection.model) || press?.waits.includes(waiting(bot, selection)));
  }

  private press(): Press | undefined {
    try { return pressSchema.parse(registerBusyloopPayloadSite("read", JSON.parse(readFileSync(this.deps.file, "utf8")))); } catch { return undefined; }
  }
  /** The press still holds: a sign-in made later in an earlier release is asked about again. */
  private held(): Press | undefined {
    const press = this.press(), earlier = this.deps.earlier();
    return press && earlier !== null && (!earlier || earlier.revision === press.revision) ? press : undefined;
  }
  /** Everything that uses the earlier sign-in now: the bots, their chats and learning. */
  private using(): string[] {
    return [...this.deps.bots().flatMap(bot => this.selections(bot).map(use => useOf(bot, use))), ...(this.deps.learning() === OLD_GROK_LEARNING ? [LEARNING] : [])];
  }
  /** Nothing changes; Needs you stops asking about this sign-in for as long as it works. A yes that still waited ends first, so a stop
   *  between the two writes leaves no yes behind. */
  later(): boolean {
    ++this.pressNumber;
    rmSync(this.deps.file, { force: true });
    const earlier = this.deps.earlier();
    if (earlier) writeFileAtomic(this.deps.laterFile, earlier.revision, { mode: 0o600 });
    return Boolean(earlier);
  }
  private get saidLater(): boolean {
    const earlier = this.deps.earlier();
    try { return readFileSync(this.deps.laterFile, "utf8") === earlier?.revision; } catch { return false; }
  }
  get pending(): boolean { return existsSync(this.deps.file); }

  /** What the card says; undefined where there is no earlier sign-in. `known`: the models of Grok's own program, as last listed. */
  reading(program: Pick<GrokPlanMoveReading, "instanceId" | "earlier" | "account" | "update">, known: ReadonlySet<string>): GrokPlanMoveReading | undefined {
    if (!this.deps.earlier()) return undefined;
    const held = this.held(), press = held && !program.update && held.account === program.account?.id && this.using().every(id => held.named.includes(id)) ? held : undefined;
    const users: Array<GrokPlanMoveReading["users"][number]> = this.deps.bots().filter(bot => this.selections(bot).length).map(bot => {
      const missing = this.missing(bot, known, press);
      return { id: bot.id, name: bot.name, ...(missing ? { otherModel: true as const, ...(missing.threadId ? { threadId: missing.threadId } : {}) } : {}) };
    });
    if (this.deps.learning() === OLD_GROK_LEARNING) users.push({ id: LEARNING, name: "", learning: true });
    return { ...program, pressed: Boolean(press), users, ...(this.deps.defaultUsesEarlier?.() ? { defaultUsesEarlier: true } : {}), ...(!press && this.deps.earlier()?.works ? { later: this.saidLater } : {}) };
  }

  /** The owner's press, for the account the card named. */
  async start(instanceId: string, account: string, prepare?: () => Promise<boolean>): Promise<"pressed" | "signed_out" | "unread" | "update" | "other_account" | "superseded" | "busy"> {
    const number = ++this.pressNumber, named = this.using(), earlier = this.deps.earlier();
    if (earlier && prepare && !await prepare()) return "busy";
    const program = earlier && await this.deps.program(instanceId);
    const current = this.deps.earlier();
    if (number !== this.pressNumber || (earlier && current !== undefined && current?.revision !== earlier.revision)) return "superseded";
    if (!earlier || !program) return program === undefined ? "unread" : "signed_out";
    if (program === "update") return program;
    if (program.account !== account) return "other_account";
    const waits = this.deps.bots().flatMap(bot => this.selections(bot)
      .filter(use => named.includes(useOf(bot, use)) && !program.models.has(use.selection.model)).map(({ selection }) => waiting(bot, selection)));
    writeFileAtomic(this.deps.file, JSON.stringify({ instanceId, revision: earlier.revision, account, waits, named } satisfies Press), { mode: 0o600 });
    rmSync(this.deps.laterFile, { force: true }); // if this move stops, Needs you asks again
    await this.step();
    return "pressed";
  }

  step(): Promise<void> { return this.stepping ??= this.run().finally(() => { this.stepping = undefined; }); }

  private async run(): Promise<void> {
    if (!this.pending || this.deps.earlier() === undefined) return;
    const number = this.pressNumber, press = this.held();
    if (!press) { rmSync(this.deps.file, { force: true }); return; }
    const program = await this.deps.program(press.instanceId);
    if (!program || program === "update" || number !== this.pressNumber || !this.held()) return;
    // signed in to another account since the press: the card asks again, for that one
    if (program.account !== press.account) { rmSync(this.deps.file, { force: true }); return; }
    const moved = (selection: ModelSelection | null | undefined): ModelSelection | undefined => {
      if (!selection || !earlierPlan(selection)) return undefined;
      const effort = selection.effort && nearestEffort(selection.effort, program.efforts);
      return { instanceId: program.instanceId, model: selection.model, ...(effort ? { effort } : {}) };
    };
    const used = this.using().length > 0;
    for (const { id } of [...this.deps.bots()]) {
      const bot = this.deps.bots().find(each => each.id === id), uses = bot && this.selections(bot);
      if (!bot || !uses?.length || uses.some(use => !press.named.includes(useOf(bot, use)))) continue;
      // a bot that waits for the owner's approval keeps exactly what the owner was shown
      if (bot.staged || bot.pendingRevision || this.deps.busy(bot) || this.missing(bot, program.models, press)) continue;
      const modelSelection = moved(bot.modelSelection), backup = moved(bot.limitBackup?.selection);
      if (modelSelection || backup) this.deps.moveBot(id, { ...(modelSelection ? { modelSelection } : {}), ...(backup ? { limitBackup: { ...bot.limitBackup!, selection: backup } } : {}) });
      for (const chat of chatsOf(bot)) {
        const own = chat.limitFailover ? undefined : moved(chat.modelSelection);
        if (own) this.deps.moveChat(id, chat.threadId, own);
      }
    }
    if (press.named.includes(LEARNING) && this.deps.learning() === OLD_GROK_LEARNING) await this.deps.moveLearning(program.instanceId);
    if (number !== this.pressNumber) return;
    // What moved is no longer named: put back on the earlier sign-in, it is asked about. With only such things left the yes is done.
    const now = this.held(), using = this.using(), named = now?.named.filter(id => using.includes(id));
    if (now && using.length && !named!.length) { rmSync(this.deps.file, { force: true }); return; }
    if (now && named!.length < now.named.length) writeFileAtomic(this.deps.file, JSON.stringify({ ...now, named: named! } satisfies Press), { mode: 0o600 });
    // Removed on a later step than the last move, so a turn that was just starting has its route by then and is seen.
    if (!used && !this.deps.defaultUsesEarlier?.() && !this.deps.running()) this.deps.removeEarlier();
  }
}
