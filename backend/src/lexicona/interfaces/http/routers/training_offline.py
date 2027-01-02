from datetime import UTC, datetime
from hashlib import sha256
from typing import Annotated, Literal

from fastapi import APIRouter, HTTPException, status
from pydantic import BaseModel, ConfigDict, StringConstraints
from sqlalchemy import Select, select, update
from sqlalchemy.dialects.sqlite import insert as sqlite_insert

from lexicona.application import training_creation as creation
from lexicona.domain import distractors
from lexicona.infrastructure.db import utcnow
from lexicona.infrastructure.models import TrainingItem, TrainingSession, Word, WordProgress
from lexicona.interfaces.http.deps import CurrentAuth, Db
from lexicona.interfaces.http.preferences import public_preferences

router = APIRouter(prefix="/training", tags=["training"])

OfflineMode = Literal["input", "choice"]
OfflineDirection = Literal["en_ru", "ru_en"]
OfflineTrackVersion = Literal[2, 3]
_OFFLINE_CHOICE_TRACKS: tuple[tuple[OfflineMode, OfflineDirection], ...] = (
    ("choice", "en_ru"),
    ("choice", "ru_en"),
)


class OfflinePackIn(BaseModel):
    model_config = ConfigDict(extra="forbid")

    key: Annotated[str, StringConstraints(pattern=r"^[0-9a-f]{32}$", strict=True)]
    version: Literal[1, 2, 3] = 1


class OfflineStudyWord(BaseModel):
    headword: str
    translations: list[str]


class OfflineExercise(BaseModel):
    id: str
    prompt: str


class OfflinePackInfo(BaseModel):
    owner_id: str
    expires_at: datetime
    id: str
    requested_size: int | Literal["all"]
    study: list[OfflineStudyWord]


class OfflinePackOut(OfflinePackInfo):
    items: list[OfflineExercise]


class OfflineTrackItem(OfflineExercise):
    options: list[str]


class OfflineTrack(BaseModel):
    id: str
    mode: OfflineMode
    direction: OfflineDirection
    items: list[OfflineTrackItem]


class OfflineTracksPackOut(OfflinePackInfo):
    exercises: list[OfflineTrack]


class OfflinePackV2Out(OfflineTracksPackOut):
    version: Literal[2] = 2


class OfflinePackV3Out(OfflineTracksPackOut):
    version: Literal[3] = 3


@router.post("/offline-pack")
async def prepare_offline_pack(
    body: OfflinePackIn, auth: CurrentAuth, db: Db
) -> OfflinePackOut | OfflinePackV2Out | OfflinePackV3Out | None:
    owner_id = auth.user.id
    preferences = public_preferences(auth.user.preferences).training
    configured_size = preferences.size if preferences else creation.DEFAULT_TRAINING_SIZE
    if body.version != 1:
        return await _prepare_offline_tracks(body.key, body.version, configured_size, auth, db)

    session_id = _legacy_offline_session_id(owner_id, body.key)
    created_id = await db.scalar(
        sqlite_insert(TrainingSession)
        .values(
            id=session_id,
            owner_id=owner_id,
            mode="input",
            direction="en_ru",
            purpose="free",
            difficulty=auth.user.difficulty,
            requested_size=str(configured_size),
            is_offline=True,
        )
        .on_conflict_do_nothing(index_elements=[TrainingSession.id])
        .returning(TrainingSession.id)
    )
    # Inserting the parent first serializes requests for the same package key.
    session = await db.scalar(
        select(TrainingSession).where(
            TrainingSession.id == session_id,
            TrainingSession.owner_id == owner_id,
            TrainingSession.is_offline.is_(True),
        )
    )
    if session is None:
        raise HTTPException(status.HTTP_409_CONFLICT, "offline_pack_key_conflict")

    size: int | Literal["all"] = (
        "all"
        if session.requested_size == "all"
        else int(session.requested_size or creation.DEFAULT_TRAINING_SIZE)
    )
    eligible_words = _offline_words(owner_id).limit(None if size == "all" else size)

    if created_id:
        exercises = await db.execute(
            eligible_words.add_columns(WordProgress).outerjoin(
                WordProgress,
                (WordProgress.owner_id == Word.owner_id) & (WordProgress.word_id == Word.id),
            )
        )
        for position, (word, schedule) in enumerate(exercises):
            if schedule is None:
                schedule = WordProgress(owner_id=owner_id, word_id=word.id, progress_version=1)
                db.add(schedule)
            session.items.append(
                creation.input_item(word, session.direction, position, schedule.progress_version)
            )
        if not session.items:
            await db.rollback()
            return None

    study_words: list[Word] = []
    if size != "all":
        exercise_exists = (
            select(TrainingItem.id)
            .where(TrainingItem.session_id == session.id, TrainingItem.word_id == Word.id)
            .exists()
        )
        # The query autoflushes new items before looking up study translations.
        study_words = list(await db.scalars(eligible_words.where(~exercise_exists)))

    await db.commit()
    return OfflinePackOut(
        owner_id=owner_id,
        expires_at=auth.session.expires_at.replace(tzinfo=UTC),
        id=session.id,
        requested_size=size,
        study=_offline_study(study_words),
        items=[OfflineExercise(id=item.id, prompt=item.prompt) for item in session.items],
    )


