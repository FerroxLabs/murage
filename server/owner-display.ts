// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// MAIN Q2 ruling (1.0.20, the owner must see his own bot's text): in an
// OWNER-ONLY audience (the workspace owner in his own direct bot thread; no
// channel person, room, guest or export) a turn-wide or fail-closed audience
// mask never blanks a row. Each row is shown on its own scan instead: the
// collector's projection when it has one, else the row's own text when both
// secret scanners pass it whole. Every other audience keeps the mask.
// Owners: written by lane redacted-owner-n2 (fix/1020-redacted-owner2) and extended by
// hunt-redact2 (fix/1020-redact-residual-fable); the collector and
// policy it reads belong to the harness (server/harness/audience-collector.ts).
// On the late tip (fix/1020-redact-residual-fable) only two call sites use it: the error row the host writes
// (index.ts runtime.error) and the read of a room the owner runs (ownerOnlyTranscript). The broad reply/tool
// fallback of owner2 (ownerView over every field) is NOT taken: see fableclose-b/rd/DECISIONS.md.
import { LABEL_FLOOR, ownerValueShapeIn, redactCredentialShapesInText, redactSecretsInText, redactText } from "./redact.ts";
import type { RuntimeEvent, Subtask } from "./contracts.ts";
import type { GroupRecord } from "./store.ts";
import { ENGINE_ERROR_KIND_PREFIX, engineErrorCategory, engineKindReason } from "../shared/provider-error.ts";
import { MASKED_VALUE_BOUNDS, lightValue, mixedValue, normValue, skeletonValue, type MaskedClass, type MaskedValueView } from "./harness/masked-values.ts";

const MARKER = "«redacted»";


/** Keep display text with inline redactions and omit projections made entirely of markers. */
export function visibleProjectedText(text: unknown): string | undefined {
  return typeof text === "string" && text.replaceAll(MARKER, "").trim() ? text : undefined;
}

/** Host facts about a thread's live audience, each read from the host's own
 * records (never a request body or provider event). */
export type OwnerDisplayFacts = Readonly<{
  /** The thread is a bot's own direct thread (store.botByThread). */
  directBotThread: boolean;
  /** The thread is a room (store.groupByThread): other members read it. */
  room: boolean;
  /** threadHumanPrincipal(thread) is the workspace owner. */
  ownerPrincipal: boolean;
  /** The running turn answers to someone else (a channel person's chain). */
  notOwnerTurn: boolean;
  /** A paired channel run is live on the thread. */
  pairedChannel: boolean;
  /** q1025-owner-display (SIMPLIFY row 15): the thread is a room whose every member is one of the owner's own bots (no partitioned
   * bot, no audience setting). With the checks below (owner principal, owner turn, no paired channel) it is read like direct chat;
   * a room with a guest or a channel person fails ownerPrincipal or notOwnerTurn and keeps the shared mask. */
  ownerOnlyRoom?: boolean;
}>;

export function ownerOnlyDisplay(facts: OwnerDisplayFacts): boolean {
  return ownerDisplayFailedCheck(facts) === undefined;
}

/** redact-marker 1021: the first owner-only check above that is false (undefined when all pass), for the log line of a reply held
 * back for a shared audience. Only the check's name is logged, never a field of the row. */
export function ownerDisplayFailedCheck(facts: OwnerDisplayFacts): keyof OwnerDisplayFacts | undefined {
  if (facts.room === true ? facts.ownerOnlyRoom !== true : facts.directBotThread !== true) return facts.room === true ? "room" : "directBotThread";
  if (facts.ownerPrincipal !== true) return "ownerPrincipal";
  if (facts.notOwnerTurn !== false) return "notOwnerTurn";
  if (facts.pairedChannel !== false) return "pairedChannel";
  return undefined;
}

/** Who READS stored rows (transcript reads, SSE frames): the owner-only
 * audience above, and also a room the owner runs, read on the owner's own
 * desktop or phone. Rows the host WRITES for a room keep the shared mask
 * (ownerOnlyDisplay): the other members' engines read those rows. */
export function ownerOnlyRead(facts: OwnerDisplayFacts): boolean {
  if (ownerOnlyDisplay(facts)) return true;
  return facts.room === true && facts.ownerPrincipal === true && facts.notOwnerTurn === false && facts.pairedChannel === false;
}

export function ownerHelperRoom(group: GroupRecord, member: (id: string) => { partitionedAt?: number } | null | undefined): boolean {
  return !group.dm && !group.channelProject && !group.dmAudience && !group.partitionedFor && group.memberIds.length > 0
    && group.memberIds.every(id => { const bot = member(id); return bot != null && bot.partitionedAt === undefined; });
}

/** Use the collector's host identities and validated shape, with the original helper text. */
export function ownerSubtaskRows(event: Extract<RuntimeEvent, { type: "turn.subtask" }>, rows: readonly Subtask[], maskedValues: MaskedValueView | undefined, scrub: (text: string) => string): Subtask[] {
  const raw = event.subtasks ?? [event.subtask];
  return rows.map((row, i) => {
    const source = raw[i];
    const text = (key: "ownerLabel" | "label" | "activity" | "result", max: number) => {
      const value = source && Object.getOwnPropertyDescriptor(source, key)?.value;
      if (typeof value !== "string") return undefined;
      const shaped = redactSecretsInText(value);
      let masked = shaped;
      try { masked = maskRepeatsInPlace(shaped, maskedValues, true, 8); } catch { /* Keep shape masking if the repeat scan fails. */ }
      return scrub(masked).slice(0, max);
    };
    const label = text("ownerLabel", 160) ?? text("label", 160) ?? row.label;
    const activity = text("activity", 240), result = text("result", 240);
    return { ...row, label, ...(activity ? { activity } : {}), ...(result ? { result } : {}) };
  });
}

