// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// @vitest-environment jsdom
// The real Composer and recorder path, with a local transcription fixture and injected model cleanup.
import { act, createElement as h } from 'react';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, installDOMHarness, mount, settle } from '../testing/dom-harness';
import { activeTrapCount } from '../lib/focus-trap';
import { resetDictationForTests } from '../lib/dictation-session';
import { createServer, type Server } from 'node:http';
import { createVoiceBudget, handleTranscribeRoute } from '../../server/voice/transcribe-route';
import { CLEANUP_NOTICE_KEY, CLEANUP_PREF_KEY, markCleanupNoticeShown } from '../lib/dictation-cleanup';
import { draftKey, isDraftHeld, readComposerDraft, setComposerDraftText, setDraftSubject, settleDraftSend } from "../lib/drafts";
import { initialState, type Bot } from '../state/store';
import { Composer } from './Composer';
import { MIN_CLIP_BYTES } from './PushToTalk';

const fixture = vi.hoisted(() => ({
  state: {} as Record<string, unknown>,
  dispatch: vi.fn(),
  approvals: [] as unknown[],
  available: false,
}));
vi.mock('../state/store', async (original) => ({
  ...(await original<typeof import('../state/store')>()),
  useStore: () => ({ state: fixture.state, dispatch: fixture.dispatch, refreshAfterKey: vi.fn() }),
  api: vi.fn(async () => ({})),
}));
vi.mock('./DesktopCapabilities', async (original) => ({
  ...(await original<typeof import('./DesktopCapabilities')>()),
  useDesktopCapabilities: () => ({ capabilities: { dictation: { available: fixture.available }, host: { platform: 'darwin' } } }),
}));
vi.mock('../lib/pending-approval', async (original) => ({
  ...(await original<typeof import('../lib/pending-approval')>()),
  pendingApprovals: () => fixture.approvals,
}));
vi.mock('./PendingApprovalQueue', () => ({ PendingApprovalQueue: () => null }));

const RAW = 'um please send these recorded words';
const CLEAN = 'Please send these recorded words.';
const modelCleanup = vi.fn(async () => ({ text: CLEAN, cleaned: true }));
const urls: string[] = [];
let server: Server;
let base: string;
let restore: () => void;
let app: ReturnType<typeof mount>;
let current: Bot;
let sequence = 0;
const nativeFetch = globalThis.fetch;
const audio = Object.assign(new Uint8Array(MIN_CLIP_BYTES * 2), [0x1a, 0x45, 0xdf, 0xa3, 1, 2, 3, 4]);

class Recorder {
  static latest: Recorder;
  static isTypeSupported() { return true; }
  state = 'inactive';
  mimeType = 'audio/webm';
  ondataavailable?: (event: { data: Blob }) => void;
  onstop?: () => void;
  constructor() { Recorder.latest = this; }
  start() { this.state = 'recording'; }
  stop() { this.state = 'inactive'; }
  deliver() {
    this.ondataavailable?.({ data: new Blob([audio], { type: this.mimeType }) });
    this.onstop?.();
  }
}
const tree = () => h(Composer, { bot: current });
const notice = () => document.querySelector('[data-composer] [data-cleanup-notice]');
async function flush() { await act(async () => { for (let i = 0; i < 40; i++) await Promise.resolve(); }); }
async function waitForPost() {
  await vi.waitFor(() => expect(urls).toHaveLength(1));
  await vi.waitFor(() => expect(document.body.textContent).not.toContain('Transcribing'));
  await flush();
}
async function record() {
  const button = document.querySelector<HTMLButtonElement>('button[aria-label="Hold to talk"]')!;
  expect(button).toBeTruthy();
  await act(async () => { button.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, button: 0 })); });
  expect(Recorder.latest.state).toBe('recording');
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 400)); });
  return Recorder.latest;
}

