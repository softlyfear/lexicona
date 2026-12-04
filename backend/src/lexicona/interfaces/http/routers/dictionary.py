import asyncio
import sqlite3
from collections.abc import Callable
from dataclasses import dataclass
from typing import Annotated, Any, Literal

from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import BaseModel, Field, SecretStr, StringConstraints

from lexicona.application.accounts import ai_translation_enabled
from lexicona.infrastructure import dictionary, translation
from lexicona.infrastructure.provider_limits import ProviderBusy, ProviderLimits
from lexicona.interfaces.http.deps import AppSettings, CurrentAuth, Db, current_auth

router = APIRouter(prefix="/dictionary", tags=["dictionary"])
REQUEST_BUDGET_SECONDS = 65


@dataclass(frozen=True)
class ProviderCalls:
    limits: ProviderLimits
    owner_id: str
    deadline: float

    async def call[T](self, work: Callable[[], T]) -> T:
        return await self.limits.call(self.owner_id, self.deadline, work)


async def _deadline() -> float:
    return asyncio.get_running_loop().time() + REQUEST_BUDGET_SECONDS


async def _provider_calls(
    request: Request,
    deadline: Annotated[float, Depends(_deadline)],
    auth: CurrentAuth,
) -> ProviderCalls:
    return ProviderCalls(request.app.state.dictionary_provider_limits, auth.user.id, deadline)


Calls = Annotated[ProviderCalls, Depends(_provider_calls)]


def _key(value: SecretStr | None) -> str:
    return value.get_secret_value() if value is not None else ""


async def _required_provider[T](calls: ProviderCalls, resource: str, work: Callable[[], T]) -> T:
    try:
        return await calls.call(work)
    except ProviderBusy as error:
        raise HTTPException(
            429, "provider_rate_limited", headers={"Retry-After": str(error.retry_after)}
        ) from None
    except TimeoutError, translation.TranslationTimeout:
        raise HTTPException(504, f"{resource}_timeout") from None
    except translation.TranslationError:
        raise HTTPException(503, f"{resource}_unavailable") from None


class LookupIn(BaseModel):
    headword: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=200)]


class PronunciationIn(LookupIn):
    dialect: translation.Dialect = "US"


class ExampleIn(LookupIn):
    previous_examples: list[
        Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=2000)]
    ] = Field(default_factory=list, max_length=20)


class TranslationsOut(BaseModel):
    provider: Literal["openrouter"] = "openrouter"
    translations: list[Annotated[str, StringConstraints(min_length=1, max_length=200)]] = Field(
        min_length=1, max_length=5
    )


def _machine_payload(machine: translation.MachineTranslation | None) -> dict[str, Any] | None:
    if machine is None:
        return None
    return {
        "provider": machine.provider,
        "text": machine.text,
        "alternatives": list(machine.alternatives),
        "transcription": machine.transcription,
    }


async def _generated_transcription(
    calls: ProviderCalls, settings: AppSettings, body: PronunciationIn
) -> str | None:
    if (
        not _key(settings.openrouter_api_key)
        or calls.deadline - asyncio.get_running_loop().time() < 1
    ):
        return None
    try:
        return await calls.call(
            lambda: translation.transcribe(settings, body.headword, body.dialect)
        )
    except ProviderBusy, TimeoutError, translation.TranslationError:
        return None


async def _lookup_local(
    body: PronunciationIn, settings: AppSettings, calls: ProviderCalls
) -> dict[str, Any] | None:
    try:
        async with asyncio.timeout_at(calls.deadline):
            return await asyncio.to_thread(
                dictionary.lookup, settings.dictionary_path, body.headword
            )
    except TimeoutError:
        raise HTTPException(504, "dictionary_timeout") from None
    except sqlite3.OperationalError:
        try:
            settings.dictionary_path.lstat()
        except FileNotFoundError:
            # The optional local index is not installed; the machine provider is the hint.
            return None
        except OSError:
            raise HTTPException(503, "dictionary_unavailable") from None
        else:
            raise HTTPException(503, "dictionary_unavailable") from None
    except OSError, sqlite3.Error, ValueError, TypeError, KeyError:
        # A present but broken index must not look like a normal miss: that would
        # hide a broken deployment and silently spend paid provider calls.
        raise HTTPException(503, "dictionary_unavailable") from None


