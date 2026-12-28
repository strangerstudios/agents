import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ReactMarkdown, { defaultUrlTransform } from "react-markdown";
import remarkGfm from "remark-gfm";
import type * as FileLinksModule from "../lib/workspace-file-links";

register("../scripts/test-ts-loader.mjs", import.meta.url);

const {
  normalizeWorkspaceRootPath,
  hasValidFileExtension,
  isFileSchemeHref,
  resolveWorkspaceFileHref,
  resolveInlineCodeWorkspaceFile,
  tokenizeWorkspaceFilePaths,
  workspaceMarkdownUrlTransform,
}: typeof FileLinksModule = await import("../lib/workspace-file-links" + ".ts");

const CTX = { workspaceId: "ws_acme_01", rootPath: "/srv/acme/work" };

describe("normalizeWorkspaceRootPath", () => {
  it("normalizes valid POSIX roots and rejects invalid or virtual roots", () => {
    assert.equal(normalizeWorkspaceRootPath("/srv/acme/work"), "/srv/acme/work");
    assert.equal(normalizeWorkspaceRootPath("/srv/acme/work/"), "/srv/acme/work");
    assert.equal(normalizeWorkspaceRootPath("/srv//acme/work///"), "/srv/acme/work");
    assert.equal(normalizeWorkspaceRootPath("/"), "/");
    assert.equal(normalizeWorkspaceRootPath("-"), null);
    assert.equal(normalizeWorkspaceRootPath(""), null);
    assert.equal(normalizeWorkspaceRootPath(null), null);
    assert.equal(normalizeWorkspaceRootPath("srv/acme/work"), null);
    assert.equal(normalizeWorkspaceRootPath("/srv/acme/../other"), null);
    assert.equal(normalizeWorkspaceRootPath("/srv/acme/\0work"), null);
  });
});

describe("hasValidFileExtension", () => {
  it("accepts normal and multi-dot file extensions and rejects dirs/dotfiles/version-only dots", () => {
    assert.equal(hasValidFileExtension("report.pdf"), true);
    assert.equal(hasValidFileExtension("archive.tar.gz"), true);
    assert.equal(hasValidFileExtension("bundle.7z"), true);
    assert.equal(hasValidFileExtension("video.mp4"), true);
    assert.equal(hasValidFileExtension(".env.example"), true);
    assert.equal(hasValidFileExtension("Makefile"), false);
    assert.equal(hasValidFileExtension(".gitignore"), false);
    assert.equal(hasValidFileExtension("node-22.24.0"), false);
    assert.equal(hasValidFileExtension("trailing."), false);
  });
});

