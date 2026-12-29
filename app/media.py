"""WebP cover image compression, atomic storage, and media cleanup."""

import io
import json
import os
import tempfile
from pathlib import Path
from typing import Any

from PIL import Image, ImageOps

from app.config import COVERS_DIR, MEDIA_DIR

COVER_MAX_WIDTH = 960
COVER_WEBP_QUALITY = 82
LEGACY_COVER_EXTS = {".jpg", ".jpeg", ".png", ".bmp", ".gif", ".tiff"}


def _encode_cover_webp(raw_bytes: bytes, max_width: int = COVER_MAX_WIDTH, quality: int = COVER_WEBP_QUALITY) -> bytes:
    """Decode image bytes, resize if wider than max_width, and encode as WebP."""
    with Image.open(io.BytesIO(raw_bytes)) as img:
        img = ImageOps.exif_transpose(img)
        if img.width > max_width:
            ratio = max_width / float(img.width)
            new_height = max(1, int(round(img.height * ratio)))
            img = img.resize((max_width, new_height), Image.Resampling.LANCZOS)

        has_alpha = img.mode in ("RGBA", "LA") or (
            img.mode == "P" and "transparency" in img.info
        )
        converted = img.convert("RGBA" if has_alpha else "RGB")

        out = io.BytesIO()
        converted.save(out, format="WEBP", quality=quality, method=4)
        return out.getvalue()


def store_cover_webp(
    raw_bytes: bytes,
    aweme_id: str,
    max_width: int = COVER_MAX_WIDTH,
    quality: int = COVER_WEBP_QUALITY,
) -> str:
    """Compress raw cover image bytes to WebP and store atomically under COVERS_DIR."""
    webp_bytes = _encode_cover_webp(raw_bytes, max_width=max_width, quality=quality)
    COVERS_DIR.mkdir(parents=True, exist_ok=True)
    dest = COVERS_DIR / f"{aweme_id}.webp"

    fd, tmp_name = tempfile.mkstemp(prefix=".tmp_cover_", suffix=".webp", dir=str(COVERS_DIR))
    try:
        with os.fdopen(fd, "wb") as f:
            f.write(webp_bytes)
        os.replace(tmp_name, dest)
    except Exception:
        try:
            os.unlink(tmp_name)
        except OSError:
            pass
        raise

    return f"/media/covers/{aweme_id}.webp"


def cleanup_unreferenced_media(candidate_paths: list[str], still_referenced: set[str]) -> list[str]:
    """Delete candidate /media/ files that are no longer referenced by any work row."""
    removed: list[str] = []
    media_root = MEDIA_DIR.resolve()
    for rel_url in set(candidate_paths):
        if not rel_url or not rel_url.startswith("/media/") or rel_url in still_referenced:
            continue
        target = (MEDIA_DIR / rel_url[len("/media/"):]).resolve()
        if not target.is_relative_to(media_root) or not target.is_file():
            continue
        try:
            target.unlink()
            removed.append(rel_url)
        except OSError:
            continue
    return removed


def migrate_existing_covers_to_webp() -> dict[str, Any]:
    """Convert all non-WebP cover files in COVERS_DIR to WebP and update DB references."""
    from app import db

    COVERS_DIR.mkdir(parents=True, exist_ok=True)
    converted = 0
    skipped = 0
    before_bytes = 0
    after_bytes = 0
    replacements: dict[str, str] = {}

    for f in sorted(COVERS_DIR.iterdir()):
        if not f.is_file():
            continue
        ext = f.suffix.lower()
        if ext == ".webp":
            size = f.stat().st_size
            before_bytes += size
            after_bytes += size
            skipped += 1
            continue
        if ext not in LEGACY_COVER_EXTS:
            skipped += 1
            continue

        orig_size = f.stat().st_size
        before_bytes += orig_size
        stem = f.stem
        try:
            raw_bytes = f.read_bytes()
            new_url = store_cover_webp(raw_bytes, stem)
            new_path = COVERS_DIR / f"{stem}.webp"
            after_bytes += new_path.stat().st_size
            replacements[f"/media/covers/{f.name}"] = new_url
            f.unlink()
            converted += 1
        except Exception:
            after_bytes += orig_size
            skipped += 1

    updated_works = 0
    updated_articles = 0
    with db.get_conn() as conn:
        for old_url, new_url in replacements.items():
            cur_w = conn.execute(
                "UPDATE works SET cover_path = ? WHERE cover_path = ?",
                (new_url, old_url),
            )
            updated_works += cur_w.rowcount
            cur_a = conn.execute(
                "UPDATE articles SET cover_path = ? WHERE cover_path = ?",
                (new_url, old_url),
            )
            updated_articles += cur_a.rowcount

        # Also rewrite any works/articles still pointing at a missing legacy ext if .webp exists
        for table in ("works", "articles"):
            rows = conn.execute(
                f"SELECT DISTINCT cover_path FROM {table} WHERE cover_path LIKE '/media/covers/%' AND cover_path NOT LIKE '%.webp'"
            ).fetchall()
            for r in rows:
                old_url = r["cover_path"]
                filename = old_url.rsplit("/", 1)[-1]
                stem = Path(filename).stem
                webp_file = COVERS_DIR / f"{stem}.webp"
                if webp_file.is_file():
                    new_url = f"/media/covers/{stem}.webp"
                    cur = conn.execute(
                        f"UPDATE {table} SET cover_path = ? WHERE cover_path = ?",
                        (new_url, old_url),
                    )
                    if table == "works":
                        updated_works += cur.rowcount
                    else:
                        updated_articles += cur.rowcount

    return {
        "converted": converted,
        "skipped": skipped,
        "updated_works": updated_works,
        "updated_articles": updated_articles,
        "before_bytes": before_bytes,
        "after_bytes": after_bytes,
        "saved_bytes": before_bytes - after_bytes,
    }


if __name__ == "__main__":
    print(json.dumps(migrate_existing_covers_to_webp(), ensure_ascii=False, indent=2))
