"""FastAPI application entrypoint with separated public reader and protected admin routes."""

import asyncio
import hashlib
import json
import re
from typing import Any
from urllib.parse import quote

from fastapi import Depends, FastAPI, File, HTTPException, Query, Request, Response, UploadFile
from fastapi.middleware.gzip import GZipMiddleware
from fastapi.responses import FileResponse, PlainTextResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

from app import cloud_sync, db, parser, scraper, security
from app.config import COOKIE_SECURE, MEDIA_DIR, STATIC_DIR


class SelectiveGZipMiddleware:
    """Apply GZip to text/JSON responses while skipping /media/ and Range requests."""

    def __init__(self, app: Any, minimum_size: int = 500, compresslevel: int = 6) -> None:
        self.app = app
        self.gzip_app = GZipMiddleware(
            app, minimum_size=minimum_size, compresslevel=compresslevel
        )

    async def __call__(self, scope: dict[str, Any], receive: Any, send: Any) -> None:
        if scope.get("type") == "http":
            path = scope.get("path", "")
            headers = {k.lower(): v for k, v in (scope.get("headers") or [])}
            if path.startswith("/media/") or b"range" in headers:
                await self.app(scope, receive, send)
                return
            await self.gzip_app(scope, receive, send)
            return
        await self.app(scope, receive, send)


app = FastAPI(title="抖音简介书", version="2.0.0", docs_url=None, redoc_url=None)
app.add_middleware(SelectiveGZipMiddleware, minimum_size=500, compresslevel=6)

_static_version_cache: dict[str, tuple[int, int, str]] = {}
_index_html_cache: dict[str, Any] = {"sig": None, "body": b"", "etag": "", "css_url": "", "js_url": ""}


@app.on_event("startup")
def _startup() -> None:
    db.init_db()
    security.ensure_admin_account()


@app.middleware("http")
async def add_security_headers(request: Request, call_next: Any) -> Response:
    response: Response = await call_next(request)
    response.headers["X-Content-Type-Options"] = "nosniff"
    response.headers["X-Frame-Options"] = "DENY"
    response.headers["Referrer-Policy"] = "strict-origin-when-cross-origin"
    response.headers["Content-Security-Policy"] = (
        "default-src 'self'; "
        "img-src 'self' data:; "
        "style-src 'self' 'unsafe-inline'; "
        "script-src 'self' 'unsafe-inline';"
    )
    if "cache-control" not in response.headers:
        path = request.url.path
        if request.method not in ("GET", "HEAD") or path == "/admin" or path.startswith(
            ("/api/admin", "/api/auth", "/api/works", "/api/scrape", "/api/comments")
        ):
            response.headers["Cache-Control"] = "no-store"
        elif response.status_code < 400:
            if path.startswith("/media/"):
                response.headers["Cache-Control"] = "public, max-age=31536000, immutable"
            elif path.startswith("/static/"):
                if request.query_params.get("v"):
                    response.headers["Cache-Control"] = "public, max-age=31536000, immutable"
                else:
                    response.headers["Cache-Control"] = (
                        "public, max-age=3600, stale-while-revalidate=86400"
                    )
    return response


app.mount("/media", StaticFiles(directory=str(MEDIA_DIR)), name="media")
app.mount("/static", StaticFiles(directory=str(STATIC_DIR)), name="static")


# ---------- Request Models ----------

class AdminLoginRequest(BaseModel):
    username: str = Field(..., min_length=1, max_length=64)
    password: str = Field(..., min_length=1, max_length=128)


class ChangePasswordRequest(BaseModel):
    old_password: str = Field(..., min_length=1, max_length=128)
    new_password: str = Field(..., min_length=8, max_length=128)


class CookieImportRequest(BaseModel):
    cookie: str = Field(..., min_length=10)


class ScrapeWorkRequest(BaseModel):
    input: str = Field(..., min_length=1)
    auto_create_article: bool = True
    clean_tags: bool = True
    auto_paragraph: bool = True
    paragraph_indent: bool = False
    fetch_comments: bool = False
    max_comments: int = Field(default=30, ge=5, le=100)
    min_desc_len: int = Field(default=1, ge=0, le=2000)


class ScrapeCommentsRequest(BaseModel):
    max_comments: int = Field(default=30, ge=5, le=100)
    include_replies: bool = True


class BatchScrapeCommentsRequest(BaseModel):
    aweme_ids: list[str] = Field(default_factory=list, max_length=200)
    only_missing: bool = False
    max_comments: int = Field(default=30, ge=5, le=100)
    include_replies: bool = True


