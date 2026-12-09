# C22: owner connector turns pass through to the engine (design, 1.0.25)

Owners: this design = lane q1025-c22 (design seat; build seat = OPEN NO-OWNER until MAIN seats it). Relay side
(`server/drivers/cli-mount-relay.ts`, rooms and outside audiences) = unchanged, owner = whoever owns the relay today (WARM W1 /
design-1022-grokwarm for ACP reuse, C1-C6). Own-mount capability lifetime (phase 2) = FABLE-DESIGN NEEDED, no owner yet.
Rulings = MAIN / Sean. Source rows: SIMPLIFY-AUDIT-1024 row 5; `_small/fd-deleteaudit-1025.md` section 7.3 row c22. Every
file:line is at v6b `210d955c29`.

**PURPOSE.** When the owner talks to their own bot and that turn uses the owner's own connectors, the engine gets the connector
servers directly, as peers do, so the turn starts on a warm engine instead of cold-starting the engine, a relay and every mount.

**USER PROMISES.**
- P1. The owner's connector turn starts as fast as a turn without connectors on the same engine (pooled, no cold start).
- P2. Rooms, outside audiences and every non-owner turn keep the relay exactly as today: nothing they can reach changes.
- P3. A connector that asks before every call still asks before every call.
- P4. Stop still stops everything the turn started, connector processes included.
- P5. No new owner test, flag, cache or layer (SIMPLE, NOT CLEVER). The owner fact is the one the pool already keys on.

## 1. What is there now (facts)

- `mountedTurn` (`cli-mount-relay.ts:262`) is true for any turn with any integration. ACP then never pools it
  (`acp/core.ts:7107` `!mounted`), builds relay shims for every server (`core.ts:3527`, `:3723`, relay at `:8279`) and logs
  `process=spawned reason=mounted-single-use` (`core.ts:7336`).
- For a connector (`integrations.custom`), the relay's write-time fence holds no memory lineage: its frames are issued with
  `refs: []` (`mcp-mounts.ts:168`). What the relay still does for it: a release-budget charge per reply, a revision check of the
  open turns, a socket ticket, and the stop quarantine of its child.
- The ask-before-every-call gate for a connector is not in the relay on ACP: the engine sends `session/request_permission` and
  core answers it in its server-request handler (`core.ts:5151-5340`); that path is the same with or without the relay. The
  `scope: "custom"` argument (`mcp-mounts.ts:63`) is read by Murage's own MCP extension (in-process relay, `chat-mcp-client.ts:444`,
  used by openai-chat and muse-code), not by ACP engines. Pi refuses a mounted turn outright (`pi.ts:897`).
