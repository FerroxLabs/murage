import { registerBusyloopPayloadSite, fluxRouteFor } from "../../shared/flux-route.ts";
import { inspectFluxResponse } from "./flux-busyloop-readers.ts";
import { isTerminal } from "../../shared/flux-busyloop.ts";
// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Text-only reflection turn over a chat-completions socket (openai-chat,
// openai-compat), P2-AMENDMENT-v5.1.md A.3 and A.5: the request never carries
// a tools field, asks for a json-schema response where the endpoint supports
// it, sets max_tokens, counts the body and cancels it at the cap, and reports
// the isolation facts a socket can state (no tools, no files, finish_reason).
import { learningHttpTimeout, reportLearningInterruption } from "../memory/learning-pause.ts";
import { reportMemoryUsage, type MemoryUsageReport } from "../memory/extract.ts";
import { isMemorySendBusy } from "../memory/learning-send.ts";
import { MemorySendFenced, isMemorySendFenced } from "../memory/learning-send-fence.ts";
import { checkLocalServerUrl } from "../local-address-guard.ts";
import { checkFluxPageReply, fluxCallHeaders, fluxPageFor, isFluxUrl } from "../flux-memory-headers.ts";
import { providerDispatcher } from "../provider-dispatcher.ts";
import { schemaPromptInstruction } from "./headless-text-only.ts";
import {
  RUN_BOUND_MS, assertSupportedSchema, fluxUsageReport, httpIsolationReport, httpVerdict, isReadMoved, isReportedOverLimit,
  type TextOnlyTurnInput, type TextOnlyTurnResult, type Verdict,
} from "../memory/pip-transport.ts";
import { authorizeFluxDispatch } from "../flux-start-gate.ts";

export interface HttpTextOnlyOptions {
  /** Endpoint base; `/chat/completions` is appended. */
  baseUrl: string; apiKey: string;
  /** The driver's own body builder (provider ordering and the like); tools are stripped from its output. */
  buildBody: (model: string, messages: Array<{ role: "system" | "user"; content: string }>) => Record<string, unknown>;
  /** Send response_format json_schema (endpoints that support it). */
  jsonSchemaResponse?: boolean;
  /** Raw body cap; defaults to max(64 KB, 4 x maxOutputBytes) to leave room for the envelope. */
  maxBodyBytes?: number;
  fetchImpl?: typeof fetch;
  checkAccount?: () => void;
}

const TOOL_FIELDS = ["tools", "tool_choice", "functions", "function_call", "stream_options"];
const cancelled = () => Object.assign(new Error("cancelled"), { name: "cancelled" });
const settled = (verdict: Verdict, extra: Partial<TextOnlyTurnResult> = {}): TextOnlyTurnResult =>
  ({ text: "", isolation: httpIsolationReport({ finishReason: null, exited: true }), verdict, ...extra });

/** A schema-in-prompt reply may come back in one ```json fence. The enclosed text goes on as written (never re-serialised, so no
 *  value changes before the unchanged validator), and a reply over the byte cap goes on whole so the cap still refuses it. */
export function unwrapJsonFence(content: string, maxOutputBytes: number): string {
  if (Buffer.byteLength(content) > maxOutputBytes) return content;
  const fenced = /^```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n?```$/i.exec(content.trim());
  return fenced ? fenced[1] : content;
}

/** The exact JSON body a text-only call sends; exported so tests can assert it. */
export function textOnlyBody(o: HttpTextOnlyOptions, turn: TextOnlyTurnInput, model: string): Record<string, unknown> {
  // Flux answers 502/422 to response_format json_schema on every model, so a Flux endpoint (the Flux preset or a custom
  // endpoint pointed at it) gets the schema in the prompt instead; the host validator stays the gate.
  const toFlux = fluxRouteFor(o.baseUrl).routed;
  const user = toFlux ? `${turn.text}\n\n${schemaPromptInstruction(turn.outputSchema)}` : turn.text;
  const body: Record<string, unknown> = {
    ...o.buildBody(model, [{ role: "system", content: turn.system }, { role: "user", content: user }]),
    stream: false, max_tokens: turn.maxOutputTokens,
  };
  for (const field of TOOL_FIELDS) delete body[field];
  if (o.jsonSchemaResponse && !toFlux) body.response_format = { type: "json_schema", json_schema: { name: "pip_reflection", strict: true, schema: turn.outputSchema } };
  return body;
}

/** Use only the provider's own report when settling the learning ledger. */
const usageNumber = (v: unknown) => typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : undefined;
function readUsage(raw: string | undefined): NonNullable<TextOnlyTurnResult["usage"]> {
  try {
    const body = raw && registerBusyloopPayloadSite("read", JSON.parse(raw));
    return { inputTokens: usageNumber(body?.usage?.prompt_tokens), outputTokens: usageNumber(body?.usage?.completion_tokens) };
  } catch { return {}; }
}

