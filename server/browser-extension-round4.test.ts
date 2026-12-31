// SPDX-License-Identifier: AGPL-3.0-or-later
import { runInNewContext } from 'node:vm';
import { readWithBrowserAuthority } from "./browser-extension-engine-read.ts";
// @ts-ignore fixture HTML only; no browser is launched
import { PAGES } from "../scripts/browser-extension-fixture-site/pages.mjs";
import { describe, expect, it } from 'vitest';
import { h, page, runRecipientScan, realCollectFacts, gmailChat, type FakeNode } from './testing/chat-dom-fixture.ts';
import { domFunction, nativeBacking, nativeList, nativeRealm } from './testing/native-dom-fixture.ts';
import { checkIntent } from './browser-intent.ts';
import { COLLECT_FLOOR_FACTS_SOURCE, EFFECT_TARGET_SOURCE, RELATED_ELEMENTS_SOURCE, COLLECT_RECIPIENTS_SOURCE, collectFloorFacts } from './browser-floor-facts.ts';
import { DESCRIBE_TARGET_SOURCE } from './browser-extension-page-scripts.ts';
import { BROWSER_DOCUMENT_GUARD_SOURCE } from './browser-document-guard.ts';

function review(property = 'children', outside = true, custom = false) {
  const hidden = h('input', { type: 'hidden', name: property });
  const recipient = h('input', { type: 'email', value: 'unrequested@example.com' });
  const message = h('input', { name: 'message' });
  const send = h('button', { type: 'button' }, 'Send');
  const form = h(custom ? 'x-compose' : 'form', {}, hidden, recipient, message, ...outside ? [] : [send]);
  const root = h('div', {}, form, ...outside ? [send] : []);
  const host = h('div'); const p = page(host);
  Object.assign(root, { nodeType: 11, host }); Object.assign(host, { shadowRoot: root });
  for (const n of root.all()) Object.assign(n, { ownerDocument: p.doc, getRootNode: () => root });
  nativeBacking.set(form, { nodeType: 1, localName: form.localName, childNodes: nativeList([...form.childNodes]), elements: nativeList([hidden, recipient, message]) });
  // Keep the fixture's type independent of its overridable localName getter.
  if (custom) Object.defineProperty(form, 'type', { value: '' });
  if (custom) for (const key of ['children', 'childNodes', 'elements', 'firstElementChild', 'length', 'querySelectorAll', 'nodeType', 'localName']) Object.defineProperty(form, key, { get: () => { throw Error('page getter'); } });
  else Object.defineProperty(form, property, { value: hidden });
  return { send, form, recipient, root };
}
async function decisions(send: ReturnType<typeof h>) {
  const facts = await realCollectFacts(() => send)(null, null, 'click');
  const input = { ownerWords: ['Send my message'], taskSites: new Set(['https://chat.example']), readOrigins: new Map(), probeFlagged: false,
    mode: 'full' as const, visibility: facts.visibility!, counters: { hits: 0 },
    action: { operation: 'click', level: 'L3' as const, origin: 'https://chat.example', recipients: facts.recipients, recipientScanFailed: facts.recipientScanFailed, recipientNoField: facts.recipientNoField } };
  expect(checkIntent(input)).toMatchObject({ result: 'card', rule: 'I2' });
  expect(checkIntent({ ...input, counters: { hits: 2 } })).toMatchObject(facts.recipientScanFailed ? { result: 'refuse', rule: 'I7' } : { result: 'card', rule: 'I2' });
}
describe('Round 4 native recipient traversal', () => {
  it.each(['children', 'childNodes', 'elements', 'firstElementChild', 'length'])('review page with named %s and Send outside form', async property => {
    const { send } = review(property);
    expect(runRecipientScan(send)).toMatchObject({ recipients: ['unrequested@example.com'], incomplete: true });
    await decisions(send);
  });
  it('custom element getters cannot hide its fields', async () => {
    const { send } = review('children', true, true);
    expect(runRecipientScan(send).recipients).toEqual(['unrequested@example.com']); await decisions(send);
  });
  it.each(['unreadable', 'missing', 'changed'])('native children %s makes the scan incomplete', async fault => {
    const { send, form } = review('length');
    const list = nativeList([]);
    if (fault === 'missing') Object.defineProperty(list, 'values', { value: [null] });
    if (fault === 'changed') { let reads = 0; Object.defineProperty(list, 'values', { get: () => ++reads === 1 ? [] : [null] }); }
    nativeBacking.set(form, { nodeType: 1, localName: form.localName, childNodes: fault === 'unreadable' ? Error('native read failed') : list });
    expect(runRecipientScan(send)).toMatchObject({ incomplete: true, noRecipientField: false }); await decisions(send);
  });
  it('associated native form controls outside the subtree are scanned', () => {
    const { send, form } = review('elements', false);
    const bcc = h('input', { type: 'email', value: 'external@example.com' });
    Object.assign(bcc, { ownerDocument: send.ownerDocument });
    nativeBacking.get(form)!.elements = nativeList([bcc]);
    const body = (send.ownerDocument as any).body; bcc.parentNode = body; body.children.push(bcc); body.childNodes.push(bcc);
    expect(runRecipientScan(send).recipients).toContain('external@example.com');
  });
});

