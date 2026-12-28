#!/usr/bin/env python
"""Generate a self-contained review page (artifacts/review/index.html) from a JSON spec.

The page has a hero video, download buttons, a "what's in the zip" list, a
timing table, an options grid, asset cards, and notes. It uses no external
resources, follows the viewer's light/dark setting, and fits a 390 px phone.
Every <video> carries data-src and is fetched into a blob URL when it nears the
viewport (hosts that ignore HTTP Range break seeking otherwise), falling back to
the plain URL.

Local paths in the spec are workspace-relative. They are copied into the review
folder (media under media/, downloads at the top) so the folder can be published
as-is. http(s) URLs pass through untouched. Missing posters are made from the
video's last frame.

Spec (review.json):
  {
    "title": "Acme intro", "subtitle": "Three logos, six seconds, on the downbeats.",
    "hero": {"video": "renders/a-prism-1080p.mp4", "poster": null, "caption": "1080p preview"},
    "downloads": [{"label": "Download zip (4K + 1080p + assets)", "href": "artifacts/acme-intro.zip"},
                  {"label": "1080p MP4", "href": "renders/a-prism-1080p.mp4"}],
    "contents": [{"label": "video/", "text": "4K master and a 1080p version"}],
    "timing": {"columns": ["Time", "Beat", "What happens"],
               "rows": [["0.19s", "Bar 1 downbeat", "Logo one lands"]], "note": "103.4 BPM"},
    "options_title": "Other directions",
    "options": [{"title": "B: Slam", "description": "...", "video": "renders/b-slam-1080p.mp4", "poster": null}],
    "assets_title": "Logos",
    "assets": [{"src": "assets/used/acme.svg", "caption": "Acme: vector wordmark", "background": "#ffffff"}],
    "notes": ["Music is a preview copy; license it before publishing."]
  }
Timing rows may also be objects {time, beat, what}; when "timing" is absent,
brief.json "timeline" is used.
"""

from __future__ import annotations

import html
import json
import re
import shutil
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from _common import (  # noqa: E402
    ScriptError, base_parser, emit, ffprobe, human_size, inside, main_wrapper, need, rel, resolve_input, run,
    workspace_root,
)

EPILOG = """examples:
  python review-page.py review.json
  python review-page.py review.json --out artifacts/review/index.html
"""


CSS = """
:root { --bg:#f4f6f8; --panel:#ffffff; --ink:#14212b; --muted:#5b6b77; --line:#dde4ea; --accent:#0a5c8a;
  --accent-ink:#ffffff; --card:#ffffff; color-scheme: light dark; }
@media (prefers-color-scheme: dark) {
  :root { --bg:#0f1418; --panel:#171e24; --ink:#e8eef2; --muted:#93a3ae; --line:#26313a; --accent:#5fb3e6;
    --accent-ink:#06212f; }
}
* { box-sizing: border-box; }
html { -webkit-text-size-adjust: 100%; }
body { margin:0; background:var(--bg); color:var(--ink); font:16px/1.55 system-ui,-apple-system,"Segoe UI",sans-serif;
  overflow-wrap: anywhere; }
main { max-width: 1040px; margin: 0 auto; padding: 36px 16px 72px; }
h1 { font-size: clamp(24px, 5vw, 30px); line-height:1.2; margin: 0 0 6px; letter-spacing: -0.01em; }
.sub { color: var(--muted); margin: 0 0 24px; }
video, img { max-width: 100%; }
video { width:100%; display:block; border-radius:10px; background:#000; aspect-ratio: 16 / 9; }
.hero video { box-shadow:0 24px 60px -28px rgba(0,0,0,.55); }
.actions { display:flex; gap:10px; flex-wrap:wrap; margin:16px 0 8px; align-items:center; }
.btn { display:inline-block; padding:10px 18px; border-radius:8px; background:var(--accent); color:var(--accent-ink);
  font-weight:600; text-decoration:none; max-width:100%; }
.btn.ghost { background:transparent; color:var(--ink); border:1px solid var(--line); padding:8px 14px; font-weight:500; }
.note, .meta { color:var(--muted); font-size:14px; }
.meta { margin:8px 0 0; }
h2 { font-size:20px; margin:44px 0 12px; }
h3 { font-size:16px; margin:2px 0 10px; }
.opts { display:grid; grid-template-columns:repeat(auto-fit,minmax(min(300px,100%),1fr)); gap:18px; }
.opt { background:var(--panel); border:1px solid var(--line); border-radius:12px; padding:14px; min-width:0; }
.opt p { color:var(--muted); font-size:14px; margin:10px 0 6px; }
.opt a { font-size:14px; }
.table-wrap { overflow-x:auto; max-width:100%; }
table { width:100%; border-collapse:collapse; font-size:15px; }
td, th { text-align:left; padding:8px 10px; border-bottom:1px solid var(--line); vertical-align:top; }
th { color:var(--muted); font-weight:500; }
td:first-child { white-space:nowrap; font-variant-numeric: tabular-nums; }
.assets { display:grid; grid-template-columns:repeat(auto-fit,minmax(min(220px,100%),1fr)); gap:12px; }
.asset { background:var(--card); border:1px solid var(--line); border-radius:8px; padding:22px; display:flex;
  align-items:center; justify-content:center; height:110px; }
.asset img { max-width:100%; max-height:64px; }
.cap { color:var(--muted); font-size:13px; margin-top:6px; }
ul.contents, ul.notes { color:var(--muted); font-size:15px; padding-left:20px; }
ul.contents li, ul.notes li { margin:4px 0; }
a { color: var(--accent); }
"""