class ScrapeAuthorRequest(BaseModel):
    input: str = Field(..., min_length=1)
    max_items: int = Field(default=30, ge=1, le=200)
    min_desc_len: int = Field(default=1, ge=0, le=2000)


class UpdateWorkRequest(BaseModel):
    title: str | None = Field(default=None, min_length=1, max_length=200)
    raw_desc: str | None = None
    author_name: str | None = Field(default=None, max_length=100)


class CreateArticleRequest(BaseModel):
    title: str = Field(..., min_length=1, max_length=200)
    subtitle: str = ""
    author_name: str = ""
    aweme_ids: list[str] = Field(..., min_length=1)
    clean_tags: bool = True
    auto_paragraph: bool = True
    paragraph_indent: bool = False


class UpdateArticleRequest(BaseModel):
    title: str | None = None
    subtitle: str | None = None
    clean_tags: bool | None = None
    auto_paragraph: bool | None = None
    paragraph_indent: bool | None = None
    chapters: list[dict[str, Any]] | None = None


class BatchDeleteArticlesRequest(BaseModel):
    article_ids: list[int] = Field(..., min_length=1, max_length=500)


class ArticleChaptersAddRequest(BaseModel):
    aweme_ids: list[str] = Field(..., min_length=1, max_length=500)


class ArticleChaptersRemoveRequest(BaseModel):
    chapter_ids: list[int] = Field(..., min_length=1, max_length=500)


class ArticleChaptersSortRequest(BaseModel):
    mode: str = Field(..., pattern="^(time_asc|time_desc)$")


def _is_authenticated_request(request: Request) -> bool:
    return bool(
        request.cookies.get(security.SESSION_COOKIE_NAME)
        or request.headers.get("authorization")
    )


def _json_cached_response(
    request: Request,
    payload: dict[str, Any],
    max_age: int = 60,
    s_maxage: int = 300,
) -> Response:
    body = json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    etag = f'"{hashlib.sha256(body).hexdigest()[:16]}"'
    cache_control = (
        "private, no-store"
        if _is_authenticated_request(request)
        else f"public, max-age={max_age}, s-maxage={s_maxage}, stale-while-revalidate=86400"
    )
    headers = {
        "ETag": etag,
        "Cache-Control": cache_control,
        "Vary": "Accept-Encoding, Cookie",
    }
    if request.headers.get("if-none-match") == etag:
        return Response(status_code=304, headers=headers)
    return Response(content=body, media_type="application/json; charset=utf-8", headers=headers)


def _static_asset_version(filename: str) -> str:
    path = STATIC_DIR / filename
    stat = path.stat()
    cached = _static_version_cache.get(filename)
    if cached and cached[0] == stat.st_mtime_ns and cached[1] == stat.st_size:
        return cached[2]
    digest = hashlib.sha256(path.read_bytes()).hexdigest()[:8]
    _static_version_cache[filename] = (stat.st_mtime_ns, stat.st_size, digest)
    return digest


def _render_frontstage_html() -> tuple[bytes, str, str, str]:
    index_path = STATIC_DIR / "index.html"
    idx_stat = index_path.stat()
    css_v = _static_asset_version("reader.css")
    js_v = _static_asset_version("reader.js")
    sig = (idx_stat.st_mtime_ns, idx_stat.st_size, css_v, js_v)
    if _index_html_cache["sig"] == sig:
        return (
            _index_html_cache["body"],
            _index_html_cache["etag"],
            _index_html_cache["css_url"],
            _index_html_cache["js_url"],
        )

    css_url = f"/static/reader.css?v={css_v}"
    js_url = f"/static/reader.js?v={js_v}"
    html = index_path.read_text(encoding="utf-8")
    html = html.replace('href="/static/reader.css"', f'href="{css_url}"')
    html = html.replace('src="/static/reader.js"', f'src="{js_url}"')
    body = html.encode("utf-8")
    etag = f'"{hashlib.sha256(body).hexdigest()[:16]}"'
    _index_html_cache.update(
        {"sig": sig, "body": body, "etag": etag, "css_url": css_url, "js_url": js_url}
    )
    return body, etag, css_url, js_url