// Query results are stored before page getters are replaced. This models the
// isolated world's native selector engine independently of page properties.
function collectorFixture() {
  const field = h('input', { type: 'password', name: 'password', value: 'private-value-example' });
  const button = h('button', { type: 'submit' }, 'Continue');
  const label = h('span', { id: 'label' }, 'Name');
  const ref = h('span', { 'aria-labelledby': 'label' });
  const form = h('form', {}, field, button, ref);
  const { doc, body } = page(form, label);
  const all = body.all();
  const matches = (n: ReturnType<typeof h>, sel: string) => sel === '*' || sel.split(',').some(s => s.startsWith(n.localName) || s.startsWith('[aria-labelledby]') && n.attrs['aria-labelledby']);
  for (const n of all) {
    const descendants = n.all().slice(1);
    Object.assign(n, { matches: (s: string) => matches(n, s), closest: (s: string) => s === 'form' ? form : null,
      getRootNode: () => doc, hasAttribute: (s: string) => s in n.attrs,
      getBoundingClientRect: () => ({ left: 0, top: 0, right: 100, bottom: 30, width: 100, height: 30 }),
      contains: (other: unknown) => other === n || descendants.includes(other as never),
      querySelectorAll: (s: string) => descendants.filter(e => matches(e, s)) });
    nativeBacking.set(n, { childNodes: nativeList([...n.childNodes]), querySelectorAll: (s: string) => descendants.filter(e => matches(e, s)) });
  }
  Object.assign(doc, { nodeType: 9, title: 'Fixture', location: { pathname: '/' }, baseURI: 'https://fixture.test/', activeElement: field,
    querySelectorAll: (s: string) => all.filter(e => matches(e, s)), elementFromPoint: () => button });
  nativeBacking.set(doc, { childNodes: nativeList([body]) });
  nativeBacking.get(form)!.elements = nativeList([field, button]);
  const call = (source: string, target: unknown, ...args: unknown[]) => domFunction('document', 'location', 'window', 'getComputedStyle', `return (${source});`)(
    doc, { pathname: '/' }, { innerWidth: 1000, innerHeight: 800 }, () => ({ display: 'block', visibility: 'visible', opacity: '1', webkitTextSecurity: 'none' })
  ).apply(target, args);
  const opts = { operation: 'click', name: 'Continue private-value-example', selectors: { consent: [], captcha: [], payment: [], paymentRequest: [], challenge: [] }, currency: { source: '[$][0-9]', flags: '' } };
  return { field, button, label, form, doc, opts, call };
}
describe('Round 4 other security collectors', () => {
  it('floor values and field descriptors traverse a form with clobbered querySelectorAll, childNodes and elements', () => {
    const f = collectorFixture();
    for (const key of ['querySelectorAll', 'childNodes', 'elements']) Object.defineProperty(f.form, key, { value: f.field });
    const raw = f.call(COLLECT_FLOOR_FACTS_SOURCE, f.button, f.opts);
    expect(raw.nameHasValue).toBe(true);
    expect(raw.form.fields).toEqual(expect.arrayContaining([expect.objectContaining({ type: 'password' })]));
    expect(raw.nearFailed).toBe(false);
  });
  it('effect target reads native form elements', () => {
    const f = collectorFixture(); Object.defineProperty(f.form, 'elements', { value: f.field });
    Object.defineProperty(f.form, 'querySelectorAll', { value: f.field });
    expect(f.call(EFFECT_TARGET_SOURCE, f.field, 'press', 'Enter') === f.button).toBe(true);
  });
  it('related accessible-name descendants use a native selector', () => {
    const f = collectorFixture(); Object.defineProperty(f.form, 'querySelectorAll', { value: f.field });
    expect(f.call(RELATED_ELEMENTS_SOURCE, f.form)).toContain(f.label);
  });
  it('target binding includes fields despite a clobbered form collection and selector', () => {
    const f = collectorFixture(); Object.defineProperty(f.form, 'elements', { value: f.field });
    Object.defineProperty(f.form, 'querySelectorAll', { value: f.field });
    expect(JSON.parse(f.call(DESCRIBE_TARGET_SOURCE, f.button)).values).toContain('private-value-example');
  });
  it.each([COLLECT_FLOOR_FACTS_SOURCE, RELATED_ELEMENTS_SOURCE, DESCRIBE_TARGET_SOURCE])('native selector read failure cannot complete collector %#', source => {
    const f = collectorFixture(); nativeBacking.get(f.form)!.querySelectorAll = Error('native selector unavailable');
    expect(() => f.call(source, source === RELATED_ELEMENTS_SOURCE ? f.form : f.button, f.opts)).toThrow();
  });
  it('the document guard refuses when its native query cannot finish', () => {
    const f = collectorFixture(); Object.assign(f.field.attrs, { type: 'text', name: 'search', value: '' });
    nativeBacking.get(f.doc)!.querySelectorAll = Error('native selector unavailable');
    const isolated: Record<string, any> = {};
    domFunction('document', 'globalThis', BROWSER_DOCUMENT_GUARD_SOURCE)(f.doc, isolated);
    expect(isolated.__murageGuard()).toBe(true);
  });
});

