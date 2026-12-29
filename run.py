"""Local server launcher for 抖音简介书."""

import ctypes
import os
import sys

import uvicorn


def _ensure_utf8_console() -> None:
    """Force UTF-8 encoding for Windows console and Python stdio streams."""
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


if __name__ == "__main__":
    from app.config import HOST, PORT

    _ensure_utf8_console()
    uvicorn.run("app.main:app", host=HOST, port=PORT, reload=False)
