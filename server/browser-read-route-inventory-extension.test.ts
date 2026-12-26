import { expect, it, vi } from 'vitest';

import { extensionPage, source, unfence, extensionReadFixture } from './testing/browser-read-route.test.fixture.ts';
import { readFileSync } from 'node:fs';
it('T1-routes extension runtime dispatch preserves full saved documents', async () => {
  const f = await extensionReadFixture();
  try {
    await f.service.setSiteAccess(f.binding.bindingId, 'https://fixture.test', 'allow');
    const read = async (args: object) => {
      const response = await f.read(args);
      const item = response.content.find((item: any) => item.type === 'text' && item.text.startsWith('{'));
      expect(item, JSON.stringify(response)).toBeDefined();
      const newline = item.text.indexOf('\n');
      return { ...JSON.parse(item.text.slice(0, newline)), content: item.text.slice(newline + 1) };
    };
    let page = await read({ length: 4000 }), text = ''; const handle = page?.handle;
    expect(page).toMatchObject({ handle: expect.stringMatching(/^w-/), total_length: 40000, eof: false });
    for (let n = 0; n < 20; n++) { text += unfence(page.content); if (page.eof) break; page = await read({ handle, offset: page.next_offset, length: 4000 }); }
    expect(text).toBe(source); expect(f.captures()).toBe(1); expect(f.nativeReads()).toBe(0);
  } finally { await f.service.close(); }
});

it.each([['active page', 'owner'], ['URL', 'owner'], ['active page', 'owner-channel'], ['URL', 'owner-channel']] as const)('G-WEB first read at No limits has no card: %s, %s, never granted', async (route, origin) => {
  const f = await extensionReadFixture(true, false, origin);
  const fetchPage = vi.fn(async () => new Response(source, { headers: { 'content-type': 'text/markdown' } }));
  vi.stubGlobal('fetch', fetchPage);
  try {
    expect(f.service.status().bindings[0].sites).toEqual({});
    const readPage = async (args: object) => {
      const response = await f.read(args);
      const text = response.content.find((item: any) => item.type === 'text' && item.text.startsWith('{'))?.text;
      expect(text, JSON.stringify(response)).toBeDefined();
      const newline = text.indexOf('\n');
      return { ...JSON.parse(text.slice(0, newline)), content: text.slice(newline + 1) };
    };
    const page = await readPage({ length: 4000, ...(route === 'URL' ? { url: 'https://first-read.test/page' } : {}) });
    expect(page).toMatchObject({ total_length: 40000, eof: false, handle: expect.stringMatching(/^w-/) });
    let rebuilt = unfence(page.content), next = page;
    while (!next.eof) {
      next = await readPage({ handle: page.handle, offset: next.next_offset, length: 4000 });
      rebuilt += unfence(next.content);
    }
    expect(rebuilt).toBe(source);
    expect(f.siteCards).toEqual([]); expect(f.actionCards).toEqual([]);
    expect(fetchPage).toHaveBeenCalledTimes(route === 'URL' ? 1 : 0);
  } finally { vi.unstubAllGlobals(); await f.service.close(); }
});
it('G-WEB explicit Never still cards at No limits and never reads the page', async () => {
  const f = await extensionReadFixture(true, true);
  try {
    await expect(f.read({ length: 4000 })).rejects.toThrow();
    // MAIN RULING 1115-C4D2-FOUR: explicit Never refuses immediately without a site card.
    expect(f.siteCards).toEqual([]);
    expect(f.captures()).toBe(0); expect(f.nativeReads()).toBe(0);
    expect(f.service.status().bindings[0].sites['https://fixture.test']).toBe('never');
  } finally { await f.service.close(); }
});
it('G-WEB setting Never revokes an existing No limits task grant before any further read', async () => {
  const f = await extensionReadFixture(true);
  try {
    await f.read({ length: 4000 });
    expect(f.captures()).toBe(1);
    await f.service.setSiteAccess(f.binding.bindingId, 'https://fixture.test', 'never');
    await expect(f.read({ length: 4000 })).rejects.toThrow();
    expect(f.captures()).toBe(1); expect(f.nativeReads()).toBe(0);
    expect(f.siteCards.length).toBeLessThanOrEqual(1);
    expect(f.service.status().bindings[0].sites['https://fixture.test']).toBe('never');
    expect(f.service.taskInfo(f.binding.bindingId)?.sites).not.toContainEqual(expect.objectContaining({ origin: 'https://fixture.test' }));
  } finally { await f.service.close(); }
});
it('G-WEB saved-rule Never revokes No limits grants and rebinds without the origin', async () => {
  // MAIN RULING 1115-C4D2-GROK H1: Settings must revoke the same authority as the binding panel.
  const origin = 'https://fixture.test';
  const f = await extensionReadFixture(true);
  try {
    await f.read({ length: 4000 });
    await f.service.settingsAllowed(f.binding.botId, { origin, profileId: 'profile' });
    expect(f.service.taskInfo(f.binding.bindingId)?.sites).toContainEqual({ origin, l1: true, l2: true });
    expect(f.approvedSets.at(-1)).toContain(origin);
    await f.service.settingsChanged(f.binding.botId, { origin, rule: 'never' });
    expect(f.approvedSets.at(-1)).not.toContain(origin);
    expect(f.service.taskInfo(f.binding.bindingId)?.sites).not.toContainEqual(expect.objectContaining({ origin }));
    await expect(f.read({ length: 4000 })).rejects.toThrow('site_denied');
    expect(f.captures()).toBe(1); expect(f.nativeReads()).toBe(0);
    expect(f.siteCards).toEqual([]);
    expect(f.service.status().bindings[0].sites[origin]).toBe('never');
    const saved = JSON.parse(readFileSync(f.stateFile, 'utf8')).bindings[0];
    expect(saved.sites[origin]).toBe('never');
    expect(saved.taskL1).not.toContain(origin); expect(saved.taskL2).not.toContain(origin);
  } finally { await f.service.close(); }
});
it('G-WEB saved-rule Never fences a No limits read already past consent', async () => {
  // MAIN RULING 1115-C4D2-GROK H1: an in-flight capture and its old handle cannot deliver after Never.
  let hold = false, enter!: () => void, release!: () => void;
  const entered = new Promise<void>(done => { enter = done; });
  const held = new Promise<void>(done => { release = done; });
  const f = await extensionReadFixture(true, false, 'owner', 'task', {}, async () => {
    if (hold) { enter(); await held; }
  });
  try {
    const first = extensionPage(await f.read({ length: 4000 }));
    hold = true;
    const pending = f.read({ length: 4000 });
    // MAIN RULING 1116-R7NL (G07): an admitted read keeps the revision-fence refusal.
    const rejected = expect(pending).rejects.toThrow('stale_binding');
    await entered;
    await f.service.settingsChanged(f.binding.botId, { origin: 'https://fixture.test', rule: 'never' });
    release(); await rejected;
    await expect(f.service.dispatch(f.binding.bindingId, 'agent_browser_snapshot', {}, () => true)).rejects.toThrow('site_denied');
    expect(f.engineCalls).toEqual([]);
    expect(f.approvedSets.at(-1)).not.toContain('https://fixture.test');
    await expect(f.read({ handle: first.handle, offset: first.next_offset, length: 4000 })).rejects.toThrow();
    expect(f.captures()).toBe(2); expect(f.nativeReads()).toBe(0);
    expect(f.siteCards).toEqual([]);
  } finally { release(); await f.service.close(); }
});
