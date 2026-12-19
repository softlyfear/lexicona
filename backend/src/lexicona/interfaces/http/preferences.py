"""Account preferences stored beside difficulty.

Training setup and speech choices travel with the account. Difficulty stays on
its own column. A damaged stored section is omitted instead of failing /me.
"""

import json
import re
from typing import Annotated, Any, Literal, Self

from pydantic import (
    BaseModel,
    BeforeValidator,
    ConfigDict,
    Field,
    StrictBool,
    StringConstraints,
    ValidationError,
    model_validator,
)

_RATES = {0.5, 0.75, 1.0, 1.25, 1.5}
_SERVER_VOICE = re.compile(r"[A-Za-z0-9._:-]{1,80}")
TagId = Annotated[str, StringConstraints(pattern=r"^[A-Za-z0-9_-]{1,32}$", strict=True)]
_DEFAULT_AUTO_CHECK_SECONDS = 2
_MIN_AUTO_CHECK_SECONDS = 1
_MAX_AUTO_CHECK_SECONDS = 60
AutoCheckSeconds = Annotated[
    int, Field(ge=_MIN_AUTO_CHECK_SECONDS, le=_MAX_AUTO_CHECK_SECONDS, strict=True)
]
PREFERENCE_FIELDS = frozenset(
    {
        "training",
        "speech",
        "training_auto_advance",
        "training_auto_check",
        "training_auto_check_seconds",
        "training_auto_mark_learned",
        "word_review_mode",
    }
)


def _speech_rate(value: object) -> float:
    if isinstance(value, bool) or not isinstance(value, int | float):
        raise ValueError("invalid speech rate")
    if value not in _RATES:
        raise ValueError("invalid speech rate")
    return float(value)


def _voice_uri(value: object) -> str | None:
    if value is None:
        return None
    if not isinstance(value, str) or value == "" or len(value) > 300:
        raise ValueError("invalid voice uri")
    if any(ord(char) < 32 or ord(char) == 127 for char in value):
        raise ValueError("invalid voice uri")
    return value


def _server_voice(value: object) -> str | None:
    if value is None:
        return None
    if not isinstance(value, str) or _SERVER_VOICE.fullmatch(value) is None:
        raise ValueError("invalid server voice")
    return value


def _tag_ids(value: object) -> object:
    if not isinstance(value, list) or any(not isinstance(item, str) for item in value):
        return value
    return sorted(set(value))


SpeechRate = Annotated[float, BeforeValidator(_speech_rate)]
VoiceUri = Annotated[str | None, BeforeValidator(_voice_uri)]
ServerVoiceId = Annotated[str | None, BeforeValidator(_server_voice)]


class TrainingPreferences(BaseModel):
    model_config = ConfigDict(extra="forbid")

    mode: Literal["choice", "input", "matching"]
    direction: Literal["en_ru", "ru_en"]
    purpose: Literal["scheduled", "free"]
    include_new: StrictBool
    size: Annotated[int, Field(ge=1, le=1_000_000, strict=True)] | Literal["all"]
    tag_ids: Annotated[list[TagId], BeforeValidator(_tag_ids), Field(max_length=20)]
    progress_min: Annotated[int, Field(ge=0, le=1_000_000_000, strict=True)] | None
    progress_max: Annotated[int, Field(ge=0, le=1_000_000_000, strict=True)] | None
    order: Literal[
        "random",
        "reviewed_desc",
        "reviewed_asc",
        "created_desc",
        "created_asc",
        "progress_asc",
        "progress_desc",
    ]
    shuffle: StrictBool
    # Absent in setups saved before the toggle. Those stay closed to learned words.
    include_learned: StrictBool = False

    @model_validator(mode="after")
    def consistent(self) -> Self:
        if self.mode == "matching" and self.direction != "en_ru":
            raise ValueError("matching requires en_ru")
        if (
            self.progress_min is not None
            and self.progress_max is not None
            and self.progress_max < self.progress_min
        ):
            raise ValueError("progress_max must be at least progress_min")
        return self


SpeechEngine = Literal["auto", "server", "browser"]


