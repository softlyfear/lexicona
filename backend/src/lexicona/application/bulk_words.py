import json
from datetime import timedelta
from hashlib import sha256
from typing import Annotated, Literal

from pydantic import BaseModel, ConfigDict, Field, field_validator
from sqlalchemy import delete, func, select
from sqlalchemy.ext.asyncio import AsyncSession

from lexicona.application.words import WordError, set_excluded, set_learned
from lexicona.infrastructure.db import utcnow
from lexicona.infrastructure.models import Word, WordBulkReceipt

_RETENTION = timedelta(hours=24)
WordId = Annotated[str, Field(min_length=1, max_length=32)]


class WordBulkIn(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    ids: list[WordId] = Field(min_length=1, max_length=500)
    action: Literal["delete", "exclude", "learned"]

    @field_validator("ids")
    @classmethod
    def unique_ids(cls, ids: list[str]) -> list[str]:
        if len(set(ids)) != len(ids):
            raise ValueError("word IDs must be unique")
        return ids


async def apply_word_bulk(
    db: AsyncSession, owner_id: str, request_key: str, body: WordBulkIn
) -> None:
    """Apply one intent inside the caller's SQLite write transaction."""
    digest = sha256(
        json.dumps([body.action, sorted(body.ids)], separators=(",", ":")).encode("ascii")
    ).hexdigest()
    now = utcnow()
    prior = await db.scalar(
        select(WordBulkReceipt.intent_digest).where(
            WordBulkReceipt.owner_id == owner_id,
            WordBulkReceipt.request_key == request_key,
            WordBulkReceipt.expires_at > now,
        )
    )
    if prior is not None:
        if prior != digest:
            raise WordError("idempotency_key_conflict")
        return

    owned = (Word.owner_id == owner_id, Word.id.in_(body.ids))
    if await db.scalar(select(func.count()).select_from(Word).where(*owned)) != len(body.ids):
        raise WordError("word_not_found")

    if body.action == "delete":
        # SQLite FKs cascade translations, tag links and schedules, and detach
        # training items without erasing snapshots or historical answer events.
        await db.execute(delete(Word).where(*owned))
    elif body.action == "exclude":
        await set_excluded(db, owner_id, body.ids, True)
    else:
        await set_learned(db, owner_id, body.ids, True)

    # Expiry maintenance is global, but only a successful new intent prunes;
    # rejected requests and replays never touch rows or extend receipt life.
    await db.execute(delete(WordBulkReceipt).where(WordBulkReceipt.expires_at <= now))
    db.add(
        WordBulkReceipt(
            owner_id=owner_id,
            request_key=request_key,
            intent_digest=digest,
            expires_at=utcnow() + _RETENTION,
        )
    )
