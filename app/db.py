"""SQLite database initialization and CRUD operations."""

import json
import sqlite3
from contextlib import contextmanager
from datetime import datetime
from typing import Any, Iterator

from app.config import DB_PATH


def _now_iso() -> str:
    return datetime.now().isoformat(timespec="seconds")


@contextmanager
def get_conn() -> Iterator[sqlite3.Connection]:
    """Yield a SQLite connection with row factory and foreign keys enabled."""
    conn = sqlite3.connect(DB_PATH, check_same_thread=False)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA foreign_keys = ON")
    try:
        yield conn
        conn.commit()
    finally:
        conn.close()


def init_db() -> None:
    """Create database tables if they do not exist."""
    with get_conn() as conn:
        conn.executescript(
            """
            CREATE TABLE IF NOT EXISTS works (
                aweme_id TEXT PRIMARY KEY,
                aweme_type TEXT NOT NULL DEFAULT 'video',
                source_url TEXT NOT NULL,
                author_id TEXT DEFAULT '',
                author_name TEXT DEFAULT '',
                author_avatar TEXT DEFAULT '',
                raw_desc TEXT NOT NULL DEFAULT '',
                title TEXT NOT NULL DEFAULT '',
                cover_url TEXT DEFAULT '',
                cover_path TEXT DEFAULT '',
                images_json TEXT NOT NULL DEFAULT '[]',
                music_title TEXT DEFAULT '',
                music_author TEXT DEFAULT '',
                music_url TEXT DEFAULT '',
                music_path TEXT DEFAULT '',
                create_time INTEGER NOT NULL DEFAULT 0,
                collected_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS articles (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                title TEXT NOT NULL,
                subtitle TEXT NOT NULL DEFAULT '',
                author_name TEXT NOT NULL DEFAULT '',
                cover_path TEXT NOT NULL DEFAULT '',
                clean_tags INTEGER NOT NULL DEFAULT 1,
                include_images INTEGER NOT NULL DEFAULT 1,
                auto_paragraph INTEGER NOT NULL DEFAULT 1,
                paragraph_indent INTEGER NOT NULL DEFAULT 0,
                is_collection INTEGER NOT NULL DEFAULT 0,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS article_chapters (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                article_id INTEGER NOT NULL,
                aweme_id TEXT NOT NULL,
                chapter_order INTEGER NOT NULL DEFAULT 0,
                custom_title TEXT DEFAULT '',
                custom_content TEXT DEFAULT '',
                FOREIGN KEY (article_id) REFERENCES articles(id) ON DELETE CASCADE,
                FOREIGN KEY (aweme_id) REFERENCES works(aweme_id) ON DELETE CASCADE
            );
            """
        )
        cols = {r["name"] for r in conn.execute("PRAGMA table_info(articles)").fetchall()}
        if "auto_paragraph" not in cols:
            conn.execute("ALTER TABLE articles ADD COLUMN auto_paragraph INTEGER NOT NULL DEFAULT 1")
        if "paragraph_indent" not in cols:
            conn.execute("ALTER TABLE articles ADD COLUMN paragraph_indent INTEGER NOT NULL DEFAULT 0")


def _row_to_work(row: sqlite3.Row) -> dict[str, Any]:
    data = dict(row)
    data["images"] = json.loads(data.pop("images_json", "[]") or "[]")
    return data


def upsert_work(work: dict[str, Any]) -> dict[str, Any]:
    """Insert or update a scraped Douyin work."""
    now = _now_iso()
    images_json = json.dumps(work.get("images", []), ensure_ascii=False)
    with get_conn() as conn:
        conn.execute(
            """
            INSERT INTO works (
                aweme_id, aweme_type, source_url, author_id, author_name, author_avatar,
                raw_desc, title, cover_url, cover_path, images_json,
                music_title, music_author, music_url, music_path, create_time, collected_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(aweme_id) DO UPDATE SET
                aweme_type = excluded.aweme_type,
                source_url = excluded.source_url,
                author_id = excluded.author_id,
                author_name = excluded.author_name,
                author_avatar = excluded.author_avatar,
                raw_desc = excluded.raw_desc,
                title = excluded.title,
                cover_url = excluded.cover_url,
                cover_path = CASE WHEN excluded.cover_path != '' THEN excluded.cover_path ELSE works.cover_path END,
                images_json = CASE WHEN excluded.images_json != '[]' THEN excluded.images_json ELSE works.images_json END,
                music_title = excluded.music_title,
                music_author = excluded.music_author,
                music_url = excluded.music_url,
                music_path = CASE WHEN excluded.music_path != '' THEN excluded.music_path ELSE works.music_path END,
                create_time = excluded.create_time,
                collected_at = excluded.collected_at
            """,
            (
                work["aweme_id"],
                work.get("aweme_type", "video"),
                work.get("source_url", ""),
                work.get("author_id", ""),
                work.get("author_name", ""),
                work.get("author_avatar", ""),
                work.get("raw_desc", ""),
                work.get("title", ""),
                work.get("cover_url", ""),
                work.get("cover_path", ""),
                images_json,
                work.get("music_title", ""),
                work.get("music_author", ""),
                work.get("music_url", ""),
                work.get("music_path", ""),
                int(work.get("create_time", 0) or 0),
                now,
            ),
        )
        row = conn.execute("SELECT * FROM works WHERE aweme_id = ?", (work["aweme_id"],)).fetchone()
        return _row_to_work(row)


