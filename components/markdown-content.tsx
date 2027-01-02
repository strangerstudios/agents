"use client";

import ReactMarkdown, { defaultUrlTransform, type ExtraProps } from "react-markdown";
import remarkGfm from "remark-gfm";
import { type ComponentProps, type ReactNode, createContext, memo, useContext, useState } from "react";
import { DataChart, parseChartSpec } from "./data-chart";
import { useFeatures } from "@/lib/features-client";
import { SESSION_DECISIONS_FEATURE } from "@/lib/orchestrator/flags";
import { parseDecisionBlock, parseResolveBlock } from "@/lib/orchestrator/parser";
import {
  isFileSchemeHref,
  resolveInlineCodeWorkspaceFile,
  resolveWorkspaceFileHref,
  resolveWorkspaceHtmlSnippetRef,
  resolveWorkspaceImageRef,
  tokenizeWorkspaceFilePaths,
  workspaceMarkdownUrlTransform,
  type ResolvedWorkspaceFileLink,
} from "@/lib/workspace-file-links";
import {
  isInlineHtmlFenceLanguage,
  isWithinInlineHtmlSizeCap,
  parseInlineHtmlMeta,
} from "@/lib/inline-html-snippet";
import { InlineChatImage } from "./inline-chat-image";
import { InlineHtmlSnippet, InlineHtmlSnippetFile } from "./inline-html-snippet";
import { DecisionInlineChip, DecisionResolveInlineChip } from "./orchestrator/decision-chip";
import { stripSpokenCommentMarkers } from "@/lib/voice";

/** True inside a decision-card agent chat (orchestrator.session_decisions), so its decision fences render as chips. */
export const DecisionCardsChatContext = createContext(false);

export type WorkspaceFileLinksContextValue = {
  workspaceId: string;
  rootPath: string;
  onOpenFile: (relPath: string) => void;
};

/** Active workspace context for chat messages, turning in-workspace file links into Open-in-Files + Download controls. */
export const WorkspaceFileLinksContext = createContext<WorkspaceFileLinksContextValue | null>(null);

const InsidePreContext = createContext(false);
const InsideLinkContext = createContext(false);

type MarkdownContentProps = {
  content: string;
};

function CodeCopyButton({ code }: { code: string }) {
  const [copied, setCopied] = useState(false);
  function handleCopy() {
    navigator.clipboard.writeText(code).catch(() => {
      const ta = document.createElement("textarea");
      ta.value = code;
      ta.style.cssText = "position:fixed;opacity:0";
      document.body.appendChild(ta);
      ta.select();
      document.execCommand("copy");
      document.body.removeChild(ta);
    });
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  }
  return (
    <button
      className="rounded p-1 transition hover:opacity-70"
      onClick={handleCopy}
      style={{ color: "var(--fg-text-dim)" }}
      title={copied ? "Copied!" : "Copy code"}
      type="button"
    >
      {copied ? (
        <svg className="h-3.5 w-3.5" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24"><path d="M5 13l4 4L19 7" strokeLinecap="round" strokeLinejoin="round" /></svg>
      ) : (
        <svg className="h-3.5 w-3.5" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24"><rect height="13" rx="2" width="13" x="9" y="9" /><path d="M5 15H4a2 2 0 01-2-2V4a2 2 0 012-2h9a2 2 0 012 2v1" strokeLinecap="round" strokeLinejoin="round" /></svg>
      )}
    </button>
  );
}

