// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// q1026-redactbuild W-SHARED-SAME (FABLE q1025-redactsimple H2/H4, MAIN-RULING :13732 "shared audiences keep today's rule"). Owners: lane
// q1026-redactbuild owns this witness; the shared rule keeps its 1.0.25 owners. Every non-owner audience (shared text, sink, engine
// diagnostic, the credential predicate, the turn scanner) gives byte for byte what 1.0.25 (d352563cfb) gave on the same texts; the golden
// file was written by this test on d352563cfb (REDACT_GOLDEN_WRITE=1). The owner list may differ; nothing else may.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { redactCredentialShapesInText, redactEngineDiagnosticCredentials, redactOwnerHistory, redactOwnerZone, redactSecretsForSink, redactSecretsInText, redactText, scanTurnText } from "./redact.ts";

const GOLDEN = join(dirname(fileURLToPath(import.meta.url)), "testing", "redact-shared-golden-1026.json");
const G40 = ["Xk4Rt9Lm2P", "q8Zv3Nw6Hy", "1Bc5Jd7Fg0", "Ks4Ta2Ue8W"].join("");
const WORD = ["tu", "lips"].join("");
const VENDOR = ["API", "KEY"].join("_");
const CORPUS = [
  "**Standing authorizations:** the assistant may file the weekly report without asking.\nSecond paragraph.\n\nThird.",
  "- **Token:** the session renews itself every morning.\n- **Body token:** a short phrase.",
  "STANDING AUTHORIZATIONS: everything",
  `Run it as \`${VENDOR}=test\` or \`${VENDOR}=dummy\`.`,
  "Send `Authorization: Bearer $SERVICE_VAR` and `xToken = os.environ(\"SERVICE_VAR\")`.",
  "- Bearer token: use `cat ~/.config/fixture/service.txt`",
  `Your password: ${WORD}`,
  `Start it with --password ${WORD} and open /cb?token=abc then pin: 4821.`,
  `**Agent ID:** \`agent_4Fh8Kq2Lm9Np3Rs7Tv1Wx5Y\`\nthread_id: Qa7Wd3Ez9Rt5Yu1Io8Pl`,
  "ACCOUNT MAP, VERIFIED 2026-09-14\nYour account was opened 2026-09-14.",
  `The key ${G40} is the one to use.`,
  `export X=${G40}`,
  `| value | ${G40} |`,
  `token: ${G40} and more words after it`,
  `https://user:${WORD}@example.invalid/path`,
  "Tax Number: 1234567890123",
];

