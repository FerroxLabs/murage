import { describe, expect, it, vi } from "vitest";
import { answersRequest, approvalAnswer, askAgain, isMarkedQuestion, promptSaid, SPOKEN_NO, SPOKEN_YES, type AskedAloud } from "./call-answers";

// The closed lists, written out here on purpose: a new entry needs a new row.
const YES = [
  "yes", "yeah", "yep", "yes go ahead", "yeah go ahead", "go ahead", "yes do it", "do it", "approve", "approve it", "allow", "allow it", "yes allow it",
  "sí", "sí por favor", "ja", "ja bitte", "oui", "oui s'il te plaît", "oui s'il vous plaît", "sim", "sim por favor", "जी हाँ", "जी हां", "是的",
];
const NO = [
  "no", "nope", "nah", "no no", "no don't", "don't", "do not", "don't do it", "do not do it", "don't allow it", "do not allow it", "don't send it",
  "stop", "deny", "deny it", "cancel", "cancel it", "never", "never mind", "skip it",
  "nein", "nein danke", "non", "non merci", "não", "नहीं", "いいえ", "不要", "不行",
];

// Every one of these was, or could be taken for, an answer.
const NOT_CLEAR = [
  // the review's examples
  "You may have the wrong address", "Alex said, go ahead", "OK, you sure this is for the entire call", "Don't ask me, ask them",
  "OK, bitte nicht senden", "I'm not sure", "Fine.", "fine",
  // vague, or positive without being an answer
  "ok", "okay", "sure", "right", "uh-huh", "mm-hmm", "sounds good", "that's fine", "You can go ahead", "I approve", "I'll allow it", "please do", "maybe", "I guess so",
  // more than the answer: a second sentence, a condition, a mention
  "Yes. But not that file", "Yes. But not that file.", "yes but not the email", "Go ahead. Wait, no.", "No. Yes.", "yes no", "yes or no", "allow it later",
  "yes, send the first one", "he said yes", "yes means go", "Alex, go ahead", "no, do it", "do not ask, do it", "yes maybe", "go ahead and",
  // a question
  "yes?", "Yes? Go ahead", "Go ahead?", "¿sí?", "allow it؟", "是的？", "no?", "Should I approve this?", "should I approve this", "what does yes do here", "are you sure",
  // the rest of the call
  "yes for the rest of the call", "Allow for the rest of the call.", "I'll allow it for the rest of the call", "allow everything", "yes to all", "always allow",
  "don't ask me again", "stop asking", "for this call",
  // a common other word, alone, in what speech tools write down
  "si", "sì", "see", "はい", "हाँ", "हां", "是", "不", "nine", "we", "sin",
  // nothing left
  "", " ", "...", "um", "please", "thanks", "Ada", "Ada, please",
];

describe("approvalAnswer: the whole line is one entry of a closed list, or it is no answer", () => {
  it("the lists are exactly these", () => {
    expect([...SPOKEN_YES]).toEqual(YES);
    expect([...SPOKEN_NO]).toEqual(NO);
  });

  const around = (entry: string) => [
    entry, `${entry}.`, `${entry}!`, `  ${entry.toUpperCase()}… `, entry.replace(" ", ", "), entry.replaceAll("'", "\u2019"), entry.normalize("NFD"),
    `Um, ${entry}`, `uh ${entry}, please.`, `${entry}, thanks`, `${entry}, thank you.`,
  ];
  const named = (entry: string) => [`Ada, ${entry}`, `${entry}, Ada!`, `um, Ada, please ${entry}`];
  it.each(YES)("yes: %s", (entry) => {
    for (const said of around(entry)) expect(approvalAnswer(said, "Ada"), said).toBe("allow");
    // a name taken off can leave a yes nobody said ("Can You, do it")
    for (const said of named(entry)) expect(approvalAnswer(said, "Ada"), said).toBeNull();
  });
  it.each(NO)("no: %s", (entry) => {
    for (const said of [...around(entry), ...named(entry)]) expect(approvalAnswer(said, "Ada"), said).toBe("deny");
  });
  it.each([...YES, ...NO])("never as a question, or with more said: %s", (entry) => {
    for (const said of [`${entry}?`, `${entry} ?`, `${entry}, Ada?`, `${entry}. But not that file`, `Alex said ${entry}`]) {
      expect(approvalAnswer(said, "Ada"), said).toBeNull();
    }
  });
  it.each(NOT_CLEAR)("not clear: %s", (said) => expect(approvalAnswer(said, "Ada")).toBeNull());

  it("speech-to-text without the apostrophe", () => {
    expect(approvalAnswer("dont")).toBe("deny");
    expect(approvalAnswer("no dont")).toBe("deny");
  });

  it("only the bot's own full name is left out, at the start or the end, and only around a no", () => {
    expect(approvalAnswer("Mr. Go, no", "Mr. Go")).toBe("deny");
    expect(approvalAnswer("Mr. Go, yes", "Mr. Go")).toBeNull();
    expect(approvalAnswer("Ada no", "Mr. Go")).toBeNull();
    expect(approvalAnswer("Ada yes", "Mr. Go")).toBeNull();
    expect(approvalAnswer("yes Ada go ahead", "Ada")).toBeNull();
    expect(approvalAnswer("Adam yes", "Ada")).toBeNull();
    // a name that is itself an answer is never cut off
    expect(approvalAnswer("no, do it", "No")).toBeNull();
    expect(approvalAnswer("never do it", "Never")).toBeNull();
  });
});

