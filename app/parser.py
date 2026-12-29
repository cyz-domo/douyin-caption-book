"""URL parsing, caption cleaning, title extraction, and article export utilities."""

import base64
import html
import json
import re
from collections import Counter
from pathlib import Path
from typing import Any

from app.config import MEDIA_DIR

URL_RE = re.compile(r"https?://[^\s\u4e00-\u9fff\"'<>]+")
AWEME_ID_RE = re.compile(r"/(?:video|note)/(\d+)")
MODAL_ID_RE = re.compile(r"modal_id=(\d+)")
USER_ID_RE = re.compile(r"/user/([A-Za-z0-9_\-]+)")


def parse_input_target(raw_input: str) -> dict[str, str]:
    """Classify user input into work URL, author URL/sec_user_id, or bare ID."""
    text = (raw_input or "").strip()
    if not text:
        return {"kind": "unknown", "value": ""}

    url_match = URL_RE.search(text)
    if url_match:
        url = url_match.group(0).rstrip(".,;!?，。；！？")
        if "/user/" in url:
            m = USER_ID_RE.search(url)
            return {"kind": "author", "value": m.group(1) if m else url, "url": url}
        return {"kind": "work_url", "value": url, "url": url}

    if text.startswith("MS4wLjAB"):
        return {"kind": "author", "value": text, "url": f"https://www.douyin.com/user/{text}"}

    if text.isdigit() and len(text) >= 15:
        return {"kind": "work_url", "value": f"https://www.douyin.com/video/{text}", "url": f"https://www.douyin.com/video/{text}"}

    return {"kind": "unknown", "value": text}


def extract_aweme_id(url: str) -> str:
    """Extract numeric aweme_id from a Douyin URL."""
    m = AWEME_ID_RE.search(url)
    if m:
        return m.group(1)
    m = MODAL_ID_RE.search(url)
    if m:
        return m.group(1)
    return ""


def _split_long_paragraph(para: str, max_chars: int = 160) -> list[str]:
    """Split an overly long single-block paragraph at sentence boundaries for readability."""
    if len(para) <= max_chars:
        return [para]
    sentences = re.split(r"(?<=[。！？!?])\s*", para)
    chunks: list[str] = []
    buf = ""
    for s in sentences:
        if not s:
            continue
        if buf and len(buf) + len(s) > max_chars:
            chunks.append(buf.strip())
            buf = s
        else:
            buf += s
    if buf.strip():
        chunks.append(buf.strip())
    return chunks or [para]


def clean_douyin_text(
    raw_desc: str, clean_tags: bool = True, auto_paragraph: bool = True
) -> str:
    """Format Douyin caption text, optionally stripping trailing #hashtags and auto-splitting long blocks."""
    text = (raw_desc or "").replace("\r\n", "\n").strip()
    if not text:
        return ""

    lines = text.split("\n")
    cleaned_lines: list[str] = []
    for line in lines:
        s = line.strip()
        if clean_tags:
            s = re.sub(r"(?:^|\s)[#＃][^\s#＃]+", "", s).strip()
            s = re.sub(r"(?:^|\s)@[^\s@]+", "", s).strip()
        if s:
            if auto_paragraph:
                cleaned_lines.extend(_split_long_paragraph(s))
            else:
                cleaned_lines.append(s)
    text = "\n\n".join(cleaned_lines)
    text = re.sub(r"\n{3,}", "\n\n", text).strip()
    return text


def extract_title(raw_desc: str, fallback: str = "未命名作品") -> str:
    """Extract a concise default title from the first line or first sentence of desc."""
    cleaned = clean_douyin_text(raw_desc, clean_tags=True)
    if not cleaned:
        return fallback

    first_line = cleaned.split("\n", 1)[0].strip()
    if len(first_line) <= 36:
        return first_line.rstrip("，。；：、")

    # Split at first sentence punctuation if the first line is a long paragraph
    m = re.match(r"^(.{4,36}?)[。！？!?\n]", first_line)
    if m:
        return m.group(1).strip()

    return first_line[:32].rstrip("，。；：、") + "…"