def list_works(author_id: str | None = None) -> list[dict[str, Any]]:
    """List all collected works, newest create_time first."""
    with get_conn() as conn:
        if author_id:
            rows = conn.execute(
                "SELECT * FROM works WHERE author_id = ? ORDER BY create_time DESC, collected_at DESC",
                (author_id,),
            ).fetchall()
        else:
            rows = conn.execute(
                "SELECT * FROM works ORDER BY collected_at DESC, create_time DESC"
            ).fetchall()
        return [_row_to_work(r) for r in rows]


def get_work(aweme_id: str) -> dict[str, Any] | None:
    with get_conn() as conn:
        row = conn.execute("SELECT * FROM works WHERE aweme_id = ?", (aweme_id,)).fetchone()
        return _row_to_work(row) if row else None


def update_work(aweme_id: str, payload: dict[str, Any]) -> dict[str, Any] | None:
    """Update editable fields (title, raw_desc, author_name) of a collected work."""
    existing = get_work(aweme_id)
    if not existing:
        return None
    with get_conn() as conn:
        conn.execute(
            """
            UPDATE works
            SET title = ?, raw_desc = ?, author_name = ?
            WHERE aweme_id = ?
            """,
            (
                payload.get("title", existing["title"]),
                payload.get("raw_desc", existing["raw_desc"]),
                payload.get("author_name", existing["author_name"]),
                aweme_id,
            ),
        )
    return get_work(aweme_id)


def _all_referenced_media_paths(conn: sqlite3.Connection) -> set[str]:
    """Collect all /media/ paths currently referenced by any row in works."""
    refs: set[str] = set()
    rows = conn.execute("SELECT cover_path, music_path, images_json FROM works").fetchall()
    for r in rows:
        if r["cover_path"]:
            refs.add(r["cover_path"])
        if r["music_path"]:
            refs.add(r["music_path"])
        for img in json.loads(r["images_json"] or "[]"):
            if img:
                refs.add(img)
    return refs


def delete_work(aweme_id: str) -> bool:
    existing = get_work(aweme_id)
    if not existing:
        return False
    candidates = [
        p
        for p in [
            existing.get("cover_path", ""),
            existing.get("music_path", ""),
            *(existing.get("images") or []),
        ]
        if p
    ]
    with get_conn() as conn:
        cur = conn.execute("DELETE FROM works WHERE aweme_id = ?", (aweme_id,))
        deleted = cur.rowcount > 0
        still_referenced = _all_referenced_media_paths(conn) if deleted else set()
    if deleted and candidates:
        from app import media

        media.cleanup_unreferenced_media(candidates, still_referenced)
    return deleted


