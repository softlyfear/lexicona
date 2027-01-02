import random
from collections.abc import Iterator
from datetime import datetime
from typing import Annotated, Literal, Self

from pydantic import BaseModel, Field, StrictBool, StringConstraints, model_validator
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from lexicona.application.tags import owns_tags
from lexicona.application.words import WordError
from lexicona.domain import distractors
from lexicona.domain.choice import ChoiceEntry
from lexicona.domain.irregular_verbs import irregular_verb_alias_base
from lexicona.domain.normalize import normalize, normalize_answer
from lexicona.infrastructure.db import utcnow
from lexicona.infrastructure.models import (
    TrainingItem,
    TrainingSession,
    User,
    Word,
    WordProgress,
    WordTag,
)

OPTION_COUNT = 6
DEFAULT_TRAINING_SIZE = 10
_rng = random.SystemRandom()


class SessionIn(BaseModel):
    mode: Literal["choice", "input", "matching"] = "choice"
    direction: Literal["en_ru", "ru_en", "en_en"] = "en_ru"
    purpose: Literal["scheduled", "free"] = "free"
    include_new: StrictBool = True
    size: Annotated[int, Field(ge=1, strict=True)] | Literal["all"] = DEFAULT_TRAINING_SIZE
    tag_ids: list[Annotated[str, StringConstraints(min_length=1, max_length=32, strict=True)]] = (
        Field(default_factory=list, max_length=20)
    )
    progress_min: Annotated[int, Field(ge=0, strict=True)] | None = None
    progress_max: Annotated[int, Field(ge=0, strict=True)] | None = None
    order: Literal[
        "random",
        "reviewed_desc",
        "reviewed_asc",
        "created_desc",
        "created_asc",
        "progress_asc",
        "progress_desc",
    ] = "random"
    shuffle: StrictBool = False
    include_learned: StrictBool = False
    include_verb_forms: StrictBool = False
    selection_seed: (
        Annotated[str, StringConstraints(pattern=r"^[0-9a-fA-F]{32}$", strict=True)] | None
    ) = None

    @model_validator(mode="after")
    def valid_mode_direction(self) -> Self:
        if self.direction == "en_en" or (self.mode == "matching" and self.direction != "en_ru"):
            raise ValueError("invalid mode and direction combination")
        if (
            self.progress_min is not None
            and self.progress_max is not None
            and self.progress_max < self.progress_min
        ):
            raise ValueError("progress_max must be at least progress_min")
        return self


ChoiceCandidate = Word | ChoiceEntry
ChoiceOptions = tuple[str, list[str], int]


def _choice_key(value: str) -> str:
    return value.replace("\u0301", "")


def _meanings(word: ChoiceCandidate) -> set[str]:
    if isinstance(word, Word):
        return {_choice_key(translation.normalized_text) for translation in word.translations}
    return {_choice_key(normalized) for _, normalized in word.translations}


def answer_side(word: ChoiceCandidate, direction: str) -> tuple[str, str]:
    """Answer label and the key that keeps two options from looking the same.

    A user's word shows every translation together. A filler keeps one ordinary sense.
    """
    if direction == "en_ru":
        if isinstance(word, Word):
            label = ", ".join(translation.text for translation in word.translations)
        else:
            label = word.translations[0][0]
        # The key is the visible label. Separate senses can still render the same text.
        return label, _choice_key(normalize(label))
    return word.headword, _choice_key(word.normalized_headword)


def _seconds(value: datetime) -> float:
    return (value - datetime.min).total_seconds()


def _arrange(
    words: list[Word], schedules: dict[str, WordProgress], order: str, rng: random.Random
) -> list[Word]:
    """Order a session pool. Random stays a shuffle. The other orders are stable."""
    if order == "random":
        return rng.sample(words, len(words))

    def key(word: Word) -> tuple[object, ...]:
        reviewed = schedules[word.id].last_review_at
        if order == "reviewed_desc":
            return (reviewed is None, -_seconds(reviewed) if reviewed else 0, word.id)
        if order == "reviewed_asc":
            return (reviewed is None, _seconds(reviewed) if reviewed else 0, word.id)
        if order == "created_desc":
            return (-_seconds(word.created_at), word.id)
        if order == "created_asc":
            return (_seconds(word.created_at), word.id)
        if order == "progress_asc":
            return (word.progress, word.id)
        return (-word.progress, word.id)

    return sorted(words, key=key)


def _shuffle_selected(
    words: list[Word], size: int | Literal["all"], rng: random.Random, *, due_count: int = 0
) -> list[Word]:
    """Keep the ordered prefix, then shuffle presentation.

    Due words stay ahead of new ones. Size is applied before the shuffle, so a
    later unusable word does not pull in anything outside that prefix.
    """
    selected = words if size == "all" else words[:size]
    if len(selected) < 2:
        return selected
    head = min(due_count, len(selected))
    due = rng.sample(selected[:head], head) if head > 1 else selected[:head]
    tail = selected[head:]
    if len(tail) > 1:
        tail = rng.sample(tail, len(tail))
    return due + tail