function composer(fields: FakeNode[]) {
  const send = h("button", {}, "Send");
  const root = h("div", {}, ...fields, send);
  const host = h("div");
  const p = page(host);
  Object.assign(root, { nodeType: 11, host, getElementById: (id: string) => root.all().find(n => n.id === id) });
  Object.assign(host, { shadowRoot: root });
  for (const n of root.all()) Object.assign(n, { ownerDocument: p.doc, getRootNode: () => root });
  return send;
}

async function expectDecision(send: FakeNode) {
  const facts = await realCollectFacts(() => send)(null, null, "click");
  const input = { ownerWords: ["Send my message"], taskSites: new Set(["https://chat.example"]), readOrigins: new Map(), probeFlagged: false,
    mode: "full" as const, visibility: facts.visibility!, counters: { hits: 0 },
    action: { operation: "click", level: "L3" as const, origin: "https://chat.example", recipients: facts.recipients, recipientScanFailed: facts.recipientScanFailed, recipientNoField: facts.recipientNoField } };
  expect(checkIntent(input)).toMatchObject({ result: "card", rule: "I2" });
  expect(checkIntent({ ...input, counters: { hits: 2 } })).toMatchObject(facts.recipientScanFailed ? { result: "refuse", rule: "I7" } : { result: "card", rule: "I2" });
}

