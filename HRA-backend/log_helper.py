"""Structured IST timestamped stdout logger with secret sanitization."""

from __future__ import annotations

from datetime import datetime
import re
import sys
from zoneinfo import ZoneInfo

_IST = ZoneInfo("Asia/Kolkata")

_URL_CREDS_RE = re.compile(
    r"\b((?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis|amqps?|https?)://)[^\s\"'<>]+",
    re.IGNORECASE,
)
_BEARER_RE = re.compile(r"\bBearer\s+[A-Za-z0-9._~+/-]+=*", re.IGNORECASE)
_SECRET_ASSIGN_RE = re.compile(
    r"\b([A-Za-z0-9_.-]*(?:password|passwd|pass|token|secret|api[_-]?key|apikey|x-api-key|authorization|cookie|private[_-]?key|database_url|hra_session))\s*([:=])\s*([^\s,;]+)",
    re.IGNORECASE,
)


def sanitize_log_text(value: object, max_len: int = 400) -> str:
    text = str(value if value is not None else "")
    text = text.replace("\r", " ").replace("\n", " ")
    text = _URL_CREDS_RE.sub(r"\1[REDACTED_URL]", text)
    text = _BEARER_RE.sub("Bearer [REDACTED]", text)
    text = _SECRET_ASSIGN_RE.sub(r"\1\2[REDACTED]", text)
    text = re.sub(r"\s+", " ", text).strip()
    if len(text) > max_len:
        return text[: max_len - 3] + "..."
    return text


def _emit(level: str, tag: str, message: object) -> None:
    ts = datetime.now(_IST).strftime("%Y-%m-%d %H:%M:%S IST")
    clean = sanitize_log_text(message)
    print(f"{ts} [{level}] [{tag}] {clean}", file=sys.stdout, flush=True)


def log_info(tag: str, message: object) -> None:
    _emit("INFO", tag, message)


def log_warn(tag: str, message: object) -> None:
    _emit("WARN", tag, message)


def log_error(tag: str, message: object) -> None:
    _emit("ERROR", tag, message)