describe("resolveWorkspaceFileHref", () => {
  it("resolves explicit file:// URLs inside rootPath with optional fragments and percent-encoding", () => {
    const basic = resolveWorkspaceFileHref("file:///srv/acme/work/notes/report.pdf", CTX);
    assert.deepEqual(basic, {
      relPath: "notes/report.pdf",
      filename: "report.pdf",
      downloadUrl: "/api/workspaces/ws_acme_01/files?path=notes%2Freport.pdf&raw=1&download=1",
    });

    const withLines = resolveWorkspaceFileHref("file:///srv/acme/work/notes/report.pdf#L10-L20", CTX);
    assert.deepEqual(withLines, {
      relPath: "notes/report.pdf",
      filename: "report.pdf",
      downloadUrl: "/api/workspaces/ws_acme_01/files?path=notes%2Freport.pdf&raw=1&download=1",
    });

    const localhost = resolveWorkspaceFileHref("file://localhost/srv/acme/work/My%20Report.pdf", CTX);
    assert.deepEqual(localhost, {
      relPath: "My Report.pdf",
      filename: "My Report.pdf",
      downloadUrl: "/api/workspaces/ws_acme_01/files?path=My%20Report.pdf&raw=1&download=1",
    });

    const trailingRootSlash = resolveWorkspaceFileHref(
      "file:///srv/acme/work/notes/report.pdf",
      { workspaceId: "ws/1", rootPath: "/srv/acme/work/" },
    );
    assert.equal(trailingRootSlash?.relPath, "notes/report.pdf");
    assert.equal(
      trailingRootSlash?.downloadUrl,
      "/api/workspaces/ws%2F1/files?path=notes%2Freport.pdf&raw=1&download=1",
    );
  });

  it("resolves explicit absolute POSIX paths inside rootPath with #L and :line suffixes", () => {
    const abs = resolveWorkspaceFileHref("/srv/acme/work/src/index.ts:42", CTX);
    assert.deepEqual(abs, {
      relPath: "src/index.ts",
      filename: "index.ts",
      downloadUrl: "/api/workspaces/ws_acme_01/files?path=src%2Findex.ts&raw=1&download=1",
    });

    const absLines = resolveWorkspaceFileHref("/srv/acme/work/src/index.ts#L10-L20", CTX);
    assert.equal(absLines?.relPath, "src/index.ts");
  });

  it("resolves safe relative markdown file links and ignores domains, app routes, anchors, and external URLs", () => {
    const rel = resolveWorkspaceFileHref("notes/report.pdf", CTX);
    assert.equal(rel?.relPath, "notes/report.pdf");
    assert.equal(rel?.downloadUrl, "/api/workspaces/ws_acme_01/files?path=notes%2Freport.pdf&raw=1&download=1");

    const dotRel = resolveWorkspaceFileHref("./notes/summary.md#L5", CTX);
    assert.equal(dotRel?.relPath, "notes/summary.md");

    const rootFile = resolveWorkspaceFileHref("report.pdf", CTX);
    assert.equal(rootFile?.relPath, "report.pdf");

    const srcFile = resolveWorkspaceFileHref("src/index.ts", CTX);
    assert.equal(srcFile?.relPath, "src/index.ts");

    const rootFileWithLine = resolveWorkspaceFileHref("main.ts:42", CTX);
    assert.equal(rootFileWithLine?.relPath, "main.ts");

    // Explicit ./ allows a local file even if named like a domain
    const explicitLocalDomain = resolveWorkspaceFileHref("./example.com", CTX);
    assert.equal(explicitLocalDomain?.relPath, "example.com");

    // Bare domains without ./ must NEVER match as workspace files
    assert.equal(resolveWorkspaceFileHref("example.com", CTX), null);
    assert.equal(resolveWorkspaceFileHref("foo.com/bar.html", CTX), null);
    assert.equal(resolveWorkspaceFileHref("docs.acme.io/guide.md", CTX), null);
    assert.equal(resolveWorkspaceFileHref("sub.acme.co.uk/index.html", CTX), null);
    assert.equal(resolveWorkspaceFileHref("acme.dev", CTX), null);

    // Must NEVER touch app routes, anchors, external URLs, or extensionless links
    assert.equal(resolveWorkspaceFileHref("/artifacts/abc12345", CTX), null);
    assert.equal(resolveWorkspaceFileHref("/api/workspaces/ws_acme_01/files", CTX), null);
    assert.equal(resolveWorkspaceFileHref("#section-heading", CTX), null);
    assert.equal(resolveWorkspaceFileHref("https://example.com/notes/report.pdf", CTX), null);
    assert.equal(resolveWorkspaceFileHref("http://example.com/notes/report.pdf", CTX), null);
    assert.equal(resolveWorkspaceFileHref("mailto:user@example.com", CTX), null);
    assert.equal(resolveWorkspaceFileHref("javascript:alert(1)", CTX), null);
    assert.equal(resolveWorkspaceFileHref("//example.com/notes/report.pdf", CTX), null);
    assert.equal(resolveWorkspaceFileHref("notes/report.pdf?download=1", CTX), null);
    assert.equal(resolveWorkspaceFileHref("notes/subdir", CTX), null);
    assert.equal(resolveWorkspaceFileHref("notes/", CTX), null);
  });

  it("enforces strict root segment boundaries, traversal rejection, and host/null-byte safety", () => {
    // Sibling prefix must NEVER match
    assert.equal(resolveWorkspaceFileHref("file:///srv/acme/work-other/a.pdf", CTX), null);
    assert.equal(resolveWorkspaceFileHref("/srv/acme/work-other/a.pdf", CTX), null);

    // Root itself and directories must NEVER match
    assert.equal(resolveWorkspaceFileHref("file:///srv/acme/work", CTX), null);
    assert.equal(resolveWorkspaceFileHref("file:///srv/acme/work/", CTX), null);
    assert.equal(resolveWorkspaceFileHref("file:///srv/acme/work/notes/", CTX), null);

    // Non-local file:// host must NEVER match
    assert.equal(resolveWorkspaceFileHref("file://evil.example/srv/acme/work/notes/a.pdf", CTX), null);

    // Traversal, encoded traversal, null bytes, backslashes, malformed percent-encoding
    assert.equal(resolveWorkspaceFileHref("file:///srv/acme/work/../secret.txt", CTX), null);
    assert.equal(resolveWorkspaceFileHref("file:///srv/acme/work/%2e%2e/secret.txt", CTX), null);
    assert.equal(resolveWorkspaceFileHref("file:///srv/acme/work/%2E%2E/secret.txt", CTX), null);
    assert.equal(resolveWorkspaceFileHref("file:///srv/acme/work/%252e%252e/secret.txt", CTX), null);
    assert.equal(resolveWorkspaceFileHref("file:///srv/acme/work/notes%2f..%2fsecret.txt", CTX), null);
    assert.equal(resolveWorkspaceFileHref("file:///srv/acme/work/notes/a.pdf%00.txt", CTX), null);
    assert.equal(resolveWorkspaceFileHref("/srv/acme/work/notes/a.pdf\0", CTX), null);
    assert.equal(resolveWorkspaceFileHref("../secret.txt", CTX), null);
    assert.equal(resolveWorkspaceFileHref("./../secret.txt", CTX), null);
    assert.equal(resolveWorkspaceFileHref("notes/../../secret.txt", CTX), null);
    assert.equal(resolveWorkspaceFileHref("notes/%2e%2e/secret.txt", CTX), null);
    assert.equal(resolveWorkspaceFileHref("notes\\report.pdf", CTX), null);
    assert.equal(resolveWorkspaceFileHref("file:///srv/acme/work/%ZZ.pdf", CTX), null);

    // Outside-root file:// URL
    assert.equal(resolveWorkspaceFileHref("file:///etc/passwd", CTX), null);
    assert.equal(resolveWorkspaceFileHref("file:///etc/hosts.txt", CTX), null);
  });

  it("handles rootPath='/' safely without matching app routes without extensions", () => {
    const rootCtx = { workspaceId: "ws_root", rootPath: "/" };
    assert.equal(resolveWorkspaceFileHref("/srv/acme/report.pdf", rootCtx)?.relPath, "srv/acme/report.pdf");
    assert.equal(resolveWorkspaceFileHref("/artifacts/abc12345", rootCtx), null);
    assert.equal(resolveWorkspaceFileHref("/api/workspaces/ws_root/files", rootCtx), null);
  });
});

