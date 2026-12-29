"""Playwright-based Douyin scraper, login manager, and local media downloader."""

import asyncio
import json
import re
import shutil
from pathlib import Path
from typing import Any
from urllib.parse import unquote

import httpx
from playwright.async_api import Response, async_playwright

from app import media
from app.config import (
    BROWSER_PROFILE_DIR,
    COVERS_DIR,
    IMAGES_DIR,
    LOGIN_MARKER_PATH,
)
from app.parser import clean_douyin_text, extract_aweme_id, extract_title, parse_input_target
from app.security import sanitize_aweme_id, validate_douyin_url

_profile_lock = asyncio.Lock()

DEFAULT_UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
    "AppleWebKit/537.36 (KHTML, like Gecko) "
    "Chrome/131.0.0.0 Safari/537.36"
)

MOBILE_UA = (
    "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) "
    "AppleWebKit/605.1.15 (KHTML, like Gecko) "
    "Version/17.0 Mobile/15E148 Safari/604.1"
)


def has_login_state() -> bool:
    """Return True if a persistent browser profile with an active login marker exists."""
    return BROWSER_PROFILE_DIR.is_dir() and LOGIN_MARKER_PATH.is_file()


def clear_login_state() -> None:
    """Remove persistent browser profile and login marker."""
    if LOGIN_MARKER_PATH.is_file():
        LOGIN_MARKER_PATH.unlink()
    if BROWSER_PROFILE_DIR.is_dir():
        shutil.rmtree(BROWSER_PROFILE_DIR, ignore_errors=True)


def _has_session_cookie(cookies: list[dict[str, Any]]) -> bool:
    return any(
        c.get("name") in ("sessionid", "sessionid_ss") and bool(c.get("value"))
        for c in cookies
    )


async def open_login_browser() -> dict[str, Any]:
    """Launch a persistent Chromium window for the user to log in to Douyin via QR code."""
    BROWSER_PROFILE_DIR.mkdir(parents=True, exist_ok=True)
    async with _profile_lock:
        async with async_playwright() as p:
            context = await p.chromium.launch_persistent_context(
                user_data_dir=str(BROWSER_PROFILE_DIR),
                headless=False,
                user_agent=DEFAULT_UA,
                viewport={"width": 1280, "height": 840},
                args=["--disable-blink-features=AutomationControlled"],
            )
            page = context.pages[0] if context.pages else await context.new_page()
            await page.goto("https://www.douyin.com/", wait_until="domcontentloaded")

            closed = False

            def _on_close() -> None:
                nonlocal closed
                closed = True

            page.on("close", _on_close)
            context.on("close", _on_close)

            # Check immediately in case persistent profile is already logged in
            for _ in range(120):
                if closed:
                    break
                try:
                    cookies = await context.cookies("https://www.douyin.com")
                    if _has_session_cookie(cookies):
                        await asyncio.sleep(2.0)
                        LOGIN_MARKER_PATH.write_text("ok", encoding="utf-8")
                        break
                except Exception:
                    break
                await asyncio.sleep(1.5)

            try:
                if not closed:
                    await context.close()
            except Exception:
                pass

    return {"logged_in": has_login_state()}


async def import_douyin_cookies(cookie_header: str) -> dict[str, Any]:
    """Import a raw Cookie header string into the persistent browser profile (for headless servers)."""
    raw = (cookie_header or "").strip()
    if raw.lower().startswith("cookie:"):
        raw = raw[7:].strip()
    cookies_to_add: list[dict[str, Any]] = []
    for part in raw.split(";"):
        if "=" not in part:
            continue
        name, val = part.split("=", 1)
        name = name.strip()
        val = val.strip()
        if name and val:
            cookies_to_add.append(
                {
                    "name": name,
                    "value": val,
                    "domain": ".douyin.com",
                    "path": "/",
                    "secure": True,
                }
            )
    if not cookies_to_add:
        raise ValueError("未解析到有效的 Cookie 键值对")
    if not _has_session_cookie(cookies_to_add):
        raise ValueError("Cookie 中缺少 sessionid / sessionid_ss，请确认已登录抖音网页版后再复制")

    BROWSER_PROFILE_DIR.mkdir(parents=True, exist_ok=True)
    async with _profile_lock:
        async with async_playwright() as p:
            context = await p.chromium.launch_persistent_context(
                user_data_dir=str(BROWSER_PROFILE_DIR),
                headless=True,
                user_agent=DEFAULT_UA,
                args=["--disable-blink-features=AutomationControlled"],
            )
            await context.add_cookies(cookies_to_add)
            await context.close()
    LOGIN_MARKER_PATH.write_text("ok", encoding="utf-8")
    return {"logged_in": True}


