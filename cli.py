"""AI-friendly CLI tool for operating 抖音简介书 (local DB/scraper OR remote HTTP API)."""

import argparse
import asyncio
import ctypes
import json
import os
import sys
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any


def _ensure_utf8_console() -> None:
    os.environ.setdefault("PYTHONIOENCODING", "utf-8")
    if os.name == "nt":
        try:
            ctypes.windll.kernel32.SetConsoleOutputCP(65001)
            ctypes.windll.kernel32.SetConsoleCP(65001)
        except Exception:
            pass
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            try:
                stream.reconfigure(encoding="utf-8", errors="replace")
            except Exception:
                pass


def _print_json(data: Any) -> None:
    print(json.dumps(data, ensure_ascii=False, indent=2))


def _work_summary(w: dict[str, Any]) -> dict[str, Any]:
    return {
        "aweme_id": w["aweme_id"],
        "aweme_type": w.get("aweme_type", "video"),
        "title": w["title"],
        "author_id": w.get("author_id", ""),
        "author_name": w.get("author_name", ""),
        "source_url": w.get("source_url", ""),
        "cover_path": w.get("cover_path", ""),
        "desc_len": len(w.get("raw_desc", "")),
        "create_time": w.get("create_time", 0),
    }


def _remote_request(
    server: str, token: str, method: str, path: str, body: dict[str, Any] | None = None
) -> Any:
    url = server.rstrip("/") + path
    headers: dict[str, str] = {"User-Agent": "dybook-cli/2.0"}
    if token:
        headers["Authorization"] = f"Bearer {token}"
    data = None
    if body is not None:
        data = json.dumps(body, ensure_ascii=False).encode("utf-8")
        headers["Content-Type"] = "application/json"

    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=180) as resp:
            return json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as exc:
        err_body = exc.read().decode("utf-8", errors="replace")
        try:
            detail = json.loads(err_body).get("detail", err_body)
        except Exception:
            detail = err_body
        print(json.dumps({"error": detail, "status": exc.code}, ensure_ascii=False), file=sys.stderr)
        sys.exit(1)


