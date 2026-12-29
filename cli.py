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
        "music_title": w.get("music_title", ""),
        "cover_path": w.get("cover_path", ""),
        "music_path": w.get("music_path", ""),
        "desc_len": len(w.get("raw_desc", "")),
        "create_time": w.get("create_time", 0),
    }


def _remote_request(
    server: str, token: str, method: str, path: str, body: dict[str, Any] | None = None
) -> Any:
    url = server.rstrip("/") + path
    headers: dict[str, str] = {}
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
                },
            )
            out: dict[str, Any] = {"work": _work_summary(res["work"])}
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
                {"input": args.target, "max_items": args.max},
            )
            works = res.get("works") or []
            out = {
                "author_id": works[0]["author_id"] if works else "",
                "author_name": works[0]["author_name"] if works else "",
                "count": len(works),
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


def _run_local(args: argparse.Namespace) -> None:
    from app import db, scraper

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
            work = asyncio.run(scraper.scrape_work(args.target))
            saved = db.upsert_work(work)
            result: dict[str, Any] = {"work": _work_summary(saved)}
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
            works = asyncio.run(scraper.scrape_author(args.target, max_items=args.max))
            saved = [db.upsert_work(w) for w in works]
            result = {
                "author_id": saved[0]["author_id"] if saved else "",
                "author_name": saved[0]["author_name"] if saved else "",
                "count": len(saved),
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

    sa = scrape_sub.add_parser("author", help="批量采集作者主页作品")
    sa.add_argument("target", help="作者主页链接或 sec_user_id")
    sa.add_argument("--max", type=int, default=30, help="最大采集条数 (默认 30)")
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

    args = root.parse_args()
    if args.server:
        _run_remote(args)
    else:
        _run_local(args)


if __name__ == "__main__":
    main()