async def export_douyin_auth_state() -> dict[str, Any]:
    """Export cookies and localStorage from the persistent browser profile as JSON."""
    if not has_login_state():
        raise ValueError("当前尚未登录抖音，请先扫码登录")
    async with _profile_lock:
        async with async_playwright() as p:
            context = await p.chromium.launch_persistent_context(
                user_data_dir=str(BROWSER_PROFILE_DIR),
                headless=True,
                user_agent=DEFAULT_UA,
                args=["--disable-blink-features=AutomationControlled"],
            )
            state = await context.storage_state()
            await context.close()
    if not _has_session_cookie(state.get("cookies") or []):
        if LOGIN_MARKER_PATH.is_file():
            LOGIN_MARKER_PATH.unlink()
        raise ValueError("当前登录态已失效，请重新扫码登录")
    return state


async def import_douyin_auth_state(state_data: dict[str, Any]) -> dict[str, Any]:
    """Import an exported storage_state JSON into the persistent browser profile."""
    cookies = state_data.get("cookies")
    if not isinstance(cookies, list) or not cookies:
        raise ValueError("无效的登录态文件：缺少 cookies")
    if not _has_session_cookie(cookies):
        raise ValueError("登录态文件中缺少 sessionid，请重新从已登录环境导出")

    allowed_keys = {"name", "value", "domain", "path", "expires", "httpOnly", "secure", "sameSite"}
    clean_cookies = [{k: v for k, v in c.items() if k in allowed_keys} for c in cookies]

    BROWSER_PROFILE_DIR.mkdir(parents=True, exist_ok=True)
    async with _profile_lock:
        async with async_playwright() as p:
            context = await p.chromium.launch_persistent_context(
                user_data_dir=str(BROWSER_PROFILE_DIR),
                headless=True,
                user_agent=DEFAULT_UA,
                args=["--disable-blink-features=AutomationControlled"],
            )
            await context.add_cookies(clean_cookies)
            # Restore douyin.com localStorage entries if present (best-effort, fast)
            for origin in state_data.get("origins") or []:
                if "douyin.com" in (origin.get("origin") or "") and origin.get("localStorage"):
                    try:
                        page = context.pages[0] if context.pages else await context.new_page()
                        await page.goto(origin["origin"], wait_until="commit", timeout=8000)
                        await page.evaluate(
                            "(items) => { for (const it of items) localStorage.setItem(it.name, it.value); }",
                            origin["localStorage"],
                        )
                    except Exception:
                        pass
                    break
            await context.close()
    LOGIN_MARKER_PATH.write_text("ok", encoding="utf-8")
    return {"logged_in": True}


async def resolve_short_url(url: str) -> str:
    """Resolve v.douyin.com short links to the full douyin.com URL."""
    validate_douyin_url(url)
    if "v.douyin.com" not in url:
        return url
    async with httpx.AsyncClient(
        follow_redirects=True,
        timeout=15.0,
        headers={"User-Agent": DEFAULT_UA},
        trust_env=False,
    ) as client:
        resp = await client.get(url)
        final_url = str(resp.url)
        validate_douyin_url(final_url)
        return final_url


def _pick_first_url(url_obj: dict[str, Any] | None) -> str:
    if not isinstance(url_obj, dict):
        return ""
    urls = url_obj.get("url_list") or []
    for u in urls:
        if isinstance(u, str) and u.startswith("http"):
            return u
    return ""


