# R1 redaction adoption

## PURPOSE

Use the OpenMausBot redaction core for Murage's credential detection and masking. Give each reader the redaction policy appropriate to its access.

## USER PROMISES

- In the owner's verified private direct chat, replace secret values in place. Preserve surrounding words and ordinary token, code and ID values. Always mask values labelled password, passphrase, PIN or secret.
- Shared rooms, channels, machine logs, browser output and replay keep their stricter protections. Storage, execution authority and approval bindings keep their existing contracts.

## Ownership

- R1 owns the shared rule registry, audience selection API and migration of Murage callers.
- The 1.0.24 owner-mask lane owns its boot witnesses and its release change. R1 carries those witnesses and the recorder's own-value rule in the shared implementation. MAIN owns seating the release change.
- MAIN owns assigning the independent security reviewer and integrating the branch. R1 owns evidence from the sink, fixture and performance checks.

## Implementation

Adopt OpenMausBot commit `70eb44c1a27cd124b5dced709f024507693dbdc4`. Keep the upstream attribution and Apache-2.0 notice. Use `shared/redact.ts` for the marker, text rules, audience choice and held-value hook. Put the provider table in the existing JavaScript provider module so the Electron diagnostic scanner can consume the same definitions. Keep the server structural redactor as a thin adapter, including its depth fallback and whole-entry array walk. Use `server/message-redaction.ts` as the store's message adapter, preserving the original display-unit check and approval fields. No migration, stored field or wire format changes.

| Caller | Responsibility |
| --- | --- |
| Owner projection and masked-value recorder | Prove the audience before using the owner policy. Share label grading and keep the value of an explicit mandatory label across turn items. Check held repeats separately from generated markers. Preserve a clean projection that differs from the provider's text, and apply mandatory labels to a verbatim projection. |
| Turn policy and stream release | Keep split-unit, revision, history, and work-budget checks. Use the common rules on original-coordinate spans before certifying a release. |
| Browser output | Keep URL decoding, DOM/attribute policy, financial and context-specific browser rules. Pass visible text and decoded credential checks to the common core. |
| Memory scrub pass | Keep SQLite sweep, byte-length check, hash repair and WAL finish. Call the common financial masking primitive for this compatibility pass. |
| Message, diagnostics, feedback and other sinks | Select their strict policy through the shared core. Tool failure previews use the shared credential-name rules on structured JSON before shortening the display text. |

## Shape and audience differences

| Shape or rule | Murage treatment |
| --- | --- |
| Vendor prefixes, including upstream desktop, Stripe, Cerebras, Meta, webhook and Bot API shapes | One table used by text and turn detection. Preserve whole-value matching and test the additional upstream shapes on real sinks. |
| SendGrid and PyPI folded values and scalar tails | Preserve the original turn scanner's folded spans and wider tail treatment. |
| AWS STS field values | Keep label-sensitive masking, including folded and percent-encoded material. |
| AWS access IDs, Notion and Perplexity | Keep the existing wrapped forms and floors alongside the upstream contiguous shapes in the same registry. |
| JWTs, Bearer, Basic and PEM | Keep linear scans, URL boundary handling, Basic prefix variants, and strict treatment of unfinished PEM. Keep the owner-facing armour and public text. |
| URL userinfo, credential flags and suffix assignments | Adopt upstream value rules. Keep short explicit credentials masked while applying the owner rule to ambiguous labels. |
| Query parameters | Preserve strict masking for named short key/token values and the numeric exception. |
| Plain, decorated and wrapped labels | Strict sinks keep their conservative regions. The owner pass preserves Markdown and adjacent prose using quotes, brackets, punctuation, and common sentence cues. An unquoted passphrase can include words that would otherwise suggest a sentence break. |
| Financial identifiers | Keep the existing masking primitive and decimal exception. The memory rewrite continues to use the byte-stable primitive directly. |
| Structured credentials | Keep workspace key/cookie names, entry metadata traversal and the fail-closed depth boundary from Murage. |

## Verification

Run the existing `redact-sink-boundaries` and `redact-sink-performance` witnesses through the manifest and historical sinks. Exercise owner live/read and boot behavior, shared stream carry, browser output, provider release parity, memory scrub, package imports, and CI tier inventory. Test each new provider rule independently on the booted owner turn, historical shared read, sink walk, original-offset turn scan and split stream. Run the witnesses on the release base and with each new rule removed. Prove both shared-read assertions fail when their reader's redaction is bypassed. Measure compact JSON in the owner pass on a quiet host. Drive a fresh isolated fixture through the conversation control surface and retain its receipts in the lane directory. Run gitleaks against the change, test it against synthetic fixtures and check private-string counts before push.

## GAP-CHECK

### Fixed

- **Rule conflict.** An owner reads an inline short ticket code surrounded by prose. The owner rule grades the value within its own label and the witness checks the complete sentence.
- **Safety/data.** A provider emits a wrapped key across tool fragments. Keep release certification on original coordinates and run the split-stream witnesses using the shared registry.
- **Failure path.** A partially persisted approval or old row is loaded after restart. Preserve the depth fallback, strict projection and execution bindings and exercise the existing historical witnesses.
- **Safety/data.** An upgrade rewrites a memory cell whose hash depends on the original bytes. Keep the byte-length guard and hash/WAL handling at the memory boundary.
- **Failure path.** An assistant prints compact JSON with thousands of ordinary IDs. Bound the work at each label to its value and check growth when the fixture quadruples.
- **Safety/data.** An engine reports a failed tool with a PIN stored as a JSON number. Scrub credential names and their values before deriving the error preview.
- **Rule conflict.** A reply with a short password is followed by an unrelated reply starting with “Short,” then a URL that repeats the password in a query value. Record mandatory values for the owner at original or newline-delimited item boundaries, and mask the reused query value in place.

### Parked

- None.
