# N1 web_read (1.0.22 row 62): DESIGN r3.1, carrying the AGREED r3 onto dev/1022

OWNERS (each side of every contract):
- This addendum: design-1022-row62-webread. Ruling owner: MAIN. Scope owner: Sean.
- Base design: designs/WEBREAD-CARDFREE-1021-r3.md (fconv-N1-r3). Fable AGREE at e91db60e44 (fchk-N1-r3/FABLE-R3.txt, 0 Critical, 0 High, 7 Mediums carried). Astra AGREE in lane round 3 (fconv-N1-r3/ASTRA-R3.txt).
- Build side (mint, verdict, spend, guarded transport, chip): the N1 builder lane MAIN seats to continue feat/1021-N1 adb4e60c76 (last owner bld-N1-1021-b, dead; NEXT.md there).
- Settings side, `webReadEnabled()` and its config shape: on dev/1022 this is settings-truth (fix/settings-truth-1021 d6572a07a6, an ancestor of dev/1022). The competing sv10 shape (top-level `webRead.enabled`) is owned by the sv10 integration owner (dev/1021-sv10-int e4c2e52f8b). Which shape wins is MAIN's open QUESTION int-1022-sv10-webread (n4:4339). N1 only reads the switch.
- NO-OWNER: none in this row. (n4:4339 itself names an OPEN NO-OWNER for the dev/1022 settings-truth side if no seat is live. MAIN resolves that, not this row.)

Everything in r3 stands: PURPOSE, USER PROMISES P1-P9, §2 mechanism, §3 witnesses W1-W21 and mutants, §4 GAP-CHECK and its parked list, §6 state machine. This file only (1) states that the six r1 Fable Highs are closed, (2) re-anchors r3 on dev/1022 6d4b5932a8, (3) adds three small requirements that dev/1022 and the open sv10 question make necessary, and (4) hands the builder its continuation. There is no redesign.

## PURPOSE (unchanged from r3)
When the bot searches with Murage's own web_search and then opens one of the results that search returned, the page opens with no Ask card. Every other web_read keeps today's card.

## USER PROMISES (unchanged from r3)
P1-P9 as in r3. This addendum strengthens the delivery of P6 (Stop/Off cancels), P8 (Settings stay the truth) and the rollback rule. It adds no new promise.

## 1. The "Fable BLOCK 6 High" in RECON row 62 is the r1 review, and r3 closes all six
RECON row 62 and SCOPE-1022 row 62 still quote the first review, webread-rev-1021-wf1121/REVIEW.md on r1 fa4a4c6161. Since then r2 (0bbca71618) failed (Fable 1 High, Astra 10 High), and r3 replaced the claim-based design with result ids. Fable then returned AGREE at e91db60e44, and that review states all six r1 Highs closed. Closure map against r3 (§ = r3 section):

| r1 High | What broke | r3 mechanism | Witness / mutant (r3 §3) | Build status at adb4e60c76 |
|---|---|---|---|---|
| H1 Claude/Gemini can't deliver P1; the Claude canary contradicts G-P2 | P1 promised every engine | P1 is scoped to turns whose search is Murage web_search. Native-search reads keep the card (G-P2). C2 counts as valid only if the transcript shows Murage web_search; C3 checks that native search still shows the card | W1 (Codex leg), C1-C3 | C1-C3 not run (NEXT.md 7) |
| H2 Query URL laundered into "searched" | URL text match | Ids are minted by the server; nothing is authorised by URL text. Mint clause 5 matches canonical query hosts against result hosts (NFKC, dot variants, one percent-decode, WHATWG parse, suffix rule) | W17 / M17 | web-results.ts (mint), web-results.test.ts |
| H3 Env proxy breaks or misguards | Guarded Agent vs `NODE_USE_ENV_PROXY` | Mint clause 4 and spend need `!envProxyOn()` (provider-dispatcher.ts:23 exported); when the proxy is on, no ids are minted and today's card shows | W18 row "env proxy on" / its clause mutant | route `allowed:` index.ts:31462 (trial merge) |
| H4 No per-turn bound | Set membership never used up | Monotonic ledger: one fetch per result, 20 per turn, never refilled, no eviction, 200 mint cap | W5, W6 / M5, M6 | web-results.ts |
| H5 Refusal is a dead end | URL stayed eligible | Any refusal puts the URL in `closed` and returns fixed R1-R4 text naming the `url` path. The carded `url` read then works as today | W12 / M12 | web-results.ts, W3/W18 route rows still owed |
| H6 W6/W7 can't fail; no rebinding witness | Tests stubbed the transport | Real guard, real undici Agent and connector, real loopback listeners. Seams exist only as constructor arguments. Dial-log oracle; W8 rebinding oracle is 1 lookup, 1 connection on A, 0 on B | W7, W8, W9, W10, W21 / M7-M10 | web-read-guard.test.ts, 9/9 guard mutants killed (bld-N1-1021-b/guard-evidence.txt) |