describe("resolveInlineCodeWorkspaceFile", () => {
  it("resolves single inline-code absolute paths including spaces and line suffixes", () => {
    assert.equal(
      resolveInlineCodeWorkspaceFile("/srv/acme/work/notes/report.pdf", CTX)?.relPath,
      "notes/report.pdf",
    );
    assert.equal(
      resolveInlineCodeWorkspaceFile("/srv/acme/work/notes/Final Report.pdf", CTX)?.relPath,
      "notes/Final Report.pdf",
    );
    assert.deepEqual(
      resolveInlineCodeWorkspaceFile("/srv/acme/work/src/app.tsx#L10-L20", CTX),
      {
        relPath: "src/app.tsx",
        filename: "app.tsx",
        downloadUrl: "/api/workspaces/ws_acme_01/files?path=src%2Fapp.tsx&raw=1&download=1",
      },
    );
    assert.equal(
      resolveInlineCodeWorkspaceFile("file:///srv/acme/work/notes/report.pdf", CTX)?.relPath,
      "notes/report.pdf",
    );
  });

  it("rejects relative inline code, directories, multiline snippets, sibling roots, and traversal", () => {
    assert.equal(resolveInlineCodeWorkspaceFile("notes/report.pdf", CTX), null);
    assert.equal(resolveInlineCodeWorkspaceFile("/srv/acme/work/notes/", CTX), null);
    assert.equal(resolveInlineCodeWorkspaceFile("/srv/acme/work", CTX), null);
    assert.equal(resolveInlineCodeWorkspaceFile("/srv/acme/work-other/report.pdf", CTX), null);
    assert.equal(resolveInlineCodeWorkspaceFile("/srv/acme/work/../secret.txt", CTX), null);
    assert.equal(resolveInlineCodeWorkspaceFile("/srv/acme/work/a.pdf\n/srv/acme/work/b.pdf", CTX), null);
  });
});

