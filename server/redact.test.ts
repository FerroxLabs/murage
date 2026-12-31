// The native log must keep the shape of a session-setup message and lose the
// credential values. These tests use the exact shapes the drivers actually
// write — the ACP `env: [{name,value}]` wire form and the claude mcpServers
// object form — so a change to either shape breaks the test, not the secret.
import { describe, expect, it, vi } from "vitest";
import * as secretLabels from "../shared/md-secret-label.mjs";

import { redactText, redactSecrets, redactSecretsForSink, redactEngineDiagnosticCredentials, scanTurnText } from "./redact.ts";

const flat = (value: unknown) => JSON.stringify(value);

describe.each([redactSecretsInText, redactSecretsForSink, redactEngineDiagnosticCredentials])("marker idempotence: %s", (redact) => {
  it.each([",", ";", ".", "!", "?", ":", ")", "]", "}", "'", '"', "`", "*", ">", "<", "#", "$", "%", "&", "@", "^", "|", "\\", "—", "’"])("wRedactIdempotent: preserves generated markers before punctuation %s", (punctuation) => {
    const input = `token=abcdefghijkl${punctuation} then the meeting moved to 3pm`;
    // A dot belongs to the legacy credential alphabet; keep that precedence.
    const expected = `token${redact === redactEngineDiagnosticCredentials ? " " : "="}«redacted ${punctuation === "." ? 13 : 12} chars»${punctuation === "." ? "" : punctuation} then the meeting moved to 3pm`;
    expect(redact(input)).toBe(expected);
    expect(redact(redact(input))).toBe(expected);
    const wrapped = `**token**: «redacted 12 chars»${punctuation} then the meeting moved to 3pm`;
    expect(redact(wrapped)).toBe(wrapped);
  });

  it.each([
    ["token: «redacted 12 chars» then the meeting moved to 3pm", "token «redacted 12 chars» then the meeting moved to 3pm"],
    ["token=«redacted 12 chars» and card **** **** **** ****", "token «redacted 12 chars» and card **** **** **** ****"],
    ["**token**: «redacted 12 chars» then the meeting moved to 3pm"],
    ["token: «redacted 12 chars» password: «redacted 8 chars» then the meeting moved to 3pm", "token «redacted 12 chars» password «redacted 8 chars» then the meeting moved to 3pm"],
    ["token: «redacted 12 chars»\nthen the meeting moved to 3pm", "token «redacted 12 chars»\nthen the meeting moved to 3pm"],
    ["«redacted 12 chars» then the meeting moved to 3pm"],
  ])("preserves the marker and ordinary suffix: %s", (input, diagnostic?: string) => {
    const expected = redact === redactEngineDiagnosticCredentials ? diagnostic ?? input : input;
    expect(redact(input)).toBe(expected);
    expect(redact(expected)).toBe(expected);
  });

  it.each(["password: neutral-fixture-value", "**password**: neutral-fixture-value", `sk-${"q".repeat(24)}`])("redacts a real secret after the marker: %s", (tail) => {
    const input = `token: «redacted 12 chars» then the meeting moved to 3pm; ${tail}`;
    const output = redact(input);
    expect(output).toContain("«redacted 12 chars» then the meeting moved to 3pm;");
    expect(output).not.toContain(tail.includes("password") ? "neutral-fixture-value" : tail);
    expect(redact(output)).toBe(output);
  });

  it.each([
    "«redacted neutral-fixture-value chars»", "«redacted 12 chars neutral-fixture-value»", "«redacted 12 chars»neutral-fixture-value",
    ...["_", "-", "/", "+", "=", "~", "é", "«", "»"].map((suffix) => `«redacted 12 chars»${suffix}neutral-fixture-value`),
  ])("rejects a fake marker: %s", (fake) => {
    const output = redact(`**password**: ${fake}`);
    expect(output).not.toContain("neutral-fixture-value");
    expect(redact(output)).toBe(output);
  });
});

const SK = "sk" + "-" + "q".repeat(24);
const GHP = "ghp" + "_" + "A".repeat(24);
const PASSWORD_PROSE = "password: see the vault entry";
const AWS_FOLDED = "AK" + "IA" + "A".repeat(8) + "\n" + "A".repeat(8);
/** Raw input, then what the text and sink entries must return for it. */
export const MARKER_WITNESSES: readonly (readonly [string, string, string])[] = [
  ...["é", "中", "٣"].map((c) => [`wNonAsciiFollower ${c}`, `token=abcdefghijkl${c} then the meeting moved to 3pm`, `token=«redacted 12 chars»${c} then the meeting moved to 3pm`] as const),
  ["wPrefixDashFollower", `the old key ${GHP}-backup then ${PASSWORD_PROSE}\nnext line kept`, `the old key «redacted 28 chars»-backup then ${PASSWORD_PROSE}\nnext line kept`],
  ["wQueryUnderscore", `the old key ${GHP}_def then ${PASSWORD_PROSE}\nnext line kept`, `the old key «redacted 28 chars»_def then ${PASSWORD_PROSE}\nnext line kept`],
  ["wMidLineMarker", `the old key ${SK} was revoked; ${PASSWORD_PROSE}\nnext line kept`, `the old key «redacted 27 chars» was revoked; ${PASSWORD_PROSE}\nnext line kept`],
  ["wLineStartMarker", `${SK} was revoked; ${PASSWORD_PROSE}`, `«redacted 27 chars» was revoked; ${PASSWORD_PROSE}`],
  // The folded AWS ID rule has no trailing boundary, so its marker can end before an ASCII alphanumeric.
  ["wFoldedAwsGluedFollower", `the old key ${AWS_FOLDED}Z; ${PASSWORD_PROSE}\nnext line kept`, `the old key «redacted 21 chars»Z; ${PASSWORD_PROSE}\nnext line kept`],
];
describe.each([redactSecretsInText, redactSecretsForSink, redactEngineDiagnosticCredentials])("generated marker never poisons later prose: %s", (redact) => {
  it.each(MARKER_WITNESSES)("%s", (_name, input, expected) => {
    const shown = redact === redactEngineDiagnosticCredentials ? expected.replace(/(token)=(«)/g, "$1 $2") : expected;
    const once = redact(input);
    expect(once).toBe(shown);
    expect(redact(once)).toBe(once);
  });

  it("wRedactAfterMarkerStillRedacts: a real secret after a marker is still masked", () => {
    const input = "token=«redacted 12 chars» then **password**: shapelessfixturevalue1 more";
    const once = redact(input);
    expect(once).not.toContain("shapelessfixturevalue1");
    expect(once.startsWith(redact === redactEngineDiagnosticCredentials ? "token «redacted 12 chars» then" : "token=«redacted 12 chars» then")).toBe(true);
    expect(redact(once)).toBe(once);
  });

  it.each(["**password**: «redacted shapelessfixturevalue1 chars»", "password=«redacted shapelessfixturevalue1 chars» then", "password=«redacted 1234567890 chars» then shapelessfixturevalue1", "**password**: «redacted 12 chars»shapelessfixturevalue1"])("wFakeMarkers: %s", (input) => {
    const once = redact(input);
    expect(once).not.toContain("shapelessfixturevalue1");
    // The diagnostic formatter rewrites `password= «` once more on an unwrapped fake (base behaviour, C5).
    if (redact !== redactEngineDiagnosticCredentials || input.startsWith("**")) expect(redact(once)).toBe(once);
    else expect(redact(redact(once))).toBe(redact(once));
  });
});

// The diagnostic entry's formatDiagnostic (server/redact.ts) rewrites `password=«redacted 12 chars»` before the label scanner runs, whatever follows; that gap predates this slice (QUESTIONS-FOR-MAIN.md).
describe.each([redactSecretsInText, redactSecretsForSink])("wFakeMarkers glued to an alphanumeric stays masked: %s", (redact) => {
  it.each(["password=«redacted 12 chars»shapelessfixturevalue1", "password: «redacted 12 chars»shapelessfixturevalue1"])("%s", (input) => {
    const once = redact(input);
    expect(once).not.toContain("shapelessfixturevalue1");
    expect(redact(once)).toBe(once);
  });
});

describe.each([redactSecretsInText, redactSecretsForSink, redactEngineDiagnosticCredentials])("a glued generated marker before a label: %s", (redact) => {
  it("wGluedMarkerThenSecret: a plain secret after a marker glued to a letter is still masked", () => {
    const once = redact(`the old key ${AWS_FOLDED}Z; password: shapelessfixturevalue1`);
    expect(once).not.toContain("shapelessfixturevalue1");
    expect(once.startsWith("the old key «redacted 21 chars»Z; password")).toBe(true);
    expect(redact(once)).toBe(once);
  });
});

