// SPDX-License-Identifier: AGPL-3.0-or-later
import { about, ending, headings, intro, type BriefCard } from "./brief-tracker.ts";

export type Story = { topic: string; title: string; source: string; time: string; url: string; excerpt: string; why?: string };
export type BriefShape = "plain" | "paper" | "business";
export type Paper = {
  trial?: boolean; shape: BriefShape;
  id: string; title: string; bot: string; timezone: string; language: string; at: string;
  topics: string[]; topicIds: string[]; stories: Story[]; feeds: string[]; weather?: string;
  gaps: string[]; day: string; advice: string; agenda: string[]; waiting: string[]; closed: string[]; cards: BriefCard[]; leftOut?: number;
};
const escape = (s: string) => s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&#39;");
const scriptData = (value: unknown) => JSON.stringify(value).replaceAll("<", "\\u003c").replaceAll(">", "\\u003e").replaceAll("&", "\\u0026");
const lines = (values: string[]) => values.map(s => "<p>" + escape(s) + "</p>").join("");
const group = (title: string, values: string[]) => values.length ? "<h2>" + title + "</h2>" + lines(values) : "";

export interface BriefLayout {
  showFront(p: Paper): boolean;
  dayFirst: boolean;
}
const layouts: Record<BriefShape, BriefLayout> = {
  plain: { showFront: () => false, dayFirst: true },
  paper: { showFront: p => p.topics.length > 0, dayFirst: false },
  business: { showFront: p => p.topics.length > 0, dayFirst: true },
};
export function buildPage(p: Paper) {
  const layout = layouts[p.shape];
  const front = layout.showFront(p);
  const dayFirst = !front || layout.dayFirst;
  const local = (time: string) => new Date(time).toLocaleString(p.language, { timeZone: p.timezone, dateStyle: "long", timeStyle: "short" });
  const story = (s: Story) => {
    const link = new URL(s.url);
    if (link.protocol !== "https:" || link.username || link.password) throw new Error("Invalid news link");
    return `<article><h3><a href="${escape(link.href)}" rel="noreferrer noopener">${escape(s.title)}</a></h3>
      <p>${escape(s.source)} · ${escape(local(s.time))}</p>${lines([s.excerpt, s.why ?? ""].filter(Boolean))}</article>`;
  };
  const labels = { done: "Done", open: "Carry over", with_bot: p.bot + ", handle it", dropped: "Drop it" };
  const card = (c: BriefCard) => `<article><h3>${escape(c.code)}. ${escape(c.title)}</h3>
    ${lines([c.facts, c.grade + " · " + c.checked, c.recommendation, c.due, c.if_ignored, c.handle, c.draft].filter((x): x is string => !!x))}
    ${c.link && /^https:\/\//i.test(c.link) ? `<a href="${escape(c.link)}" rel="noreferrer noopener">Source</a>` : ""}
    <fieldset><legend>Your choice</legend>${(Object.keys(labels) as (keyof typeof labels)[]).filter(k => (!p.trial || k !== "open") && (k !== "with_bot" || c.handle))
      .map(k => `<label><input type="radio" name="${escape(c.id)}" value="${k}">${escape(labels[k])}</label>`).join("")}
    <label>Note <textarea maxlength="500"></textarea></label></fieldset></article>`;
  const lead = p.stories[0];
  const html = `<!doctype html><html lang="${escape(p.language)}"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<meta name="viewport" content="width=device-width, initial-scale=1"><meta name="referrer" content="no-referrer">
<title>${escape(p.title)}</title>
<style>body{max-width:48rem;margin:auto;padding:1rem;color:#172135;background:white;font:1rem/1.5 system-ui;overflow-wrap:anywhere}
button,label{display:inline-flex;align-items:center;min-height:44px;padding:0 .6rem;font:inherit}button{cursor:pointer}
textarea{width:100%;min-height:44px;font:inherit}article{border-top:1px solid;padding-block:1rem}fieldset{min-width:0}
:focus-visible{outline:3px solid #0052bd}aside{background:white;position:sticky;bottom:0;padding:.6rem}strong{font-size:1.4rem}
</style></head><body>
<h1>${escape(p.title)}</h1><p>${escape(local(p.at))} · ${escape(p.timezone)}</p>
<strong id="stale" hidden>Earlier edition · ${escape(local(p.at))}</strong>
${front ? `<nav><button id="world" aria-pressed="true">Front page</button><button id="mine" aria-pressed="false">My Day (${p.cards.length})</button></nav>
<main id="front">${p.weather ? lines([p.weather]) : ""}${lead ? story(lead) : ""}
${p.topics.map(topic => {
    const stories = p.stories.filter(s => s.topic === topic);
    return "<h2>" + escape(topic) + "</h2>" + (stories.length ? stories.map(s => s === lead ? "<p>See lead story above.</p>" : story(s)).join("")
      : "<p>" + (p.feeds.some(f => f.startsWith(topic + " · ") && f.includes("DOWN")) ? "Coverage incomplete." : p.leftOut ? "Nothing else to show." : "Nothing new since yesterday.") + "</p>");
  }).join("")}
<footer>${lines(p.feeds)}</footer></main>` : ""}
<main id="day" ${dayFirst ? "" : "hidden"}>${lines(p.gaps)}${lines([p.advice,p.day,...(!front && p.weather ? [p.weather] : [])].filter(Boolean))}${p.cards.map(card).join("")}
${group("Also new",p.agenda)}${group("Waiting on others",p.waiting)}${group("Closed",p.closed)}
<details><summary>About my paper</summary>
${p.topics.map((topic,i)=>`<label>${escape(topic)} <select data-topic="${escape(p.topicIds[i])}"><option value="">Keep</option><option value="MORE">More</option><option value="LESS">Less</option></select></label>`).join("")}
<label>Never show <input id="never" maxlength="160"></label></details>
<aside><p id="count" aria-live="polite"></p><button id="copy">Copy for ${escape(p.bot)}</button>
<textarea id="out" readonly hidden aria-label="Answers to paste"></textarea><p id="notice" role="status"></p></aside></main>
<script>
const by=id=>document.getElementById(id), build=${scriptData(p.id)}, key="brief-"+build;
const date=new Intl.DateTimeFormat("en-CA",{timeZone:${scriptData(p.timezone)}});
by("stale").hidden=date.format(new Date())===date.format(new Date(${scriptData(p.at)}));
function show(day){by("front").hidden=day;by("day").hidden=!day;by("world").setAttribute("aria-pressed",String(!day));by("mine").setAttribute("aria-pressed",String(day))}
if(by("world")){by("world").onclick=()=>show(false);by("mine").onclick=()=>show(true);show(${dayFirst})}
const cards=${scriptData(p.cards.map(({id,title,code})=>({id,title,code})))}, headings=${scriptData(headings)};
const fields=[...document.querySelectorAll("fieldset")];
const flat=s=>s.replace(/\\s+/gu," ").trim();
{
  const topics=[...document.querySelectorAll("select")],never=by("never");
  const feedback=()=>[...topics.filter(t=>t.value).map(t=>"- "+t.value+" ["+t.dataset.topic+"]"),...(flat(never.value)?["- NEVER "+flat(never.value)]:[])];
  let answers={};
  try{answers=JSON.parse(localStorage.getItem(key)||"{}")}catch{}
  function update(){
    let count=0;
    answers=Object.fromEntries(cards.map((c,i)=>{
      const f=fields[i],note=f.querySelector("textarea").value;
      const status=f.querySelector(":checked")?.value || (flat(note) && f.querySelector('[value="open"]') ? "open" : undefined);
      if(status) count++;
      return [c.id,{status,note}];
    }));
    by("copy").disabled=!count&&!feedback().length;
    answers.paper={never:never.value,topics:Object.fromEntries(topics.map(t=>[t.dataset.topic,t.value]))};
    by("count").textContent=count+" answered · "+(cards.length-count)+" unanswered";
    by("out").hidden=true;
    try{localStorage.setItem(key,JSON.stringify(answers))}catch{by("notice").textContent="Copy before closing. Changes cannot be saved here."}
  }
  never.value=answers?.paper?.never||"";never.oninput=update;
  topics.forEach(t=>{t.value=answers?.paper?.topics?.[t.dataset.topic]||"";t.onchange=update});
  fields.forEach((f,i)=>{
    const a=answers?.[cards[i].id];
    for(const input of f.querySelectorAll("input")) if(input.value===a?.status) input.checked=true;
    f.querySelector("textarea").value=a?.note||"";
    f.oninput=update;
  });
  update();
  by("copy").onclick=async()=>{
    const lines=[${scriptData(intro)},"Build: "+build];
    for(const [status,title] of Object.entries(headings)){
      const rows=cards.filter(c=>answers[c.id].status===status);
      if(!rows.length)continue;
      lines.push("",title);
      for(const c of rows){
        lines.push("- "+c.code+". "+flat(c.title)+" ["+c.id+"]");
        const note=flat(answers[c.id].note);
        if(note)lines.push("  Note: "+note);
      }
    }
    if(feedback().length)lines.push("",${scriptData(about)},...feedback());
    const text=[...lines,"",${scriptData(ending)}].join("\\n");
    const box=by("out");box.value=text;
    try{await navigator.clipboard.writeText(text);by("notice").textContent="Copied. Paste into chat."}
    catch{box.hidden=false;box.focus();box.select();by("notice").textContent="Copy the selected answers and paste into chat."}
  };
}
</script></body></html>`;
  if (!html.endsWith("</html>") || p.cards.some((c, i) => c.code !== String(i+1) || !c.title.trim() || !c.recommendation.trim()) ||
      new Set(p.stories.map(s => s.url)).size !== p.stories.length) throw new Error("Brief check failed");
  return html;
}