function WorkspaceFileInlineLink({
  file,
  onOpenFile,
  codeStyle = false,
  children,
}: {
  file: ResolvedWorkspaceFileLink;
  onOpenFile: (relPath: string) => void;
  codeStyle?: boolean;
  children: ReactNode;
}) {
  return (
    <span className="inline">
      <span
        className={
          codeStyle
            ? "inline cursor-pointer rounded px-1.5 py-0.5 text-[13px] font-mono underline decoration-dotted underline-offset-2 transition hover:opacity-80 focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-[var(--fg-accent)] [overflow-wrap:anywhere] [box-decoration-break:clone] [-webkit-box-decoration-break:clone]"
            : "inline cursor-pointer underline underline-offset-2 transition hover:opacity-80 focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-[var(--fg-accent)] [overflow-wrap:anywhere]"
        }
        data-workspace-file-open={file.relPath}
        onClick={() => onOpenFile(file.relPath)}
        onKeyDown={(ev) => {
          if (ev.key === "Enter" || ev.key === " ") {
            ev.preventDefault();
            onOpenFile(file.relPath);
          }
        }}
        role="button"
        style={
          codeStyle
            ? { background: "var(--fg-elevated)", color: "var(--fg-accent-subtle-text)" }
            : { color: "var(--fg-accent-subtle-text)" }
        }
        tabIndex={0}
        title={`Open ${file.relPath} in Files`}
      >
        {children}
      </span>
      <a
        aria-label={`Download ${file.filename}`}
        className="ml-1 inline-flex h-6 w-6 shrink-0 items-center justify-center rounded align-middle transition hover:bg-[var(--fg-elevated)] hover:opacity-100"
        data-workspace-file-download={file.relPath}
        download={file.filename}
        href={file.downloadUrl}
        onClick={(ev) => ev.stopPropagation()}
        style={{ color: "var(--fg-text-muted)" }}
        title={`Download ${file.filename}`}
      >
        <svg aria-hidden="true" className="h-3.5 w-3.5" fill="none" stroke="currentColor" strokeWidth={1.5} viewBox="0 0 24 24">
          <path d="M3 16.5v2.25A2.25 2.25 0 005.25 21h13.5A2.25 2.25 0 0021 18.75V16.5M16.5 12L12 16.5m0 0L7.5 12m4.5 4.5V3" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      </a>
    </span>
  );
}

function renderLinkifiedText(
  text: string,
  wsFileLinks: WorkspaceFileLinksContextValue,
  keyPrefix: string,
): ReactNode {
  const segments = tokenizeWorkspaceFilePaths(text, wsFileLinks);
  if (segments.length === 1 && segments[0].type === "text") return text;
  return segments.map((seg, i) =>
    seg.type === "file" ? (
      <WorkspaceFileInlineLink
        key={`${keyPrefix}-f-${i}`}
        file={seg.file}
        onOpenFile={wsFileLinks.onOpenFile}
      >
        {seg.text}
      </WorkspaceFileInlineLink>
    ) : (
      seg.text
    ),
  );
}

function LinkifiedInline({ children }: { children: ReactNode }) {
  const wsFileLinks = useContext(WorkspaceFileLinksContext);
  const insideLink = useContext(InsideLinkContext);
  if (!wsFileLinks || insideLink) return <>{children}</>;

  if (typeof children === "string") {
    return <>{renderLinkifiedText(children, wsFileLinks, "s")}</>;
  }
  if (Array.isArray(children)) {
    return (
      <>
        {children.map((child, idx) => {
          if (typeof child !== "string") return child;
          const rendered = renderLinkifiedText(child, wsFileLinks, `a${idx}`);
          return rendered === child
            ? child
            : <span key={`t-${idx}`} className="contents">{rendered}</span>;
        })}
      </>
    );
  }
  return <>{children}</>;
}

function MarkdownLink({ href, children }: { href?: string; children?: ReactNode }) {
  const wsFileLinks = useContext(WorkspaceFileLinksContext);
  if (wsFileLinks && href) {
    const resolved = resolveWorkspaceFileHref(href, wsFileLinks);
    if (resolved) {
      return (
        <WorkspaceFileInlineLink file={resolved} onOpenFile={wsFileLinks.onOpenFile}>
          <InsideLinkContext.Provider value={true}>{children}</InsideLinkContext.Provider>
        </WorkspaceFileInlineLink>
      );
    }
  }
  // Never emit a clickable file:// link or empty href stripped by urlTransform.
  if (!href || isFileSchemeHref(href)) {
    return <span className="[overflow-wrap:anywhere]">{children}</span>;
  }
  return (
    <a
      className="underline underline-offset-2 hover:opacity-80"
      href={href}
      rel="noopener noreferrer"
      style={{ color: "var(--fg-accent-subtle-text)" }}
      target="_blank"
    >
      <InsideLinkContext.Provider value={true}>{children}</InsideLinkContext.Provider>
    </a>
  );
}

function extractText(children: ReactNode): string {
  if (typeof children === "string") return children;
  if (Array.isArray(children)) return children.map(extractText).join("");
  if (children && typeof children === "object" && "props" in children) {
    return extractText((children as { props: { children?: ReactNode } }).props.children);
  }
  return "";
}

function isBlockMediaImageSrc(
  src: unknown,
  wsFileLinks: WorkspaceFileLinksContextValue | null,
  inlineHtmlOn: boolean,
): boolean {
  const rawSrc = typeof src === "string" ? src.trim() : "";
  if (!rawSrc) return false;
  if (wsFileLinks) {
    if (inlineHtmlOn && resolveWorkspaceHtmlSnippetRef(rawSrc, wsFileLinks)) return true;
    if (resolveWorkspaceImageRef(rawSrc, wsFileLinks)) return true;
  }
  return /^https?:\/\//i.test(rawSrc);
}