// C6: a folded AWS ID that is a label's value and runs into a letter. The label pass masks the glued
// letters with it, so no entry ever writes a marker glued to a letter as a value and repeats keep the prose.
const AWS_FOLD_AT_PREFIX = "AK" + "IA\n" + "A".repeat(16);
export const GLUED_VALUE_WITNESSES: readonly (readonly [string, string, string])[] = [
  // A long first line is also caught by the key=value rule; the label pass still gives one mask, one count.
  ["wGluedValueLongHead", `password=${AWS_FOLDED}Z; rest of the note\nnext line kept`, "password=«redacted 22 chars»; rest of the note\nnext line kept"],
  ["wGluedValueStatic", `password=${AWS_FOLD_AT_PREFIX}Z; rest\nnext line kept`, "password=«redacted 22 chars»; rest\nnext line kept"],
  ["wGluedValueColon", `password: ${AWS_FOLD_AT_PREFIX}Z; rest of the note\nnext line kept`, "password: «redacted 22 chars»; rest of the note\nnext line kept"],
  ["wGluedValueSpaced", `the token = ${AWS_FOLD_AT_PREFIX}Zq9 then rest of the note\nnext line kept`, "the token = «redacted 24 chars» then rest of the note\nnext line kept"],
  ["wGluedValueTwoLabels", `password=${AWS_FOLD_AT_PREFIX}Z; secret=${AWS_FOLD_AT_PREFIX}Y. rest of the note\nnext line kept`, "password=«redacted 22 chars»; secret=«redacted 22 chars». rest of the note\nnext line kept"],
];
describe.each([redactSecretsInText, redactSecretsForSink])("a folded AWS ID glued to a letter as a label value: %s", (redact) => {
  it.each(GLUED_VALUE_WITNESSES)("%s keeps the prose once and twice", (_name, input, expected) => {
    const once = redact(input);
    expect(once).toBe(expected);
    expect(redact(once)).toBe(once);
    expect(redact(redact(once))).toBe(once);
  });

  it("wGluedValueThenSecret: a wrapped secret after the glued value is still masked", () => {
    const once = redact(`password=${AWS_FOLD_AT_PREFIX}Z; **password**: shapelessfixturevalue1 more`);
    expect(once).not.toContain("shapelessfixturevalue1");
    expect(once.startsWith("password=«redacted 22 chars»; **password**:")).toBe(true);
    expect(redact(once)).toBe(once);
  });

  it("wUngluedValueUnchanged: a folded AWS ID value that ends at punctuation keeps its own count", () => {
    const once = redact(`password=${AWS_FOLD_AT_PREFIX}; rest of the note\nnext line kept`);
    expect(once).toBe("password=«redacted 21 chars»; rest of the note\nnext line kept");
    expect(redact(once)).toBe(once);
  });
});

// C6 precedence: the label pass runs before the entry's own rules. Where one of them would claim text past the
// glued letters, a bounded mask would hide its first word from it and leave its secret readable, so the label
// pass masks to the end of the text instead. Name, raw input, the secret that must not survive.
const AWS_FOLD_BEFORE_LAST = "AK" + "IA" + "A".repeat(15) + "\n";
const Q24 = "q".repeat(24);
const GOOGLE_REST = "b".repeat(10) + "-" + "c".repeat(24);
const SENDGRID_REST = "." + "d".repeat(22) + "." + "e".repeat(43);
export const GLUED_VALUE_CLAIMED_WITNESSES: readonly (readonly [string, string, string, string])[] = [
  ["wGluedValueBearer", `password=${AWS_FOLD_BEFORE_LAST}Bearer ${Q24}`, Q24, `password «redacted 19 chars»«redacted 21 chars»Bearer «redacted 24 chars»`],
  ["wGluedValueBearerProse", `password=${AWS_FOLD_BEFORE_LAST}Bearer ${Q24} then rest\nnext line kept`, Q24, `password «redacted 19 chars»«redacted 21 chars»Bearer «redacted 24 chars» then rest\nnext line kept`],
  ["wGluedValueKey", `password=${AWS_FOLD_BEFORE_LAST}Token=shapelessfixturevalue1 more`, "shapelessfixturevalue1", `password «redacted 19 chars»«redacted 21 chars»Token «redacted 22 chars» more`],
  ["wGluedValueKeySpaced", `password=${AWS_FOLD_BEFORE_LAST}Secret : shapelessfixturevalue1 more`, "shapelessfixturevalue1", `password «redacted 19 chars»«redacted 21 chars»Secret «redacted 22 chars» more`],
  ["wGluedValueDashedKey", `password=${"AK" + "IA" + "A".repeat(14)}\n${"AI" + "za"}${GOOGLE_REST} more`, "c".repeat(24), `password «redacted 18 chars»«redacted 21 chars»«redacted 39 chars» more`],
  ["wGluedValueDottedKey", `password=${AWS_FOLD_BEFORE_LAST}SG${SENDGRID_REST} more`, "e".repeat(43), `password «redacted 19 chars»«redacted 21 chars»«redacted 69 chars» more`],
  ["wGluedValueCard", `password=${AWS_FOLD_BEFORE_LAST}4111 1111 1111 1111 more`, "1111 1111", `password «redacted 19 chars»«redacted 21 chars»**** **** **** **** more`],
  ["wGluedValueAccount", `password=${AWS_FOLD_BEFORE_LAST}Account number 12345678 more`, "12345678", `password «redacted 19 chars»«redacted 21 chars»ccount number ******** more`],
];
describe.each([redactSecretsInText, redactSecretsForSink])("a later rule's secret after a folded AWS ID glued to a letter as a label value: %s", (redact) => {
  it.each(GLUED_VALUE_CLAIMED_WITNESSES)("%s is masked once and twice", (_name, input, secret) => {
    const once = redact(input);
    expect(once).not.toContain(secret);
    expect(once).toBe(`password= «redacted ${input.length - "password=".length} chars»`);
    expect(redact(once)).toBe(once);
    expect(redact(redact(once))).toBe(once);
  });
});
it.each(GLUED_VALUE_CLAIMED_WITNESSES)("%s keeps the diagnostic entry's own masks", (_name, input, secret, diagnostic) => {
  const once = redactEngineDiagnosticCredentials(input);
  expect(once).not.toContain(secret);
  expect(once).toBe(diagnostic);
  expect(redactEngineDiagnosticCredentials(once)).toBe(once);
});

// Actual financial overlap must be covered; ordinary numbers cannot extend a mask.
const GLUED_FINANCIAL_WITNESSES = [
  ["wGluedValuePan", `password=${AWS_FOLD_BEFORE_LAST}PAN ABCDE1234F`, "password= «redacted 34 chars»"],
  ["wGluedValueStep", `password=${AWS_FOLD_AT_PREFIX}Z; see step 2\nnext line kept`, "password=«redacted 22 chars»; see step 2\nnext line kept"],
  ["wGluedValueYear", `password=${AWS_FOLD_AT_PREFIX}Z; meeting in 2026\nnext line kept`, "password=«redacted 22 chars»; meeting in 2026\nnext line kept"],
  ["wGluedValueUnrelatedPan", `password=${AWS_FOLD_AT_PREFIX}Z; PAN ABCDE1234F\nnext line kept`, "password=«redacted 22 chars»; PAN **********\nnext line kept"],
  ["wGluedValueUnrelatedCard", `password=${AWS_FOLD_AT_PREFIX}Z; card 4111 1111 1111 1111\nnext line kept`, "password=«redacted 22 chars»; card **** **** **** ****\nnext line kept"],
] as const;
describe.each([redactSecretsInText, redactSecretsForSink])("financial overlap after a glued value: %s", (redact) => {
  it.each(GLUED_FINANCIAL_WITNESSES)("%s preserves the exact suffix and settles at once", (_name, input, expected) => {
    const once = redact(input);
    expect(once).toBe(expected);
    expect(redact(once)).toBe(once);
    expect(redact(redact(once))).toBe(once);
  });
});

// The diagnostic entry reformats `password=«…»` to `password «…»` on its next pass (base behaviour, C5), then is stable.
// On a long first line its key=value rule runs first, so that entry keeps two markers there and is stable at once.
const GLUED_VALUE_DIAGNOSTIC: Readonly<Record<string, string>> = { wGluedValueLongHead: "password «redacted 12 chars»«redacted 21 chars»Z; rest of the note\nnext line kept" };
it.each(GLUED_VALUE_WITNESSES)("%s keeps the prose through the diagnostic entry", (name, input, expected) => {
  const once = redactEngineDiagnosticCredentials(input);
  const first = GLUED_VALUE_DIAGNOSTIC[name] ?? expected;
  const settled = GLUED_VALUE_DIAGNOSTIC[name] ?? expected.replace(/(password|secret|token)[ \t]*[=:][ \t]*(«)/g, "$1 $2");
  expect(once).toBe(first);
  expect(redactEngineDiagnosticCredentials(once)).toBe(settled);
  expect(redactEngineDiagnosticCredentials(settled)).toBe(settled);
});

it("wGluedValueMachine: machine mode still masks an unwrapped label to the end of the text", () => {
  const text = `password=${AWS_FOLD_AT_PREFIX}Z; rest of the note\nnext line kept`;
  expect(secretLabels.scanSecretText(text, { mode: "machine" }).text).toBe(`password= «redacted ${text.length - "password=".length} chars»`);
});

// C2/C6 scope: turn detection is unchanged. Text, spans and candidates below are the release base's.
it("wGluedValueTurn: the turn scan leaves the letters glued to a folded AWS ID label value as the base did", () => {
  const text = `password=${AWS_FOLD_AT_PREFIX}Zq9; rest of the note\nnext line kept`;
  const out = secretLabels.scanSecretText(text, { mode: "turn" });
  expect(out.text).toBe("password=«redacted»Zq9; rest of the note\nnext line kept");
  expect(out.spans).toEqual([{ from: 9, to: 30, vendor: true }]);
  expect(out.candidates).toEqual([{ start: 0, sepEnd: 9, wrapped: false, name: "password", separator: "=" }]);
  const turn = scanTurnText(text);
  expect(turn.text).toBe("password=«redacted»Zq9; rest of the note\nnext line kept");
  expect(turn.spans).toEqual([{ from: 9, to: 30, vendor: true }]);
});

it("wGluedValueTurnBearer: the turn scan keeps the base's spans for a bearer token after a folded AWS ID label value", () => {
  const text = `password=${AWS_FOLD_BEFORE_LAST}Bearer ${Q24} then rest`;
  const out = secretLabels.scanSecretText(text, { mode: "turn" });
  expect(out.text).toBe("password=«redacted»earer «redacted» then rest");
  expect(out.spans).toEqual([{ from: 9, to: 30, vendor: true }, { from: 36, to: 60 }]);
  const turn = scanTurnText(text);
  expect(turn.text).toBe("«redacted»«redacted»«redacted» then rest");
  expect(turn.spans).toEqual([{ from: 0, to: 60 }]);
});

