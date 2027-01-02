import asyncio
from collections import deque
from collections.abc import AsyncIterator, Awaitable, Callable
from contextlib import AsyncExitStack, asynccontextmanager
from pathlib import Path

from fastapi import APIRouter, FastAPI, Request, Response
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from fastapi.staticfiles import StaticFiles
from sqlalchemy import text
from starlette.exceptions import HTTPException
from starlette.types import Scope

from lexicona.config import Settings
from lexicona.infrastructure import speech as local_speech
from lexicona.infrastructure.db import Database
from lexicona.infrastructure.password_vault import PasswordVault
from lexicona.infrastructure.provider_limits import ProviderLimits
from lexicona.interfaces.http.deps import Db
from lexicona.interfaces.http.routers import (
    admin,
    admin_training,
    admin_words,
    auth,
    dictionary,
    speech,
    statistics,
    tags,
    training,
    training_offline,
    words,
)


class SpaFiles(StaticFiles):
    async def get_response(self, path: str, scope: Scope) -> Response:
        try:
            response = await super().get_response(path, scope)
        except HTTPException as error:
            # Missing release files must fail cache.addAll during worker installation.
            if (
                error.status_code != 404
                or path.partition("/")[0] in {"api", "assets", "icons", "legacy"}
                or path in {"service-worker.js", "manifest.webmanifest"}
            ):
                raise
            shell = await super().get_response("index.html", scope)
            shell.headers["Cache-Control"] = "no-cache"
            return shell
        response.headers["Cache-Control"] = (
            "public, max-age=31536000, immutable" if path.startswith("assets/") else "no-cache"
        )
        return response


def create_app(settings: Settings | None = None) -> FastAPI:
    settings = settings or Settings()
    password_vault = PasswordVault.from_settings(settings)
    database = Database(settings.database_url)

    @asynccontextmanager
    async def lifespan(_app: FastAPI) -> AsyncIterator[None]:
        async with AsyncExitStack() as cleanup:
            cleanup.push_async_callback(database.dispose)
            cleanup.push_async_callback(asyncio.to_thread, local_speech.close_worker)
            yield

    app = FastAPI(
        title="Lexicona", lifespan=lifespan, docs_url="/api/docs", openapi_url="/api/openapi.json"
    )
    app.state.settings = settings
    app.state.db = database
    app.state.password_vault = password_vault
    app.state.registration_attempts = deque()
    app.state.dictionary_provider_limits = ProviderLimits()

    @app.exception_handler(RequestValidationError)
    async def validation_error(_request: Request, error: RequestValidationError) -> JSONResponse:
        # Validation errors include the submitted input, which may be a password.
        details = [
            {
                "loc": list(item.get("loc", ())),
                "msg": item.get("msg", ""),
                "type": item.get("type", ""),
            }
            for item in error.errors()
        ]
        return JSONResponse(status_code=422, content={"detail": details})

    @app.middleware("http")
    async def no_store(
        request: Request, call_next: Callable[[Request], Awaitable[Response]]
    ) -> Response:
        response = await call_next(request)
        if request.url.path.startswith("/api/"):
            # Private data must not end up in browser or proxy caches.
            response.headers["Cache-Control"] = "no-store"
        return response

    api = APIRouter(prefix="/api")

    @api.get("/health")
    async def health(db: Db) -> dict[str, str]:
        await db.execute(text("SELECT 1"))
        return {"status": "ok"}

    api.include_router(auth.router)
    api.include_router(admin.router)
    api.include_router(admin_training.router)
    api.include_router(admin_words.router)
    api.include_router(words.router)
    api.include_router(dictionary.router)
    api.include_router(tags.router)
    api.include_router(training.router)
    api.include_router(training_offline.router)
    api.include_router(statistics.router)
    api.include_router(speech.router)
    app.include_router(api)

    if settings.static_dir is not None:
        app.mount("/", SpaFiles(directory=Path(settings.static_dir), html=True), name="spa")
    return app
