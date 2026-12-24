"""Short-lived download links for a user's own data (MCP tools can only return text)."""
from __future__ import annotations

import hashlib
import secrets
import time

EXPORT_LINK_TTL = 10 * 60


def _h(s: str) -> str:
    return hashlib.sha256(s.encode()).hexdigest()


def issue(db, user_id: str) -> str:
    db["export_links"].delete_many({"user_id": user_id})  # a new link replaces the old one
    token = secrets.token_urlsafe(32)
    db["export_links"].insert_one({"hash": _h(token), "user_id": user_id, "expires_at": time.time() + EXPORT_LINK_TTL})
    return token


def owner(db, token: str) -> str | None:
    """Reusable until it expires: chat apps and phones often fetch a link once before the user opens it."""
    d = db["export_links"].find_one({"hash": _h(token)})
    return d["user_id"] if d and d["expires_at"] > time.time() else None