/** s-display (3): the owner reads the engine's own words with credential shapes masked in place, whatever the turn's scan latched;
 * every other reader keeps the projection (the bare marker when there is none, and an optional field stays absent). */
function ownerErrorText(displayed: string | undefined, raw: unknown, ownerOnly: boolean | (() => boolean), optional = false, maskedValues?: () => MaskedValueView | undefined): string | undefined {
  // q1026-redactbuild Q4 Rec A (MAIN-RULING 2026-12-03T00:15:18Z): the row is stored and other readers take it: the 1.0.25 owner zone,
  // and each repeat of a credential the turn recorded, masked in place. Never maskUnproven (E10 :32510): an incomplete list masks
  // nothing more, and a pass that throws keeps the owner zone text alone.
  if (typeof raw === "string" && (typeof ownerOnly === "function" ? ownerOnly() : ownerOnly)) {
    const text = redactText(raw, "ownerStored");
    try { return maskRepeatsInPlace(text, maskedValues?.(), true); } catch { return text; }
  }
  return optional && typeof raw === "string" ? displayed : displayed ?? MARKER;
}
/** The reason line of an error row whose provider text the audience may not see. */
export const ERROR_REASON_WITHHELD = "Murage could not show the reason for this error.";
/** An error row's reason: the owner's own view of it (ownerErrorText), but a
 * bare marker is never the reason: Murage says so in its own words instead. */
export function shownErrorReason(displayed: string | undefined, raw: unknown, ownerOnly: boolean | (() => boolean), kind?: unknown, maskedValues?: () => MaskedValueView | undefined): string {
  const shown = ownerErrorText(displayed, raw, ownerOnly, false, maskedValues) ?? MARKER;
  // An error that carries an engine kind is never "could not show the reason": the kind is a field the driver checked
  // against its own list (never message text), so Murage words it itself for every audience.
  return shown.replaceAll(MARKER, "").trim() ? shown : engineKindReason(kind) ?? ERROR_REASON_WITHHELD;
}
/** An error row's details: absent rather than a bare marker. */
export function shownErrorDetails(displayed: string | undefined, raw: unknown, ownerOnly: boolean | (() => boolean), kind?: unknown, maskedValues?: () => MaskedValueView | undefined): string | undefined {
  const shown = typeof raw === "string" ? ownerErrorText(displayed, raw, ownerOnly, true, maskedValues) : displayed;
  if (typeof shown === "string" && shown.replaceAll(MARKER, "").trim()) return shown;
  // details the audience may not read still name the engine kind (a checked token, not provider text)
  const category = engineErrorCategory(kind);
  return category ? `${ENGINE_ERROR_KIND_PREFIX}${category}` : undefined;
}

/** 1.0.20 redact-1020: what a routine run reads of a runtime event (RoutineManager.handleRuntimeEvent's presentation). A turn the collector
 * masked or never owned (a relay sealed by a revoked memory context ends the turn with an unowned error) projects only the bare marker; the
 * routine used to store that as its error or output, and its card in the owner's chat read «redacted». Its error reason follows the error
 * row (shownErrorReason: the owner's own clean words, else Murage's withheld sentence); a reply or summary that is only the marker is left
 * out, so the run keeps what it had. Every other field is the projection, or the event as before when there is none. */
export function routinePresentation<T extends object>(event: T, displayed: T | undefined, ownerOnly: boolean | (() => boolean)): T {
  const out = { ...(displayed ?? event) } as Record<string, unknown>;
  const own = (value: object | undefined, field: string) => value && Object.getOwnPropertyDescriptor(value, field)?.value;
  for (const field of ["text", "summary"]) {
    const shown = own(displayed, field);
    if (typeof shown === "string" && shown.replaceAll(MARKER, "").trim()) out[field] = shown;
    else delete out[field];
  }
  const message = own(event, "message");
  if (message !== undefined) {
    const shown = own(displayed, "message");
    out.message = shownErrorReason(typeof shown === "string" ? shown : undefined, message, ownerOnly, own(event, "errorKind"));
  }
  return out as T;
}

/** 1.0.20 redact2: the line a shared audience reads instead of an assistant message it may not show whole. */
export const REPLY_WITHHELD = "Murage held back this message because it may repeat something that must stay hidden.";
/** The text an assistant message row stores for every audience that is not the owner alone (index.ts item.completed assistant_text,
 * when ownerMaskedReplyText gives nothing): the projection with its inline redactions; MAIN-RULING 2026-11-23T00:58:16Z
 * (redact-marker): a message that would be only the marker is REPLY_WITHHELD. q1025-owner-display: the owner's own chat never comes
 * here for a reply it can mask (ownerMaskedReplyText); the 1.0.20-1.0.22 owner layers (ownerReplyText, ownerLatchedReplyText and the
 * latched verdict) are deleted. */
export function sharedReplyText(displayed: string | undefined): string {
  return withheldIfMarkerOnly(displayed ?? MARKER);
}