LOADER = """
(function () {
  /* hosts that ignore HTTP Range break seeking, so each clip is loaded as a blob; plain URL on failure */
  function load(v) {
    if (v.getAttribute("data-loaded")) return;
    v.setAttribute("data-loaded", "1");
    var url = v.getAttribute("data-src");
    if (!window.fetch || !window.URL || !URL.createObjectURL) { v.src = url; return; }
    fetch(url).then(function (r) { if (!r.ok) throw new Error(String(r.status)); return r.blob(); })
      .then(function (b) { v.src = URL.createObjectURL(b); })
      .catch(function () { v.src = url; });
  }
  var vids = document.querySelectorAll("video[data-src]");
  if (!("IntersectionObserver" in window)) { vids.forEach(load); return; }
  var io = new IntersectionObserver(function (entries) {
    entries.forEach(function (e) { if (e.isIntersecting) { io.unobserve(e.target); load(e.target); } });
  }, { rootMargin: "600px 0px" });
  vids.forEach(function (v) { io.observe(v); });
})();
"""


def esc(s) -> str:
    return html.escape(str(s if s is not None else ""), quote=True)


def is_url(s: str) -> bool:
    return s.startswith(("http://", "https://", "data:"))


class Media:
    """Copies workspace files into the review folder and returns page-relative hrefs."""

    def __init__(self, ws: Path, outdir: Path):
        self.ws, self.outdir = ws, outdir
        self.names: dict[str, Path] = {}
        self.by_src: dict[Path, str] = {}
        self.copied: list[str] = []
        self.posters: list[str] = []

    def href(self, path: str | None, sub: str = "media") -> str | None:
        if not path:
            return None
        if is_url(path):
            return path
        src = resolve_input(self.ws, path)
        try:
            return src.relative_to(self.outdir).as_posix()
        except ValueError:
            pass
        if src in self.by_src:
            return self.by_src[src]
        name = src.name
        key = f"{sub}/{name}" if sub != "." else name
        if key in self.names and self.names[key] != src:
            name = f"{src.parent.name}-{src.name}"
            key = f"{sub}/{name}" if sub != "." else name
        self.names[key] = src
        self.by_src[src] = key
        dst = inside(self.ws, self.outdir / key)
        dst.parent.mkdir(parents=True, exist_ok=True)
        if not (dst.exists() and dst.stat().st_size == src.stat().st_size
                and dst.stat().st_mtime >= src.stat().st_mtime):
            shutil.copy2(src, dst)
            self.copied.append(rel(self.ws, dst))
        return key

    def poster_for(self, video: str | None, poster: str | None) -> str | None:
        if poster:
            return self.href(poster)
        if not video or is_url(video):
            return None
        src = resolve_input(self.ws, video)
        key = f"media/{src.stem}-poster.jpg"
        dst = inside(self.ws, self.outdir / key)
        if dst.exists() and dst.stat().st_mtime >= src.stat().st_mtime:
            return key
        need("ffmpeg")
        dst.parent.mkdir(parents=True, exist_ok=True)
        tmp = dst.with_name(dst.stem + ".tmp.jpg")
        run(["ffmpeg", "-hide_banner", "-loglevel", "error", "-y", "-sseof", "-0.3", "-i", str(src),
             "-update", "1", "-vf", "scale='min(1280,iw)':-2", "-q:v", "3", str(tmp)])
        if not tmp.exists():
            return None
        tmp.replace(dst)
        self.posters.append(rel(self.ws, dst))
        return key