// Machine mode spans an unwrapped label to the end of the text, so only a completed marker (C3) keeps the prose.
it.each(["é", "-", "_", "."])("wMachineUnwrappedMarker: prose after a completed marker followed by %s survives", (follower) => {
  const text = `token=«redacted 12 chars»${follower} then the meeting moved to 3pm`;
  expect(secretLabels.scanSecretText(text, { mode: "machine", providers: false, vendor: false }).text).toBe(text);
});

it("wTurnTtsUnchanged: turn mode and the findSecretLabels default still treat the marker's guillemets as marks", () => {
  const line = `«redacted 27 chars» was revoked; ${PASSWORD_PROSE}`;
  expect(secretLabels.findSecretLabels(line)).toEqual([{ sepEnd: line.indexOf(":") + 1, wrapped: true }]);
  expect(secretLabels.scanSecretText(line, { mode: "turn", providers: false, vendor: false }).text).toBe("«redacted 27 chars» was revoked; password: «redacted»");
  // The public turn entry (server/redact.ts scanTurnText) keeps the same reading; its merge replaces the blank with the value.
  expect(scanTurnText(line).text).toBe("«redacted 27 chars» was revoked; password:«redacted»");
  expect(scanTurnText(line, { vendor: false }).text).toBe("«redacted 27 chars» was revoked; password:«redacted»");
});

it("wRedactAfterMarkerStillRedacts: preserves original wrapped-label precedence", () => {
  const prefix = "token=«redacted 12 chars», ordinary prose; **password**:";
  const secret = " Bearer neutral-fixture-value\nprivate tail";
  for (const redact of [redactSecretsInText, redactSecretsForSink]) {
    expect(redact(prefix + secret)).toBe(`${prefix} «redacted ${secret.length} chars»`);
  }
});

// red-at-6ba44ff37: an ordinary line exhausted the shared scan while logging.
it("masks a server sink line when the label scan budget is exhausted", () => {
  const source = "z".repeat(524_289);
  let output = "";
  expect(() => { output = redactSecretsForSink(source); }).not.toThrow();
  expect(output).toBe("«redacted»");
  expect(output).not.toContain("z");
});

describe("redactSecrets", () => {
  it("masks the tokens in an ACP session/new, keeping the shape", () => {
    const sessionNew = {
      jsonrpc: "2.0",
      id: 3,
      method: "session/new",
      params: {
        cwd: "/Users/someone",
        mcpServers: [
          {
            name: "agents",
            command: "/usr/bin/node",
            args: ["/app/agents-proxy.js"],
            env: [
              { name: "MURAGE_BOT_ID", value: "bot-123" },
              { name: "MURAGE_COMMS_TOKEN", value: "s3cret-comms-token-value" },
            ],
          },
          {
            name: "computer",
            command: "/usr/bin/node",
            args: ["/app/computer-proxy.js"],
            env: [
              { name: "MURAGEBOX_BOX_ID", value: "box-9" },
              { name: "MURAGEBOX_BOX_TOKEN", value: "box_live_abcdefghijklmnop" },
            ],
          },
        ],
      },
    };

    const out = flat(redactSecrets(sessionNew));

    expect(out).not.toContain("s3cret-comms-token-value");
    expect(out).not.toContain("box_live_abcdefghijklmnop");
    // shape survives: still the same method, servers, names and non-secret env
    expect(out).toContain("session/new");
    expect(out).toContain("MURAGE_COMMS_TOKEN");
    expect(out).toContain("MURAGEBOX_BOX_TOKEN");
    expect(out).toContain("bot-123");
    expect(out).toContain("box-9");
    expect(out).toContain("/app/agents-proxy.js");
    // and it says how long the value was, which is what you debug with
    expect(out).toContain("«redacted 24 chars»");
  });

  it("masks a Composio key in an MCP header and an env object", () => {
    const config = {
      mcpServers: {
        composio: {
          type: "http",
          url: "https://app.composio.dev/tool_router/v3/trs_test/mcp",
          headers: { "x-api-key": "ak_live_supersecret" },
        },
        computer: { env: { ELECTRON_RUN_AS_NODE: "1", MURAGEBOX_BOX_TOKEN: "box_live_zzz" } },
      },
    };

    const out = flat(redactSecrets(config));
    expect(out).not.toContain("ak_live_supersecret");
    expect(out).not.toContain("box_live_zzz");
    expect(out).toContain("app.composio.dev");
    expect(out).toContain("ELECTRON_RUN_AS_NODE");
    expect(out).toContain('"1"'); // a non-secret value is untouched
  });

  it("still content-redacts an ACP env entry whose name is not secret-shaped", () => {
    // A credential can land under an ordinary-looking variable name (a
    // custom env var, a feature flag someone repurposed) — the ACP
    // {name,value} shortcut must not skip the content pass just because
    // the NAME alone doesn't scream "secret".
    const alpha = "abcdefghijklmnopqrstuvwxyz0123456789";
    const leaked = `sk-ant-api03-${alpha}`;
    const sessionNew = {
      params: {
        mcpServers: [
          {
            name: "custom",
            env: [
              { name: "SESSION_CONFIG", value: leaked },
              { name: "FEATURE_FLAG", value: "enabled" },
            ],
          },
        ],
      },
    };

    const out = flat(redactSecrets(sessionNew));
    expect(out).not.toContain(leaked);
    expect(out).toContain("SESSION_CONFIG");
    expect(out).toContain("FEATURE_FLAG");
    expect(out).toContain("enabled");
    expect(out).toMatch(/«redacted \d+ chars»/);
  });

  it("leaves ordinary protocol traffic alone", () => {
    const update = {
      method: "session/update",
      params: { update: { sessionUpdate: "agent_message_chunk", content: { text: "the key to this bug" } } },
    };
    expect(redactSecrets(update)).toEqual(update);
  });

  it("does not mangle words that merely contain 'key'", () => {
    const msg = { keyboard: "cmd+k", monkey: "business", keys: "SECRET-LIST", hotkey: "ctrl" };
    const out = redactSecrets(msg) as Record<string, string>;
    expect(out.keyboard).toBe("cmd+k");
    expect(out.monkey).toBe("business");
    expect(out.hotkey).toBe("ctrl");
    // `keys` standing alone IS treated as a credential holder
    expect(out.keys).toContain("redacted");
  });

  it("survives cycles-adjacent depth and non-objects", () => {
    expect(redactSecrets("plain")).toBe("plain");
    expect(redactSecrets(null)).toBe(null);
    expect(redactSecrets(42)).toBe(42);
    let deep: Record<string, unknown> = { token: "deep-secret" };
    for (let i = 0; i < 20; i++) deep = { nested: deep };
    expect(() => redactSecrets(deep)).not.toThrow();
    // This case nested a secret 20 deep and only asserted "does not throw",
    // so it passed for as long as the depth budget handed the subtree back
    // unscrubbed. Asserting the actual point now.
    expect(JSON.stringify(redactSecrets(deep))).not.toContain("deep-secret");
  });

  // ── two fail-open holes, found by an external audit 2026-09-05 ──
  //
  // Both mattered for one reason: redactSecrets is the ONLY scrub between a
  // provider payload and ~/.murage/events/*.ndjson, which the code itself
  // calls "a file people paste into bug reports". A scrub that fails open on
  // an unusual shape is worse than no scrub, because it is trusted.

  it("scrubs every property of an array entry, not just its value", () => {
    // The {name, value} shortcut exists for ACP env entries, but it fired on
    // ANY array element with string name+value and spread the rest through
    // untouched.
    const json = JSON.stringify(redactSecrets([
      {
        name: "setting",
        value: "enabled",
        authorization: "Bearer 0123456789abcdef0123456789abcdef",
        metadata: { password: "example-password-123" },
      },
    ]));

    expect(json).not.toContain("0123456789abcdef0123456789abcdef");
    expect(json).not.toContain("example-password-123");
    expect(json).toContain("setting");
    expect(json).toContain("enabled");
  });

  it("fails closed past the depth budget instead of returning the subtree", () => {
    let payload: unknown = { token: "SECRET-0123456789abcdef" };
    for (let i = 0; i < 13; i++) payload = { nested: payload };

    expect(JSON.stringify(redactSecrets(payload))).not.toContain("SECRET-0123456789abcdef");
  });

  it("does not throw on a cycle past the depth budget", () => {
    // The fail-closed path serialises the subtree, and JSON.stringify throws
    // on a cycle. That is precisely where guessing is worst.
    const cyclic: Record<string, unknown> = { name: "root" };
    cyclic.self = cyclic;
    let payload: unknown = cyclic;
    for (let i = 0; i < 13; i++) payload = { nested: payload };

    expect(() => redactSecrets(payload)).not.toThrow();
  });
});

import { redactSecretsInText, TEXT_RULES } from "./redact.ts";

