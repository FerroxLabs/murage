# Murage Remote Relay

The Worker accepts the Remote v1 WebSocket and HTTPS controls. It verifies members access tokens with ES256 and an uncached Auth user check. Each subject has a private SQLite Durable Object that routes opaque Noise frames between live endpoints. The object persists the logout generation, blocked session hashes, pairing counter, and alarm schedule. Its live socket attachments carry lease and presence state.

## Local verification

Use Node.js 22 on Linux x86-64. With the pinned workerd archive already in the local npm cache, run `npm ci --offline --ignore-scripts --no-audit --no-fund`. `npm test` runs deterministic Worker and DO contract checks with an in-process fake Auth service. `npm run test:workerd` exercises the Worker and SQLite DO with real WebSockets, hibernation, and a separate fake Auth service on the loopback test runtime. Both suites generate disposable ES256 signing keys in memory. Run inside a network namespace with only loopback enabled.

Workerd uses `localDisk` for SQLite. Its `inMemory` setting rejects SQLite operations even with `enableSql` set. The private DO WebSocket request uses GET with `Upgrade: websocket` and carries verified admission fields in a synthetic header. SQLite initialization and private upgrade failures return 503 and emit fixed console diagnostics. Keep request and raw error capture disabled.

The pinned workerd WebSocket exposes no `bufferedAmount`. The runtime's transport limit bounds outgoing queued bytes. The relay enforces separate inbound limits of 1 MiB and 1,024 binary frames per account per Unix second, and closes the sender when forwarding fails. The fixed automatic ping reply runs in the runtime outside the binary frame budget. Actual transport queue depth, deployed rate-limit behavior, live Auth, device interoperability and staging load require separate witnesses.

Rate limits charge the verified subject and session before checking blocks or calling Auth. Upgrades and renewals also charge a subject bucket after the live and eligibility checks. Session lists, Remove, Unpair all and both sign-outs use only the session limit, so a hostile live session cannot stop the owner from listing or removing it. Remove with a full block list (256) answers 409 `block_list_full`; clients offer Unpair all. Sign-in denies definitively only on HTTP 401 or 403 whose `code` or `error_code` string is `session_not_found`, `session_expired`, `user_not_found`, `bad_jwt` or `user_banned` (Supabase Auth answers these with 403); anything else is `retry`. Auth outage responses carry `Retry-After` and leave existing lease deadlines intact.

On first verified access, the relay creates a missing row with the current Unix time in milliseconds as its decimal u64 pairing counter. Unpair all commits the greater of the next counter and current time, then closes every host and phone socket with 4002. An exhausted counter returns 409 `counter_overflow`. Preserve relay storage across maintenance. If a stored record is lost and a computer keeps showing "reconnecting", press Unpair all once, after checking the clock is correct. Recreating a lost row restores neither blocked hashes nor a counter ahead of the current clock.

The base has no Worker or Durable Object. Its missing entry points fail these cases before any Auth traffic occurs.

| Local behavior | What the base lacks |
| --- | --- |
| Admission, destinations, and bearer lifetime | Credential transport and Origin checks, exact routes, clean private requests, and CORS |
| ES256 verification | Claims, pinned JWKS, rotation, and the live user check |
| Account isolation and caps | Subject namespaces, verified sender stamping, directional frame checks, and independent budgets |
| Refusal and reconnect | Sender-only close and endpoint-loss notices to peers |
| Pairing and removal | Durable counter, blocked hashes in host state, and current-counter readiness |
| Local and global sign-out | Scoped Auth operations, generation checks, and cutoff with durable block handling |
| Hibernation and leases | Socket attachments, auto-response, wake reconstruction, and alarms |

## Private handoff

Keep this folder in the private Murage development hub after review. The relay binds only its private account namespace and dedicated limits. `wrangler.toml` leaves the account, members project, issuer, and approved page origin as placeholders. Set the approved page origin once through the Wrangler build define. Fill the origin, issuer, audience, and public project key in `src/auth.ts` only after the isolated members witness passes. Use separate pins and a separate DO namespace for staging. Preserve account object IDs and durable state through runtime upgrades, class renames, and any namespace migration.

Staging requires the approved isolated project, two synthetic users, the installed phone app and real pager, and the 100-socket, ten-minute load witness. Record alarm activity, hibernation, retries, and Auth throttling against the reviewed operating estimate. The real-account Auth witness and separate production approvals remain release gates. Keep request, header, payload, and error capture disabled at ingress and in Worker logs and traces.