def _legacy_offline_session_id(owner_id: str, key: str) -> str:
    return sha256(f"offline-training/{owner_id}/{key}".encode()).hexdigest()[:32]


def _offline_track_specs(
    owner_id: str, key: str, version: OfflineTrackVersion
) -> list[tuple[str, OfflineMode, OfflineDirection]]:
    written_direction: OfflineDirection = "en_ru" if version == 2 else "ru_en"
    track_types: tuple[tuple[OfflineMode, OfflineDirection], ...] = (
        ("input", written_direction),
        *_OFFLINE_CHOICE_TRACKS,
    )
    return [
        (
            sha256(
                f"offline-training-v{version}/{owner_id}/{key}/{mode}/{direction}".encode()
            ).hexdigest()[:32],
            mode,
            direction,
        )
        for mode, direction in track_types
    ]


@router.post("/offline-pack/retire", status_code=status.HTTP_204_NO_CONTENT)
async def retire_offline_pack(body: OfflinePackIn, auth: CurrentAuth, db: Db) -> None:
    owner_id = auth.user.id
    ids = (
        [_legacy_offline_session_id(owner_id, body.key)]
        if body.version == 1
        else [track_id for track_id, _, _ in _offline_track_specs(owner_id, body.key, body.version)]
    )
    # A client has discarded this package, but a delayed replay must remain
    # possible. Do not mutate session status, items, or existing outcomes.
    await db.execute(
        update(TrainingSession)
        .where(
            TrainingSession.owner_id == owner_id,
            TrainingSession.id.in_(ids),
            TrainingSession.is_offline.is_(True),
            TrainingSession.status == "active",
            TrainingSession.offline_retired_at.is_(None),
        )
        .values(offline_retired_at=utcnow())
    )
    await db.commit()


def _offline_words(owner_id: str) -> Select[Word]:
    return (
        select(Word)
        .where(Word.owner_id == owner_id, Word.is_excluded.is_(False), Word.is_learned.is_(False))
        .order_by(Word.progress, Word.created_at, Word.id)
    )


def _offline_study(words: list[Word]) -> list[OfflineStudyWord]:
    return [
        OfflineStudyWord(headword=word.headword, translations=[t.text for t in word.translations])
        for word in words
    ]