def _parse_aweme_dict(aweme: dict[str, Any], source_url: str = "") -> dict[str, Any]:
    """Normalize a raw Douyin aweme JSON object into our internal work dictionary."""
    aweme_id = str(aweme.get("aweme_id") or "")
    raw_desc = (aweme.get("desc") or "").strip()
    images_raw = aweme.get("images") or []
    is_note = bool(images_raw) or aweme.get("aweme_type") in (68, 150)

    author = aweme.get("author") or {}
    author_id = str(author.get("sec_uid") or "")
    author_name = str(author.get("nickname") or "")
    author_avatar = _pick_first_url(author.get("avatar_thumb"))

    video = aweme.get("video") or {}
    cover_url = (
        _pick_first_url(video.get("origin_cover"))
        or _pick_first_url(video.get("cover"))
        or (_pick_first_url(images_raw[0]) if images_raw else "")
    )

    image_urls: list[str] = []
    for img in images_raw:
        u = _pick_first_url(img)
        if u:
            image_urls.append(u)

    music = aweme.get("music") or {}
    music_title = str(music.get("title") or "")
    music_author = str(music.get("author") or "")
    play_addr = video.get("play_addr") or {}
    play_addr_uri = str(play_addr.get("uri") or "")
    music_url = _pick_first_url(music.get("play_url"))
    if not music_url:
        if play_addr_uri.startswith("http"):
            music_url = play_addr_uri
        else:
            music_url = _pick_first_url(play_addr)

    return {
        "aweme_id": aweme_id,
        "aweme_type": "note" if is_note else "video",
        "source_url": source_url or f"https://www.douyin.com/{'note' if is_note else 'video'}/{aweme_id}",
        "author_id": author_id,
        "author_name": author_name,
        "author_avatar": author_avatar,
        "raw_desc": raw_desc,
        "title": extract_title(raw_desc, fallback=f"作品 {aweme_id}"),
        "cover_url": cover_url,
        "image_urls": image_urls,
        "music_title": music_title,
        "music_author": music_author,
        "music_url": music_url,
        "create_time": int(aweme.get("create_time") or 0),
    }


def _find_aweme_in_nested(obj: Any, target_id: str = "") -> dict[str, Any] | None:
    """Recursively search SSR JSON payloads for an aweme_detail-like object."""
    if isinstance(obj, dict):
        if "aweme_id" in obj and ("desc" in obj or "video" in obj or "images" in obj):
            if not target_id or str(obj.get("aweme_id")) == target_id:
                return obj
        for v in obj.values():
            found = _find_aweme_in_nested(v, target_id)
            if found:
                return found
    elif isinstance(obj, list):
        for item in obj:
            found = _find_aweme_in_nested(item, target_id)
            if found:
                return found
    return None


async def _download_bytes(client: httpx.AsyncClient, url: str) -> bytes | None:
    """Download a remote media URL and return its bytes if valid."""
    if not url:
        return None
    try:
        resp = await client.get(url, follow_redirects=True)
        if resp.status_code == 200 and len(resp.content) > 256:
            return resp.content
    except Exception:
        return None
    return None


async def _download_file(client: httpx.AsyncClient, url: str, dest: Path) -> bool:
    """Download a remote media URL to a local path with Douyin headers."""
    data = await _download_bytes(client, url)
    if data:
        dest.write_bytes(data)
        return True
    return False


async def download_work_media(work: dict[str, Any]) -> dict[str, Any]:
    """Download cover, note images, and background music locally."""
    aweme_id = sanitize_aweme_id(work["aweme_id"])
    headers = {
        "User-Agent": DEFAULT_UA,
        "Referer": "https://www.douyin.com/",
    }
    cover_path = ""
    music_path = ""
    local_images: list[str] = []

    async with httpx.AsyncClient(timeout=25.0, headers=headers, trust_env=False) as client:
        if work.get("cover_url"):
            dest = COVERS_DIR / f"{aweme_id}.jpg"
            if dest.is_file() and dest.stat().st_size > 256:
                cover_path = f"/media/covers/{aweme_id}.jpg"
            elif await _download_file(client, work["cover_url"], dest):
                cover_path = f"/media/covers/{aweme_id}.jpg"

        if work.get("music_url"):
            url_lower = work["music_url"].lower()
            if ".m4a" in url_lower:
                ext = ".m4a"
            elif ".mp3" in url_lower or "ies-music" in url_lower:
                ext = ".mp3"
            else:
                ext = ".mp4"
            raw_audio = await _download_bytes(client, work["music_url"])
            if raw_audio:
                music_path = await asyncio.to_thread(media.store_audio_bytes, raw_audio, ext)

        for idx, img_url in enumerate(work.get("image_urls") or []):
            dest = IMAGES_DIR / f"{aweme_id}_{idx}.jpg"
            if await _download_file(client, img_url, dest):
                local_images.append(f"/media/images/{aweme_id}_{idx}.jpg")

    work["cover_path"] = cover_path
    work["music_path"] = music_path
    work["images"] = local_images
    return work


