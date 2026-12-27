import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { ChatMarkdown, CodeBlock } from "./ChatMarkdown";
it("renders a readable header and accessible controls without changing code text", () => {
  const html = renderToStaticMarkup(createElement(CodeBlock, { code: "a < b\r\n\treturn 1;\n", lang: "ts", streaming: true }));
  expect(html).toContain("TypeScript"); expect(html).toContain("3 lines"); expect(html).toContain('aria-label="Copy code"'); expect(html).toContain('aria-pressed="false"');
  expect(html).toContain("a &lt; b\r\n\treturn 1;\n");
});
// #979 (adapted): a Save control beside Wrap and Copy, named for the file it
// suggests. It never claims the file was saved; the browser owns that.
it("offers Save beside Wrap and Copy, named for the suggested file, with no saved claim", () => {
  const html = renderToStaticMarkup(createElement(CodeBlock, { code: "print(1)\n", lang: "python", streaming: false }));
  const buttons = [...html.matchAll(/<button type="button"([^>]*)>/g)].map(([, attributes]) => /aria-label="([^"]*)"/.exec(attributes!)?.[1]);
  expect(buttons).toEqual(["Wrap long lines", "Save code as snippet.py", "Copy code"]);
  expect(html).toContain('title="Save code as snippet.py"'); expect(html).toContain(">Save</span>");
  expect(html).not.toContain("Saved"); expect(html).not.toContain('role="alert"');
  expect(html).toContain("print(1)\n");
  // a hostile fence hint still only picks a safe extension
  const hostile = renderToStaticMarkup(createElement(ChatMarkdown, { text: "```../../etc/passwd\nroot\n```" }));
  expect(hostile).toContain('aria-label="Save code as snippet.txt"');
});
it("recognizes punctuation-bearing fences and still escapes model HTML", () => {
  const html = renderToStaticMarkup(createElement(ChatMarkdown, { text: '```c++\nint x = 1;\n```\n<script>alert(1)</script>' }));
  expect(html).toContain("C++"); expect(html).toContain("1 line"); expect(html).not.toContain("<script>");
});
// #1023 (adapted): a path or identifier longer than the bubble is wide has no
// break opportunity of its own, so without a wrap utility it runs out of the
// bubble. Only inline code gets it; fenced blocks keep their scroll/wrap toggle.
const LONG_PATH = "dist/{download,privacy,terms,license,support,presskit,changelogs,docs,about,feedback}";
const LONG_IDENTIFIER = "murage_" + "InlineCodeContainment_".repeat(8) + "end";
it("lets inline code wrap anywhere so a long path cannot leave the bubble, in English, RTL and link labels", () => {
  for (const text of [
    `Open \`${LONG_PATH}\` then \`${LONG_IDENTIFIER}\` now.`,
    `مرحبا بالعالم \`${LONG_PATH}\` مرحبا بالعالم`,
    // a link label carries break-words, which would otherwise override the inherited anywhere
    `See [\`${LONG_IDENTIFIER}\`](https://example.com/docs).\n\n| File |\n| --- |\n| [\`${LONG_PATH}\`](https://example.com/docs) |`,
  ]) {
    const html = renderToStaticMarkup(createElement(ChatMarkdown, { text }));
    const inline = [...html.matchAll(/<code class="([^"]*)">([^<]*)<\/code>/g)];
    expect(inline.length).toBeGreaterThan(0);
    for (const [, className, content] of inline) {
      expect(className.split(" ")).toContain("[overflow-wrap:anywhere]");
      expect(className.split(" ")).not.toContain("break-words");
      expect([LONG_PATH, LONG_IDENTIFIER]).toContain(content);
    }
  }
});
it("keeps a long link or local-file label wrapping anywhere instead of overriding the inherited .chat-md rule", () => {
  // the file-link button sizes to its content, so `break-word` (which does not
  // lower min-content) let a long path label run out of the bubble
  const file = `/Users/murage/${LONG_IDENTIFIER}.md`;
  const html = renderToStaticMarkup(createElement(ChatMarkdown, { text: `Saved [${file}](${file}) and [${LONG_IDENTIFIER}](https://example.com/docs).` }));
  const button = /<button type="button" title="[^"]*" class="([^"]*)">([^<]*)<\/button>/.exec(html);
  const anchor = /<a href="https:\/\/example\.com\/docs"[^>]* class="([^"]*)">([^<]*)<\/a>/.exec(html);
  expect(button?.[2]).toBe(file); expect(anchor?.[2]).toBe(LONG_IDENTIFIER);
  for (const className of [button?.[1], anchor?.[1]]) expect(className?.split(" ")).toContain("[overflow-wrap:anywhere]");
  expect(html).not.toContain("break-words");
});
it("keeps fenced code off the inline wrap utility so its scroll, wrap toggle and bytes are unchanged", () => {
  const code = `// ${LONG_IDENTIFIER}\n\tconst path = "${LONG_PATH}";`;
  const html = renderToStaticMarkup(createElement(ChatMarkdown, { text: "```ts\n" + code + "\n```" }));
  const pre = /<pre class="([^"]*)">([\s\S]*?)<\/pre>/.exec(html);
  expect(pre?.[1]).toBe("p-3 text-[13px] leading-relaxed text-ink overflow-x-auto");
  expect(pre?.[2]).toBe(code.replace(/"/g, "&quot;"));
  expect(html).not.toContain("break-words");
});
// F5-T2: Markdown images go through the shared image surface. Only the
// attachment server's own URL and raster bytes already in the text render;
// a remote image waits for a click and a local path is never requested.
it("renders a generated attachment and embedded raster bytes as enlargeable images", () => {
  const png = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
  const html = renderToStaticMarkup(createElement(ChatMarkdown, { text: `![Weekly chart](/api/attachments/abc-123.png)\n\n![](${png})` }));
  expect(html).toContain('aria-label="Enlarge image Weekly chart"');
  expect(html).toContain('<img src="/api/attachments/abc-123.png" alt="Weekly chart"');
  expect(html).toContain(`src="${png}"`);
  expect(html.match(/aria-haspopup="dialog"/g)).toHaveLength(2);
});
it("never requests a remote, local-path, file or SVG image from model text", () => {
  const html = renderToStaticMarkup(createElement(ChatMarkdown, {
    text: "![pixel](https://tracker.example/p.gif) ![secret](/Users/exampleuser/secret.png) ![f](file:///etc/x.png) ![s](data:image/svg+xml;base64,PHN2Zz4=) ![r](abc-123.png)",
  }));
  expect(html).not.toContain("<img");
  expect(html).toContain("Image from tracker.example not loaded.");
  expect(html.match(/Only pictures in this conversation&#x27;s folder load here\./g)).toHaveLength(4);
  // the data: allowance is images only: a data: link is still stripped
  const link = renderToStaticMarkup(createElement(ChatMarkdown, { text: "[x](data:text/html;base64,PGgxPg==)" }));
  expect(link).not.toContain("data:text/html");
});
// #1380 (adapted): a bot on Windows links a file the way the OS spells it.
// Rendering percent-encoded the backslashes, so the link fell to the default
// protocol allow-list and rendered dead (href=""), and Markdown read "\." as an
// escaped "." so the separator before ".murage" was lost.
const saveTitles = (html: string) => [...html.matchAll(/title="Save a copy: ([^"]*)"/g)].map(([, path]) => path);
it("offers a Windows file link written with backslashes as Save a copy, every separator intact", () => {
  const html = renderToStaticMarkup(createElement(ChatMarkdown, {
    text: "[Report](C:\\Users\\Maus\\.murage\\_drafts\\-old\\report.md) and [Notes](<D:\\.hidden\\notes.md>)",
  }));
  expect(html).not.toContain('href=""');
  expect(saveTitles(html)).toEqual([
    "C:\\Users\\Maus\\.murage\\_drafts\\-old\\report.md",
    "D:\\.hidden\\notes.md",
  ]);
});
it("offers forward-slash drive paths and file URLs as Save a copy instead of dead links", () => {
  const html = renderToStaticMarkup(createElement(ChatMarkdown, {
    text: "[a](C:/Users/Maus/report.md) [b](file:///C:/Users/Maus/b.md) [c](file:///Users/maus/c.md)",
  }));
  expect(html).not.toContain('href=""');
  expect(saveTitles(html)).toEqual(["C:/Users/Maus/report.md", "C:/Users/Maus/b.md", "/Users/maus/c.md"]);
});
it("still reads escaped backslashes and destination delimiters in a drive path", () => {
  const html = renderToStaticMarkup(createElement(ChatMarkdown, {
    text: "[a](C:\\\\Users\\\\Maus\\\\.murage\\\\r.md) [b](C:\\Apps\\x\\(1\\).md) [c]\n\n[c]: C:\\.cache\\notes.md",
  }));
  expect(saveTitles(html)).toEqual(["C:\\Users\\Maus\\.murage\\r.md", "C:\\Apps\\x(1).md", "C:\\.cache\\notes.md"]);
});
it("leaves other destinations to ordinary Markdown escaping, and unsafe links dead", () => {
  const html = renderToStaticMarkup(createElement(ChatMarkdown, {
    text: "[a](/Users/maus/\\_notes.md) [x](javascript:alert(1))\n\nC:\\Users\\Maus\\.murage",
  }));
  expect(saveTitles(html)).toEqual(["/Users/maus/_notes.md"]);
  // Was: expect(html).toContain("C:\\Users\\Maus.murage") — prose dropped the
  // separator before ".murage". A drive path in prose now keeps it too.
  expect(html).toContain("C:\\Users\\Maus\\.murage");
  expect(html).not.toContain("javascript:");
  // A file URL that does not name a path is still emptied, never an href.
  const bad = renderToStaticMarkup(createElement(ChatMarkdown, { text: "[z](file:///bad%E0%A4.md)" }));
  expect(bad).not.toContain("file:");
});
// A bot names the file it wrote relative to its working folder:
// "[the weekly report](reports/weekly.md)". As an anchor that resolved against
// the app's own origin and opened a dead browser tab. It is a file link, never
// a navigation.
it("never turns a relative file link into a navigation of the app's own origin", () => {
  const html = renderToStaticMarkup(createElement(ChatMarkdown, {
    text: "[the weekly report](reports/weekly.md), [notes](./notes/today.md), [up](../secret.md) and [web](https://example.com/a)",
    scope: { botId: "b1", threadId: "t1" },
  }));
  expect(html).not.toMatch(/href="(?:\.\/|\.\.\/)?(?:reports|notes|secret)/);
  expect(html).toContain('<a href="https://example.com/a"');
  // the relative file names stay readable and actionable, the escape is inert text
  expect(html).toMatch(/<button type="button"[^>]*>the weekly report<\/button>/);
  expect(html).toMatch(/<button type="button"[^>]*>notes<\/button>/);
  expect(html).not.toMatch(/<button[^>]*>up<\/button>/);
  expect(html).toContain(">up<");
});
it("keeps in-page footnote jumps in this window", () => {
  const html = renderToStaticMarkup(createElement(ChatMarkdown, { text: "Claim[^1]\n\n[^1]: Source." }));
  expect(html).toMatch(/<a href="#user-content-fn-1"/);
  expect(html).not.toMatch(/<a href="#[^"]*"[^>]*target="_blank"/);
});
it("keeps every separator of a Windows path written in prose, and ordinary escapes elsewhere", () => {
  const html = renderToStaticMarkup(createElement(ChatMarkdown, {
    text: "In prose: C:\\Users\\Maus\\.murage\\_drafts\\-old\\report.md, then \\*not emphasis\\* and 3 \\* 4.\n\nD:\\a\\\\b and C:\\x\\(1\\).txt stay escaped.",
  }));
  expect(html).toContain("C:\\Users\\Maus\\.murage\\_drafts\\-old\\report.md, then *not emphasis* and 3 * 4.");
  // an escaped backslash and the delimiters still escape inside a drive path
  expect(html).toContain("D:\\a\\b and C:\\x(1).txt stay escaped.");
  // a path in inline code was never touched by escaping
  expect(renderToStaticMarkup(createElement(ChatMarkdown, { text: "`C:\\a\\.b`" }))).toContain("C:\\a\\.b");
});
// Linux customer pass D5: a reply of just "391." parsed as an ordered list
// with one empty item and no start, so the bubble showed "1.".
it("shows a lone numbered answer as the number the bot wrote", () => {
  for (const [text, shown] of [["391.", "391."], ["391)", "391)"], ["The answer:\n\n42.", "42."]] as const) {
    const html = renderToStaticMarkup(createElement(ChatMarkdown, { text }));
    expect(html).not.toContain("<ol");
    expect(html).not.toContain("<li></li>");
    expect(html).toContain(`<p dir="auto">${shown}</p>`);
  }
});
it("keeps an ordered list's start number", () => {
  const html = renderToStaticMarkup(createElement(ChatMarkdown, { text: "3. third\n4. fourth" }));
  expect(html).toMatch(/<ol dir="auto" start="3"[^>]*>/);
  const one = renderToStaticMarkup(createElement(ChatMarkdown, { text: "1. first\n2. second" }));
  expect(one).not.toContain("start=");
});

// 1.0.4 (199): a fence marked wrap starts wrapped; it names the language it was given, never "wrap".
it("starts a fence marked wrap wrapped, in either word order", () => {
  for (const info of ["js wrap", "wrap js"]) {
    const html = renderToStaticMarkup(createElement(ChatMarkdown, { text: "```" + info + "\nconst a = 1;\n```" }));
    expect(html).toContain("JavaScript");
    expect(html).toContain('aria-pressed="true"');
  }
  const plain = renderToStaticMarkup(createElement(ChatMarkdown, { text: "```js\nconst a = 1;\n```" }));
  expect(plain).toContain('aria-pressed="false"');
  const alone = renderToStaticMarkup(createElement(ChatMarkdown, { text: "```wrap\nlong\n```" }));
  expect(alone).toContain('aria-pressed="true"');
  expect(alone).not.toContain("Save code as snippet.wrap");
});
// 202: a bare GitHub link is a compact pill with a real href; the author's own words and lookalike hosts stay ordinary links.
it("draws a pasted GitHub issue link as a pill and leaves custom text and lookalike hosts alone", () => {
  const bare = renderToStaticMarkup(createElement(ChatMarkdown, { text: "Tracked in https://github.com/acme/widgets/issues/7 today." }));
  expect(bare).toContain('data-testid="github-ref"'); expect(bare).toContain("acme/widgets#7");
  expect(bare).toContain('href="https://github.com/acme/widgets/issues/7"');
  const described = /aria-describedby="([^"]+)"/.exec(bare)?.[1];
  expect(described).toBeTruthy(); expect(bare).toContain(`id="${described}"`);
  const custom = renderToStaticMarkup(createElement(ChatMarkdown, { text: "See [the bug report](https://github.com/acme/widgets/issues/7)." }));
  expect(custom).not.toContain("github-ref"); expect(custom).toContain(">the bug report</a>");
  const fake = renderToStaticMarkup(createElement(ChatMarkdown, { text: "https://github.com.evil.example/acme/widgets/pull/1" }));
  expect(fake).not.toContain("github-ref");
});

it("keeps a reply's single line breaks as line breaks, outside code (upstream d124292a2)", () => {
  const html = renderToStaticMarkup(createElement(ChatMarkdown, { text: "1\n2\n3\n\n`a`\nb\n\n```\nx\ny\n```" }));
  expect(html).toMatch(/>1<br\/>\n?2<br\/>\n?3<\/p>/);
  expect(html).toMatch(/>a<\/code><br\/>\n?b<\/p>/);
  expect(html).toContain("x\ny");
});

it("hides only double-tilde spans as spoilers, not text between ranges written with a single tilde", () => {
  const ranges = renderToStaticMarkup(createElement(ChatMarkdown, { text: "Episodes 77~82 first, then 77~80." }));
  expect(ranges).not.toContain("Reveal spoiler");
  expect(ranges).toContain("Episodes 77~82 first, then 77~80.");
  const spoiler = renderToStaticMarkup(createElement(ChatMarkdown, { text: "The answer is ~~42~~." }));
  expect(spoiler).toContain("Reveal spoiler");
});

it("keeps a gap between the paragraphs of a quotation and of a list item, as between those of the message", () => {
  const quote = renderToStaticMarkup(createElement(ChatMarkdown, { text: "> First paragraph.\n>\n> Second paragraph." }));
  expect(quote.match(/<p dir="auto">/g)).toHaveLength(2);
  expect(/<blockquote[^>]*class="([^"]*)"/.exec(quote)?.[1]?.split(" ")).toContain("[&amp;&gt;*+*]:mt-2");
  for (const [mark, list] of [["-", "ul"], ["1.", "ol"]]) {
    const item = renderToStaticMarkup(createElement(ChatMarkdown, { text: `${mark} First paragraph.\n\n   Second paragraph.` }));
    expect(item.match(/<p dir="auto">/g)).toHaveLength(2);
    expect(new RegExp(`<${list}[^>]*class="([^"]*)"`).exec(item)?.[1]?.split(" ")).toContain("[&amp;&gt;li&gt;p+*]:mt-2");
  }
});
