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
    include_images INTEGER NOT NULL DEFAULT 0,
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

CREATE TABLE IF NOT EXISTS app_settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS login_rate_limits (
    ip TEXT PRIMARY KEY,
    fails_json TEXT NOT NULL DEFAULT '[]',
    locked_until INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_article_chapters_article
    ON article_chapters(article_id, chapter_order, id);

CREATE INDEX IF NOT EXISTS idx_article_chapters_aweme
    ON article_chapters(aweme_id);

CREATE INDEX IF NOT EXISTS idx_work_comments_aweme
    ON work_comments(aweme_id, parent_cid, sort_order);

CREATE INDEX IF NOT EXISTS idx_work_comments_parent
    ON work_comments(parent_cid);
