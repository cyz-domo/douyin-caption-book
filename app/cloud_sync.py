"""Cloudflare Worker incremental sync client and local config persistence."""

from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import datetime
import json
from pathlib import Path
import time
from typing import Any
import urllib.error
import urllib.parse
import urllib.request

from app import db
from app.config import CLOUD_SYNC_CONFIG_PATH, COVERS_DIR

USER_AGENT = "dybook-cli/2.0"


def _mask_token(token: str) -> str:
    t = (token or "").strip()
    if not t:
        return ""
    if len(t) <= 12:
        return f"{t[:4]}***"
    return f"{t[:10]}...{t[-4:]}"


def load_cloud_sync_config() -> dict[str, Any]:
    if not CLOUD_SYNC_CONFIG_PATH.is_file():
        return {
            "server_url": "",
            "api_token": "",
            "last_sync_at": "",
            "last_sync_result": None,
        }
    try:
        data = json.loads(CLOUD_SYNC_CONFIG_PATH.read_text(encoding="utf-8"))
        if isinstance(data, dict):
            return {
                "server_url": str(data.get("server_url") or "").strip().rstrip("/"),
                "api_token": str(data.get("api_token") or "").strip(),
                "last_sync_at": str(data.get("last_sync_at") or ""),
                "last_sync_result": data.get("last_sync_result"),
            }
    except Exception:
        pass
    return {
        "server_url": "",
        "api_token": "",
        "last_sync_at": "",
        "last_sync_result": None,
    }


def _write_config(cfg: dict[str, Any]) -> None:
    CLOUD_SYNC_CONFIG_PATH.parent.mkdir(parents=True, exist_ok=True)
    CLOUD_SYNC_CONFIG_PATH.write_text(
        json.dumps(cfg, ensure_ascii=False, indent=2),
        encoding="utf-8",
    )


def get_public_cloud_sync_config() -> dict[str, Any]:
    cfg = load_cloud_sync_config()
    token = cfg.get("api_token", "")
    server_url = cfg.get("server_url", "")
    return {
        "server_url": server_url,
        "has_token": bool(token),
        "token_preview": _mask_token(token),
        "configured": bool(server_url and token),
        "last_sync_at": cfg.get("last_sync_at", ""),
        "last_sync_result": cfg.get("last_sync_result"),
    }


def save_cloud_sync_config(
    server_url: str,
    api_token: str | None = None,
    clear_token: bool = False,
) -> dict[str, Any]:
    cleaned_url = (server_url or "").strip().rstrip("/")
    if cleaned_url and not cleaned_url.startswith(("http://", "https://")):
        raise ValueError("Worker 地址必须以 http:// 或 https:// 开头")

    cfg = load_cloud_sync_config()
    cfg["server_url"] = cleaned_url
    if clear_token:
        cfg["api_token"] = ""
    elif api_token is not None and api_token.strip():
        cfg["api_token"] = api_token.strip()
    _write_config(cfg)
    return get_public_cloud_sync_config()


def sync_request(
    server: str,
    token: str,
    method: str,
    path: str,
    body: bytes | dict[str, Any] | None = None,
    content_type: str = "application/json",
    timeout: int = 120,
    retries: int = 4,
) -> Any:
    url = server.rstrip("/") + path
    headers: dict[str, str] = {"User-Agent": USER_AGENT}
    if token:
        headers["Authorization"] = f"Bearer {token}"
    data: bytes | None = None
    if isinstance(body, dict):
        data = json.dumps(body, ensure_ascii=False).encode("utf-8")
        headers["Content-Type"] = "application/json"
    elif body is not None:
        data = body
        headers["Content-Type"] = content_type

    last_exc: Exception | None = None
    for attempt in range(retries):
        req = urllib.request.Request(url, data=data, headers=headers, method=method)
        try:
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                raw = resp.read().decode("utf-8")
                return json.loads(raw) if raw else {}
        except urllib.error.HTTPError as exc:
            err_body = exc.read().decode("utf-8", errors="replace")
            try:
                detail = json.loads(err_body).get("detail", err_body)
            except Exception:
                detail = err_body
            if exc.code >= 500 and attempt < retries - 1:
                last_exc = RuntimeError(f"{method} {path} failed ({exc.code}): {detail}")
                time.sleep(1.5 * (attempt + 1))
                continue
            raise RuntimeError(f"{method} {path} failed ({exc.code}): {detail}") from exc
        except (urllib.error.URLError, TimeoutError, OSError) as exc:
            last_exc = exc
            if attempt < retries - 1:
                time.sleep(1.5 * (attempt + 1))
                continue
            raise RuntimeError(f"{method} {path} failed: {exc}") from exc
    if last_exc:
        raise RuntimeError(f"{method} {path} failed: {last_exc}") from last_exc
    return {}


def test_cloud_sync_connection(
    server_url: str | None = None,
    api_token: str | None = None,
) -> dict[str, Any]:
    cfg = load_cloud_sync_config()
    target = (server_url or cfg.get("server_url") or "").strip().rstrip("/")
    tok = (api_token or cfg.get("api_token") or "").strip()
    if not target:
        raise ValueError("请先填写 Cloudflare Worker 网站地址")
    if not tok:
        raise ValueError("请先填写 API Token")
    res = sync_request(target, tok, "GET", "/api/admin/session", timeout=20, retries=2)
    return {
        "ok": True,
        "server_url": target,
        "username": res.get("username", ""),
        "scraper_enabled": bool(res.get("scraper_enabled", False)),
    }