/** Run the private direct-chat policy on the bot's original reply. Reuse a clean
 * projection when the owner mask has no edits to make. */
export function ownerMaskedReplyText(displayed: string | undefined, raw: unknown, ownerOnly: () => boolean, maskedValues?: () => MaskedValueView | undefined, stored = false): string | undefined {
  if (typeof raw !== "string" || !raw.trim()) return undefined;
  const cleanProjection = typeof displayed === "string" && !displayed.includes("«redacted");
  if (cleanProjection && displayed !== raw && displayed !== `\n${raw}`) return undefined;
  try { if (!ownerOnly()) return undefined; } catch { return undefined; }
  // MAIN-RULING 2026-12-16T10:31:07Z (a): the owner's own view is the reply exactly as written; only the stored copy (other readers) is masked
  const shown = stored ? ownerZoneText(raw, maskedValues) : raw;
  if (shown === undefined) return undefined;
  return cleanProjection && shown === raw ? undefined : shown;
}
/** q1026-redactbuild MAIN-RULING 2026-12-03T00:15:18Z (Q4 Rec A): the stored strict `text` of an owner reply, the text every shared reader
 * of the row takes (search, recall, quotes, shares, hand-off): the 1.0.25 owner zone (redact.ts ownerStored) and the 1.0.25 credential
 * grade (MaskedValue.stored), byte for byte. The owner's own view is ownerMaskedReplyText. */
export const ownerStoredReplyText = (displayed: string | undefined, raw: unknown, ownerOnly: () => boolean, maskedValues?: () => MaskedValueView | undefined) =>
  ownerMaskedReplyText(displayed, raw, ownerOnly, maskedValues, true);
/** q1026-ownerverb F1 R4/R4b (_small/DESIGN-OWNERVERB-F1-1026.md): the strict text a reply of a finished turn is released with, judged
 * against the turn's FINAL list. Undefined = the row stays the held-back line: no whole list, a mask pass that threw (never read as
 * "nothing to mask"), or, outside the owner's own chat, a projection that repeats a value of the list (read after `carry`, the tail
 * of the turn's previous released reply). The owner's own view is not decided here (the row keeps the reply as written). */
export function releasedReplyText(displayed: string | undefined, raw: string, owner: boolean, view: MaskedValueView | undefined, carry = ""): string | undefined {
  if (!view || view.complete !== true) return undefined;
  try {
    const cleanProjection = typeof displayed === "string" && !displayed.includes("«redacted");
    if (owner && (!cleanProjection || displayed === raw || displayed === `\n${raw}`)) {
      const shown = maskRepeatsInPlace(redactText(raw, "ownerStored"), view, true);
      if (!(cleanProjection && shown === raw)) return shown;
    }
    const shared = sharedReplyText(displayed);
    return shared === REPLY_WITHHELD || repeatedClass({ ...view, carry }, shared) === undefined ? shared : undefined;
  } catch { return undefined; }
}
/** The credential-grade values of a turn's list for the owner's text, those recorded as one word apart from those with white space in them
 * (`lines`). Left out is what reads as a plain word (`string` after a `token:` label): a key has LABEL_FLOOR or more characters, letters and digits. */
const keyForms = new WeakMap<MaskedValueView, { words: MaskedValueView; lines: MaskedValueView }>();
function keyFormsOf(view: MaskedValueView): { words: MaskedValueView; lines: MaskedValueView } {
  let forms = keyForms.get(view);
  if (!forms) {
    const keys = view.values.filter(value => value.stored === true && value.norm.length >= LABEL_FLOOR && /\p{L}/u.test(value.norm) && /\p{N}/u.test(value.norm));
    const of = (spaced: boolean): MaskedValueView => ({ ...view, carry: "", values: keys.filter(value => (value.spaced === true) === spaced) });
    keyForms.set(view, forms = { words: of(false), lines: of(true) });
  }
  return forms;
}
/** Every word as written, with credential shapes and each repeat of a value of the list masked in place. A value that was one word is found
 * in groups too (spaces, line breaks or dashes between the parts); one that was a line of words never masks a run of words. */
function maskKeysIn(raw: string, { words, lines }: { words: MaskedValueView; lines: MaskedValueView }): string {
  return maskRepeatsInPlace(maskRepeatsInPlace(redactCredentialShapesInText(raw), lines, true, 0, false), words, true);
}
/** The owner's own text in a turn he started (index.ts ownerStartedAdmissions), as far as the list goes, whole or not.
 * A repeat pass that fails keeps the shapes. */
export function ownerHeldReplyText(raw: string, values?: () => MaskedValueView | undefined): string {
  try { const view = values?.(); if (view) return maskKeysIn(raw, keyFormsOf(view)); } catch { /* the shapes below */ }
  return redactCredentialShapesInText(raw);
}
/** Where the owner's live text must wait for its next words: the start of its last run of words that is so far a piece of one clear key
 * of the turn (a key written in groups), else the start of its last, still open word. */