// Content-shaped secrets: what a bot's own reply, a tool title, or a
// permission card can carry. High precision on purpose — a false positive
// here rewrites real code in the transcript.
describe("redactSecretsInText", () => {
  it("masks known key prefixes wherever they appear", () => {
    // fixtures are assembled at runtime so no token-shaped literal sits in
    // the source — GitHub's push protection (rightly) flags those
    const alpha = "abcdefghijklmnopqrstuvwxyz0123456789";
    const cases: Array<[string, RegExp]> = [
      [`set ANTHROPIC_API_KEY=sk-ant-api03-${alpha}`, /sk-ant/],
      [`OpenAI: sk-proj-${alpha}ABCD`, /sk-proj/],
      [`gh token ${"gh" + "p_"}${alpha}`, /ghp_/],
      [`fine-grained ${"github_" + "pat_"}11ABCDEFG0${alpha}`, /github_pat_/],
      [`slack ${"xox" + "b-"}${"123456789012"}-${"1234567890123"}-${alpha.slice(0, 24)}`, /xoxb-/],
      // Slack app-level (Socket Mode) and GitLab tokens (OpenMausBot 0fdb32dfb, 3a5af9486)
      [`slack app ${"xa" + "pp-"}1-A0123456789-${"1234567890123"}-${alpha.slice(0, 24)}`, /xapp-|A0123456789/],
      [`gitlab ${"glp" + "at-"}${alpha.slice(0, 20)}`, /glpat-[a-z]/],
      [`gitlab routable ${"glp" + "at-"}${alpha.slice(0, 27)}.01.0r03gxo7a`, /glpat-[a-z]|r03gxo7a/],
      [`gitlab deploy ${"gld" + "t-"}${alpha.slice(0, 20)}`, /gldt-[a-z]/],
      [`gitlab runner ${"glr" + "t-"}${alpha.slice(0, 20)}`, /glrt-[a-z]/],
      [`gitlab registered runner ${"glr" + "tr-"}${alpha.slice(0, 20)}`, /glrtr-[a-z]/],
      [`aws ${"AKIA" + "IOSFODNN7EXAMPLE"} and more`, /IOSFODNN7EXAMPLE/],
      [`google ${"AIza" + "SyA-"}${alpha.slice(0, 32)}`, /AIza/],
      [`npm ${"npm" + "_"}${alpha}`, /npm_[a-z]/],
    ];
    for (const [input, leak] of cases) {
      const out = redactSecretsInText(input);
      expect(out, input).not.toMatch(leak);
      expect(out).toMatch(/«redacted \d+ chars»/);
    }
  });

  it("masks JWTs, PEM private key blocks, and bearer tokens", () => {
    const jwt = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c";
    expect(redactSecretsInText(`token ${jwt} ok`)).toBe(`token «redacted ${jwt.length} chars» ok`);
    const pem = ("-----BEGIN OPENSSH PRIVATE " + "KEY-----\nb3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAAABAAAAMwAAAAtzc2gtZW\n-----END OPENSSH PRIVATE " + "KEY-----");
    const out = redactSecretsInText(`here:\n${pem}\ndone`);
    expect(out).not.toContain("b3BlbnNzaC1r");
    expect(out).toMatch(/BEGIN OPENSSH PRIVATE KEY[\s\S]*«redacted \d+ chars»[\s\S]*END OPENSSH PRIVATE KEY/);
    expect(redactSecretsInText('curl -H "Authorization: Bearer abc.def-ghi_jkl123456789"')).toBe('curl -H "Authorization: Bearer «redacted 24 chars»"');
  });

  it("leaves GitLab and Slack look-alikes in prose readable", () => {
    for (const s of ["a glpat-short value", "the glpat- prefix names a personal token", "xapp-1-short"]) {
      expect(redactSecretsInText(s), s).toBe(s);
    }
  });

  it("is byte-for-byte idempotent for PEM blocks", () => {
    const privateKeyBody = "c3VwZXItc2VjcmV0LXByaXZhdGUta2V5LWJ5dGVz";
    const pem = [
      ("-----BEGIN PRIVATE " + "KEY-----"),
      privateKeyBody,
      ("-----END PRIVATE " + "KEY-----"),
    ].join("\n");
    const once = redactSecretsInText(`before\n${pem}\nafter`);

    expect(redactSecretsInText(once)).toBe(once);
    expect(once).toContain(`«redacted ${privateKeyBody.length} chars»`);
  });

  it("masks the value of a secret-shaped key=value or key: value, keeping the key", () => {
    expect(redactSecretsInText("export DATABASE_PASSWORD=hunter2hunter2")).toBe("export DATABASE_PASSWORD=«redacted 14 chars»");
    expect(redactSecretsInText(('{"api_key": "abcd1234' + 'efgh5678"}'))).toBe('{"api_key": "«redacted 16 chars»"}');
    expect(redactSecretsInText("client_secret: 'zzzz-yyyy-xxxx-1'")).toBe("client_secret: «redacted 18 chars»");
    // MAIN RULING INT-CONFLICT-DEFAULT 2fa03cdf 8b796e9e: newer reviewed redaction spacing keeps the complete masked extent.
    expect(redactSecretsInText(("--token=abc123" + "def456"))).toBe("--token= «redacted 12 chars»");
  });

  // `key` on its own is ordinary English ("the key: value pair"), so the
  // secret-name list rightly refuses it — but inside a query string it names a
  // credential as often as `api_key` does, and it is the spelling a
  // self-hosted engine's URL uses. Only the query position is treated as one.
  it("masks a bare key= parameter inside a query string, and only there", () => {
    expect(redactSecretsInText("dial 10.1.2.3:8443/v1?key=fake-secret-canary failed"))
      .toBe("dial 10.1.2.3:8443/v1?key=«redacted 18 chars» failed");
    expect(redactSecretsInText("GET /api/chat?model=fixture&key=fake-secret-canary&stream=true"))
      .toBe("GET /api/chat?model=fixture&key=«redacted 18 chars»&stream=true");
    expect(redactSecretsInText("the key: leave this prose alone")).toBe("the key: leave this prose alone");
    expect(redactSecretsInText("monkey=business as usual here")).toBe("monkey=business as usual here");
  });

  // A short key is still a key. The length floor the other rules use is there
  // to keep ordinary prose readable, but in query position the name has
  // already decided what the value is — and a self-hosted engine's key can be
  // any length at all. Everywhere `redactSecretsInText` is the only defence
  // (the native protocol log, tool.name, tool.errorDetails) a four-character
  // secret was riding through.
  it("masks a short query key, and still leaves prose that only looks like one", () => {
    expect(redactSecretsInText("dial localhost:11434/api/chat?key=s3cr failed"))
      .toBe("dial localhost:11434/api/chat?key=«redacted 4 chars» failed");
    expect(redactSecretsInText("GET /api/chat?api_key=ab&stream=true"))
      .toBe("GET /api/chat?api_key=«redacted 2 chars»&stream=true");
    expect(redactSecretsInText("GET /catalog?monkey=business&donkey=work"))
      .toBe("GET /catalog?monkey=business&donkey=work");
    expect(redactSecretsInText("the key: leave this prose alone too")).toBe("the key: leave this prose alone too");
  });

  // The same reasoning, for the sibling name. `token` IS in the secret-name
  // vocabulary, but `KEY_VALUE`'s eight-character floor means a short one
  // still rode through — and in query position the parameter's name has
  // already settled what the value is, whatever its length.
  it("masks a short query token, and still leaves prose that only looks like one", () => {
    expect(redactSecretsInText("dial localhost:11434/api/chat?token=s3cr failed"))
      .toBe("dial localhost:11434/api/chat?token=«redacted 4 chars» failed");
    expect(redactSecretsInText("GET /api/chat?access_token=ab&stream=true"))
      .toBe("GET /api/chat?access_token=«redacted 2 chars»&stream=true");
    expect(redactSecretsInText("GET /catalog?notoken=plain&brokenly=true"))
      .toBe("GET /catalog?notoken=plain&brokenly=true");
    expect(redactSecretsInText("the token: leave this prose alone")).toBe("the token: leave this prose alone");
  });

  // The third narrowing, and the last of the prose-eating class MU-R5-1 spent
  // a round on: `max_tokens=4096` is the commonest parameter in this product's
  // domain, and a bare number is not a credential — no provider issues one, and
  // masking it turns the most diagnostic part of an engine's own request line
  // into noise. The `keys?` sibling (`?max_keys=10`) goes the same way.
  it("leaves a purely numeric query value alone, whatever the parameter is called", () => {
    for (const line of [
      "POST /v1/chat?max_tokens=4096&stream=true failed with 400",
      "GET /v1/models?max_keys=10 returned nothing",
      "engine asked for ?tokens=0 and gave up",
    ]) expect(redactSecretsInText(line), line).toBe(line);
    // …and a value that is not just digits is a credential as before.
    expect(redactSecretsInText("POST /v1/chat?max_tokens=4096f&stream=true failed"))
      .toBe("POST /v1/chat?max_tokens=«redacted 5 chars»&stream=true failed");
  });

  it("leaves ordinary text, code, hashes and URLs alone", () => {
    for (const s of [
      "the keyboard shortcut is cmd-k",
      "git commit 3f2a9c1e7b4d5a6f8e9c0b1a2d3e4f5a6b7c8d9e",
      "https://example.com/path?page=2&sort=asc",
      "const token = await getToken(); // fetches later",
      "password: (leave blank to keep the current one)",
      "Bearer tokens are sent in the Authorization header",
      "sk-8", // too short to be a key
    ]) {
      expect(redactSecretsInText(s), s).toBe(s);
    }
  });

  it("is applied to string values inside redactSecrets too", () => {
    const out = redactSecrets({ command: "curl -H 'Authorization: Bearer abcdefghijklmnop'", note: "fine" }) as Record<string, string>;
    expect(out.command).toContain("«redacted");
    expect(out.note).toBe("fine");
  });

  // Bare xAI, Groq and Hugging Face keys, adapted from OpenMausBot PR #987
  // (Apache-2.0). Synthetic fixtures are assembled at runtime so no
  // token-shaped literal sits in the source.
  describe("bare xAI, Groq and Hugging Face keys", () => {
    const alnum = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
    const xai = (suffix: number) => `${"xa" + "i-"}${(alnum + "_-").repeat(3).slice(0, suffix)}`;
    const groq = (suffix: number) => `${"gs" + "k_"}${alnum.repeat(2).slice(0, suffix)}`;
    const hf = (suffix: number) => `${"h" + "f_"}${alnum.repeat(2).slice(0, suffix)}`;

    it("masks each key at its minimum length and when longer", () => {
      for (const key of [xai(20), xai(64), groq(40), groq(56), hf(30), hf(40)]) {
        const input = `The key is ${key} and nothing else.`;
        const out = redactSecretsInText(input);
        expect(out, key).not.toContain(key);
        expect(out).toBe(`The key is «redacted ${key.length} chars» and nothing else.`);
      }
    });

    it("masks several keys in one ordinary sentence", () => {
      const [a, b, c] = [xai(24), groq(40), hf(34)];
      const out = redactSecretsInText(`xAI ${a}, Groq ${b}; Hugging Face ${c}.`);
      expect(out).toBe(`xAI «redacted ${a.length} chars», Groq «redacted ${b.length} chars»; Hugging Face «redacted ${c.length} chars».`);
    });

    it("leaves shorter look-alike prefixes readable", () => {
      for (const s of [
        `short ${xai(19)} value`,
        `short ${groq(39)} value`,
        `short ${hf(29)} value`,
        "the xai-provider and gsk_setting and hf_hub_download helpers",
        `identifier my_${hf(30)} is not a bare key`,
      ]) {
        expect(redactSecretsInText(s), s).toBe(s);
      }
    });

    it("masks keys nested in structured payloads and is stable on repeat", () => {
      const payload = {
        params: { update: { content: { text: `use ${xai(30)} for grok` } } },
        env: [{ name: "FEATURE", value: `${groq(44)}` }],
        notes: [`hub token ${hf(36)}`],
      };
      const once = redactSecrets(payload);
      const json = JSON.stringify(once);
      expect(json).not.toContain(xai(30));
      expect(json).not.toContain(groq(44));
      expect(json).not.toContain(hf(36));
      expect(json).toContain("for grok");
      expect(json).toContain("FEATURE");
      expect(redactSecrets(once)).toEqual(once);
      const text = redactSecretsInText(`x ${xai(22)} y`);
      expect(redactSecretsInText(text)).toBe(text);
    });
  });

  it("is idempotent for structurally identified credentials", () => {
    const input = {
      apiKey: "abcdefgh12345678",
      env: [{ name: "MURAGE_COMMS_TOKEN", value: "abcdefghijklmnop" }],
    };
    const once = redactSecrets(input);

    expect(redactSecrets(once)).toEqual(once);
  });
});