beforeAll(async () => {
  restore = installDOMHarness();
  // jsdom 31 has pointer capture and refuses the made-up pointer a test dispatches; a browser holds a real one.
  delete (window.Element.prototype as { setPointerCapture?: unknown }).setPointerCapture;
  window.matchMedia ??= ((query: string) => ({ matches: false, media: query, addEventListener() {}, removeEventListener() {} })) as unknown as typeof window.matchMedia;
  server = createServer(async (req, res) => {
    await handleTranscribeRoute(req.method ?? 'GET', new URL(req.url ?? '/', base), req, res, {
      transcribe: async () => ({ text: RAW, duration: 3, billedSeconds: 10 }),
      budget: createVoiceBudget(),
      cleanup: modelCleanup,
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  base = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;
});
afterAll(async () => {
  await new Promise<void>(resolve => server.close(() => resolve()));
  restore();
});
beforeEach(() => {
  fixture.available = false;
  resetDictationForTests();
  // Persist the previous test's renderer state before clearing this device fixture.
  markCleanupNoticeShown();
  localStorage.clear();
  localStorage.setItem(CLEANUP_PREF_KEY, 'on');
  urls.length = 0;
  modelCleanup.mockClear();
  setDraftSubject("owner");
  fixture.state = { ...initialState, config: { profile: { subject: "owner" }, flux: { configured: true } }, instances: [], bots: [] };
  fixture.dispatch.mockReset();
  current = { id: `recorded-${++sequence}`, name: 'Fixture', threadId: 'thread', busy: false, messages: [], modelSelection: { instanceId: 'inst1' } } as unknown as Bot;
  vi.stubGlobal('MediaRecorder', Recorder);
  vi.stubGlobal('isSecureContext', true);
  vi.stubGlobal('fetch', vi.fn((url: string, init?: RequestInit) => {
    if (!url.startsWith('/api/voice/transcribe')) return Promise.resolve({ ok: true, json: async () => ({}) });
    urls.push(url);
    // Use the recorder fixture's exact bytes across jsdom's Blob boundary.
    return nativeFetch(`${base}${url}`, { ...init, body: audio });
  }));
  Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { getUserMedia: async () => ({ getTracks: () => [{ stop() {} }] }) } });
  app = mount(tree());
});
afterEach(async () => {
  cleanup();
  await settle();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  resetDictationForTests();
  expect(activeTrapCount()).toBe(0);
});

const CLEANUP_NOTICE = "Another model tidies your words before you send. Turn off Clean up dictation in Voice & alerts.";

describe('recorded dictation consent', () => {
  it('dictation notice storage errors preserve delayed disclosure in the replacement composer exactly once', async () => {
    const shownAtDisplay: boolean[] = [];
    const getItem = vi.fn(() => { throw new Error('blocked'); });
    const setItem = vi.fn((key: string, value: string) => {
      if (key === CLEANUP_NOTICE_KEY && value === 'shown') shownAtDisplay.push(Boolean(notice()?.isConnected));
      throw new Error('blocked');
    });
    vi.stubGlobal('localStorage', { getItem, setItem });
    const recorder = await record();
    const recorderId = current.id;
    app.unmount();
    current = { ...current, id: `recorded-${++sequence}`, threadId: 'storage-replacement-thread' };
    app = mount(tree());
    expect(notice()).toBeNull();
    expect(shownAtDisplay).toEqual([]);

    await act(async () => { recorder.deliver(); });
    await vi.waitFor(() => expect(modelCleanup).toHaveBeenCalledTimes(1));
    await flush();
    expect(urls).toEqual(['/api/voice/transcribe?cleanup=1&botId=' + encodeURIComponent(recorderId)]);
    expect(notice()?.textContent).toBe(CLEANUP_NOTICE);
    expect(document.querySelectorAll('[data-composer] [data-cleanup-notice]')).toHaveLength(1);
    expect(shownAtDisplay).toEqual([true]);
    expect(getItem).toHaveBeenCalledWith(CLEANUP_NOTICE_KEY);
    expect(setItem).toHaveBeenCalledWith(CLEANUP_NOTICE_KEY, 'pending');

    app.unmount();
    app = mount(tree());
    expect(notice()).toBeNull();
    const nextRecorder = await record();
    await act(async () => { nextRecorder.deliver(); });
    await vi.waitFor(() => expect(modelCleanup).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(document.body.textContent).not.toContain('Transcribing'));
    await flush();
    expect(notice()).toBeNull();
    expect(shownAtDisplay).toEqual([true]);
  });

  it('dictation notice storage write errors preserve delayed disclosure in the replacement composer exactly once', async () => {
    const shownAtDisplay: boolean[] = [];
    const getItem = vi.fn(() => null);
    const setItem = vi.fn((key: string, value: string) => {
      if (key === CLEANUP_NOTICE_KEY && value === 'shown') shownAtDisplay.push(Boolean(notice()?.isConnected));
      throw new Error('blocked');
    });
    vi.stubGlobal('localStorage', { getItem, setItem });
    const recorder = await record();
    const recorderId = current.id;
    app.unmount();
    current = { ...current, id: `recorded-${++sequence}`, threadId: 'storage-replacement-thread' };
    app = mount(tree());
    expect(notice()).toBeNull();
    expect(shownAtDisplay).toEqual([]);

    await act(async () => { recorder.deliver(); });
    await vi.waitFor(() => expect(modelCleanup).toHaveBeenCalledTimes(1));
    await flush();
    expect(urls).toEqual(['/api/voice/transcribe?cleanup=1&botId=' + encodeURIComponent(recorderId)]);
    expect(getItem.mock.results.every(result => result.type === 'return' && result.value === null)).toBe(true);
    expect(notice()?.textContent).toBe(CLEANUP_NOTICE);
    expect(document.querySelectorAll('[data-composer] [data-cleanup-notice]')).toHaveLength(1);
    expect(shownAtDisplay).toEqual([true]);
    expect(getItem).toHaveBeenCalledWith(CLEANUP_NOTICE_KEY);
    expect(setItem).toHaveBeenCalledWith(CLEANUP_NOTICE_KEY, 'pending');

    app.unmount();
    app = mount(tree());
    expect(notice()).toBeNull();
    const nextRecorder = await record();
    await act(async () => { nextRecorder.deliver(); });
    await vi.waitFor(() => expect(modelCleanup).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(document.body.textContent).not.toContain('Transcribing'));
    await flush();
    expect(notice()).toBeNull();
    expect(shownAtDisplay).toEqual([true]);
  });

  it('rechecks OFF after render before posting a clip and never calls model cleanup', async () => {
    const recorder = await record();
    // A same-origin window writes the device setting without rerendering this composer.
    localStorage.setItem(CLEANUP_PREF_KEY, 'off');
    await act(async () => {
      document.querySelector<HTMLButtonElement>('button[aria-label="Listening. Release to transcribe"]')!
        .dispatchEvent(new MouseEvent('pointerup', { bubbles: true }));
      recorder.deliver();
    });
    await waitForPost();
    expect(urls).toEqual(['/api/voice/transcribe']);
    expect(modelCleanup).not.toHaveBeenCalled();
    expect(notice()).toBeNull();
    expect(document.querySelector<HTMLTextAreaElement>('textarea')?.value).toBe(RAW);
  });

  it('keeps a notice pending for a clip delivered after unmount until the next composer displays it once', async () => {
    const recorder = await record();
    app.unmount();
    await act(async () => { recorder.deliver(); });
    await vi.waitFor(() => expect(modelCleanup).toHaveBeenCalledTimes(1));
    await flush();
    expect(notice()).toBeNull();
    expect(localStorage.getItem(CLEANUP_NOTICE_KEY)).not.toBe('shown');

    app = mount(tree());
    expect(notice()?.textContent).toBe(CLEANUP_NOTICE);
    expect(localStorage.getItem(CLEANUP_NOTICE_KEY)).toBe('shown');
    app.unmount();
    app = mount(tree());
    expect(notice()).toBeNull();
  });


  it('shows a pending notice once when the replacement composer mounted before the delayed clip arrives', async () => {
    const recorder = await record();
    app.unmount();
    current = { ...current, id: `recorded-${++sequence}`, threadId: 'replacement-thread' };
    app = mount(tree());
    expect(notice()).toBeNull();
    expect(localStorage.getItem(CLEANUP_NOTICE_KEY)).toBeNull();

    const shownAtDisplay: boolean[] = [];
    const setItem = Storage.prototype.setItem;
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key: string, value: string) {
      if (key === CLEANUP_NOTICE_KEY && value === 'shown') shownAtDisplay.push(Boolean(notice()?.isConnected));
      setItem.call(this, key, value);
    });
    await act(async () => { recorder.deliver(); });
    await vi.waitFor(() => expect(modelCleanup).toHaveBeenCalledTimes(1));
    await flush();
    expect(urls).toEqual(['/api/voice/transcribe?cleanup=1&botId=' + encodeURIComponent(`recorded-${sequence - 1}`)]);
    expect(notice()?.textContent).toBe(CLEANUP_NOTICE);
    expect(document.querySelectorAll('[data-composer] [data-cleanup-notice]')).toHaveLength(1);
    expect(localStorage.getItem(CLEANUP_NOTICE_KEY)).toBe('shown');
    expect(shownAtDisplay).toEqual([true]);

    app.unmount();
    app = mount(tree());
    expect(notice()).toBeNull();
    expect(shownAtDisplay).toEqual([true]);
  });
});