export function ownerStreamCut(text: string, values?: () => MaskedValueView | undefined): number {
  const open = Math.max(text.lastIndexOf(" "), text.lastIndexOf("\n")) + 1;
  try {
    const view = values?.(), keys = view && keyFormsOf(view).words.values.map(boneOf);
    if (!keys?.length) return open;
    const most = keys.reduce((size, key) => Math.max(size, key.length), 0);
    let cut = open, run = "", end = text.length;
    while (end > 0) {
      let from = end;
      while (from > 0 && /\s/.test(text[from - 1]!)) from--;
      const to = from;
      while (from > 0 && /\S/.test(text[from - 1]!)) from--;
      if (from === to) break;
      const word = skeletonValue(normValue(text.slice(from, to)));
      run = word + run;
      if (run.length > most || !keys.some(key => key.includes(run))) break;
      if (word) cut = Math.min(cut, from);
      end = from;
    }
    return cut;
  } catch { return open; }
}
/** q1026-ownerverb F1 R3a (_small/DESIGN-OWNERVERB-F1-1026.md r3): the line the speaker guard cut from a reply of a finished turn, as the
 * removal row's removedText every strict reader takes: released as cut only when the turn's FINAL list is whole and the line repeats none of
 * its values under the shared-reader rules (read after `carry`). Undefined = the field stays absent. */
export function releasedCutText(raw: string, view: MaskedValueView | undefined, carry = ""): string | undefined {
  if (!view || view.complete !== true) return undefined;
  try { return repeatedClass({ ...view, carry }, raw) === undefined ? raw : undefined; } catch { return undefined; }
}
/** q1026-ownerverb F1 R4c (_small/DESIGN-OWNERVERB-F1-1026.md r3): the turn's releasable strict texts read TOGETHER, in order, before any
 * of them leaves. Each row passed its own check, but a value split over rows (12+12, 8+8+8: each part under LABEL_FLOOR) is whole in the
 * join a reader makes. A hit is a recorded value's letters and digits (skeleton: case, spacing, separators and encoding dropped), whole
 * or any LABEL_FLOOR window of it, that runs over a row boundary; every row it touches is held (the indexes returned), then the join of
 * what is left is read again, since a held row taken out joins its neighbours. A short value (a labelled credential is recorded at any
 * length) counts whole: only a match that runs over a boundary holds. Rows that are all the owner's stored copies count only
 * the values they mask (stored); a shared row counts every value. A short word alone never spans enough to hit. Throws = caller holds all.
 * ASTRA 449ced3395 High: the join is also read percent-decoded as ONE text (an escape split over a boundary, `%3` | `6`), each decoded
 * character mapped back to the rows its bytes came from (joinBones); and, with the held rows taken out, every row next to a shared row
 * is read after the released text before it with every shared-reader rule (repeatedClass: the 6- and 12-character windows too) when
 * `strict` (the texts are the strict texts to release, never the replies as written). */
const JOIN_MAX = 4 * 1024 * 1024, JOIN_CARRY = 64 * 1024;
const ESCAPE = /^%[0-9A-Fa-f]{2}/, utf8 = new TextDecoder("utf-8", { fatal: true });
/** The skeleton of `raw` percent-decoded as one text, with, for each of its characters, the first and last row (rowOf) of the raw
 * characters it came from. An escape that does not decode is read as written. */