function hasBlockMediaDescendant(
  node: unknown,
  wsFileLinks: WorkspaceFileLinksContextValue | null,
  inlineHtmlOn: boolean,
): boolean {
  if (!node || typeof node !== "object") return false;
  const children = (node as { children?: unknown[] }).children;
  if (!Array.isArray(children)) return false;
  for (const child of children) {
    if (child && typeof child === "object") {
      const el = child as { type?: string; tagName?: string; properties?: Record<string, unknown> };
      if (el.type === "element") {
        // Images inside links render inline <img> or fallback <span>, never block figures.
        if (el.tagName === "a") continue;
        if (el.tagName === "img") {
          if (isBlockMediaImageSrc(el.properties?.src, wsFileLinks, inlineHtmlOn)) return true;
          continue;
        }
      }
      if (hasBlockMediaDescendant(child, wsFileLinks, inlineHtmlOn)) return true;
    }
  }
  return false;
}

function getFenceMeta(node: unknown): string | undefined {
  if (!node || typeof node !== "object") return undefined;
  const data = (node as { data?: unknown }).data;
  if (!data || typeof data !== "object") return undefined;
  const meta = (data as { meta?: unknown }).meta;
  return typeof meta === "string" ? meta : undefined;
}

function MarkdownImage({
  src,
  alt,
  inlineHtmlOn,
}: {
  src?: string | Blob;
  alt?: string;
  inlineHtmlOn: boolean;
}) {
  const wsFileLinks = useContext(WorkspaceFileLinksContext);
  const insideLink = useContext(InsideLinkContext);
  const rawSrc = typeof src === "string" ? src.trim() : "";

  if (insideLink) {
    const imageRef = wsFileLinks && rawSrc ? resolveWorkspaceImageRef(rawSrc, wsFileLinks) : null;
    const resolvedSrc = imageRef
      ? imageRef.rawUrl
      : rawSrc && /^https?:\/\//i.test(rawSrc)
        ? rawSrc
        : null;
    if (resolvedSrc) {
      return (
        /* eslint-disable-next-line @next/next/no-img-element */
        <img
          alt={alt?.trim() || imageRef?.filename || "Image"}
          className="my-1 inline-block max-h-[320px] w-auto max-w-full rounded-lg border object-contain align-middle"
          data-inline-linked-image={imageRef ? "workspace" : "external"}
          loading="lazy"
          referrerPolicy="no-referrer"
          src={resolvedSrc}
          style={{ borderColor: "var(--fg-elevated-border)" }}
        />
      );
    }
    return (
      <span
        className="my-1 inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-xs"
        data-inline-image-blocked="1"
        style={{
          borderColor: "var(--fg-elevated-border)",
          background: "var(--fg-tool-bg)",
          color: "var(--fg-text-muted)",
        }}
      >
        <span>Image unavailable{alt?.trim() ? `: ${alt.trim()}` : ""}</span>
      </span>
    );
  }

  if (wsFileLinks && rawSrc) {
    const htmlRef = resolveWorkspaceHtmlSnippetRef(rawSrc, wsFileLinks);
    if (htmlRef) {
      if (!inlineHtmlOn) {
        return (
          <WorkspaceFileInlineLink file={htmlRef} onOpenFile={wsFileLinks.onOpenFile}>
            {alt?.trim() || htmlRef.filename}
          </WorkspaceFileInlineLink>
        );
      }
      return (
        <InlineHtmlSnippetFile
          caption={alt}
          file={htmlRef}
          onOpenFile={wsFileLinks.onOpenFile}
        />
      );
    }
    const imageRef = resolveWorkspaceImageRef(rawSrc, wsFileLinks);
    if (imageRef) {
      return (
        <InlineChatImage
          alt={alt}
          onOpenFile={wsFileLinks.onOpenFile}
          src={imageRef.rawUrl}
          workspaceFile={imageRef}
        />
      );
    }
  }

  if (rawSrc && /^https?:\/\//i.test(rawSrc)) {
    return <InlineChatImage alt={alt} src={rawSrc} />;
  }

  return (
    <span
      className="my-2 inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-xs"
      data-inline-image-blocked="1"
      style={{
        borderColor: "var(--fg-elevated-border)",
        background: "var(--fg-tool-bg)",
        color: "var(--fg-text-muted)",
      }}
    >
      <span>Image unavailable{alt?.trim() ? `: ${alt.trim()}` : ""}</span>
    </span>
  );
}

