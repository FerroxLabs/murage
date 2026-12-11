// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// H4 (q1026-memint): the URL userinfo rule retried its scheme from every letter of a text, so a 36 MiB streamed tool-call argument
// (openai-chat-tools.test.ts 3e) paid about 32 extra passes in the driver's scrub and the grok turn ran past its event wait.
// The cost rows compare a letter run (with and without one URL) to a dot run of the same length through the driver's own scrub
// (scrubKnown, openai-chat-tools.ts); the parity row pins every audience's output and the turn scanner's spans (the edits the rule
// reports) for URL userinfo to what the global search gave.
import { describe, expect, it } from "vitest";
import { scrubKnown } from "./drivers/openai-chat-tools.ts";
import { redactEngineDiagnosticCredentials, redactOwnerZone, redactSecretsForSink, redactSecretsInText } from "./redact.ts";
import { scanTurnText } from "../shared/redact.ts";

const median = (run: () => void) => {
  run(); // warmup, never counted
  const samples = [0, 1, 2].map(() => { const start = performance.now(); run(); return performance.now() - start; }).sort((a, b) => a - b);
  return samples[1]!;
};
const SIZE = 8 * 1024 * 1024;
const args = (body: string) => `{"text":"${body}"}`;
const cost = (body: string) => median(() => { scrubKnown(args(body), []); });

