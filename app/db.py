"""SQLite database initialization and CRUD operations."""

import json
import re
import sqlite3
from contextlib import contextmanager
from datetime import datetime
from typing import Any, Iterator

from app.config import DB_PATH


def _now_iso() -> str:
    return datetime.now().isoformat(timespec="seconds")


@contextmanager
def get_conn() -> Iterator[sqlite3.Connection]:
    """Yield a SQLite connection with row factory, busy timeout, and foreign keys enabled."""
    conn = sqlite3.connect(DB_PATH, timeout=10.0, check_same_thread=False)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA busy_timeout = 5000")
    conn.execute("PRAGMA foreign_keys = ON")
    try:
        yield conn
        conn.commit()
    finally:
        conn.close()


def init_db() -> None:
    """Create database tables, indexes, and enable WAL mode if needed."""
    with get_conn() as conn:
        conn.execute("PRAGMA journal_mode = WAL")
        conn.execute("PRAGMA synchronous = NORMAL")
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

            CREATE TABLE IF NOT EXISTS work_comments (
                cid TEXT PRIMARY KEY,
                aweme_id TEXT NOT NULL,
                parent_cid TEXT NOT NULL DEFAULT '',
                reply_to_nickname TEXT NOT NULL DEFAULT '',
                user_nickname TEXT NOT NULL DEFAULT '',
                user_sec_uid TEXT NOT NULL DEFAULT '',
                is_author INTEGER NOT NULL DEFAULT 0,
                is_pinned INTEGER NOT NULL DEFAULT 0,
                author_digged INTEGER NOT NULL DEFAULT 0,
                text TEXT NOT NULL DEFAULT '',
                digg_count INTEGER NOT NULL DEFAULT 0,
                ip_label TEXT NOT NULL DEFAULT '',
                create_time INTEGER NOT NULL DEFAULT 0,
                reply_total INTEGER NOT NULL DEFAULT 0,
                sort_order INTEGER NOT NULL DEFAULT 0,
                FOREIGN KEY (aweme_id) REFERENCES works(aweme_id) ON DELETE CASCADE
            );

            CREATE INDEX IF NOT EXISTS idx_article_chapters_article
                ON article_chapters(article_id, chapter_order, id);

            CREATE INDEX IF NOT EXISTS idx_article_chapters_aweme
                ON article_chapters(aweme_id);

            CREATE INDEX IF NOT EXISTS idx_work_comments_aweme
                ON work_comments(aweme_id, parent_cid, sort_order);

            CREATE INDEX IF NOT EXISTS idx_work_comments_parent
                ON work_comments(parent_cid);
            """
        )
        cols = {r["name"] for r in conn.execute("PRAGMA table_info(articles)").fetchall()}
        if "auto_paragraph" not in cols:
            conn.execute("ALTER TABLE articles ADD COLUMN auto_paragraph INTEGER NOT NULL DEFAULT 1")
        if "paragraph_indent" not in cols:
            conn.execute("ALTER TABLE articles ADD COLUMN paragraph_indent INTEGER NOT NULL DEFAULT 0")
        work_cols = {r["name"] for r in conn.execute("PRAGMA table_info(works)").fetchall()}
        for old_col in ("music_title", "music_author", "music_url", "music_path"):
            if old_col in work_cols:
                conn.execute(f"ALTER TABLE works DROP COLUMN {old_col}")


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
                create_time, collected_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
                int(work.get("create_time", 0) or 0),
                now,
            ),
        )
        row = conn.execute("SELECT * FROM works WHERE aweme_id = ?", (work["aweme_id"],)).fetchone()
        return _row_to_work(row)


def list_works(author_id: str | None = None) -> list[dict[str, Any]]:
    """List all collected works with comment and published chapter counts, newest create_time first."""
    with get_conn() as conn:
        if author_id:
            rows = conn.execute(
                """
                SELECT w.*,
                       COALESCE(cc.comment_count, 0) AS comment_count,
                       COALESCE(pc.published_count, 0) AS published_count
                FROM works w
                LEFT JOIN (
                    SELECT aweme_id, COUNT(*) AS comment_count
                    FROM work_comments
                    GROUP BY aweme_id
                ) cc ON w.aweme_id = cc.aweme_id
                LEFT JOIN (
                    SELECT aweme_id, COUNT(*) AS published_count
                    FROM article_chapters
                    GROUP BY aweme_id
                ) pc ON w.aweme_id = pc.aweme_id
                WHERE w.author_id = ?
                ORDER BY w.create_time DESC, w.collected_at DESC
                """,
                (author_id,),
            ).fetchall()
        else:
            rows = conn.execute(
                """
                SELECT w.*,
                       COALESCE(cc.comment_count, 0) AS comment_count,
                       COALESCE(pc.published_count, 0) AS published_count
                FROM works w
                LEFT JOIN (
                    SELECT aweme_id, COUNT(*) AS comment_count
                    FROM work_comments
                    GROUP BY aweme_id
                ) cc ON w.aweme_id = cc.aweme_id
                LEFT JOIN (
                    SELECT aweme_id, COUNT(*) AS published_count
                    FROM article_chapters
                    GROUP BY aweme_id
                ) pc ON w.aweme_id = pc.aweme_id
                ORDER BY w.collected_at DESC, w.create_time DESC
                """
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
    rows = conn.execute("SELECT cover_path, images_json FROM works").fetchall()
    for r in rows:
        if r["cover_path"]:
            refs.add(r["cover_path"])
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
                w.images_json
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


def get_article_chapter_counts(aweme_ids: list[str]) -> dict[str, int]:
    """Fetch total comment counts grouped by aweme_id without loading comment rows."""
    unique_ids = list(dict.fromkeys(aid for aid in aweme_ids if aid))
    if not unique_ids:
        return {}
    counts: dict[str, int] = {}
    with get_conn() as conn:
        for i in range(0, len(unique_ids), 400):
            chunk = unique_ids[i : i + 400]
            placeholders = ",".join("?" for _ in chunk)
            rows = conn.execute(
                f"""
                SELECT aweme_id, COUNT(*) AS cnt
                FROM work_comments
                WHERE aweme_id IN ({placeholders})
                GROUP BY aweme_id
                """,
                chunk,
            ).fetchall()
            for r in rows:
                counts[r["aweme_id"]] = int(r["cnt"])
    return counts


def get_article_chapter(
    article_id: int, chapter_index: int
) -> tuple[dict[str, Any], dict[str, Any], int] | None:
    """Fetch article metadata, a single ordered chapter row by 0-based index, and total count."""
    if chapter_index < 0:
        return None
    with get_conn() as conn:
        row = conn.execute("SELECT * FROM articles WHERE id = ?", (article_id,)).fetchone()
        if not row:
            return None
        total_row = conn.execute(
            "SELECT COUNT(*) AS cnt FROM article_chapters WHERE article_id = ?",
            (article_id,),
        ).fetchone()
        total = int(total_row["cnt"]) if total_row else 0
        if chapter_index >= total:
            return None

        chap_row = conn.execute(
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
            LIMIT 1 OFFSET ?
            """,
            (article_id, chapter_index),
        ).fetchone()
        if not chap_row:
            return None

    article = dict(row)
    article["clean_tags"] = bool(article["clean_tags"])
    article["include_images"] = bool(article["include_images"])
    article["auto_paragraph"] = bool(article.get("auto_paragraph", 1))
    article["paragraph_indent"] = bool(article.get("paragraph_indent", 0))
    article["is_collection"] = bool(article["is_collection"])

    chapter = dict(chap_row)
    chapter["images"] = json.loads(chapter.pop("images_json", "[]") or "[]")
    return article, chapter, total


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


