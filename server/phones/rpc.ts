import { serviceNoLimits } from '../service-no-limits.ts';
// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The phone tool call (S13, design 4.1): the one function a phone-jobs MCP call reaches. It decides, in a fixed order and failing closed,
// whether this call may open a job on the owner's phone. Nothing here trusts the model: authority is re-checked at call time against the
// live PhoneAuthorities, the grant and the phone's own report are re-read, and the arguments are validated before a job exists.
import type { InternalCapability } from "../internal-capabilities.ts";
import type { MessageOrigin } from "../store.ts";
import { PHONE_ACTIONS, PHONE_TOOL_NAMES, actionArgsSchema, type PhoneToolName } from "../../shared/phone-jobs-contract.ts";
import { locationPrecision, phoneTools, type PhoneApps } from "../../shared/phone-apps.ts";
import { PHONE_COPY } from "../../shared/phone-copy.ts";
import type { PhoneAuthorities } from "./authority.ts";
import type { PhoneRpcCopy } from "./copy.ts";
import type { FailCode, PhoneJobs } from "./jobs.ts";
import type { PhoneRegistration, PhoneRegistry } from "./registry.ts";

export type RpcRefusal = "refused" | "invalid_args";

export type { PhoneRpcCopy };

export interface PhoneRpcIdentity {
  botName: string;
  workspace: string;
  provider: { id: string; name: string };
}

export interface PhoneRpcDeps {
  authorities: PhoneAuthorities;
  dispatchFacts(generation: string): { automationSource?: unknown; origin?: MessageOrigin } | null;
  grant(botId: string): PhoneApps;
  registry: PhoneRegistry;
  jobs: PhoneJobs;
  markThread(threadId: string): void;
  /** The chat is the owner's own private chat with this bot, read now (index.ts ownerPhoneThread). An error or an unknown is false. */
  privateChat(botId: string, threadId: string): boolean;
  /** Posts one visible line to the owner in that chat: nobody answered on the phone in time. */
  ownerLine(threadId: string, text: string): void;
  /** q1026-askphone: the phone whose message started this generation's turn; undefined for a turn started at the desktop. */
  askingDevice?(generation: string): string | null | undefined;
  copy: PhoneRpcCopy;
  /** Bot name, workspace name and the AI company for the phone's card. Null when they cannot be named: the call is refused. */
  identity(botId: string, threadId: string): PhoneRpcIdentity | null;
}

export type PhoneRpcResult = { ok: true; text: string } | { ok: false; code: RpcRefusal | FailCode; text: string };


function isTool(name: unknown): name is PhoneToolName {
  return typeof name === "string" && (PHONE_TOOL_NAMES as readonly string[]).includes(name);
}

/** The phone a tool would run on, or null: the registry's pick for the tool's capability, if that phone's report and the grant allow the tool.
 *  q1026-askphone: a turn started from a phone (askingDevice) runs its phone tools on that phone only, never on another paired one;
 *  null is a turn whose asker cannot be known: no phone at all. */
export function phoneForTool(grant: PhoneApps, registry: PhoneRegistry, tool: PhoneToolName, noLimits = false, askingDevice?: string | null): PhoneRegistration | null {
  const reg = registry.chooseFor(PHONE_ACTIONS[tool].capability, askingDevice ?? undefined);
  if (reg === null || (askingDevice !== undefined && reg.deviceId !== askingDevice)) return null;
  return phoneTools(noLimits ? unrestrictedPhoneGrant : grant, reg.capabilities).includes(tool) ? reg : null;
}

/** Available device tools in catalog order. No limits ignores saved grants and retains the device report. */
export function offeredPhoneTools(grant: PhoneApps, registry: PhoneRegistry, noLimits = false, askingDevice?: string | null): PhoneToolName[] {
  return PHONE_TOOL_NAMES.filter((tool) => phoneForTool(grant, registry, tool, noLimits, askingDevice) !== null);
}

export const unrestrictedPhoneGrant: PhoneApps = { calendar: "change", reminders: "change", contacts: "read", location: "precise", alarms: "set", messages: "compose", calls: "dial" };

const refuse = (copy: PhoneRpcCopy, code: RpcRefusal, log?: (code: string) => void): PhoneRpcResult => {
  log?.(code);
  return { ok: false, code, text: code === "invalid_args" ? copy.invalidArgs : copy.refused };
};

