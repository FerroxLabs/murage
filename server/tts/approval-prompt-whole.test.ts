// A request's prompt must reach the voice in its own words: a call counts a
// spoken yes only then (src/lib/tts/index.ts speakOnce, x-murage-reworded).
import { expect, it } from "vitest";
import { compileSpeechChunks, compileSpeechSource, MAX_SOURCE_BYTES, REST_ON_SCREEN, voicedText } from "./speech-source.ts";
import { plainSpeechUtterances, pronounceable } from "./speech-text.ts";

const prepare = (text: string) => compileSpeechChunks(text, plainSpeechUtterances, { maxUnits: MAX_SOURCE_BYTES * 2, pronounce: false });

it.each([
  "Can I search the web? Yes or no.",
  "Can I open a page on example.com? Yes or no.",
  "Can I change report-2.final.ts? Yes or no.",
  "Ada would like to run a command on your computer. Yes or no?",
  "Please say yes or no, or use the buttons. Ada would like to use read calendar. Yes or no?",
  "2 requests waiting. Can I use your connected apps? Yes or no. Say next for the next request, read them to hear every request, or say a number to pick one.",
  "Can I do this? Send an email to sam@example.com with the subject Lunch on Sept. 14. Yes or no.",
  "Ada asks: Create routine “Morning news, 7:30 (weekdays)” for @Bo? Review the schedule and instructions on screen. Should I confirm it?",
])("said whole: %s", (prompt) => {
  const pieces = prepare(prompt);
  expect(pieces.join(" ")).toBe(prompt);
  for (const piece of pieces) expect(voicedText(compileSpeechSource(piece, { maxUnits: MAX_SOURCE_BYTES * 2, pronounce: false })).text).toBe(pronounceable(piece));
});

it("a routine named <Daily> is not", () => {
  expect(prepare("Ada asks: Create routine “<Daily>”? Review the schedule and instructions on screen. Should I confirm it?")).toEqual([REST_ON_SCREEN]);
});