describe("tokenizeWorkspaceFilePaths", () => {
  it("auto-linkifies bare in-workspace paths and strips trailing sentence punctuation", () => {
    const segs = tokenizeWorkspaceFilePaths(
      "Saved to /srv/acme/work/notes/report.pdf. Also check (/srv/acme/work/src/app.ts:42), and \"/srv/acme/work/docs/plan.md#L10-L20\";",
      CTX,
    );
    assert.deepEqual(
      segs.map((s) => (s.type === "file" ? { type: "file", text: s.text, relPath: s.file.relPath } : s)),
      [
        { type: "text", text: "Saved to " },
        { type: "file", text: "/srv/acme/work/notes/report.pdf", relPath: "notes/report.pdf" },
        { type: "text", text: ". Also check (" },
        { type: "file", text: "/srv/acme/work/src/app.ts:42", relPath: "src/app.ts" },
        { type: "text", text: "), and \"" },
        { type: "file", text: "/srv/acme/work/docs/plan.md#L10-L20", relPath: "docs/plan.md" },
        { type: "text", text: "\";" },
      ],
    );
  });

  it("handles bare file:// URLs, colons after paths, exclamation/question punctuation, and parentheses inside filenames", () => {
    const segs = tokenizeWorkspaceFilePaths(
      "Path: /srv/acme/work/docs/report(1).pdf: see file:///srv/acme/work/notes/summary.txt! Or /srv/acme/work/notes/faq.md?",
      CTX,
    );
    assert.deepEqual(
      segs.map((s) => (s.type === "file" ? { text: s.text, relPath: s.file.relPath } : s.text)),
      [
        "Path: ",
        { text: "/srv/acme/work/docs/report(1).pdf", relPath: "docs/report(1).pdf" },
        ": see ",
        { text: "file:///srv/acme/work/notes/summary.txt", relPath: "notes/summary.txt" },
        "! Or ",
        { text: "/srv/acme/work/notes/faq.md", relPath: "notes/faq.md" },
        "?",
      ],
    );

    // Query strings on bare paths are not stripped and stay plain text
    assert.deepEqual(
      tokenizeWorkspaceFilePaths("Query /srv/acme/work/notes/report.pdf?download=1 stays plain.", CTX),
      [{ type: "text", text: "Query /srv/acme/work/notes/report.pdf?download=1 stays plain." }],
    );
  });

  it("resets cached per-root RegExp state across repeated scans", () => {
    const first = tokenizeWorkspaceFilePaths("/srv/acme/work/a.pdf", CTX);
    const second = tokenizeWorkspaceFilePaths("/srv/acme/work/b.pdf", CTX);
    assert.equal(first[0].type, "file");
    assert.equal(second[0].type, "file");
    if (first[0].type === "file" && second[0].type === "file") {
      assert.equal(first[0].file.relPath, "a.pdf");
      assert.equal(second[0].file.relPath, "b.pdf");
    }
  });

  it("never matches sibling roots, URLs containing the root substring, directories, or traversal", () => {
    const untouched = [
      "Visit https://example.com/srv/acme/work/notes/report.pdf for details.",
      "Other root /srv/acme/work-other/notes/report.pdf stays plain.",
      "Root folder /srv/acme/work and dir /srv/acme/work/notes/ stay plain.",
      "Extensionless /srv/acme/work/notes/README stays plain.",
      "Traversal /srv/acme/work/../secret.txt and /srv/acme/work/%2e%2e/secret.txt stay plain.",
      "Prefixed foo/srv/acme/work/notes/report.pdf stays plain.",
    ];
    for (const text of untouched) {
      assert.deepEqual(tokenizeWorkspaceFilePaths(text, CTX), [{ type: "text", text }], `Should not linkify: ${text}`);
    }
  });
});

