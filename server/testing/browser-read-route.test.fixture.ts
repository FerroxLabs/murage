import { afterEach, expect, vi } from 'vitest';
import { privateTestDirectorySync } from './private-test-dir.ts';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { UnifiedBrowserController } from '../browser-control.ts';
import { type NativeBrowser } from '../browser-native-relay.ts';
import { removeTempDirSync } from './cleanup.ts';
export const source = 'café 😀 ' + 'x'.repeat(39988) + ' END';
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) removeTempDirSync(dir); });
export function browserReadTempDir(prefix: string) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

export function fixture(cdp = false, extraEnv: Record<string, string> = {}, pageText = source) {
  const dir = browserReadTempDir('webread-route-');
  const request = vi.fn(async (method: string, params?: Record<string, any>) => {
    if (method === 'tools/list') return { tools: [{ name: 'agent_browser_read' }] };
    const data = params?.name === 'agent_browser_get_url' ? { url: 'https://fixture.test/' }
      : params?.name === 'agent_browser_eval' ? { result: `<p>${pageText}</p>` }
      : { content: source.slice(0, 12000) + '[Content truncated' };
    return { structuredContent: { response: { success: true, data } } };
  });
  const native: NativeBrowser = { request, protected: async () => false, resetStream() {}, input() {}, command: async () => ({}), connect: async () => 'fixture', close: async () => {} };
  const controller = new UnifiedBrowserController({ stateFile: join(dir, 'state.json'), createNative: () => native, judgeDaemon: async () => 'gone' });
  controller.register('profile', { command: 'fixture', args: [], env: { ...extraEnv, ...(cdp ? { AGENT_BROWSER_CDP: 'http://127.0.0.1:9222' } : {}) } });
  const read = async (args: object, scope = 'bot:threadA', authority?: unknown) => (await (controller.dispatch as any)('profile', 'tools/call', { name: 'agent_browser_read', arguments: args }, () => true, { readScope: scope, ...(authority ? { authority } : {}) }))?.structuredContent;
  return { controller, request, read };
}
export const unfence = (value: string) => value.slice(value.indexOf('\n') + 1, value.lastIndexOf('\n'));
export function extensionPage(response: any) {
  const text = response.content.find((item: any) => item.type === 'text' && item.text.startsWith('{'))?.text;
  expect(text, JSON.stringify(response)).toBeDefined();
  return JSON.parse(text.slice(0, text.indexOf('\n')));
}
import { createContext, runInContext } from 'node:vm';