def format_chapter_text(
    chapter: dict[str, Any], clean_tags: bool, auto_paragraph: bool = True
) -> str:
    """Return the effective body text for a chapter."""
    custom = (chapter.get("custom_content") or "").strip()
    if custom:
        return custom
    return clean_douyin_text(
        chapter.get("raw_desc", ""), clean_tags=clean_tags, auto_paragraph=auto_paragraph
    )


def format_chapter_title(chapter: dict[str, Any]) -> str:
    """Return the effective title for a chapter."""
    custom = (chapter.get("custom_title") or "").strip()
    if custom:
        return custom
    return chapter.get("title") or extract_title(chapter.get("raw_desc", ""))


def export_markdown(article: dict[str, Any]) -> str:
    """Render an article (single or multi-chapter) into clean Markdown."""
    clean_tags = bool(article.get("clean_tags", True))
    auto_paragraph = bool(article.get("auto_paragraph", True))
    chapters = article.get("chapters", [])

    parts: list[str] = [f"# {article['title']}\n"]
    if article.get("subtitle"):
        parts.append(f"> {article['subtitle']}\n")
    if article.get("author_name"):
        parts.append(f"**作者**：{article['author_name']}\n")

    for idx, ch in enumerate(chapters, start=1):
        ch_title = format_chapter_title(ch)
        ch_body = format_chapter_text(ch, clean_tags=clean_tags, auto_paragraph=auto_paragraph)
        if len(chapters) > 1:
            parts.append(f"\n## {idx}. {ch_title}\n")
        if ch.get("music_title"):
            music_info = ch["music_title"]
            if ch.get("music_author"):
                music_info += f" - {ch['music_author']}"
            parts.append(f"*背景音乐：{music_info}*\n")
        cover_src = ch.get("cover_path") or (ch.get("images")[0] if ch.get("images") else "")
        if cover_src:
            parts.append(f"\n![封面]({cover_src})\n")
        if ch_body:
            parts.append(f"\n{ch_body}\n")

    return "\n".join(parts).strip() + "\n"


MAX_INLINE_MEDIA_BYTES = 35 * 1024 * 1024


def _file_to_data_uri(
    rel_media_url: str,
    budget: dict[str, int] | None = None,
) -> str:
    """Convert a validated local /media/... path to an inline base64 data URI."""
    if not rel_media_url or not rel_media_url.startswith("/media/"):
        return ""
    rel = rel_media_url[len("/media/"):]
    media_root = MEDIA_DIR.resolve()
    fpath = (MEDIA_DIR / rel).resolve()
    if not fpath.is_relative_to(media_root) or not fpath.is_file():
        return ""
    size = fpath.stat().st_size
    if budget is not None:
        if budget["used"] + size > budget["limit"]:
            return ""
        budget["used"] += size
    suffix = fpath.suffix.lower()
    mime = {
        ".jpg": "image/jpeg",
        ".jpeg": "image/jpeg",
        ".png": "image/png",
        ".webp": "image/webp",
        ".mp3": "audio/mpeg",
        ".m4a": "audio/mp4",
        ".mp4": "audio/mp4",
        ".ogg": "audio/ogg",
        ".opus": "audio/opus",
    }.get(suffix, "application/octet-stream")
    data = base64.b64encode(fpath.read_bytes()).decode("ascii")
    return f"data:{mime};base64,{data}"