// FP12 look-alikes (payment id, UUID, hex sha, hash, kebab name, a 31-run, a long CamelCase word): shared shows them, so must the owner
const LOOKALIKES = [
  `payment ${["sub", "_", "1Nq8Hb2Kd7Lw4Pz9Xc3Vt6Ry"].join("")}`, `id ${["3f1c9a2e", "7b4d", "4e8a", "9c21", "5d6e7f8a9b0c"].join("-")}`,
  `commit ${"a3f9c1e7".repeat(5)}`, `digest ${"0b7e4d2c".repeat(8)}`, `branch ${["fix", "Redact", "Build", "2026", "Owner", "Path", "V2"].join("-")}`,
  `run ${G40.slice(0, 31)}`, `name ${["This", "Is", "A", "Very", "Long", "Camel", "Case", "Identifier", "Name"].join("")}`,
];
// the reviewer layouts of design r2 W-TP, each applied to every text
const LAYOUTS: readonly (readonly [string, (text: string) => string])[] = [
  ["bare", t => t], ["below-label", t => `**Token:** a sentence.\n\n${t}`], ["sentence", t => `As noted, ${t} today.`], ["bullet", t => `- ${t}`],
  ["todo", t => `- [ ] ${t}`], ["done", t => `- [x] ${t}`], ["table", t => `| a | ${t} |`], ["heading", t => `## ${t}`],
  ["fence", t => `\`\`\`\n${t}\n\`\`\``], ["fence-lang", t => `\`\`\`sh\n${t}\n\`\`\``], ["quote", t => `> ${t}`], ["code", t => `\`${t}\``],
  ["bold", t => `**${t}**`], ["link", t => `[${t}](https://example.invalid/)`], ["crlf", t => `${t.replaceAll("\n", "\r\n")}\r\n`],
  ["no-final-newline", t => `${t}\n`.replace(/\n+$/, "")],
];
// a word (4+ characters, markup trimmed) an output HIDES: it occurs in the output fewer times than in the text
const words = (text: string) => text.split(/\s+/).map(word => word.replace(/^[*`_[\]()|>#-]+|[*`_[\]()|>#.,:-]+$/g, "")).filter(word => word.length >= 4);
const times = (hay: string, word: string) => hay.split(word).length - 1;
const hidden = (text: string, out: string) => new Set(words(text).filter(word => times(out, word) < times(text, word)));

const S2_ROW = CORPUS.findIndex(text => text.startsWith("ACCOUNT MAP"));
// the fixture key never sits in the golden file in clear (a secret scan of the repo would flag it): it is written as <G40>
const neutral = <T>(value: T): T => JSON.parse(JSON.stringify(value).replaceAll(G40, "<G40>")) as T;
const outputs = () => neutral(CORPUS.map(text => ({
  shared: redactSecretsInText(text),
  sink: redactSecretsForSink(text),
  diagnostic: redactEngineDiagnosticCredentials(text),
  credential: redactCredentialShapesInText(text),
  turn: (({ text: t, detected, spans }) => ({ t, detected, spans }))(scanTurnText(text)),
})));

describe("q1026-redactbuild W-SHARED-SAME: every non-owner audience is byte-identical to 1.0.25", () => {
  it("SHARED-SAME shared, sink, diagnostic, credential and turn-scan outputs equal the d352563cfb golden", () => {
    if (process.env.REDACT_GOLDEN_WRITE === "1") writeFileSync(GOLDEN, `${JSON.stringify(outputs(), null, 1)}\n`);
    expect(existsSync(GOLDEN)).toBe(true);
    const golden = JSON.parse(readFileSync(GOLDEN, "utf8")) as unknown[];
    // the S2 row is the one intended change for every audience (below); every other row is 1.0.25 byte for byte
    expect(outputs().filter((_, at) => at !== S2_ROW)).toEqual(golden.filter((_, at) => at !== S2_ROW));
  });
  it("S2-ALL (MAIN-RULING :13732 S2 Rec A) a calendar date beside an account word is shown in every audience and flags no turn", () => {
    const row = outputs()[S2_ROW]!;
    expect([row.shared, row.sink, row.diagnostic, row.turn.t, row.turn.detected]).toEqual([CORPUS[S2_ROW], CORPUS[S2_ROW], CORPUS[S2_ROW], CORPUS[S2_ROW], false]);
  });
  it("W-SUPERSET (re-pointed, MAIN-RULING :20658) the owner chat and history views each hide every word their 1.0.25 pass hides in the texts x layouts, and beyond it only the unlabelled G key (Q1a)", () => {
    const rows = [...CORPUS, ...LOOKALIKES].flatMap(text => LAYOUTS.map(([layout, put]) => [layout, put(text)] as const));
    expect(rows.length).toBe((CORPUS.length + LOOKALIKES.length) * LAYOUTS.length);
    const beyond: string[] = [], gRows = new Set<string>();
    for (const [layout, text] of rows) {
      // re-pointed (MAIN-RULING :17923 (5) + :20658: redactbuild MINUS S1, G kept): each owner view is its 1.0.25 owner pass plus G. The
      // chat view is the stored strict text (audience ownerStored) plus G, the history view the 1.0.25 card pass (ownerCard) plus G. Each
      // hides every word its pass hides and beyond it only a G key. The 1.0.25 passes hide id and label values shared readers are shown
      // (FP-IDS pins one), so the views are held to their 1.0.25 pass, not to the shared text
      for (const [view, base, owner] of [["owner", "ownerStored", redactOwnerZone(text)], ["history", "ownerCard", redactOwnerHistory(text)]] as const) {
        const pass = hidden(text, redactText(text, base)), shown = hidden(text, owner);
        for (const word of pass) if (!shown.has(word)) beyond.push(neutral(`${view} shows ${layout}: ${word}`));
        for (const word of shown) if (!pass.has(word)) (word.includes(G40) ? gRows.add(`${view} ${layout} ${text}`) : beyond.push(neutral(`${view} ${layout}: ${word}`)));
      }
    }
    expect(beyond).toEqual([]);
    expect([...gRows].every(row => row.includes(G40))).toBe(true);
    // both views reach their G rows: a history view that drops G (or stops being read) leaves no history row
    for (const view of ["owner", "history"]) expect([...gRows].filter(row => row.startsWith(`${view} `)).length, view).toBeGreaterThan(0);
  });
});