describe("workspaceMarkdownUrlTransform & isFileSchemeHref (real defaultUrlTransform)", () => {
  it("passes resolved workspace hrefs (including file:// and main.ts:42) and strips unsafe URLs", () => {
    assert.equal(isFileSchemeHref("file:///srv/acme/work/a.pdf"), true);
    assert.equal(isFileSchemeHref("FILE:///srv/acme/work/a.pdf"), true);
    assert.equal(isFileSchemeHref("https://example.com"), false);

    // Real defaultUrlTransform blanks main.ts:42 as an unknown protocol; our transform preserves it when workspace is active.
    assert.equal(defaultUrlTransform("main.ts:42"), "");
    assert.equal(
      workspaceMarkdownUrlTransform("main.ts:42", "href", CTX, defaultUrlTransform),
      "main.ts:42",
    );
    assert.equal(
      workspaceMarkdownUrlTransform("main.ts:42", "href", null, defaultUrlTransform),
      "",
    );

    // Allowed when active + inside root
    assert.equal(
      workspaceMarkdownUrlTransform("file:///srv/acme/work/notes/report.pdf#L10", "href", CTX, defaultUrlTransform),
      "file:///srv/acme/work/notes/report.pdf#L10",
    );

    // Blocked when outside root, traversal, non-href attribute (img src), or no workspace context
    assert.equal(
      workspaceMarkdownUrlTransform("file:///etc/passwd", "href", CTX, defaultUrlTransform),
      "",
    );
    assert.equal(
      workspaceMarkdownUrlTransform("file:///srv/acme/work-other/report.pdf", "href", CTX, defaultUrlTransform),
      "",
    );
    assert.equal(
      workspaceMarkdownUrlTransform("file:///srv/acme/work/../secret.txt", "href", CTX, defaultUrlTransform),
      "",
    );
    assert.equal(
      workspaceMarkdownUrlTransform("file:///srv/acme/work/notes/report.pdf", "src", CTX, defaultUrlTransform),
      "",
    );
    assert.equal(
      workspaceMarkdownUrlTransform("file:///srv/acme/work/notes/report.pdf", "href", null, defaultUrlTransform),
      "",
    );

    // Normal URLs still go through real defaultUrlTransform
    assert.equal(
      workspaceMarkdownUrlTransform("https://example.com/a", "href", CTX, defaultUrlTransform),
      "https://example.com/a",
    );
    assert.equal(
      workspaceMarkdownUrlTransform("javascript:alert(1)", "href", CTX, defaultUrlTransform),
      "",
    );
  });
});

