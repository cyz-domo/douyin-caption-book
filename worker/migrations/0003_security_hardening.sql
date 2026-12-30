ALTER TABLE reader_users ADD COLUMN token_version INTEGER NOT NULL DEFAULT 1;

CREATE TABLE IF NOT EXISTS auth_rate_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    bucket TEXT NOT NULL,
    created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_auth_rate_events_bucket_time
    ON auth_rate_events(bucket, created_at);

CREATE TABLE IF NOT EXISTS auth_lockouts (
    bucket TEXT PRIMARY KEY,
    locked_until INTEGER NOT NULL,
    strike_level INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL
);
