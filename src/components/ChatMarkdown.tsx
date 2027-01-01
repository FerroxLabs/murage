// Real markdown for bot bubbles: react-markdown + GFM (tables, task lists,
// strikethrough, autolinks) with a chromed code block — language label, copy
// button, lazy Shiki highlighting. Model output never reaches the DOM as raw
// HTML: no rehype-raw, so HTML in the text renders as text; Shiki's output is
// generator-escaped. While a message is still streaming, a code block renders
// as plain <pre> until its content has held still for STREAM_SETTLE_MS (the
// fence is very likely complete), then highlights and caches — so the settled
// bubble, a fresh component instance, mounts straight from cache instead of
// popping from plain to highlighted.
//
// Math ($$…$$, \[…\], \(…\); never a single $) is drawn by KaTeX in
// ChatMath.tsx, and a ```mermaid fence is drawn in a sandboxed, opaque-origin
// frame by MermaidDiagram.tsx. Neither puts diagram or model HTML in this
// window unsanitized.
import { MessageExternalLink } from "./ThreadLinkMenu";
import { EngineChatLink } from "./EngineChatLink";
import { SettingsAddressLink } from "./SettingsAddressLink";
import { parseSettingsAddress } from "@/lib/settings-address";
import { memo, useEffect, useMemo, useRef, useState, type ComponentProps, type ReactNode } from "react";
import Markdown, { defaultUrlTransform, type ExtraProps, type Options, type UrlTransform } from "react-markdown";
import remarkGfm from "remark-gfm";
import { Check, Copy, Download, WrapText } from "lucide-react";
import { codeFileName, codeLanguageLabel, codeLineLabel, parseFenceInfo, saveCodeSnippet } from "@/lib/code-block";
import { localeVersion, t } from "@/lib/i18n";
import { createMarkdownRenderCache } from "@/lib/markdown-render-cache";
import { isRasterDataUrl, MarkdownImage } from "./ImageMedia";
import { LocalMedia } from "./LocalMedia";
import { remarkWindowsPathDestinations } from "@/lib/markdown-windows-paths";
import { remarkLoneListNumbers } from "@/lib/markdown-lone-number";
import { repairMarkdownTables } from "@/lib/markdown-tables";
import { remarkSoftBreaks } from "@/lib/markdown-soft-breaks";
import { relativeFileLink } from "@/lib/workspace-links";
import { githubPillFor } from "@/lib/github-refs";
import { parseEngineChatLink } from "@/lib/engine-chat-link";
import { GithubRefPill } from "./GithubRefPill";
import { conversationLinkPath } from "@/lib/media-resolve";
import { api } from "@/state/store";
import { extractMath, rehypeChatMath, restoreMathSource } from "@/lib/chat-math";
import { highlightCode } from "@/lib/code-highlight";
import { blankHiddenFences, questionFenceDisplay } from "@/lib/question-fence-display";
import { ChatMath } from "./ChatMath";
import { MermaidDiagram } from "./MermaidDiagram";
import { trustedHtml, useSanitizerReady } from "@/lib/trusted-html";
import type { WorkspaceScopeRef } from "../../shared/workspace-files";
import { copyTextOrThrow } from "@/lib/copy-text";