function joinBones(raw: string, rowOf: (pos: number) => number): { bones: string; first: number[]; last: number[] } {
  const parts: string[] = [], first: number[] = [], last: number[] = [];
  const emit = (text: string, from: number, to: number) => {
    const bone = skeletonValue(normValue(text));
    if (!bone) return;
    parts.push(bone);
    const a = rowOf(from), b = rowOf(to - 1);
    for (let i = 0; i < bone.length; i++) { first.push(a); last.push(b); }
  };
  for (let at = 0; at < raw.length;) {
    if (ESCAPE.test(raw.slice(at, at + 3))) {
      const byte = (pos: number) => ESCAPE.test(raw.slice(pos, pos + 3)) ? parseInt(raw.slice(pos + 1, pos + 3), 16) : -1;
      const lead = byte(at), size = lead < 0x80 ? 1 : lead >= 0xf0 ? 4 : lead >= 0xe0 ? 3 : lead >= 0xc0 ? 2 : 0;
      const bytes = [lead];
      let end = at + 3;
      while (size && bytes.length < size && (byte(end) & 0xc0) === 0x80 && byte(end) >= 0) { bytes.push(byte(end)); end += 3; }
      let ch: string | undefined;
      if (size && bytes.length === size) try { ch = utf8.decode(Uint8Array.from(bytes)); } catch { ch = undefined; }
      if (ch !== undefined) { emit(ch, at, end); at = end; continue; }
    }
    const width = (raw.codePointAt(at) ?? 0) > 0xffff ? 2 : 1;
    emit(raw.slice(at, at + width), at, at + width);
    at += width;
  }
  return { bones: parts.join(""), first, last };
}
export function splitValueHolds(texts: ReadonlyArray<string | undefined>, owners: ReadonlyArray<boolean>, view: MaskedValueView, strict = false): Set<number> {
  const held = new Set<number>();
  texts.forEach((text, at) => { if (text === undefined) held.add(at); });
  const bonesOf = (text: string) => { const plain = skeletonValue(normValue(text)); if (!text.includes("%")) return plain; try { return skeletonValue(normValue(decodeURIComponent(text))); } catch { return plain; } };
  const rows = texts.map(text => text === undefined ? "" : bonesOf(text));
  if (rows.reduce((sum, row) => sum + row.length, 0) > JOIN_MAX) throw new Error("join-over-limit");
  const values = view.values.map(value => ({ bone: boneOf(value), stored: value.stored === true || value.shape === true })).filter(value => value.bone.length >= 2);
  for (let changed = true; changed;) {
    changed = false;
    const order = rows.map((_, at) => at).filter(at => !held.has(at));
    let join = "";
    const starts: number[] = [];
    for (const at of order) { starts.push(join.length); join += rows[at]; }
    const rowIn = (marks: number[]) => (pos: number) => { let lo = 0, hi = order.length - 1; while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (marks[mid]! <= pos) lo = mid; else hi = mid - 1; } return lo; };
    const rowAt = rowIn(starts);
    // the rows from order position `first` to `last` read together repeat a value: every one of them is held
    const holdSpan = (first: number, last: number, stored: boolean) => {
      if (first === last) return; // one row's own text: its own check decided it
      const touched = order.slice(first, last + 1);
      if (!stored && touched.every(at => owners[at])) return;
      for (const at of touched) if (!held.has(at)) { held.add(at); changed = true; }
    };
    const hit = (from: number, to: number, stored: boolean) => holdSpan(rowAt(from), rowAt(to - 1), stored);
    // ASTRA 449ced3395 High: the raw rows percent-decoded as one text (an escape cut by a boundary decodes only in the join)
    let decoded: ReturnType<typeof joinBones> | undefined, edges: number[] = [];
    if (order.some(at => texts[at]!.includes("%"))) {
      const rawStarts: number[] = [];
      let raw = "";
      for (const at of order) { rawStarts.push(raw.length); raw += texts[at]!; }
      if (raw.length > JOIN_MAX) throw new Error("join-over-limit");
      decoded = joinBones(raw, rowIn(rawStarts));
      const { first, last } = decoded;
      edges = first.map((_, at) => at).filter(at => first[at] !== last[at] || (at > 0 && last[at - 1] !== first[at]));
    }
    for (const { bone, stored } of values) {
      for (let at = join.indexOf(bone); at >= 0; at = join.indexOf(bone, at + 1)) hit(at, at + bone.length, stored);
      if (decoded) for (let at = decoded.bones.indexOf(bone); at >= 0; at = decoded.bones.indexOf(bone, at + 1)) holdSpan(decoded.first[at]!, decoded.last[at + bone.length - 1]!, stored);
      if (bone.length < LABEL_FLOOR) continue;
      const windows = new Set<string>();
      for (let at = 0; at + LABEL_FLOOR <= bone.length; at++) windows.add(bone.slice(at, at + LABEL_FLOOR));
      for (const start of starts.slice(1)) for (let at = Math.max(0, start - LABEL_FLOOR + 1); at < start && at + LABEL_FLOOR <= join.length; at++) if (windows.has(join.slice(at, at + LABEL_FLOOR))) hit(at, at + LABEL_FLOOR, stored);
      if (decoded) for (const edge of edges) for (let at = Math.max(0, edge - LABEL_FLOOR + 1); at <= edge && at + LABEL_FLOOR <= decoded.bones.length; at++) if (windows.has(decoded.bones.slice(at, at + LABEL_FLOOR))) holdSpan(decoded.first[at]!, decoded.last[at + LABEL_FLOOR - 1]!, stored);
    }
    if (changed || !strict) continue;
    // ASTRA 449ced3395 High: next to a shared row, every shared-reader rule over the boundary, read after the released rows before it
    // (held rows out; the carry cut to what can still end a value in the next row: 4 x the longest recorded value, at least CARRY). A
    // hit only the pair makes holds both, a row that repeats a value alone is held, and the scan goes on with the row before taken out
    // (one pass; a hold that joins new neighbours is read again on the next round)
    const sharedRule = (text: string, carry = "") => repeatedClass({ ...view, carry }, text) !== undefined;
    const carryMax = Math.min(JOIN_CARRY, Math.max(MASKED_VALUE_BOUNDS.CARRY, 4 * view.values.reduce((most, value) => Math.max(most, value.norm.length), 0)));
    const kept: string[] = [], keptAt: number[] = [];
    for (let k = 0; k < order.length; k++) {
      const at = order[k]!, text = texts[at]!, prev = keptAt.at(-1);
      if (prev !== undefined && !(owners[at] && owners[order[prev]!])) {
        // the released rows from kept[from] on, read before this one (cut to carryMax)
        const carryFrom = (from: number) => { let carry = ""; for (let i = kept.length - 1; i >= from && carry.length < carryMax; i--) carry = kept[i] + carry; return carry.slice(-carryMax); };
        const pairHit = (carry: string) => sharedRule(text, carry) || ((carry + text).includes("%") && sharedRule(carry + text) && !sharedRule(carry));
        // ASTRA f8b63e4076 High: every released row the match needs is held, not only the one before (`Qz4W` / `m` / `8`): the
        // nearest start that still makes the match
        let from = sharedRule(text) ? kept.length - 1 : -1;
        if (from < 0 && pairHit(carryFrom(0))) for (from = kept.length - 1; from > 0 && !pairHit(carryFrom(from)); from--);
        if (from >= 0) {
          holdSpan(keptAt[from]!, k, true);
          kept.length = from; keptAt.length = from;
          continue;
        }
      }
      kept.push(text); keptAt.push(k);
    }
  }
  return held;
}
/** The stored copy of an owner reply, the text every reader that is not the owner takes: credential shapes masked in place (redact.ts
 * ownerStored), and each repeat of a credential-grade value the turn recorded. MAIN-RULING 2026-12-16T10:31:07Z (a): the guessing
 * (maskUnproven) is deleted. A list that is not whole (`complete: false`) or a pass that throws gives nothing: the row keeps the turn's
 * shared projection (sharedReplyText), so a value the list may have missed never leaves the owner; the owner's own view is never held. */
