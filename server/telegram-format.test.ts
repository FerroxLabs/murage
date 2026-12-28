import { describe, expect, it } from "vitest";
import { formatTelegramHtml, telegramReplyParts } from "./telegram-format.ts";

describe("Telegram Markdown formatting", () => {
  it("renders model bold and italic instead of literal Markdown delimiters", () => {
    expect(formatTelegramHtml("**Ready**: *first*, _second_, __done__."))
      .toBe("<b>Ready</b>: <i>first</i>, <i>second</i>, <b>done</b>.");
  });
  it("escapes raw HTML and entity-looking model text", () => {
    expect(formatTelegramHtml('<script a="x">&lt;& text</script>'))
      .toBe("&lt;script a=&quot;x&quot;&gt;&amp;lt;&amp; text&lt;/script&gt;");
  });
  it("keeps inline and fenced code literal, including incomplete streamed fences", () => {
    expect(formatTelegramHtml("`**a** < b`\n```ts\nconst x = '<b>';\n```"))
      .toBe("<code>**a** &lt; b</code>\n<pre>const x = '&lt;b&gt;';\n</pre>");
    expect(formatTelegramHtml("```js\nx < 2")).toBe("<pre>x &lt; 2</pre>");
  });
  it("escapes link attributes and permits only valid HTTP(S) links", () => {
    expect(formatTelegramHtml('[site](https://example.com/?a=1&b="x")'))
      .toBe('<a href="https://example.com/?a=1&amp;b=&quot;x&quot;">site</a>');
    for (const href of ["javascript:alert", "tg://user?id=1", "file:///tmp/a", "https://", "//example.com"]) {
      expect(formatTelegramHtml(`[site](${href})`)).toBe(`[site](${href})`);
    }
  });
  it("keeps unclosed formatting safe and respects escaped delimiters", () => {
    expect(formatTelegramHtml("**unfinished <b>")).toBe("**unfinished &lt;b&gt;");
    expect(formatTelegramHtml("\\*literal\\* file_name_here")).toBe("*literal* file_name_here");
  });
  it("closes formatting before truncation without cutting entities", () => {
    expect(formatTelegramHtml("**<&abcdef**", 5)).toBe("<b>&lt;&amp;ab</b>…");
    expect(formatTelegramHtml("**" + "&".repeat(4096) + "**"))
      .toBe("<b>" + "&amp;".repeat(4096) + "</b>");
    expect(formatTelegramHtml("`" + "x".repeat(5000) + "`"))
      .toBe("<code>" + "x".repeat(4095) + "</code>…");
  });
  it("preserves Unicode pairs at truncation boundaries and handles tiny limits", () => {
    expect(formatTelegramHtml("a😀zz", 3)).toBe("a…");
    expect(formatTelegramHtml("😀zz", 3)).toBe("😀…");
    expect(formatTelegramHtml("**hello**", 1)).toBe("…");
    expect(formatTelegramHtml("")).toBe("");
  });
  it("bounds the configured decoded length", () => {
    for (const limit of [0, -1, 4097, 1.5, NaN]) expect(() => formatTelegramHtml("text", limit)).toThrow(RangeError);
  });
  it("keeps a numbered answer and list numbers exactly as written", () => {
    expect(formatTelegramHtml("391.")).toBe("391.");
    expect(formatTelegramHtml("3. third\n4. fourth")).toBe("3. third\n4. fourth");
  });
});

it("a code block cut between two messages is code in both, and what follows it is not", () => {
  const code = Array.from({ length: 200 }, (_, i) => `const value${i} = "${"x".repeat(20)}";`).join("\n");
  const parts = telegramReplyParts(`Before\n\n\`\`\`js\n${code}\n\`\`\`\nAfter`).map(part => formatTelegramHtml(part));
  expect(parts.length).toBeGreaterThan(1);
  for (const part of parts) expect(part.split("<pre>").length).toBe(part.split("</pre>").length);
  expect(parts[1]).toMatch(/^\(2\/\d+\)\n<pre>const value/);
  expect(parts.at(-1)).toMatch(/<\/pre>\nAfter$/);
  expect(parts.join("").match(/const value\d+/g)).toHaveLength(200);
});
it("never cuts an emoji, and leaves a reply that fits as it is", () => {
  expect(telegramReplyParts("x".repeat(4096))).toEqual(["x".repeat(4096)]);
  const parts = telegramReplyParts("a" + "\u{1F600}".repeat(4000));
  for (const part of parts) expect(part).not.toMatch(/\p{Cs}/u);
  expect(parts.join("").match(/\u{1F600}/gu)).toHaveLength(4000);
});