function MarkdownCode({
  className,
  children,
  orchestratorOn,
  inlineHtmlOn,
  node,
  ...rest
}: ComponentProps<"code"> & ExtraProps & { orchestratorOn: boolean; inlineHtmlOn: boolean }) {
  const insidePre = useContext(InsidePreContext);
  const insideLink = useContext(InsideLinkContext);
  const wsFileLinks = useContext(WorkspaceFileLinksContext);
  const isInline = !insidePre && !className;

  if (isInline) {
    if (wsFileLinks && !insideLink) {
      const rawText = extractText(children);
      const whole = resolveInlineCodeWorkspaceFile(rawText, wsFileLinks);
      if (whole) {
        return (
          <WorkspaceFileInlineLink
            codeStyle
            file={whole}
            onOpenFile={wsFileLinks.onOpenFile}
          >
            {children}
          </WorkspaceFileInlineLink>
        );
      }
      if (typeof children === "string") {
        const segs = tokenizeWorkspaceFilePaths(children, wsFileLinks);
        if (segs.some((s) => s.type === "file")) {
          return (
            <code
              className="rounded px-1.5 py-0.5 text-[13px] font-mono [overflow-wrap:anywhere] [box-decoration-break:clone] [-webkit-box-decoration-break:clone]"
              style={{ background: "var(--fg-elevated)", color: "var(--fg-accent-subtle-text)" }}
              {...rest}
            >
              {segs.map((seg, i) =>
                seg.type === "file" ? (
                  <WorkspaceFileInlineLink
                    key={`ic-${i}`}
                    file={seg.file}
                    onOpenFile={wsFileLinks.onOpenFile}
                  >
                    {seg.text}
                  </WorkspaceFileInlineLink>
                ) : (
                  seg.text
                ),
              )}
            </code>
          );
        }
      }
    }
    return (
      <code
        className="rounded px-1.5 py-0.5 text-[13px] font-mono [overflow-wrap:anywhere] [box-decoration-break:clone] [-webkit-box-decoration-break:clone]"
        style={{ background: "var(--fg-elevated)", color: "var(--fg-accent-subtle-text)" }}
        {...rest}
      >
        {children}
      </code>
    );
  }

  const language = className?.replace("language-", "") || "";
  const codeText = extractText(children).replace(/\n$/, "");
  if (inlineHtmlOn && isInlineHtmlFenceLanguage(language) && isWithinInlineHtmlSizeCap(codeText)) {
    const meta = parseInlineHtmlMeta(getFenceMeta(node));
    return (
      <InlineHtmlSnippet
        html={codeText}
        initialHeight={meta.height}
        title={meta.title}
      />
    );
  }
  if (language === "chart") {
    const spec = parseChartSpec(codeText);
    if (spec) return <DataChart spec={spec} />;
    // fall through to a normal code block if the JSON is malformed
  }
  // The agent's "that ask was rhetorical" answer to an unfiled-ask nudge is for the detector only.
  if (language === "decision-none") return null;
  if (orchestratorOn && language === "decision") {
    const spec = parseDecisionBlock(codeText);
    if (spec) return <DecisionInlineChip spec={spec} />;
  }
  if (orchestratorOn && language === "decision-resolve") {
    const spec = parseResolveBlock(codeText);
    if (spec) return <DecisionResolveInlineChip spec={spec} />;
  }
  return (
    <div className="group/code mb-3 overflow-hidden rounded-xl border" style={{ borderColor: "var(--fg-elevated-border)", background: "var(--fg-tool-bg)" }}>
      <div className="flex items-center justify-between border-b px-3 py-1.5" style={{ borderColor: "var(--fg-elevated-border)" }}>
        <span className="text-[11px] uppercase tracking-widest" style={{ color: "var(--fg-text-dim)" }}>
          {language || "code"}
        </span>
        <CodeCopyButton code={codeText} />
      </div>
      <pre className="overflow-x-auto p-4">
        <code
          className="text-[13px] font-mono leading-6"
          style={{ color: "var(--fg-text-secondary)" }}
          {...rest}
        >
          {children}
        </code>
      </pre>
    </div>
  );
}

