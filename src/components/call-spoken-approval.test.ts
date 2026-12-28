// The real "a line was heard while a card is open" branch of both call screens,
// run with plain refs: what each spoken line sends to the server.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import * as queueWords from "@/lib/approval-queue";
import * as answers from "@/lib/call-answers";
import * as pendingWords from "@/lib/pending-approval";

const read = (rel: string) => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), "utf8");
function between(source: string, from: string, to: string): string {
  const start = source.indexOf(from);
  const end = source.indexOf(to, start);
  if (start < 0 || end < 0) throw new Error(`not found: ${from}`);
  return source.slice(start, end);
}

type Sent = { behavior: string; requestId: string };
type Heard = { behavior: string[]; spoken: string[]; host: string[]; listens: number };

/** Every line in turn over the same open card, with nothing settled between them. */
function hear(screen: "one" | "group", lines: string[], { host = false, waiting = 1 } = {}): Heard {
  const source = read(screen === "one" ? "./CallView.tsx" : "./GroupCallView.tsx");
  const branch = screen === "one"
    ? between(source, "const open = continuing ? null : askedApproval.current;", "const openQuestion = ")
    : between(source, "const openApproval = askedApproval.current;", "const openQuestion = ");
  const js = ts.transpileModule(branch, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  const sent: Sent[] = [];
  const heard: Heard = { behavior: [], spoken: [], host: [], listens: 0 };
  const cards = ["r1", "r2"].slice(0, waiting).map((requestId) => ({ requestId, tool: "WebSearch", detail: "web search", message: { card: {} } }));
  const known: Record<string, unknown> = {
    ...queueWords, ...pendingWords, ...answers, continuing: false, unheard: () => false, micRef: { current: { duplex: true } },
    askedApproval: { current: { requestId: "r1", submitted: false, card: {}, member: { name: "Ada" }, prompt: "Can I search the web? Yes or no.", promptEndedAt: 1_000 } }, line: { beganAt: 1_000 }, approvalsRef: { current: cards }, approvalRef: { current: cards[0] }, askedQuestion: { current: null }, queueRoutineName: () => undefined,
    choosingRequest: { current: false }, presented: { current: undefined }, hostOn: { current: host }, alive: { current: true }, allowBargeIn: { current: true },
    allowedForCall: { current: false }, threadRef: { current: "t1" }, membersRef: { current: [] }, routinesRef: { current: [] }, callLog: { current: [] },
    bot: { id: "b1", name: "Ada" }, group: { id: "b1" }, currentCall: () => "b1", dispatch: (action: Sent) => { sent.push(action); },
    sayThenListen: (text: string) => { heard.spoken.push(text); }, enqueueSpeech: (text: string) => { heard.spoken.push(text); },
    hostReply: (text: string) => { heard.host.push(text); }, listen: () => { heard.listens += 1; }, move: () => {}, hush: () => {}, setHeard: () => {},
  };
  for (const said of lines) new Function("known", `with (known) { (() => { ${js} })(); }`)({ ...known, said });
  heard.behavior = sent.map((action) => action.behavior);
  return heard;
}

const PLEASE = "Please say yes or no, or use the buttons.";

describe.each(["one", "group"] as const)("a line heard over an open card, %s call", (screen) => {
  it.each(["yes", "Yes.", "yeah go ahead", "Yes, please.", "Um, go ahead.", "Ja.", "Sí", "oui"])("%s allows it", (said) => {
    expect(hear(screen, [said])).toEqual({ behavior: ["allow"], spoken: [], host: [], listens: 0 });
  });
  it.each(["no", "skip it", "don't send it", "No, thanks.", "Nein.", "non"])("%s denies it", (said) => {
    expect(hear(screen, [said])).toEqual({ behavior: ["deny"], spoken: [], host: [], listens: 0 });
  });
  it.each([
    "You may have the wrong address", "Alex said, go ahead", "OK, you sure this is for the entire call", "Don't ask me, ask them",
    "OK, bitte nicht senden", "Fine.", "I'm not sure", "Yes. But not that file", "yes?", "Should I approve this?", "ok what does it do",
    "allow it later", "yes but show me first", "yes for the rest of the call", "I'll allow it for the rest of the call", "Don't ask me again", "yes to all", "Um, go ahead, Ada.",
  ])("%s decides nothing and asks for a yes or a no", (said) => {
    expect(hear(screen, [said])).toEqual({ behavior: [], spoken: [PLEASE], host: [], listens: 0 });
    // the same with a second request waiting
    expect(hear(screen, [said], { waiting: 2 })).toEqual({ behavior: [], spoken: [PLEASE], host: [], listens: 0 });
  });

  it("says it once for a card, keeps listening, and a later yes still counts", () => {
    expect(hear(screen, ["sounds good", "that is fine", "yes"])).toEqual({ behavior: ["allow"], spoken: [PLEASE], host: [], listens: 1 });
  });
  it("a second line after the answer decides nothing more", () => {
    expect(hear(screen, ["yes", "but not that file"])).toEqual({ behavior: ["allow"], spoken: [], host: [], listens: 0 });
    expect(hear(screen, ["no", "yes"])).toEqual({ behavior: ["deny"], spoken: [], host: [], listens: 0 });
  });
});

it("with the voice host on, only a question goes to it; anything else unclear gets the plain sentence", () => {
  expect(hear("one", ["What is it searching for?"], { host: true })).toEqual({ behavior: [], spoken: [], host: ["What is it searching for?"], listens: 0 });
  expect(hear("one", ["sounds good to me"], { host: true })).toEqual({ behavior: [], spoken: [PLEASE], host: [], listens: 0 });
  expect(hear("one", ["yes"], { host: true }).behavior).toEqual(["allow"]);
});

it("neither call has a spoken yes for the rest of the call, and neither offers one", () => {
  for (const file of ["./CallView.tsx", "./GroupCallView.tsx"]) expect(read(file)).not.toMatch(/allowedForCall|coveredForCall|FOR_CALL_OFFER|for the rest of the call I/);
});
