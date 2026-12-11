// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it } from "vitest";
import { OwnWriteCard } from "./OwnWriteCard";
import { setLocale, t } from "../lib/i18n";
import { ownWriteCard } from "../../server/own-write-holds";
import { isPendingApprovalMessage } from "../lib/pending-approval";
import type { Message } from "../state/store";
const message = (state: NonNullable<NonNullable<Message['card']>['writer']>['state'] = 'waiting', restored = false): Message => ({
  id: 'own-writer-card-hold', at: 1, role: 'bot', kind: 'options', card: { kind: 'own-write', title: 'Review this change', subtitle: 'W-ABC123', options: ['Allow', "Don't allow"], requestId: 'own-hold',
    writer: { version: 1, holdId: 'hold', stateRevision: 1, state, tool: 'update_bot', bodyHash: 'hash', ref: 'W-ABC123', detail: '{"role":"Reviewed role"}', ...(restored ? { restored: true } : {}) } },
});
afterEach(async () => { await setLocale('en'); });
it.each(['en','de','es','fr','hi','ja','pt-br','zh'])('renders a translated review with two touch targets in %s', async locale => {
  await setLocale(locale);
  const row = message(), html = renderToStaticMarkup(createElement(OwnWriteCard, { threadId: 'thread', message: row }));
  expect(html).toContain('W-ABC123'); expect(html).toContain('Reviewed role');
  expect(html.match(/<button /g)).toHaveLength(2); expect(html.match(/min-h-11/g)).toHaveLength(2);
  expect(html).not.toContain('ownWrite.'); expect(isPendingApprovalMessage(row)).toBe(false);
});
it.each(['approved','applying','applied','declined','expired','unknown'] as const)('terminal or claimed %s cards offer no new decision', state => {
  expect(renderToStaticMarkup(createElement(OwnWriteCard, { threadId: 'thread', message: message(state) }))).not.toContain('<button');
});
it('a restored waiting card offers only decline', () => {
  const html = renderToStaticMarkup(createElement(OwnWriteCard, { threadId: 'thread', message: message('waiting', true) }));
  expect(html.match(/<button /g)).toHaveLength(1); expect(html).toContain('backup'); expect(html).not.toContain('>Allow<');
});
// q1026-smallux A46 (SC-ACT B2, DESIGN-1019-SC-ACTIVATE-R3-r2.md:88): the card the server builds for a writer proposal reads as labelled,
// localized fields. No JSON braces, quoted keys or body field names reach the owner, and a long instruction stays fully visible.
const longInstruction = Array.from({ length: 60 }, (_, i) => `Step ${i + 1}: keep the fixture reply short.`).join('\n');
const proposal = (): Message => {
  const writer = ownWriteCard({ id: 'hold', botId: 'bot', threadId: 'thread', generation: 'g', tool: 'update_bot', bodyHash: 'hash', bodyPresent: true,
    body: { botId: 'bot', instructions: longInstruction, modelSelection: { instanceId: 'fixture-engine', model: 'fixture-model' }, args: { notify: true, tags: ['alpha', 'beta'] } },
    frozen: { principal: { kind: 'owner' } as never, writeKeys: [], targetName: 'Fixture bot' }, ref: 'W-ABC123', state: 'waiting', revision: 1,
    restoreToken: null, createdAt: 1, updatedAt: 1, deadline: null, receipt: null, result: null });
  return { ...message(), card: { ...message().card!, writer } };
};
const text = (html: string) => html.replace(/<[^>]+>/g, '\n').replace(/&quot;/g, '"').replace(/&#x27;/g, "'").replace(/&amp;/g, '&');
it.each(['en', 'de'])('A46 W-B2 a writer proposal shows labelled fields, never raw JSON (%s)', async locale => {
  await setLocale(locale);
  const shown = text(renderToStaticMarkup(createElement(OwnWriteCard, { threadId: 'thread', message: proposal() })));
  for (const raw of ['{', '}', '"modelSelection"', 'modelSelection', 'args', '"instructions"']) expect(shown, `card text must not show ${raw}`).not.toContain(raw);
  // Sean YES :14985: an inner field names its parent first and no longer borrows the top-level Model label; a list is one item per line.
  expect(shown).toContain('Model selection: Model'); expect(shown).toContain('fixture-model');
  expect(shown).toContain(t('settings.bot.identity.instructions')); expect(shown).toContain(t('settings.l6.usage.colBot')); expect(shown).toContain('Fixture bot');
  expect(shown).toContain(t('learningScreen.yes')); expect(shown).toContain('alpha\nbeta');
  expect(shown, 'the long instruction stays fully visible').toContain('Step 60: keep the fixture reply short.');
});
it('A46 W-B2b a proposal that clears a field shows the field with None, never hides it', async () => {
  await setLocale('en');
  const row = proposal(), writer = row.card!.writer!;
  const cleared: Message = { ...row, card: { ...row.card!, writer: { ...writer, detail: JSON.stringify({ instructions: '', role: null, tags: [] }) } } };
  const shown = text(renderToStaticMarkup(createElement(OwnWriteCard, { threadId: 'thread', message: cleared })));
  expect(shown, 'a wipe of the instructions must be visible').toContain(t('settings.bot.identity.instructions'));
  expect(shown).toContain('Role'); expect(shown).toContain('Tags');
  expect(shown.match(new RegExp(t('projects.sheet.none'), 'g'))).toHaveLength(3);
});
it('A46 W-B2c a body field named like an object built-in keeps its own label', async () => {
  await setLocale('en');
  const row = proposal(), writer = row.card!.writer!;
  const odd: Message = { ...row, card: { ...row.card!, writer: { ...writer, detail: JSON.stringify({ constructor: 'Fixture value', toString: 'Other value' }) } } };
  const shown = text(renderToStaticMarkup(createElement(OwnWriteCard, { threadId: 'thread', message: odd })));
  expect(shown, 'the label must be the field name, never blank').toContain('Constructor'); expect(shown).toContain('To string');
});
// q1026-smallux COPY (MAIN-RULING SEAN YES :14985 on COPY-FOR-SEAN :14897, both items verbatim).
// (1) B2 effect sentence: one fixed line right under the title while the owner can still allow the change.
const EFFECT_EN = 'If you allow this, your bot makes the change shown below. Nothing changes until you allow it.';
it.each(['en','de','es','fr','hi','ja','pt-br','zh'])('COPY-B2 a waiting card says what allowing does, under the title (%s)', async locale => {
  await setLocale(locale);
  const shown = text(renderToStaticMarkup(createElement(OwnWriteCard, { threadId: 'thread', message: message() })));
  if (locale === 'en') expect(shown, 'Sean-approved sentence verbatim').toContain(EFFECT_EN);
  else expect(shown, 'translated, not the English fallback').not.toContain(EFFECT_EN);
  const effect = shown.indexOf(t('ownWrite.effect'));
  expect(effect, 'the effect sentence is shown and translated').toBeGreaterThan(shown.indexOf(t('ownWrite.title')));
  expect(effect, 'right under the title, before the state line').toBeLessThan(shown.indexOf(t('ownWrite.waiting')));
  expect(shown).not.toContain('ownWrite.');
});
it.each(['approved','applying','applied','declined','expired','unknown'] as const)('COPY-B2 a %s card no longer offers the effect sentence', async state => {
  await setLocale('en');
  expect(text(renderToStaticMarkup(createElement(OwnWriteCard, { threadId: 'thread', message: message(state) })))).not.toContain(EFFECT_EN);
});
it('COPY-B2 a restored card, which cannot be allowed, does not say "if you allow this"', async () => {
  await setLocale('en');
  expect(text(renderToStaticMarkup(createElement(OwnWriteCard, { threadId: 'thread', message: message('waiting', true) })))).not.toContain(EFFECT_EN);
});
// (2) nested fields are labelled parent first in words; the short reviewed labels are for top-level fields only; a list shows one item per line.
const labelled = (html: string) => [...html.matchAll(/<dt[^>]*>([^<]*)<\/dt><dd[^>]*>([^<]*)<\/dd>/g)].map(([, label, value]) => [text(label!), text(value!)]);
it.each(['en', 'de'])('COPY-NESTED an inner field names its parent first and never borrows a top-level label (%s)', async locale => {
  await setLocale(locale);
  const row = proposal(), writer = row.card!.writer!;
  const nested: Message = { ...row, card: { ...row.card!, writer: { ...writer, detail: JSON.stringify({ name: 'Top name', target: 'Fixture bot',
    modelSelection: { instanceId: 'fixture-engine', model: 'fixture-model', effort: 'high' }, route: { target: 'fixture-place', name: 'Inner name' },
    tags: ['alpha', 'beta'], args: { notify: true, steps: ['one', 'two', 'three'] } }) } } };
  const fields = labelled(renderToStaticMarkup(createElement(OwnWriteCard, { threadId: 'thread', message: nested })));
  expect(fields).toEqual([
    [t('settings.bot.identity.name'), 'Top name'], [t('settings.l6.usage.colBot'), 'Fixture bot'],
    ['Model selection: Instance id', 'fixture-engine'], ['Model selection: Model', 'fixture-model'], ['Model selection: Effort', 'high'],
    ['Route: Target', 'fixture-place'], ['Route: Name', 'Inner name'],
    ['Tags', 'alpha\nbeta'], ['Args: Notify', t('learningScreen.yes')], ['Args: Steps', 'one\ntwo\nthree'],
  ]);
});