def batch_delete_articles(article_ids: list[int]) -> int:
    unique_ids = list(dict.fromkeys(int(aid) for aid in article_ids))
    if not unique_ids:
        return 0
    placeholders = ",".join("?" for _ in unique_ids)
    with get_conn() as conn:
        cur = conn.execute(
            f"DELETE FROM articles WHERE id IN ({placeholders})",
            unique_ids,
        )
        return cur.rowcount


def _refresh_article_summary_in_tx(conn: sqlite3.Connection, article_id: int) -> None:
    row = conn.execute(
        "SELECT subtitle, cover_path FROM articles WHERE id = ?", (article_id,)
    ).fetchone()
    if not row:
        return
    chap_rows = conn.execute(
        """
        SELECT c.id, w.cover_path
        FROM article_chapters c
        JOIN works w ON c.aweme_id = w.aweme_id
        WHERE c.article_id = ?
        ORDER BY c.chapter_order ASC, c.id ASC
        """,
        (article_id,),
    ).fetchall()
    total = len(chap_rows)
    for idx, cr in enumerate(chap_rows):
        conn.execute(
            "UPDATE article_chapters SET chapter_order = ? WHERE id = ?",
            (idx, cr["id"]),
        )
    subtitle = row["subtitle"] or ""
    if not subtitle or re.fullmatch(r"共\s*\d+\s*[篇章]", subtitle.strip()):
        subtitle = f"共 {total} 篇" if total > 1 else ""
    cover_path = row["cover_path"] or ""
    if not cover_path and chap_rows:
        cover_path = chap_rows[0]["cover_path"] or ""
    conn.execute(
        """
        UPDATE articles
        SET is_collection = ?, subtitle = ?, cover_path = ?, updated_at = ?
        WHERE id = ?
        """,
        (1 if total > 1 else 0, subtitle, cover_path, _now_iso(), article_id),
    )


