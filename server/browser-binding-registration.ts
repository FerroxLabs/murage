import { browserCopy } from '../shared/browser-copy.ts';
import { TURN_BROWSER_WAIT_MS, type AgentBrowserSpec } from './browser-engine.ts';
import type { UnifiedBrowserController } from './browser-control.ts';
// A closing browser is waited for as long as a turn waits for the engine check, so a slow close is awaited and reused, not skipped.
const CLOSE_WAIT_MS = TURN_BROWSER_WAIT_MS, CLOSE_POLL_MS = 250;
/** A close or a daemon check may take longer than the turn waits; the wait ends at the deadline whatever they are doing. */
async function withinDeadline(work: Promise<unknown>, deadline: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try { await Promise.race([work, new Promise(resolve => { timer = setTimeout(resolve, Math.max(0, deadline - Date.now())); })]); }
  finally { clearTimeout(timer); }
}
type Binding = { key: string; spec: AgentBrowserSpec };
/** A remembered binding is reused only while its browser is not closing; a closing one goes back through registration, which waits for the close. */
export function reusableBinding<B extends { key: string }>(controller: UnifiedBrowserController, binding: B | undefined): B | undefined {
  const state = binding && controller.holdState(binding.key);
  return binding && !(state && (state.closing || state.forgetting)) ? binding : undefined;
}
/** Prepare happens in the binder. Publication is one synchronous gated step;
 * teardown waits and disposal never run while the session gate is held. */
export async function registerBrowserBinding<P extends { close(): Promise<void> }>(o: {
  controller: UnifiedBrowserController; botId: string; memo: string; key: string; spec: AgentBrowserSpec;
  fresh: () => boolean; bindings: Map<string, Binding>; proxies?: Map<string, P>; prepared?: P;
  publish?: () => void; closeWaitMs?: number;
}): Promise<Binding> {
  const binding: Binding = { key: o.key, spec: o.spec };
  try {
    // A browser that is closing is waited for (as long as a turn waits for the engine check) and then started again: the turn keeps its browser.
    const deadline = Date.now() + (o.closeWaitMs ?? CLOSE_WAIT_MS);
    for (let round = 0; ; round++) {
      await withinDeadline(o.controller.waitForTeardown(o.key), deadline);
      // A close that failed earlier (this process or the one before it) leaves the entry closing; a new turn re-judges its
      // daemon first and goes on when it is verifiably gone. Unconfirmed stays closing (the exclusion is never guessed away).
      if (o.controller.holdState(o.key)?.closeFailed) await withinDeadline(o.controller.recoverClosed(o.key), deadline);
      const published = await o.controller.sessionGate.run([o.key], token => {
        if (!o.fresh()) throw Object.assign(new Error(browserCopy("browser.server.browser-binding-registration.1")), { status: 409, code: 'revision_changed' });
        const state = o.controller.holdState(o.key);
        if (state?.closing || state?.forgetting) return false;
        const oldBinding = o.bindings.get(o.memo), oldProxy = o.proxies?.get(o.botId);
        let rollback: (() => void) | undefined;
        try {
          rollback = o.controller.registerLocked(token, o.key, o.spec, o.botId);
          if (o.prepared) o.proxies?.set(o.botId, o.prepared);
          o.bindings.set(o.memo, binding); o.publish?.(); return true;
        } catch (error) {
          if (o.bindings.get(o.memo) === binding) { if (oldBinding) o.bindings.set(o.memo, oldBinding); else o.bindings.delete(o.memo); }
          if (o.prepared && o.proxies?.get(o.botId) === o.prepared) { if (oldProxy) o.proxies.set(o.botId, oldProxy); else o.proxies.delete(o.botId); }
          rollback?.();
          throw error;
        }
      });
      if (published) return binding;
      // A refusal saved as deliberate is the owner's to clear, never waited out.
      if (Date.now() >= deadline || o.controller.holdState(o.key)?.refused) break;
      await new Promise(resolve => setTimeout(resolve, Math.min(CLOSE_POLL_MS, Math.max(0, deadline - Date.now()))));
    }
    throw Object.assign(new Error(browserCopy("browser.server.browser-binding-registration.2")), { status: 409, code: 'browser_closing' });
  } finally {
    if (o.prepared && o.proxies?.get(o.botId) !== o.prepared) await o.prepared.close().catch(() => {});
  }
}