import { createBrowserExtensionService } from '../browser-extension-service.ts';
import { Store } from '../store.ts';
import { serviceDecisionFixture } from './service-decision-fixture.ts';
import { serviceOwnerNoLimits } from '../narrow-denials.ts';
import { BrowserExtensionApprovals } from '../browser-extension-approvals.ts';
import { randomUUID } from 'node:crypto';
import type { BrowserExtensionCommand, BrowserExtensionResponse, BrowserExtensionHello } from '../../shared/browser-extension-protocol.ts';
export async function extensionReadFixture(noLimits = false, never = false, origin: 'owner' | 'owner-channel' | 'routine' | 'other' = 'owner', mode: 'step' | 'task' = 'task', extra: Partial<Parameters<typeof createBrowserExtensionService>[0]> = {}, captureGate?: () => Promise<void>, pageText = source) {
  const { root, directory: dir } = privateTestDirectorySync(join(tmpdir(), 'webread-extension-'));
  dirs.push(root);
  const world = createContext({ document: { documentElement: { outerHTML: `<p>${pageText}</p>` } } });
  let captures = 0, nativeReads = 0;
  const engineCalls: string[] = [];
  const authority = { noLimits, origin, mode };
  const store = new Store(); const bot = store.createBot({}, { seedMessages: false });
  const actor = { botId: bot.id, threadId: bot.threadId, generation: randomUUID() };
  const claim = serviceDecisionFixture(store, actor,
    () => authority.noLimits ? 'unlimited' : authority.mode === 'step' ? 'ask' : 'auto',
    () => {
      if (authority.origin === 'other') return { k: 'other-human' };
      if (authority.origin === 'owner-channel') return { k: 'owner-channel-dm', channel: 'fixture' };
      return { k: 'owner-typed' };
    });
  const approvals = new BrowserExtensionApprovals({ store, broadcast() {}, authorityFor: () => claim });
  const approvedSets: string[][] = [];
  const state = { generation: 1, state: 'active', tabs: [{ tabId: 1, navigationEpoch: 1, origin: 'https://fixture.test', url: 'https://fixture.test/' }] };
  const broker = {
    drop: () => false,
    profiles: (): BrowserExtensionHello[] => [{ version: 1, type: 'hello', profileId: 'profile', browser: 'chromium', extensionVersion: 'fixture', capabilities: ['scoped_cdp', 'durable_stop', 'explicit_share', 'manual_pause', 'engine_cdp_v1', 'unexpected_input_pause', 'ordered_requests_v1'] }],
    async request(_profile: string, command: BrowserExtensionCommand): Promise<BrowserExtensionResponse> {
      let result: any = state;
      if (command.operation === 'bind') approvedSets.push([...(command.params as any).approvedOrigins]);
      if (command.operation === 'cdp') {
        const { method, params } = command.params as any; let value: any = {};
        if (method === 'Murage.getAllFrames') value = { frames: [{ frameId: 0, parentFrameId: -1, url: state.tabs[0].url }] };
        if (method === 'Page.getFrameTree') value = { frameTree: { frame: { id: 'frame', loaderId: 'fixture' } } };
        if (method === 'Page.createIsolatedWorld') value = { executionContextId: 1 };
        if (method === 'DOM.getDocument') value = { root: { nodeType: 9, children: [] } };
        if (method === 'Runtime.evaluate') {
          const expression = String(params.expression);
          if (expression.includes('document.documentElement.outerHTML')) { captures++; if (captureGate) await captureGate(); }
          value = { result: { value: expression.includes('__murageGuard()') ? false : runInContext(expression, world) } };
        }
        result = { result: value, ...state.tabs[0] };
      }
      return { version: 1, type: 'response', id: command.id, bindingId: command.bindingId, generation: command.generation, result: structuredClone(result) };
    },
  };
  const siteCards: string[] = [], actionCards: string[] = [];
  const service = await createBrowserExtensionService({ broker, workspaceId: 'fixture', stateFile: join(dir, 'extension.json'), readTurn: () => authority, authorityFor: () => claim, approvalMode: () => authority.mode,
    askSite: async (context, site, binding) => {
      if (serviceOwnerNoLimits(claim)) return await approvals.ask({ bot, threadId: bot.threadId, bindingId: context.bindingId, generation: context.generation, digest: binding.actionDigest, summary: 'Fixture site access', binding, kind: 'site', call: { tool: 'browser_site', input: { origin: site } } }) === 'allow' ? 'allow' : 'waiting';
      siteCards.push(site); return extra.askSite ? extra.askSite(context, site, binding) : 'waiting' as const;
    }, askAction: async (context, action, binding) => {
      if (serviceOwnerNoLimits(claim)) return await approvals.ask({ bot, threadId: bot.threadId, bindingId: context.bindingId, generation: context.generation, digest: action.digest, summary: 'Fixture browser action', binding, kind: 'action', call: { tool: action.name, input: action } }) === 'allow';
      actionCards.push('action'); return 'waiting' as const;
    },
    consumeApproval: extra.consumeApproval, siteSetting: extra.siteSetting,
    createEngine: engine => ({ resolveTarget: async () => ({ backendNodeId: 1, document: await engine.transport.selected() }), resolveTab: async () => engine.transport.selected(), event() {}, close: async () => {}, call: async name => { engineCalls.push(name); if (name === 'agent_browser_read') nativeReads++; return { content: [{ type: 'text', text: source.slice(0, 12000) + '[Content truncated' }] }; } }),
  } as Parameters<typeof createBrowserExtensionService>[0]);
  const binding = await service.ensureBinding({ botId: bot.id, threadId: bot.threadId, profileId: 'profile' });
  if (never) await service.setSiteAccess(binding.bindingId, 'https://fixture.test', 'never');
  return { service, binding, authority, approvedSets, stateFile: join(dir, 'extension.json'), engineCalls, captures: () => captures, nativeReads: () => nativeReads, siteCards, actionCards,
    read: (args: object) => service.dispatch(binding.bindingId, 'agent_browser_read', args, () => true) as Promise<any> };
}