def sync_to_cloud(
    server_url: str | None = None,
    api_token: str | None = None,
    force: bool = False,
    workers: int = 4,
    record_history: bool = True,
) -> dict[str, Any]:
    cfg = load_cloud_sync_config()
    server = (server_url or cfg.get("server_url") or "").strip().rstrip("/")
    token = (api_token or cfg.get("api_token") or "").strip()
    if not server:
        raise ValueError("请先配置 Cloudflare Worker 网站地址（--server 或在后台保存）")
    if not token:
        raise ValueError("请先配置 API Token（--token 或在后台保存）")

    db.init_db()
    manifest = sync_request(server, token, "GET", "/api/sync/manifest")
    remote_works: dict[str, Any] = manifest.get("works") or {}
    remote_articles: dict[str, Any] = manifest.get("articles") or {}
    remote_comment_counts: dict[str, int] = manifest.get("comment_counts") or {}
    remote_covers = set(manifest.get("covers") or [])

    with db.get_conn() as conn:
        local_works = [
            dict(r)
            for r in conn.execute("SELECT * FROM works ORDER BY create_time ASC").fetchall()
        ]
        local_articles = [
            dict(r)
            for r in conn.execute("SELECT * FROM articles ORDER BY id ASC").fetchall()
        ]
        local_chapters_by_art: dict[int, list[dict[str, Any]]] = {}
        for r in conn.execute(
            "SELECT * FROM article_chapters ORDER BY article_id ASC, chapter_order ASC, id ASC"
        ).fetchall():
            local_chapters_by_art.setdefault(int(r["article_id"]), []).append(dict(r))
        local_comments_by_work: dict[str, list[dict[str, Any]]] = {}
        for r in conn.execute(
            "SELECT * FROM work_comments ORDER BY aweme_id ASC, sort_order ASC"
        ).fetchall():
            local_comments_by_work.setdefault(str(r["aweme_id"]), []).append(dict(r))

    cover_files_to_upload: list[Path] = []
    covers_skipped = 0
    if COVERS_DIR.is_dir():
        for f in sorted(COVERS_DIR.iterdir()):
            if not f.is_file():
                continue
            if not force and f.name in remote_covers:
                covers_skipped += 1
                continue
            cover_files_to_upload.append(f)

    def _upload_cover(path: Path) -> str:
        ext = path.suffix.lower()
        ctype = {
            ".webp": "image/webp",
            ".jpg": "image/jpeg",
            ".jpeg": "image/jpeg",
            ".png": "image/png",
        }.get(ext, "application/octet-stream")
        sync_request(
            server,
            token,
            "PUT",
            f"/api/sync/media/covers/{urllib.parse.quote(path.name)}",
            body=path.read_bytes(),
            content_type=ctype,
            timeout=60,
        )
        return path.name

    covers_uploaded = 0
    max_workers = max(1, min(16, int(workers)))
    if cover_files_to_upload:
        with ThreadPoolExecutor(max_workers=max_workers) as pool:
            futs = [pool.submit(_upload_cover, fp) for fp in cover_files_to_upload]
            for fut in as_completed(futs):
                fut.result()
                covers_uploaded += 1

    works_to_sync: list[dict[str, Any]] = []
    for w in local_works:
        rem = remote_works.get(str(w["aweme_id"]))
        if (
            force
            or not rem
            or rem.get("collected_at") != w.get("collected_at")
            or rem.get("cover_path") != w.get("cover_path")
        ):
            works_to_sync.append(w)

    works_synced = 0
    for i in range(0, len(works_to_sync), 30):
        batch = works_to_sync[i : i + 30]
        sync_request(server, token, "POST", "/api/sync/works", {"works": batch})
        works_synced += len(batch)

    articles_to_sync: list[dict[str, Any]] = []
    for a in local_articles:
        rem = remote_articles.get(str(a["id"]))
        if force or not rem or rem.get("updated_at") != a.get("updated_at"):
            payload = dict(a)
            payload["chapters"] = local_chapters_by_art.get(int(a["id"]), [])
            articles_to_sync.append(payload)

    articles_synced = 0
    if articles_to_sync:
        sync_request(server, token, "POST", "/api/sync/articles", {"articles": articles_to_sync})
        articles_synced = len(articles_to_sync)

    comments_synced = 0
    comment_work_ids = set(local_comments_by_work.keys()) | set(remote_comment_counts.keys())
    for aid in sorted(comment_work_ids):
        local_list = local_comments_by_work.get(aid, [])
        rem_cnt = int(remote_comment_counts.get(aid, 0))
        if force or len(local_list) != rem_cnt:
            sync_request(
                server,
                token,
                "POST",
                "/api/sync/comments",
                {"aweme_id": aid, "comments": local_list},
            )
            comments_synced += len(local_list)

    result = {
        "covers_uploaded": covers_uploaded,
        "covers_skipped": covers_skipped,
        "works_synced": works_synced,
        "articles_synced": articles_synced,
        "comments_synced": comments_synced,
    }
    if record_history:
        latest_cfg = load_cloud_sync_config()
        if not latest_cfg.get("server_url"):
            latest_cfg["server_url"] = server
        if not latest_cfg.get("api_token"):
            latest_cfg["api_token"] = token
        latest_cfg["last_sync_at"] = datetime.now().isoformat(timespec="seconds")
        latest_cfg["last_sync_result"] = result
        _write_config(latest_cfg)
    return result