def _format_public_chapter(
    ch: dict[str, Any],
    clean_tags: bool,
    auto_paragraph: bool,
    comments: list[dict[str, Any]],
    comment_count: int,
) -> dict[str, Any]:
    display_title = parser.format_chapter_title(ch)
    display_content = parser.format_chapter_text(
        ch, clean_tags=clean_tags, auto_paragraph=auto_paragraph
    )
    word_count = len(re.sub(r"\s+", "", display_content))
    return {
        "chapter_id": ch.get("chapter_id"),
        "chapter_order": ch.get("chapter_order", 0),
        "aweme_id": ch.get("aweme_id", ""),
        "title": ch.get("title", ""),
        "display_title": display_title,
        "display_content": display_content,
        "word_count": word_count,
        "source_url": ch.get("source_url", ""),
        "cover_path": ch.get("cover_path", ""),
        "images": ch.get("images") or [],
        "comment_count": comment_count,
        "comments": comments,
        "create_time": ch.get("create_time", 0),
        "loaded": True,
    }


def _build_article_summary(article: dict[str, Any]) -> dict[str, Any]:
    clean_tags = bool(article.get("clean_tags", True))
    auto_paragraph = bool(article.get("auto_paragraph", True))
    raw_chapters = article.get("chapters") or []
    comment_counts = db.get_article_chapter_counts([ch["aweme_id"] for ch in raw_chapters])

    summary_chapters: list[dict[str, Any]] = []
    total_words = 0
    for ch in raw_chapters:
        display_title = parser.format_chapter_title(ch)
        formatted_text = parser.format_chapter_text(
            ch, clean_tags=clean_tags, auto_paragraph=auto_paragraph
        )
        word_count = len(re.sub(r"\s+", "", formatted_text))
        total_words += word_count
        flat = re.sub(r"\s+", " ", formatted_text).strip()
        excerpt = (
            flat[:72].rstrip("，。；：、,. ") + "…" if len(flat) > 72 else flat
        )
        summary_chapters.append(
            {
                "chapter_id": ch.get("chapter_id"),
                "chapter_order": ch.get("chapter_order", 0),
                "aweme_id": ch.get("aweme_id", ""),
                "title": ch.get("title", ""),
                "display_title": display_title,
                "excerpt": excerpt,
                "word_count": word_count,
                "comment_count": comment_counts.get(ch["aweme_id"], 0),
                "create_time": ch.get("create_time", 0),
                "loaded": False,
            }
        )

    return {
        "id": article["id"],
        "title": article.get("title", ""),
        "subtitle": article.get("subtitle", ""),
        "author_name": article.get("author_name", ""),
        "cover_path": article.get("cover_path", ""),
        "clean_tags": clean_tags,
        "include_images": bool(article.get("include_images", False)),
        "auto_paragraph": auto_paragraph,
        "paragraph_indent": bool(article.get("paragraph_indent", False)),
        "is_collection": bool(article.get("is_collection", False)),
        "created_at": article.get("created_at", ""),
        "updated_at": article.get("updated_at", ""),
        "chapter_count": len(summary_chapters),
        "total_words": total_words,
        "chapters": summary_chapters,
    }


def _hydrate_article(article: dict[str, Any]) -> dict[str, Any]:
    clean_tags = bool(article.get("clean_tags", True))
    auto_paragraph = bool(article.get("auto_paragraph", True))
    comments_map = db.list_comments_for_works([ch["aweme_id"] for ch in article["chapters"]])
    for ch in article["chapters"]:
        ch["display_title"] = parser.format_chapter_title(ch)
        ch["display_content"] = parser.format_chapter_text(
            ch, clean_tags=clean_tags, auto_paragraph=auto_paragraph
        )
        c_tree, c_cnt = comments_map.get(ch["aweme_id"], ([], 0))
        ch["comments"] = c_tree
        ch["comment_count"] = c_cnt
    return article


# ---------- Public Frontstage Routes ----------

@app.get("/sw.js")
def service_worker() -> FileResponse:
    return FileResponse(
        STATIC_DIR / "sw.js",
        media_type="application/javascript",
        headers={"Service-Worker-Allowed": "/", "Cache-Control": "no-cache"},
    )


@app.get("/favicon.ico")
def favicon() -> FileResponse:
    return FileResponse(STATIC_DIR / "favicon.svg", media_type="image/svg+xml")


@app.get("/")
def frontstage_index(request: Request) -> Response:
    body, etag, css_url, js_url = _render_frontstage_html()
    headers = {
        "ETag": etag,
        "Cache-Control": "public, max-age=60, s-maxage=300, stale-while-revalidate=86400",
        "Vary": "Accept-Encoding",
        "Link": f"<{css_url}>; rel=preload; as=style, <{js_url}>; rel=preload; as=script",
    }
    if request.headers.get("if-none-match") == etag:
        return Response(status_code=304, headers=headers)
    return Response(content=body, media_type="text/html; charset=utf-8", headers=headers)