def add_article_chapters(article_id: int, aweme_ids: list[str]) -> dict[str, Any] | None:
    if not get_article(article_id):
        return None
    with get_conn() as conn:
        existing_rows = conn.execute(
            "SELECT aweme_id, chapter_order FROM article_chapters WHERE article_id = ?",
            (article_id,),
        ).fetchall()
        existing_ids = {r["aweme_id"] for r in existing_rows}
        next_order = max((r["chapter_order"] for r in existing_rows), default=-1) + 1
        for aid in dict.fromkeys(aweme_ids):
            if aid in existing_ids:
                continue
            w = conn.execute("SELECT 1 FROM works WHERE aweme_id = ?", (aid,)).fetchone()
            if not w:
                continue
            conn.execute(
                "INSERT INTO article_chapters (article_id, aweme_id, chapter_order) VALUES (?, ?, ?)",
                (article_id, aid, next_order),
            )
            existing_ids.add(aid)
            next_order += 1
        _refresh_article_summary_in_tx(conn, article_id)
    return get_article(article_id)


def remove_article_chapters(article_id: int, chapter_ids: list[int]) -> dict[str, Any] | None:
    if not get_article(article_id):
        return None
    unique_cids = list(dict.fromkeys(int(cid) for cid in chapter_ids))
    if not unique_cids:
        return get_article(article_id)
    placeholders = ",".join("?" for _ in unique_cids)
    with get_conn() as conn:
        conn.execute(
            f"DELETE FROM article_chapters WHERE article_id = ? AND id IN ({placeholders})",
            [article_id, *unique_cids],
        )
        _refresh_article_summary_in_tx(conn, article_id)
    return get_article(article_id)


def sort_article_chapters(article_id: int, mode: str) -> dict[str, Any] | None:
    if not get_article(article_id):
        return None
    order_sql = "DESC" if mode == "time_desc" else "ASC"
    with get_conn() as conn:
        rows = conn.execute(
            f"""
            SELECT c.id
            FROM article_chapters c
            JOIN works w ON c.aweme_id = w.aweme_id
            WHERE c.article_id = ?
            ORDER BY w.create_time {order_sql}, c.id ASC
            """,
            (article_id,),
        ).fetchall()
        for idx, r in enumerate(rows):
            conn.execute(
                "UPDATE article_chapters SET chapter_order = ? WHERE id = ?",
                (idx, r["id"]),
            )
        conn.execute(
            "UPDATE articles SET updated_at = ? WHERE id = ?",
            (_now_iso(), article_id),
        )
    return get_article(article_id)


def replace_work_comments(aweme_id: str, comments: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Replace all stored comments for a work with a new flat list (top-level + replies)."""
    with get_conn() as conn:
        conn.execute("DELETE FROM work_comments WHERE aweme_id = ?", (aweme_id,))
        for idx, c in enumerate(comments):
            cid = str(c.get("cid") or "").strip()
            text = str(c.get("text") or "").strip()
            if not cid or not text:
                continue
            conn.execute(
                """
                INSERT OR REPLACE INTO work_comments (
                    cid, aweme_id, parent_cid, reply_to_nickname,
                    user_nickname, user_sec_uid, is_author, is_pinned,
                    author_digged, text, digg_count, ip_label,
                    create_time, reply_total, sort_order
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    cid,
                    aweme_id,
                    str(c.get("parent_cid") or ""),
                    str(c.get("reply_to_nickname") or ""),
                    str(c.get("user_nickname") or ""),
                    str(c.get("user_sec_uid") or ""),
                    1 if c.get("is_author") else 0,
                    1 if c.get("is_pinned") else 0,
                    1 if c.get("author_digged") else 0,
                    text,
                    int(c.get("digg_count") or 0),
                    str(c.get("ip_label") or ""),
                    int(c.get("create_time") or 0),
                    int(c.get("reply_total") or 0),
                    int(c.get("sort_order", idx)),
                ),
            )
    return list_work_comments(aweme_id)