function MarkdownContentImpl({ content }: MarkdownContentProps) {
  const features = useFeatures();
  const cardsChat = useContext(DecisionCardsChatContext);
  const wsFileLinks = useContext(WorkspaceFileLinksContext);
  // Decision fences render as chips everywhere under the orchestrator flag, and in decision-card chats under the session flag.
  const orchestratorOn = features.isEnabled("orchestrator") || (cardsChat && features.isEnabled(SESSION_DECISIONS_FEATURE));
  const inlineHtmlOn = features.isEnabled("chat.inline_html");
  const cleanContent = stripSpokenCommentMarkers(content);
  return (
    <ReactMarkdown
      remarkPlugins={[remarkGfm]}
      urlTransform={(url, key) =>
        workspaceMarkdownUrlTransform(url, key, wsFileLinks, defaultUrlTransform, {
          allowHtmlEmbeds: inlineHtmlOn,
        })
      }
      components={{
        p: ({ node, children }: ComponentProps<"p"> & ExtraProps) =>
          hasBlockMediaDescendant(node, wsFileLinks, inlineHtmlOn) ? (
            <div className="mb-3 last:mb-0 leading-7 [overflow-wrap:anywhere]"><LinkifiedInline>{children}</LinkifiedInline></div>
          ) : (
            <p className="mb-3 last:mb-0 leading-7 [overflow-wrap:anywhere]"><LinkifiedInline>{children}</LinkifiedInline></p>
          ),
        img: ({ src, alt }) => <MarkdownImage alt={alt} inlineHtmlOn={inlineHtmlOn} src={src} />,
        h1: ({ children }) => (
          <h1 className="mb-3 mt-5 text-xl font-semibold" style={{ color: "var(--fg-text)" }}><LinkifiedInline>{children}</LinkifiedInline></h1>
        ),
        h2: ({ children }) => (
          <h2 className="mb-3 mt-4 text-lg font-semibold" style={{ color: "var(--fg-text)" }}><LinkifiedInline>{children}</LinkifiedInline></h2>
        ),
        h3: ({ children }) => (
          <h3 className="mb-2 mt-3 text-base font-semibold" style={{ color: "var(--fg-text)" }}><LinkifiedInline>{children}</LinkifiedInline></h3>
        ),
        ul: ({ children }) => (
          <ul className="mb-3 ml-5 list-disc space-y-1">{children}</ul>
        ),
        ol: ({ children }) => (
          <ol className="mb-3 ml-5 list-decimal space-y-1">{children}</ol>
        ),
        li: ({ children }) => <li className="leading-7 [overflow-wrap:anywhere]"><LinkifiedInline>{children}</LinkifiedInline></li>,
        a: ({ href, children }) => <MarkdownLink href={href}>{children}</MarkdownLink>,
        strong: ({ children }) => (
          <strong className="font-semibold" style={{ color: "var(--fg-text)" }}><LinkifiedInline>{children}</LinkifiedInline></strong>
        ),
        em: ({ children }) => (
          <em className="italic" style={{ color: "var(--fg-text-secondary)" }}><LinkifiedInline>{children}</LinkifiedInline></em>
        ),
        del: ({ children }) => (
          <del><LinkifiedInline>{children}</LinkifiedInline></del>
        ),
        blockquote: ({ children }) => (
          <blockquote className="mb-3 border-l-2 pl-4 italic" style={{ borderColor: "var(--fg-accent-subtle-border)", color: "var(--fg-text-secondary)" }}>
            <LinkifiedInline>{children}</LinkifiedInline>
          </blockquote>
        ),
        code: (props: ComponentProps<"code">) => <MarkdownCode {...props} inlineHtmlOn={inlineHtmlOn} orchestratorOn={orchestratorOn} />,
        pre: ({ children }) => <InsidePreContext.Provider value={true}>{children}</InsidePreContext.Provider>,
        table: ({ children }) => (
          <div className="mb-3 overflow-x-auto rounded-xl border" style={{ borderColor: "var(--fg-elevated-border)" }}>
            <table className="w-full text-sm">{children}</table>
          </div>
        ),
        th: ({ children }) => (
          <th className="border-b px-3 py-2 text-left font-semibold" style={{ borderColor: "var(--fg-elevated-border)", background: "var(--fg-elevated)", color: "var(--fg-text)" }}>
            <LinkifiedInline>{children}</LinkifiedInline>
          </th>
        ),
        td: ({ children }) => (
          <td className="border-b px-3 py-2" style={{ borderColor: "var(--fg-elevated-border)", color: "var(--fg-text-secondary)" }}>
            <LinkifiedInline>{children}</LinkifiedInline>
          </td>
        ),
        hr: () => <hr className="my-4" style={{ borderColor: "var(--fg-elevated-border)" }} />,
      }}
    >
      {cleanContent}
    </ReactMarkdown>
  );
}

// Only prop is the `content` string, so a shallow-compare memo prevents
// completed messages from re-parsing markdown on every streaming frame.
export const MarkdownContent = memo(MarkdownContentImpl);