@app.get("/api/articles")
def api_list_articles(request: Request) -> Response:
    articles = db.list_articles()
    chapters_by_article = db.list_article_chapter_previews()

    for a in articles:
        chs = chapters_by_article.get(a["id"], [])
        clean_tags = bool(a.get("clean_tags", True))
        auto_paragraph = bool(a.get("auto_paragraph", True))

        formatted_texts = [
            parser.format_chapter_text(ch, clean_tags=clean_tags, auto_paragraph=auto_paragraph)
            for ch in chs
        ]
        word_count = sum(len(re.sub(r"\s+", "", t)) for t in formatted_texts)
        read_minutes = max(1, round(word_count / 350)) if word_count > 0 else 1

        excerpt = ""
        first_text = next((t for t in formatted_texts if t.strip()), "")
        if first_text:
            candidate = first_text.strip()
            title_norm = (a.get("title") or "").strip().rstrip("…")
            if "\n" in candidate:
                first_line, rest = candidate.split("\n", 1)
                if title_norm and first_line.strip() == title_norm and rest.strip():
                    candidate = rest.strip()
            flat = re.sub(r"\s+", " ", candidate).strip()
            if len(flat) > 115:
                excerpt = flat[:115].rstrip("，。；：、,. ") + "…"
            else:
                excerpt = flat

        if not a.get("cover_path") and chs:
            first_ch = chs[0]
            fallback_cover = first_ch.get("cover_path") or (
                first_ch["images"][0] if first_ch.get("images") else ""
            )
            if fallback_cover:
                a["cover_path"] = fallback_cover

        a["word_count"] = word_count
        a["read_minutes"] = read_minutes
        a["excerpt"] = excerpt

    return _json_cached_response(request, {"articles": articles})


@app.get("/api/articles/{article_id}")
def api_get_article(
    article_id: int,
    request: Request,
    summary: bool = Query(default=False),
) -> Response:
    article = db.get_article(article_id)
    if not article:
        raise HTTPException(status_code=404, detail="文章不存在")
    if summary:
        return _json_cached_response(request, {"article": _build_article_summary(article)})
    return _json_cached_response(request, {"article": _hydrate_article(article)})


@app.get("/api/articles/{article_id}/chapters/{chapter_index}")
def api_get_article_chapter(
    article_id: int,
    chapter_index: int,
    request: Request,
) -> Response:
    found = db.get_article_chapter(article_id, chapter_index)
    if not found:
        raise HTTPException(status_code=404, detail="章节不存在")
    article, ch, total_chapters = found
    clean_tags = bool(article.get("clean_tags", True))
    auto_paragraph = bool(article.get("auto_paragraph", True))
    comments_map = db.list_comments_for_works([ch["aweme_id"]])
    c_tree, c_cnt = comments_map.get(ch["aweme_id"], ([], 0))
    return _json_cached_response(
        request,
        {
            "article_id": article_id,
            "chapter_index": chapter_index,
            "total_chapters": total_chapters,
            "chapter": _format_public_chapter(ch, clean_tags, auto_paragraph, c_tree, c_cnt),
        },
    )


@app.get("/api/articles/{article_id}/export")
def api_export_article(
    article_id: int,
    format: str = Query(default="html", pattern="^(html|md)$"),
) -> Response:
    article = db.get_article(article_id)
    if not article:
        raise HTTPException(status_code=404, detail="文章不存在")

    safe_name = quote(f"{article['title']}.{format}")
    if format == "md":
        content = parser.export_markdown(article)
        return PlainTextResponse(
            content,
            media_type="text/markdown; charset=utf-8",
            headers={"Content-Disposition": f"attachment; filename*=UTF-8''{safe_name}"},
        )

    html_content = parser.export_standalone_html(article)
    return Response(
        content=html_content,
        media_type="text/html; charset=utf-8",
        headers={"Content-Disposition": f"attachment; filename*=UTF-8''{safe_name}"},
    )


# ---------- Backstage Admin Page & Auth Routes ----------

@app.get("/admin")
def backstage_index() -> FileResponse:
    return FileResponse(STATIC_DIR / "admin.html")