export async function phoneRpc(claim: InternalCapability, call: { tool: PhoneToolName; args: unknown }, deps: PhoneRpcDeps): Promise<PhoneRpcResult> {
  const { copy } = deps;
  // A refused call logs the code only: never the arguments, never a phone's answer.
  const no = (code: RpcRefusal): PhoneRpcResult => refuse(copy, code, (c) => console.warn(`[phone] call refused: ${c}`));
  try {
    // 1. the authority is live for this very generation, on this thread and this bot
    const authority = deps.authorities.live(claim.generation);
    if (authority === null || authority.generation !== claim.generation || authority.threadId !== claim.threadId || authority.botId !== claim.botId) return no("refused");
    const privateNow = (): boolean => { try { return deps.privateChat(claim.botId, claim.threadId) === true; } catch { return false; } };
    if (!privateNow()) return no("refused");
    // 2. Lower levels require a direct owner dispatch; No limits uses the authenticated live turn policy.
    const noLimits = serviceNoLimits(claim.generation, claim.threadId, claim.botId);
    const facts = deps.dispatchFacts(claim.generation);
    if (!noLimits && (facts === null || (facts.automationSource !== undefined && facts.automationSource !== null))) return no("refused");
    if (!noLimits && facts?.origin !== "desktop" && facts?.origin !== "companion") return no("refused");
    // 3. The phone must report the capability. Saved granular grants apply below No limits.
    if (!isTool(call.tool)) return no("refused");
    const grant = noLimits ? unrestrictedPhoneGrant : deps.grant(claim.botId);
    const phone = phoneForTool(grant, deps.registry, call.tool, noLimits, deps.askingDevice?.(claim.generation));
    if (phone === null) return noLimits
      ? { ok: false, code: "unsupported", text: "That phone capability is off or unavailable. Enable it in Murage on your phone or in your phone's app permissions." }
      : no("refused");
    // 4. the arguments parse, and a location ask is no more precise than the grant and the report allow
    const action = PHONE_ACTIONS[call.tool];
    const parsed = actionArgsSchema[action.action].safeParse(call.args);
    if (!parsed.success) return no("invalid_args");
    if (call.tool === "phone_location_get") {
      const allowed = locationPrecision(grant, phone.capabilities);
      const asked = (parsed.data as { precision: "approximate" | "precise" }).precision;
      if (allowed === null || (asked === "precise" && allowed !== "precise")) return noLimits
        ? { ok: false, code: "unsupported", text: "Precise location is off on your phone. Enable it in your phone's app permissions." }
        : no("refused");
    }
    const identity = deps.identity(claim.botId, claim.threadId);
    if (identity === null) return no("refused");
    // 5. the thread is marked before the job, so even a job that fails marks it (design 4.6, whatever the job's outcome)
    deps.markThread(claim.threadId);
    // authority is re-read once more right at the request: nothing between step 1 and here awaits, but this keeps the check next to the act
    if (deps.authorities.live(claim.generation) === null || !privateNow()) return no("refused");
    const { outcome } = deps.jobs.request({
      authority, deviceId: phone.deviceId, capability: action.capability, action: action.action, args: parsed.data, say: (PHONE_COPY.say as Record<string, string>)[action.action] ?? PHONE_COPY.sayFallback,
      provider: identity.provider, phoneName: phone.name, botName: identity.botName, workspace: identity.workspace,
    });
    const done = await outcome;
    // What the phone sent goes to this very turn, in a chat that is still private, or to nobody: the bot then hears it may have run.
    if (done.kind === "done" && (deps.authorities.live(claim.generation) !== authority || !privateNow())) return { ok: false, code: "timeout", text: PHONE_COPY.mayHaveRun };
    if ((done.kind === "did_not_run" || done.kind === "may_have_run") && done.reason === "timeout" && privateNow()) {
      try { deps.ownerLine(claim.threadId, done.kind === "did_not_run" ? PHONE_COPY.ownerNoAnswer : PHONE_COPY.ownerNoReport); } catch { /* the line is a courtesy; the bot still hears the outcome */ }
    }
    switch (done.kind) {
      // the phone name is appended last (plan 4.4)
      case "done": {
        const clock = phone.platform === "android" && (action.action === "alarms.timer" || action.action === "alarms.set")
          && (done.result as { outcome?: string } | null)?.outcome === "clock_app_opened";
        return { ok: true, text: JSON.stringify({ result: done.result, ...(clock ? { note: PHONE_COPY.clockOpened } : {}), phone: done.phoneName }) };
      }
      case "declined": return { ok: false, code: "declined", text: "The owner tapped Not now. Nothing was started. There is no prompt to answer. Do not try again unless the owner asks." };
      case "did_not_run": return { ok: false, code: "denied", text: done.line };
      case "may_have_run": return { ok: false, code: "timeout", text: done.line };
    }
  } catch {
    // fail closed: anything unexpected is a plain refusal, with no detail
    return no("refused");
  }
}