def _run_remote(args: argparse.Namespace) -> None:
    server = args.server
    token = args.token

    if args.group == "auth":
        if args.action == "status":
            _print_json(_remote_request(server, token, "GET", "/api/auth/status"))
        elif args.action == "import-state":
            # Upload JSON via multipart/form-data using stdlib
            boundary = "----DyBookBoundary7MA4YWxkTrZu0gW"
            file_bytes = Path(args.file).read_bytes()
            payload = (
                f"--{boundary}\r\n"
                f'Content-Disposition: form-data; name="file"; filename="douyin_auth_state.json"\r\n'
                f"Content-Type: application/json\r\n\r\n"
            ).encode("utf-8") + file_bytes + f"\r\n--{boundary}--\r\n".encode("utf-8")
            req = urllib.request.Request(
                server.rstrip("/") + "/api/auth/import",
                data=payload,
                headers={
                    "Authorization": f"Bearer {token}",
                    "Content-Type": f"multipart/form-data; boundary={boundary}",
                },
                method="POST",
            )
            with urllib.request.urlopen(req, timeout=60) as resp:
                _print_json(json.loads(resp.read().decode("utf-8")))
        else:
            print("远程模式仅支持 auth status 与 auth import-state", file=sys.stderr)
            sys.exit(1)

    elif args.group == "scrape":
        if args.action == "work":
            res = _remote_request(
                server,
                token,
                "POST",
                "/api/scrape/work",
                {
                    "input": args.target,
                    "auto_create_article": args.publish,
                    "clean_tags": not args.no_clean_tags,
                    "auto_paragraph": not args.no_auto_paragraph,
                    "paragraph_indent": args.indent,
                    "fetch_comments": args.comments,
                    "max_comments": args.max_comments,
                    "min_desc_len": args.min_desc_len,
                },
            )
            out: dict[str, Any] = {"work": _work_summary(res["work"])}
            if args.comments:
                out["comment_count"] = res.get("comment_count", 0)
            if res.get("article"):
                out["article"] = {
                    "id": res["article"]["id"],
                    "title": res["article"]["title"],
                    "url": f"/?article={res['article']['id']}",
                }
            _print_json(out)
        elif args.action == "author":
            res = _remote_request(
                server,
                token,
                "POST",
                "/api/scrape/author",
                {"input": args.target, "max_items": args.max, "min_desc_len": args.min_desc_len},
            )
            works = res.get("works") or []
            out = {
                "author_id": works[0]["author_id"] if works else "",
                "author_name": works[0]["author_name"] if works else "",
                "count": len(works),
                "skipped": res.get("skipped", 0),
                "works": [_work_summary(w) for w in works],
            }
            if args.merge_title and works:
                ordered = sorted(works, key=lambda x: x.get("create_time", 0))
                art = _remote_request(
                    server,
                    token,
                    "POST",
                    "/api/articles",
                    {
                        "title": args.merge_title,
                        "subtitle": f"共 {len(ordered)} 章",
                        "author_name": ordered[0].get("author_name", ""),
                        "aweme_ids": [w["aweme_id"] for w in ordered],
                        "clean_tags": not args.no_clean_tags,
                        "auto_paragraph": not args.no_auto_paragraph,
                        "paragraph_indent": args.indent,
                    },
                )["article"]
                out["merged_article"] = {"id": art["id"], "title": art["title"], "url": f"/?article={art['id']}"}
            elif args.publish_each and works:
                published = []
                for w in works:
                    art = _remote_request(
                        server,
                        token,
                        "POST",
                        "/api/articles",
                        {
                            "title": w["title"],
                            "author_name": w.get("author_name", ""),
                            "aweme_ids": [w["aweme_id"]],
                            "clean_tags": not args.no_clean_tags,
                            "auto_paragraph": not args.no_auto_paragraph,
                            "paragraph_indent": args.indent,
                        },
                    )["article"]
                    published.append({"id": art["id"], "title": art["title"]})
                out["published_articles"] = published
            _print_json(out)

    elif args.group == "works":
        if args.action == "list":
            q = f"?author_id={urllib.parse.quote(args.author_id)}" if args.author_id else ""
            works = _remote_request(server, token, "GET", f"/api/works{q}").get("works", [])
            _print_json({"count": len(works), "works": [_work_summary(w) for w in works]})
        elif args.action == "edit":
            payload: dict[str, Any] = {}
            if args.title is not None:
                payload["title"] = args.title
            if args.author is not None:
                payload["author_name"] = args.author
            if args.desc is not None:
                payload["raw_desc"] = args.desc
            res = _remote_request(server, token, "PATCH", f"/api/works/{args.aweme_id}", payload)
            _print_json({"updated": True, "work": _work_summary(res["work"])})
        elif args.action == "delete":
            _print_json(_remote_request(server, token, "DELETE", f"/api/works/{args.aweme_id}"))
        elif args.action == "comments":
            if len(args.aweme_ids) == 1 and not args.all and not args.only_missing:
                aid = args.aweme_ids[0]
                if args.scrape:
                    res = _remote_request(
                        server,
                        token,
                        "POST",
                        f"/api/works/{aid}/comments/scrape",
                        {"max_comments": args.max, "include_replies": not args.no_replies},
                    )
                else:
                    res = _remote_request(server, token, "GET", f"/api/works/{aid}/comments")
                _print_json(res)
            else:
                if not args.scrape:
                    print(
                        json.dumps({"error": "批量模式请加上 --scrape 参数；查看单作品请传入单个 aweme_id"}, ensure_ascii=False),
                        file=sys.stderr,
                    )
                    sys.exit(1)
                res = _remote_request(
                    server,
                    token,
                    "POST",
                    "/api/works/comments/batch-scrape",
                    {
                        "aweme_ids": args.aweme_ids,
                        "only_missing": args.only_missing,
                        "max_comments": args.max,
                        "include_replies": not args.no_replies,
                    },
                )
                _print_json(res)
        elif args.action == "delete-comment":
            _print_json(_remote_request(server, token, "DELETE", f"/api/comments/{args.cid}"))

    elif args.group == "articles":
        if args.action == "list":
            arts = _remote_request(server, token, "GET", "/api/articles").get("articles", [])
            _print_json({"count": len(arts), "articles": arts})
        elif args.action == "publish":
            res = _remote_request(
                server,
                token,
                "POST",
                "/api/articles",
                {
                    "title": args.title,
                    "subtitle": args.subtitle,
                    "author_name": args.author_name,
                    "aweme_ids": args.aweme_ids,
                    "clean_tags": not args.no_clean_tags,
                    "auto_paragraph": not args.no_auto_paragraph,
                    "paragraph_indent": args.indent,
                },
            )
            art = res["article"]
            _print_json({"article": {"id": art["id"], "title": art["title"], "url": f"/?article={art['id']}"}})
        elif args.action == "delete":
            _print_json(_remote_request(server, token, "DELETE", f"/api/articles/{args.article_id}"))

    elif args.group == "media":
        print(json.dumps({"error": "media optimize-covers 仅支持本地模式"}, ensure_ascii=False), file=sys.stderr)
        sys.exit(1)

    elif args.group == "sync":
        _run_sync(args)