class CloudSyncConfigRequest(BaseModel):
    server_url: str = Field(..., max_length=300)
    api_token: str | None = Field(default=None, max_length=300)
    clear_token: bool = False


class CloudSyncTestRequest(BaseModel):
    server_url: str | None = Field(default=None, max_length=300)
    api_token: str | None = Field(default=None, max_length=300)


class CloudSyncPushRequest(BaseModel):
    force: bool = False
    workers: int = Field(default=4, ge=1, le=16)


@app.get("/api/reader/session")
def api_reader_session() -> dict[str, Any]:
    return {
        "authenticated": False,
        "registration_enabled": False,
        "email_configured": False,
        "turnstile_enabled": False,
        "turnstile_sitekey": "",
        "user": None,
    }


@app.get("/api/admin/auth-config")
def api_admin_auth_config() -> dict[str, Any]:
    return {
        "turnstile_enabled": False,
        "turnstile_sitekey": "",
    }


@app.get("/api/admin/session")
def api_admin_session(username: str = Depends(security.require_admin)) -> dict[str, Any]:
    return {"authenticated": True, "username": username, "scraper_enabled": True}


@app.get("/api/cloud-sync/config")
def api_cloud_sync_get_config(_admin: str = Depends(security.require_admin)) -> dict[str, Any]:
    return cloud_sync.get_public_cloud_sync_config()


