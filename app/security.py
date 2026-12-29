"""Admin authentication, anti-brute-force rate limiting, and security helpers."""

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
MAX_LOGIN_ATTEMPTS = 5
ATTEMPT_WINDOW_SECONDS = 600  # 10 minutes
LOCKOUT_SECONDS = 900  # 15 minutes

_ALLOWED_DOUYIN_HOSTS = {
    "douyin.com",
    "www.douyin.com",
    "v.douyin.com",
    "m.douyin.com",
    "iesdouyin.com",
    "www.iesdouyin.com",
}

# In-memory brute-force tracker: key -> {"fails": [timestamps], "locked_until": float}
_login_tracker: dict[str, dict[str, Any]] = defaultdict(lambda: {"fails": [], "locked_until": 0.0})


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
    }
    ADMIN_AUTH_PATH.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")


def _load_admin() -> dict[str, str]:
    ensure_admin_account()
    return json.loads(ADMIN_AUTH_PATH.read_text(encoding="utf-8"))


def verify_admin_credentials(username: str, password: str) -> bool:
    admin = _load_admin()
    user_ok = hmac.compare_digest(username.strip(), admin["username"])
    candidate_hash = _hash_password(password, admin["salt"])
    pass_ok = hmac.compare_digest(candidate_hash, admin["password_hash"])
    return user_ok and pass_ok


def update_admin_password(old_password: str, new_password: str) -> None:
    admin = _load_admin()
    if not verify_admin_credentials(admin["username"], old_password):
        raise ValueError("原密码错误")
    if len(new_password) < 8:
        raise ValueError("新密码长度不能少于 8 位")
    salt = secrets.token_hex(16)
    admin["salt"] = salt
    admin["password_hash"] = _hash_password(new_password, salt)
    ADMIN_AUTH_PATH.write_text(json.dumps(admin, ensure_ascii=False, indent=2), encoding="utf-8")


def get_client_ip(request: Request) -> str:
    forwarded = request.headers.get("x-forwarded-for", "").split(",")[0].strip()
    if forwarded:
        return forwarded
    return request.client.host if request.client else "unknown"


def check_rate_limit(client_ip: str) -> None:
    """Raise 429 if the client IP is currently locked out."""
    now = time.time()
    rec = _login_tracker[client_ip]
    if rec["locked_until"] > now:
        remaining = int(rec["locked_until"] - now)
        raise HTTPException(
            status_code=429,
            detail=f"登录失败次数过多，请在 {remaining} 秒后再试",
        )
    # Prune expired failure timestamps
    rec["fails"] = [ts for ts in rec["fails"] if now - ts <= ATTEMPT_WINDOW_SECONDS]


def record_login_failure(client_ip: str) -> int:
    """Record a failed login attempt and return remaining attempts before lockout."""
    now = time.time()
    rec = _login_tracker[client_ip]
    rec["fails"] = [ts for ts in rec["fails"] if now - ts <= ATTEMPT_WINDOW_SECONDS]
    rec["fails"].append(now)
    if len(rec["fails"]) >= MAX_LOGIN_ATTEMPTS:
        rec["locked_until"] = now + LOCKOUT_SECONDS
        return 0
    return MAX_LOGIN_ATTEMPTS - len(rec["fails"])


def clear_login_failures(client_ip: str) -> None:
    _login_tracker.pop(client_ip, None)


def create_session_token(username: str) -> str:
    exp = int(time.time()) + SESSION_TTL_SECONDS
    payload = f"{username}|{exp}"
    sig = hmac.new(_get_secret_key(), payload.encode("utf-8"), hashlib.sha256).hexdigest()
    return f"{payload}|{sig}"


def verify_session_token(token: str | None) -> str | None:
    if not token or token.count("|") != 2:
        return None
    username, exp_str, sig = token.split("|", 2)
    try:
        exp = int(exp_str)
    except ValueError:
        return None
    if exp < int(time.time()):
        return None
    expected_sig = hmac.new(
        _get_secret_key(), f"{username}|{exp_str}".encode("utf-8"), hashlib.sha256
    ).hexdigest()
    if not hmac.compare_digest(sig, expected_sig):
        return None
    return username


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
    dybook_admin_session: str | None = Cookie(default=None),
    authorization: str | None = Header(default=None),
) -> str:
    """FastAPI dependency enforcing an authenticated admin cookie or Bearer API token."""
    if authorization and authorization.lower().startswith("bearer "):
        bearer = authorization[7:].strip()
        if verify_api_token(bearer):
            return "api-token"
        raise HTTPException(status_code=401, detail="API Token 无效或已吊销")
    username = verify_session_token(dybook_admin_session)
    if not username:
        raise HTTPException(status_code=401, detail="请先登录后台管理系统")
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