def video_meta(ws: Path, path: str | None) -> str:
    if not path or is_url(path):
        return ""
    try:
        info = ffprobe(resolve_input(ws, path))
    except ScriptError:
        return ""
    v = info.get("video") or {}
    bits = [f"{info['duration']:.1f}s"]
    if v.get("width"):
        bits.append(f"{v['width']}×{v['height']}")
    bits.append(human_size(info["size"]))
    return " · ".join(bits)


def video_tag(media: Media, video: str, poster: str | None, label: str) -> str:
    src = media.href(video)
    pst = media.poster_for(video, poster)
    attrs = f' poster="{esc(pst)}"' if pst else ""
    if not is_url(video):
        try:
            v = ffprobe(resolve_input(media.ws, video)).get("video") or {}
            if v.get("width") and v.get("height"):
                attrs += f' style="aspect-ratio:{int(v["width"])} / {int(v["height"])}"'
        except ScriptError:
            pass
    return (f'<video controls playsinline preload="none"{attrs} data-src="{esc(src)}" '
            f'aria-label="{esc(label)}"></video>')


def timing_rows(timing) -> tuple[list[str], list[list[str]], str]:
    cols = ["Time", "Beat", "What happens"]
    note = ""
    rows_in = timing
    if isinstance(timing, dict):
        cols = timing.get("columns") or cols
        rows_in = timing.get("rows") or []
        note = timing.get("note") or ""
    rows = []
    for r in rows_in or []:
        if isinstance(r, dict):
            t = r.get("time") if r.get("time") is not None else r.get("t")
            t = f"{t:.2f}s" if isinstance(t, (int, float)) else (t or "")
            rows.append([str(t), str(r.get("beat") or ""), str(r.get("what") or "")])
        else:
            rows.append([str(c) for c in r])
    return cols, rows, note