describe('hold to talk', () => {
  const ready = 'The microphone is ready. Hold to talk.';
  const button = (label = 'Hold to talk') => document.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!;
  const press = () => button().dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
  const release = () => button().dispatchEvent(new MouseEvent('pointerup', { bubbles: true }));
  function microphone() {
    const tracks = [{ stop: vi.fn() }, { stop: vi.fn() }];
    const stream = { getTracks: () => tracks } as unknown as MediaStream;
    let grant!: () => void;
    const pending = new Promise<MediaStream>(resolve => { grant = () => resolve(stream); });
    vi.spyOn(navigator.mediaDevices, 'getUserMedia').mockReturnValueOnce(pending);
    return { grant, tracks };
  }

  it.each(['pointerup', 'pointercancel', 'keyup', 'blur', 'window blur', 'button removed'])('returns to idle after %s before permission', async end => {
    const mic = microphone();
    const previous = Recorder.latest;
    const start = vi.spyOn(Recorder.prototype, 'start');
    const talk = button();
    await act(async () => {
      if (end === 'keyup' || end === 'blur') {
        talk.focus();
        talk.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: ' ' }));
        if (end === 'blur') talk.blur();
        else talk.dispatchEvent(new KeyboardEvent('keyup', { bubbles: true, key: ' ' }));
      } else {
        press();
        if (end === 'window blur') window.dispatchEvent(new Event('blur'));
        else if (end !== 'button removed') talk.dispatchEvent(new MouseEvent(end, { bubbles: true }));
      }
    });
    if (end === 'button removed') {
      fixture.available = true;
      app.rerender(tree());
      expect(button()).toBeNull();
    }
    await act(async () => { mic.grant(); });
    expect(start).not.toHaveBeenCalled();
    expect(Recorder.latest).toBe(previous);
    for (const track of mic.tracks) expect(track.stop).toHaveBeenCalledOnce();
    expect(urls).toEqual([]);
    if (end !== 'button removed') expect(button()).toBeTruthy();
    expect(document.body.textContent).toContain(ready);
  });

  it.each(['first', 'second'])('records only the second hold when the %s request resolves first', async order => {
    const first = microphone(), second = microphone();
    const start = vi.spyOn(Recorder.prototype, 'start');
    await act(async () => {
      press();
      release();
      press();
      if (order === 'first') first.grant();
      else second.grant();
    });
    expect(start).toHaveBeenCalledTimes(order === 'first' ? 0 : 1);
    await act(async () => {
      if (order === 'first') second.grant();
      else first.grant();
    });
    for (const track of first.tracks) expect(track.stop).toHaveBeenCalledOnce();
    for (const track of second.tracks) expect(track.stop).not.toHaveBeenCalled();
    expect(start).toHaveBeenCalledOnce();
    expect(Recorder.latest.state).toBe('recording');
    expect(document.body.textContent).not.toContain(ready);
  });

  it('returns to idle when both presses end before permission', async () => {
    const first = microphone(), second = microphone();
    const start = vi.spyOn(Recorder.prototype, 'start');
    await act(async () => {
      press();
      release();
      press();
      release();
      first.grant();
      second.grant();
    });
    expect(start).not.toHaveBeenCalled();
    for (const track of [...first.tracks, ...second.tracks]) expect(track.stop).toHaveBeenCalledOnce();
    expect(urls).toEqual([]);
    expect(button()).toBeTruthy();
    expect(document.body.textContent).toContain(ready);
  });

  it('keeps the permission guidance when access is refused after release', async () => {
    vi.spyOn(navigator.mediaDevices, 'getUserMedia').mockRejectedValueOnce(new Error('denied'));
    await act(async () => { press(); release(); });
    expect(document.body.textContent).toContain('The microphone couldn’t start. Allow microphone access for this site and try again.');
    expect(urls).toEqual([]);
    expect(button()).toBeTruthy();
  });

  it.each(['constructor', 'start'])('allows another hold after a recorder %s error', async step => {
    const mic = microphone();
    const fail = () => { throw new Error('unavailable'); };
    if (step === 'constructor') {
      vi.stubGlobal('MediaRecorder', class extends Recorder {
        constructor() { super(); fail(); }
      });
    } else {
      vi.spyOn(Recorder.prototype, 'start').mockImplementationOnce(fail);
    }
    await act(async () => { press(); mic.grant(); });
    for (const track of mic.tracks) expect(track.stop).toHaveBeenCalledOnce();
    expect(button()).toBeTruthy();
    expect(document.body.textContent).toContain('The microphone couldn’t start. Allow microphone access for this site and try again.');
    expect(urls).toEqual([]);
    await act(async () => { release(); });
    vi.stubGlobal('MediaRecorder', Recorder);
    await act(async () => { press(); });
    expect(button('Listening. Release to transcribe')).toBeTruthy();
    expect(Recorder.latest.state).toBe('recording');
    expect(document.body.textContent).not.toContain('The microphone couldn’t start.');
  });

  it('transcribes one held clip on release', async () => {
    const recorder = await record();
    await act(async () => {
      button('Listening. Release to transcribe').dispatchEvent(new MouseEvent('pointerup', { bubbles: true }));
      expect(recorder.state).toBe('inactive');
      recorder.deliver();
    });
    await waitForPost();
    expect(document.querySelector<HTMLTextAreaElement>('textarea')?.value).toBe(CLEAN);
    expect(button()).toBeTruthy();
  });

  it('stops a continuous hold at eighteen minutes', async () => {
    vi.useFakeTimers();
    try {
      await act(async () => { press(); });
      await act(async () => { vi.advanceTimersByTime(18 * 60_000 - 1); });
      expect(Recorder.latest.state).toBe('recording');
      await act(async () => { vi.advanceTimersByTime(1); });
      expect(Recorder.latest.state).toBe('inactive');
      expect(button('Transcribing')).toBeTruthy();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('a transcript is never dropped (UI-09)', () => {
  // The whole stored draft record, including what waits for the next message.
  const stored = () => Object.keys(localStorage).map(key => localStorage.getItem(key)).join('\n');

  it('keeps the words that arrive while a send is still out', async () => {
    const id = draftKey(`bot:${current.id}:thread`, 'owner');
    await act(async () => { setComposerDraftText(id, 'typed first'); });
    await flush();
    const recorder = await record();
    await act(async () => { document.querySelector<HTMLButtonElement>('button[aria-label="Send message"]')!.click(); });
    await flush();
    expect(isDraftHeld(id)).toBe(true);
    await act(async () => { recorder.deliver(); });
    await vi.waitFor(() => expect(urls).toHaveLength(1));
    await vi.waitFor(() => expect(stored()).toContain(CLEAN));
  });

  it('keeps the words when storage refuses them while a send is out, and puts them in the draft once it is over', async () => {
    const id = draftKey(`bot:${current.id}:thread`, 'owner');
    await act(async () => { setComposerDraftText(id, 'typed first'); });
    await flush();
    const recorder = await record();
    await act(async () => { document.querySelector<HTMLButtonElement>('button[aria-label="Send message"]')!.click(); });
    await flush();
    expect(isDraftHeld(id)).toBe(true);
    const sendId = Object.values({ ...localStorage }).flatMap(value => { try { return [JSON.parse(value as string)?.out?.entry?.sendId]; } catch { return []; } }).find(Boolean) as string;
    expect(sendId).toBeTruthy();
    const storage = localStorage;
    vi.stubGlobal('localStorage', new Proxy(storage, { get: (target, key) => key === 'setItem' ? () => { throw new Error('full'); } : typeof target[key as never] === 'function' ? (target[key as never] as () => void).bind(target) : target[key as never] }));
    await act(async () => { recorder.deliver(); });
    await vi.waitFor(() => expect(modelCleanup).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(document.body.textContent).not.toContain('Transcribing'));
    await flush();
    vi.stubGlobal('localStorage', storage);
    expect(stored()).not.toContain(CLEAN);
    await act(async () => { await settleDraftSend(id, sendId, undefined, 'acked'); });
    await flush();
    expect(isDraftHeld(id)).toBe(false);
    await vi.waitFor(() => expect(stored()).toContain(CLEAN));
  });

  it('keeps the words of a recording cut off by leaving the chat', async () => {
    const recorder = await record();
    app.unmount();
    await act(async () => { recorder.deliver(); });
    await vi.waitFor(() => expect(urls).toHaveLength(1));
    await vi.waitFor(() => expect(stored()).toContain(CLEAN));
  });

  it('adds words that arrive late to what was typed after coming back to the chat, never over it', async () => {
    const id = draftKey(`bot:${current.id}:thread`, 'owner');
    const recorder = await record();
    app.unmount();
    app = mount(tree());
    await act(async () => { setComposerDraftText(id, 'typed since'); });
    await flush();
    await act(async () => { recorder.deliver(); });
    await vi.waitFor(() => expect(urls).toHaveLength(1));
    await vi.waitFor(() => expect(readComposerDraft(id).text).toContain(CLEAN));
    expect(readComposerDraft(id).text).toBe(`typed since ${CLEAN}`);
  });
});

describe('long recorded dictation', () => {
  it('holds through eighteen minutes, counts down the last thirty seconds and posts the final audio', async () => {
    const uploads: Blob[] = [];
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      if (!url.startsWith('/api/voice/transcribe')) return { ok: true, json: async () => ({}) };
      uploads.push(init.body as Blob);
      return { ok: true, json: async () => ({ text: 'first and last words' }) };
    });
    vi.useFakeTimers();
    try {
      const button = document.querySelector<HTMLButtonElement>('button[aria-label="Hold to talk"]')!;
      await act(async () => { button.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true })); });
      const recorder = Recorder.latest;
      recorder.ondataavailable?.({ data: new Blob([audio]) });
      await act(async () => { vi.advanceTimersByTime(18 * 60_000 - 31_000); });
      expect(recorder.state).toBe('recording');
      expect(document.body.textContent).not.toContain('0:31');
      await act(async () => { vi.advanceTimersByTime(1000); });
      expect(document.body.textContent).toContain('0:30');
      await act(async () => { vi.advanceTimersByTime(29_999); });
      expect(document.body.textContent).toContain('0:01');
      expect(recorder.state).toBe('recording');
      await act(async () => { vi.advanceTimersByTime(1); });
      expect(recorder.state).toBe('inactive');
      expect(uploads).toEqual([]);
      await act(async () => { recorder.deliver(); });
      expect(uploads.map(clip => clip.size)).toEqual([audio.length * 2]);
      expect(document.querySelector('textarea')?.value).toContain('first and last words');
    } finally { vi.useRealTimers(); }
  });

  it('retries the identical recording after a failed upload without opening the microphone again', async () => {
    const uploads: Blob[] = [];
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      if (!url.startsWith('/api/voice/transcribe')) return { ok: true, json: async () => ({}) };
      uploads.push(init.body as Blob);
      if (uploads.length === 1) throw new Error('Offline');
      return { ok: true, json: async () => ({ text: 'recovered words' }) };
    });
    const recorder = await record();
    await act(async () => { recorder.stop(); recorder.deliver(); });
    const retry = () => [...document.querySelectorAll('button')].find(button => button.textContent === 'Try again');
    expect(retry()).toBeTruthy();
    expect(uploads).toHaveLength(1);
    await act(async () => { retry()!.click(); });
    expect(uploads).toHaveLength(2);
    expect(uploads[1]).toBe(uploads[0]);
    expect(Recorder.latest).toBe(recorder);
    expect(retry()).toBeUndefined();
    expect(document.querySelector('textarea')?.value).toContain('recovered words');
  });

  it('keeps the first and final buffers for a retry only in the original chat after unmount', async () => {
    const uploads: Blob[] = [];
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      if (!url.startsWith('/api/voice/transcribe')) return { ok: true, json: async () => ({}) };
      uploads.push(init.body as Blob);
      return { ok: false, json: async () => ({ reason: 'rate_limit' }) };
    });
    const recorder = await record();
    recorder.ondataavailable?.({ data: new Blob([audio]) });
    const original = current;
    app.unmount();
    current = { ...original, id: 'other-chat' };
    app = mount(tree());
    await act(async () => { recorder.deliver(); });
    expect(uploads[0]?.size).toBe(2 * audio.length);
    expect(document.body.textContent).not.toContain('Try again');
    app.unmount();
    current = original;
    app = mount(tree());
    expect(document.body.textContent).toContain('Try again');
    const discard = document.querySelector<HTMLButtonElement>('button[aria-label="Discard recording"]');
    await act(async () => { discard?.click(); });
    expect(document.body.textContent).not.toContain('Try again');
    expect(uploads).toHaveLength(1);
  });

  it.each(['late', 'final'])('keeps only whole buffers for Retry when a %s buffer exceeds the upload limit', async phase => {
    const uploads: Blob[] = [];
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      if (!url.startsWith('/api/voice/transcribe')) return { ok: true, json: async () => ({}) };
      uploads.push(init.body as Blob);
      if (uploads.length === 1) throw new Error('Offline');
      return { ok: true, json: async () => ({ text: 'recovered words' }) };
    });
    const recorder = await record();
    const prefix = new Blob([new Uint8Array(4 * 1024 * 1024 - 256 * 1024)]);
    await act(async () => {
      recorder.ondataavailable?.({ data: prefix });
      if (phase === 'final') recorder.stop();
      recorder.ondataavailable?.({ data: new Blob([new Uint8Array(256 * 1024 + 1)]) });
    });
    expect(recorder.state).toBe('inactive');
    await act(async () => { recorder.deliver(); });
    expect(uploads.map(clip => clip.size)).toEqual([prefix.size]);
    const retry = [...document.querySelectorAll('button')].find(button => button.textContent === 'Try again');
    expect(retry).toBeTruthy();
    await act(async () => { retry!.click(); });
    expect(uploads[1]).toBe(uploads[0]);
    expect(document.querySelector('textarea')?.value).toContain('recovered words');
  });

  it('stops short of the upload ceiling when the encoder ignores the requested rate', async () => {
    const uploads: Blob[] = [];
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      if (!url.startsWith('/api/voice/transcribe')) return { ok: true, json: async () => ({}) };
      uploads.push(init.body as Blob);
      return { ok: true, json: async () => ({ text: 'all words' }) };
    });
    const recorder = await record();
    const data = new Blob([new Uint8Array(4 * 1024 * 1024 - 128 * 1024)]);
    await act(async () => { recorder.ondataavailable?.({ data }); });
    expect(recorder.state).toBe('inactive');
    await act(async () => { recorder.deliver(); });
    expect(uploads.map(clip => clip.size)).toEqual([data.size + audio.length]);
  });
});