// The shipped table (1.0.26) of negations and conditions, as the closed list
// answers it: a plain no is still a no, and nothing here is ever a yes.
describe("negations and conditions", () => {
  it.each([
    ["No", "deny"], ["Don't", "deny"], ["Deny it", "deny"], ["don't allow it", "deny"], ["um no", "deny"], ["Dont allow it", "deny"], ["don\u2019t allow it", "deny"],
    ["Nope, don't do that", null], ["No, not for the rest of the call", null], ["I'd rather you didn't, cancel", null],
    ["do not allow everything", null], ["Do not allow everything.", null], ["no, don't allow everything", null], ["never allow that", null],
    ["I don't want you to allow everything", null], ["I do not want you to approve this", null], ["wait, don't", null], ["wait", null],
    ["not for the whole call", null], ["don\u2019t allow everything", null], ["dont allow everything", null], ["I dont want you to allow everything", null],
    ["you cant allow everything", null], ["nah, allow everything", null], ["no need to ask", null], ["no need to ask, just do it", null],
    ["allow it but not the email", null], ["yes but don't send anything", null], ["go ahead, but never to my boss", null],
    ["stop asking but don't allow the email", null], ["allow nothing", null], ["always allow, dont send anything", null],
    ["What is it searching for?", null], ["Hmm", null], ["Which calendar is it going to look at before it goes ahead and does anything with it", null],
  ])("%s -> %s", (said, answer) => expect(approvalAnswer(said)).toBe(answer));
});

describe("a bot's name before a yes", () => {
  it.each([["Can you do it", "Can You"], ["Should I allow it", "Should I"], ["Ada, yes", "Ada"], ["Yes, Ada", "Ada"]])("%s, to a bot named %s, is not clear", (said, name) => {
    expect(approvalAnswer(said, name)).toBeNull();
  });
});

describe("a question is never an answer", () => {
  it.each(["Ja;", "Ja\u037e", "\uff1b yes", "ne\ufe54 yes;"])("a question mark in its other spelling: %s", (said) => {
    expect(isMarkedQuestion(said)).toBe(true);
    expect(approvalAnswer(said)).toBeNull();
  });

  // with its mark, and as speech recognition often writes it, without
  it.each([
    "Should I approve this", "Did you say for the rest of the call", "Did you say yes", "Can you do it", "¿Debo permitirlo", "Dijiste que sí", "Soll ich das erlauben", "Hast du ja gesagt",
    "Dois-je l'autoriser", "Tu as dit oui", "Devo permitir", "Você disse sim", "क्या मैं इसे मंज़ूर करूँ", "क्या आपने जी हाँ कहा", "許可したほうがいいですか", "いいえと言いましたか", "我应该允许吗", "你说是的吗",
  ])("%s", (said) => {
    for (const line of [said, `${said}?`, `${said}？`, `${said}.`]) expect(approvalAnswer(line, "Ada"), line).toBeNull();
  });

  const marks = "?¿\u037e\u055e\u061f\u1367\u1945\u203d\u2047\u2048\u2049\u2753\u2754\u2cfa\u2cfb\u2e18\u2e2e\u2e54\ua60f\ua6f7\ufe16\ufe56\uff1f\u{11143}\u{1e95f}\u{1f679}\u{1f67a}\u{1f67b}\u{1fbc4}\u{e003f}";
  it.each([...marks])("every question mark Unicode has: %s", (mark) => {
    expect(isMarkedQuestion(`Ja${mark}`)).toBe(true);
    for (const said of [`Ja${mark}`, `yes ${mark}`, `${mark}no`]) expect(approvalAnswer(said), said).toBeNull();
  });
});

describe("when an answer counts", () => {
  const prompt = "Can I search the web? Yes or no.";
  it("only after its prompt was heard to the end, and only when the start of the speech is known", () => {
    const asked: AskedAloud = { prompt };
    expect(answersRequest(asked, performance.now() + 60_000)).toBe(false);
    promptSaid(asked, prompt, false);
    promptSaid(asked, "Something else.", true);
    expect(asked.promptEndedAt).toBeUndefined();
    promptSaid(asked, prompt, true);
    const ended = asked.promptEndedAt!;
    expect(answersRequest(asked, ended - 1)).toBe(false);
    expect(answersRequest(asked, undefined)).toBe(false);
    expect(answersRequest(asked, ended)).toBe(true);
  });
  it("asks once; a yes or no to a prompt nobody heard to the end gets the whole prompt again", () => {
    expect(askAgain({ prompt, waiting: true }, true)).toBeNull();
    const cut: AskedAloud = { prompt };
    expect(askAgain(cut, false)).toBe(`Please say yes or no, or use the buttons. ${prompt}`);
    expect(askAgain(cut, false)).toBeNull();
    expect(askAgain(cut, true)).toBe(`Please say yes or no, or use the buttons. ${prompt}`);
    const heard: AskedAloud = { prompt, promptEndedAt: 1 };
    expect(askAgain(heard, true)).toBe("Please say yes or no, or use the buttons.");
    expect(askAgain(heard, true)).toBeNull();
  });
  it("says it again after ten seconds, never sooner, and names the button where only a no can count", () => {
    vi.useFakeTimers();
    try {
      const asked: AskedAloud = { prompt, promptEndedAt: 1 };
      expect(askAgain(asked, true)).toBe("Please say yes or no, or use the buttons.");
      vi.advanceTimersByTime(9_999);
      expect(askAgain(asked, true)).toBeNull();
      vi.advanceTimersByTime(1);
      expect(askAgain(asked, false)).toBe("Please say yes or no, or use the buttons.");
      expect(askAgain({ prompt, promptEndedAt: 1 }, true, true)).toBe("That one needs the Allow button on its card in the chat. You can say no now to deny it.");
    } finally { vi.useRealTimers(); }
  });
});