def create_article(
    title: str,
    aweme_ids: list[str],
    subtitle: str = "",
    author_name: str = "",
    cover_path: str = "",
    clean_tags: bool = True,
    include_images: bool = False,
    auto_paragraph: bool = True,
    paragraph_indent: bool = False,
) -> dict[str, Any]:
    """Create a single-work article or multi-chapter collection."""
    now = _now_iso()
    is_collection = 1 if len(aweme_ids) > 1 else 0
    with get_conn() as conn:
        if not cover_path and aweme_ids:
            first = conn.execute(
                "SELECT cover_path, author_name FROM works WHERE aweme_id = ?", (aweme_ids[0],)
            ).fetchone()
            if first:
                cover_path = first["cover_path"] or ""
                if not author_name:
                    author_name = first["author_name"] or ""

        cur = conn.execute(
            """
            INSERT INTO articles (
                title, subtitle, author_name, cover_path,
                clean_tags, include_images, auto_paragraph, paragraph_indent,
                is_collection, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                title,
                subtitle,
                author_name,
                cover_path,
                1 if clean_tags else 0,
                1 if include_images else 0,
                1 if auto_paragraph else 0,
                1 if paragraph_indent else 0,
                is_collection,
                now,
                now,
            ),
        )
        article_id = cur.lastrowid
        for idx, aweme_id in enumerate(aweme_ids):
            conn.execute(
                """
                INSERT INTO article_chapters (article_id, aweme_id, chapter_order)
                VALUES (?, ?, ?)
                """,
                (article_id, aweme_id, idx),
            )
    return get_article(article_id)  # type: ignore[return-value]


def list_articles() -> list[dict[str, Any]]:
    """List all articles with chapter count."""
    with get_conn() as conn:
        rows = conn.execute(
            """
            SELECT a.*, COUNT(c.id) AS chapter_count
            FROM articles a
            LEFT JOIN article_chapters c ON a.id = c.article_id
            GROUP BY a.id
            ORDER BY a.updated_at DESC
            """
        ).fetchall()
        return [dict(r) for r in rows]


def list_article_chapter_previews() -> dict[int, list[dict[str, Any]]]:
    """Fetch ordered chapter preview fields grouped by article_id in one query."""
    grouped: dict[int, list[dict[str, Any]]] = {}
    with get_conn() as conn:
        rows = conn.execute(
            """
            SELECT
                c.article_id,
                c.custom_content,
                w.raw_desc,
                w.cover_path,
                w.images_json,
                w.music_title,
                w.music_path
            FROM article_chapters c
            JOIN works w ON c.aweme_id = w.aweme_id
            ORDER BY c.article_id ASC, c.chapter_order ASC, c.id ASC
            """
        ).fetchall()
        for r in rows:
            item = dict(r)
            item["images"] = json.loads(item.pop("images_json", "[]") or "[]")
            grouped.setdefault(item["article_id"], []).append(item)
    return grouped


def get_article(article_id: int) -> dict[str, Any] | None:
    """Fetch an article and all its ordered chapters joined with work metadata."""
    with get_conn() as conn:
        row = conn.execute("SELECT * FROM articles WHERE id = ?", (article_id,)).fetchone()
        if not row:
            return None
        article = dict(row)
        article["clean_tags"] = bool(article["clean_tags"])
        article["include_images"] = bool(article["include_images"])
        article["auto_paragraph"] = bool(article.get("auto_paragraph", 1))
        article["paragraph_indent"] = bool(article.get("paragraph_indent", 0))
        article["is_collection"] = bool(article["is_collection"])

        chap_rows = conn.execute(
            """
            SELECT
                c.id AS chapter_id,
                c.chapter_order,
                c.custom_title,
                c.custom_content,
                w.*
            FROM article_chapters c
            JOIN works w ON c.aweme_id = w.aweme_id
            WHERE c.article_id = ?
            ORDER BY c.chapter_order ASC, c.id ASC
            """,
            (article_id,),
        ).fetchall()
        chapters = []
        for cr in chap_rows:
            d = dict(cr)
            d["images"] = json.loads(d.pop("images_json", "[]") or "[]")
            chapters.append(d)
        article["chapters"] = chapters
        return article


def update_article(article_id: int, payload: dict[str, Any]) -> dict[str, Any] | None:
    """Update article metadata, settings, or chapter order/overrides."""
    existing = get_article(article_id)
    if not existing:
        return None
    now = _now_iso()
    with get_conn() as conn:
        conn.execute(
            """
            UPDATE articles
            SET title = ?, subtitle = ?, clean_tags = ?, include_images = ?,
                auto_paragraph = ?, paragraph_indent = ?, updated_at = ?
            WHERE id = ?
            """,
            (
                payload.get("title", existing["title"]),
                payload.get("subtitle", existing["subtitle"]),
                1 if payload.get("clean_tags", existing["clean_tags"]) else 0,
                1 if payload.get("include_images", existing["include_images"]) else 0,
                1 if payload.get("auto_paragraph", existing["auto_paragraph"]) else 0,
                1 if payload.get("paragraph_indent", existing["paragraph_indent"]) else 0,
                now,
                article_id,
            ),
        )
        if "chapters" in payload and isinstance(payload["chapters"], list):
            for idx, ch in enumerate(payload["chapters"]):
                chap_id = ch.get("chapter_id")
                if chap_id is None:
                    continue
                conn.execute(
                    """
                    UPDATE article_chapters
                    SET chapter_order = ?, custom_title = ?, custom_content = ?
                    WHERE id = ? AND article_id = ?
                    """,
                    (
                        idx,
                        ch.get("custom_title", ""),
                        ch.get("custom_content", ""),
                        chap_id,
                        article_id,
                    ),
                )
    return get_article(article_id)


def delete_article(article_id: int) -> bool:
    with get_conn() as conn:
        cur = conn.execute("DELETE FROM articles WHERE id = ?", (article_id,))
        return cur.rowcount > 0
