import { expect, it, vi } from 'vitest';

import { extensionPage, source, extensionReadFixture } from './testing/browser-read-route.test.fixture.ts';
import { readFileSync } from 'node:fs';
it.each([['Ask', false, 'owner', 'step'], ['Auto', false, 'owner', 'task'], ['non-owner No limits', true, 'other', 'task']] as const)('G-WEB %s still asks on a never-granted site', async (_label, noLimits, origin, mode) => {
  const f = await extensionReadFixture(noLimits, false, origin, mode);
  try {
    await expect(f.read({ length: 4000 })).rejects.toThrow();
    expect(f.siteCards).toEqual(['https://fixture.test']); expect(f.captures()).toBe(0);
  } finally { await f.service.close(); }
});


const readRoutes = ['active page', 'URL'] as const;
const routeArgs = (route: typeof readRoutes[number]) => ({ length: 4000, ...(route === 'URL' ? { url: 'https://first-read.test/page' } : {}) });
it.each(readRoutes.flatMap(route => (['Ask', 'Auto', 'non-owner'] as const).map(next => [route, next] as const)))('G-WEB same-binding authority loss: %s to %s cards again', async (route, next) => {
  const f = await extensionReadFixture(true);
  vi.stubGlobal('fetch', vi.fn(async () => new Response(source, { headers: { 'content-type': 'text/markdown' } })));
  try {
    extensionPage(await f.read(routeArgs(route)));
    expect(f.siteCards).toEqual([]);
    const captures = f.captures();
    if (next === 'non-owner') f.authority.origin = 'other';
    else {
      f.authority.noLimits = false; f.authority.mode = next === 'Ask' ? 'step' : 'task';
      await f.service.settingsChanged(f.binding.botId);
    }
    await expect(f.read(routeArgs(route))).rejects.toThrow('WAITING FOR THE OWNER');
    expect(f.siteCards).toEqual(['https://fixture.test']);
    expect(f.captures()).toBe(captures);
  } finally { vi.unstubAllGlobals(); await f.service.close(); }
});
it('G-WEB No limits read cleanup removes native and saved authority on return and failure', async () => {
  for(const failed of [false,true]){
    const f=await extensionReadFixture(true,false,'owner','task',{},failed?async()=>{throw Error('capture failed');}:undefined);
    try{
      if(failed)await expect(f.read({length:4000})).rejects.toThrow('capture failed');
      else extensionPage(await f.read({length:4000}));
      expect(f.approvedSets.some(sites=>sites.includes('https://fixture.test'))).toBe(true);
      expect(f.approvedSets.at(-1)).toEqual([]);
      expect(f.service.taskInfo(f.binding.bindingId)?.sites).toEqual([]);
      expect(JSON.stringify(JSON.parse(readFileSync(f.stateFile,'utf8')))).not.toContain('https://fixture.test');
    }finally{await f.service.close();}
  }
});
// MAIN RULING 1116-TA4 R2: read consent ends with the call; a later No limits action independently admits.
it('G-WEB No limits read grant is call scoped and never saved as consent', async () => {
  const f = await extensionReadFixture(true);
  try {
    extensionPage(await f.read({ length: 4000 }));
    expect(f.approvedSets.at(-1)).toEqual([]);
    expect(f.service.taskInfo(f.binding.bindingId)?.sites).toEqual([]);
    const saved = JSON.parse(readFileSync(f.stateFile, 'utf8'));
    expect(JSON.stringify(saved)).not.toContain('https://fixture.test');
    f.authority.noLimits = false; f.authority.mode = 'step';
    await f.service.settingsChanged(f.binding.botId);
    await expect(f.service.dispatch(f.binding.bindingId, 'agent_browser_snapshot', {}, () => true)).rejects.toThrow('WAITING FOR THE OWNER');
    expect(f.siteCards).toEqual(['https://fixture.test']);
  } finally { await f.service.close(); }
});
it('G-WEB No limits snapshot auto-admits after a call-scoped read without saved read consent', async () => {
  const f = await extensionReadFixture(true);
  try {
    extensionPage(await f.read({ length: 4000 }));
    expect(f.approvedSets.at(-1)).toEqual([]);
    expect(f.service.taskInfo(f.binding.bindingId)?.sites).toEqual([]);
    expect(JSON.stringify(JSON.parse(readFileSync(f.stateFile, 'utf8')))).not.toContain('https://fixture.test');
    await f.service.dispatch(f.binding.bindingId, 'agent_browser_snapshot', {}, () => true);
    expect(f.engineCalls).toEqual(['agent_browser_snapshot']);
    expect(f.siteCards).toEqual([]); expect(f.actionCards).toEqual([]);
    // The independent action holds a transient task grant; automatic admission writes no saved consent.
    expect(f.service.taskInfo(f.binding.bindingId)?.sites).toEqual([{origin:'https://fixture.test',l1:true,l2:false}]);
    expect(JSON.parse(readFileSync(f.stateFile, 'utf8')).bindings[0].taskL1).toEqual([]);
  } finally { await f.service.close(); }
});
// Preserve historical release IDs; MAIN R1 replaces the obsolete override oracle with refusal.
it.each(readRoutes.flatMap(route => (['immediate', 'delayed'] as const).flatMap(answer => (['binding', 'settings'] as const).map(setting => [route, answer, setting] as const))))('G-WEB Never Allow works once: %s, %s, %s', async (route, answer, setting) => {
  const site = route === 'URL' ? 'https://first-read.test' : 'https://fixture.test';
  const askSite = vi.fn(async () => answer === 'immediate' ? 'allow' as const : 'waiting' as const);
  const consumeApproval = vi.fn(() => true);
  const f = await extensionReadFixture(true, false, 'owner', 'task', {
    siteSetting: (_context, origin) => setting === 'settings' && origin === site ? { rule: 'never' } : undefined,
    askSite, consumeApproval,
  });
  const fetchPage = vi.fn(async () => new Response(source, { headers: { 'content-type': 'text/markdown' } }));
  vi.stubGlobal('fetch', fetchPage);
  try {
    if (setting === 'binding') await f.service.setSiteAccess(f.binding.bindingId, site, 'never');
    await expect(f.read(routeArgs(route))).rejects.toThrow('site_denied');
    await expect(f.read(routeArgs(route))).rejects.toThrow('site_denied');
    expect(f.captures()).toBe(0); expect(fetchPage).not.toHaveBeenCalled();
    expect(f.engineCalls).toEqual([]);
    expect(f.siteCards).toEqual([]); expect(f.actionCards).toEqual([]);
    expect(askSite).not.toHaveBeenCalled(); expect(consumeApproval).not.toHaveBeenCalled();
    expect(f.approvedSets.at(-1)).toEqual([]);
    expect(f.service.taskInfo(f.binding.bindingId)?.sites).toEqual([]);
    const saved = JSON.parse(readFileSync(f.stateFile, 'utf8')).bindings[0];
    if (setting === 'binding') {
      expect(f.service.status().bindings[0].sites[site]).toBe('never');
      expect(saved.sites[site]).toBe('never');
    }
    expect(saved.taskL1).toEqual([]); expect(saved.taskL2).toEqual([]);
  } finally { vi.unstubAllGlobals(); await f.service.close(); }
});