So row 62 is no longer DESIGN-NEEDED: it is READY-TO-BUILD on r3, plus the three requirements in §3.

## 2. dev/1022 6d4b5932a8 re-anchor (checked on a trial merge of adb4e60c76 + dev/1022)
- The trial merge `git merge --no-ff dev/1022` onto adb4e60c76 (with rerere off) has exactly one text conflict, `ci/gate-tests.txt`. Keep both sides. The three N1 rows are web-read-guard.test.ts, web-results.test.ts and web-results-verdict.test.ts.
- The builder hold is cleared. `webReadEnabled()` is on dev/1022 (index.ts:1580 in the merge: `provider !== "off" && readEnabled !== false`), and its gates on `/api/internal/web-read` stand (dev/1022 index.ts:31414-31425). d6572a07a6 is an ancestor of dev/1022.
- The anchors the builder's code uses, at the merged index.ts lines: epoch setter :1583-1588; `ownerDirectRuns` :4877, deleted in `onReleased` :4897 and at rebuild :17205; recorded at :17213-17214; `result` branch of web-read :31444-31469, placed after `readingOff()`, so Search Off / page reading Off answers the same 409 as a `url` call (internal-response-fence.test.ts:669/:1023 unchanged); mint at :31510; chip :13637. Verdict: auto-approve.ts:1915 (web_search) and :1918 (`ownWebReadResultRunsUnasked`). Tool call: agents-proxy.ts:1188. Codex hook: codex-hook.ts:1111, unchanged as r3 requires.
- Live settings writes reach `cfg.webSearch` only through `Object.assign(cfg, loadConfig())`: dev/1022 index.ts:1885, :30388, :34275, :39475, and :39958 in PATCH /api/config :39940. No code writes a nested `cfg.webSearch.x =` after load (config.ts:793-796 runs inside loadConfig, before the setter exists). No code deletes, freezes or re-defines `cfg.webSearch`. So the r3 epoch rule holds on dev/1022 as built.
- N1 adds no persisted config key. The ledger and the epoch live only in server memory.

## 3. Additions for 1.0.22 (each closes a GAP-CHECK finding below)
A1. **Epoch covers every input of `webReadEnabled()` (P6, P8).** The page-reading epoch must bump whenever any config section that `webReadEnabled()` reads changes its value, not only `webSearch`. Build rule: derive the setter list from the sections the helper reads. Today that is `["webSearch"]`. If MAIN rules int-1022-sv10-webread option (A), it becomes `["webSearch", "webRead"]`. Whoever merges the winning shape onto the N1 branch updates the list in the same commit. `webReadEnabled()` stays the one switch helper the route, mint clause 3 and spend read. If sv10's `admitTool(cfg, bot, "web_read", input)` wins, the `result` branch sits after it on the route, so a `result` call gets the same refusal status and text as a `url` call.
- Witness W14b (extends r3 W14 to the real write path): on a booted server, a card-free read is stalled mid-body. The owner turns page reading Off, then On again within 20 ms, **through PATCH /api/config** (index.ts:39940), never by assigning cfg in the test. The route still answers with the refusal, state is `refused`, and no document is saved. Run it once per section in the setter list (one row each; if (A) is ruled, a second row toggles `webRead.enabled`).
- Mutant M14c: remove one section from the setter list. Its W14b row must go RED at the document-returned assertion.

A2. **Rollback-safe (house rule, v1.0.20 strict `webSearch` section).** A card-free read, a mint, a refusal and a page-reading toggle write no new key into config.json. Witness W22: after W1's flow and W14b, the config.json on disk parses under the v1.0.20 config schema (the strict webSearch object: keys from the release tag's `server/config.ts`), and its key set equals the key set from before the flow. Mutant M22: the epoch is persisted as `webSearch.readEpoch`, and W22 goes RED.

A3. **Real entry points (PROCFIX P2) for the four witnesses still owed, as NEXT.md 1-4 already lists them.** W1 runs through the fake Codex app-server, both `decide` and `deliverRequest` (server/decision/implementation.ts), at Ask and at Auto, on a clean install that never accepted the No limits terms. W2a runs real `decide` + `deliverRequest` + 3× `refresh`, with the ledger deep-equal. W3 and W18 run on a booted server (launchVerificationServer, as server/web-read-api.test.ts does). Module-level verdict tests stay as extra coverage; they are not the witness. CHECKLIST.md gets a column for each witness's entry point (file:line).