@app.post("/api/cloud-sync/config")
def api_cloud_sync_save_config(
    req: CloudSyncConfigRequest,
    _admin: str = Depends(security.require_admin),
) -> dict[str, Any]:
    try:
        return cloud_sync.save_cloud_sync_config(
            req.server_url,
            api_token=req.api_token,
            clear_token=req.clear_token,
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.post("/api/cloud-sync/test")
async def api_cloud_sync_test(
    req: CloudSyncTestRequest | None = None,
    _admin: str = Depends(security.require_admin),
) -> dict[str, Any]:
    opts = req or CloudSyncTestRequest()
    try:
        return await asyncio.to_thread(
            cloud_sync.test_cloud_sync_connection,
            opts.server_url,
            opts.api_token,
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except Exception as exc:
        raise HTTPException(status_code=502, detail=str(exc)) from exc


@app.post("/api/cloud-sync/push")
async def api_cloud_sync_push(
    req: CloudSyncPushRequest | None = None,
    _admin: str = Depends(security.require_admin),
) -> dict[str, Any]:
    opts = req or CloudSyncPushRequest()
    try:
        result = await asyncio.to_thread(
            cloud_sync.sync_to_cloud,
            None,
            None,
            opts.force,
            opts.workers,
            True,
        )
        return {
            "ok": True,
            "result": result,
            "config": cloud_sync.get_public_cloud_sync_config(),
        }
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except Exception as exc:
        raise HTTPException(status_code=502, detail=str(exc)) from exc


@app.post("/api/admin/login")
def api_admin_login(req: AdminLoginRequest, request: Request, response: Response) -> dict[str, Any]:
    security.verify_csrf_origin(request, require_same_origin=False)
    client_ip = security.get_client_ip(request)
    clean_user = req.username.strip()
    buckets = [f"admin_ip:{client_ip}", f"admin_acct:{clean_user}"]
    security.check_multi_rate_limit(buckets)

    if not security.verify_admin_credentials(clean_user, req.password):
        locked, lockout_sec = security.record_multi_failure(buckets)
        if locked:
            raise HTTPException(
                status_code=429,
                detail=f"登录失败次数过多，账户已被锁定 {max(1, (lockout_sec + 59) // 60)} 分钟",
            )
        raise HTTPException(status_code=401, detail="用户名或密码错误")

    security.clear_multi_failures(buckets)
    token = security.create_session_token(clean_user, security.get_admin_token_version())
    response.set_cookie(
        key=security.SESSION_COOKIE_NAME,
        value=token,
        max_age=security.SESSION_TTL_SECONDS,
        httponly=True,
        samesite="lax",
        secure=COOKIE_SECURE,
        path="/",
    )
    return {"authenticated": True, "username": clean_user}


@app.post("/api/admin/logout")
def api_admin_logout(request: Request, response: Response) -> dict[str, bool]:
    security.verify_csrf_origin(request, require_same_origin=False)
    response.delete_cookie(key=security.SESSION_COOKIE_NAME, path="/")
    return {"authenticated": False}


@app.post("/api/admin/password")
def api_admin_change_password(
    req: ChangePasswordRequest,
    request: Request,
    response: Response,
    admin_user: str = Depends(security.require_admin),
) -> dict[str, bool]:
    client_ip = security.get_client_ip(request)
    pwd_bucket = f"admin_pwd_ip:{client_ip}"
    if not security.check_bucket_quota(pwd_bucket, 5, 900):
        raise HTTPException(status_code=429, detail="密码验证失败次数过多，请稍后再试")
    try:
        new_ver = security.update_admin_password(req.old_password, req.new_password)
    except ValueError as exc:
        if str(exc) == "原密码错误":
            security.record_bucket_event(pwd_bucket)
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    security.clear_multi_failures([pwd_bucket])
    if admin_user != "api-token":
        fresh_token = security.create_session_token(admin_user, new_ver)
        response.set_cookie(
            key=security.SESSION_COOKIE_NAME,
            value=fresh_token,
            max_age=security.SESSION_TTL_SECONDS,
            httponly=True,
            samesite="lax",
            secure=COOKIE_SECURE,
            path="/",
        )
    return {"updated": True}


@app.get("/api/admin/token")
def api_get_token_status(_admin: str = Depends(security.require_admin)) -> dict[str, bool]:
    return {"configured": security.has_api_token()}


@app.post("/api/admin/token")
def api_generate_token(_admin: str = Depends(security.require_admin)) -> dict[str, str]:
    return {"token": security.generate_api_token()}


@app.delete("/api/admin/token")
def api_revoke_token(_admin: str = Depends(security.require_admin)) -> dict[str, bool]:
    security.revoke_api_token()
    return {"configured": False}


# ---------- Protected Backstage Routes ----------

@app.get("/api/auth/status")
def auth_status(_admin: str = Depends(security.require_admin)) -> dict[str, bool]:
    return {"logged_in": scraper.has_login_state()}


@app.post("/api/auth/login")
async def auth_login(_admin: str = Depends(security.require_admin)) -> dict[str, Any]:
    return await scraper.open_login_browser()


@app.post("/api/auth/cookie")
async def auth_import_cookie(
    req: CookieImportRequest,
    _admin: str = Depends(security.require_admin),
) -> dict[str, Any]:
    try:
        return await scraper.import_douyin_cookies(req.cookie)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.get("/api/auth/export")
async def auth_export_state(_admin: str = Depends(security.require_admin)) -> Response:
    try:
        state_data = await scraper.export_douyin_auth_state()
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    content = json.dumps(state_data, ensure_ascii=False, indent=2)
    return Response(
        content=content,
        media_type="application/json; charset=utf-8",
        headers={"Content-Disposition": 'attachment; filename="douyin_auth_state.json"'},
    )


@app.post("/api/auth/import")
async def auth_import_state(
    file: UploadFile = File(...),
    _admin: str = Depends(security.require_admin),
) -> dict[str, Any]:
    raw = await file.read()
    if len(raw) > 5 * 1024 * 1024:
        raise HTTPException(status_code=400, detail="登录态文件过大")
    try:
        state_data = json.loads(raw.decode("utf-8"))
        return await scraper.import_douyin_auth_state(state_data)
    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise HTTPException(status_code=400, detail="文件不是有效的 JSON 格式") from exc
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.post("/api/auth/logout")
def auth_logout(_admin: str = Depends(security.require_admin)) -> dict[str, bool]:
    scraper.clear_login_state()
    return {"logged_in": False}


@app.post("/api/scrape/work")
async def api_scrape_work(
    req: ScrapeWorkRequest,
    _admin: str = Depends(security.require_admin),
) -> dict[str, Any]:
    try:
        work_data = await scraper.scrape_work(req.input, min_desc_len=req.min_desc_len)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except Exception as exc:
        raise HTTPException(status_code=500, detail=str(exc)) from exc

    saved_work = db.upsert_work(work_data)
    comment_count = 0
    if req.fetch_comments:
        try:
            raw_comments = await scraper.scrape_work_comments(
                aweme_id=saved_work["aweme_id"],
                aweme_type=saved_work.get("aweme_type", "video"),
                author_id=saved_work.get("author_id", ""),
                author_name=saved_work.get("author_name", ""),
                max_comments=req.max_comments,
                include_replies=True,
            )
            db.replace_work_comments(saved_work["aweme_id"], raw_comments)
            comment_count = db.count_work_comments(saved_work["aweme_id"])
        except Exception:
            comment_count = 0

    article = None
    if req.auto_create_article:
        article = db.create_article(
            title=saved_work["title"],
            author_name=saved_work["author_name"],
            aweme_ids=[saved_work["aweme_id"]],
            cover_path=saved_work["cover_path"],
            clean_tags=req.clean_tags,
            include_images=False,
            auto_paragraph=req.auto_paragraph,
            paragraph_indent=req.paragraph_indent,
        )
    return {"work": saved_work, "article": article, "comment_count": comment_count}


@app.post("/api/scrape/author")
async def api_scrape_author(
    req: ScrapeAuthorRequest,
    _admin: str = Depends(security.require_admin),
) -> dict[str, Any]:
    stats: dict[str, int] = {}
    try:
        works_data = await scraper.scrape_author(
            req.input, max_items=req.max_items, min_desc_len=req.min_desc_len, stats=stats
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except Exception as exc:
        raise HTTPException(status_code=500, detail=str(exc)) from exc

    saved_works = [db.upsert_work(w) for w in works_data]
    return {"works": saved_works, "count": len(saved_works), "skipped": stats.get("skipped", 0)}


@app.get("/api/works")
def api_list_works(
    author_id: str | None = Query(default=None),
    _admin: str = Depends(security.require_admin),
) -> dict[str, Any]:
    return {"works": db.list_works(author_id=author_id)}


@app.patch("/api/works/{aweme_id}")
def api_update_work(
    aweme_id: str,
    req: UpdateWorkRequest,
    _admin: str = Depends(security.require_admin),
) -> dict[str, Any]:
    payload = req.model_dump(exclude_none=True)
    updated = db.update_work(aweme_id, payload)
    if not updated:
        raise HTTPException(status_code=404, detail="作品不存在")
    return {"work": updated}


@app.delete("/api/works/{aweme_id}")
def api_delete_work(
    aweme_id: str,
    _admin: str = Depends(security.require_admin),
) -> dict[str, bool]:
    if not db.delete_work(aweme_id):
        raise HTTPException(status_code=404, detail="作品不存在")
    return {"deleted": True}


@app.post("/api/works/comments/batch-scrape")
async def api_batch_scrape_work_comments(
    req: BatchScrapeCommentsRequest | None = None,
    _admin: str = Depends(security.require_admin),
) -> dict[str, Any]:
    opts = req or BatchScrapeCommentsRequest()
    targets: list[dict[str, Any]] = []
    if opts.aweme_ids:
        seen: set[str] = set()
        for aid in opts.aweme_ids:
            if aid in seen:
                continue
            seen.add(aid)
            w = db.get_work(aid)
            if w:
                targets.append(w)
    else:
        all_works = db.list_works()
        if opts.only_missing:
            targets = [w for w in all_works if int(w.get("comment_count") or 0) == 0]
        else:
            targets = all_works

    if not targets:
        return {"total_works": 0, "succeeded": 0, "total_comments": 0, "results": []}

    raw_map, errors_map = await scraper.scrape_works_comments_batch(
        targets,
        max_comments=opts.max_comments,
        include_replies=opts.include_replies,
    )

    results: list[dict[str, Any]] = []
    succeeded = 0
    total_comments = 0
    for w in targets:
        aid = w["aweme_id"]
        if aid in errors_map:
            results.append(
                {
                    "aweme_id": aid,
                    "title": w.get("title", ""),
                    "count": 0,
                    "top_count": 0,
                    "error": errors_map[aid],
                }
            )
            continue
        raw_comments = raw_map.get(aid, [])
        tree = db.replace_work_comments(aid, raw_comments)
        cnt = db.count_work_comments(aid)
        succeeded += 1
        total_comments += cnt
        results.append(
            {
                "aweme_id": aid,
                "title": w.get("title", ""),
                "count": cnt,
                "top_count": len(tree),
                "error": "",
            }
        )

    return {
        "total_works": len(targets),
        "succeeded": succeeded,
        "total_comments": total_comments,
        "results": results,
    }


@app.get("/api/works/{aweme_id}/comments")
def api_list_work_comments(
    aweme_id: str,
    _admin: str = Depends(security.require_admin),
) -> dict[str, Any]:
    if not db.get_work(aweme_id):
        raise HTTPException(status_code=404, detail="作品不存在")
    tree = db.list_work_comments(aweme_id)
    return {
        "aweme_id": aweme_id,
        "count": db.count_work_comments(aweme_id),
        "top_count": len(tree),
        "comments": tree,
    }


@app.post("/api/works/{aweme_id}/comments/scrape")
async def api_scrape_work_comments(
    aweme_id: str,
    req: ScrapeCommentsRequest | None = None,
    _admin: str = Depends(security.require_admin),
) -> dict[str, Any]:
    work = db.get_work(aweme_id)
    if not work:
        raise HTTPException(status_code=404, detail="作品不存在")
    opts = req or ScrapeCommentsRequest()
    try:
        raw_comments = await scraper.scrape_work_comments(
            aweme_id=aweme_id,
            aweme_type=work.get("aweme_type", "video"),
            author_id=work.get("author_id", ""),
            author_name=work.get("author_name", ""),
            max_comments=opts.max_comments,
            include_replies=opts.include_replies,
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except Exception as exc:
        raise HTTPException(status_code=500, detail=str(exc)) from exc

    tree = db.replace_work_comments(aweme_id, raw_comments)
    return {
        "aweme_id": aweme_id,
        "count": db.count_work_comments(aweme_id),
        "top_count": len(tree),
        "comments": tree,
    }


@app.delete("/api/comments/{cid}")
def api_delete_comment(
    cid: str,
    _admin: str = Depends(security.require_admin),
) -> dict[str, bool]:
    if not re.fullmatch(r"[A-Za-z0-9_-]{1,64}", cid):
        raise HTTPException(status_code=400, detail="无效的评论 ID")
    if not db.delete_comment(cid):
        raise HTTPException(status_code=404, detail="评论不存在")
    return {"deleted": True}


@app.post("/api/articles")
def api_create_article(
    req: CreateArticleRequest,
    _admin: str = Depends(security.require_admin),
) -> dict[str, Any]:
    for aid in req.aweme_ids:
        if not db.get_work(aid):
            raise HTTPException(status_code=404, detail=f"作品 {aid} 不存在")
    article = db.create_article(
        title=req.title,
        subtitle=req.subtitle,
        author_name=req.author_name,
        aweme_ids=req.aweme_ids,
        clean_tags=req.clean_tags,
        include_images=False,
        auto_paragraph=req.auto_paragraph,
        paragraph_indent=req.paragraph_indent,
    )
    return {"article": article}


@app.post("/api/articles/batch-delete")
def api_batch_delete_articles(
    req: BatchDeleteArticlesRequest,
    _admin: str = Depends(security.require_admin),
) -> dict[str, int]:
    deleted = db.batch_delete_articles(req.article_ids)
    return {"deleted_count": deleted}


@app.post("/api/articles/{article_id}/chapters/add")
def api_add_article_chapters(
    article_id: int,
    req: ArticleChaptersAddRequest,
    _admin: str = Depends(security.require_admin),
) -> dict[str, Any]:
    updated = db.add_article_chapters(article_id, req.aweme_ids)
    if not updated:
        raise HTTPException(status_code=404, detail="文章不存在")
    return {"article": _hydrate_article(updated)}


@app.post("/api/articles/{article_id}/chapters/remove")
def api_remove_article_chapters(
    article_id: int,
    req: ArticleChaptersRemoveRequest,
    _admin: str = Depends(security.require_admin),
) -> dict[str, Any]:
    updated = db.remove_article_chapters(article_id, req.chapter_ids)
    if not updated:
        raise HTTPException(status_code=404, detail="文章不存在")
    return {"article": _hydrate_article(updated)}


@app.post("/api/articles/{article_id}/chapters/sort")
def api_sort_article_chapters(
    article_id: int,
    req: ArticleChaptersSortRequest,
    _admin: str = Depends(security.require_admin),
) -> dict[str, Any]:
    updated = db.sort_article_chapters(article_id, req.mode)
    if not updated:
        raise HTTPException(status_code=404, detail="文章不存在")
    return {"article": _hydrate_article(updated)}


@app.patch("/api/articles/{article_id}")
def api_update_article(
    article_id: int,
    req: UpdateArticleRequest,
    _admin: str = Depends(security.require_admin),
) -> dict[str, Any]:
    payload = req.model_dump(exclude_none=True)
    updated = db.update_article(article_id, payload)
    if not updated:
        raise HTTPException(status_code=404, detail="文章不存在")
    return {"article": _hydrate_article(updated)}


@app.delete("/api/articles/{article_id}")
def api_delete_article(
    article_id: int,
    _admin: str = Depends(security.require_admin),
) -> dict[str, bool]:
    if not db.delete_article(article_id):
        raise HTTPException(status_code=404, detail="文章不存在")
    return {"deleted": True}
