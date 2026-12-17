import asyncio
from typing import Annotated

from fastapi import APIRouter, HTTPException, Response
from pydantic import BaseModel, ConfigDict, Field, StringConstraints, field_validator

from lexicona.infrastructure import speech
from lexicona.interfaces.http.deps import AppSettings, CurrentAuth, Db

router = APIRouter(prefix="/speech", tags=["speech"])
SPEECH_RATES = (0.5, 0.75, 1, 1.25, 1.5)


class SpeechIn(BaseModel):
    model_config = ConfigDict(extra="forbid")
    text: Annotated[
        str, StringConstraints(strict=True, strip_whitespace=True, min_length=1, max_length=2000)
    ]
    voice_id: str = Field(strict=True)
    rate: float

    @field_validator("text", mode="before")
    @classmethod
    def text_limit(cls, value: object) -> object:
        if not isinstance(value, str) or len(value) > 2000:
            raise ValueError("invalid text")
        try:
            value.encode("utf-8")
        except UnicodeEncodeError:
            raise HTTPException(422, "invalid_text") from None
        return value

    @field_validator("voice_id")
    @classmethod
    def known_voice(cls, value: str) -> str:
        if value not in speech.VOICE_PROVIDERS:
            raise HTTPException(422, "invalid_voice")
        return value

    @field_validator("rate", mode="before")
    @classmethod
    def valid_rate(cls, value: object) -> object:
        if type(value) not in (int, float) or value not in SPEECH_RATES:
            raise ValueError("invalid rate")
        return value


@router.get("/voices")
async def list_voices(auth: CurrentAuth, settings: AppSettings, db: Db) -> dict[str, object]:
    # Release the authentication read before model and runtime checks.
    await db.rollback()
    available_voices = await asyncio.to_thread(
        speech.voices, settings.tts_dir, settings.kokoro_python
    )
    return {
        "voices": available_voices,
        "available": bool(available_voices),
    }


@router.post("/synthesize")
async def synthesize(body: SpeechIn, auth: CurrentAuth, settings: AppSettings, db: Db) -> Response:
    await db.rollback()
    try:
        data = await asyncio.to_thread(
            speech.synthesize,
            settings.tts_dir,
            settings.kokoro_python,
            body.voice_id,
            body.text,
            float(body.rate),
        )
    except speech.SpeechBusy:
        raise HTTPException(503, "speech_busy") from None
    except speech.SpeechTimeout:
        raise HTTPException(504, "speech_timeout") from None
    except speech.SpeechError:
        raise HTTPException(503, "speech_unavailable") from None
    return Response(data, media_type="audio/wav")
