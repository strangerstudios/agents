#!/usr/bin/env python
"""Fetch a song (URL via yt-dlp, including YouTube, or a local file) into audio/.

Writes audio/source.wav (48 kHz stereo PCM) and audio/meta.json. With --start
and/or --duration it also writes the clip as used: audio/<name>.wav and
audio/<name>.mp3, trimmed from the start point and faded at the end only.
"""

from __future__ import annotations

import json
import sys
import tempfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from _common import (  # noqa: E402
    ScriptError, base_parser, emit, ffprobe, inside, main_wrapper, measure_loudness, need, now_iso, progress, rel,
    resolve_input, run, workspace_root, write_json,
)

EPILOG = """examples:
  python fetch-audio.py https://www.youtube.com/watch?v=XXXXXXXXXXX
  python fetch-audio.py assets/originals/song.mp3 --start 12.4 --duration 30 --fade-out 2
  python fetch-audio.py URL --duration 6 --fade-out 1.1 --name intro

notes:
  Music is never spliced: a clip is one continuous range of the source from
  --start, faded out over its last --fade-out seconds (default 1.5 s when a
  duration is given). Re-running with the same source skips the download.
"""


def is_url(text: str) -> bool:
    return text.startswith(("http://", "https://"))


def download(url: str, tmp: Path) -> tuple[Path, dict]:
    need("yt-dlp")
    run([
        "yt-dlp", "--no-playlist", "--no-progress", "-f", "bestaudio/best",
        "--write-info-json", "-o", str(tmp / "dl.%(ext)s"), url,
    ], timeout=900)
    info: dict = {}
    for p in tmp.glob("dl*.info.json"):
        try:
            info = json.loads(p.read_text())
        except (OSError, ValueError):
            pass
    media = [p for p in tmp.iterdir() if p.name.startswith("dl.") and not p.name.endswith(".json")]
    if not media:
        raise ScriptError("yt-dlp produced no audio file")
    return media[0], info


def to_wav(src: Path, dst: Path) -> None:
    tmp = dst.with_suffix(".tmp.wav")
    run(["ffmpeg", "-hide_banner", "-loglevel", "error", "-y", "-i", str(src), "-vn",
         "-ac", "2", "-ar", "48000", "-c:a", "pcm_s16le", str(tmp)])
    tmp.replace(dst)


def make_clip(src: Path, wav: Path, mp3: Path, start: float, duration: float | None,
              fade_in: float, fade_out: float, total: float) -> dict:
    if start < 0 or start >= total:
        raise ScriptError(f"--start {start} is outside the source (0-{total:.2f}s)")
    length = min(duration if duration else total - start, total - start)
    filters = []
    if fade_in > 0:
        filters.append(f"afade=t=in:st=0:d={fade_in:.3f}")
    if fade_out > 0:
        fade_out = min(fade_out, length)
        filters.append(f"afade=t=out:st={length - fade_out:.3f}:d={fade_out:.3f}")
    af = ["-af", ",".join(filters)] if filters else []
    tmp_wav = wav.with_suffix(".tmp.wav")
    run(["ffmpeg", "-hide_banner", "-loglevel", "error", "-y", "-ss", f"{start:.3f}", "-t", f"{length:.3f}",
         "-i", str(src), *af, "-c:a", "pcm_s16le", str(tmp_wav)])
    tmp_wav.replace(wav)
    tmp_mp3 = mp3.with_suffix(".tmp.mp3")
    run(["ffmpeg", "-hide_banner", "-loglevel", "error", "-y", "-i", str(wav), "-c:a", "libmp3lame",
         "-b:a", "256k", str(tmp_mp3)])
    tmp_mp3.replace(mp3)
    return {"start": round(start, 3), "duration": round(length, 3), "fade_in": round(fade_in, 3),
            "fade_out": round(fade_out, 3)}


def main() -> None:
    p = base_parser(__doc__, EPILOG)
    p.add_argument("source", help="URL (yt-dlp) or local audio/video file")
    p.add_argument("--start", type=float, default=0.0, help="clip start in seconds (default 0)")
    p.add_argument("--duration", type=float, help="clip length in seconds (default: to the end)")
    p.add_argument("--fade-out", type=float, help="fade-out length at the clip end (default 1.5 when trimming)")
    p.add_argument("--fade-in", type=float, default=0.0, help="fade-in length (default 0: start on the hit)")
    p.add_argument("--name", default="clip", help="clip basename in audio/ (default: clip)")
    p.add_argument("--title", help="override the title recorded in meta.json")
    p.add_argument("--force", action="store_true", help="re-download even if audio/source.wav matches")
    args = p.parse_args()
    ws = workspace_root(args)
    need("ffmpeg")
    audio_dir = inside(ws, "audio")
    audio_dir.mkdir(parents=True, exist_ok=True)
    source_wav = audio_dir / "source.wav"
    meta_path = audio_dir / "meta.json"
    meta: dict = {}
    if meta_path.exists():
        try:
            meta = json.loads(meta_path.read_text())
        except ValueError:
            meta = {}

    src_id = args.source if is_url(args.source) else str(resolve_input(ws, args.source))
    reused = source_wav.exists() and meta.get("source") == src_id and not args.force
    if not reused:
        if is_url(args.source):
            progress(f"fetch-audio: downloading {args.source}")
            with tempfile.TemporaryDirectory(dir=audio_dir, prefix=".dl-") as td:
                media, info = download(args.source, Path(td))
                to_wav(media, source_wav)
            meta = {
                "source": src_id, "source_type": "url",
                "title": info.get("title"), "uploader": info.get("uploader") or info.get("channel"),
                "webpage_url": info.get("webpage_url") or args.source,
                "source_duration": info.get("duration"),
            }
        else:
            src = Path(src_id)
            if src.resolve() != source_wav.resolve():
                to_wav(src, source_wav)
            meta = {"source": src_id, "source_type": "file", "source_path": rel(ws, src), "title": src.stem}
        meta["fetched_at"] = now_iso()

    if args.title:
        meta["title"] = args.title
    probe = ffprobe(source_wav)
    meta["duration"] = probe["duration"]
    meta["sample_rate"] = (probe.get("audio") or {}).get("sample_rate")
    meta["files"] = {"source": rel(ws, source_wav)}

    clip_info = None
    if args.duration is not None or args.start > 0:
        fade_out = args.fade_out if args.fade_out is not None else 1.5
        wav = inside(ws, audio_dir / f"{args.name}.wav")
        mp3 = inside(ws, audio_dir / f"{args.name}.mp3")
        clip_info = make_clip(source_wav, wav, mp3, args.start, args.duration, args.fade_in, fade_out,
                              probe["duration"])
        clip_info["files"] = {"wav": rel(ws, wav), "mp3": rel(ws, mp3)}
        clip_info["loudness"] = measure_loudness(wav)
        clips = meta.get("clips") or {}
        clips[args.name] = clip_info
        meta["clips"] = clips
    write_json(meta_path, meta)
    progress(f"fetch-audio: {meta.get('title') or 'audio'} ready ({meta['duration']:.1f}s)")
    emit({
        "ok": True, "reused_download": reused, "title": meta.get("title"), "duration": meta["duration"],
        "source": meta.get("webpage_url") or meta.get("source"), "source_wav": rel(ws, source_wav),
        "meta": rel(ws, meta_path), "clip": clip_info,
    }, args, ws)


if __name__ == "__main__":
    main_wrapper(main)
