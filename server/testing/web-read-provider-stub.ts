// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// Instrumentation source for booted web-read witnesses: the search provider's answer at the provider's one address, with no egress.
// It lets the same witness file run on a tree that has no web-read seam (the pre-feature base), where the search then returns
// these rows with no result id, so a row fails at the missing id and not at an unavailable search.
export const SEARCH_PROVIDER = "tavily";
export const providerStub = (rows: { title: string; url: string; snippet: string }[]) => `process.env.MURAGE_TAVILY_SEARCH_KEY='fixture-key';{const fs=await import('node:fs');const file=process.env.MURAGE_DATA_DIR+'/config.json';const cfg=JSON.parse(fs.readFileSync(file,'utf8'));cfg.webSearch=Object.assign(cfg.webSearch||{},{provider:'${SEARCH_PROVIDER}'});fs.writeFileSync(file,JSON.stringify(cfg));const realFetch=globalThis.fetch;globalThis.fetch=(input,init)=>String(input?.url??input)==='https://api.tavily.com/search'?Promise.resolve(new Response(JSON.stringify({results:${JSON.stringify(rows.map(row => ({ title: row.title, url: row.url, content: row.snippet })))}}),{status:200,headers:{'content-type':'application/json'}})):realFetch(input,init);}\n`;
