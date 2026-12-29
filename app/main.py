"""FastAPI application entrypoint with separated public reader and protected admin routes."""

import json
import re
from typing import Any
from urllib.parse import quote

from fastapi import Depends, FastAPI, File, HTTPException, Query, Request, Response, UploadFile
from fastapi.responses import FileResponse, PlainTextResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

from app import db, parser, scraper, security
from app.config import COOKIE_SECURE, MEDIA_DIR, STATIC_DIR

app = FastAPI(title="抖音简介书", version="2.0.0", docs_url=None, redoc_url=None)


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
        "media-src 'self' data:; "
        "style-src 'self' 'unsafe-inline'; "
        "script-src 'self' 'unsafe-inline';"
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

@app.get("/")
def frontstage_index() -> FileResponse:
    return FileResponse(STATIC_DIR / "index.html")


@app.get("/api/articles")
def api_list_articles() -> dict[str, Any]:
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

        has_music = any(bool(ch.get("music_path")) for ch in chs)
        music_title = next(
            (ch.get("music_title", "").strip() for ch in chs if ch.get("music_path") and (ch.get("music_title") or "").strip()),
            "",
        ) or next(
            ((ch.get("music_title") or "").strip() for ch in chs if (ch.get("music_title") or "").strip()),
            "",
        )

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
        a["music_title"] = music_title
        a["has_music"] = has_music

    return {"articles": articles}


@app.get("/api/articles/{article_id}")
def api_get_article(article_id: int) -> dict[str, Any]:
    article = db.get_article(article_id)
    if not article:
        raise HTTPException(status_code=404, detail="文章不存在")
    return {"article": _hydrate_article(article)}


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


@app.get("/api/admin/session")
def api_admin_session(username: str = Depends(security.require_admin)) -> dict[str, Any]:
    return {"authenticated": True, "username": username}


@app.post("/api/admin/login")
def api_admin_login(req: AdminLoginRequest, request: Request, response: Response) -> dict[str, Any]:
    client_ip = security.get_client_ip(request)
    security.check_rate_limit(client_ip)

    if not security.verify_admin_credentials(req.username, req.password):
        remaining = security.record_login_failure(client_ip)
        if remaining == 0:
            raise HTTPException(
                status_code=429,
                detail=f"登录失败次数过多，账户已被锁定 {security.LOCKOUT_SECONDS // 60} 分钟",
            )
        raise HTTPException(
            status_code=401,
            detail=f"用户名或密码错误（还剩 {remaining} 次尝试机会）",
        )

    security.clear_login_failures(client_ip)
    token = security.create_session_token(req.username.strip())
    response.set_cookie(
        key=security.SESSION_COOKIE_NAME,
        value=token,
        max_age=security.SESSION_TTL_SECONDS,
        httponly=True,
        samesite="lax",
        secure=COOKIE_SECURE,
        path="/",
    )
    return {"authenticated": True, "username": req.username.strip()}


@app.post("/api/admin/logout")
def api_admin_logout(response: Response) -> dict[str, bool]:
    response.delete_cookie(key=security.SESSION_COOKIE_NAME, path="/")
    return {"authenticated": False}


@app.post("/api/admin/password")
def api_admin_change_password(
    req: ChangePasswordRequest,
    _admin: str = Depends(security.require_admin),
) -> dict[str, bool]:
    try:
        security.update_admin_password(req.old_password, req.new_password)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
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