def list_work_comments(aweme_id: str) -> list[dict[str, Any]]:
    """Return a 2-level nested comment tree for a work."""
    with get_conn() as conn:
        rows = conn.execute(
            """
            SELECT * FROM work_comments
            WHERE aweme_id = ?
            ORDER BY is_pinned DESC, sort_order ASC, digg_count DESC
            """,
            (aweme_id,),
        ).fetchall()

    top_level: list[dict[str, Any]] = []
    by_cid: dict[str, dict[str, Any]] = {}
    children: list[dict[str, Any]] = []

    for r in rows:
        item = dict(r)
        item["is_author"] = bool(item.get("is_author"))
        item["is_pinned"] = bool(item.get("is_pinned"))
        item["author_digged"] = bool(item.get("author_digged"))
        if not item.get("parent_cid"):
            item["replies"] = []
            top_level.append(item)
            by_cid[item["cid"]] = item
        else:
            children.append(item)

    children.sort(key=lambda x: (int(x.get("create_time") or 0), int(x.get("sort_order") or 0)))
    for ch in children:
        parent = by_cid.get(ch["parent_cid"])
        if parent is not None:
            parent["replies"].append(ch)

    return top_level


def list_comments_for_works(
    aweme_ids: list[str],
) -> dict[str, tuple[list[dict[str, Any]], int]]:
    """Fetch 2-level nested comment trees and total counts for multiple works (chunked)."""
    unique_ids = list(dict.fromkeys(aid for aid in aweme_ids if aid))
    if not unique_ids:
        return {}

    rows: list[sqlite3.Row] = []
    with get_conn() as conn:
        for i in range(0, len(unique_ids), 400):
            chunk = unique_ids[i : i + 400]
            placeholders = ",".join("?" for _ in chunk)
            rows.extend(
                conn.execute(
                    f"""
                    SELECT * FROM work_comments
                    WHERE aweme_id IN ({placeholders})
                    ORDER BY aweme_id ASC, is_pinned DESC, sort_order ASC, digg_count DESC
                    """,
                    chunk,
                ).fetchall()
            )

    top_by_work: dict[str, list[dict[str, Any]]] = {aid: [] for aid in unique_ids}
    map_by_work: dict[str, dict[str, dict[str, Any]]] = {aid: {} for aid in unique_ids}
    children_by_work: dict[str, list[dict[str, Any]]] = {aid: [] for aid in unique_ids}
    counts: dict[str, int] = {aid: 0 for aid in unique_ids}

    for r in rows:
        item = dict(r)
        aid = item["aweme_id"]
        counts[aid] = counts.get(aid, 0) + 1
        item["is_author"] = bool(item.get("is_author"))
        item["is_pinned"] = bool(item.get("is_pinned"))
        item["author_digged"] = bool(item.get("author_digged"))
        if not item.get("parent_cid"):
            item["replies"] = []
            top_by_work[aid].append(item)
            map_by_work[aid][item["cid"]] = item
        else:
            children_by_work[aid].append(item)

    result: dict[str, tuple[list[dict[str, Any]], int]] = {}
    for aid in unique_ids:
        children = children_by_work[aid]
        children.sort(key=lambda x: (int(x.get("create_time") or 0), int(x.get("sort_order") or 0)))
        by_cid = map_by_work[aid]
        for ch in children:
            parent = by_cid.get(ch["parent_cid"])
            if parent is not None:
                parent["replies"].append(ch)
        result[aid] = (top_by_work[aid], counts[aid])
    return result


def count_work_comments(aweme_id: str) -> int:
    """Return total stored comment rows (top-level + replies) for a work."""
    with get_conn() as conn:
        row = conn.execute(
            "SELECT COUNT(*) AS cnt FROM work_comments WHERE aweme_id = ?",
            (aweme_id,),
        ).fetchone()
        return int(row["cnt"]) if row else 0


def delete_comment(cid: str) -> bool:
    """Delete a comment and any nested replies beneath it."""
    with get_conn() as conn:
        cur = conn.execute(
            "DELETE FROM work_comments WHERE cid = ? OR parent_cid = ?",
            (cid, cid),
        )
        return cur.rowcount > 0