## 4. Builder continuation (from adb4e60c76; same branch feat/1021-N1, ff-only, or a fix/1022-N1 branch starting at it)
1. Merge dev/1022 (INT-TIP.txt = dev/1022) with `-c rerere.enabled=false` and resolve the gate-tests.txt conflict (§2).
2. Rerun the paired shard run against **dev/1022 tip**, both halves, detached via it-remote. bld-N1-1021-b's base half never ran, and the lane half has 277 failures in 156 files (fence-pending-turn-api 78, learning-send-boundary 75, internal-response-fence 38, comms 28, ...). Treat each failure as lane-caused until the same failure shows on the tip run. Suspects first: `bodyReleased` in consuming-turn-response.ts, and the `configurable:false` property on cfg in any test that rebuilds or spies on cfg.
3. W1, W2a, W3, W18 (A3), W14b + M14c (A1), W22 + M22 (A2), M19d, plus base-RED receipts on d6572a07a6+dev/1022 (P4) and REVERT/NOOP/DROP rows (P3) in receipts.tsv and mutants.tsv.
4. Fable's seven carried Mediums (fchk-N1-r3/FABLE-R3.txt; DECISIONS.md in bld-N1-1021-b records which are applied).
5. Canaries C1-C3. C1 fails if Codex passes `url` instead of `result`: report that to MAIN, never rerun it until it passes. Windows via _small/WINRUN-REQ, macOS via MAIN.
6. The gate in THRUST-RULES §5, an Opus self-review using the REVIEWER TEST AUDIT text, then PUSHED.

## 5. GAP-CHECK (one adversarial pass on r3 as it lands on dev/1022)
Fixed:
- F1 (b failure path; c, Settings truth): MAIN rules sv10 shape (A). The owner turns "Read web pages" Off on the Tools page while a card-free read's body is stalled, then turns it back On within 100 ms. The write changes `cfg.webRead`, not `cfg.webSearch`, so the epoch never bumps. The 100 ms watcher and the pre-reply check both see reading On, and the page fetched across the Off is returned. That breaks P6. Fixed by A1 (setter list = the helper's inputs, W14b/M14c per section).
- F2 (c, rollback rule): a builder persists the epoch or a ledger hint under `webSearch` "so it survives a restart". The owner rolls back to v1.0.20, whose strict webSearch section rejects the unknown key, and the whole config fails to load. Fixed by A2 (no persisted key, W22/M22).
- F3 (c, PROCFIX P2 / TEST-EVIDENCE High): r3 W14 can be satisfied by a test that assigns `cfg.webSearch` directly. That passes even if the real PATCH /api/config path never reached the setter, for example after a later change to an in-place nested write. Fixed by A1 (W14b goes through PATCH /api/config) and A3.

Parked (for Sean / MAIN, one line each):
- Which settings shape wins (sv10 top-level `webRead` vs dev/1022 nested `readEnabled`) is MAIN's open QUESTION int-1022-sv10-webread (n4:4339). N1 works with either through A1.
- The 277 lane-side paired failures are build evidence, not design. They are builder step 2.
- All of r3's G-P1 to G-P11 and RP1-RP3 still stand unchanged, G-P10 included (the model must pass `result`, which C1 measures).

Rejected:
- Reopening URL-based eligibility so that a model passing `url` also skips the card. Two reviewers rejected it in r2 (Fable 1, Astra 1/5). That is a scope question (G-P10), not a 1.0.22 gap.

## 6. CHANGES (r3 e91db60e44 → r3.1)
| Item | Change | Where | Witness / mutant |
|---|---|---|---|
| RECON row 62 "Fable BLOCK 6 High" | Shown closed by r3; closure map with build status | §1 | r3 W5-W12, W17, W18, C1-C3 |
| Base dev/1021 068a595c9a → dev/1022 6d4b5932a8 | Re-anchored; hold on `webReadEnabled()` cleared; trial merge has 1 text conflict | §2 | none |
| F1 sv10 shape vs epoch | Epoch setter list = every section `webReadEnabled()` reads | §3 A1 | W14b / M14c |
| F2 rollback | No persisted N1 key | §3 A2 | W22 / M22 |
| F3 real path | W14b through PATCH /api/config; W1/W2a/W3/W18 entry points named | §3 A3 | W1, W2a, W3, W18, W14b |