async def _machine_translation(
    body: PronunciationIn, request: Request, settings: AppSettings, calls: ProviderCalls, db: Db
) -> translation.MachineTranslation | None:
    deepl_error: HTTPException | None = None
    if settings.translation_provider == "deepl" and (key := _key(settings.deepl_api_key)):
        try:
            return await _required_provider(
                calls, "dictionary", lambda: translation.translate_deepl(key, body.headword)
            )
        except HTTPException as error:
            if error.status_code == 429:
                raise
            deepl_error = error
    if openrouter_key := _key(settings.openrouter_api_key):
        try:
            # A grant can change while waiting for the local index or DeepL.
            async with asyncio.timeout_at(calls.deadline):
                auth = await current_auth(request, db)
                granted = await ai_translation_enabled(db, auth.user.id)
        except TimeoutError:
            raise HTTPException(504, "dictionary_timeout") from None
        if granted:
            return await _required_provider(
                calls,
                "dictionary",
                lambda: translation.translate_openrouter(
                    openrouter_key, settings.openrouter_model, body.headword, body.dialect
                ),
            )
    if deepl_error is not None:
        raise deepl_error
    return None


@router.post("/lookup")
async def lookup(
    body: PronunciationIn, request: Request, settings: AppSettings, calls: Calls, db: Db
) -> dict[str, Any]:
    # Do not keep the preflight connection checked out while providers run.
    await db.rollback()
    result = await _lookup_local(body, settings, calls)
    if result is not None and result["matches"]:
        generated = None
        if not any(match["transcriptions"] for match in result["matches"]):
            generated = await _generated_transcription(calls, settings, body)
        return {**result, "machine_translation": None, "machine_transcription": generated}
    machine = await _machine_translation(body, request, settings, calls, db)
    if result is None and machine is None:
        raise HTTPException(503, "dictionary_unavailable")
    if machine is not None and not machine.transcription:
        generated = await _generated_transcription(calls, settings, body)
        if generated:
            machine = translation.MachineTranslation(
                machine.provider, machine.text, machine.alternatives, generated
            )
    return {
        **(result or {"source": dictionary.SOURCE, "matches": [], "spelling_suggestions": []}),
        "machine_translation": _machine_payload(machine),
        "machine_transcription": None,
    }


@router.post("/example")
async def example(body: ExampleIn, settings: AppSettings, calls: Calls) -> dict[str, str]:
    if not _key(settings.openrouter_api_key):
        raise HTTPException(503, "examples_unavailable")
    generated = await _required_provider(
        calls,
        "examples",
        lambda: translation.generate_example(settings, body.headword, body.previous_examples),
    )
    if generated is None:
        raise HTTPException(503, "examples_unavailable")
    example_en, example_ru = generated
    return {"example_en": example_en, "example_ru": example_ru}


@router.post("/transcription")
async def transcription(
    body: PronunciationIn, settings: AppSettings, calls: Calls
) -> dict[str, str]:
    if not _key(settings.openrouter_api_key):
        raise HTTPException(503, "transcription_unavailable") from None
    generated = await _required_provider(
        calls,
        "transcription",
        lambda: translation.transcribe(settings, body.headword, body.dialect),
    )
    if not generated:
        raise HTTPException(503, "transcription_unavailable")
    return {"transcription": generated}


@router.post("/translations")
async def translations(
    body: LookupIn, settings: AppSettings, calls: Calls, db: Db
) -> TranslationsOut:
    try:
        async with asyncio.timeout_at(calls.deadline):
            granted = await ai_translation_enabled(db, calls.owner_id)
    except TimeoutError:
        raise HTTPException(504, "translations_timeout") from None
    if not granted:
        raise HTTPException(403, "ai_translation_disabled")
    if not _key(settings.openrouter_api_key):
        raise HTTPException(503, "translations_unavailable")
    generated = await _required_provider(
        calls, "translations", lambda: translation.generate_translations(settings, body.headword)
    )
    if not generated:
        raise HTTPException(503, "translations_unavailable")
    return TranslationsOut(translations=generated)


@router.get("/notices")
def notices(auth: CurrentAuth, settings: AppSettings) -> dict[str, Any]:
    try:
        return dictionary.notices(settings.dictionary_path)
    except OSError, sqlite3.Error, ValueError, TypeError, KeyError:
        raise HTTPException(503, "dictionary_unavailable") from None
