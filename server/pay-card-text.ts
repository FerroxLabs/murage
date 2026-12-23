// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The pay card's in-page read and its refusal texts, alone in a module with no imports. pay-press-guard.ts builds its guard source from it at load, and
// pay-card.ts -> pay-owner-step.ts -> browser-extension-service.ts -> pay-press-guard.ts is an import cycle: read from pay-card.ts, the
// constant was not yet initialised when the guard was built whenever pay-card.ts (or the executor) was loaded first from source, and
// the executor's PAY_TEXT.once at load had the same fault when pay-card.ts came first.
// Owners: as server/pay-card.ts (q1024-paybuild); pay-card.ts re-exports both unchanged.

/** Read in Murage's isolated world: the title, the visible order summary, every visible amount with its label, and a
 *  digest of ALL visible text of the document plus the link addresses (computed inside the page, never sent out whole).
 *  FABLE/ASTRA/OPUS adf932ab28 (class, DECISIONS #43): after the read amounts are taken off a line, a number left on it is an amount Murage
 *  cannot read (hand-off) when it has a mark or space between digits or 3+ digits, sits on a line with a money word, or touches a 1-3 letter
 *  word or code (kr, zł, Rs., usd, 円); only a 1-2 digit count by a longer word ("2 items") or ×N on a money line stays unread. */
export const PAY_PAGE_EXPRESSION = `(()=>{/*murage-pay-page*/
const vis=e=>{const s=getComputedStyle(e);return s.display!=='none'&&s.visibility!=='hidden'&&e.getClientRects().length>0;};
const text=(document.body&&document.body.innerText)||'';
let h=2166136261;const mix=s=>{for(let i=0;i<s.length;i++){h^=s.charCodeAt(i);h=Math.imul(h,16777619)>>>0;}};
mix(text);for(const a of document.querySelectorAll('a[href]'))if(vis(a))mix(a.href);
const order=[...document.querySelectorAll('[data-order-summary],[class*="order-summary"],[id*="order-summary"],[aria-label*="order summary" i]')].filter(vis).map(e=>e.innerText).join(' ').slice(0,2000);
const amounts=[];const re=/(?:[$€£¥₹]|[A-Z]{3})\\s*\\d(?:[^\\s\\p{L}]|\\s(?=\\d))*|\\d(?:[^\\s\\p{L}]|\\s(?=\\d))*\\s*(?:[$€£¥₹]|[A-Z]{3})(?!\\s*\\d)/gu;
const money=/(?:^|[^\\p{L}])(?:total|due|charge|amount|pay|price|cost|fee|tax|vat|gst|ship|subtotal|balance|sum|bill|owe|dollar|euro|pound|yen|yuan|rupee|franc|kron|zł|zlot|złot|peso|real|reais|rand|won|lira|lei|forint|korun|ringgit|baht|dong|dinar|dirham|riyal|rial|shekel|rubl|roubl|hryvn|naira|cedi|shilling)/iu;
const unread=(rest,line)=>/\\p{Sc}/u.test(rest)||/\\p{Nd}/u.test(rest)&&(/\\p{Nd}(?:[^\\s\\p{L}\\p{Nd}]+|\\s+)\\p{Nd}|\\p{Nd}{3}/u.test(rest)||money.test(line)&&/\\p{Nd}/u.test(rest.replace(/×\\s?\\p{Nd}{1,2}(?!\\p{Nd})/gu,''))||/(?:^|[^\\p{L}])\\p{L}{1,3}\\.?[\\s:()\\-]*\\p{Nd}|\\p{Nd}[\\s:()\\-]*\\p{L}{1,3}(?!\\p{L})/u.test(rest));
for(const line of text.normalize('NFKC').split('\\n')){const m=line.match(re);if(m)for(const v of m)amounts.push({label:line.replace(v,'').trim().slice(0,60),value:v.trim()});
if(unread((m||[]).reduce((rest,v)=>rest.replace(v,' '),line),line))amounts.push({label:'',value:'an amount Murage cannot read'});if(amounts.length>=64){amounts.push({label:'',value:'more amounts than Murage reads'});break;}}
return JSON.stringify({title:document.title.slice(0,200),order,amounts,digest:h.toString(16)});})()`;
export const PAY_TEXT = {
  denied: 'NOT DONE: the owner said no to this payment. Nothing was pressed. Do not try another way to pay.',
  changed: 'NOT DONE: the page changed after the owner approved (tab, page, button, terms or amount). Nothing was pressed. Try the step again so they can see the new details.',
  releaseChanged: 'NOT DONE: the page changed after the owner approved, while the button was being pressed. The pay button may have been pressed. Check the page before anything else is done, and do not press it again.',
  mayBePressed: 'NOT DONE: this step stopped after the pay button press had started. The pay button may have been pressed. Check the page before anything else is done, and do not press it again.',
  expired: 'NOT DONE: the owner did not answer in time. Nothing was pressed.',
  closed: 'NOT DONE: the settings or the turn changed while the owner was deciding. Nothing was pressed.',
  notPressed: 'NOT DONE: the page was not ready for the press in time. Nothing was pressed. Try the step again.',
  single: 'NOT DONE: a payment or agreement button is pressed with one single click only. Use a single click.',
  once: 'NOT DONE: the owner approved one press of this button, and it was pressed. A second press needs a new approval.',
} as const;
