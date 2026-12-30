"""Admin authentication, anti-brute-force rate limiting, CSRF, and security helpers."""

import hashlib
import hmac
import json
import os
import secrets
import time
from collections import defaultdict
from typing import Any
from urllib.parse import urlparse

from fastapi import Cookie, Header, HTTPException, Request

from app.config import ADMIN_AUTH_PATH, API_TOKEN_PATH, SECRET_KEY_PATH

SESSION_COOKIE_NAME = "dybook_admin_session"
SESSION_TTL_SECONDS = 60 * 60 * 24 * 7  # 7 days
TIER1_MAX_FAILS = 5
TIER1_WINDOW_SECONDS = 600  # 10 minutes
TIER1_LOCKOUT_SECONDS = 900  # 15 minutes
TIER2_MAX_FAILS = 10
TIER2_WINDOW_SECONDS = 3600  # 1 hour
TIER2_LOCKOUT_SECONDS = 3600  # 1 hour
LOCKOUT_SECONDS = TIER1_LOCKOUT_SECONDS
BEARER_FAIL_LIMIT = 10
BEARER_FAIL_WINDOW = 900

_ALLOWED_DOUYIN_HOSTS = {
    "douyin.com",
    "www.douyin.com",
    "v.douyin.com",
    "m.douyin.com",
    "iesdouyin.com",
    "www.iesdouyin.com",
}

# In-memory brute-force tracker: bucket -> {"fails": [timestamps], "locked_until": float}
_login_tracker: dict[str, dict[str, Any]] = defaultdict(lambda: {"fails": [], "locked_until": 0.0})
# Fixed-window event tracker for quotas / bearer failures / password changes
_quota_tracker: dict[str, list[float]] = defaultdict(list)


def _get_secret_key() -> bytes:
    env_key = os.getenv("APP_SECRET_KEY", "").strip()
    if env_key:
        return env_key.encode("utf-8")
    if SECRET_KEY_PATH.is_file():
        return SECRET_KEY_PATH.read_bytes().strip()
    key = secrets.token_hex(32).encode("utf-8")
    SECRET_KEY_PATH.write_bytes(key)
    return key


def _hash_password(password: str, salt: str) -> str:
    dk = hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), salt.encode("utf-8"), 200_000)
    return dk.hex()


def ensure_admin_account() -> None:
    """Initialize admin credentials from env or default on first run."""
    if ADMIN_AUTH_PATH.is_file():
        return
    username = os.getenv("ADMIN_USERNAME", "admin").strip() or "admin"
    password = os.getenv("ADMIN_PASSWORD", "admin123456").strip() or "admin123456"
    salt = secrets.token_hex(16)
    payload = {
        "username": username,
        "salt": salt,
        "password_hash": _hash_password(password, salt),
        "token_version": 1,
    }
    ADMIN_AUTH_PATH.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")


def _load_admin() -> dict[str, Any]:
    ensure_admin_account()
    data = json.loads(ADMIN_AUTH_PATH.read_text(encoding="utf-8"))
    ver = data.get("token_version", 1)
    try:
        ver_int = int(ver)
        data["token_version"] = ver_int if ver_int >= 1 else 1
    except (TypeError, ValueError):
        data["token_version"] = 1
    return data


def get_admin_token_version() -> int:
    return int(_load_admin().get("token_version", 1))


def verify_admin_credentials(username: str, password: str) -> bool:
    admin = _load_admin()
    user_ok = hmac.compare_digest(username.strip(), str(admin["username"]))
    candidate_hash = _hash_password(password, str(admin["salt"]))
    pass_ok = hmac.compare_digest(candidate_hash, str(admin["password_hash"]))
    return user_ok and pass_ok


def update_admin_password(old_password: str, new_password: str) -> int:
    admin = _load_admin()
    if not verify_admin_credentials(str(admin["username"]), old_password):
        raise ValueError("原密码错误")
    if len(new_password) < 8:
        raise ValueError("新密码长度不能少于 8 位")
    salt = secrets.token_hex(16)
    next_ver = int(admin.get("token_version", 1)) + 1
    admin["salt"] = salt
    admin["password_hash"] = _hash_password(new_password, salt)
    admin["token_version"] = next_ver
    ADMIN_AUTH_PATH.write_text(json.dumps(admin, ensure_ascii=False, indent=2), encoding="utf-8")
    return next_ver


