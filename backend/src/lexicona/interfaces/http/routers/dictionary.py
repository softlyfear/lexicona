import asyncio
import sqlite3
from collections.abc import Callable
from dataclasses import dataclass, replace
from typing import Annotated, Any, Literal

from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import BaseModel, Field, SecretStr, StringConstraints
from sqlalchemy import case, func, select
from sqlalchemy.ext.asyncio import AsyncSession

from lexicona.application.accounts import AI_TRANSLATION_ENABLED
from lexicona.application.words import VerbForms
from lexicona.domain.irregular_verbs import irregular_verb_alias_base, suggest_irregular_forms
from lexicona.infrastructure import dictionary, translation
from lexicona.infrastructure.models import AdminAccountAudit, User
from lexicona.infrastructure.provider_limits import ProviderBusy, ProviderLimits
from lexicona.interfaces.http.deps import AppSettings, CurrentAuth, Db, current_auth

router = APIRouter(prefix="/dictionary", tags=["dictionary"])
REQUEST_BUDGET_SECONDS = 65
FINAL_GRANT_BUDGET_SECONDS = 1
GrantEpoch = tuple[int, int]
_ACCOUNT_GRANT_CHANGES = ("ai_translation_grant", "ai_translation_revoke", "ai_translation_inherit")
_DEFAULT_GRANT_CHANGES = ("ai_translation_default_on", "ai_translation_default_off")


@dataclass(frozen=True)
class ProviderCalls:
    limits: ProviderLimits
    owner_id: str
    deadline: float
    request: Request
    db: AsyncSession

    async def call[T](self, work: Callable[[], T]) -> T:
        return await self.limits.call(self.owner_id, self.deadline, work)

    async def openrouter_grant(self) -> tuple[GrantEpoch, bool] | None:
        try:
            async with asyncio.timeout_at(self.deadline):
                auth = await current_auth(self.request, self.db)
                # Grant mutations and their audit events commit together. The
                # append-only counts distinguish revoke/regrant from no change.
                account_changes = (
                    select(func.count())
                    .select_from(AdminAccountAudit)
                    .where(
                        AdminAccountAudit.target_id == auth.user.id,
                        AdminAccountAudit.action.in_(_ACCOUNT_GRANT_CHANGES),
                    )
                    .scalar_subquery()
                )
                default_changes = (
                    select(func.count())
                    .select_from(AdminAccountAudit)
                    .where(
                        AdminAccountAudit.target_id.is_(None),
                        AdminAccountAudit.action.in_(_DEFAULT_GRANT_CHANGES),
                    )
                    .scalar_subquery()
                )
                row = (
                    await self.db.execute(
                        select(
                            AI_TRANSLATION_ENABLED,
                            account_changes,
                            case(
                                (User.ai_translation_override.is_(None), default_changes), else_=0
                            ),
                            User.is_admin,
                        ).where(User.id == auth.user.id)
                    )
                ).one_or_none()
                if row is None or not row[0]:
                    return None
                return (row[1], row[2]), row[3]
        finally:
            # Do not keep a connection or a read transaction open across provider work.
            await self.db.rollback()

    async def openrouter_epoch(self) -> GrantEpoch | None:
        grant = await self.openrouter_grant()
        return grant[0] if grant is not None else None


async def _deadline() -> float:
    return asyncio.get_running_loop().time() + REQUEST_BUDGET_SECONDS


async def _provider_calls(
    request: Request,
    deadline: Annotated[float, Depends(_deadline)],
    auth: CurrentAuth,
    db: Db,
) -> ProviderCalls:
    owner_id = auth.user.id
    # End the authentication read before looking up the live grant or running a provider.
    await db.rollback()
    return ProviderCalls(
        request.app.state.dictionary_provider_limits, owner_id, deadline, request, db
    )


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


async def _required_openrouter[T](
    calls: ProviderCalls, settings: AppSettings, resource: str, work: Callable[[], T]
) -> T:
    try:
        grant = await calls.openrouter_grant()
        if grant is None:
            raise HTTPException(403, "ai_translation_disabled")
        epoch, is_admin = grant
        if not _key(settings.openrouter_api_key).strip():
            raise HTTPException(
                503, "openrouter_key_missing" if is_admin else "ai_service_unavailable"
            )
        result = await _required_provider(calls, resource, work)
        latest = await calls.openrouter_epoch()
        if latest is None:
            raise HTTPException(403, "ai_translation_disabled")
        if latest != epoch:
            raise HTTPException(409, "ai_access_changed")
        return result
    except TimeoutError:
        raise HTTPException(504, f"{resource}_timeout") from None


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