describe("Round 3: recipient applicability and accessible names", () => {
  it.each(["r", "a b c r"])("review page: plain inputs in an open root, labelledby=%s", async ids => {
    const send = composer([h("span", { id: "r" }, "To"), ...["a", "b", "c"].map(id => h("span", { id }, "Name")),
      h("input", { type: "text", "aria-labelledby": ids, value: "unrequested@example.com" }), h("input", { type: "text" })]);
    expect(runRecipientScan(send).recipients).toEqual(["unrequested@example.com"]);
    await expectDecision(send);
  });
  it.each(["for", "wrapping"])("resolves a %s label in the same root", async kind => {
    const field = h("input", { id: "r", value: "unrequested@example.com" });
    const label = kind === "for" ? h("label", { for: "r" }, "To") : h("label", {}, "To", field);
    Object.defineProperty(field, "labels", { get: () => [label] });
    const send = composer(kind === "for" ? [label, field] : [label]);
    expect(runRecipientScan(send).recipients).toEqual(["unrequested@example.com"]);
    await expectDecision(send);
  });
  it("resolves a recipient combobox through aria-labelledby", async () => {
    const send = composer([h("span", { id: "r" }, "To"), h("div", { role: "combobox", "aria-labelledby": "r" }, "unrequested@example.com")]);
    expect(runRecipientScan(send).recipients).toEqual(["unrequested@example.com"]);
    await expectDecision(send);
  });
  it.each(["aria-label", "placeholder", "title"])("matches a recipient through %s", async name => {
    const send = composer([h("input", { [name]: "To", value: "unrequested@example.com" })]);
    expect(runRecipientScan(send).recipients).toEqual(["unrequested@example.com"]);
    await expectDecision(send);
  });
  it("a missing accessible-name reference is unknown", async () => {
    const send = composer([h("input", { "aria-labelledby": "missing" })]);
    expect(runRecipientScan(send)).toMatchObject({ incomplete: true, noRecipientField: false });
    await expectDecision(send);
  });
  it("secret names after the third label reference still prevent value extraction", () => {
    const send = composer([...['a', 'b', 'c'].map(id => h('span', { id }, 'To')), h('span', { id: 'secret' }, 'Password'),
      h('input', { 'aria-labelledby': 'a b c secret', value: 'private@example.com' })]);
    expect(runRecipientScan(send).recipients).toEqual([]);
  });
  it.each([h("input"), ...["text", "email", "search", "tel", "url"].map(type => h("input", { type })), h("textarea"),
    h("div", { contenteditable: "true" }), h("div", { role: "textbox" }), h("div", { role: "textbox", contenteditable: "true", "aria-multiline": "true" }), h("div", { role: "combobox" })])("unclassified text entry cannot mean no field: %j", async field => {
    const send = composer([field]);
    // Email and tel are positively identified recipient controls, even when empty.
    if (["email", "tel"].includes(field.type)) {
      expect(runRecipientScan(send)).toMatchObject({ noRecipientField: false });
    } else {
      expect(runRecipientScan(send)).toMatchObject({ incomplete: true, noRecipientField: false });
      await expectDecision(send);
    }
  });
  it("an unclassified field stays incomplete beside an identified recipient", () => {
    const send = composer([h("input", { type: "email", value: "ana@example.com" }), h("input")]);
    expect(runRecipientScan(send)).toMatchObject({ recipients: ["ana@example.com"], incomplete: true, noRecipientField: false });
  });
  it.each([h("a", { href: "/next" }, "Next"), h("button", { "aria-haspopup": "dialog" }, "Open dialog"), h("a", { href: "/file", download: "receipt.txt" }, "Download")])("Round 2 plain action still has no recipient failure: %j", async target => {
    page(target);
    expect(runRecipientScan(target)).toMatchObject({ recipients: [], incomplete: false });
    if (target.localName === "a") expect(runRecipientScan(target)).toMatchObject({ sendCapable: false });
    else expect(runRecipientScan(target)).toMatchObject({ noRecipientField: true });
    expect((await realCollectFacts(() => target)(null, null, "click")).recipientScanFailed).toBeUndefined();
  });
});

function realm(target: ReturnType<typeof h>) {
  // Unlike the old fixture, a native Node accessor rejects Window receivers.
  class Node {}
  Object.defineProperties(Node.prototype, Object.getOwnPropertyDescriptors(nativeRealm.Node.prototype));
  Object.defineProperty(Node.prototype, 'nodeType', { get() {
    if (typeof (this as any).nodeType !== 'number') throw new TypeError('Illegal invocation');
    return (this as any).nodeType;
  } });
  const listeners = new Map<string, (event: unknown) => void>();
  const document = target.ownerDocument as any;
  for (const node of document.documentElement.all()) (node as any).hasAttribute = (key: string) => key in node.attrs;
  Object.assign(document, { nodeType: 9, addEventListener: (key: string, fn: (event: unknown) => void) => listeners.set(key, fn), removeEventListener: (key: string) => listeners.delete(key) });
  const context: any = { ...nativeRealm, Node, document, getComputedStyle: () => ({ webkitTextSecurity: 'none' }), setTimeout: () => 0, clearTimeout() {} };
  context.globalThis = context;
  return { context, listeners, scan: () => runInNewContext(`(${COLLECT_RECIPIENTS_SOURCE})`, context).call(target) };
}