describe('dictation capture lifetime', () => {
  it.each(['release', 'pending release', 'leave chat', 'close window', 'lost device', 'recorder error', 'start error', 'stop error'])('%s ends the track', async (reason) => {
    const track = { stop: vi.fn(), onended: null as (() => void) | null };
    let grant!: () => void;
    navigator.mediaDevices.getUserMedia = vi.fn(async () => {
      if (reason === 'pending release') await new Promise<void>(resolve => { grant = resolve; });
      return { getTracks: () => [track] } as unknown as MediaStream;
    });
    if (reason === 'start error') vi.spyOn(Recorder.prototype, 'start').mockImplementation(() => { throw new Error('start'); });
    if (reason === 'stop error') vi.spyOn(Recorder.prototype, 'stop').mockImplementation(() => { throw new Error('stop'); });
    const button = document.querySelector<HTMLButtonElement>('button[aria-label="Hold to talk"]')!;
    const press = (type: string) => button.dispatchEvent(new MouseEvent(type, { bubbles: true }));
    await act(async () => { press('pointerdown'); });
    expect(navigator.mediaDevices.getUserMedia).toHaveBeenCalledOnce();
    await act(async () => {
      switch (reason) {
        case 'pending release': press('pointerup'); grant(); break;
        case 'release': case 'stop error': press('pointerup'); break;
        case 'leave chat': current = { ...current, id: 'another' }; app.rerender(tree()); break;
        case 'close window': window.dispatchEvent(new Event('pagehide')); break;
        case 'lost device': track.onended?.(); break;
        case 'recorder error': (Recorder.latest as unknown as MediaRecorder).onerror?.(new ErrorEvent('error')); break;
      }
    });
    expect(track.stop).toHaveBeenCalledOnce();
    if (reason.includes('error')) expect(document.querySelector('[aria-label="Hold to talk"]')).toBeTruthy();
  });
});

it('recorder error delivers the final audio to the draft once', async () => {
  const recorder = await record();
  recorder.state = 'inactive';
  await act(async () => {
    (recorder as unknown as MediaRecorder).onerror?.(new ErrorEvent('error'));
    recorder.deliver();
  });
  expect(urls).toHaveLength(1);
  await vi.waitFor(() => expect(document.querySelector<HTMLTextAreaElement>('textarea')?.value).toBe(CLEAN));
  expect(urls).toHaveLength(1);
});