def get_client_ip(request: Request) -> str:
    trust_proxy = os.getenv("TRUST_PROXY", "").strip().lower() in ("1", "true", "yes")
    if trust_proxy:
        forwarded = request.headers.get("x-forwarded-for", "").split(",")[0].strip()
        if forwarded:
            return forwarded
    return request.client.host if request.client else "unknown"


def check_multi_rate_limit(buckets: list[str]) -> None:
    """Raise 429 if any of the given buckets is currently locked out."""
    now = time.time()
    max_remaining = 0
    for bucket in set(b for b in buckets if b):
        rec = _login_tracker[bucket]
        if rec["locked_until"] > now:
            rem = int(rec["locked_until"] - now)
            if rem > max_remaining:
                max_remaining = rem
        rec["fails"] = [ts for ts in rec["fails"] if now - ts <= TIER2_WINDOW_SECONDS]
    if max_remaining > 0:
        raise HTTPException(
            status_code=429,
            detail=f"登录失败次数过多，请在 {max_remaining} 秒后再试",
        )


def record_multi_failure(buckets: list[str]) -> tuple[bool, int]:
    """Record a failed attempt across buckets with tiered lockout (5/10m->15m, 10/1h->1h)."""
    now = time.time()
    max_lockout = 0
    for bucket in set(b for b in buckets if b):
        rec = _login_tracker[bucket]
        fails = [ts for ts in rec["fails"] if now - ts <= TIER2_WINDOW_SECONDS]
        fails.append(now)
        rec["fails"] = fails
        cnt_1h = len(fails)
        cnt_10m = sum(1 for ts in fails if now - ts <= TIER1_WINDOW_SECONDS)
        lock_sec = 0
        if cnt_1h >= TIER2_MAX_FAILS:
            lock_sec = TIER2_LOCKOUT_SECONDS
        elif cnt_10m >= TIER1_MAX_FAILS:
            lock_sec = TIER1_LOCKOUT_SECONDS
        if lock_sec > 0:
            rec["locked_until"] = max(float(rec["locked_until"]), now + lock_sec)
            if lock_sec > max_lockout:
                max_lockout = lock_sec
    return (max_lockout > 0, max_lockout)


def clear_multi_failures(buckets: list[str]) -> None:
    for bucket in set(b for b in buckets if b):
        _login_tracker.pop(bucket, None)
        _quota_tracker.pop(bucket, None)


def check_bucket_quota(bucket: str, max_count: int, window_sec: int) -> bool:
    """Return True if bucket has remaining quota, False if limit reached."""
    now = time.time()
    events = [ts for ts in _quota_tracker[bucket] if now - ts <= window_sec]
    _quota_tracker[bucket] = events
    return len(events) < max_count


def record_bucket_event(bucket: str) -> None:
    _quota_tracker[bucket].append(time.time())


def check_and_record_quota(bucket: str, max_count: int, window_sec: int) -> bool:
    if not check_bucket_quota(bucket, max_count, window_sec):
        return False
    record_bucket_event(bucket)
    return True


def verify_csrf_origin(request: Request, require_same_origin: bool = False) -> None:
    """Verify Origin / Sec-Fetch-Site / Referer for cookie-authenticated mutations."""
    method = request.method.upper()
    if method in ("GET", "HEAD", "OPTIONS"):
        return

    auth_header = request.headers.get("authorization", "")
    has_cookie = bool(request.cookies.get(SESSION_COOKIE_NAME))
    if auth_header.lower().startswith("bearer ") and not has_cookie:
        return

    req_origin = f"{request.url.scheme}://{request.url.netloc}".lower()
    sec_fetch_site = request.headers.get("sec-fetch-site", "").strip().lower()
    if sec_fetch_site and sec_fetch_site not in ("same-origin", "none"):
        raise HTTPException(status_code=403, detail="跨站请求已被拒绝")

    origin = request.headers.get("origin", "").strip().lower()
    if origin:
        if origin != req_origin:
            raise HTTPException(status_code=403, detail="请求来源不合法")
        return

    if require_same_origin and not sec_fetch_site:
        referer = request.headers.get("referer", "").strip().lower()
        if not referer or not referer.startswith(f"{req_origin}/"):
            raise HTTPException(status_code=403, detail="缺少同源校验信息")


