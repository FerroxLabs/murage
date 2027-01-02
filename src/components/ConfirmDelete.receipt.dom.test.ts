// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// @vitest-environment jsdom
// R31 r3.2 (1.0.19): the kept-inbox receipt after a single bot delete (the deletion note banner), never after a bulk one.
import { act, createElement as h } from 'react';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, installDOMHarness, mount, settle } from '../testing/dom-harness';
import { ConfirmDelete } from './ConfirmDelete';
import { settingsSuccessNote, StoreProvider, useStore } from '../state/store';
import { DeletionNoteBanner } from './DeletionNoteBanner';
import { setLocale } from '../lib/i18n';
import { chatDeletionNote } from '../lib/deletion-notes';

let restore: () => void;
beforeAll(() => { restore = installDOMHarness(); });
afterAll(() => restore());
afterEach(async () => { cleanup(); await settle(); document.body.replaceChildren(); vi.useRealTimers(); vi.unstubAllGlobals(); });

const json = (data: unknown) => Promise.resolve(new Response(JSON.stringify(data), { status: 200, headers: { 'content-type': 'application/json' } }));
let deleteBodies: Array<string | undefined>;
function stub(preview: () => Promise<Response>, deleted: unknown) {
  deleteBodies = [];
  vi.stubGlobal('fetch', ((input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.includes('/api/deletion-preview')) return preview();
    if (url.includes('/api/bots/b1') && init?.method === 'DELETE') { deleteBodies.push(init.body as string | undefined); return json(deleted); }
    return json({});
  }) as typeof fetch);
}
// The production banner, as ChatView and GroupView place it (never a substitute list).
function Note() { const { state } = useStore(); const n = chatDeletionNote(state.deletionNote); return h('div', { id: 'note' }, n ? h(DeletionNoteBanner, { note: n, onDismiss: () => {} }) : null); }
function Single({ successNotice }: { successNotice?: string }) { const { dispatch } = useStore(); return h(ConfirmDelete, { name: 'Ada', kind: 'bot', detail: 'x', preview: { botId: 'b1' }, onCancel: vi.fn(), onConfirm: (options?: { emailConfirm: string }) => dispatch({ type: 'deleteBot', source: 'local', botId: 'b1', attempt: 'a1', successNotice, ...(options?.emailConfirm !== undefined ? { emailConfirm: options.emailConfirm } : {}) } as never) }); }
function Bulk() { const { dispatch } = useStore(); return h('button', { id: 'bulk', onClick: () => dispatch({ type: 'deleteBot', source: 'local', botId: 'b1', attempt: 'a1', archived: true, bulk: true } as never) }, 'go'); }
const typeName = (name: string) => {
  const input = document.querySelector('input') as HTMLInputElement;
  const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
  act(() => { set.call(input, name); input.dispatchEvent(new Event('input', { bubbles: true })); });
};
const confirm = () => act(() => { ([...document.querySelectorAll('button')].find(b => b.textContent === 'Delete bot') as HTMLButtonElement).click(); });
const title = () => document.querySelector('#note [role="status"] > div > .font-medium')?.textContent;
const items = () => [...document.querySelectorAll('#note li')].map(li => li.textContent);
const run = async () => { await act(async () => { await vi.advanceTimersByTimeAsync(50); }); };
const RECEIPT = (a: string) => `${a} was kept. Remove it in Settings if you don't need it.`;
const open = () => mount(h(StoreProvider, null, h(Single), h(Note)));

