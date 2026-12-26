import { expect, it } from 'vitest';
import { fixture as decisionFixture } from './decision/fixture.ts';
import { BrowserExtensionEngine } from './browser-extension-engine.ts';

import { fixture, unfence, extensionReadFixture } from './testing/browser-read-route.test.fixture.ts';
// OVERREACH #4 (MAIN 2026-11-26): the owner's own turn reads their own pages as they are on every read route; another person's thread keeps
// page-output redaction. One witness per changed route: unified (browser-control.ts dispatch), extension (executor read), engine ReadLayer.
const CARD = '4111 1111 1111 1111';
const cardPage = `Card on file: ${CARD}. Order 2026 shipped.`;
const turnAuthority = (level: 'ask' | 'auto' | 'full' | 'unlimited', owner: boolean) => {
  const f = decisionFixture(level); f.setOwner(owner);
  return { claim: f.claim, proof: {}, identity: { threadId: 't', generation: 'g' } };
};
it.each(['ask', 'auto', 'full'] as const)('O4-unified the owner turn at %s reads the card number; another thread does not', async level => {
  const f = fixture(false, {}, cardPage);
  try {
    const mine = await f.read({ length: 4000 }, 'bot:threadA', turnAuthority(level, true));
    expect(unfence(mine.content)).toContain(CARD);
    const theirs = await f.read({ length: 4000 }, 'bot:threadB', turnAuthority(level, false));
    expect(unfence(theirs.content)).not.toContain('4111');
    expect(unfence(theirs.content)).toContain('Order 2026 shipped.');
  } finally { await f.controller.close(); }
});
it.each(['ask', 'auto'] as const)('O4-extension the owner turn at %s reads the card number through the executor read route', async level => {
  const f = await extensionReadFixture(false, false, 'owner', level === 'ask' ? 'step' : 'task', {}, undefined, cardPage);
  try {
    await f.service.setSiteAccess(f.binding.bindingId, 'https://fixture.test', 'allow');
    const response = await f.read({ length: 4000 });
    expect(JSON.stringify(response), JSON.stringify(response).slice(0, 600)).toContain(CARD);
  } finally { await f.service.close(); }
});
it('O4-engine the engine ReadLayer shows a field value on the owner turn and hides it otherwise', async () => {
  const nodes = [{ nodeId: '1', backendDOMNodeId: 1, role: { value: 'textbox' }, name: { value: CARD } }];
  const cdp = async (method: string) => {
    if (method === 'Page.getFrameTree') return { result: { frameTree: { frame: { id: 'F', loaderId: 'L' } } } };
    if (method === 'Accessibility.getFullAXTree') return { result: { nodes } };
    if (method === 'DOM.describeNode') return { result: { node: { attributes: [] } } };
    if (method === 'Page.getLayoutMetrics') return { result: { cssLayoutViewport: { clientHeight: 800 } } };
    if (method === 'DOM.getBoxModel') return { result: { model: { border: [0, 0, 10, 0, 10, 20, 0, 20] } } };
    return { result: {} };
  };
  const document = { profileId: 'profile', tabId: 7, frameId: 'main', navigationEpoch: 1, origin: 'https://shop.test', url: 'https://shop.test/' };
  const make = (readUnredacted: boolean) => new BrowserExtensionEngine({ dataDir: '/unused-fixture', realmId: 'w', bindingId: 'b', authorize: () => true, beforeCommand: async () => {}, beforeDestination: async () => {},
    noLimits: () => false, readUnredacted: () => readUnredacted,
    transport: { documents: async () => [document], selected: async () => ({ ...document }), send: async (method: string) => (await cdp(method)).result, newTab: async () => document, closeTab: async () => {}, selectTab: async () => document } as never });
  const shown = await make(true).readLayer(document as never, () => 'https://shop.test').snapshot();
  const hidden = await make(false).readLayer(document as never, () => 'https://shop.test').snapshot();
  expect(JSON.stringify(shown)).toContain(CARD);
  expect(JSON.stringify(hidden)).not.toContain(CARD);
});
