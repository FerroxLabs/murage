// SPDX-License-Identifier: AGPL-3.0-or-later
// A spoken answer to an approval on a call.
//
// Nothing here reads a sentence for a yes. A line answers a card only when the
// whole of it is one entry of these lists; anything else decides nothing and
// the card stays. A new entry must be unmistakable alone, also as speech
// recognition writes it: left out are "ok", "sure" and "fine" (vague), "si"
// (if), "はい" (also a listening noise, and how "hi" is written down), "हाँ"
// (a listening noise), "bitte" and "是".

export const SPOKEN_YES = [
  "yes", "yeah", "yep", "yes go ahead", "yeah go ahead", "go ahead", "yes do it", "do it", "approve", "approve it", "allow", "allow it", "yes allow it",
  "sí", "sí por favor", "ja", "ja bitte", "oui", "oui s'il te plaît", "oui s'il vous plaît", "sim", "sim por favor", "जी हाँ", "जी हां", "是的",
];
/** A little wider: a wrong no costs nothing. */
export const SPOKEN_NO = [
  "no", "nope", "nah", "no no", "no don't", "don't", "do not", "don't do it", "do not do it", "don't allow it", "do not allow it", "don't send it",
  "stop", "deny", "deny it", "cancel", "cancel it", "never", "never mind", "skip it",
  "nein", "nein danke", "non", "non merci", "não", "नहीं", "いいえ", "不要", "不行",
];
/** Said when a line was not an answer. */
export const ANSWER_NOT_CLEAR = "Please say yes or no, or use the buttons.";
/** Said for a yes to a request whose Allow is remembered for the bot. */
export const ANSWER_NEEDS_BUTTON = "That one needs the Allow button on its card in the chat. You can say no now to deny it.";

const FILLER = /^(?:u+m+|u+h+|please|thanks|thank you)(?: |$)|(?:^| )(?:u+m+|u+h+|please|thanks|thank you)$/;
/** Lower case, no punctuation, apostrophes dropped (speech-to-text often does). */
const plain = (text: string): string => text.normalize("NFC").toLowerCase().replace(/['‘’]/g, "").replace(/[\p{P}\s]+/gu, " ").trim();
const YES = new Set(SPOKEN_YES.map(plain));
const NO = new Set(SPOKEN_NO.map(plain));

/** Every question mark Unicode has, single, double or joined with "!" (their
 *  names say QUESTION MARK, QUESTION EXCLAMATION or INTERROBANG), looked for
 *  after normalising; ";" is how the Greek one is spelled then. */
const QUESTION_MARK = /[;?¿\u037e\u055e\u061f\u1367\u1945\u203d\u2047-\u2049\u2753\u2754\u2cfa\u2cfb\u2e18\u2e2e\u2e54\ua60f\ua6f7\ufe16\ufe56\uff1f\u{11143}\u{1e95f}\u{1f679}-\u{1f67b}\u{1fbc4}\u{e003f}]/u;
export const isMarkedQuestion = (said: string): boolean => QUESTION_MARK.test(said.normalize("NFKC"));

/** A request a call has put to the owner, one object per time it is asked. */
export interface AskedAloud {
  /** What was (or will be) read out for it. */
  prompt?: string;
  /** Its prompt still waits its turn to be said. */
  waiting?: boolean;
  /** When its prompt had been heard to the end (performance.now(), which never
   *  goes backward); absent until then, and again after a hold or once the
   *  call has said anything else. */
  promptEndedAt?: number;
  /** The call's own reminder of this request, exactly as it is said. */
  reminder?: string;
  /** When the owner was last told how to answer (performance.now()). */
  remindedAt?: number;
}

/** Speech started on the call (speaker.onStart). An answer is to what was heard
 *  last: anything but this request's own reminder, and its prompt must be
 *  heard again before an answer counts. */
export function speechStarted(asked: AskedAloud | null, text?: string): void {
  if (asked && (text === undefined || text !== asked.reminder)) asked.promptEndedAt = undefined;
}

/** `text`, kept as the reminder of this request. */
export function remind(asked: AskedAloud, text: string): string {
  asked.reminder = text;
  return text;
}

/** `text` was said while `asked` was the open request; `full`: to its end, in
 *  its own words. */
export function promptSaid(asked: AskedAloud | null, text: string, full: boolean): void {
  if (asked?.prompt && full && text.includes(asked.prompt)) asked.promptEndedAt = performance.now();
}

/** THE rule for WHEN a spoken answer counts, on every call: the request's
 *  prompt was heard to the end, and the answer's speech began after that. The
 *  words can arrive seconds later; `beganAt` is the microphone's
 *  (MicLine.beganAt). Not known is no. */
export function answersRequest(asked: AskedAloud, beganAt: number | undefined): boolean {
  return asked.promptEndedAt !== undefined && beganAt !== undefined && beganAt >= asked.promptEndedAt;
}

/** The same reminder is not said again sooner than this. */
const REMIND_AGAIN_MS = 10_000;

/** What the bot says to a line that did not decide, or null when it said so
 *  less than ten seconds ago. A yes or no given to a prompt nobody heard to
 *  the end is asked for again each time, with the whole prompt, or no answer
 *  could ever count. `noOnly`: here only a no can count. */
export function askAgain(asked: AskedAloud, clear: boolean, noOnly = false): string | null {
  if (asked.waiting) return null; // the prompt itself comes next
  const unheard = asked.promptEndedAt === undefined && asked.prompt;
  const lately = asked.remindedAt !== undefined && performance.now() - asked.remindedAt < REMIND_AGAIN_MS;
  if (lately && !(clear && unheard)) return null;
  asked.remindedAt = performance.now();
  const reminder = noOnly ? ANSWER_NEEDS_BUTTON : ANSWER_NOT_CLEAR;
  return remind(asked, unheard ? `${reminder} ${asked.prompt}` : reminder);
}

/** The owner's decision in `said`, or null when it is not one. Filler may stand
 *  before or after it, and the bot's own name around a no, nothing else: a
 *  name taken off can leave a yes that was never said ("Can You"). */
export function approvalAnswer(said: string, botName = ""): "allow" | "deny" | null {
  if (isMarkedQuestion(said)) return null;
  const name = plain(botName);
  let named = false;
  for (let text = plain(said); text; ) {
    if (YES.has(text)) return named ? null : "allow";
    if (NO.has(text)) return "deny";
    let rest = text.replace(FILLER, "").trim();
    // a bot named "No" keeps its name: cutting it off would turn "no, do it" into a yes
    if (rest === text && name && !NO.has(name)) {
      if (text.startsWith(`${name} `)) rest = text.slice(name.length + 1);
      else if (text.endsWith(` ${name}`)) rest = text.slice(0, -name.length - 1);
      named ||= rest !== text;
    }
    if (rest === text) return null;
    text = rest;
  }
  return null;
}