function ownerZoneText(raw: string, maskedValues: (() => MaskedValueView | undefined) | undefined): string | undefined {
  try {
    const text = redactText(raw, "ownerStored");
    const view = maskedValues?.();
    if (view && view.complete !== true) return undefined;
    return maskRepeatsInPlace(text, view, true);
  } catch { return undefined; }
}
/** q1023-rcready (MAIN-RULING 2026-11-26T21:44:41Z HB-API-pem/jwt): a quote of a key or token the turn's tools printed (40 chars of
 * a PEM body or a JWT, no armour, so no credential shape) is masked IN PLACE too, never shown in clear: every whitespace-separated
 * token that by itself repeats a CREDENTIAL-GRADE masked value (credentialGradeView; the same matcher as the shared-audience hold)
 * becomes «redacted N chars». When the text still repeats such a value after that (a value spread over spaced tokens), the run of
 * tokens that repeats it is masked in place (maskSpreadRepeats; MAIN-RULING ownermask 2026-11-27 H1: the owner's reply is never cut
 * or masked whole for one value in it). No list, or no credential-grade value in it, leaves the shape-masked text as it is.
 * q1024-maskfix (Sean 2026-11-28: a 3,850-char reply saved as one marker, a 6-char word masked): only what is key-like is masked
 * (keyLike); a short window of a longer value is shown, and the whole reply is never one marker. */