class SpeechPreferences(BaseModel):
    model_config = ConfigDict(extra="forbid")

    en_locale: Annotated[str, Field(max_length=32, pattern=r"^en(?:-[A-Za-z0-9]{2,8}){0,3}$")]
    en_voice_uri: VoiceUri
    en_us_voice_uri: VoiceUri = None
    en_gb_voice_uri: VoiceUri = None
    ru_voice_uri: VoiceUri
    rate: SpeechRate
    auto_prompt: StrictBool
    speak_en: StrictBool
    speak_ru: StrictBool
    engine_en: SpeechEngine
    engine_en_us: SpeechEngine
    engine_en_gb: SpeechEngine
    engine_ru: SpeechEngine
    server_en_us: ServerVoiceId
    server_en_gb: ServerVoiceId
    server_ru: ServerVoiceId

    @model_validator(mode="before")
    @classmethod
    def with_regional_choices(cls, value: Any) -> Any:
        if not isinstance(value, dict):
            return value
        speech = value.copy()
        if "engine_en" in speech:
            speech.setdefault("engine_en_us", speech["engine_en"])
            speech.setdefault("engine_en_gb", speech["engine_en"])
        locale = speech.get("en_locale")
        if isinstance(locale, str) and locale.lower() in {"en-us", "en-gb"}:
            field = f"{locale.lower().replace('-', '_')}_voice_uri"
            speech.setdefault(field, speech.get("en_voice_uri"))
        return speech


class AccountPreferences(BaseModel):
    training: TrainingPreferences | None = None
    speech: SpeechPreferences | None = None
    training_auto_advance: StrictBool = False
    training_auto_check: StrictBool = False
    training_auto_check_seconds: AutoCheckSeconds = _DEFAULT_AUTO_CHECK_SECONDS
    training_auto_mark_learned: StrictBool = False
    word_review_mode: StrictBool = False


class PreferenceChanges(AccountPreferences):
    model_config = ConfigDict(extra="forbid")

    def apply_to(self, document: dict[str, Any]) -> dict[str, Any]:
        updated = document.copy()
        changes = self.model_dump(mode="json", include=self.model_fields_set & PREFERENCE_FIELDS)
        for field, value in changes.items():
            if value is None:
                updated.pop(field, None)
            else:
                updated[field] = value
        return updated


def preference_document(raw: object) -> dict[str, Any]:
    if isinstance(raw, str):
        try:
            raw = json.loads(raw)
        except json.JSONDecodeError:
            return {}
    if not isinstance(raw, dict):
        return {}
    return dict(raw)


def _section[T: BaseModel](model: type[T], value: object) -> T | None:
    if value is None:
        return None
    try:
        return model.model_validate(value)
    except ValidationError:
        return None


def public_preferences(raw: object) -> AccountPreferences:
    document = preference_document(raw)
    auto_advance = document.get("training_auto_advance")
    auto_check = document.get("training_auto_check")
    auto_check_seconds = document.get("training_auto_check_seconds")
    return AccountPreferences(
        training=_section(TrainingPreferences, document.get("training")),
        speech=_section(SpeechPreferences, document.get("speech")),
        training_auto_advance=auto_advance if isinstance(auto_advance, bool) else False,
        training_auto_check=auto_check if isinstance(auto_check, bool) else False,
        training_auto_check_seconds=(
            auto_check_seconds
            if type(auto_check_seconds) is int
            and _MIN_AUTO_CHECK_SECONDS <= auto_check_seconds <= _MAX_AUTO_CHECK_SECONDS
            else _DEFAULT_AUTO_CHECK_SECONDS
        ),
        training_auto_mark_learned=document.get("training_auto_mark_learned") is True,
        word_review_mode=document.get("word_review_mode") is True,
    )


def writable_document(raw: object) -> dict[str, Any]:
    """Return the stored document without sections that no longer validate.

    A section hidden from the client must not be silently carried forward on an
    unrelated write; it cannot be used anyway and would only hide the damage.
    """
    document = preference_document(raw)
    for key, model in (("training", TrainingPreferences), ("speech", SpeechPreferences)):
        if key in document and _section(model, document[key]) is None:
            document.pop(key)
    return document