async def _prepare_offline_tracks(
    key: str,
    version: OfflineTrackVersion,
    configured_size: int | Literal["all"],
    auth: CurrentAuth,
    db: Db,
) -> OfflinePackV2Out | OfflinePackV3Out | None:
    owner_id = auth.user.id
    specs = _offline_track_specs(owner_id, key, version)
    pack_id, _, written_direction = specs[0]
    track_ids = [track_id for track_id, _, _ in specs]
    defaults = {
        "owner_id": owner_id,
        "purpose": "free",
        "difficulty": auth.user.difficulty,
        "requested_size": str(configured_size),
        "is_offline": True,
    }
    # Claim the written track before allocating any words. All tracks are in this transaction.
    created_id = await db.scalar(
        sqlite_insert(TrainingSession)
        .values(id=pack_id, mode="input", direction=written_direction, **defaults)
        .on_conflict_do_nothing(index_elements=[TrainingSession.id])
        .returning(TrainingSession.id)
    )
    sessions = {
        session.id: session
        for session in await db.scalars(
            select(TrainingSession).where(
                TrainingSession.id.in_(track_ids),
                TrainingSession.owner_id == owner_id,
                TrainingSession.is_offline.is_(True),
            )
        )
    }
    written = sessions.get(pack_id)
    if written is None:
        raise HTTPException(status.HTTP_409_CONFLICT, "offline_pack_key_conflict")
    size: int | Literal["all"] = (
        "all"
        if written.requested_size == "all"
        else int(written.requested_size or creation.DEFAULT_TRAINING_SIZE)
    )
    if created_id:
        tracks = [written]
        for track_id, mode, direction in specs[1:]:
            tracks.append(TrainingSession(id=track_id, mode=mode, direction=direction, **defaults))
        study_words = await _populate_offline_tracks(tracks, size, owner_id, db)
        if not written.items:
            await db.rollback()
            return None
        sessions.update((track.id, track) for track in tracks if track.items)

    else:
        exercise_exists = (
            select(TrainingItem.id)
            .join(TrainingSession)
            .where(
                TrainingItem.session_id.in_(track_ids),
                TrainingSession.owner_id == owner_id,
                TrainingItem.word_id == Word.id,
            )
            .exists()
        )
        study_words = list(await db.scalars(_offline_words(owner_id).where(~exercise_exists)))
    await db.commit()
    response_type = OfflinePackV2Out if version == 2 else OfflinePackV3Out
    return response_type(
        owner_id=owner_id,
        expires_at=auth.session.expires_at.replace(tzinfo=UTC),
        id=pack_id,
        requested_size=size,
        study=_offline_study(study_words),
        exercises=[
            OfflineTrack(
                id=track_id,
                mode=mode,
                direction=direction,
                items=[
                    OfflineTrackItem(id=item.id, prompt=item.prompt, options=item.options)
                    for item in sessions[track_id].items
                ],
            )
            for track_id, mode, direction in specs
            if track_id in sessions
        ],
    )


async def _populate_offline_tracks(
    tracks: list[TrainingSession], size: int | Literal["all"], owner_id: str, db: Db
) -> list[Word]:
    pool: list[creation.ChoiceCandidate] = list(distractors.choice_candidates())
    candidates = await db.execute(
        _offline_words(owner_id)
        .add_columns(WordProgress)
        .outerjoin(
            WordProgress,
            (WordProgress.owner_id == Word.owner_id) & (WordProgress.word_id == Word.id),
        )
    )
    study_words: list[Word] = []
    track_index = 0
    for word, schedule in candidates:
        for offset in range(len(tracks)):
            index = (track_index + offset) % len(tracks)
            track = tracks[index]
            if size != "all" and len(track.items) >= size:
                continue
            choice = (
                creation.build_item(word, pool, track.direction) if track.mode == "choice" else None
            )
            if track.mode == "choice" and choice is None:
                continue
            if schedule is None:
                schedule = WordProgress(owner_id=owner_id, word_id=word.id, progress_version=1)
                db.add(schedule)
            if choice is None:
                item = creation.input_item(
                    word, track.direction, len(track.items), schedule.progress_version
                )
            else:
                prompt, options, correct = choice
                item = TrainingItem(
                    word_id=word.id,
                    word_content_version=word.content_version,
                    word_training_version=word.training_version,
                    word_progress_version=schedule.progress_version,
                    position=len(track.items),
                    prompt=prompt,
                    options=options,
                    correct_option=correct,
                )
            track.items.append(item)
            track_index = (index + 1) % len(tracks)
            break
        else:
            study_words.append(word)
    db.add_all(track for track in tracks[1:] if track.items)
    return study_words