def export_standalone_html(article: dict[str, Any]) -> str:
    """Render a self-contained HTML article with inline cover and audio BGM player."""
    clean_tags = bool(article.get("clean_tags", True))
    auto_paragraph = bool(article.get("auto_paragraph", True))
    paragraph_indent = bool(article.get("paragraph_indent", False))
    chapters = article.get("chapters", [])

    music_counts = Counter(
        ch.get("music_path", "") for ch in chapters if ch.get("music_path")
    )
    media_budget = {"used": 0, "limit": MAX_INLINE_MEDIA_BYTES}
    shared_bgm_keys: dict[str, str] = {}
    shared_bgm_data: dict[str, str] = {}
    chapter_blocks: list[str] = []
    for idx, ch in enumerate(chapters, start=1):
        ch_title = html.escape(format_chapter_title(ch))
        ch_body = format_chapter_text(ch, clean_tags=clean_tags, auto_paragraph=auto_paragraph)
        paragraphs = "".join(
            f"<p>{html.escape(p)}</p>" for p in ch_body.split("\n\n") if p.strip()
        )
        cover_src = ch.get("cover_path") or (ch.get("images")[0] if ch.get("images") else "")
        cover_uri = _file_to_data_uri(cover_src, budget=media_budget)
        cover_html = f'<img class="cover" src="{cover_uri}" alt="封面" />' if cover_uri else ""

        music_path = ch.get("music_path", "")
        music_label = html.escape(ch.get("music_title") or "原声背景音乐")
        if music_path and music_counts[music_path] >= 2:
            key = shared_bgm_keys.get(music_path)
            if key is None:
                uri = _file_to_data_uri(music_path, budget=media_budget)
                if uri:
                    key = f"m{len(shared_bgm_keys)}"
                    shared_bgm_keys[music_path] = key
                    shared_bgm_data[key] = uri
            audio_html = (
                f'<div class="audio-box"><span>🎵 {music_label}</span>'
                f'<audio controls preload="none" data-bgm-key="{key}"></audio></div>'
                if key is not None
                else ""
            )
        else:
            music_uri = _file_to_data_uri(music_path, budget=media_budget)
            audio_html = (
                f'<div class="audio-box"><span>🎵 {music_label}</span>'
                f'<audio controls preload="none" src="{music_uri}"></audio></div>'
                if music_uri
                else ""
            )

        heading = f"<h2>{idx}. {ch_title}</h2>" if len(chapters) > 1 else ""
        chapter_blocks.append(
            f'<section class="chapter">{heading}{audio_html}{cover_html}<div class="prose">{paragraphs}</div></section>'
        )

    shared_bgm_script = ""
    if shared_bgm_data:
        safe_json = json.dumps(shared_bgm_data).replace("<", "\\u003c")
        shared_bgm_script = (
            f"\n<script>\n"
            f"(function(){{const bgm={safe_json};"
            f"document.querySelectorAll('audio[data-bgm-key]').forEach(function(el){{"
            f"const u=bgm[el.dataset.bgmKey];if(u)el.src=u;}});}})();\n"
            f"</script>"
        )

    title = html.escape(article["title"])
    author = html.escape(article.get("author_name") or "")
    subtitle = html.escape(article.get("subtitle") or "")

    return f"""<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>{title}</title>
<style>
  body {{ font-family: -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif; background: #faf8f5; color: #2c2825; line-height: 1.85; margin: 0; padding: 32px 16px; }}
  main {{ max-width: 740px; margin: 0 auto; background: #fff; padding: 48px 40px; border-radius: 16px; box-shadow: 0 8px 30px rgba(0,0,0,.06); }}
  h1 {{ font-size: 2rem; margin: 0 0 8px; line-height: 1.35; }}
  .meta {{ color: #7a736c; font-size: 0.95rem; margin-bottom: 28px; }}
  .chapter {{ margin-top: 36px; padding-top: 28px; border-top: 1px solid #eee9e2; }}
  .chapter:first-of-type {{ margin-top: 0; padding-top: 0; border-top: none; }}
  .cover {{ width: 100%; max-height: 420px; object-fit: cover; border-radius: 12px; margin: 16px 0; }}
  .audio-box {{ display: flex; align-items: center; justify-content: space-between; gap: 12px; background: #f6f2eb; padding: 10px 14px; border-radius: 10px; margin: 12px 0; flex-wrap: wrap; }}
  .prose p {{ margin: 0 0 1.1em; font-size: 1.06rem; {'text-indent: 2em;' if paragraph_indent else ''} }}
  .gallery {{ display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 12px; margin-top: 16px; }}
  .note-img {{ width: 100%; border-radius: 10px; }}
</style>
</head>
<body>
<main>
  <h1>{title}</h1>
  <div class="meta">{f"作者：{author}" if author else ""}{f" · {subtitle}" if subtitle else ""}</div>
  {"".join(chapter_blocks)}
</main>{shared_bgm_script}
</body>
</html>"""