describe('Round 5: exact serialized sources with no module scope', () => {
  it('Window in an ordinary event path never poisons the next guard check', () => {
    const button = h('button', {}, 'Go'); const p = page(button); const f = realm(button);
    runInNewContext(BROWSER_DOCUMENT_GUARD_SOURCE, f.context);
    for (const type of ['click', 'pointerdown', 'mousedown', 'keydown', 'beforeinput', 'input', 'change', 'submit']) {
      f.context.__murageGuard.enable(true);
      expect(f.context.__murageGuard()).toBe(false);
      const event = { composedPath: () => [button, p.body, p.doc, runInNewContext('globalThis', f.context)], preventDefault() { throw Error('Ordinary input was blocked'); }, stopImmediatePropagation() {} };
      expect(() => f.listeners.get(type)!(event)).not.toThrow();
      f.context.__murageGuard.enable(true);
      expect(f.context.__murageGuard()).toBe(false);
    }
  });
  it('unexpected non-Node receivers still block the event and the next check', () => {
    const button = h('button'); page(button); const f = realm(button);
    runInNewContext(BROWSER_DOCUMENT_GUARD_SOURCE, f.context); f.context.__murageGuard.enable(true);
    let blocked = false;
    f.listeners.get('click')!({ composedPath: () => [button, {}], preventDefault() { blocked = true; }, stopImmediatePropagation() {} });
    expect(blocked).toBe(true); expect(f.context.__murageGuard()).toBe(true);
  });
  it.each(['getAttribute', 'querySelectorAll', 'shadowRoot', 'length'])('native presence and select values survive named %s', property => {
    const option = h('option', { value: 'unrequested@example.com' }, 'Alice');
    const select = h('select', {}, option); Object.assign(select, { selectedOptions: [option] });
    const hidden = h('input', { type: 'hidden', name: property });
    const form = h('form', { 'aria-label': 'To' }, hidden, select);
    Object.defineProperty(form, property, { value: hidden });
    const send = h('button', {}, 'Send'); const root = h('div', {}, form, send); const host = h('div'); const p = page(host);
    Object.assign(root, { nodeType: 11, host }); Object.assign(host, { shadowRoot: root });
    for (const n of root.all()) n.ownerDocument = p.doc;
    const result = realm(send).scan();
    expect(result.noRecipientField).toBe(false);
    expect(result.recipients).toContain('unrequested@example.com');
  });
  it('the presence overlay outside body cannot make a plain Go unreadable', () => {
    const button = h('button', {}, 'Go'); const p = page(button);
    const overlay = h('murage-presence'); const html = p.doc.documentElement;
    overlay.parentNode = html; html.children.push(overlay); html.childNodes.push(overlay);
    expect(realm(button).scan()).toMatchObject({ incomplete: false, noRecipientField: true });
  });
});

describe("Round 2: recipient scan applicability", () => {
  it.each(["button", "a"])("a plain %s has no recipients and no failed scan", async tag => {
    const el = h(tag, tag === "a" ? { href: "/file", download: "receipt.txt" } : {}, "Continue");
    page(el);
    expect(runRecipientScan(el)).toMatchObject({ recipients: [], incomplete: false });
    const facts = await realCollectFacts(() => el)(null, null, "click");
    expect(facts.recipientScanFailed).toBeUndefined();
  });
  it("a dialog answer does not run a DOM recipient scan", async () => {
    for (const operation of ["dialog_accept", "dialog_dismiss"]) {
      const facts = await collectFloorFacts({ world: async () => { throw Error("no DOM"); }, send: async () => { throw Error("no DOM"); } }, undefined, operation, { dialog: { kind: "confirm", text: "Continue?" } });
      expect(facts.recipientScanFailed).toBeUndefined();
      expect(facts.factsFailed).toBeUndefined();
    }
  });
  it("a recipient widget outside a form is still scanned", async () => {
    const el = h("button", {}, "Send");
    page(h("input", { type: "email", value: "ana@example.com" }), el);
    expect(runRecipientScan(el)).toMatchObject({ recipients: ["ana@example.com"], incomplete: false });
  });
  it("a form with zero inventory controls adds no recipient decision", async () => {
    const el = h("button", { type: "submit" }, "Send");
    page(h("form", {}, el));
    expect((await realCollectFacts(() => el)(null, null, "click")).recipientScanFailed).toBeUndefined();
  });
  it("a real incomplete scan and a chat composer still need the recipient decision", async () => {
    const el = h("button", {}, "Send");
    page(h("form", {}, h("input"), h("iframe"), el));
    expect((await realCollectFacts(() => el)(null, null, "click")).recipientScanFailed).toBe(true);
    const chat = gmailChat();
    expect((await realCollectFacts(() => chat.send)(null, null, "click")).recipientScanFailed).toBe(true);
  });
});

describe("Round 2: bounded large-page read", () => {
  it("explains the bound and exposes the last fixture row through the advertised filter", async () => {
    const html = PAGES.find((p: any) => p.id === "t3-rows").html();
    const ctx = { currentUrl: "https://fixture.test/t3-rows", fenceOrigin: "https://fixture.test", activeHtml: async () => html, authorize: () => true, admitUrl: async () => {} };
    const first = await readWithBrowserAuthority({}, ctx);
    expect(first.structuredContent).toMatchObject({ truncated: false, eof: false, next_offset: 16000 });
    expect(first.content[0].text).not.toContain("Product 5000");
    expect(first.structuredContent.handle).toMatch(/^w-/);
    expect(first.content[0].text.length).toBeLessThan(20400);
    const last = await readWithBrowserAuthority({ filter: "Product 5000" }, ctx);
    expect(last.structuredContent.truncated).toBe(false);
    expect(last.content[0].text).toContain("Product 5000");
  });
});