describe("URL userinfo redaction cost (H4)", () => {
  it("H4-COST-LETTERS a long letter run costs what a dot run of the same length costs", () => {
    const dots = cost(".".repeat(SIZE)), letters = cost("y".repeat(SIZE));
    expect(letters / dots, `letters ${Math.round(letters)} ms, dots ${Math.round(dots)} ms`).toBeLessThan(2.5);
  }, 300_000);

  it("H4-COST-URL one URL in a long letter run costs what a dot run of the same length costs", () => {
    const url = " https://a.example/x";
    const dots = cost(".".repeat(SIZE)), letters = cost("y".repeat(SIZE - url.length) + url);
    expect(letters / dots, `letters+url ${Math.round(letters)} ms, dots ${Math.round(dots)} ms`).toBeLessThan(2.5);
  }, 300_000);

  it("H4-PARITY URL userinfo masks exactly as the global search did, for every audience", () => {
    const cases = [
      "ftp://ann:opensesame@files.example/a",
      "x".repeat(40) + "://u:abc12345@h.example",
      "a:b://u:pp@h.example",
      "two https://a:one1@h1.example and ssh://b:two2@h2.example end",
      "nested https://a:b://c:dd@h.example x",
      "no sep here user:pass@host",
      "https://a:«redacted 4 chars»@h.example",
      "https://host.example/path?q=1 http://u:v@w.example",
      "HTTPS://Up:Case99@H.EXAMPLE",
      "://u:p@h at start, then z://:q@h and q://u:@h",
      "y".repeat(100000) + "https://late:value77@h.example",
      "s3+ssh.v1-2://k:sss@h", "1abc://u:p@h", "mid-word abc123def://u:pp@h",
      "a" + "1".repeat(31) + "://u:pp@h.example", "Authorization: Basic dXNlcjpwYXNzd29yZA== and https://u:secretvalue9@h.example",
    ];
    const shown = (value: string) => value.length > 300 ? `${value.length}:${value.slice(-120)}` : value;
    const expected = [
      ["ftp://ann:«redacted 10 chars»@files.example/a", "ftp://ann:«redacted 10 chars»@files.example/a", "ftp://ann:«redacted 10 chars»@files.example/a", "ftp://ann:«redacted 10 chars»@files.example/a", "«redacted»files.example/a [{\"from\":0,\"to\":21}]"],
      ["xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx://u:«redacted 8 chars»@h.example", "xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx://u:«redacted 8 chars»@h.example", "xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx://u:«redacted 8 chars»@h.example", "xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx://u:«redacted 8 chars»@h.example", "xxxxxxxx«redacted»h.example [{\"from\":8,\"to\":54}]"],
      ["a:b://u:«redacted 2 chars»@h.example", "a:b://u:«redacted 2 chars»@h.example", "a:b://u:«redacted 2 chars»@h.example", "a:b://u:«redacted 2 chars»@h.example", "a:«redacted»h.example [{\"from\":2,\"to\":11}]"],
      ["two https://a:«redacted 4 chars»@h1.example and ssh://b:«redacted 4 chars»@h2.example end", "two https://a:«redacted 4 chars»@h1.example and ssh://b:«redacted 4 chars»@h2.example end", "two https://a:«redacted 4 chars»@h1.example and ssh://b:«redacted 4 chars»@h2.example end", "two https://a:«redacted 4 chars»@h1.example and ssh://b:«redacted 4 chars»@h2.example end", "two «redacted»h1.example and «redacted»h2.example end [{\"from\":4,\"to\":19},{\"from\":34,\"to\":47}]"],
      ["nested https://a:b://c:«redacted 2 chars»@h.example x", "nested https://a:b://c:«redacted 2 chars»@h.example x", "nested https://a:b://c:«redacted 2 chars»@h.example x", "nested https://a:b://c:«redacted 2 chars»@h.example x", "nested https://a:«redacted»h.example x [{\"from\":17,\"to\":26}]"],
      ["no sep here user:pass@host", "no sep here user:pass@host", "no sep here user:pass@host", "no sep here user:pass@host", "no sep here user:pass@host []"],
      ["https://a:«redacted 4 chars»@h.example", "https://a:«redacted 4 chars»@h.example", "https://a:«redacted 4 chars»@h.example", "https://a:«redacted 4 chars»@h.example", "https://a:«redacted 4 chars»@h.example []"],
      ["https://host.example/path?q=1 http://u:«redacted 1 chars»@w.example", "https://host.example/path?q=1 http://u:«redacted 1 chars»@w.example", "https://host.example/path?q=1 http://u:«redacted 1 chars»@w.example", "https://host.example/path?q=1 http://u:«redacted 1 chars»@w.example", "https://host.example/path?q=1 «redacted»w.example [{\"from\":30,\"to\":41}]"],
      ["HTTPS://Up:«redacted 6 chars»@H.EXAMPLE", "HTTPS://Up:«redacted 6 chars»@H.EXAMPLE", "HTTPS://Up:«redacted 6 chars»@H.EXAMPLE", "HTTPS://Up:«redacted 6 chars»@H.EXAMPLE", "«redacted»H.EXAMPLE [{\"from\":0,\"to\":18}]"],
      ["://u:p@h at start, then z://:q@h and q://u:@h", "://u:p@h at start, then z://:q@h and q://u:@h", "://u:p@h at start, then z://:q@h and q://u:@h", "://u:p@h at start, then z://:q@h and q://u:@h", "://u:p@h at start, then z://:q@h and q://u:@h []"],
      ["100041:yyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyhttps://late:«redacted 7 chars»@h.example", "100041:yyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyhttps://late:«redacted 7 chars»@h.example", "100041:yyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyhttps://late:«redacted 7 chars»@h.example", "100041:yyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyhttps://late:«redacted 7 chars»@h.example", "«redacted» []"],
      ["s3+ssh.v1-2://k:«redacted 3 chars»@h", "s3+ssh.v1-2://k:«redacted 3 chars»@h", "s3+ssh.v1-2://k:«redacted 3 chars»@h", "s3+ssh.v1-2://k:«redacted 3 chars»@h", "«redacted»h [{\"from\":0,\"to\":20}]"],
      ["1abc://u:«redacted 1 chars»@h", "1abc://u:«redacted 1 chars»@h", "1abc://u:«redacted 1 chars»@h", "1abc://u:«redacted 1 chars»@h", "1«redacted»h [{\"from\":1,\"to\":11}]"],
      ["mid-word abc123def://u:«redacted 2 chars»@h", "mid-word abc123def://u:«redacted 2 chars»@h", "mid-word abc123def://u:«redacted 2 chars»@h", "mid-word abc123def://u:«redacted 2 chars»@h", "mid-word «redacted»h [{\"from\":9,\"to\":26}]"],
      ["a1111111111111111111111111111111://u:«redacted 2 chars»@h.example", "a1111111111111111111111111111111://u:«redacted 2 chars»@h.example", "a1111111111111111111111111111111://u:«redacted 2 chars»@h.example", "a1111111111111111111111111111111://u:«redacted 2 chars»@h.example", "«redacted»h.example [{\"from\":0,\"to\":40}]"],
      ["Authorization: «redacted 57 chars»", "Authorization: «redacted 57 chars»", "Authorization: «redacted 57 chars»", "Authorization «redacted 57 chars»", "Authorization: «redacted» [{\"from\":15,\"to\":78}]"],
    ];
    const turn = (text: string) => { const scanned = scanTurnText(text); return `${shown(scanned.text)} ${JSON.stringify(scanned.spans)}`; };
    expect(cases.map((text) => [...[redactSecretsInText(text), redactSecretsForSink(text), redactOwnerZone(text), redactEngineDiagnosticCredentials(text)].map(shown), turn(text)])).toEqual(expected);
  });
});