def prompt_text(word: Word, direction: str) -> str:
    if direction == "en_ru":
        return word.headword
    return ", ".join(translation.text for translation in word.translations)


def input_item(
    word: Word, direction: str, position: int, progress_version: int, *, verb_forms: bool = False
) -> TrainingItem:
    answers = (
        [translation.text for translation in word.translations]
        if direction == "en_ru"
        else [word.headword]
    )
    prompt = prompt_text(word, direction)
    forms = word.verb_forms if verb_forms else None
    if forms is not None:
        base = irregular_verb_alias_base(word.headword) or word.headword
        base_key = normalize_answer(base)
        if any(
            normalize_answer(form) == base_key for variants in forms.values() for form in variants
        ):
            forms = None
        else:
            prompt = base
    return TrainingItem(
        word_id=word.id,
        word_content_version=word.content_version,
        word_training_version=word.training_version,
        word_progress_version=progress_version,
        position=position,
        prompt=prompt,
        options=[],
        expected_verb_forms=forms,
        expected_answers=None if forms is not None else answers,
    )


def _random_candidates(pool: list[ChoiceCandidate]) -> Iterator[ChoiceCandidate]:
    # Lazy Fisher-Yates: replace each draw with the last remaining entry,
    # storing only changed indices so a short prefix needs no copy of the pool.
    swaps: dict[int, int] = {}
    for remaining in range(len(pool), 0, -1):
        index = _rng.randrange(remaining)
        candidate = swaps.pop(index, index)
        last = remaining - 1
        if index != last:
            swaps[index] = swaps.pop(last, last)
        yield pool[candidate]


def build_item(target: Word, pool: list[ChoiceCandidate], direction: str) -> ChoiceOptions | None:
    """Return (prompt, options, correct index), or None if no unambiguous distractors exist."""

    answer, answer_key = answer_side(target, direction)
    prompt = prompt_text(target, direction)
    prompt_key = _choice_key(normalize(prompt))
    seen = {answer_key}
    distractors: list[str] = []
    target_meanings = _meanings(target)
    for other in _random_candidates(pool):
        # Skip anything that could also be a right answer for the target.
        if isinstance(other, Word) and other.id == target.id:
            continue
        if _choice_key(other.normalized_headword) == _choice_key(target.normalized_headword):
            continue
        if _meanings(other) & target_meanings:
            continue
        # A single comma-separated gloss can look identical to several translations.
        if direction == "ru_en" and answer_side(other, "en_ru")[1] == prompt_key:
            continue
        text, key = answer_side(other, direction)
        if key in seen:
            continue
        seen.add(key)
        distractors.append(text)
        if len(distractors) == OPTION_COUNT - 1:
            break
    else:
        return None

    correct = _rng.randrange(OPTION_COUNT)
    options = [*distractors[:correct], answer, *distractors[correct:]]
    return prompt, options, correct