def build(spec: dict, ws: Path, outdir: Path, brief: dict) -> tuple[str, Media]:
    media = Media(ws, outdir)
    title = spec.get("title") or brief.get("title") or "Review"
    out: list[str] = []
    out.append(f"<h1>{esc(title)}</h1>")
    if spec.get("subtitle"):
        out.append(f'<p class="sub">{esc(spec["subtitle"])}</p>')

    hero = spec.get("hero") or {}
    if hero.get("video"):
        out.append('<section class="hero">')
        out.append(video_tag(media, hero["video"], hero.get("poster"), hero.get("title") or title))
        meta = video_meta(ws, hero["video"])
        if meta:
            out.append(f'<p class="meta">{esc(meta)}</p>')
    else:
        out.append("<section>")
    downloads = spec.get("downloads") or []
    if downloads:
        out.append('<div class="actions">')
        for i, d in enumerate(downloads):
            href = media.href(d.get("href"), sub=".") if d.get("href") else None
            size = d.get("size")
            if not size and d.get("href") and not is_url(d["href"]):
                size = human_size(resolve_input(ws, d["href"]).stat().st_size)
            label = d.get("label") or Path(d.get("href") or "").name
            cls = "btn" if (d.get("primary") if "primary" in d else i == 0) else "btn ghost"
            # the size is appended unless the label already states one
            has_size = re.search(r"\d(\.\d+)?\s*(B|KB|MB|GB)\b", label)
            text = f"{label} ({size})" if size and not has_size else label
            out.append(f'<a class="{cls}" href="{esc(href)}" download>{esc(text)}</a>')
        out.append("</div>")
    if hero.get("caption"):
        out.append(f'<p class="note">{esc(hero["caption"])}</p>')
    out.append("</section>")

    if spec.get("contents"):
        out.append(f"<h2>{esc(spec.get('contents_title') or 'What is in the zip')}</h2>")
        out.append('<ul class="contents">')
        for c in spec["contents"]:
            if isinstance(c, dict):
                out.append(f"<li><strong>{esc(c.get('label'))}</strong> {esc(c.get('text'))}</li>")
            else:
                out.append(f"<li>{esc(c)}</li>")
        out.append("</ul>")

    timing = spec.get("timing") if "timing" in spec else brief.get("timeline")
    if timing:
        cols, rows, note = timing_rows(timing)
        if rows:
            out.append(f"<h2>{esc(spec.get('timing_title') or 'Timing')}</h2>")
            out.append('<div class="table-wrap"><table>')
            out.append("<tr>" + "".join(f"<th>{esc(c)}</th>" for c in cols) + "</tr>")
            for r in rows:
                out.append("<tr>" + "".join(f"<td>{esc(c)}</td>" for c in r) + "</tr>")
            out.append("</table></div>")
            if note:
                out.append(f'<p class="note">{esc(note)}</p>')

    options = spec.get("options") or []
    if options:
        out.append(f"<h2>{esc(spec.get('options_title') or 'Options')}</h2>")
        out.append('<div class="opts">')
        for o in options:
            out.append('<section class="opt">')
            out.append(f"<h3>{esc(o.get('title'))}</h3>")
            if o.get("video"):
                out.append(video_tag(media, o["video"], o.get("poster"), o.get("title") or ""))
            elif o.get("poster"):
                out.append(f'<img src="{esc(media.href(o["poster"]))}" alt="{esc(o.get("title"))}">')
            if o.get("description"):
                out.append(f"<p>{esc(o['description'])}</p>")
            if o.get("video"):
                meta = video_meta(ws, o["video"])
                link = media.href(o["video"])
                out.append(f'<p class="meta">{esc(meta)}{" · " if meta else ""}'
                           f'<a href="{esc(link)}" download>Download</a></p>')
            out.append("</section>")
        out.append("</div>")

    assets = spec.get("assets") or []
    if assets:
        out.append(f"<h2>{esc(spec.get('assets_title') or 'Assets')}</h2>")
        out.append('<div class="assets">')
        for a in assets:
            src = media.href(a.get("src"))
            bg = a.get("background") or "#ffffff"
            alt = a.get("alt") or a.get("caption") or ""
            out.append(f'<div><div class="asset" style="background:{esc(bg)}"><img src="{esc(src)}" '
                       f'alt="{esc(alt)}"></div><div class="cap">{esc(a.get("caption"))}</div></div>')
        out.append("</div>")

    notes = spec.get("notes") or []
    if notes:
        out.append(f"<h2>{esc(spec.get('notes_title') or 'Notes')}</h2>")
        out.append('<ul class="notes">' + "".join(f"<li>{esc(n)}</li>" for n in notes) + "</ul>")

    robots = "" if spec.get("indexable") else '<meta name="robots" content="noindex, nofollow">\n'
    page = (
        "<!doctype html>\n<html lang=\"en\">\n<head>\n<meta charset=\"utf-8\">\n"
        "<meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">\n"
        f"{robots}<title>{esc(title)}</title>\n<style>{CSS}</style>\n</head>\n<body>\n<main>\n"
        + "\n".join(out)
        + f"\n</main>\n<script>{LOADER}</script>\n</body>\n</html>\n"
    )
    return page, media


def main() -> None:
    p = base_parser(__doc__, EPILOG)
    p.add_argument("spec", nargs="?", default="review.json", help="spec JSON (default: review.json)")
    p.add_argument("--out", default="artifacts/review/index.html", help="output HTML path")
    args = p.parse_args()
    ws = workspace_root(args)
    spec_path = resolve_input(ws, args.spec)
    try:
        spec = json.loads(spec_path.read_text())
    except ValueError as err:
        raise ScriptError(f"spec is not valid JSON: {err}")
    brief = {}
    if (ws / "brief.json").exists():
        try:
            brief = json.loads((ws / "brief.json").read_text())
        except ValueError:
            brief = {}
    out = inside(ws, args.out)
    outdir = out.parent
    outdir.mkdir(parents=True, exist_ok=True)
    page, media = build(spec, ws, outdir, brief)
    tmp = out.with_name(out.name + ".tmp")
    tmp.write_text(page)
    tmp.replace(out)
    total = sum(f.stat().st_size for f in outdir.rglob("*") if f.is_file())
    videos = page.count("<video ")
    emit({"ok": True, "path": rel(ws, out), "dir": rel(ws, outdir), "videos": videos,
          "copied": media.copied, "posters_generated": media.posters, "dir_size": total,
          "dir_size_human": human_size(total)}, args, ws)


if __name__ == "__main__":
    main_wrapper(main)