async def _scrape_via_iesdouyin(aweme_id: str, is_note: bool) -> dict[str, Any] | None:
    """Try fetching work metadata from mobile share page window._ROUTER_DATA (no login required)."""
    if not aweme_id:
        return None
    kind = "note" if is_note else "video"
    share_url = f"https://www.iesdouyin.com/share/{kind}/{aweme_id}/"
    async with async_playwright() as p:
        browser = await p.chromium.launch(
            headless=True,
            args=["--disable-blink-features=AutomationControlled"],
        )
        context = await browser.new_context(user_agent=MOBILE_UA)
        page = await context.new_page()
        try:
            await page.goto(share_url, wait_until="domcontentloaded", timeout=20000)
            rd = await page.evaluate(
                "() => window._ROUTER_DATA ? JSON.stringify(window._ROUTER_DATA) : ''"
            )
            if rd:
                return _find_aweme_in_nested(json.loads(rd), aweme_id)
        except Exception:
            return None
        finally:
            await browser.close()
    return None


def _effective_desc_len(raw_desc: str) -> int:
    """Return length of description text after stripping hashtags/mentions and whitespace."""
    return len(clean_douyin_text(raw_desc, clean_tags=True, auto_paragraph=False).strip())


async def scrape_work(raw_input: str, min_desc_len: int = 1) -> dict[str, Any]:
    """Scrape a single Douyin work (video or note) from a share text, short URL, or web URL."""
    parsed = parse_input_target(raw_input)
    if parsed["kind"] != "work_url":
        raise ValueError("未能识别有效的抖音作品链接，请检查输入。")

    resolved_url = await resolve_short_url(parsed["url"])
    aweme_id = extract_aweme_id(resolved_url)
    is_note = "/note/" in resolved_url
    target_url = (
        f"https://www.douyin.com/note/{aweme_id}"
        if is_note and aweme_id
        else (f"https://www.douyin.com/video/{aweme_id}" if aweme_id else resolved_url)
    )

    captured_aweme = await _scrape_via_iesdouyin(aweme_id, is_note=is_note)
    if not captured_aweme and aweme_id:
        captured_aweme = await _scrape_via_iesdouyin(aweme_id, is_note=not is_note)

    if not captured_aweme:
        BROWSER_PROFILE_DIR.mkdir(parents=True, exist_ok=True)
        async with _profile_lock:
            async with async_playwright() as p:
                context = await p.chromium.launch_persistent_context(
                    user_data_dir=str(BROWSER_PROFILE_DIR),
                    headless=True,
                    user_agent=DEFAULT_UA,
                    viewport={"width": 1280, "height": 840},
                    args=["--disable-blink-features=AutomationControlled"],
                )
                page = context.pages[0] if context.pages else await context.new_page()

                async def _on_response(response: Response) -> None:
                    nonlocal captured_aweme
                    if captured_aweme is not None:
                        return
                    url = response.url
                    if "/aweme/v1/web/aweme/detail/" in url or "/aweme/v1/web/aweme/post/" in url:
                        try:
                            data = await response.json()
                            if isinstance(data, dict):
                                if data.get("aweme_detail"):
                                    captured_aweme = data["aweme_detail"]
                                elif data.get("aweme_list"):
                                    for item in data["aweme_list"]:
                                        if not aweme_id or str(item.get("aweme_id")) == aweme_id:
                                            captured_aweme = item
                                            break
                        except Exception:
                            pass

                page.on("response", _on_response)

                await page.goto(target_url, wait_until="domcontentloaded", timeout=30000)

                for _ in range(20):
                    if captured_aweme is not None:
                        break
                    await asyncio.sleep(0.4)

                if captured_aweme is None:
                    try:
                        ssr_raw = await page.evaluate(
                            """() => {
                                const el = document.getElementById('RENDER_DATA');
                                if (el) return el.textContent;
                                if (window._ROUTER_DATA) return JSON.stringify(window._ROUTER_DATA);
                                return '';
                            }"""
                        )
                        if ssr_raw:
                            decoded = unquote(ssr_raw) if ssr_raw.startswith("%") else ssr_raw
                            ssr_json = json.loads(decoded)
                            captured_aweme = _find_aweme_in_nested(ssr_json, aweme_id)
                    except Exception:
                        pass

                await context.close()

    if not captured_aweme or not captured_aweme.get("aweme_id"):
        raise RuntimeError(
            "未能从抖音页面获取到作品数据。建议先点击右上角「扫码登录抖音」保存登录态后再试。"
        )

    work = _parse_aweme_dict(captured_aweme, source_url=target_url)
    if min_desc_len > 0 and _effective_desc_len(work.get("raw_desc", "")) < min_desc_len:
        raise ValueError(
            f"该作品没有正文简介（或有效字数不足 {min_desc_len} 字），已跳过采集。"
        )
    return await download_work_media(work)


