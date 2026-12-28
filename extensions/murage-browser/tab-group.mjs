// SPDX-License-Identifier: AGPL-3.0-or-later
// Pure builder for the title and colour of a Murage tab group (spec 4.1, 9.1).
// No bot id ever reaches a title: only the display name the owner gave the bot.
export const GROUP_COLOR = 'orange';
// Chrome's nine tab group colours (light theme RGB). A group takes the one nearest the bot's own colour (journey 1024, section 20).
export const TAB_GROUP_RGB = { grey: [95, 99, 104], blue: [26, 115, 232], red: [217, 48, 37], yellow: [249, 171, 0], green: [30, 142, 62],
  pink: [208, 24, 132], purple: [161, 66, 244], cyan: [0, 123, 131], orange: [250, 144, 62] };
export const TAB_GROUP_COLORS = Object.keys(TAB_GROUP_RGB);
export function hexRgb(hex) {
  const m = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(typeof hex === 'string' ? hex : '');
  return m ? m.slice(1).map(h => parseInt(h, 16)) : undefined;
}
// The nearest of Chrome's nine (or of `among`) to a #rrggbb colour; Murage orange when the bot has no (valid) colour.
export function nearestGroupColor(hex, among = TAB_GROUP_COLORS) {
  const rgb = hexRgb(hex);
  if (!rgb) return GROUP_COLOR;
  let best = GROUP_COLOR, distance = Infinity;
  for (const name of among) {
    const d = TAB_GROUP_RGB[name].reduce((sum, c, i) => sum + (c - rgb[i]) ** 2, 0);
    if (d < distance) { best = name; distance = d; }
  }
  return best;
}
// Chrome truncates long group titles; keep the whole title within this many characters.
export const MAX_TITLE = 40;

const ENGLISH = {
  groupTitle: 'Murage',
  groupTitleBot: 'Murage · $1',
  groupSuffixPaused: 'paused',
  groupSuffixStopped: 'stopped',
  groupSuffixYourTurn: 'your turn',
  groupSuffixFull: 'full',
  groupSuffixWorking: 'working',
  groupSuffixDone: 'done',
};

export function message(i18n, key, substitution) {
  let text = '';
  try { text = i18n?.getMessage?.(key, substitution === undefined ? undefined : [substitution]) ?? ''; } catch { text = ''; }
  if (typeof text === 'string' && text.trim()) return text;
  const fallback = ENGLISH[key] ?? key;
  return substitution === undefined ? fallback : fallback.replace('$1', substitution);
}

const fit = (text, room) => { const chars = [...text]; return chars.length > room ? `${chars.slice(0, Math.max(1, room - 1)).join('').trimEnd()}…` : text; };
const plain = value => String(value ?? '').replace(/\s+/g, ' ').trim();
// state: 'active' | 'paused' | 'stopped'. yourTurn / full: booleans. activity: 'working' | 'done' | undefined.
// A group is one chat's: it is titled with the bot's name and the chat's ("Sable · Main chat"), then the state word. Without a chat name
// (an older app) the bot's name stands alone; `Murage` only for a nameless binding. When the title is too long the names share what
// the state word leaves. showBot is kept for older callers and no longer changes the title.
export function groupTitle({ botName, conversation, showBot = false, state, yourTurn = false, full = false, activity } = {}, i18n) {
  const suffixes = [];
  if (state === 'stopped') suffixes.push(message(i18n, 'groupSuffixStopped'));
  else if (state === 'paused' && !yourTurn) suffixes.push(message(i18n, 'groupSuffixPaused'));
  if (yourTurn) suffixes.push(message(i18n, 'groupSuffixYourTurn'));
  if (full) suffixes.push(message(i18n, 'groupSuffixFull'));
  if (activity === 'working') suffixes.push(message(i18n, 'groupSuffixWorking'));
  else if (activity === 'done') suffixes.push(message(i18n, 'groupSuffixDone'));
  // The catalogue's words carry their own dot (" · paused"): one is enough.
  const tail = suffixes.map(s => ` · ${s.replace(/^[\s·]+/, '')}`).join('');
  const name = plain(botName), chat = plain(conversation), room = Math.max(1, MAX_TITLE - tail.length);
  if (!name) return `${message(i18n, 'groupTitle')}${tail}`.slice(0, MAX_TITLE);
  if (!chat || room < 9) return `${fit(name, room)}${tail}`.slice(0, MAX_TITLE);
  const both = room - 3, bot = fit(name, Math.max(Math.floor(both / 2), both - [...chat].length));
  return `${bot} · ${fit(chat, both - [...bot].length)}${tail}`;
}

export const groupColor = botColor => nearestGroupColor(botColor);

// Grey is for a stopped task, so a live chat never gets it.
export const GROUP_COLOR_ORDER = ['orange', 'blue', 'green', 'purple', 'cyan', 'pink', 'yellow', 'red'];
/** A live chat's colour: the one nearest the bot's own if no other group of the window has it, else the next free one in the order
 * after it; with all eight taken, the one the fewest groups have. `taken` holds the colours of the window's other groups. */
export function pickGroupColor(botColor, taken = []) {
  const at = GROUP_COLOR_ORDER.indexOf(nearestGroupColor(botColor, GROUP_COLOR_ORDER));
  const order = [...GROUP_COLOR_ORDER.slice(at), ...GROUP_COLOR_ORDER.slice(0, at)];
  const uses = name => taken.filter(c => c === name).length;
  return order.reduce((best, name) => uses(name) < uses(best) ? name : best);
}