class VerbFormsOut(BaseModel):
    verb_forms: VerbForms | None
    verb_base: str | None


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
    calls: ProviderCalls,
    settings: AppSettings,
    body: PronunciationIn,
    expected_epoch: GrantEpoch | None = None,
) -> str | None:
    if (
        not _key(settings.openrouter_api_key)
        or calls.deadline - asyncio.get_running_loop().time() < 1
    ):
        return None
    try:
        epoch = await calls.openrouter_epoch()
        if epoch is None or (expected_epoch is not None and expected_epoch != epoch):
            return None
        generated = await calls.call(
            lambda: translation.transcribe(settings, body.headword, body.dialect)
        )
        return generated if generated and await calls.openrouter_epoch() == epoch else None
    except ProviderBusy, TimeoutError, translation.TranslationError:
        return None


async def _with_transcription(
    machine: translation.MachineTranslation,
    calls: ProviderCalls,
    settings: AppSettings,
    body: PronunciationIn,
    expected_epoch: GrantEpoch | None = None,
) -> translation.MachineTranslation:
    if not machine.transcription:
        generated = await _generated_transcription(calls, settings, body, expected_epoch)
        if generated:
            return translation.MachineTranslation(
                machine.provider, machine.text, machine.alternatives, generated
            )
    return machine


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
    body: PronunciationIn, settings: AppSettings, calls: ProviderCalls
) -> translation.MachineTranslation | None:
    deepl_error: HTTPException | None = None
    if settings.translation_provider == "deepl" and (key := _key(settings.deepl_api_key)):
        try:
            machine = await _required_provider(
                calls, "dictionary", lambda: translation.translate_deepl(key, body.headword)
            )
        except HTTPException as error:
            if error.status_code == 429:
                raise
            deepl_error = error
        else:
            return await _with_transcription(machine, calls, settings, body)
    if openrouter_key := _key(settings.openrouter_api_key):
        try:
            # A grant can change while waiting for the local index or DeepL.
            epoch = await calls.openrouter_epoch()
            if epoch is not None:
                machine = await _required_provider(
                    calls,
                    "dictionary",
                    lambda: translation.translate_openrouter(
                        openrouter_key, settings.openrouter_model, body.headword, body.dialect
                    ),
                )
                # Optional IPA must not consume the time needed to release the AI translation.
                optional = replace(calls, deadline=calls.deadline - FINAL_GRANT_BUDGET_SECONDS)
                machine = await _with_transcription(machine, optional, settings, body, epoch)
                if await calls.openrouter_epoch() == epoch:
                    return machine
        except TimeoutError:
            raise HTTPException(504, "dictionary_timeout") from None
    if deepl_error is not None:
        raise deepl_error
    return None


@router.post("/verb-forms", dependencies=[Depends(current_auth)])
async def verb_forms_lookup(body: LookupIn) -> VerbFormsOut:
    forms = suggest_irregular_forms(body.headword)
    return VerbFormsOut(
        verb_forms=VerbForms.model_validate(forms) if forms is not None else None,
        verb_base=irregular_verb_alias_base(body.headword),
    )


@router.post("/lookup")
async def lookup(body: PronunciationIn, settings: AppSettings, calls: Calls) -> dict[str, Any]:
    result = await _lookup_local(body, settings, calls)
    verb_forms = suggest_irregular_forms(body.headword)
    if result is not None and result["matches"]:
        generated = None
        if not any(match["transcriptions"] for match in result["matches"]):
            generated = await _generated_transcription(calls, settings, body)
        return {
            **result,
            "machine_translation": None,
            "machine_transcription": generated,
            "verb_forms": verb_forms,
        }
    machine = await _machine_translation(body, settings, calls)
    if result is None and machine is None and verb_forms is None:
        raise HTTPException(503, "dictionary_unavailable")
    return {
        **(result or {"source": dictionary.SOURCE, "matches": [], "spelling_suggestions": []}),
        "machine_translation": _machine_payload(machine),
        "machine_transcription": None,
        "verb_forms": verb_forms,
    }


@router.post("/example")
async def example(body: ExampleIn, settings: AppSettings, calls: Calls) -> dict[str, str]:
    generated = await _required_openrouter(
        calls,
        settings,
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
    generated = await _required_openrouter(
        calls,
        settings,
        "transcription",
        lambda: translation.transcribe(settings, body.headword, body.dialect),
    )
    if not generated:
        raise HTTPException(503, "transcription_unavailable")
    return {"transcription": generated}


@router.post("/translations")
async def translations(body: LookupIn, settings: AppSettings, calls: Calls) -> TranslationsOut:
    generated = await _required_openrouter(
        calls,
        settings,
        "translations",
        lambda: translation.generate_translations(settings, body.headword),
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