async def scrape_author(
    author_input: str,
    max_items: int = 30,
    min_desc_len: int = 1,
    stats: dict[str, int] | None = None,
) -> list[dict[str, Any]]:
    """Scrape works from a Douyin author profile URL or sec_user_id."""
    parsed = parse_input_target(author_input)
    if parsed["kind"] != "author":
        raise ValueError("请输入有效的抖音作者主页链接或 sec_user_id（以 MS4wLjAB 开头）。")

    sec_user_id = parsed["value"]
    profile_url = f"https://www.douyin.com/user/{sec_user_id}"

    collected: dict[str, dict[str, Any]] = {}
    has_more = True
    session_expired = False

    BROWSER_PROFILE_DIR.mkdir(parents=True, exist_ok=True)
    async with _profile_lock:
        async with async_playwright() as p:
            context = await p.chromium.launch_persistent_context(
                user_data_dir=str(BROWSER_PROFILE_DIR),
                headless=True,
                user_agent=DEFAULT_UA,
                viewport={"width": 1280, "height": 900},
                args=["--disable-blink-features=AutomationControlled"],
            )
            page = context.pages[0] if context.pages else await context.new_page()

            async def _on_response(response: Response) -> None:
                nonlocal has_more
                if "/aweme/v1/web/aweme/post/" in response.url:
                    try:
                        data = await response.json()
                        if isinstance(data, dict):
                            has_more = bool(data.get("has_more", 0))
                            for item in data.get("aweme_list") or []:
                                aid = str(item.get("aweme_id") or "")
                                if aid and aid not in collected:
                                    collected[aid] = _parse_aweme_dict(item)
                    except Exception:
                        pass

            page.on("response", _on_response)
            await page.goto(profile_url, wait_until="domcontentloaded", timeout=30000)

            stagnant_rounds = 0
            prev_count = 0
            max_rounds = max(30, (max_items // 5) + 25)
            for _ in range(max_rounds):
                await asyncio.sleep(1.1)
                valid_so_far = sum(
                    1
                    for w in collected.values()
                    if min_desc_len <= 0 or _effective_desc_len(w.get("raw_desc", "")) >= min_desc_len
                )
                if valid_so_far >= max_items or not has_more:
                    break
                await page.evaluate(
                    """() => {
                        let best = null;
                        let bestDelta = 50;
                        for (const el of document.querySelectorAll('div, main, section')) {
                            const cs = getComputedStyle(el);
                            if (cs.overflowY === 'auto' || cs.overflowY === 'scroll' || cs.overflowY === 'overlay') {
                                const delta = el.scrollHeight - el.clientHeight;
                                if (delta > bestDelta) {
                                    bestDelta = delta;
                                    best = el;
                                }
                            }
                        }
                        if (best) {
                            best.scrollTop = best.scrollHeight;
                            best.dispatchEvent(new Event('scroll', { bubbles: true }));
                        } else {
                            window.scrollTo(0, document.documentElement.scrollHeight || document.body.scrollHeight);
                        }
                    }"""
                )
                if len(collected) == prev_count:
                    stagnant_rounds += 1
                    if stagnant_rounds >= 8:
                        break
                else:
                    stagnant_rounds = 0
                    prev_count = len(collected)

            if not collected:
                try:
                    cookies = await context.cookies("https://www.douyin.com")
                    if not _has_session_cookie(cookies):
                        session_expired = True
                        if LOGIN_MARKER_PATH.is_file():
                            LOGIN_MARKER_PATH.unlink()
                except Exception:
                    pass

            await context.close()

    if session_expired:
        raise RuntimeError("抖音登录态已过期或未登录，请点击右上角「扫码登录抖音」重新登录。")

    if not collected:
        raise RuntimeError(
            "未采集到该作者的作品，可能需要先完成「扫码登录抖音」或检查作者 ID 是否正确。"
        )

    all_works = list(collected.values())
    if min_desc_len > 0:
        valid_works = [
            w for w in all_works if _effective_desc_len(w.get("raw_desc", "")) >= min_desc_len
        ]
        skipped = len(all_works) - len(valid_works)
    else:
        valid_works = all_works
        skipped = 0
    if stats is not None:
        stats["skipped"] = skipped
    works = valid_works[:max_items]
    if not works:
        return []
    # Download media concurrently in small batches
    sem = asyncio.Semaphore(5)

    async def _dl(w: dict[str, Any]) -> dict[str, Any]:
        async with sem:
            return await download_work_media(w)

    return await asyncio.gather(*[_dl(w) for w in works])


def _is_author_comment(
    raw: dict[str, Any], author_sec_uid: str = "", author_name: str = ""
) -> bool:
    user = raw.get("user") or {}
    u_sec = str(user.get("sec_uid") or "")
    if author_sec_uid and u_sec and u_sec == author_sec_uid:
        return True
    for lbl in raw.get("label_list") or []:
        if isinstance(lbl, dict) and (lbl.get("text") == "作者" or lbl.get("type") == 1):
            return True
    if not author_sec_uid and author_name and str(user.get("nickname") or "") == author_name:
        return True
    return False


def _normalize_comment_item(
    raw: dict[str, Any],
    aweme_id: str,
    author_sec_uid: str = "",
    author_name: str = "",
    parent_cid: str = "",
) -> dict[str, Any] | None:
    if not isinstance(raw, dict):
        return None
    cid = str(raw.get("cid") or "").strip()
    text = str(raw.get("text") or "").strip()
    if not cid or not text or not re.fullmatch(r"[A-Za-z0-9_-]{1,64}", cid):
        return None
    user = raw.get("user") or {}
    reply_to_nickname = ""
    if parent_cid:
        reply_to_reply_id = str(raw.get("reply_to_reply_id") or "")
        if reply_to_reply_id and reply_to_reply_id != "0":
            reply_to_nickname = str(raw.get("reply_to_username") or "").strip()

    return {
        "cid": cid,
        "aweme_id": aweme_id,
        "parent_cid": parent_cid,
        "reply_to_nickname": reply_to_nickname,
        "user_nickname": str(user.get("nickname") or "抖音用户").strip(),
        "user_sec_uid": str(user.get("sec_uid") or ""),
        "is_author": _is_author_comment(raw, author_sec_uid, author_name),
        "is_pinned": bool(raw.get("stick_position")),
        "author_digged": bool(raw.get("is_author_digged")),
        "text": text,
        "digg_count": int(raw.get("digg_count") or 0),
        "ip_label": str(raw.get("ip_label") or "").strip(),
        "create_time": int(raw.get("create_time") or 0),
        "reply_total": int(raw.get("reply_comment_total") or 0),
    }


async def _scrape_comments_on_page(
    page: Any,
    safe_id: str,
    aweme_type: str = "video",
    author_id: str = "",
    author_name: str = "",
    max_comments: int = 30,
    include_replies: bool = True,
) -> list[dict[str, Any]]:
    """Intercept Douyin comment APIs for a single work using an existing Playwright page."""
    kind = "note" if aweme_type == "note" else "video"
    target_url = f"https://www.douyin.com/{kind}/{safe_id}"

    top_map: dict[str, dict[str, Any]] = {}
    reply_map: dict[str, dict[str, Any]] = {}
    has_more = True
    received_comment_api = False

    async def _on_response(response: Response) -> None:
        nonlocal has_more, received_comment_api
        url = response.url
        if "/aweme/v1/web/comment/list/reply/" in url:
            try:
                data = await response.json()
                if isinstance(data, dict):
                    for item in data.get("comments") or []:
                        parent_cid = str(item.get("reply_id") or "").strip()
                        if not parent_cid or parent_cid == "0":
                            continue
                        norm = _normalize_comment_item(
                            item, safe_id, author_id, author_name, parent_cid=parent_cid
                        )
                        if norm and norm["cid"] not in reply_map:
                            reply_map[norm["cid"]] = norm
            except Exception:
                pass
        elif "/aweme/v1/web/comment/list/" in url:
            try:
                data = await response.json()
                if isinstance(data, dict):
                    received_comment_api = True
                    has_more = bool(data.get("has_more", 0))
                    for item in data.get("comments") or []:
                        norm = _normalize_comment_item(
                            item, safe_id, author_id, author_name, parent_cid=""
                        )
                        if norm and norm["cid"] not in top_map:
                            top_map[norm["cid"]] = norm
                        parent_cid = norm["cid"] if norm else str(item.get("cid") or "")
                        for r_item in item.get("reply_comment") or []:
                            if parent_cid:
                                r_norm = _normalize_comment_item(
                                    r_item,
                                    safe_id,
                                    author_id,
                                    author_name,
                                    parent_cid=parent_cid,
                                )
                                if r_norm and r_norm["cid"] not in reply_map:
                                    reply_map[r_norm["cid"]] = r_norm
            except Exception:
                pass

    page.on("response", _on_response)
    try:
        try:
            await page.goto(target_url, wait_until="domcontentloaded", timeout=30000)
        except Exception:
            return []

        # Wait briefly for initial comment API
        for _ in range(12):
            if received_comment_api:
                break
            await asyncio.sleep(0.45)

        # On video/note layouts where comments are collapsed behind an icon, click to open
        if not received_comment_api:
            for sel in ('[data-e2e="feed-comment-icon"]', '[data-e2e="comment-tab"]'):
                try:
                    loc = page.locator(sel).first
                    if await loc.is_visible(timeout=800):
                        await loc.click()
                        break
                except Exception:
                    continue
            for _ in range(8):
                if received_comment_api:
                    break
                await asyncio.sleep(0.45)

        # Scroll comment container to load more top-level comments
        stagnant = 0
        prev_count = len(top_map)
        for _ in range(5):
            if len(top_map) >= max_comments or not has_more:
                break
            try:
                await page.evaluate(
                    """() => {
                        const list = document.querySelector('[data-e2e="comment-list"]')
                            || document.querySelector('.comment-mainContent');
                        if (list) {
                            let el = list;
                            while (el && el !== document.body) {
                                if (el.scrollHeight > el.clientHeight + 20) {
                                    el.scrollTop = el.scrollHeight;
                                    return;
                                }
                                el = el.parentElement;
                            }
                        }
                        window.scrollBy(0, 750);
                    }"""
                )
            except Exception:
                pass
            await asyncio.sleep(1.0)
            if len(top_map) == prev_count:
                stagnant += 1
                if stagnant >= 2:
                    break
            else:
                stagnant = 0
                prev_count = len(top_map)

        # Click visible "展开 X 条回复" buttons to pull second-level replies
        if include_replies and top_map:
            for _ in range(8):
                try:
                    clicked = await page.evaluate(
                        """() => {
                            const root = document.querySelector('[data-e2e="comment-list"]') || document.body;
                            const re = /^展开\\d*条?回复$|^展开更多(回复)?$/;
                            const els = Array.from(root.querySelectorAll('button, span, div'));
                            for (const el of els) {
                                if (el.dataset.dybookClicked) continue;
                                if (el.children.length > 1) continue;
                                const txt = (el.textContent || '').replace(/\\s+/g, '');
                                if (re.test(txt)) {
                                    el.dataset.dybookClicked = '1';
                                    el.scrollIntoView({ block: 'center' });
                                    el.click();
                                    return true;
                                }
                            }
                            return false;
                        }"""
                    )
                    if not clicked:
                        break
                    await asyncio.sleep(0.65)
                except Exception:
                    break
    finally:
        page.remove_listener("response", _on_response)

    kept_top = list(top_map.values())[:max_comments]
    kept_cids = {c["cid"] for c in kept_top}
    kept_replies = [r for r in reply_map.values() if r["parent_cid"] in kept_cids]

    flat: list[dict[str, Any]] = []
    for idx, c in enumerate(kept_top):
        c["sort_order"] = idx
        flat.append(c)
    for idx, r in enumerate(kept_replies):
        r["sort_order"] = idx
        flat.append(r)
    return flat


async def scrape_work_comments(
    aweme_id: str,
    aweme_type: str = "video",
    author_id: str = "",
    author_name: str = "",
    max_comments: int = 30,
    include_replies: bool = True,
) -> list[dict[str, Any]]:
    """Scrape top-level hot comments and nested replies by intercepting Douyin web APIs."""
    safe_id = sanitize_aweme_id(aweme_id)
    BROWSER_PROFILE_DIR.mkdir(parents=True, exist_ok=True)
    async with _profile_lock:
        async with async_playwright() as p:
            context = await p.chromium.launch_persistent_context(
                user_data_dir=str(BROWSER_PROFILE_DIR),
                headless=True,
                user_agent=DEFAULT_UA,
                viewport={"width": 1280, "height": 900},
                args=["--disable-blink-features=AutomationControlled"],
            )
            page = context.pages[0] if context.pages else await context.new_page()
            try:
                return await _scrape_comments_on_page(
                    page,
                    safe_id,
                    aweme_type=aweme_type,
                    author_id=author_id,
                    author_name=author_name,
                    max_comments=max_comments,
                    include_replies=include_replies,
                )
            finally:
                await context.close()


async def scrape_works_comments_batch(
    works: list[dict[str, Any]],
    max_comments: int = 30,
    include_replies: bool = True,
    delay_sec: float = 1.5,
) -> tuple[dict[str, list[dict[str, Any]]], dict[str, str]]:
    """Sequentially scrape comments for multiple works reusing one browser context."""
    results: dict[str, list[dict[str, Any]]] = {}
    errors: dict[str, str] = {}
    if not works:
        return results, errors

    BROWSER_PROFILE_DIR.mkdir(parents=True, exist_ok=True)
    async with _profile_lock:
        async with async_playwright() as p:
            context = await p.chromium.launch_persistent_context(
                user_data_dir=str(BROWSER_PROFILE_DIR),
                headless=True,
                user_agent=DEFAULT_UA,
                viewport={"width": 1280, "height": 900},
                args=["--disable-blink-features=AutomationControlled"],
            )
            page = context.pages[0] if context.pages else await context.new_page()
            try:
                for idx, w in enumerate(works):
                    if idx > 0 and delay_sec > 0:
                        await asyncio.sleep(delay_sec)
                    aid = str(w.get("aweme_id") or "")
                    try:
                        safe_id = sanitize_aweme_id(aid)
                        results[aid] = await _scrape_comments_on_page(
                            page,
                            safe_id,
                            aweme_type=w.get("aweme_type", "video"),
                            author_id=w.get("author_id", ""),
                            author_name=w.get("author_name", ""),
                            max_comments=max_comments,
                            include_replies=include_replies,
                        )
                    except Exception as exc:
                        errors[aid] = str(exc)
            finally:
                await context.close()
    return results, errors
