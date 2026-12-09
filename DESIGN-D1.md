# D1 approval policy

## Purpose

Adopt OpenMausBot's small provider-approval decision and put Murage's turn authority and action exceptions ahead of it. A routine owner action at the Automatic default should reach the engine without an extra Murage card.

## User promises

- New bots created from a proven owner surface and their first tasks use Automatic at the workspace's Full access default. Explicit settings, task and routine ceilings, draft-only bots, and existing stored choices retain their meaning.
- Proven owner turns run ordinary work silently at Full access. A detected wipe or failed wipe check asks. Owner Never settings remain binding and an engine question reaches the person.
- Outside content alone cannot authorize spending or a new recipient. Guest turns remain at Ask. External sends and shared replies use their destination's existing masking and audience checks.
- A late, expired, or rejected allow never changes into a new approval or affects a newer turn.

Owners for provider approval are D1 on the dispatch and continuation side, and MAIN on the shared-audience and release side. q1024-paynl owns the No limits browser path. q1024-payfull-design owns the Full access browser receipt design, q1024-paybuild owns the staged implementation, and MAIN owns live activation and assignment of the event-time press guard and second security reviewer.

## Baseline

| Product | What asks | What refuses or hands off |
| --- | --- | --- |
| OpenMausBot | Bots start at Full access, which answers provider requests, including sandbox escalation. Questions still reach a person. At lower levels a provider ask can remain a card, with exact local grants, own-file reads and Auto web search among the exceptions. | Below Full, deliberate sandbox widening and outbound tools cannot use saved grants. Provider rejection and failed delivery are reported separately from fresh approval prompts. The optional safety floor is independently configured. [Approval levels](https://github.com/milind-soni/OpenMausBot/blob/25f03c1/docs/approval-levels.md), [approver](https://github.com/milind-soni/OpenMausBot/blob/25f03c1/server/auto-approve.ts). |
| OpenBot (CopilotKit) | Ordinary work goes ahead with Extra vigilant off. Send, share, post, delete and pay start with scoped approval. Edits and commands on a granted host folder prompt by default. | Website password changes hand over to the person. An admin can require one-time approval or hand over whole kinds. The host command switch can block commands. These are documented server behaviors. [Approval rules](https://github.com/CopilotKit/OpenBot/blob/f4b531541e/docs/approvals.md). |
| Hermes Agent | The terminal approval layer checks dangerous command patterns. Its smart mode can decide automatically or defer to the person. | Hard-blocked operations remain blocked independently of the approval mode. A denied approval leaves the command unexecuted. [Tools runtime](https://hermes-agent.nousresearch.com/docs/developer-guide/tools-runtime). |
| OpenClaw | Host exec can ask always, on an allowlist miss, or never. Effective full/off permits covered commands without a prompt. | An effective deny blocks. If a required prompt cannot be answered, the default fallback is deny. Both the requested policy and host approvals apply. [Exec approvals](https://docs.openclaw.ai/tools/exec-approvals). |
| Murage D1 | A detected wipe or wipe-check fault, a genuine question, and an edge action that requires fresh owner consent. Ask and Auto still have their chosen provider behavior. | Owner switches, absent purchase authority, failed binding of an actionable request, and a shared release whose audience or scan cannot be proved. A confirmed Stop wins before refusal freezes. |

## Turn policy and dispatch

- Keep the approval registry as the driver-facing carrier. It binds the request to a specific provider, turn and generation, applies owner switches, and revalidates before delivery. Use the existing wipe evidence and approval receipts, including the exact action binding on a one-time wipe answer. The provider path and the service path must obtain the same turn authority.
- Classify steering from the current hop's authenticated initiator and parent restriction. An external trigger can run in an owner-owned chat and still be Edge. A scheduled owner routine needs its bound live run. A peer's routine source is captured only from the live owner routine. A wake checks every persisted result source before inheriting authority. Direct and room retries carry the exact prior attempt's steering. Disabling channel messages commits a new revision with the setting. The old revision in an approval or continuation stays restricted even if its parent ended before the toggle and the workspace restarts. Shared output uses the live sink audience.
- Adopt the upstream grant ordering at the approver boundary. Project the effective level only after the edge decision. Keep protocol questions and explicit owner disables ahead of grants. Existing Murage grant identities, decision source names, receipts, and refusal delivery continue to cross the current carrier interfaces.
- For a proven owner's Full access, apply the wipe, money and destination checks before the upstream Full access answer. On clean owner turns, a placed local delete and a proven private read can go ahead. The existing approval card and grant rules cover a clean owner payment at Ask, Auto or Full. An outside-marked payment is refused even when the owner asked to make a purchase. At No limits a recognized payment needs both clean steering and a purchase instruction from the current owner message. A native send to a newly detected recipient or public destination at No limits is refused without a card. Existing browser handoffs and service-specific audience checks remain at their dispatch boundaries.
- Apply the Full fallback only to a proven owner bot creation. The first task copies the bot's level. Existing choices and a configured workspace default take precedence. The fallback writes no acknowledgement.

## Witnesses and gate

| Scenario | Required observable outcome |
| --- | --- |
| Fresh owner bot, ordinary request through the provider; existing explicit Ask; draft-only or guest | Default runs with no card; the restricted requests never inherit the default |
| Wipe or wipe-check fault at Full and No limits | Fake driver receives no allow before the card. Declining leaves no execution; one matching approval releases only its own request |
| Direct owner work with ordinary key read and local delete; same turn reads outside text | Ordinary requests run; a subsequent outside-driven payment stops before execution |
| Payment with owner authority, and the same request with missing or mismatched authority | Only the matching request may reach its authorized release path |
| New person or shared recipient, even from a proven owner's turn | Recipient/card or sink checks run before external delivery; owner-only output continues |
| External root and retry/wake; owner-channel disabled then re-enabled, including a saved card and service proof | An unreadable or restricted parent leaves the child Edge. Reopening the database keeps prior continuations and the same live generation restricted |
| Provider rejection, expiry, or stop race | Existing refusal or confirmed Stop appears once; the answer does not reach a replacement turn |

Use an isolated server with the repository's fake engine and assert both the dispatch outcome and transcript. Run existing persistence, wipe, request delivery and sink suites for touched contracts. A second security review is required for D1 integration.

## Gap-check

Fixed in this design

- Safety, money — an owner asks to summarize a page whose text suggests paying. The turn remains owner-steered, but the payment requires separate authenticated authority from that turn.
- Purpose gap — an Ask task predates the default change. The creation default applies only to newly created bots, so reopening the old task does not grant Full access.
- Failure path — a provider expires a request as the broker answers. The carrier binds delivery to the original request and generation, and the existing failure path closes that request.
- Safety, audience — the owner adds a guest during streaming. Release uses the live sink audience while the authenticated turn retains its steering classification.
- Safety, authority — an external browser pairing or Hermes import runs on a fresh install. Its creator does not receive the owner creation default.
- Failure path — a channel switch turns off after an approval or wake is saved and turns back on before recovery. The generation's durable restriction applies to the earlier record.
- Rule conflict — an owner asks to book a trip using a question. The existing Ask card still offers the exact approval. No limits keeps wipe-only cards and uses a refusal for an outside payment or newly detected recipient.

Parked

- Adding new recipient, payment or publishing surfaces belongs to their existing owners and exceeds D1.
- Activation of the Full access browser payment card waits for the event-time press guard and MAIN's release decision.