def _sync_request(
    server: str,
    token: str,
    method: str,
    path: str,
    body: bytes | dict[str, Any] | None = None,
    content_type: str = "application/json",
    timeout: int = 120,
    retries: int = 4,
) -> Any:
    import time

    url = server.rstrip("/") + path
    headers: dict[str, str] = {"User-Agent": "dybook-cli/2.0"}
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


def _run_sync(args: argparse.Namespace) -> None:
    from concurrent.futures import ThreadPoolExecutor, as_completed
    from app import db
    from app.config import COVERS_DIR

    server = args.server.rstrip("/")
    token = args.token
    if not server:
        print(json.dumps({"error": "请通过 --server 或 DYBOOK_SERVER 指定目标 Worker 地址"}, ensure_ascii=False), file=sys.stderr)
        sys.exit(1)
    if not token:
        print(json.dumps({"error": "请通过 --token 或 DYBOOK_TOKEN 指定 API Token"}, ensure_ascii=False), file=sys.stderr)
        sys.exit(1)

    db.init_db()
    manifest = _sync_request(server, token, "GET", "/api/sync/manifest")
    remote_works: dict[str, Any] = manifest.get("works") or {}
    remote_articles: dict[str, Any] = manifest.get("articles") or {}
    remote_comment_counts: dict[str, int] = manifest.get("comment_counts") or {}
    remote_covers = set(manifest.get("covers") or [])

    # 1. Load local DB rows
    with db.get_conn() as conn:
        local_works = [dict(r) for r in conn.execute("SELECT * FROM works ORDER BY create_time ASC").fetchall()]
        local_articles = [dict(r) for r in conn.execute("SELECT * FROM articles ORDER BY id ASC").fetchall()]
        local_chapters_by_art: dict[int, list[dict[str, Any]]] = {}
        for r in conn.execute("SELECT * FROM article_chapters ORDER BY article_id ASC, chapter_order ASC, id ASC").fetchall():
            local_chapters_by_art.setdefault(int(r["article_id"]), []).append(dict(r))
        local_comments_by_work: dict[str, list[dict[str, Any]]] = {}
        for r in conn.execute("SELECT * FROM work_comments ORDER BY aweme_id ASC, sort_order ASC").fetchall():
            local_comments_by_work.setdefault(str(r["aweme_id"]), []).append(dict(r))

    # 2. Upload missing covers to R2 concurrently
    cover_files_to_upload: list[Path] = []
    covers_skipped = 0
    if COVERS_DIR.is_dir():
        for f in sorted(COVERS_DIR.iterdir()):
            if not f.is_file():
                continue
            if not args.force and f.name in remote_covers:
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
        _sync_request(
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
    max_workers = max(1, min(16, int(args.workers)))
    if cover_files_to_upload:
        with ThreadPoolExecutor(max_workers=max_workers) as pool:
            futs = [pool.submit(_upload_cover, fp) for fp in cover_files_to_upload]
            for fut in as_completed(futs):
                fut.result()
                covers_uploaded += 1

    # 3. Sync works in batches of 30
    works_to_sync: list[dict[str, Any]] = []
    for w in local_works:
        rem = remote_works.get(str(w["aweme_id"]))
        if (
            args.force
            or not rem
            or rem.get("collected_at") != w.get("collected_at")
            or rem.get("cover_path") != w.get("cover_path")
        ):
            works_to_sync.append(w)

    works_synced = 0
    for i in range(0, len(works_to_sync), 30):
        batch = works_to_sync[i : i + 30]
        _sync_request(server, token, "POST", "/api/sync/works", {"works": batch})
        works_synced += len(batch)

    # 4. Sync articles & chapters
    articles_to_sync: list[dict[str, Any]] = []
    for a in local_articles:
        rem = remote_articles.get(str(a["id"]))
        if args.force or not rem or rem.get("updated_at") != a.get("updated_at"):
            payload = dict(a)
            payload["chapters"] = local_chapters_by_art.get(int(a["id"]), [])
            articles_to_sync.append(payload)

    articles_synced = 0
    if articles_to_sync:
        _sync_request(server, token, "POST", "/api/sync/articles", {"articles": articles_to_sync})
        articles_synced = len(articles_to_sync)

    # 5. Sync comments per work where count differs (or all if --force)
    comments_synced = 0
    comment_work_ids = set(local_comments_by_work.keys()) | set(remote_comment_counts.keys())
    for aid in sorted(comment_work_ids):
        local_list = local_comments_by_work.get(aid, [])
        rem_cnt = int(remote_comment_counts.get(aid, 0))
        if args.force or len(local_list) != rem_cnt:
            _sync_request(
                server,
                token,
                "POST",
                "/api/sync/comments",
                {"aweme_id": aid, "comments": local_list},
            )
            comments_synced += len(local_list)

    _print_json(
        {
            "covers_uploaded": covers_uploaded,
            "covers_skipped": covers_skipped,
            "works_synced": works_synced,
            "articles_synced": articles_synced,
            "comments_synced": comments_synced,
        }
    )


def _run_local(args: argparse.Namespace) -> None:
    if args.group == "sync":
        _run_sync(args)
        return

    from app import db, media, scraper

    db.init_db()

    if args.group == "auth":
        if args.action == "status":
            _print_json({"logged_in": scraper.has_login_state()})
        elif args.action == "login":
            _print_json(asyncio.run(scraper.open_login_browser()))
        elif args.action == "export-state":
            state_data = asyncio.run(scraper.export_douyin_auth_state())
            Path(args.file).write_text(json.dumps(state_data, ensure_ascii=False, indent=2), encoding="utf-8")
            _print_json({"exported": args.file})
        elif args.action == "import-state":
            data = json.loads(Path(args.file).read_text(encoding="utf-8"))
            _print_json(asyncio.run(scraper.import_douyin_auth_state(data)))

    elif args.group == "scrape":
        if args.action == "work":
            work = asyncio.run(scraper.scrape_work(args.target, min_desc_len=args.min_desc_len))
            saved = db.upsert_work(work)
            result: dict[str, Any] = {"work": _work_summary(saved)}
            if args.comments:
                raw_comments = asyncio.run(
                    scraper.scrape_work_comments(
                        aweme_id=saved["aweme_id"],
                        aweme_type=saved.get("aweme_type", "video"),
                        author_id=saved.get("author_id", ""),
                        author_name=saved.get("author_name", ""),
                        max_comments=args.max_comments,
                        include_replies=True,
                    )
                )
                db.replace_work_comments(saved["aweme_id"], raw_comments)
                result["comment_count"] = db.count_work_comments(saved["aweme_id"])
            if args.publish:
                art = db.create_article(
                    title=saved["title"],
                    author_name=saved["author_name"],
                    aweme_ids=[saved["aweme_id"]],
                    cover_path=saved["cover_path"],
                    clean_tags=not args.no_clean_tags,
                    include_images=False,
                    auto_paragraph=not args.no_auto_paragraph,
                    paragraph_indent=args.indent,
                )
                result["article"] = {"id": art["id"], "title": art["title"], "url": f"/?article={art['id']}"}
            _print_json(result)
        elif args.action == "author":
            stats: dict[str, int] = {}
            works = asyncio.run(
                scraper.scrape_author(
                    args.target, max_items=args.max, min_desc_len=args.min_desc_len, stats=stats
                )
            )
            saved = [db.upsert_work(w) for w in works]
            result = {
                "author_id": saved[0]["author_id"] if saved else "",
                "author_name": saved[0]["author_name"] if saved else "",
                "count": len(saved),
                "skipped": stats.get("skipped", 0),
                "works": [_work_summary(w) for w in saved],
            }
            if args.merge_title and saved:
                ordered = sorted(saved, key=lambda x: x.get("create_time", 0))
                art = db.create_article(
                    title=args.merge_title,
                    subtitle=f"共 {len(ordered)} 章",
                    author_name=ordered[0]["author_name"],
                    aweme_ids=[w["aweme_id"] for w in ordered],
                    cover_path=ordered[0]["cover_path"],
                    clean_tags=not args.no_clean_tags,
                    include_images=False,
                    auto_paragraph=not args.no_auto_paragraph,
                    paragraph_indent=args.indent,
                )
                result["merged_article"] = {"id": art["id"], "title": art["title"], "url": f"/?article={art['id']}"}
            elif args.publish_each and saved:
                published = []
                for w in saved:
                    art = db.create_article(
                        title=w["title"],
                        author_name=w["author_name"],
                        aweme_ids=[w["aweme_id"]],
                        cover_path=w["cover_path"],
                        clean_tags=not args.no_clean_tags,
                        include_images=False,
                        auto_paragraph=not args.no_auto_paragraph,
                        paragraph_indent=args.indent,
                    )
                    published.append({"id": art["id"], "title": art["title"]})
                result["published_articles"] = published
            _print_json(result)

    elif args.group == "works":
        if args.action == "list":
            works = db.list_works(author_id=args.author_id)
            _print_json({"count": len(works), "works": [_work_summary(w) for w in works]})
        elif args.action == "edit":
            payload: dict[str, Any] = {}
            if args.title is not None:
                payload["title"] = args.title
            if args.author is not None:
                payload["author_name"] = args.author
            if args.desc is not None:
                payload["raw_desc"] = args.desc
            updated = db.update_work(args.aweme_id, payload)
            _print_json({"updated": bool(updated), "work": _work_summary(updated) if updated else None})
        elif args.action == "delete":
            _print_json({"deleted": db.delete_work(args.aweme_id)})
        elif args.action == "comments":
            if len(args.aweme_ids) == 1 and not args.all and not args.only_missing:
                aid = args.aweme_ids[0]
                work = db.get_work(aid)
                if not work:
                    print(json.dumps({"error": "作品不存在"}, ensure_ascii=False), file=sys.stderr)
                    sys.exit(1)
                if args.scrape:
                    raw_comments = asyncio.run(
                        scraper.scrape_work_comments(
                            aweme_id=aid,
                            aweme_type=work.get("aweme_type", "video"),
                            author_id=work.get("author_id", ""),
                            author_name=work.get("author_name", ""),
                            max_comments=args.max,
                            include_replies=not args.no_replies,
                        )
                    )
                    tree = db.replace_work_comments(aid, raw_comments)
                else:
                    tree = db.list_work_comments(aid)
                _print_json(
                    {
                        "aweme_id": aid,
                        "count": db.count_work_comments(aid),
                        "top_count": len(tree),
                        "comments": tree,
                    }
                )
            else:
                if not args.scrape:
                    print(
                        json.dumps({"error": "批量模式请加上 --scrape 参数；查看单作品请传入单个 aweme_id"}, ensure_ascii=False),
                        file=sys.stderr,
                    )
                    sys.exit(1)
                if args.aweme_ids:
                    targets = [w for aid in dict.fromkeys(args.aweme_ids) if (w := db.get_work(aid))]
                else:
                    all_works = db.list_works()
                    targets = (
                        [w for w in all_works if int(w.get("comment_count") or 0) == 0]
                        if args.only_missing
                        else all_works
                    )
                raw_map, errors_map = asyncio.run(
                    scraper.scrape_works_comments_batch(
                        targets,
                        max_comments=args.max,
                        include_replies=not args.no_replies,
                    )
                )
                results = []
                succeeded = 0
                total_comments = 0
                for w in targets:
                    aid = w["aweme_id"]
                    if aid in errors_map:
                        results.append(
                            {"aweme_id": aid, "title": w.get("title", ""), "count": 0, "top_count": 0, "error": errors_map[aid]}
                        )
                        continue
                    tree = db.replace_work_comments(aid, raw_map.get(aid, []))
                    cnt = db.count_work_comments(aid)
                    succeeded += 1
                    total_comments += cnt
                    results.append(
                        {"aweme_id": aid, "title": w.get("title", ""), "count": cnt, "top_count": len(tree), "error": ""}
                    )
                _print_json(
                    {
                        "total_works": len(targets),
                        "succeeded": succeeded,
                        "total_comments": total_comments,
                        "results": results,
                    }
                )
        elif args.action == "delete-comment":
            _print_json({"deleted": db.delete_comment(args.cid)})

    elif args.group == "articles":
        if args.action == "list":
            arts = db.list_articles()
            _print_json({"count": len(arts), "articles": arts})
        elif args.action == "publish":
            art = db.create_article(
                title=args.title,
                subtitle=args.subtitle,
                author_name=args.author_name,
                aweme_ids=args.aweme_ids,
                clean_tags=not args.no_clean_tags,
                include_images=False,
                auto_paragraph=not args.no_auto_paragraph,
                paragraph_indent=args.indent,
            )
            _print_json({"article": {"id": art["id"], "title": art["title"], "url": f"/?article={art['id']}"}})
        elif args.action == "delete":
            _print_json({"deleted": db.delete_article(args.article_id)})

    elif args.group == "media":
        if args.action == "optimize-covers":
            _print_json(media.migrate_existing_covers_to_webp())


def main() -> None:
    _ensure_utf8_console()

    root = argparse.ArgumentParser(prog="dybook-cli", description="抖音简介书 AI/CLI 操作工具")
    root.add_argument("--server", default=os.getenv("DYBOOK_SERVER", ""), help="远程服务器地址，如 http://10.10.1.5:8000")
    root.add_argument("--token", default=os.getenv("DYBOOK_TOKEN", ""), help="后台生成的 API Token")
    sub = root.add_subparsers(dest="group", required=True)

    auth_p = sub.add_parser("auth", help="抖音登录态管理")
    auth_sub = auth_p.add_subparsers(dest="action", required=True)
    auth_sub.add_parser("status", help="查看当前抖音登录态")
    auth_sub.add_parser("login", help="打开本地浏览器窗口扫码登录抖音")
    auth_exp = auth_sub.add_parser("export-state", help="导出 douyin_auth_state.json")
    auth_exp.add_argument("file", help="导出 JSON 文件路径")
    auth_imp = auth_sub.add_parser("import-state", help="导入 douyin_auth_state.json")
    auth_imp.add_argument("file", help="JSON 文件路径")

    scrape_p = sub.add_parser("scrape", help="采集抖音作品或作者主页")
    scrape_sub = scrape_p.add_subparsers(dest="action", required=True)

    sw = scrape_sub.add_parser("work", help="采集单个作品")
    sw.add_argument("target", help="作品链接或手机分享口令")
    sw.add_argument("--publish", action="store_true", help="采集后直接发布为文章")
    sw.add_argument("--no-clean-tags", action="store_true", help="保留末尾 #标签")
    sw.add_argument("--no-auto-paragraph", action="store_true", help="关闭智能分段")
    sw.add_argument("--indent", action="store_true", help="开启首行缩进")
    sw.add_argument("--comments", action="store_true", help="顺带采集热评与作者互动")
    sw.add_argument("--max-comments", type=int, default=30, help="最大主评论采集条数 (默认 30)")
    sw.add_argument("--min-desc-len", type=int, default=1, help="最小有效简介字数（默认 1，跳过无简介作品；设 0 不过滤）")

    sa = scrape_sub.add_parser("author", help="批量采集作者主页作品")
    sa.add_argument("target", help="作者主页链接或 sec_user_id")
    sa.add_argument("--max", type=int, default=30, help="最大采集条数 (默认 30)")
    sa.add_argument("--min-desc-len", type=int, default=1, help="最小有效简介字数（默认 1，跳过无简介作品；设 0 不过滤）")
    sa.add_argument("--merge-title", default="", help="将采集到的作品按时间正序合并发布为合集")
    sa.add_argument("--publish-each", action="store_true", help="将每个作品分别发布为独立文章")
    sa.add_argument("--no-clean-tags", action="store_true", help="保留末尾 #标签")
    sa.add_argument("--no-auto-paragraph", action="store_true", help="关闭智能分段")
    sa.add_argument("--indent", action="store_true", help="开启首行缩进")

    works_p = sub.add_parser("works", help="素材库管理")
    works_sub = works_p.add_subparsers(dest="action", required=True)
    wl = works_sub.add_parser("list", help="列出已采集素材")
    wl.add_argument("--author-id", default=None, help="按作者 sec_user_id 筛选")
    we = works_sub.add_parser("edit", help="编辑素材")
    we.add_argument("aweme_id", help="作品 ID")
    we.add_argument("--title", default=None, help="新标题")
    we.add_argument("--author", default=None, help="新作者名")
    we.add_argument("--desc", default=None, help="新正文简介")
    wd = works_sub.add_parser("delete", help="删除素材")
    wd.add_argument("aweme_id", help="作品 ID")
    wc = works_sub.add_parser("comments", help="查看或采集作品评论（支持批量）")
    wc.add_argument("aweme_ids", nargs="*", help="一个或多个作品 ID；留空可配合 --all / --only-missing 批量采集")
    wc.add_argument("--scrape", action="store_true", help="从抖音重新采集并更新评论")
    wc.add_argument("--all", action="store_true", help="批量采集所有作品的评论")
    wc.add_argument("--only-missing", action="store_true", help="仅批量补采当前无评论的作品")
    wc.add_argument("--max", type=int, default=30, help="最大主评论条数 (默认 30)")
    wc.add_argument("--no-replies", action="store_true", help="不展开二级子回复")
    wcd = works_sub.add_parser("delete-comment", help="删除单条评论（含其子回复）")
    wcd.add_argument("cid", help="评论 ID")

    art_p = sub.add_parser("articles", help="文章管理与发布")
    art_sub = art_p.add_subparsers(dest="action", required=True)
    art_sub.add_parser("list", help="列出已发布文章")
    ap = art_sub.add_parser("publish", help="从素材库发布文章或合集")
    ap.add_argument("--title", required=True, help="文章/合集标题")
    ap.add_argument("--subtitle", default="", help="副标题")
    ap.add_argument("--author-name", default="", help="作者名")
    ap.add_argument("--aweme-ids", nargs="+", required=True, help="按章节顺序传入 aweme_id 列表")
    ap.add_argument("--no-clean-tags", action="store_true", help="保留末尾 #标签")
    ap.add_argument("--no-auto-paragraph", action="store_true", help="关闭智能分段")
    ap.add_argument("--indent", action="store_true", help="开启首行缩进")
    ad = art_sub.add_parser("delete", help="删除文章")
    ad.add_argument("article_id", type=int, help="文章 ID")

    media_p = sub.add_parser("media", help="媒体优化工具")
    media_sub = media_p.add_subparsers(dest="action", required=True)
    media_sub.add_parser("optimize-covers", help="将历史封面图批量压缩转换为 WebP 并更新数据库")

    sync_p = sub.add_parser("sync", help="将本地数据库与 WebP 封面增量同步到 Cloudflare Worker")
    sync_p.add_argument("--server", dest="sync_server", default=None, help="目标 Cloudflare Worker 地址")
    sync_p.add_argument("--token", dest="sync_token", default=None, help="后台生成的 API Token")
    sync_p.add_argument("--force", action="store_true", help="强制全量覆盖同步")
    sync_p.add_argument("--workers", type=int, default=6, help="封面并发上传线程数 (默认 6)")

    args = root.parse_args()
    if args.group == "sync":
        args.server = args.sync_server or args.server
        args.token = args.sync_token or args.token
        _run_sync(args)
    elif args.server:
        _run_remote(args)
    else:
        _run_local(args)


if __name__ == "__main__":
    main()