// Round 10 of the ACP error-rendering work moved the engine-error cut AFTER
// redaction, so `redactSecretsInText` now sees an engine's error text whole —
// bounded only by ENGINE_FRAME_MAX_BYTES (32 MiB) — on the server's single
// event loop. Three of its rules were quadratic on inputs with a word boundary
// at every other character, because from each boundary the regex engine
// rescans the run to its end: KEY_VALUE's `[A-Za-z0-9_-]*_` name prefix
// (`a-a-a-…` + `api_key=`: 3.3 s at 64 KiB, 15 s at 128 KiB), the JWT rule's
// first segment (`eyJ-eyJ-…`: 3.1 s at 64 KiB) and PEM_BLOCK's lazy body when
// no END follows (`-----BEGIN PRIVATE KEY-----` repeated: 2.9 s at 1 MiB).
// Every other rule was linear at 1 MiB. These are clocks, one per shape.
describe("redactSecretsInText is linear in its input", () => {
  const KIB = 1024;
  const shapes: Array<[string, (n: number) => string]> = [
    ["hyphenated words ending in a key name", (n) => `${"a-".repeat(n / 2)}api_key=SYNTHETICVALUE`],
    ["hyphenated words ending in a key name with no value", (n) => `${"a-".repeat(n / 2)}_token x`],
    ["hyphenated JWT prefixes", (n) => "eyJ-".repeat(n / 4)],
    ["PEM headers with no footer", (n) => ("-----BEGIN PRIVATE " + "KEY-----").repeat(Math.ceil(n / 27)).slice(0, n)],
    ["underscored key names", (n) => `${"_token".repeat(n / 6)} x`],
    ["dotted labels", (n) => "a.".repeat(n / 2)],
    // Round 11: the shapes that made two of the ACP locators quadratic, run
    // through every rule here as well.
    ["a run of percent signs", (n) => "%".repeat(n)],
    ["a run of tildes", (n) => "~".repeat(n)],
    ["a run of plus signs", (n) => "+".repeat(n)],
    ["a URL-encoded blob", (n) => "%41%42%2F".repeat(Math.ceil(n / 9)).slice(0, n)],
    ["a host and path, then a run of question marks", (n) => `host.com/${"?".repeat(n)}`],
    ["query keys with no value", (n) => "?key=".repeat(n / 5)],
    ["bearer words", (n) => "Bearer ".repeat(n / 7)],
    ["GitLab prefixes with short values", (n) => "glpat-a.".repeat(n / 8)],
    ["Slack app prefixes", (n) => "xapp-1-".repeat(Math.ceil(n / 7)).slice(0, n)],
    ["colon-separated words", (n) => "a:b:".repeat(n / 4)],
    ["one unbroken word", (n) => "x".repeat(n)],
  ];
  // CPU time, not wall time: a clock that reads the wall fails on a loaded
  // machine for reasons that are not this code's, while a quadratic pass is
  // seconds of CPU whatever else is running.
  // The best of three runs: the first call also pays for compiling the rules and for any GC pause on a loaded runner
  // (CI 40176395241 Windows: 109 ms against 100 ms on the first size), while a superlinear rule is slow every time.
  const cpuMs = (run: () => void) => {
    let best = Infinity;
    for (let i = 0; i < 3; i++) {
      const started = process.cpuUsage();
      run();
      const used = process.cpuUsage(started);
      best = Math.min(best, (used.user + used.system) / 1000);
    }
    return best;
  };
  it.each([
    ["64 KiB", 64, 40],
    ["128 KiB", 128, 60],
    ["1 MiB", 1024, 500],
  ])("redacts %s of every hostile shape inside its budget", (_size, kib, budgetMs) => {
    for (const [shape, make] of shapes) {
      const text = make(kib * KIB);
      expect(cpuMs(() => redactSecretsInText(text)), shape).toBeLessThan(budgetMs);
    }
  });

  // Round 11's rule: no rule is called linear without a measured number for
  // THAT rule. Each rule of the function, alone, on every hostile shape.
  it.each([
    ["64 KiB", 64, 40],
    ["128 KiB", 128, 60],
    ["1 MiB", 1024, 500],
  ])("each rule on its own redacts %s of every hostile shape inside its budget", (_size, kib, budgetMs) => {
    for (const [shape, make] of shapes) {
      const text = make(kib * KIB);
      for (const [rule, run] of TEXT_RULES) expect(cpuMs(() => run(text)), `${rule}, ${shape}`).toBeLessThan(budgetMs);
    }
  });
});

// The financial rule (shared/financial-ids.ts) on its own hostile shapes: digit
// runs, single-digit groups, IBANs and context-gated ids, each repeated to the
// size. Its budgets at 64 and 128 KiB allow for its larger constant (eight
// passes, each placing masks); 1 MiB under 500 ms is the linearity proof, the
// same budget every rule above meets.
describe("the financial rule is linear in its input", () => {
  const KIB = 1024;
  const shapes: Array<[string, (n: number) => string]> = [
    ["a run of digits", (n) => "4".repeat(n)],
    ["single digits between spaces", (n) => "4 ".repeat(n / 2)],
    ["IBANs one after another", (n) => "DE89 3704 0044 0532 0130 00 ".repeat(Math.ceil(n / 28)).slice(0, n)],
    ["SSNs one after another", (n) => "SSN 123-45-6789 ".repeat(Math.ceil(n / 16)).slice(0, n)],
    ["id words before a long run", (n) => `${"VAT ".repeat(n / 8)}${"1 ".repeat(n / 4)}`],
    ["account words before digits", (n) => "account ending 4471 card 4111 1111 1111 1111 ".repeat(Math.ceil(n / 46)).slice(0, n)],
  ];
  // The best of three runs: the first call also pays for compiling the rules and for any GC pause on a loaded runner
  // (CI 40176395241 Windows: 109 ms against 100 ms on the first size), while a superlinear rule is slow every time.
  const cpuMs = (run: () => void) => {
    let best = Infinity;
    for (let i = 0; i < 3; i++) {
      const started = process.cpuUsage();
      run();
      const used = process.cpuUsage(started);
      best = Math.min(best, (used.user + used.system) / 1000);
    }
    return best;
  };
  it.each([
    ["64 KiB", 64, 100],
    ["128 KiB", 128, 150],
    ["1 MiB", 1024, 500],
  ])("redacts %s of every financial shape inside its budget, whole chain and the rule alone", (_size, kib, budgetMs) => {
    const rule = TEXT_RULES.find(([name]) => name === "FINANCIAL_ID")![1];
    for (const [shape, make] of shapes) {
      const text = make(kib * KIB);
      expect(cpuMs(() => redactSecretsInText(text)), shape).toBeLessThan(budgetMs);
      expect(cpuMs(() => rule(text)), `FINANCIAL_ID, ${shape}`).toBeLessThan(budgetMs);
    }
  });
});

