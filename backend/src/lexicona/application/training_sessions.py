from pydantic import BaseModel
from sqlalchemy import and_, select, update
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import load_only, raiseload

from lexicona.infrastructure.db import utcnow
from lexicona.infrastructure.models import AnswerEvent, TrainingItem, TrainingSession, User, Word


class CompletionCounts(BaseModel):
    answered: int = 0
    assisted: int = 0
    skipped: int = 0
    unavailable: int = 0
    pending: int = 0


class FirstAttemptCounts(BaseModel):
    correct: int = 0
    incorrect: int = 0
    assisted: int = 0
    unknown: int = 0
    not_attempted: int = 0
    not_applicable: int = 0
    accuracy_percent: float | None = None


class SessionSummaryOut(BaseModel):
    id: str
    total: int
    completion: CompletionCounts
    first_attempt: FirstAttemptCounts


async def find_session(db: AsyncSession, owner_id: str, session_id: str) -> TrainingSession | None:
    return await db.scalar(
        select(TrainingSession)
        .options(raiseload(TrainingSession.items))
        .where(TrainingSession.owner_id == owner_id, TrainingSession.id == session_id)
    )


async def finish_active_session(db: AsyncSession, owner_id: str, session_id: str) -> None:
    # Answer writes test for the same active status in their compare-and-set.
    await db.execute(
        update(TrainingSession)
        .where(
            TrainingSession.id == session_id,
            TrainingSession.owner_id == owner_id,
            TrainingSession.status == "active",
        )
        .values(status="finished", finished_at=utcnow())
        .execution_options(synchronize_session="fetch")
    )


def item_unavailable(session: TrainingSession, item: TrainingItem, word: Word | None) -> bool:
    return (
        word is None
        or word.is_excluded
        or (word.is_learned and not session.include_learned)
        or word.training_version != item.word_training_version
        or (
            (session.is_offline or item.expected_verb_forms is not None)
            and word.content_version != item.word_content_version
        )
    )


async def summarize_session(db: AsyncSession, session: TrainingSession) -> SessionSummaryOut:
    # Load only the fields needed to classify attempts and check item availability.
    statement = (
        select(TrainingItem, Word, AnswerEvent.correct, User.statistics_started_at)
        .select_from(TrainingItem)
        .join(User, User.id == session.owner_id)
        .outerjoin(Word, and_(Word.id == TrainingItem.word_id, Word.owner_id == session.owner_id))
        .outerjoin(
            AnswerEvent,
            and_(
                AnswerEvent.item_id == TrainingItem.id,
                AnswerEvent.owner_id == session.owner_id,
                AnswerEvent.session_id == session.id,
            ),
        )
        .where(TrainingItem.session_id == session.id)
        .options(
            raiseload("*"),
            load_only(
                TrainingItem.outcome,
                TrainingItem.is_correct,
                TrainingItem.answered_at,
                TrainingItem.word_training_version,
                TrainingItem.word_content_version,
                TrainingItem.expected_verb_forms,
                raiseload=True,
            ),
            load_only(
                Word.is_excluded,
                Word.is_learned,
                Word.training_version,
                Word.content_version,
                raiseload=True,
            ),
        )
        .execution_options(yield_per=256)
    )
    completion = CompletionCounts()
    first = FirstAttemptCounts()
    total = 0
    rows = await db.stream(statement)
    try:
        async for item, word, correct, statistics_started_at in rows:
            total += 1
            # A corrupt matching snapshot cannot be resumed, but its outcomes still count.
            category = item.outcome or (
                "unavailable" if item_unavailable(session, item, word) else "pending"
            )
            setattr(completion, category, getattr(completion, category) + 1)
            if session.mode == "cards":
                first.not_applicable += 1
            elif correct is not None:
                # Events record first submissions, including those made with letter hints.
                if correct:
                    first.correct += 1
                else:
                    first.incorrect += 1
            elif (
                item.is_correct is not None
                or item.outcome == "answered"
                or (session.created_at < statistics_started_at and item.answered_at is not None)
            ):
                # Mutable terminal answers cannot reconstruct a missing first attempt.
                first.unknown += 1
            elif category == "assisted":
                first.assisted += 1
            else:
                first.not_attempted += 1
    finally:
        await rows.close()
    known = first.correct + first.incorrect
    if known and not first.unknown:
        first.accuracy_percent = round(first.correct * 100 / known, 1)
    return SessionSummaryOut(id=session.id, total=total, completion=completion, first_attempt=first)
