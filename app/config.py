"""Application paths and runtime configuration."""

import os
from pathlib import Path

BASE_DIR = Path(__file__).resolve().parent.parent
DATA_DIR = BASE_DIR / "data"
MEDIA_DIR = DATA_DIR / "media"
COVERS_DIR = MEDIA_DIR / "covers"
IMAGES_DIR = MEDIA_DIR / "images"
AUTH_DIR = DATA_DIR / "auth"
BROWSER_PROFILE_DIR = AUTH_DIR / "chrome_profile"
LOGIN_MARKER_PATH = AUTH_DIR / "login_ok.flag"
STORAGE_STATE_PATH = AUTH_DIR / "storage_state.json"
ADMIN_AUTH_PATH = AUTH_DIR / "admin.json"
API_TOKEN_PATH = AUTH_DIR / "api_token.json"
CLOUD_SYNC_CONFIG_PATH = AUTH_DIR / "cloud_sync.json"
SECRET_KEY_PATH = AUTH_DIR / "secret.key"
DB_PATH = DATA_DIR / "douyin_book.db"
STATIC_DIR = BASE_DIR / "static"

HOST = os.getenv("APP_HOST", "127.0.0.1")
PORT = int(os.getenv("APP_PORT", "8000"))
COOKIE_SECURE = os.getenv("COOKIE_SECURE", "false").lower() == "true"

for _dir in (DATA_DIR, MEDIA_DIR, COVERS_DIR, IMAGES_DIR, AUTH_DIR, STATIC_DIR):
    _dir.mkdir(parents=True, exist_ok=True)