function maskRepeatsInPlace(text: string, view: MaskedValueView | undefined, stored = false, minRepeatLength = 0, spread = true): string {
  const grade = view && credentialGradeView(view, stored, minRepeatLength);
  if (!grade) return text;
  const alone: MaskedValueView = { ...grade, carry: "" };
  const hit = (part: string, carry = "") => repeatedClass(carry ? { ...grade, carry } : alone, part) !== undefined;
  const mark = (part: string) => `«redacted ${part.length} chars»`;
  const whole = (part: string) => { const norm = normValue(part); return norm.length > 0 && grade.values.some(value => value.norm === norm); };
  // q1024-maskfix: what is masked is key-like: it repeats LABEL_FLOOR or more characters of one recorded value in a row (letters and
  // digits, any separators), or a whole recorded value (a short one is there only after a strong label: MAIN-RULING ownermask H2), or
  // holds a credential shape. A short window of a longer value is a word and is shown, alone (`staged as a Pz8Qa5 build`) or inside a
  // longer token (its length never counts)
  const { floorGrams, bones } = gradeFloors(grade);
  const repeatsFloor = (part: string) => {
    const bone = skeletonValue(normValue(part));
    for (let at = 0; at + LABEL_FLOOR <= bone.length; at++) if (floorGrams.has(bone.slice(at, at + LABEL_FLOOR))) return true;
    return bones.some(value => value.length > 0 && value.length < LABEL_FLOOR && bone.includes(value));
  };
  const decoded = (part: string) => { if (!part.includes("%")) return part; try { return decodeURIComponent(part); } catch { return part; } };
  const keyLike = (part: string) => whole(part) || repeatsFloor(part) || repeatsFloor(decoded(part)) || redactCredentialShapesInText(part) !== part || (!stored && ownerValueShapeIn(part));
  // the token's own edge punctuation stays (`VM.` -> `«redacted 20 chars».`) when its core alone still repeats the value; else the
  // whole token is masked
  const core = (token: string) => {
    const [, lead = "", body = "", tail = ""] = /^([^\p{L}\p{N}]*)([\s\S]*?)([^\p{L}\p{N}]*)$/u.exec(token) ?? [];
    if (body && body !== token && hit(body)) return keyLike(body) ? `${lead}${mark(body)}${tail}` : token;
    return keyLike(token) ? mark(token) : token;
  };
  const masked = text.replace(/\S+/g, token => {
    if (!hit(token)) return token;
    // MAIN-RULING ownermask 2026-11-27 (H1): a masked value that is one whole part of a longer token (a link's `?token=<value>`) is
    // replaced in place and the rest of the token stays, when what stays repeats nothing; else the token's core, as before
    const parts = token.split(/([=&?#/:;,|().-]+)/);
    if (parts.length > 1) {
      const inPlace = parts.map((part, at) => at % 2 === 0 && part && whole(part) ? mark(part) : part).join("");
      if (inPlace !== token && !hit(inPlace)) return inPlace;
    }
    return core(token);
  });
  if (!spread || !hit(masked, grade.carry)) return masked;
  // the text still repeats a value (spread over spaced tokens, or begun at the end of the reply before): the runs of tokens that
  // repeat it are masked in place, each only when it is key-like; every other word stays
  return maskSpreadRepeats(masked, grade.carry, hit, part => { const bone = skeletonValue(normValue(part)); return bone.length > 0 && bones.some(value => value.includes(bone)); }, keyLike);
}
/** The runs of whitespace-separated tokens of `text` that repeat a masked value (`hit`; the first run read after `carry`), each
 * replaced in place by one marker when it is key-like (`keyLike`); every other word stays. A run is the smallest one that repeats,
 * then grown over each neighbouring token that is a piece of the same value (`pieceOf`: the run with that token is still letters and
 * digits of one masked value), so no group of a spelled-out key is left beside its marker; a run that is not itself such a piece (it
 * repeats through an encoding) takes every neighbour that is one. At most REPEAT_RUNS such runs, then one linear pass for the rest,
 * and none over SPREAD_MAX: each run costs a bounded number of scans of the text. */
const REPEAT_RUNS = 32, SPREAD_MAX = 64 * 1024;
function maskSpreadRepeats(text: string, carry: string, hit: (part: string, carry?: string) => boolean, pieceOf: (part: string) => boolean, keyLike: (part: string) => boolean): string {
  if (text.length > SPREAD_MAX) return text;
  const tokens = [...text.matchAll(/\S+/g)].map(m => ({ from: m.index, to: m.index + m[0].length }));
  const span = (s: number, e: number) => text.slice(tokens[s]!.from, tokens[e]!.to);
  const cuts: { from: number; to: number }[] = [];
  let pos = 0, left = carry;
  for (let run = 0; run < REPEAT_RUNS && pos < tokens.length; run++) {
    const first = pos, before = left, upTo = (e: number) => hit(span(first, e), before);
    if (!upTo(tokens.length - 1)) break;
    let lo = first, hi = tokens.length - 1; // the first token the repeat ends in
    while (lo < hi) { const mid = (lo + hi) >> 1; if (upTo(mid)) hi = mid; else lo = mid + 1; }
    const end = lo, from = (s: number) => hit(span(s, end), s === first ? before : "");
    let a = first, b = end; // the last token it can start in
    while (a < b) { const mid = (a + b + 1) >> 1; if (from(mid)) a = mid; else b = mid - 1; }
    let start = a, stop = end;
    const exact = pieceOf(span(start, stop));
    while (stop + 1 < tokens.length && pieceOf(exact ? span(start, stop + 1) : span(stop + 1, stop + 1))) stop++;
    while (start > first && pieceOf(exact ? span(start - 1, stop) : span(start - 1, start - 1))) start--;
    if (keyLike(span(start, stop))) cuts.push({ from: tokens[start]!.from, to: tokens[stop]!.to });
    pos = stop + 1; left = "";
  }
  // past REPEAT_RUNS: each further run of neighbouring tokens that are pieces of one value and repeat it is masked in place (one
  // linear pass; a repeat that is no such run is shown, never the whole text)
  for (let s = pos; s < tokens.length; s++) {
    let e = s - 1;
    while (e + 1 < tokens.length && pieceOf(span(s, e + 1))) e++;
    if (e >= s && keyLike(span(s, e)) && hit(span(s, e))) { cuts.push({ from: tokens[s]!.from, to: tokens[e]!.to }); s = e; }
  }
  let out = "", at = 0;
  for (const cut of cuts) { out += `${text.slice(at, cut.from)}«redacted ${cut.to - cut.from} chars»`; at = cut.to; }
  return out + text.slice(at);
}
/** The LABEL_FLOOR windows and the letters-and-digits form of a grade view's values (built once per view, as the view itself). */
const floorsOf = new WeakMap<MaskedValueView, { floorGrams: Set<string>; bones: string[] }>();
function gradeFloors(grade: MaskedValueView): { floorGrams: Set<string>; bones: string[] } {
  let floors = floorsOf.get(grade);
  if (!floors) {
    const floorGrams = new Set<string>(), bones = grade.values.map(boneOf);
    for (const bone of bones) for (let at = 0; at + LABEL_FLOOR <= bone.length; at++) floorGrams.add(bone.slice(at, at + LABEL_FLOOR));
    floorsOf.set(grade, floors = { floorGrams, bones });
  }
  return floors;
}
/** The turn's masked-value view cut down to its credential-grade values (MaskedValue.shape: recorded from a PEM body or a span that
 * holds a credential shape, or right after a credential label: MAIN-RULING 2026-11-26T23:37:25Z W9), with gram windows of those
 * values only. Option B's unsure values with no credential label before them (a URL, an id), however long, are not in it: the owner
 * reads them word for word. */
const gradeViews = new WeakMap<MaskedValueView, Map<string, MaskedValueView | undefined>>();
function credentialGradeView(view: MaskedValueView, stored: boolean, minRepeatLength: number): MaskedValueView | undefined {
  // one list is asked for every reply of its turn: its windows are built once (a view is an immutable snapshot)
  const key = `${stored}:${minRepeatLength}`, kept = gradeViews.get(view) ?? new Map<string, MaskedValueView | undefined>();
  if (!kept.has(key)) gradeViews.set(view, kept.set(key, buildGradeView(view, stored, minRepeatLength)));
  return kept.get(key);
}
function buildGradeView(view: MaskedValueView, stored: boolean, minRepeatLength: number): MaskedValueView | undefined {
  const values = view.values.filter(value => value.norm.length >= minRepeatLength && (stored ? value.stored : value.shape) === true);
  if (!values.length) return undefined;
  const { MIXED_GRAM, ANY_GRAM } = MASKED_VALUE_BOUNDS, mixed = new Set<string>(), any = new Set<string>();
  for (const { norm } of values) for (let at = 0; at + Math.min(MIXED_GRAM, ANY_GRAM) <= norm.length; at++) {
    const gram = norm.slice(at, at + MIXED_GRAM);
    if (gram.length === MIXED_GRAM && mixedValue(gram)) mixed.add(gram);
    if (at + ANY_GRAM <= norm.length) any.add(norm.slice(at, at + ANY_GRAM));
  }
  return { ...view, values, gramsMixed: { has: gram => mixed.has(gram) }, gramsAny: { has: gram => any.has(gram) } };
}

/** Design 2.3: the text (read after the previous reply's end, `view.carry`) holds a value the turn masked. A match counts only when
 * it ends inside the text itself. WHOLE: a value's normalised form occurs (re-spaced, re-cased, backticked, split over lines).
 * PART: any 6-char window that mixes letters, digits or other characters, or any 12-char window, of a value occurs. SHORT values
 * (under 8 normalised chars) count whole only, and a single-class one only as a word of its own. Linear in the text. */
export function repeatsMaskedValue(view: MaskedValueView, text: string): boolean { return repeatedClass(view, text) !== undefined; }
/** The class of the masked value the text repeats (the first rule that matches), undefined when it repeats none. */
export function repeatedClass(view: MaskedValueView, text: string): MaskedClass | undefined {
  const own = repeatsIn(view, text);
  if (own) return own;
  // ASTRA N1: the same text with its percent-escapes decoded (a value written %-encoded)
  if (text.includes("%")) { let decoded = text; try { decoded = decodeURIComponent(text); } catch { decoded = text.replace(/%([0-9A-Fa-f]{2})/g, (_m, hex: string) => String.fromCharCode(parseInt(hex, 16))); } if (decoded !== text) { const found = repeatsIn(view, decoded); if (found) return found; } }
  return undefined;
}
/** A recorded value's letters and digits: asked for every word of every reply of a turn, built once (a value never changes). */
const valueBones = new WeakMap<MaskedValueView["values"][number], string>();
function boneOf(value: MaskedValueView["values"][number]): string {
  let bone = valueBones.get(value);
  if (bone === undefined) valueBones.set(value, bone = skeletonValue(value.norm));
  return bone;
}
function repeatsIn(view: MaskedValueView, text: string): MaskedClass | undefined {
  const joined = normValue(view.carry + text), boundary = normValue(view.carry).length;
  if (joined.length <= boundary) return undefined;
  const light = lightValue(view.carry + text), lightBoundary = lightValue(view.carry).length;
  for (const value of view.values) {
    const n = value.norm.length;
    if (n >= 8 || value.mixed) {
      for (let at = joined.indexOf(value.norm); at >= 0; at = joined.indexOf(value.norm, at + 1)) if (at + n > boundary) return value.cls ?? "other";
      continue;
    }
    // SHORT, one class of character: only as a word of its own (`admin` in "log in as admin", not in "administrator"), also when
    // its characters are set apart or it holds a character the normal form drops (`blue_sky`, `o'brien`, `d-r-a-g-o-n`: up to
    // three characters that are not letters or digits between two of its own; self-review H1, ASTRA N4)
    const spaced = new RegExp(`(?<![\\p{L}\\p{N}])${[...value.norm].map(ch => ch.replace(/[.*+?^${}()|[\]\\\/]/g, "\\$&")).join("[^\\p{L}\\p{N}]{0,3}")}(?![\\p{L}\\p{N}])`, "gu");
    for (let m = spaced.exec(light); m; m = spaced.exec(light)) { if (m.index + m[0].length > lightBoundary) return value.cls ?? "other"; if (m[0].length === 0) spaced.lastIndex++; }
  }
  // ASTRA N2: the value with other separators between its characters (`ab-cd-ef-gh` written `ab.cd.ef.gh`): letters and digits only
  const bones = skeletonValue(joined), bonesBoundary = skeletonValue(joined.slice(0, boundary)).length;
  for (const value of view.values) {
    const bone = boneOf(value);
    // only where it says something the WHOLE rule above did not: the value or the text holds another character
    if (bone.length >= 8 && (bone.length !== value.norm.length || bones.length !== joined.length)) for (let at = bones.indexOf(bone); at >= 0; at = bones.indexOf(bone, at + 1)) if (at + bone.length > bonesBoundary) return value.cls ?? "other";
  }
  const { MIXED_GRAM, ANY_GRAM } = MASKED_VALUE_BOUNDS;
  for (let at = Math.max(0, boundary - MIXED_GRAM + 1); at + MIXED_GRAM <= joined.length; at++) { const gram = joined.slice(at, at + MIXED_GRAM); if (view.gramsMixed.has(gram)) return view.gramsMixed.classOf?.(gram) ?? "other"; }
  for (let at = Math.max(0, boundary - ANY_GRAM + 1); at + ANY_GRAM <= joined.length; at++) { const gram = joined.slice(at, at + ANY_GRAM); if (view.gramsAny.has(gram)) return view.gramsAny.classOf?.(gram) ?? "other"; }
  return undefined;
}

/** MAIN-RULING 2026-11-23T00:58:16Z (redact-marker): a display text that is only the marker is the held-back sentence (the room
 * coordinator's unmasked reply, whose sanitizer masks a unit that already quotes a marker whole). */
export function withheldIfMarkerOnly(text: string): string {
  return markerOnly(text) ? REPLY_WITHHELD : text;
}

/** The text is nothing but the marker (once or more, with whitespace). */
export function markerOnly(text: string): boolean {
  return text.includes(MARKER) && !text.replaceAll(MARKER, "").trim();
}