export async function httpTextOnlyTurn(turn: TextOnlyTurnInput, o: HttpTextOnlyOptions): Promise<TextOnlyTurnResult> {
  assertSupportedSchema(turn.outputSchema);
  // No gate, no send (r6 section 0/4, no exemption): a turn without its call's gate is refused before any request and nothing leaves.
  const gate = turn.transport?.gate;
  if (!gate) throw new MemorySendFenced();
  if (turn.signal.aborted) throw cancelled();
  if (!o.apiKey) return settled({ state: "unsupported", reason: "auth" });
  const endpoint = `${o.baseUrl.replace(/\/+$/, "")}/chat/completions`;
  const deadlineAt = turn.transport?.deadlineAt ?? Date.now() + RUN_BOUND_MS;
  const bodyCap = o.maxBodyBytes ?? Math.max(65_536, turn.maxOutputBytes * 4);
  const signal = AbortSignal.any([turn.signal, AbortSignal.timeout(Math.min(learningHttpTimeout(new URL(endpoint), RUN_BOUND_MS), Math.max(1, deadlineAt - Date.now())))]);
  const request = JSON.stringify(textOnlyBody(o, turn, turn.model));
  const toFlux = fluxRouteFor(o.baseUrl).routed;
  const reportUsage = (usage: MemoryUsageReport) => reportMemoryUsage(toFlux ? fluxUsageReport(usage) : usage);
  const releasedBefore = gate.released;
  let response: Response;
  try {
    if (isFluxUrl(o.baseUrl)) await authorizeFluxDispatch(o.apiKey); // spend gate: before the last await (the gate below needs none after it)
    const reach = await checkLocalServerUrl(endpoint);
    if (!reach.ok) return settled({ state: "refused", reason: "transient", detail: `address-${reach.code}`, counted: false });
    // the last await is behind us: the request is checked and released under the write lock through the call's gate
    // (memory/learning-send.ts) and the fetch starts before COMMIT (r8 section 1, the aliased fetch)
    const fetcher = o.fetchImpl ?? fetch;
    const check = o.checkAccount;
    const transport = providerDispatcher(endpoint, check ? (_wire, write) => {
      check();
      return write();
    } : undefined);
    const init = {
      method: "POST", redirect: "error", signal,
      headers: { "content-type": "application/json", authorization: `Bearer ${o.apiKey}`, ...(isFluxUrl(o.baseUrl) ? fluxCallHeaders("pip-reflection", { model: turn.model, usage: { botId: turn.context?.botId } }) : {}) },
      body: request, dispatcher: transport,
    } as RequestInit;
    try {
      response = await gate.send(() => {
        check?.();
        return fetcher(fluxRouteFor(endpoint).requestUrl, init);
      });
    } finally { if (check) void transport.close().catch(() => {}); }
  } catch (error) {
    // a moved read is not a provider failure: it reaches the caller as itself, never as a transient refusal
    if (isReadMoved(error) || isMemorySendBusy(error) || isMemorySendFenced(error)) throw error;
    if (gate.released > releasedBefore) {
      reportLearningInterruption(gate);
      if (toFlux) reportUsage({ atReserve: true });
    }
    if (turn.signal.aborted) throw cancelled();
    return settled({ state: "refused", reason: "transient", detail: "request-failed", counted: false });
  }
  const fluxResponse = await inspectFluxResponse(response, toFlux, signal, true);
  if (toFlux && (!fluxResponse.decision || fluxResponse.decision.action === "PASS")) checkFluxPageReply(response, fluxPageFor(turn.model));
  if (turn.signal.aborted) {
    if (toFlux) reportUsage({ atReserve: true });
    await response.body?.cancel().catch(() => {});
    throw cancelled();
  }
  if ((response.status >= 500 && fluxResponse.decision?.action !== "STOP") ||
      (response.status === 200 && fluxResponse.decision?.reason === "unknownLimit")) reportLearningInterruption(gate);
  if (fluxResponse.decision && fluxResponse.decision.action !== "PASS") {
    const plan = fluxResponse.decision.reason === "planLocked";
    const usage = plan ? readUsage(fluxResponse.rawBody) : undefined;
    const billed = Boolean(usage?.inputTokens || usage?.outputTokens);
    if (plan && !billed) reportMemoryUsage({ prompt_tokens: 0, completion_tokens: 0 });
    else reportUsage({ prompt_tokens: usage?.inputTokens, completion_tokens: usage?.outputTokens });
    await response.body?.cancel().catch(() => {});
    return settled(isTerminal(fluxResponse.decision)
      ? {state:"unsupported", reason:plan ? "plan" : "auth", detail:fluxResponse.decision.reason}
      : {state:"refused", reason:"transient", detail:fluxResponse.decision.reason, counted:false}, {
      fluxDecision: fluxResponse.decision, ...(billed ? { usage } : plan ? { unbilledPlanRefusal: true } : {}),
    });
  }
  // Classification consumes a bounded structural projection. Keep the original
  // wire size for the output cap even when diagnostic strings were shortened.
  if (fluxResponse.rawBody !== undefined && response.body) response = new Response(fluxResponse.rawBody, {status:response.status, headers:{"content-length":String(fluxResponse.bytes)}});
  if (!response.ok || !response.body) {
    if (toFlux) reportUsage({});
    await response.body?.cancel().catch(() => {});
    return settled({ state: "refused", reason: "transient", detail: `http-${response.status}`, counted: false });
  }
  const declared = Number(response.headers.get("content-length"));
  // A paid reply settles before any refusal: what the provider reported, or (unreadable) the full reservation, counted as unmetered.
  if (Number.isFinite(declared) && declared > bodyCap) {
    reportUsage({ replyBytes: declared });
    await response.body.cancel().catch(() => {});
    return settled({ state: "refused", reason: "bad-output", detail: "over-byte-cap", counted: true });
  }
  const reader = response.body.getReader(), parts: Uint8Array[] = [];
  let bytes = 0, interrupted = false;
  const receivedBodyUsage = () => readUsage(Buffer.concat(parts).toString("utf8"));
  const receivedUsage = () => {
    const { inputTokens, outputTokens } = receivedBodyUsage();
    let outputBytes = bytes;
    try {
      const body = registerBusyloopPayloadSite("read", JSON.parse(Buffer.concat(parts).toString("utf8")));
      if (typeof body.choices?.[0]?.message?.content === "string") outputBytes = Buffer.byteLength(body.choices[0].message.content);
    } catch { /* partial body: account for received bytes */ }
    return { inputTokens, outputTokens: outputTokens ?? Math.ceil(outputBytes / 3.5) };
  };
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      bytes += chunk.value.byteLength;
      if (bytes > bodyCap) { await reader.cancel().catch(() => {}); return settled({ state: "refused", reason: "bad-output", detail: "over-byte-cap", counted: true }); }
      parts.push(chunk.value);
    }
  } catch {
    interrupted = true;
    reportLearningInterruption(gate);
    if (turn.signal.aborted) throw cancelled();
    return settled({ state: "refused", reason: "transient", detail: "body-failed", counted: false });
  } finally {
    reader.releaseLock?.();
    const usage = receivedBodyUsage();
    reportUsage({ prompt_tokens: usage.inputTokens, completion_tokens: usage.outputTokens, replyBytes: bytes, atReserve: interrupted && usage.inputTokens === undefined && usage.outputTokens === undefined });
  }

  let json: { choices?: Array<{ finish_reason?: unknown; message?: { content?: unknown; tool_calls?: unknown[] } }>; usage?: { prompt_tokens?: unknown; completion_tokens?: unknown } };
  try { json = registerBusyloopPayloadSite("read", JSON.parse(Buffer.concat(parts).toString("utf8"))); } catch { return settled({ state: "refused", reason: "bad-output", detail: "not-json", counted: true }); }
  const choice = json.choices?.length === 1 ? json.choices[0] : undefined;
  const content = typeof choice?.message?.content === "string" ? choice.message.content : null;
  const finishReason = typeof choice?.finish_reason === "string" ? choice.finish_reason : null;
  const usage = receivedUsage();
  const isolation = httpIsolationReport({ finishReason, exited: true });
  if (choice?.message?.tool_calls?.length) return { text: "", isolation, verdict: { state: "unsupported", reason: "tools", detail: "tool-call-in-response" }, usage };
  if (content === null) return { text: "", isolation, verdict: { state: "refused", reason: "bad-output", detail: "no-content", counted: true }, usage };
  // A schema-in-prompt reply may come back in one ```json fence; the object itself goes to the unchanged validator.
  const verdict = httpVerdict({ finishReason, content: toFlux ? unwrapJsonFence(content, turn.maxOutputBytes) : content, outputSchema: turn.outputSchema, maxOutputBytes: turn.maxOutputBytes, exited: true });
  if (verdict.state === "refused" && verdict.detail === "truncated") reportLearningInterruption(gate);
  return {
    text: verdict.state === "validated" ? JSON.stringify(verdict.structured) : "", isolation, verdict, usage,
    ...(isReportedOverLimit(usageNumber(json.usage?.completion_tokens), turn.maxOutputTokens) ? { reportedOverLimit: true } : {}),
  };
}