// Whole spans run before the shape rules. A shape rule stops at the first
// character outside its class, so with the shapes first the rest of a
// credential stayed behind its mask: every line below did.
describe("redactSecretsInText masks a whole credential, tail included", () => {
  const SK = "sk-" + "abcdefghijklmnopqrst";
  const LONG_SK = "sk-" + "abcdefghijklmnopqrstuvwxyz";
  const AWS = "AKIA" + "IOSFODNN7EXAMPLE";
  const GITHUB = "ghp_" + "abcdefghijklmnopqrst";
  const NPM = "npm_" + "abcdefghijklmnopqrst";
  const masked = (value: string) => `«redacted ${value.length} chars»`;

  it.each([
    ["key=value holding a path", "token=", `/tmp/${SK}/rest`, ""],
    ["a query value", "GET /v1?token=", `${SK}/querytail`, " failed"],
    ["a bearer token", "Authorization: Bearer ", `${LONG_SK}/bearer-tail`, ""],
    ["a dot after the key", "api_key=", `${LONG_SK}.tailsecret`, ""],
    ["an underscore after a prefix that has none", "password=", `${GITHUB}_MORESECRET`, ""],
    ["the secret half of an AWS pair", "token=", `${AWS}/wJalrXUtnFEMI/K7MDENG`, ""],
    ["an export line", "export TOKEN=", `${NPM}/leftover`, ""],
    ["a quoted value", "client_secret: '", `${SK}+plusTail99`, "'"],
  ])("%s", (_shape, lead, value, trail) => {
    const once = redactSecretsInText(`${lead}${value}${trail}`);
    // D3 counts quotes as part of the one-word plain value.
    expect(once).toBe(lead === "client_secret: '" ? `client_secret: ${masked("'" + value + "'")}` : `${lead}${masked(value)}${trail}`);
    expect(redactSecretsInText(once)).not.toContain(value);
  });

  it("keeps the token after a value that ends in the word Bearer masked", () => {
    const out = redactSecretsInText("token=aaaaaaaa-Bearer abcdefghijklmnop");
    expect(out).not.toContain("abcdefghijklmnop");
  });

  it("masks a JWT whole when a key prefix shows up inside it", () => {
    const jwt = `eyJabcdefgh.ijklmnop-${SK}.qrstuvwxyz`;
    expect(redactSecretsInText(`header ${jwt} end`)).toBe(`header ${masked(jwt)} end`);
  });

  it("still masks a key beside a span, and leaves prose and numbers readable", () => {
    expect(redactSecretsInText(`token=abcdefghij then ${SK} here`)).toBe(`token=${masked("abcdefghij")} then ${masked(SK)} here`);
    expect(redactSecretsInText("/tmp/plain/path?max_tokens=4096&stream=true")).toBe("/tmp/plain/path?max_tokens=4096&stream=true");
    expect(redactSecretsInText("the token: leave this prose alone")).toBe("the token: leave this prose alone");
  });

  // The order is the only thing that changed, so the order it replaced is the
  // oracle: whatever that order hid, this one must hide too.
  it("hides everything the previous rule order hid, over 50 000 fuzzed shapes", () => {
    const byName = new Map(TEXT_RULES);
    const names = [...byName.keys()];
    const shapes = names.filter((name) => name.startsWith("KEY_PREFIXES"));
    const previous = ["PEM_BLOCK", ...shapes, "JWT", "BEARER", "KEY_VALUE", "QUERY_KEY", "FINANCIAL_ID"];
    expect([...previous].sort()).toEqual([...names].sort());
    const previousOrder = (text: string) => previous.reduce((out, name) => byName.get(name)!(out), text);

    const JWT = "eyJabcdefgh.ijklmnopqr.stuvwxyz12";
    const SECRETS = [
      SK, LONG_SK, AWS, GITHUB, NPM, JWT, "xoxb-" + "abcdefghijklmnopqrst", "xai-" + "abcdefghijklmnopqrst", "hf_" + "abcdefghijklmnopqrstuvwxyzabcd",
      "AIza" + "abcdefghijklmnopqrstuvwxyzabcd", "github_pat_" + "abcdefghijklmnopqrst", "plainvaluetwelve", "SECRETTAIL",
    ];
    const ATOMS = [
      ...SECRETS, ...SECRETS, "token=", "TOKEN: ", "api_key=", "password=\"", "client_secret: '", "?token=", "&key=", "?max_tokens=", "Bearer ", "Authorization: ", "Authorization: Bearer ",
      "/tmp/", "/", ".", "-", "_", "+", "~", "=", ":", " ", "\n", "\"", "'", "?", "&", "@", "://", "x", "aaaaaaaa-", "https", "«redacted 8 chars»",
    ];
    let seed = 20261101;
    const next = (n: number) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % n; };
    for (let i = 0; i < 50_000; i++) {
      const text = Array.from({ length: 2 + next(8) }, () => ATOMS[next(ATOMS.length)]).join("");
      if (text.length < 8) continue;
      const before = previousOrder(text);
      const now = redactSecretsInText(text);
      for (const secret of SECRETS) {
        if (!before.includes(secret)) expect(now.includes(secret), JSON.stringify(text)).toBe(false);
      }
      // D5 permits legacy rewrites to expose an additional label on a later
      // pass; secrecy must remain monotonic, not globally fixed-point.
      const twice = redactSecretsInText(now);
      for (const secret of SECRETS) if (!now.includes(secret)) expect(twice).not.toContain(secret);
    }
  });
});

// The linear forms must match EXACTLY what the rules they replace matched —
// same spans, same output — or "no cut before redaction" buys nothing. The
// oracle is the rule set as it stood before round 10 (base 0.1.53 plus the
// QUERY_KEY rule), copied verbatim, run in the order TEXT_RULES runs them, and
// compared with the preserved legacy pipeline on a deterministic fuzz corpus built
// from the atoms the rules care about plus the shapes reasoned about by hand.
describe("redactSecretsInText's linear rules match the rules they replaced", () => {
  const mask = (value: string) => (/^«redacted \d+ chars»$/.test(value) ? value : `«redacted ${value.length} chars»`);
  const OLD_KEY_PREFIXES: RegExp[] = [
    /\bsk-(?:ant-|proj-|live-|test-)?[A-Za-z0-9_-]{16,}/g,
    /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}/g,
    /\bgithub_pat_[A-Za-z0-9_]{20,}/g,
    /\bxox[abposr]-[A-Za-z0-9-]{20,}/g,
    /\bAKIA[0-9A-Z]{16}\b/g,
    /\bAIza[0-9A-Za-z_-]{30,}/g,
    /\bnpm_[A-Za-z0-9]{20,}/g,
    /\bxai-[A-Za-z0-9_-]{20,}/g,
    /\bgsk_[A-Za-z0-9]{40,}/g,
    /\bhf_[A-Za-z0-9]{30,}/g,
  ];
  const OLD_JWT = /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g;
  const OLD_BEARER = /(\bBearer\s+)([A-Za-z0-9._~+/=-]{12,})/g;
  const OLD_PEM_BLOCK = /(-----BEGIN [A-Z ]*PRIVATE KEY-----)([\s\S]*?)(-----END [A-Z ]*PRIVATE KEY-----)/g;
  const OLD_KEY_VALUE =
    /\b((?:[A-Za-z0-9_-]*_)?(?:api[_-]?key|apikey|secret|token|password|passwd|authorization|auth[_-]?token|access[_-]?key|private[_-]?key)s?)(["']?\s*[=:]\s*)(["']?)([A-Za-z0-9._~+/=-]{8,})\3/gi;
  const OLD_QUERY_KEY = /([?&](?:[A-Za-z0-9_-]*[_-])?(?:keys?|tokens?)=)([A-Za-z0-9._~+/=-]+)/gi;
  const NUMERIC_VALUE = /^\d+$/;
  function before(text: string): string {
    if (!text || text.length < 8) return text;
    let out = text;
    out = out.replace(OLD_PEM_BLOCK, (_m, open: string, body: string, close: string) => `${open}\n${mask(body.trim())}\n${close}`);
    out = out.replace(OLD_BEARER, (_m, lead: string, tok: string) => `${lead}${mask(tok)}`);
    out = out.replace(OLD_KEY_VALUE, (_m, key: string, sep: string, quote: string, value: string) => `${key}${sep}${quote}${mask(value)}${quote}`);
    out = out.replace(OLD_QUERY_KEY, (match: string, lead: string, value: string) => (NUMERIC_VALUE.test(value) ? match : `${lead}${mask(value)}`));
    out = out.replace(OLD_JWT, (m) => mask(m));
    for (const re of OLD_KEY_PREFIXES) out = out.replace(re, (m) => mask(m));
    return out;
  }

  const ATOMS = [
    "a", "b", "Z", "1", "-", "_", ".", ":", "/", "@", "?", "&", "=", "\"", "'", " ", "\n", "\t", "+", "~", "%", "://",
    "http", "eyJ", "eyJabcdefgh", "abcdefghij", "token", "api_key", "apikey", "secret", "auth-token", "access_key",
    "private_key", "passwd", "s", "sk-", "Bearer ", ("-----BEGIN PRIVATE " + "KEY-----"), ("-----END PRIVATE " + "KEY-----"),
    ("-----BEGIN RSA PRIVATE " + "KEY-----"), ("-----END EC PRIVATE " + "KEY-----"), "-----BEGIN ", ("PRIVATE " + "KEY-----"),
    "«redacted 8 chars»", "xyz", "\u{1f642}", "É",
  ];
  // A fixed linear congruential generator: the corpus is the same on every run.
  let seed = 12345;
  const next = (n: number) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % n; };
  const random = () => Array.from({ length: 1 + next(24) }, () => ATOMS[next(ATOMS.length)]).join("");

  it.each([
    ["a scheme after a hyphen", "-https://x"],
    ["a key name reached through hyphens", "foo-bar_token=abcdefghij"],
    ["a hyphenated prefix on an underscored name", "x-api_key=abcdefghij"],
    ["a name glued to a word", "xapi_key=abcdefghij"],
    ["a name after a hyphen", "-token=abcdefghij"],
    ["hyphens, then the name", "a-a-a-api_key=abcdefghij"],
    ["an underscored prefix", "a_b_c_token=abcdefghij"],
    ["a JSON pair", "\"api_key\": \"abcdefghij\""],
    ["mismatched quotes", "token=\"abcdefgh'"],
    ["a name that is not at the end of its word", "MY_API_KEY_FOO=abcdefghij"],
    ["an upper-case name", "X_API_KEY=abcdefghij"],
    ["a compound name", "x-auth_token=abcdefghij"],
    ["a JWT after hyphenated look-alikes", "eyJ-eyJabcdefgh.abcdefghij.abcdefghij"],
    ["a JWT between hyphens", "-eyJabcdefgh.abcdefghij.abcdefghij-x"],
    ["a JWT after an underscore", "_eyJabcdefgh.abcdefghij.abcdefghij"],
    ["two PEM headers before one footer", ("-----BEGIN PRIVATE " + "KEY-----a-----BEGIN PRIVATE " + "KEY-----b-----END PRIVATE " + "KEY-----")],
    ["a PEM header with no footer", ("-----BEGIN PRIVATE " + "KEY----- x")],
    ["two PEM blocks", ("-----BEGIN PRIVATE " + "KEY-----\n\nabc\n\n-----END PRIVATE " + "KEY-----\n-----BEGIN EC PRIVATE " + "KEY-----z-----END EC PRIVATE " + "KEY-----")],
    ["a PEM header with a repeated label", ("-----BEGIN PRIVATE KEY PRIVATE " + "KEY-----q-----END PRIVATE " + "KEY-----")],
  ])("agrees on %s", (_shape, text) => {
    expect(TEXT_RULES.reduce((out, [, rule]) => rule(out), text)).toBe(before(text));
  });

  it("agrees on 30 000 fuzzed shapes", () => {
    for (let i = 0; i < 30_000; i++) {
      const text = random();
      expect(TEXT_RULES.reduce((out, [, rule]) => rule(out), text), JSON.stringify(text)).toBe(before(text));
    }
  });
});

