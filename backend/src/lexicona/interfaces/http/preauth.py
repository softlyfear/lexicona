import hmac
import secrets
import time

from fastapi import HTTPException, Request, Response, status

from lexicona.infrastructure.security import new_token
from lexicona.interfaces.http.deps import CSRF_HEADER, AppSettings

_COOKIE = "lexicona_preauth"
_LIFETIME_SECONDS = 10 * 60
# Pre-auth tokens are invalidated on restart; registration can fetch a fresh one.
_SIGNING_KEY = secrets.token_bytes(32)


def _cookie_name(secure: bool) -> str:
    return f"__Host-{_COOKIE}" if secure else _COOKIE


def _signature(payload: str) -> str:
    return hmac.digest(_SIGNING_KEY, payload.encode("ascii"), "sha256").hex()


def check_origin(request: Request, settings: AppSettings) -> None:
    origin = request.headers.get("origin")
    # Caddy preserves Host but may not be a trusted proxy from uvicorn's
    # perspective. Secure cookies indicate the public HTTPS scheme in that case.
    scheme = "https" if settings.cookie_secure else request.url.scheme
    expected = f"{scheme}://{request.url.netloc}"
    if request.headers.get("sec-fetch-site") not in {None, "none", "same-origin"} or (
        origin is not None and origin.lower() != expected.lower()
    ):
        raise HTTPException(status.HTTP_403_FORBIDDEN, "csrf_failed")


def issue_token(response: Response, settings: AppSettings) -> str:
    payload = f"{int(time.time()) + _LIFETIME_SECONDS}.{new_token()}"
    token = f"{payload}.{_signature(payload)}"
    response.set_cookie(
        _cookie_name(settings.cookie_secure),
        token,
        path="/",
        max_age=_LIFETIME_SECONDS,
        httponly=True,
        secure=settings.cookie_secure,
        samesite="strict",
    )
    return token


async def require_registration_csrf(request: Request, settings: AppSettings) -> None:
    check_origin(request, settings)
    cookie = request.cookies.get(_cookie_name(settings.cookie_secure), "")
    token = request.headers.get(CSRF_HEADER, "")
    if not 1 <= len(cookie) <= 128 or not cookie.isascii() or not token.isascii():
        raise HTTPException(status.HTTP_403_FORBIDDEN, "csrf_failed")
    payload, _, signature = cookie.rpartition(".")
    expires, _, _nonce = payload.partition(".")
    if not (
        secrets.compare_digest(cookie, token)
        and expires.isdecimal()
        and int(expires) > time.time()
        and secrets.compare_digest(signature, _signature(payload))
    ):
        raise HTTPException(status.HTTP_403_FORBIDDEN, "csrf_failed")
    content_type = request.headers.get("content-type", "").partition(";")[0].strip().lower()
    if content_type != "application/json":
        raise HTTPException(status.HTTP_415_UNSUPPORTED_MEDIA_TYPE, "json_required")


def clear_token(response: Response, settings: AppSettings) -> None:
    response.delete_cookie(
        _cookie_name(settings.cookie_secure),
        path="/",
        httponly=True,
        secure=settings.cookie_secure,
        samesite="strict",
    )