describe('r3.2 receipt', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  it('live address with confirm: the token is sent and emailKept shows the receipt', async () => {
    stub(() => json({ savedFiles: 0, email: { address: 'ada@example.com', confirm: 'tok-live' } }), { ok: true, emailKept: { address: 'ada@example.com' } });
    open(); await run(); typeName('Ada'); confirm(); await run();
    expect(deleteBodies).toEqual([JSON.stringify({ emailConfirm: 'tok-live' })]);
    expect(title()).toBe(RECEIPT('ada@example.com'));
  });
  it('R5b A10 reports a requested deletion notice only after a successful response', async () => {
    stub(() => json({ savedFiles: 0 }), { ok: true });
    let receipt: ReturnType<typeof useStore>['state']['deletionNote'] = null;
    function ReceiptState() { receipt = useStore().state.deletionNote; return null; }
    mount(h(StoreProvider, null, h(Single, { successNotice: 'Moss is deleted for good' }), h(Note), h(ReceiptState)));
    await run(); typeName('Ada');
    expect(receipt).toBeNull();
    confirm(); await run();
    expect(deleteBodies).toHaveLength(1);
    expect(receipt).toEqual({ title: 'Moss is deleted for good', items: [], settingsSuccess: true });
    expect(title()).toBeUndefined();
  });
  it('a delete that got its answer late ends its own "Still deleting" line, and leaves the warning of another bot open', async () => {
    const answer: { body: unknown } = { body: {} };
    vi.stubGlobal('fetch', (_url: string, init?: RequestInit) => json(init?.method === 'DELETE' ? answer.body : {}));
    let state!: ReturnType<typeof useStore>['state'], dispatch!: ReturnType<typeof useStore>['dispatch'];
    function Probe() { ({ state, dispatch } = useStore()); return null; }
    mount(h(StoreProvider, null, h(Note), h(Probe)));
    const remove = (botId: string) => act(() => dispatch({ type: 'deleteBot', source: 'local', botId, attempt: botId, successNotice: botId + ' is deleted for good' } as never));
    remove('b1');
    await act(async () => { await vi.advanceTimersByTimeAsync(3500); });
    expect(title()).toContain('Still deleting');
    answer.body = { ok: true };
    await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
    expect(title()).toBeUndefined();
    expect(settingsSuccessNote(state)?.title).toBe('b1 is deleted for good');
    const warning = { title: 'Fern was deleted. Some cleanup did not finish:', items: ['Cleanup incomplete'] };
    act(() => dispatch({ type: 'deletionNote', note: warning }));
    remove('b2'); await run();
    expect(title()).toBe(warning.title);
    expect(settingsSuccessNote(state)?.title).toBe('b2 is deleted for good');
  });
  it('no emailKept: no receipt', async () => {
    stub(() => json({ savedFiles: 0 }), { ok: true });
    open(); await run(); typeName('Ada'); confirm(); await run();
    expect(title()).toBeUndefined();
  });
  it.each(['<b>x</b>@x.com', 'a&amp;b@x.com', '"q"@x.com', 'josé@münchen.de'])('renders %s literally', async address => {
    stub(() => json({ savedFiles: 0 }), { ok: true, emailKept: { address } });
    open(); await run(); typeName('Ada'); confirm(); await run();
    expect(title()).toBe(RECEIPT(address)); expect(document.querySelector('#note b')).toBeNull();
  });
  it('timeout path: no token sent, server returns emailKept, receipt shown', async () => {
    stub(() => new Promise<Response>(() => {}), { ok: true, emailKept: { address: 'slow@example.com' } });
    open(); typeName('Ada'); await act(async () => { await vi.advanceTimersByTimeAsync(3000); }); confirm(); await run();
    expect(deleteBodies).toEqual([undefined]);
    expect(title()).toBe(RECEIPT('slow@example.com'));
  });
  it('a cleanup warning and the kept-inbox receipt are both shown (single delete)', async () => {
    stub(() => json({ savedFiles: 0 }), { ok: true, warning: 'Cleanup incomplete', emailKept: { address: 'ada@example.com' } });
    open(); await run(); typeName('Ada'); confirm(); await run();
    expect(title()).toBe('This bot was deleted. Some cleanup did not finish:');
    expect(items()).toEqual(['Cleanup incomplete', RECEIPT('ada@example.com')]);
  });
  it('a warning alone is unchanged', async () => {
    stub(() => json({ savedFiles: 0 }), { ok: true, warning: 'Cleanup incomplete' });
    open(); await run(); typeName('Ada'); confirm(); await run();
    expect(items()).toEqual(['Cleanup incomplete']);
  });
  const mixed = { ok: true, failed: ['attachments/locked.txt'], leftovers: [{ what: 'Files this conversation made', where: 'the folder "Shared"' }] };
  function checkMixed(withReceipt = false) {
    const notice = document.querySelector('#note [role="status"]')?.textContent;
    if (withReceipt) expect(notice).toContain(RECEIPT('ada@example.com'));
    expect(notice).toContain('Files this conversation made, in the folder "Shared".');
    expect(notice).not.toContain('locked.txt');
    expect(notice).not.toContain('Everything else was deleted.');
  }
  it.each([
    { type: 'deleteTask', botId: 'b1', threadId: 'thread' },
    { type: 'deleteGroupTask', groupId: 'room', threadId: 'thread' },
    { type: 'deleteGroup', groupId: 'room' },
  ] as const)('$type reports the shared folder without claiming a locked attachment was removed', async action => {
    vi.stubGlobal('fetch', (_url: string, init?: RequestInit) => json(init?.method === 'DELETE' ? mixed : {}));
    function Conversation() {
      const { dispatch } = useStore();
      return h('button', { onClick: () => dispatch(action) }, 'Delete');
    }
    mount(h(StoreProvider, null, h(Conversation), h(Note)));
    act(() => document.querySelector('button')!.click()); await run();
    checkMixed();
  });
  it('keeps a cleanup note on an unknown answer and retains the other items when cleanup finishes', async () => {
    const leftovers = [...mixed.leftovers, { what: 'Removed; finishing cleanup', where: 'local memory; Murage retries automatically' }];
    let status: unknown;
    vi.stubGlobal('fetch', (_input: string, init?: RequestInit) => json(init?.method === 'DELETE' ? { ok: true, leftovers } : { cleanup: status }));
    mount(h(StoreProvider, null, h(Bulk), h(Note)));
    act(() => document.querySelector<HTMLButtonElement>('#bulk')!.click()); await run();
    const advance = () => act(async () => { await vi.advanceTimersByTimeAsync(5000); });
    await advance();
    expect(title()).toContain('still clearing');
    status = { memory: true, search: false };
    await advance();
    expect(title()).toContain('still clearing');
    status = { memory: false, search: false };
    await advance();
    expect(title()).not.toContain('still clearing');
    checkMixed();
  });
  it('follows a search-only deletion into memory cleanup until both finish', async () => {
    const leftovers = [{ what: 'Removed; finishing cleanup', where: 'local search index; Murage retries automatically' }];
    let status: unknown = { memory: true, search: false };
    vi.stubGlobal('fetch', (_url: string, init?: RequestInit) => json(init?.method === 'DELETE' ? { ok: true, leftovers } : { cleanup: status }));
    mount(h(StoreProvider, null, h(Bulk), h(Note)));
    act(() => document.querySelector<HTMLButtonElement>('#bulk')!.click()); await run();
    expect(title()).toContain('still clearing it from search');
    const tick = () => act(async () => { await vi.advanceTimersByTimeAsync(3000); });
    await tick();
    expect(title()).toBe('Deleted. Murage is still clearing it from memory on this computer.');
    status = { memory: false };
    await tick();
    expect(title()).toBeDefined();
    status = { memory: false, search: false };
    await tick();
    expect(title()).toBeUndefined();
  });

  it.each([
    ['en', 'Deleted.', 'stay in the folder', 'stay in your home folder'],
    ['de', 'Gelöscht.', 'bleiben', 'Home-Ordner'],
    ['es', 'Eliminado.', 'se quedan', 'carpeta personal'],
    ['fr', 'Supprimé.', 'restent', 'dossier personnel'],
    ['hi', 'मिटा दिया।', 'रहेंगी', 'होम फ़ोल्डर'],
    ['ja', '削除しました。', '残ります', 'ホームフォルダー'],
    ['pt-br', 'Excluído.', 'ficam', 'pasta pessoal'],
    ['zh', '已删除。', '保留', '主文件夹'],
  ])('%s explains what stays in shared folders after cleanup', async (locale, done, stays, home) => {
    await setLocale(locale);
    try {
      const what = "Files this conversation made there, and the engine's history for that folder";
      const leftovers = [{ what, where: 'the folder "Shared & <draft>" you chose' }, { what, where: 'your home folder' },
        { what: 'Removed; finishing cleanup', where: 'local memory; Murage retries automatically' }];
      vi.stubGlobal('fetch', (_url: string, init?: RequestInit) => json(init?.method === 'DELETE' ? { ok: true, leftovers } : { cleanup: { memory: false, search: false } }));
      mount(h(StoreProvider, null, h(Bulk), h(Note)));
      act(() => document.querySelector<HTMLButtonElement>('#bulk')!.click()); await run();
      const during = items();
      await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
      expect(items()[0]).toEqual(expect.stringContaining(stays));
      expect(items()[0]).toContain('Shared & <draft>');
      expect(items()[1]).toContain(home);
      expect(items()).toEqual(during);
      expect(title()).toBe(done);
      expect(document.querySelector('#note draft')).toBeNull();
    } finally { await setLocale('en'); }
  });

  it('a delayed cleanup answer cannot dismiss a newer deletion note', async () => {
    let finish!: (response: Response) => void;
    const slow = new Promise<Response>(resolve => { finish = resolve; });
    const first = { ok: true, leftovers: [{ what: 'Removed; finishing cleanup', where: 'local memory; Murage retries automatically' }] };
    let checks = 0;
    vi.stubGlobal('fetch', (input: string, init?: RequestInit) => {
      if (init?.method === 'DELETE') return json(String(input).endsWith('/first') ? first : mixed);
      if (String(input).includes('cleanup=1')) { checks++; return slow; }
      return json({});
    });
    function Chats() {
      const { dispatch } = useStore();
      return ['first', 'second'].map(threadId => h('button', { key: threadId, id: threadId, onClick: () => dispatch({ type: 'deleteTask', botId: 'b1', threadId }) }, 'Delete'));
    }
    mount(h(StoreProvider, null, h(Chats), h(Note)));
    act(() => document.querySelector<HTMLButtonElement>('#first')!.click()); await run();
    await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
    expect(checks).toBe(1);
    act(() => document.querySelector<HTMLButtonElement>('#second')!.click()); await run();
    checkMixed();
    await act(async () => { finish(await json({ cleanup: { memory: false, search: false } })); });
    checkMixed();
  });
  it('keeps the inbox receipt and shared folder without certifying a failed removal', async () => {
    stub(() => json({ savedFiles: 1 }), { ...mixed, emailKept: { address: 'ada@example.com' } });
    open(); await run(); typeName('Ada'); confirm(); await run();
    checkMixed(true);
  });
  it('the receipt is added to the existing deletion-note items', async () => {
    stub(() => json({ savedFiles: 0 }), { ok: true, leftovers: [{ what: 'Files this bot made', where: 'the folder "Taxes"' }], emailKept: { address: 'ada@example.com' } });
    open(); await run(); typeName('Ada'); confirm(); await run();
    expect(title()).toBe('Deleted. Murage will finish removing these when it can:');
    expect(items()).toEqual(['Files this bot made, in the folder "Taxes".', RECEIPT('ada@example.com')]);
  });
  it('bulk keeps the warning and never adds the receipt', async () => {
    stub(() => json({}), { ok: true, warning: 'Cleanup incomplete', emailKept: { address: 'ada@example.com' } });
    mount(h(StoreProvider, null, h(Bulk), h(Note))); await run();
    act(() => { (document.querySelector('#bulk') as HTMLButtonElement).click(); }); await run();
    expect(items()).toEqual(['Cleanup incomplete']);
  });
  it('bulk never shows the receipt, even when the response carries emailKept', async () => {
    stub(() => json({}), { ok: true, emailKept: { address: 'ada@example.com' } });
    mount(h(StoreProvider, null, h(Bulk), h(Note))); await run();
    act(() => { (document.querySelector('#bulk') as HTMLButtonElement).click(); }); await run();
    expect(deleteBodies).toHaveLength(1); expect(title()).toBeUndefined();
  });
});