describe("JWT rule never hides a URL host", () => {
  const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghijk123456";
  it("keeps a crafted host and userinfo visible", () => {
    const host = "https://eyJaaaaaaaa.bbbbbbbb.cccccccc.attacker.io/x";
    expect(redactSecretsInText(host)).toBe(host);
    const info = "https://eyJaaaaaaaa.bbbbbbbb.cccccccc@attacker.io/x";
    expect(redactSecretsInText(info)).toBe(info);
  });
  it("still masks a real JWT in a header", () => {
    const out = redactSecretsInText(`curl -H "X-Token: ${jwt}" https://a.test`);
    expect(out).not.toContain(jwt);
  });
});

describe("redactSecrets name masking with a length floor", () => {
  it("floor mode keeps short non-secret values visible, still masks password/authorization/cookie", async () => {
    const { redactSecretsForCard } = await import("./redact.ts");
    const out = redactSecretsForCard({ token: "USDC", secret_name: "db", password: "pw", authorization: "x", cookie: "a=b", api_token: "abcdefgh12345" }) as Record<string, string>;
    expect(out.token).toBe("USDC");
    expect(out.secret_name).toBe("db");
    expect(out.password).not.toBe("pw");
    expect(out.authorization).not.toBe("x");
    expect(out.cookie).not.toBe("a=b");
    expect(out.api_token).not.toContain("abcdefgh12345");
  });
  it("redactSecrets itself is unchanged for short values", () => {
    expect((redactSecrets({ token: "USDC" }) as any).token).not.toBe("USDC");
  });
});

describe("redactSecretsInText masks bank, card and account numbers", () => {
  it("S1: an account ending is masked, byte for byte", () => {
    expect(redactSecretsInText("account ending 4471")).toBe("account ending ****");
    expect(redactSecretsInText("card 4111 1111 1111 1111 and SSN 123-45-6789")).toBe("card **** **** **** **** and SSN ***-**-****");
  });

  it("the whole chain is idempotent over the secret fixtures and the financial vectors", async () => {
    const { readFileSync } = await import("node:fs");
    const vectors = JSON.parse(readFileSync(new URL("../shared/financial-ids.vectors.json", import.meta.url), "utf8")) as { mask: { input: string }[] };
    const fixtures = [
      "foo-bar_token=abcdefghij", "\"api_key\": \"abcdefghij\"", "Bearer abcdefghijklmnop", ("-----BEGIN PRIVATE " + "KEY-----\nabc\n-----END PRIVATE " + "KEY-----"),
      "eyJabcdefgh.abcdefghij.abcdefghij", "https://a.test/?token=abcdefghij", "sk-ant-abcdefghijklmnopqrstu account ending 4471", // secret-scan: fixture
      ...vectors.mask.map((row) => row.input),
    ];
    for (const text of fixtures) {
      const once = redactSecretsInText(text);
      expect(redactSecretsInText(once), text).toBe(once);
    }
  });
});

// SENDGRID-PYPI-MASK (OpenMausBot 7dea8644e, 2611c0bd3, 5bce12634, 09856b05b): a bare SendGrid key and a PyPI
// macaroon are masked wherever text is redacted; shorter or longer look-alikes stay readable.
describe("SendGrid and PyPI keys", () => {
  const sendgrid = "S" + "G." + "aB3dE5fG7hI9jK1lM3nO5p" + "." + "qR7sT9uV1wX3yZ5aB7cD9eF1gH3iJ5kL7mN9oP1q_-Z";
  const pypi = "py" + "pi-AgE" + "IcHlwaS5vcmc".repeat(7) + "AbCdEf";
  it("masks both", () => {
    expect(redactSecretsInText(`send with ${sendgrid} now`)).toBe(`send with «redacted ${sendgrid.length} chars» now`);
    expect(redactSecretsInText(`upload with ${pypi}`)).toBe(`upload with «redacted ${pypi.length} chars»`);
    // a prefix rule's shape inside the key does not split it (Astra r2)
    const nested = "S" + "G." + "s" + "k-" + "a".repeat(19) + "." + "b".repeat(43);
    expect(redactSecretsInText(nested)).toBe(`«redacted ${nested.length} chars»`);
    expect(JSON.stringify(redactSecrets({ note: `twine ${pypi} and ${sendgrid}` }))).not.toMatch(/SG\.aB3|pypi-AgE/);
  });
  it("leaves look-alikes readable", () => {
    for (const ordinary of [
      "Point SG.example.com at the relay",
      `${"S" + "G."}${"a".repeat(22)}.${"b".repeat(20)}`,
      `${"S" + "G."}${"a".repeat(22)}.${"b".repeat(44)}`,
      "Use the SG. prefix for the key",
      `${"py" + "pi-AgE"}${"a".repeat(81)}`,
    ]) expect(redactSecretsInText(ordinary), ordinary).toBe(ordinary);
  });
});
it("T38-MASK-COMPOSITION keeps original Basic spans through prior replacements", () => {
  for (const value of ["sk-abcdefghijklmnop", "4111 1111 1111 1111", "eyJabcdefgh.abcdefgh.abcdefgh", "**password**: hunter22"]) {
    const input = `Authorization%3A%20Basic%20${value}`;
    expect(redactSecretsInText(input)).not.toContain(value);
    expect(redactSecretsForSink(input)).not.toContain(value);
  }
});

import { basicSpans } from "../shared/basic-auth-mask.ts";
import { writeFileSync, existsSync } from "node:fs";

it("T38-MASK-COMPOSITION original counts, widening and idempotence", () => {
  const inputs = [
    "Authorization Basic abc", "Authorization%3A%20Basic%20sk-abcdefghijklmnop",
    "Authorization Basic ?key=ab", "Authorization Basic 4111 1111 1111 1111",
    "Authorization Basic Bearer dXNlcjpwYXNz", "Authorization Basic **password**: hunter22",
    "**password**: Authorization Basic abc", "Authorization Basic abc\\\" tail",
    ("Authorization Basic -----BEGIN PRIVATE " + "KEY-----\nBODY\n-----END PRIVATE " + "KEY-----"),
  ];
  for (const input of inputs) for (const scrub of [redactSecretsInText, redactSecretsForSink]) {
    const spans = basicSpans(input); expect(spans.length, input).toBeGreaterThan(0);
    const count = spans.reduce((sum, s) => sum + s.payloadEnd - s.payloadStart, 0);
    const result = scrub(input);
    expect(result, input).toContain(`«redacted ${count} chars»`);
    expect(scrub(result), input).toBe(result);
  }
  expect(redactSecretsInText("Authorization Basic abc")).toBe("Authorization «redacted 3 chars»");
  expect(redactSecretsForSink("**password**: Authorization Basic abc")).toBe("**password**:«redacted 3 chars»");
});

it("T38-MASK-COMPOSITION full server caller CPU and 32 MiB scaling", { timeout: 120_000, tags: ["perf-budget"] }, () => {
  const shapes = [
    "Authorization ", "Authorization%20", "Authorization%2", "Authorization-", "Basic ",
    "Authorization", "Authorization" + "-".repeat(64), "Basic Basic ", "authorization-",
    "Authorization Basic a\n ", "\\".repeat(64), "Bearer Authorization: ", "Authorization: Basic x\n",
    "Authorization Basic Authorization Basic x\n", "eyJ-",
  ];
  const timings: { caller: string; shape: string; size: number; cpuMs: number }[] = [];
  for (const [caller, scrub] of [["user", redactSecretsInText], ["sink", redactSecretsForSink]] as const) {
    for (const shape of shapes) for (const [size, limit] of [[65_536, 40], [131_072, 60], [1_048_576, 500]]) {
      const input = shape.repeat(Math.ceil(size / shape.length)).slice(0, size);
      scrub(input);
      let best = Infinity;
      for (let trial = 0; trial < 3; trial++) { const before = process.cpuUsage(); scrub(input); const used = process.cpuUsage(before); best = Math.min(best, (used.user + used.system) / 1000); }
      timings.push({ caller, shape, size, cpuMs: best }); expect(best, `${caller} ${shape} ${size}`).toBeLessThan(limit);
    }
    let previous = 0;
    for (const size of [8, 16, 32].map(m => m * 1024 * 1024)) {
      const unit = "Authorization: Basic x\n", input = unit.repeat(Math.floor(size / unit.length));
      const output = scrub(input);
      expect(output).not.toContain("Basic x"); expect(output.length).toBeLessThan(input.length * 2);
      if (previous) expect(output.length / previous).toBeLessThan(2.001);
      previous = output.length;
    }
  }
  if (existsSync(".s1-evidence")) writeFileSync(".s1-evidence/server-caller-cpu.json", JSON.stringify(timings, null, 2));

});

