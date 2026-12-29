"""Content-addressed audio storage, optional ffmpeg compression, and media cleanup."""

import hashlib
import json
import os
import shutil
import subprocess
import tempfile
from pathlib import Path
from typing import Any

from app.config import AUDIO_DIR, MEDIA_DIR

AUDIO_COMPRESS_THRESHOLD_BYTES = 500 * 1024
AUDIO_BITRATE = "64k"
ALLOWED_AUDIO_EXTS = {".mp3", ".m4a", ".mp4", ".ogg", ".opus"}


def has_ffmpeg() -> bool:
    """Return True if ffmpeg is available on PATH."""
    return shutil.which("ffmpeg") is not None


def _maybe_compress_audio(raw_bytes: bytes, ext: str) -> tuple[bytes, str]:
    """Transcode large audio or MP4 tracks to 64 kbps AAC (.m4a) when ffmpeg is available."""
    if not has_ffmpeg():
        return raw_bytes, ext
    if len(raw_bytes) <= AUDIO_COMPRESS_THRESHOLD_BYTES and ext != ".mp4":
        return raw_bytes, ext

    has_video_track = ext == ".mp4" and any(
        tok in raw_bytes for tok in (b"avc1", b"hev1", b"hvc1", b"vide")
    )

    try:
        with tempfile.TemporaryDirectory() as tmpdir:
            in_path = Path(tmpdir) / f"input{ext}"
            out_path = Path(tmpdir) / "output.m4a"
            in_path.write_bytes(raw_bytes)
            subprocess.run(
                [
                    "ffmpeg",
                    "-y",
                    "-hide_banner",
                    "-loglevel",
                    "error",
                    "-i",
                    str(in_path),
                    "-vn",
                    "-c:a",
                    "aac",
                    "-b:a",
                    AUDIO_BITRATE,
                    "-movflags",
                    "+faststart",
                    str(out_path),
                ],
                timeout=60,
                check=False,
            )
            if out_path.is_file():
                out_size = out_path.stat().st_size
                if out_size > 256 and (has_video_track or out_size < len(raw_bytes) * 0.92):
                    return out_path.read_bytes(), ".m4a"
    except Exception:
        pass
    return raw_bytes, ext


def store_audio_bytes(raw_bytes: bytes, ext: str = ".mp3", compress: bool = True) -> str:
    """Store audio under a SHA-256 content-addressed filename and return its /media/ URL."""
    norm_ext = (ext or ".mp3").lower()
    if norm_ext not in ALLOWED_AUDIO_EXTS:
        norm_ext = ".mp3"

    final_bytes, final_ext = (
        _maybe_compress_audio(raw_bytes, norm_ext) if compress else (raw_bytes, norm_ext)
    )
    digest = hashlib.sha256(final_bytes).hexdigest()[:16]
    AUDIO_DIR.mkdir(parents=True, exist_ok=True)
    dest = AUDIO_DIR / f"{digest}{final_ext}"

    if not dest.is_file() or dest.stat().st_size != len(final_bytes):
        fd, tmp_name = tempfile.mkstemp(prefix=".tmp_audio_", suffix=final_ext, dir=str(AUDIO_DIR))
        try:
            with os.fdopen(fd, "wb") as f:
                f.write(final_bytes)
            os.replace(tmp_name, dest)
        except Exception:
            try:
                os.unlink(tmp_name)
            except OSError:
                pass
            raise

    return f"/media/audio/{digest}{final_ext}"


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


def optimize_existing_audio(compress: bool = True) -> dict[str, Any]:
    """Deduplicate (and optionally compress) existing audio files and update DB paths."""
    from app import db

    AUDIO_DIR.mkdir(parents=True, exist_ok=True)
    before_list = [f for f in AUDIO_DIR.iterdir() if f.is_file()]
    before_files = len(before_list)
    before_bytes = sum(f.stat().st_size for f in before_list)

    path_cache: dict[str, str] = {}
    updated_works = 0
    removed_files = 0
    skipped_locked: list[str] = []

    with db.get_conn() as conn:
        rows = conn.execute(
            "SELECT aweme_id, music_path FROM works WHERE music_path != ''"
        ).fetchall()

        for row in rows:
            aweme_id = row["aweme_id"]
            old_path = row["music_path"]
            if not old_path.startswith("/media/"):
                continue

            if old_path in path_cache:
                new_path = path_cache[old_path]
            else:
                src = (MEDIA_DIR / old_path[len("/media/"):]).resolve()
                if not src.is_relative_to(MEDIA_DIR.resolve()) or not src.is_file():
                    continue
                new_path = store_audio_bytes(src.read_bytes(), src.suffix, compress=compress)
                path_cache[old_path] = new_path

            if new_path != old_path:
                conn.execute(
                    "UPDATE works SET music_path = ? WHERE aweme_id = ?",
                    (new_path, aweme_id),
                )
                updated_works += 1

    with db.get_conn() as conn:
        still_referenced = {
            r["music_path"]
            for r in conn.execute(
                "SELECT DISTINCT music_path FROM works WHERE music_path != ''"
            ).fetchall()
        }

    for f in list(AUDIO_DIR.iterdir()):
        if not f.is_file():
            continue
        rel_url = f"/media/audio/{f.name}"
        if rel_url in still_referenced:
            continue
        try:
            f.unlink()
            removed_files += 1
        except PermissionError:
            skipped_locked.append(rel_url)

    after_list = [f for f in AUDIO_DIR.iterdir() if f.is_file()]
    after_files = len(after_list)
    after_bytes = sum(f.stat().st_size for f in after_list)

    result: dict[str, Any] = {
        "before_files": before_files,
        "after_files": after_files,
        "before_bytes": before_bytes,
        "after_bytes": after_bytes,
        "saved_bytes": before_bytes - after_bytes,
        "updated_works": updated_works,
        "removed_files": removed_files,
        "ffmpeg_used": has_ffmpeg() and compress,
    }
    if skipped_locked:
        result["skipped_locked"] = skipped_locked
    return result


if __name__ == "__main__":
    print(json.dumps(optimize_existing_audio(), ensure_ascii=False, indent=2))