async def _select_targets(
    body: SessionIn, owner_id: str, db: AsyncSession, rng: random.Random
) -> tuple[list[Word], dict[str, WordProgress], dict[str, ChoiceOptions], str | None]:
    choices: dict[str, ChoiceOptions] = {}
    tag_ids = body.tag_ids
    if tag_ids and not await owns_tags(db, owner_id, tag_ids):
        raise WordError("tag_not_found")

    pool_filters = [
        Word.owner_id == owner_id,
        Word.is_excluded.is_(False),
    ]
    if not body.include_learned:
        pool_filters.append(Word.is_learned.is_(False))
    pool = list(await db.scalars(select(Word).where(*pool_filters).order_by(Word.id)))
    matching_ids: set[str] | None = None
    if tag_ids:
        rows = await db.execute(
            select(WordTag.word_id)
            .where(WordTag.owner_id == owner_id, WordTag.tag_id.in_(tag_ids))
            .distinct()
        )
        matching_ids = set(rows.scalars())
    filtered = [
        word
        for word in pool
        if (matching_ids is None or word.id in matching_ids)
        and (body.progress_min is None or word.progress >= body.progress_min)
        and (body.progress_max is None or word.progress <= body.progress_max)
    ]
    if (
        body.purpose == "free"
        and not filtered
        and (tag_ids or body.progress_min is not None or body.progress_max is not None)
    ):
        return [], {}, choices, "no_matching_words"

    schedules = {
        schedule.word_id: schedule
        for schedule in await db.scalars(
            select(WordProgress).where(
                WordProgress.owner_id == owner_id,
                WordProgress.word_id.in_(word.id for word in filtered),
            )
        )
    }
    for word in filtered:
        if word.id not in schedules:
            # API-created and migrated words already have one; keep direct ORM fixtures valid too.
            schedules[word.id] = WordProgress(
                owner_id=owner_id,
                word_id=word.id,
                has_review=False,
                progress_version=1,
                last_review_at=None,
                due_at=None,
            )

    if body.purpose == "free":
        targets = _arrange(filtered, schedules, body.order, rng)
        if body.shuffle:
            targets = _shuffle_selected(targets, body.size, rng)
    else:
        now = utcnow()
        due: list[Word] = []
        new: list[Word] = []
        for word in filtered:
            schedule = schedules[word.id]
            if not schedule.has_review:
                new.append(word)
            elif schedule.due_at is not None and schedule.due_at <= now:
                due.append(word)
        # Due words stay ahead of new ones. The chosen order applies inside each group.
        due_targets = _arrange(due, schedules, body.order, rng)
        new_targets = _arrange(new, schedules, body.order, rng)[:10] if body.include_new else []
        targets = due_targets + new_targets
        if body.shuffle:
            targets = _shuffle_selected(targets, body.size, rng, due_count=len(due_targets))
        if not targets:
            return [], schedules, choices, "no_scheduled_words"

    if body.mode == "matching":
        matching_targets: list[Word] = []
        remaining = targets
        while remaining and (body.size == "all" or len(matching_targets) < body.size):
            current_batch: list[Word] = []
            deferred: list[Word] = []
            for index, target in enumerate(remaining):
                if body.purpose == "scheduled" and not schedules[target.id].has_review:
                    # A partial due batch cannot be split without changing the snapshot
                    # format; do not carry its conflicts past newly introduced words.
                    deferred = [word for word in deferred if not schedules[word.id].has_review]
                _label, answer_key = answer_side(target, "en_ru")
                if any(
                    _choice_key(other.normalized_headword)
                    == _choice_key(target.normalized_headword)
                    or _meanings(other) & _meanings(target)
                    or answer_side(other, "en_ru")[1] == answer_key
                    for other in current_batch
                ):
                    deferred.append(target)
                    continue
                matching_targets.append(target)
                current_batch.append(target)
                if len(current_batch) == 8 or (
                    body.size != "all" and len(matching_targets) == body.size
                ):
                    remaining = deferred + remaining[index + 1 :]
                    break
            else:
                break
        targets = matching_targets
    elif body.mode == "choice":
        candidates: list[ChoiceCandidate] = [*pool, *distractors.choice_candidates()]
        eligible: list[Word] = []
        for target in targets:
            if body.size != "all" and len(eligible) == body.size:
                break
            built = build_item(target, candidates, body.direction)
            if built is not None:
                choices[target.id] = built
                eligible.append(target)
        targets = eligible
    elif body.size != "all":
        targets = targets[: body.size]
    return targets, schedules, choices, None if targets else "not_enough_words"


async def preview(body: SessionIn, owner_id: str, db: AsyncSession) -> tuple[int, str, str | None]:
    seed = (
        body.selection_seed if body.selection_seed is not None else f"{_rng.getrandbits(128):032x}"
    )
    targets, _, _, reason = await _select_targets(body, owner_id, db, random.Random(int(seed, 16)))  # noqa: S311
    return len(targets), seed, reason


async def prepare_session(
    body: SessionIn, user: User, db: AsyncSession
) -> tuple[TrainingSession | None, list[Word], str | None]:
    """Stage a session in the caller's write transaction."""
    rng = random.Random(int(body.selection_seed, 16)) if body.selection_seed is not None else _rng  # noqa: S311
    targets, schedules, choices, reason = await _select_targets(body, user.id, db, rng)
    if reason is not None:
        return None, targets, reason
    for schedule in schedules.values():
        if schedule not in db:
            db.add(schedule)
    session = TrainingSession(
        owner_id=user.id,
        mode=body.mode,
        direction=body.direction,
        purpose=body.purpose,
        difficulty=user.difficulty,
        requested_size=str(body.size),
        include_learned=body.include_learned,
    )
    if body.mode == "matching":
        matching_targets = targets
        for offset in range(0, len(matching_targets), 8):
            batch = matching_targets[offset : offset + 8]
            options = _rng.sample([answer_side(word, "en_ru")[0] for word in batch], len(batch))
            for target in batch:
                session.items.append(
                    TrainingItem(
                        word_id=target.id,
                        word_content_version=target.content_version,
                        word_training_version=target.training_version,
                        word_progress_version=schedules[target.id].progress_version,
                        position=len(session.items),
                        prompt=target.headword,
                        options=options,
                        correct_option=options.index(answer_side(target, "en_ru")[0]),
                    )
                )
    else:
        # Keep the regular word prompts and replace at most one with a forms question.
        forms_candidates = (
            [word.id for word in targets if word.verb_forms]
            if body.include_verb_forms and body.mode == "input" and body.direction == "ru_en"
            else []
        )
        forms_word = rng.choice(forms_candidates) if forms_candidates else None
        for target in targets:
            if body.mode == "input":
                session.items.append(
                    input_item(
                        target,
                        body.direction,
                        len(session.items),
                        schedules[target.id].progress_version,
                        verb_forms=target.id == forms_word,
                    )
                )
                continue
            prompt, options, correct = choices[target.id]
            session.items.append(
                TrainingItem(
                    word_id=target.id,
                    word_content_version=target.content_version,
                    word_training_version=target.training_version,
                    word_progress_version=schedules[target.id].progress_version,
                    position=len(session.items),
                    prompt=prompt,
                    options=options,
                    correct_option=correct,
                )
            )
    db.add(session)
    return session, targets, None