// react-markdown drops every data: URL. Raster image bytes already inside the
// message are the one exception worth keeping (they cost no request); links,
// SVG and every other scheme keep the default treatment.
//
// A link to a file on this machine is the other exception (adapted from
// OpenMausBot #1380): the default allow-list read "C:" and "file:" as unsafe
// schemes and emptied the href, so a Windows path or file URL rendered as a
// dead link. The anchor below turns an accepted path into a Save button and
// never puts it in an href. Rendering percent-encodes a destination's
// backslashes, so C:\Users\me\report.md arrives as C:%5CUsers%5Cme%5Creport.md;
// the separators are restored before the path is judged.
const localHref = (url: string): string | null => {
  const restored = /^[a-zA-Z]:%5C/i.test(url) ? url.replace(/%5C/gi, "\\") : url;
  if (!/^file:\/\//i.test(restored) && !WINDOWS_PATH.test(restored)) return null;
  return localFilePath(restored) ? restored : null;
};
// An obsidian://open link (adapted from OpenMausBot #3687) opens a note in the
// owner's Obsidian vault. The default allow-list emptied it, so a bot that
// cited a note rendered a dead link. Only a link's href keeps it, an image
// source never does, and only the read-only `open` action naming a vault,
// file or path: `new`, `search`, clipboard and plugin actions stay refused,
// because a reply must never write a note or run a plugin with one click.
const OBSIDIAN_OPEN_PARAMS = new Set(["vault", "file", "path"]);
const isObsidianOpenHref = (url: string): boolean => {
  if (!/^obsidian:\/\/open\?/i.test(url)) return false;
  try {
    const params = new URL(url).searchParams;
    return [...params.keys()].length > 0 && [...params.keys()].every((key) => OBSIDIAN_OPEN_PARAMS.has(key));
  } catch {
    return false;
  }
};
const urlTransform: UrlTransform = (url, key, node) => {
  if (key === "src" && node.tagName === "img") {
    if (isRasterDataUrl(url)) return url;
    const restored = url.replace(/%5c/gi, "\\");
    if (WINDOWS_PATH.test(restored)) return restored;
  }
  if (key === "href" && node.tagName === "a") {
    const local = localHref(url);
    if (local) return local;
    if (isObsidianOpenHref(url)) return url;
    // The exact engine and plan chat links survive to the anchor below, which draws a button and never an href.
    if (parseEngineChatLink(url)) return url;
    // A Settings address (lib/settings-address.ts) survives to the anchor below, which draws a button and never an href.
    if (parseSettingsAddress(url)) return url;
  }
  return defaultUrlTransform(url);
};

// tiny highlight cache so revisiting a thread doesn't re-tokenize settled
// blocks; keys are content-hashed and capped. Streamed partials may land here
// under their own hash — harmless (never collides with the final content's
// key, and the cap evicts it), and the final content's entry is exactly what
// makes the settled bubble render highlighted on mount.
const highlightCache = new Map<string, string>();
const CACHE_MAX = 200;
// how long a streaming block's content must be unchanged before we spend a
// tokenize on it — long enough to skip per-token churn mid-fence, short
// enough that the highlight lands before the stream settles
const STREAM_SETTLE_MS = 250;
const hash = (s: string) => {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(36);
};

// A markdown link whose target is a file on this machine: bots hand over
// bot-created documents as absolute paths or file:// URLs. Web links stay
// ordinary anchors handled by the shell's window-open policy.
// A leading slash covers macOS and Linux; "C:\…" and "C:/…" cover Windows,
// where a file:// URL's pathname also arrives as "/C:/…".
const WINDOWS_PATH = /^[a-zA-Z]:[\\/]/;
const absolutePath = (value: string): string | null => {
  if (value.startsWith("/") && WINDOWS_PATH.test(value.slice(1))) return value.slice(1);
  if (value.startsWith("/") || WINDOWS_PATH.test(value)) return value;
  return null;
};

const localFilePath = (href?: string): string | null => {
  if (!href) return null;
  // URL schemes are case-insensitive, so FILE:// is as valid as file://
  if (/^file:\/\//i.test(href)) {
    try {
      return absolutePath(decodeURIComponent(new URL(href).pathname));
    } catch {
      return null;
    }
  }
  return absolutePath(href);
};

export function CodeBlock({ code, lang, streaming, wrap = false }: { code: string; lang: string; streaming: boolean; wrap?: boolean }) {
  useSanitizerReady(); // markup made before the sanitizer loaded is empty: draw again when it arrives
  const [html, setHtml] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [copyError, setCopyError] = useState(false);
  const [wrapped, setWrapped] = useState(wrap);
  const [saveError, setSaveError] = useState(false);
  const copyTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const copyRevision = useRef(0);
  const currentCode = useRef(code); currentCode.current = code;
  useEffect(() => {
    copyRevision.current++; setCopied(false); setCopyError(false); setSaveError(false); clearTimeout(copyTimer.current);
    return () => { copyRevision.current++; clearTimeout(copyTimer.current); };
  }, [code]);

  useEffect(() => {
    const key = `${lang}:${hash(code)}`;
    const cached = highlightCache.get(key);
    if (cached) return setHtml(cached);
    setHtml(null);
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const highlight = () => {
      highlightCode(code, lang)
        .then((out) => {
          if (!alive) return;
          if (highlightCache.size >= CACHE_MAX) {
            const first = highlightCache.keys().next().value;
            if (first) highlightCache.delete(first);
          }
          highlightCache.set(key, out);
          setHtml(out);
        })
        .catch(() => {
          /* unknown language or shiki failed — the plain <pre> stays */
        });
    };
    if (streaming) {
      // any earlier highlight is of a shorter snapshot — drop it so the
      // growing plain <pre> shows the real content, then wait for the block
      // to hold still. The effect re-runs (and this cleanup clears the timer)
      // on every content change, which is the debounce.
      timer = setTimeout(highlight, STREAM_SETTLE_MS);
    } else {
      highlight();
    }
    return () => {
      alive = false;
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [code, lang, streaming]);

  const copy = async () => {
    const revision = ++copyRevision.current;
    setCopied(false); setCopyError(false); clearTimeout(copyTimer.current);
    try {
      await copyTextOrThrow(code);
      if (revision !== copyRevision.current || currentCode.current !== code) return;
      setCopied(true); copyTimer.current = setTimeout(() => setCopied(false), 1500);
    } catch { if (revision === copyRevision.current) setCopyError(true); }
  };

  // #979 (adapted): Save hands the same bytes Copy would to the browser's own
  // download. The browser owns the save dialog and its cancel, so there is no
  // "Saved" state here: a click is not proof a file was written.
  const saveName = codeFileName(lang);
  const save = () => {
    setSaveError(false);
    try { if (!saveCodeSnippet(saveName, code)) setSaveError(true); }
    catch { setSaveError(true); }
  };

  return (
    <div className="my-2 overflow-hidden rounded-lg border border-hairline/40 bg-inset">
      <div className="flex items-center justify-between gap-2 border-b border-hairline/30 bg-raised/30 px-3 py-1.5">
        <div className="flex min-w-0 items-center gap-2"><span title={codeLanguageLabel(lang)} className="min-w-0 truncate rounded border border-hairline/40 bg-raised px-1.5 py-0.5 text-[11px] font-medium text-ink">{codeLanguageLabel(lang)}</span><span className="shrink-0 text-[11px] text-ink-secondary">{codeLineLabel(code)}</span></div>
        <div className="flex shrink-0 items-center gap-1">
        <button type="button" aria-label={wrapped ? "Disable line wrapping" : "Wrap long lines"} aria-pressed={wrapped} onClick={() => setWrapped(value => !value)} className="flex min-h-8 items-center gap-1 rounded px-2 text-[11px] text-ink-secondary hover:bg-raised hover:text-ink focus-visible:outline-2 focus-visible:outline-focus"><WrapText size={13} aria-hidden="true" /><span className="max-sm:hidden">{wrapped ? "Unwrap" : "Wrap"}</span></button>
        <button type="button" onClick={save} aria-label={t("chatCode.saveAs", { name: saveName })} title={t("chatCode.saveAs", { name: saveName })} className="flex min-h-8 items-center gap-1 rounded px-2 text-[11px] text-ink-secondary hover:bg-raised hover:text-ink focus-visible:outline-2 focus-visible:outline-focus"><Download size={13} aria-hidden="true" /><span className="max-sm:hidden">{t("chatCode.save")}</span></button>
        <button
          type="button"
          onClick={() => void copy()}
          aria-label="Copy code"
          className="flex min-h-8 items-center gap-1 rounded px-2 text-[11px] text-ink-secondary hover:bg-raised hover:text-ink focus-visible:outline-2 focus-visible:outline-focus"
          title="Copy code"
        >
          {copied ? <Check size={13} className="text-success" /> : <Copy size={13} />}
          <span aria-live="polite">{copied ? "Copied" : "Copy"}</span>
        </button>
        </div>
      </div>
      {copyError && <p role="alert" className="px-3 py-2 text-[12px] text-danger">Could not copy. Select the code and copy it manually.</p>}
      {saveError && <p role="alert" className="px-3 py-2 text-[12px] text-danger">{t("chatCode.saveFailed")}</p>}
      {html ? (
        <div
          className={"text-[13px] leading-relaxed [&_pre]:!bg-transparent [&_pre]:m-0 [&_pre]:p-3 " + (wrapped ? "overflow-x-hidden [&_pre]:!whitespace-pre-wrap [&_code]:!whitespace-pre-wrap [&_pre]:[overflow-wrap:anywhere]" : "overflow-x-auto")}
          dangerouslySetInnerHTML={{ __html: trustedHtml(html) }}
        />
      ) : (
        <pre className={"p-3 text-[13px] leading-relaxed text-ink " + (wrapped ? "whitespace-pre-wrap [overflow-wrap:anywhere]" : "overflow-x-auto")}>{code}</pre>
      )}
    </div>
  );
}

// A bot handing over a file it created renders as a button, not an anchor.
// Two reasons the href is dropped rather than merely preventDefault()ed:
// an absolute path in an href resolves against the page origin, so the link
// pointed at http://127.0.0.1:8799<path> and opened the chat UI in a browser;
// and an <a href="file://…"> would still reach setWindowOpenHandler on a
// middle or modifier click, which calls shell.openExternal without the main
// process' containment check.
//
// F5-T3: when the path names one of the player containers and the bubble knows
// which conversation it belongs to, the same button is offered to the media
// resolver first. A player replaces it only if the harness proves the file is
// a playable regular file of this conversation's own workspace; otherwise this
// button is what stays, unchanged.
function LocalFileLink({ filePath, children, scope }: { filePath: string; children?: ReactNode; scope?: WorkspaceScopeRef }) {
  return <LocalMedia scope={scope} path={filePath} fallback={<SaveFileLink filePath={filePath}>{children}</SaveFileLink>} />;
}

/** A relative link in a reply, resolved against this conversation's own
 * workspace folder and then offered exactly as an absolute file link. Until
 * the folder is known, or when this conversation has none here, it is a
 * button that says so; it never becomes an href. A link that climbs out of
 * the folder or names a hidden file ("" from relativeFileLink) is plain text. */
function WorkspaceRelativeLink({ relativePath, scope, children }: { relativePath: string; scope?: WorkspaceScopeRef; children?: ReactNode }) {
  const [filePath, setFilePath] = useState<string | null | undefined>(scope && relativePath ? undefined : null);
  const [told, setTold] = useState(false);
  const botId = scope?.botId, threadId = scope?.threadId;
  useEffect(() => {
    if (botId === undefined || threadId === undefined || !relativePath) { setFilePath(null); return; }
    let alive = true;
    setFilePath(undefined);
    void conversationLinkPath({ botId, threadId }, relativePath, api).then(value => { if (alive) setFilePath(value); }, () => { if (alive) setFilePath(null); });
    return () => { alive = false; };
  }, [botId, threadId, relativePath]);
  if (!relativePath) return <span className="[overflow-wrap:anywhere]">{children}</span>;
  if (filePath) return <LocalFileLink filePath={filePath} scope={scope}>{children}</LocalFileLink>;
  return (
    <>
      <button
        type="button"
        onClick={() => setTold(true)}
        title={relativePath}
        className="[overflow-wrap:anywhere] text-left text-accent underline decoration-accent/40 hover:decoration-accent"
      >
        {children}
      </button>
      {told && (
        <span role="status" className="ml-1.5 text-[12px] text-ink-secondary">
          {filePath === undefined ? t("chatLinks.findingFolder") : t("chatLinks.folderUnavailable", { path: relativePath })}
        </span>
      )}
    </>
  );
}

function SaveFileLink({ filePath, children }: { filePath: string; children?: ReactNode }) {
  const [state, setState] = useState<"idle" | "saved" | "failed">("idle");
  const [reason, setReason] = useState("");
  const [savedTo, setSavedTo] = useState("");

  const save = async () => {
    const saveFile = window.muragebox?.saveFile;
    if (!saveFile) {
      // an older shell has no save bridge; saying so beats the silent click
      // this change exists to remove
      setReason("Saving files needs a newer version of the desktop app");
      setState("failed");
      return;
    }
    try {
      const saved = await saveFile(filePath);
      // null means the user closed the save dialog, which is a decision
      // rather than a failure — say nothing
      if (!saved) return;
      setSavedTo(saved);
      setState("saved");
      setTimeout(() => setState("idle"), 4000);
    } catch (error) {
      // the bug being fixed here was a click that failed silently, so a
      // failed save says why rather than doing nothing
      setReason(error instanceof Error ? error.message : "That file could not be saved");
      setState("failed");
    }
  };

  return (
    <>
      <button
        type="button"
        onClick={() => void save()}
        title={`Save a copy: ${filePath}`}
        className="[overflow-wrap:anywhere] text-left text-accent underline decoration-accent/40 hover:decoration-accent"
      >
        {children}
      </button>
      {state !== "idle" && (
        <span className={`ml-1.5 text-[12px] ${state === "saved" ? "text-success" : "text-danger"}`}>
          {state === "saved" ? `Saved to ${savedTo}` : reason}
        </span>
      )}
    </>
  );
}

// A spoiler is "~~text~~" only: a lone "~" in a range such as "77~82" must not hide what follows it.
const GFM_OPTIONS = { singleTilde: false };

// Spoiler spans: GFM parses ~~text~~ to <del>; in bot messages that content
// is usually a spoiler (answers, plot points, surprises), not a deletion —
// hide it behind a tap-to-reveal chip instead of striking it through.
// Display only: the stored markdown, exports, and the model's own context
// all keep the raw ~~text~~.
function Spoiler({ children }: { children?: ReactNode }) {
  const [revealed, setRevealed] = useState(false);
  if (!revealed) {
    return (
      <span className="relative mx-px inline-block rounded px-1 py-px">
        <span
          aria-hidden="true"
          className="pointer-events-none select-none bg-raised text-transparent [&_*]:!text-transparent [&_a]:!no-underline"
        >
          {children}
        </span>
        <button
          type="button"
          aria-label="Reveal spoiler"
          title="Reveal spoiler"
          onClick={() => setRevealed(true)}
          className="absolute inset-0 rounded bg-raised/90"
        />
      </span>
    );
  }
  return (
    <span className="mx-px inline rounded px-1 py-px text-[13px] leading-relaxed text-ink underline decoration-dotted decoration-hairline underline-offset-2">
      {children}
      <button
        type="button"
        aria-label="Hide spoiler"
        title="Hide spoiler"
        onClick={() => setRevealed(false)}
        className="ml-1 rounded px-0.5 text-[11px] text-ink-secondary hover:text-ink"
      >
        Hide
      </button>
    </span>
  );
}

const markdownCache = createMarkdownRenderCache();

/** Test seam: drops every kept message rendering. */
export function clearChatMarkdownCache(): void {
  markdownCache.clear();
}

function ChatMarkdownComponent({ text: written, streaming = false, scope, questionCards, summary, onTaskChange }: {
  onTaskChange?: (offset: number, checked: boolean) => void;
  summary?: boolean;
  text: string;
  streaming?: boolean;
  /** QW Q2: this message's ```murage-question fences that became question cards ("0,2"): only those are hidden. */
  questionCards?: string;
  /** The conversation this message belongs to. Only a bubble that knows its
   * own bot and thread can offer a file link to the media resolver; without
   * it, file links keep exactly today's Save a copy behaviour. */
  scope?: WorkspaceScopeRef;
}) {
  // $$…$$, \[…\] and \(…\) come out before Markdown parses the text; a
  // single $ never does (lib/chat-math.ts). Each span comes back as a
  // <span data-chat-math="n"> that the span renderer below hands to KaTeX.
  const { text, preparing } = useMemo(() => questionFenceDisplay(written, streaming, questionCards), [written, streaming, questionCards]);
  const { text: source, spans } = useMemo(() => summary ? { text, spans: [] } : extractMath(repairMarkdownTables(text)), [text, summary]);
  const rehypePlugins = useMemo(() => [rehypeChatMath(spans)], [spans]);
  const element = (
      <Markdown
        remarkPlugins={[[remarkGfm, GFM_OPTIONS], remarkWindowsPathDestinations, remarkLoneListNumbers, remarkSoftBreaks]}
        rehypePlugins={rehypePlugins}
        urlTransform={urlTransform}
        components={summary ? {
          img: ({ alt, src }) => alt || src || written,
          a: ({ children, href }) => children || href || written,
          code: ({ children, node }) => <code>{children || written.slice(node?.position?.start.offset, node?.position?.end.offset)}</code>,
        } : {
          ...(onTaskChange && {
            input: ({ checked }: { checked?: boolean }) => <input type="checkbox" defaultChecked={checked} />,
            li: ({ className, children, node }: ComponentProps<"li"> & ExtraProps) => <li className={className}>
              {className === "task-list-item" ? <label data-task={node?.position?.start.offset}>{children}</label> : children}
            </li>,
          }),
          span({ node: _node, ...props }: ComponentProps<"span"> & { node?: unknown }) {
            const index = (props as Record<string, unknown>)["data-chat-math"];
            const span = typeof index === "string" ? spans[Number(index)] : undefined;
            if (span) return <ChatMath span={span} />;
            return <span {...props} />;
          },
          pre({ children }: { children?: ReactNode }) {
            // fenced code arrives as <pre><code class="language-x">…</code></pre>
            const child: any = Array.isArray(children) ? children[0] : children;
            const className: string = child?.props?.className ?? "";
            // the info string after the language ("```js wrap") rides on the code node
            const fence = parseFenceInfo(/language-([^\s]+)/.exec(className)?.[1] ?? "", child?.props?.node?.data?.meta);
            const lang = fence.lang;
            // children can be a string OR an array of strings/nodes — flatten
            // strings only, so String() never comma-joins an array
            const flat = (n: any): string =>
              typeof n === "string" ? n : Array.isArray(n) ? n.map(flat).join("") : (n?.props?.children ? flat(n.props.children) : "");
            const code = flat(child?.props?.children).replace(/\n$/, "");
            // a mermaid fence is a picture: drawn in a sandboxed frame, never
            // in this window (MermaidDiagram.tsx)
            if (lang.toLowerCase() === "mermaid") return <MermaidDiagram code={code} streaming={streaming} />;
            return <CodeBlock code={code} lang={lang} streaming={streaming} wrap={fence.wrap} />;
          },
          img({ src, alt }: { src?: string; alt?: string }) {
            // F5-T2: the shared image surface decides what may load; a path
            // or remote URL in model text is never fetched on sight
            return <MarkdownImage src={typeof src === "string" ? src : undefined} alt={alt} scope={scope} />;
          },
          code({ children }: { children?: ReactNode }) {
            // Adapted from OpenMausBot #1023: a path or identifier can be wider
            // than the bubble, and a token with no break opportunity has nowhere
            // to go but out of it. `.chat-md` (styles.css) already inherits
            // `overflow-wrap: anywhere`; upstream's `break-words` would override
            // that with `break-word`, which does not lower min-content, so a long
            // token in a table cell or a content-sized file-link button would
            // still push out. Inline code, links and file links state `anywhere`
            // themselves so a nearer `break-words` can never downgrade it.
            return (
              <code className="rounded bg-inset px-1 py-px text-[13px] [overflow-wrap:anywhere]">{children}</code>
            );
          },
          a({ href, children }: { href?: string; children?: ReactNode }) {
            if (href && parseEngineChatLink(href)) return <EngineChatLink href={href}>{children}</EngineChatLink>;
            const settingsAddress = parseSettingsAddress(href);
            if (settingsAddress) return <SettingsAddressLink address={settingsAddress}>{children}</SettingsAddressLink>;
            const localPath = localFilePath(href);
            if (localPath) return <LocalFileLink filePath={localPath} scope={scope}>{children}</LocalFileLink>;
            // A path relative to the conversation's folder is a file link
            // too. As an anchor it resolved against the app's own origin.
            const relative = relativeFileLink(href);
            if (relative !== null) return <WorkspaceRelativeLink relativePath={relative} scope={scope}>{children}</WorkspaceRelativeLink>;
            // A footnote or other in-reply jump stays in this window.
            if (href?.startsWith("#")) return <a href={href} className="[overflow-wrap:anywhere] text-accent underline decoration-accent/40 hover:decoration-accent">{children}</a>;
            // A bare GitHub pull request, issue or commit link becomes a compact pill; a link with the author's own words stays a link.
            const github = typeof children === "string" || (Array.isArray(children) && children.every((child) => typeof child === "string"))
              ? githubPillFor(href, Array.isArray(children) ? children.join("") : (children as string))
              : null;
            if (github) return <GithubRefPill link={github} />;
            return <MessageExternalLink href={href}>{children}</MessageExternalLink>;
          },
          table({ children }: { children?: ReactNode }) {
            return (
              <div className="chat-table overflow-x-auto">
                <table className="w-full border-collapse text-[13.5px]">{children}</table>
              </div>
            );
          },
          th({ children }: { children?: ReactNode }) {
            return (
              <th className="border-b border-hairline/40 px-2 py-1.5 text-left font-semibold">{children}</th>
            );
          },
          td({ children }: { children?: ReactNode }) {
            return <td className="border-b border-hairline/20 px-2 py-1.5 align-top">{children}</td>;
          },
          // Prose reads in its own direction (Arabic, Hebrew, Persian); code, tables of data and the chrome stay left to right.
          p({ children }: { children?: ReactNode }) {
            return <p dir="auto">{children}</p>;
          },
          // The gap between blocks is their container's (chat-md below), so a list item or a quotation that holds paragraphs needs one too.
          ul({ children }: { children?: ReactNode }) {
            return <ul dir="auto" className="list-disc space-y-1 ps-5 [&>li>p+*]:mt-2">{children}</ul>;
          },
          ol({ children, start }: { children?: ReactNode; start?: number }) {
            // a list that begins at 3 must count from 3, not 1
            return <ol dir="auto" start={start} className="list-decimal space-y-1 ps-5 [&>li>p+*]:mt-2">{children}</ol>;
          },
          h1({ children }: { children?: ReactNode }) {
            return <div dir="auto" className="mt-2 text-[16px] font-semibold">{children}</div>;
          },
          h2({ children }: { children?: ReactNode }) {
            return <div dir="auto" className="mt-2 text-[15.5px] font-semibold">{children}</div>;
          },
          h3({ children }: { children?: ReactNode }) {
            return <div dir="auto" className="mt-1.5 font-semibold">{children}</div>;
          },
          h4({ children }: { children?: ReactNode }) {
            return <div dir="auto" className="mt-1.5 font-semibold">{children}</div>;
          },
          h5({ children }: { children?: ReactNode }) {
            return <div dir="auto" className="mt-1.5 text-[14px] font-semibold">{children}</div>;
          },
          h6({ children }: { children?: ReactNode }) {
            return <div dir="auto" className="mt-1.5 text-[13.5px] font-semibold text-ink-secondary">{children}</div>;
          },
          blockquote({ children }: { children?: ReactNode }) {
            return (
              <blockquote dir="auto" style={{ borderInlineStartWidth: 2 }} className="border-hairline ps-3 text-ink-secondary [&>*+*]:mt-2">{children}</blockquote>
            );
          },
          del({ children }: { children?: ReactNode }) {
            return <Spoiler>{children}</Spoiler>;
          },
          hr() {
            return <hr className="border-hairline/40" />;
          },
        }}
      >
        {source}
      </Markdown>
  );
  // A file head can end at an opening fence or contain only a reference definition. Keep it inert and out of the reply cache.
  if (summary) {
    const { children } = Markdown(element.props as Options).props as { children?: ReactNode };
    return <div className="file-head">{children ?? written}</div>;
  }
  // G27 (upstream #4171): a finished message drawn again reuses its first rendering. react-markdown's `Markdown` is a
  // plain function of its options (no hooks; MarkdownHooks is the async one), so calling it gives the element tree
  // React would get. The tree reads the text (math spans come from it), this bubble's conversation, its question cards,
  // `streaming` and the language, so all of them are the key; a streaming message changes every chunk and is never kept.
  const drawn = streaming
    ? element
    : markdownCache.render(text, `${onTaskChange ? "tasks:" : ""}${scope?.botId ?? ""}\u0001${scope?.threadId ?? ""}\u0001${questionCards ?? ""}\u0001${localeVersion()}`, () => Markdown(element.props as Options));
  return (
    <div className="chat-md min-w-0 [&>*+*]:mt-2" onChange={onTaskChange && (event => {
      const box = event.target;
      if (!(box instanceof HTMLInputElement) || box.type !== "checkbox") return;
      const start = box.closest("label[data-task]")?.getAttribute("data-task");
      if (start == null) return;
      // Use the parsed list item, so examples in code blocks stay untouched.
      const offset = source.indexOf("[", Number(start));
      const markers = /\[[ xX]\]/g;
      // Math placeholders hide marker-shaped text such as E[X] in the parsed prefix.
      const before = restoreMathSource(source.slice(0, offset), spans);
      const original = source === written ? offset : [...blankHiddenFences(written, questionCards).matchAll(markers)][before.match(markers)?.length ?? 0]?.index;
      if (original != null && original >= 0) onTaskChange(original + 1, box.checked);
    })}>
      {drawn}
      {preparing &&<p className="text-[13px] text-ink-secondary" role="status">{t("chat.preparingQuestion")}</p>}
    </div>
  );
}

// F5-T3: `scope` is two strings a bubble builds on every render. Compared by
// value here so a transcript re-render (streaming, scrolling) does not parse
// every message's Markdown again just because the object identity moved.
type ChatMarkdownProps = Parameters<typeof ChatMarkdownComponent>[0];
function sameChatMarkdownProps(previous: ChatMarkdownProps, next: ChatMarkdownProps): boolean {
  if (previous.scope?.botId !== next.scope?.botId || previous.scope?.threadId !== next.scope?.threadId) return false;
  const keys = new Set([...Object.keys(previous), ...Object.keys(next)] as Array<keyof ChatMarkdownProps>);
  for (const key of keys) if (key !== "scope" && previous[key] !== next[key]) return false;
  return true;
}
export const ChatMarkdown = memo(ChatMarkdownComponent, sameChatMarkdownProps);