def create_session_token(username: str, token_version: int | None = None) -> str:
    ver = int(token_version) if token_version is not None else get_admin_token_version()
    if ver < 1:
        ver = 1
    exp = int(time.time()) + SESSION_TTL_SECONDS
    payload = f"{username}|{ver}|{exp}"
    sig = hmac.new(_get_secret_key(), payload.encode("utf-8"), hashlib.sha256).hexdigest()
    return f"{payload}|{sig}"


def verify_session_token(token: str | None) -> str | None:
    if not token or token.count("|") != 3:
        return None
    username, ver_str, exp_str, sig = token.split("|", 3)
    try:
        ver = int(ver_str)
        exp = int(exp_str)
    except ValueError:
        return None
    if ver < 1 or exp < int(time.time()):
        return None
    expected_sig = hmac.new(
        _get_secret_key(), f"{username}|{ver_str}|{exp_str}".encode("utf-8"), hashlib.sha256
    ).hexdigest()
    if not hmac.compare_digest(sig, expected_sig):
        return None
    admin = _load_admin()
    if not hmac.compare_digest(username, str(admin["username"])):
        return None
    if ver != int(admin.get("token_version", 1)):
        return None
    return str(admin["username"])


def generate_api_token() -> str:
    """Create (or rotate) a bearer API token for remote AI/CLI access."""
    token = "dybook_" + secrets.token_hex(24)
    digest = hashlib.sha256(token.encode("utf-8")).hexdigest()
    API_TOKEN_PATH.write_text(
        json.dumps({"token_hash": digest, "created_at": int(time.time())}, indent=2),
        encoding="utf-8",
    )
    return token


def has_api_token() -> bool:
    return API_TOKEN_PATH.is_file()


def revoke_api_token() -> None:
    if API_TOKEN_PATH.is_file():
        API_TOKEN_PATH.unlink()


def verify_api_token(token: str | None) -> bool:
    if not token or not API_TOKEN_PATH.is_file():
        return False
    try:
        data = json.loads(API_TOKEN_PATH.read_text(encoding="utf-8"))
        expected = data.get("token_hash", "")
        candidate = hashlib.sha256(token.strip().encode("utf-8")).hexdigest()
        return bool(expected) and hmac.compare_digest(candidate, expected)
    except Exception:
        return False


def require_admin(
    request: Request,
    dybook_admin_session: str | None = Cookie(default=None),
    authorization: str | None = Header(default=None),
) -> str:
    """FastAPI dependency enforcing an authenticated admin cookie or Bearer API token."""
    if authorization and authorization.lower().startswith("bearer "):
        client_ip = get_client_ip(request)
        fail_bucket = f"bearer_fail_ip:{client_ip}"
        if not check_bucket_quota(fail_bucket, BEARER_FAIL_LIMIT, BEARER_FAIL_WINDOW):
            raise HTTPException(
                status_code=429,
                detail="API Token 验证失败次数过多，请稍后再试",
            )
        bearer = authorization[7:].strip()
        if verify_api_token(bearer):
            return "api-token"
        record_bucket_event(fail_bucket)
        raise HTTPException(status_code=401, detail="API Token 无效或已吊销")
    username = verify_session_token(dybook_admin_session)
    if not username:
        raise HTTPException(status_code=401, detail="请先登录后台管理系统")
    verify_csrf_origin(request, require_same_origin=True)
    return username


def validate_douyin_url(url: str) -> str:
    """Ensure URLs passed to the scraper only target sanctioned Douyin domains (SSRF guard)."""
    parsed = urlparse(url)
    if parsed.scheme not in ("http", "https"):
        raise ValueError("仅支持 http/https 链接")
    host = (parsed.hostname or "").lower()
    if host not in _ALLOWED_DOUYIN_HOSTS:
        raise ValueError(f"不支持非抖音域名：{host}")
    return url


def sanitize_aweme_id(aweme_id: str) -> str:
    """Ensure aweme_id is strictly numeric to prevent path traversal."""
    cleaned = str(aweme_id or "").strip()
    if not cleaned.isdigit():
        raise ValueError("无效的作品 ID")
    return cleaned