describe("ReactMarkdown integration with real defaultUrlTransform", () => {
  it("handles main.ts:42, domains, bold links, code-in-link, table cells, and fenced blocks with no language", () => {
    const InsidePre = React.createContext(false);
    const InsideLink = React.createContext(false);

    function renderMd(markdown: string, ctx: { workspaceId: string; rootPath: string } | null) {
      const renderFileSpan = (relPath: string, downloadUrl: string, children: React.ReactNode, key?: string) =>
        React.createElement(
          "span",
          { key, "data-ws-chip": relPath },
          React.createElement("span", { role: "button", tabIndex: 0, "data-open": relPath }, children),
          React.createElement("a", { href: downloadUrl, download: relPath.split("/").pop(), "data-download": relPath }, "dl"),
        );

      const Linkified = ({ children }: { children?: React.ReactNode }) => {
        const insideLink = React.useContext(InsideLink);
        if (!ctx || insideLink) return React.createElement(React.Fragment, null, children);
        const linkifyStr = (s: string, prefix: string) => {
          const segs = tokenizeWorkspaceFilePaths(s, ctx);
          if (segs.length === 1 && segs[0].type === "text") return s;
          return segs.map((seg, i) =>
            seg.type === "file"
              ? renderFileSpan(seg.file.relPath, seg.file.downloadUrl, seg.text, `${prefix}-${i}`)
              : seg.text,
          );
        };
        if (typeof children === "string") return React.createElement(React.Fragment, null, linkifyStr(children, "s"));
        if (Array.isArray(children)) {
          return React.createElement(
            React.Fragment,
            null,
            children.map((c, idx) => (typeof c === "string" ? linkifyStr(c, `a${idx}`) : c)),
          );
        }
        return React.createElement(React.Fragment, null, children);
      };

      const LinkComp = ({ href, children }: { href?: string; children?: React.ReactNode }) => {
        if (ctx && href) {
          const resolved = resolveWorkspaceFileHref(href, ctx);
          if (resolved) {
            return renderFileSpan(
              resolved.relPath,
              resolved.downloadUrl,
              React.createElement(InsideLink.Provider, { value: true }, children),
            );
          }
        }
        if (!href || isFileSchemeHref(href)) {
          return React.createElement("span", { "data-safe-fallback": "1" }, children);
        }
        return React.createElement(
          "a",
          { href, target: "_blank" },
          React.createElement(InsideLink.Provider, { value: true }, children),
        );
      };

      const CodeComp = ({ className, children }: { className?: string; children?: React.ReactNode }) => {
        const insidePre = React.useContext(InsidePre);
        const insideLink = React.useContext(InsideLink);
        const isInline = !insidePre && !className;
        if (isInline && ctx && !insideLink && typeof children === "string") {
          const whole = resolveInlineCodeWorkspaceFile(children, ctx);
          if (whole) return renderFileSpan(whole.relPath, whole.downloadUrl, children);
        }
        return React.createElement("code", { className }, children);
      };

      return renderToStaticMarkup(
        React.createElement(
          ReactMarkdown,
          {
            remarkPlugins: [remarkGfm],
            urlTransform: (url, key) => workspaceMarkdownUrlTransform(url, key, ctx, defaultUrlTransform),
            components: {
              p: ({ children }) => React.createElement("p", null, React.createElement(Linkified, null, children)),
              strong: ({ children }) => React.createElement("strong", null, React.createElement(Linkified, null, children)),
              td: ({ children }) => React.createElement("td", null, React.createElement(Linkified, null, children)),
              a: LinkComp,
              code: CodeComp,
              pre: ({ children }) => React.createElement(InsidePre.Provider, { value: true }, React.createElement("pre", null, children)),
            },
          },
          markdown,
        ),
      );
    }

    const md = [
      "[In Root](file:///srv/acme/work/notes/report.pdf#L10-L20)",
      "[main.ts:42](main.ts:42)",
      "[site](example.com)",
      "[page](foo.com/bar.html)",
      "[Outside Root](file:///etc/passwd)",
      "[Sibling](file:///srv/acme/work-other/report.pdf)",
      "[External](https://example.com/a.pdf)",
      "[Artifact](/artifacts/abc12345)",
      "**[Bold Link](file:///srv/acme/work/notes/bold.pdf)**",
      "[`/srv/acme/work/notes/code-in-link.pdf`](file:///srv/acme/work/notes/code-in-link.pdf)",
      "[`/srv/acme/work/notes/ext-code.pdf`](https://example.com/doc)",
      "`/srv/acme/work/notes/inline.pdf`",
      "| File |\n| --- |\n| /srv/acme/work/notes/table.csv |",
      "```bash\ncat /srv/acme/work/notes/fenced-lang.pdf\n```",
      "```\n/srv/acme/work/notes/fenced-plain.pdf\n```",
    ].join("\n\n");

    const html = renderMd(md, CTX);

    // In-root links, main.ts:42, bold link, inline code, and table cell produce open + download controls
    assert.match(html, /data-open="notes\/report\.pdf"/);
    assert.match(html, /data-download="notes\/report\.pdf"/);
    assert.match(html, /data-open="main\.ts"/);
    assert.match(html, /data-download="main\.ts"/);
    assert.match(html, /<strong><span data-ws-chip="notes\/bold\.pdf">/);
    assert.match(html, /data-open="notes\/inline\.pdf"/);
    assert.match(html, /<td><span data-ws-chip="notes\/table\.csv">/);

    // Code inside workspace file link emits exactly ONE chip (no nested duplicate download)
    assert.equal((html.match(/data-open="notes\/code-in-link\.pdf"/g) || []).length, 1);
    assert.equal((html.match(/data-download="notes\/code-in-link\.pdf"/g) || []).length, 1);

    // Bare domains stay normal <a> links, NOT workspace file chips
    assert.doesNotMatch(html, /data-open="example\.com"/);
    assert.doesNotMatch(html, /data-open="foo\.com\/bar\.html"/);
    assert.match(html, /<a href="example\.com"/);
    assert.match(html, /<a href="foo\.com\/bar\.html"/);

    // Out-of-root and sibling file:// NEVER emit clickable <a href="file://..."> or <a href="">
    assert.doesNotMatch(html, /href="file:/i);
    assert.doesNotMatch(html, /href=""/);
    assert.match(html, /<span data-safe-fallback="1">Outside Root<\/span>/);
    assert.match(html, /<span data-safe-fallback="1">Sibling<\/span>/);

    // External and /artifacts links untouched
    assert.match(html, /<a href="https:\/\/example\.com\/a\.pdf"/);
    assert.match(html, /<a href="\/artifacts\/abc12345"/);

    // Code inside external link is NOT double-linkified
    assert.match(html, /<a href="https:\/\/example\.com\/doc"[^>]*><code>\/srv\/acme\/work\/notes\/ext-code\.pdf<\/code><\/a>/);

    // Fenced code blocks (both with and without language) are NEVER linkified
    assert.doesNotMatch(html, /data-open="notes\/fenced-lang\.pdf"/);
    assert.doesNotMatch(html, /data-open="notes\/fenced-plain\.pdf"/);

    // Without workspace context, even in-root file:// is never clickable
    const noCtxHtml = renderMd("[In Root](file:///srv/acme/work/notes/report.pdf)", null);
    assert.doesNotMatch(noCtxHtml, /href="file:/i);
    assert.match(noCtxHtml, /<span data-safe-fallback="1">In Root<\/span>/);
  });
});
