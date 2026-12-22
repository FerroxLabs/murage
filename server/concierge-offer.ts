// SPDX-License-Identifier: AGPL-3.0-or-later
// "Meet Concierge" (H67, _small/DESIGN-CONCIERGE-OFFER-1026.md): a new owner who has finished the first run is offered
// Concierge once, in the Chief's thread, with Add and Not now. Owners: this file, its wiring in server/index.ts and
// src/components/ConciergeOfferCard.tsx = q1026-features; the readers it reuses (first run finished, install is new)
// = q1026-small-firstrun (server/day-watch.ts). OPEN NO-OWNER none.
//
// ONBOARDING IS NOT TOUCHED. Nothing is offered until the first run is finished, and an install that existed before
// 1.0.26 (or whose boot record cannot be read) is never offered anything. One record in owner-prefs.json moves only
// forward: absent -> open -> added | declined. The card has a fixed id, so writing it again is a no-op, and it is
// written BEFORE the record, so a stop between the two leaves one card and the next look records it as open.

export const CONCIERGE_PACKAGE_ID = "concierge";
export type ConciergeOfferRecord = "open" | "added" | "declined";

export interface ConciergeOfferDeps {
  record(): ConciergeOfferRecord | undefined;
  writeRecord(record: ConciergeOfferRecord): void;
  /** The H68 boot record: `false` only for an install this build (or a later one) first started. */
  preexisting(): boolean | undefined;
  /** The first run is finished, read without writing anything. */
  onboardingFinished(): boolean;
  /** A bot from the Concierge package is on the team. */
  conciergePresent(): boolean;
  chief(): { id: string; threadId: string } | null;
  /** Appends the card under its fixed id; a second call finds it and adds nothing. */
  postCard(threadId: string): void;
  /** Moves the card to its settled phase. A missing card (deleted or cleared by the owner) is not an error. */
  settleCard(phase: "added" | "declined"): void;
  /** The ids of bots this offer's add has begun to create (written before each one is created), so a stop mid-add
   *  leaves a record of what to remove. Cleared once the add is recorded. */
  journal(): string[];
  writeJournal(ids: string[]): void;
  /** Removes bots (and rooms made only of them) left by an add that never finished. */
  rollback(ids: string[]): Promise<void>;
  /** The bot is a finished Concierge (its package identity is recorded). */
  isConcierge(id: string): boolean;
  /** The Library's add of the SHIPPED Concierge package, after the import content check. `beforeCreate` runs right
   *  before each bot is made, and refuses when Concierge has meanwhile arrived by another path. Throws on failure. */
  addConcierge(beforeCreate: (id: string) => void): Promise<void>;
}

/** Synchronous, so two looks at once never both post. Called at boot and on the Today read. */
export function ensureConciergeOffer(deps: ConciergeOfferDeps): void {
  if (deps.record() !== undefined) return;
  if (deps.preexisting() !== false) return;
  if (!deps.onboardingFinished()) return;
  if (deps.conciergePresent()) return deps.writeRecord("added");
  const chief = deps.chief();
  if (!chief) return;
  deps.postCard(chief.threadId);
  deps.writeRecord("open");
}

/** One answer at a time: two Add presses never both see Concierge missing. */
let queue: Promise<unknown> = Promise.resolve();

export function answerConciergeOffer(choice: "add" | "not-now", deps: ConciergeOfferDeps): Promise<ConciergeOfferRecord> {
  const run = queue.then(() => answer(choice, deps));
  queue = run.catch(() => undefined);
  return run;
}

/** A Library add of the Concierge package (the import route or a chat-asked Library add) runs through the same queue,
 *  so it never runs beside the card's Add. If Concierge arrived while it waited, and was not there when the owner asked,
 *  it makes nothing (`refused`); a Library add asked for while Concierge is already there makes the second copy the
 *  Library offers on purpose ("Creating it again makes a second copy."). Design review H3. */
export function libraryConciergeAdd<T>(deps: ConciergeOfferDeps, presentWhenAsked: boolean, add: () => Promise<T>, refused: () => T): Promise<T> {
  const run = queue.then(() => (!presentWhenAsked && deps.conciergePresent() ? refused() : add()));
  queue = run.catch(() => undefined);
  return run;
}

/** At boot, through the same queue: remove what an add that stopped part-way left behind. */
export function recoverConciergeOffer(deps: ConciergeOfferDeps): Promise<void> {
  const run = queue.then(() => recover(deps));
  queue = run.catch(() => undefined);
  return run;
}

/** Every journaled bot that never became a finished Concierge is removed, whatever happened since (a restart, Not now,
 *  or the Library adding its own Concierge); a finished one is kept. Runs before every answer and at boot. */
async function recover(deps: ConciergeOfferDeps): Promise<void> {
  const journal = deps.journal();
  if (!journal.length) return;
  const unfinished = journal.filter(id => !deps.isConcierge(id));
  if (unfinished.length) await deps.rollback(unfinished);
  deps.writeJournal([]);
}

async function answer(choice: "add" | "not-now", deps: ConciergeOfferDeps): Promise<ConciergeOfferRecord> {
  await recover(deps);
  const record = deps.record();
  if (record === undefined) throw Object.assign(new Error("no such offer"), { status: 404 });
  if (record !== "open") return record;
  if (choice === "not-now") {
    deps.writeRecord("declined");
    deps.settleCard("declined");
    return "declined";
  }
  if (!deps.conciergePresent()) {
    try {
      await deps.addConcierge((id) => {
        if (deps.conciergePresent()) throw new Error("Concierge is already on the team.");
        deps.writeJournal([...deps.journal(), id]);
      });
    } catch (error) {
      // The Library added Concierge while this add ran: one Concierge, the offer is answered.
      if (!deps.conciergePresent()) throw error;
    }
  }
  deps.writeJournal([]);
  deps.writeRecord("added");
  deps.settleCard("added");
  return "added";
}