- Under the relay a connector starts with an allowlisted environment, `chatMcpChildEnv(entry.env)` (`chat-mcp-client.ts:104-127`,
  called by the relay's spawn), and under the posix power block unless the turn is `hostPowerOwnerTurn`
  (`cli-mount-relay.ts:312-314`). An engine that starts a stdio server itself gives it the engine's own environment plus the
  entry's, and the engine's environment can hold the provider route key and Flux settings (`core.ts:3400` `applyProviderRoute`,
  `:3438` `applyFluxMemory`).
- `harnessEnv` on a connector (`custom-mcp-mounts.ts:9-13`, `:24`) is Murage's loopback URL and this turn's token: a per-turn
  capability, the same problem as own mounts below.
- The owner's prompt fence is already a no-op for the owner's own direct turn (`memory/send-fence.ts:43`, MAIN-RULING
  2026-11-27T02:36:43Z: a forget committed while the turn runs applies from the next turn).
- Murage's own mounts carry a per-dispatch capability: `MURAGE_COMMS_TOKEN: internalToken(botId, threadId, generation,
  "agents")` (`index.ts:4249`), `MURAGE_MEMORY_TOKEN: internalToken(..., "memory")` (`index.ts:7596`). A pooled engine would hold
  the previous turn's token, so own mounts cannot pass through without a token-lifetime change (phase 2).
- The ACP process contract does NOT hold `warmIdentity` (`core.ts:7119-7125`; `contracts.ts:508-511` is a doc comment only). The
  pool is looked up by thread (`:7185`), and with `MURAGE_ACP_CROSS_THREAD_SPARE=1` another thread adopts a parked process on the
  contract key alone (`:7194-7204`); audience is checked only for scoped Fuigo (`:7233`). The MCP spawn fingerprint is empty
  unless the engine sets `restartOnMcpChange` (`core.ts:2304-2305`; only cline and copilot), so for Fuigo a changed server set
  is re-applied by `session/load` on the same process (`:7612-7640`). Both gaps are closed by step 2 below.
- An idle pooled engine that sends a permission request is refused and closed (`core.ts:7100-7104` comment, the existing rule
  for unmounted pooled engines). That is the answer to the WARM W1 F8 late pair for the same owner.

## 2. Class sweep (every driver path that reaches "this turn is mounted")

`git grep -n -E 'mountedTurn\(|prepareCliMounts\(|CliMountRelay\.create\(' -- 'server/**/*.ts' ':!*.test.ts'`

| Site | Today | Phase 1 (this cut) |
|---|---|---|
| `acp/core.ts:3282` mounted, `:3527`/`:3723` prepare, `:7107` pool, `:8279` relay | every integration relayed, never pooled | CHANGED: owner connectors leave the relay set; a turn whose relay set is empty is unmounted |
| `claude.ts:5085` `mountedTurn(turn, !turn.draftOnly)`, relay `:5769`, prewarm `:4428`/`:7248` | every non-draft Claude turn is relayed (required=true), own S2 reuse path `:5191` | NOT IN PHASE 1: Claude relays all turns by design (required flag); its mounted reuse is S2's. Row for the build seat to re-check, no change |
| `codex.ts:772`, relay `:1400`, prewarm `:3402` | relayed, single use `:1344`/`:1800` | NOT IN PHASE 1: same split applies, second build row after ACP is GREEN |
| `antigravity.ts:603`/`:940` | relayed | NOT IN PHASE 1 (bound turns only) |
| `pi.ts:897` | a mounted turn is refused | NOT APPLICABLE: unchanged |
| `acp/core.ts:3284` mounted prewarm refused | a mounted turn is never prewarmed | CHANGED BY DECISION: a turn with any pass-through server is never prewarmed either (step 4) |
| `acp/core.ts:3285-3300` bot-wide wait on a stop-unconfirmed relay hold | waited for mounted turns | KEPT for owner-pass turns (step 4) |
| `acp/core.ts:8274-8278` reused engine + bound mounted turn refused | refuses | unchanged: an owner-pass turn with an empty relay set is not mounted |
| `claude.ts:5169` mounted + relay-hold wait | as `:5085` | NOT IN PHASE 1 (with the Claude row) |
| `chat-mcp-client.ts:444` in-process `RelayedMount` (openai-chat `:1308`, muse-code `:357`) | Murage runs the MCP client itself; no engine to pass to | NOT APPLICABLE: no engine-side server list |

## 3. The cut (phase 1, ACP, buildable in one seat)

One predicate, already the pool's key: `ownerPass = turn.warmIdentity?.audience === "owner" && turn.warmIdentity.decidedOwner === true`.
No new owner test (c15: this is not a seventh one; it is the pool identity that already decides reuse).

Pass-through applies only when ALL hold (fail closed: any doubt keeps the relay): `ownerPass`; `turn.hostPowerOwnerTurn ===
true` (the relay would also start it unwrapped, `cli-mount-relay.ts:312-314`, so the power block does not change); no provider
route (`!providerBinding`) and no Flux env applied to the engine (`:3400`, `:3438`); the engine is one that starts a stdio MCP
server with ONLY the env given in its entry (an `AcpSupport` fact set per engine only after witness C22-W5 proves it on that
engine; absent = relay); and the rest of the `:7107` pool predicate is true. Otherwise every server is relayed as today. The
engine fact is required because the engine's own environment also carries the owner's captured shell environment
(`engine-env.ts:186`, assembled for ACP at `core.ts:6895`), which the relay never gives a connector (`chat-mcp-client.ts:101`).
If no engine passes C22-W5, phase 1 has no eligible engine and the cut needs an isolating launch: FABLE-DESIGN NEEDED, nothing is
built around it.

1. In `acp/core.ts` where `mcpServers` is built (`:3521`, rebuild `:3718`): connector entries (provenance `custom`, from
   `integrations.custom`) with no `harnessEnv` go to the engine as their real `command/args` and `chatMcpChildEnv(entry.env)`, and
   are left out of `prepareCliMounts`. Everything else is relayed as today.
2. The process contract (`computeProcessContract`, `:7119-7125`) gets two terms, only when a pass-through server is present:
   the digest of the pass-through server list (command, args, env) and `warmIdentity` (botId, audience, decidedOwner). So a
   room or other-audience turn, on this thread or by cross-thread adoption, never takes that process, and a changed or removed
   connector gets a new process instead of a `session/load` re-apply.
3. `mounted` (`:3282`) becomes "the relay set is non-empty". An owner turn whose only mounts are pass-through connectors is
   unmounted, so `:7107` pools it with no edit to that line.
4. A turn with any pass-through server is never prewarmed (same rule as `:3284`), and still waits on the bot-wide relay hold
   (`:3285-3300`), so a held connector child from a stopped turn is gone before the engine starts its own copy.
5. The readiness gate (`mcp-readiness.ts`) waits only for relayed mounts. A pass-through connector that fails to start is
   reported by the engine like any engine-side MCP server; the turn runs (peers' behaviour, P1).
6. Tests that flip: none of W-FG1 / W-FLAG / W-FG2 (they use the own `agents` mount, which stays relayed). C22-W1 flips from
   `it.fails` to `it`.

Expected size: about -0 / +35 product lines in `acp/core.ts`. It does not delete relay code; the owner path through
`cli-mount-relay.ts` goes only with phase 2.

## 4. Phase 2 (not in this cut): FABLE-DESIGN NEEDED

Own mounts (memory, agents, connected apps, browser, computer) pass through for owner turns only once their capability is
scoped to the pooled process (bot, owner audience, process generation) and revoked when that process closes, instead of
`internalToken(botId, threadId, generation, ...)` per dispatch. Until then nearly every real owner turn still has memory on and
stays relayed, so P1 holds only for connector-only turns. This is the step that removes the owner path through the relay and
closes c21 / audit row 3; it needs the memory lanes (write-time fence on memory tool replies) and a Fable design.

## 5. Witness list

| Id | File:line | Entry point | Base v6b | After build |
|---|---|---|---|---|
| C22-W1 | `server/drivers/acp/c22-owner-connector-pool.test.ts:123` (after `:121` the connector really started; every row sets `hostPowerOwnerTurn: true`; the fake engine runs with `FAKE_ACP_MCP_CONNECT=1`, so after the build it starts the handed connector itself, `fake-acp-cli.ts:1111`) | `adapter.sendTurn` (`core.ts:3278` `sendTurnFenced`; real relay, fake ACP CLI), two owner turns with one connector | RED at `:123`: 2 spawns, both `mounted-single-use`; the ok row and `:121` passed (receipt: job dir `logs/base-w1d.log`) | GREEN: 1 spawn, connector started |
| C22-C1 | same file, `it.each` control | same, `audience: "non-owner"`, and `audience: "owner"` with `decidedOwner: false` (`index.ts:24793`) | GREEN (2 spawns, both relayed) | GREEN unchanged (P2) |
| W-FG1/W-FLAG/W-FG2 | `warm-acp-retire-1022.test.ts:150/161/120` | same, own `agents` mount | GREEN | GREEN unchanged (own mounts stay relayed) |
| to add at build | C22-W2 | an owner connector turn's Stop kills the connector child (engine tree) | n/a | GREEN; mutant: connector spawned detached -> RED |
| to add at build | C22-W4 | owner connector engine parked; a non-owner turn on another thread with `MURAGE_ACP_CROSS_THREAD_SPARE=1` spawns fresh; and an owner turn with a changed connector set spawns fresh | n/a | GREEN; mutant: step 2 terms dropped -> RED |
| to add at build | C22-W5 | two cases. (i) per engine, on the real engine binary, pass-through eligible: with a non-Flux secret exported in the engine's environment (as a captured shell variable) and a provider route and Flux env set, the pass-through connector's environment holds none of them and equals `chatMcpChildEnv(entry.env)`. (ii) relay fallback: an owner turn with a provider route, or with Flux env applied, keeps the connector on the relay (`mounted-single-use`) | n/a | GREEN; mutants: engine fact set on an engine that inherits / provider gate dropped -> RED |
| to add at build | C22-W3 | an idle pooled owner engine with a connector that sends `session/request_permission` between turns is refused and closed | n/a | GREEN; mutant: idle refusal off -> RED |

Mutants for the build seat (P3): REVERT (drop step 1: RED at C22-W1), NOOP (`ownerPass` always false: RED at C22-W1), DROP
(connector left out of both sets: the turn's engine has no connector, add an assertion that `session/new` lists it), and the
targeted `ownerPass` always true (RED at C22-C1).

## 6. GAP-CHECK (one adversarial pass, GAP-CHECK-BAR)

Fixed:
- (d) safety. Scenario: a connector carrying `harnessEnv` (Murage's loopback URL and this turn's token) passes through, and a
  pooled engine keeps a dead turn's capability. Fixed: only connectors with no `harnessEnv` pass through (step 1).
- (d) safety. Scenario: the owner runs a provider-routed turn with a third-party connector; the engine starts the connector with
  its own environment and the connector reads the model route key. Fixed: pass-through only with no provider route and no Flux
  env, and the entry env is `chatMcpChildEnv` (preamble, step 1); witness C22-W5.
- (d) safety. Scenario: the owner has a token exported in their shell; Murage captures the shell environment for the engine; the
  engine starts the pass-through connector with its own environment, so a third-party connector reads that token, which the relay
  never gave it. Fixed: pass-through only on an engine proven by C22-W5 to give a stdio server only its entry env (preamble).
- (d) safety. Scenario: with the cross-thread spare on, a room thread's turn adopts the owner's parked engine, whose session
  still has the owner's connector live. Fixed: step 2 puts the audience and the connector set in the process contract; C22-W4.
  C22-C1 holds the relay for non-owner and undecided-owner turns.
- (b) failure path. Scenario: the connector process hangs on start; today the readiness gate waits for it (`mcp-readiness.ts`) and the owner
  turn may refuse with a memory code (audit row 3). Fixed: step 3, the turn runs and the engine reports the server.
- (c) rule conflict. Scenario: the build seat lifts `!mounted` for ACP and collides with design-1022-grokwarm, which owns ACP
  reuse of mounted processes (C1-C6). Fixed: `:7107` is not edited; the turn is simply not mounted.
- (a) purpose gap. Scenario: a reader expects every owner turn to be warm after this cut; with memory on it is still relayed.
  Fixed: section 4 states it and names phase 2.

Parked (for Sean / MAIN):
- Claude, Codex and Antigravity rows: same split, one row each after ACP is GREEN (scope).
- Phase 2 own-mount capability lifetime: bigger than 20% of this page; FABLE-DESIGN NEEDED.
- A Murage notice when a pass-through connector fails to start: new surface; the engine already reports it.