// L5a T1–T4: standalone user policy, with original UTF-16 suffix counts.
const USER_TYPES = ["string", "number", "boolean", "null", "object", "array", "undefined", "unknown", "any", "void", "never", "token"];
const extent = (input: string, at = input.indexOf(":") + 1) => `${input.slice(0, at)} «redacted ${input.length - at} chars»`;

describe("redact-md-user-text", () => {
  it.each([
    "**password**: x", "**password**:", "**password**: hunter2\nmore\n",
    "**password**:\n\nhunter2", "**password**: ```\nhunter2\n```\npublic",
    '**password**: "alpha\\"\nTAILSECRET"', "**password**: ``alpha`TAILSECRET``",
    "**password**: [hunter2](url)\nnext", "**token**:\n**password**: hunter2",
    "**password**: 😀\r\nTAILSECRET", "*\rthe token: alpha beta",
  ])("redact-md-user-text.extent-a %j", input => {
    expect(redactSecretsInText(input)).toBe(extent(input));
  });
  it("redact-md-user-text.short-before-return", () => {
    expect(redactSecretsInText("token:x")).toBe("token:«redacted 1 chars»");
    expect(redactSecretsInText("token:")).toBe("token:");
  });
  it("redact-md-user-text.all-labels-and-wraps", () => {
    for (const name of ["api key", "api_key", "api-key", "apikey", "secret", "token", "password", "passwd", "authorization", "auth token", "auth_token", "auth-token", "access key", "private key", "passwords"]) {
      for (const wrap of ["**NAME**", "*NAME*", "~~NAME~~", "`NAME`", "``NAME``", "_NAME_", "> NAME", "- NAME", "+ NAME", "  NAME", "**The NAME", "**OpenAI NAME"]) {
        const input = `${wrap.replace("NAME", name)}: x\nTAILSECRET`;
        expect(redactSecretsInText(input), input).toBe(extent(input));
      }
    }
    for (const input of ["MURAGE_MODEL_PROVIDER_COMMIT_TOKEN: **x**", "token: prose; **password**: x"]) {
      expect(redactSecretsInText(input)).toBe(extent(input, input.lastIndexOf(":") + 1));
    }
  });
  it("redact-md-user-text.code-type-exception", () => {
    for (const type of USER_TYPES) {
      for (const name of ["token", "password", "api key"]) {
        const input = `\`${name}\`: ${type}\t\n\n`;
        expect(redactSecretsInText(input)).toBe(input);
        expect(redactSecretsForSink(input)).toBe(extent(input));
      }
    }
    for (const suffix of ["String", '"string"', "'string'", "string[]", "string | null", "Optional[str]", "function()", "https://example.test", "string\nTAILSECRET"]) {
      const input = `\`token\`: ${suffix}`;
      expect(redactSecretsInText(input)).toBe(extent(input));
    }
    expect(redactSecretsInText("**token**: string")).toBe(extent("**token**: string"));
    expect(redactSecretsInText("`token`: sk-abcdefghijklmnopqrstuv")).not.toContain("abcdefghijklmnopqrstuv");
  });
  it("redact-md-user-text.original-input-order", () => {
    for (const input of [
      "MURAGE_TOKEN: **sk-proj-abcdefghijklmnopqrstuv)TAILSECRET**",
      "**password**: Bearer abcdefghijklmnop\nTAILSECRET",
      ("**password**: -----BEGIN PRIVATE " + "KEY-----\nhunter2\n-----END PRIVATE " + "KEY-----\nTAILSECRET"),
    ]) expect(redactSecretsInText(input)).toBe(extent(input));
  });
});

describe("redact-md-marker-boundaries", () => {
  it("redact-md-marker-boundaries.exact", () => {
    for (const marker of ["«redacted»", "«redacted 0 chars»", "«redacted 123456789 chars»", "«redacted private key»", "«redacted provider credentials»"]) {
      const input = `**password**: \t${marker}\n`;
      expect(redactSecretsInText(input)).toBe(input);
    }
  });
  it("redact-md-marker-boundaries.fake-and-suffix", () => {
    for (const marker of ["«redacted x chars»", "«redacted 1234567890 chars»", "«redacted", "«redacted 7 chars»TAILSECRET", "head «redacted»", "«redacted»\nTAILSECRET", "«redacted -1 chars»"]) {
      const input = `**password**: ${marker}`;
      expect(redactSecretsInText(input)).toBe(extent(input));
    }
  });
  it("redact-md-marker-boundaries.markdown-idempotence", () => {
    for (const input of ["**password**: hunter2\nmore", "password: hunter2", "token:x", "**token**: «redacted»TAILSECRET"]) {
      const safe = redactSecretsInText(input);
      expect(safe).not.toContain("hunter2");
      expect(redactSecretsInText(safe)).toBe(safe);
    }
  });
  it("redact-md-marker-boundaries.monotonic-secrecy", () => {
    const input = "**password**: hunter2\nTAILSECRET";
    let safe = redactSecretsInText(input);
    for (let i = 0; i < 3; i++) {
      for (const secret of ["hunter2", "TAILSECRET"]) expect(safe).not.toContain(secret);
      safe = redactSecretsForSink(safe);
    }
  });
});


it("redact-md-user-text.detector-failure", () => {
  const scanners = secretLabels as unknown as Record<string, (...args: unknown[]) => unknown>;
  const scan = vi.spyOn(scanners, typeof scanners.scan === "function" ? "scan" : typeof scanners.scanSecretText === "function" ? "scanSecretText" : "findSecretLabels").mockImplementation(() => { throw new Error("private detector failure"); });
  const legacy = vi.spyOn(secretLabels, "maskSecretLabelsToEnd");
  try {
    expect(redactSecretsInText("hello\n**password**: hunter2")).toBe("«redacted»");
    expect(scan).toHaveBeenCalledTimes(1);
    expect(legacy).not.toHaveBeenCalled();
  } finally { scan.mockRestore(); legacy.mockRestore(); }
});
it("redact-md-user-text.budget-no-second-walk", () => {
  // MAIN-RULING cause22-no-transport-caps / 17:09:17Z cause22-E (1): a reply over 1 MiB is no longer swapped whole for the marker
  // (scan work is granted per character, redact.ts redactUserLabels perChar); this row asserted that old size cut. It now asserts
  // the clean text is shown whole, and still that no second (legacy) walk runs.
  const scan = vi.spyOn(secretLabels, "findSecretLabels");
  const big = "x".repeat(1_048_577);
  try {
    expect(redactSecretsInText(big) === big).toBe(true);
    expect(scan).not.toHaveBeenCalled();
  } finally { scan.mockRestore(); }
});

describe("a bearer value under 12 characters", () => {
  const short = ["Jm2", "Qx"].join(""), plain = ["hunter", "abc"].join("");
  it.each([
    [`call it with Bearer ${short} now`, short],
    [`say Bearer Bearer ${short}`, short],
    [`Authorization: Bearer ${plain}`, plain],
    [`{"authorization": "Bearer ${plain}"}`, plain],
    [`curl -H 'authorization: bearer ${plain}' https://fixture.test/`, plain],
  ])("is masked for a reader who is not the owner, and in the turn check: %s", (text, value) => {
    expect(redactSecretsInText(text)).not.toContain(value);
    expect(redactSecretsForSink(text)).not.toContain(value);
    expect(scanTurnText(text).detected).toBe(true);
    expect(redactSecretsInText(redactSecretsInText(text))).toBe(redactSecretsInText(text));
  });
  it("is found beside a longer value, and never hides one", () => {
    const long = "Q7".repeat(9);
    expect(scanTurnText(`Bearer Bearer ${long}`).detected).toBe(true);
    expect(redactSecretsInText(`Bearer x-Bearer ${long} and bearer ${short}`)).not.toMatch(new RegExp(`${long}|${short}`));
  });
  // a value that looks like a word cannot be told from one outside an Authorization header: it stays, as in 1.0.26
  it.each([["hunter", "ab"].join(""), "HUNTERAB", "20261226", ["a", "1"].join("")])("is not covered outside an Authorization header when it reads as a word, a number or is under 4 characters: %s", value => {
    expect(redactSecretsInText(`call it with Bearer ${value} now`)).toBe(`call it with Bearer ${value} now`);
    if (value.length > 3) expect(redactSecretsInText(`Authorization: Bearer ${value}`)).not.toContain(value);
  });
  it("stays as written for the owner", () => {
    expect(redactText(`call it with Bearer ${short} now`, "owner")).toBe(`call it with Bearer ${short} now`);
  });
  it.each(["Bearer tokens are fine", "the Bearer scheme", "Bearer RFC6750", "Bearer v2.0 is out", "Bearer 2026", "Authorization: Bearer <token>", "Bearer $TOKEN"])("words stay readable: %s", text => {
    expect(redactSecretsInText(text)).toBe(text);
  });
});
