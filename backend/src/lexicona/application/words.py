import unicodedata
from collections.abc import Sequence
from datetime import datetime
from typing import Annotated, Any, Literal, Self

from pydantic import (
    AfterValidator,
    BaseModel,
    BeforeValidator,
    ConfigDict,
    Field,
    StringConstraints,
    field_validator,
    model_validator,
)
from sqlalchemy import ColumnElement, func, or_, select, update
from sqlalchemy.ext.asyncio import AsyncSession

from lexicona.application.tags import (
    TagOut,
    owns_tags,
    replace_tags,
    tag_key,
    tag_name,
    tags_for_words,
)
from lexicona.domain.irregular_verbs import irregular_verb_alias_base, suggest_irregular_forms
from lexicona.domain.normalize import normalize
from lexicona.infrastructure.models import Word, WordProgress, WordTag, WordTranslation, new_id


def _blank_to_none(value: str | None) -> str | None:
    return value or None


Text200 = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=200)]
Text300 = Annotated[str, StringConstraints(strip_whitespace=True, max_length=300)]
Text2000 = Annotated[str, StringConstraints(strip_whitespace=True, max_length=2000)]
Text4000 = Annotated[str, StringConstraints(strip_whitespace=True, max_length=4000)]
Blank = AfterValidator(_blank_to_none)
WordSort = Literal[
    "created_desc", "created_asc", "headword_asc", "headword_desc", "progress_asc", "progress_desc"
]
WordState = Literal["active", "excluded", "learned", "all"]
MAX_WORD_TAGS = 20


class WordError(Exception):
    def __init__(
        self,
        detail: Literal[
            "word_not_found",
            "tag_not_found",
            "word_exists",
            "confirm_word_reset",
            "idempotency_key_conflict",
            "word_tag_limit",
        ],
    ) -> None:
        super().__init__(detail)
        self.detail = detail


class SourceRef(BaseModel):
    model_config = ConfigDict(extra="forbid")
    source_id: Literal["freedict-wikdict-eng-rus-2025.11.23"]
    entry_id: Annotated[int, Field(strict=True, gt=0)]
    field: Literal["translation", "transcription"]
    value: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=300)]


def ref_key(value: str) -> str:
    return unicodedata.normalize("NFC", value.strip())


def _single_line_form(value: object) -> object:
    if isinstance(value, str) and value and value.splitlines() != [value]:
        raise ValueError("verb forms must be single-line")
    return value


VerbFormText = Annotated[
    str,
    StringConstraints(strict=True, strip_whitespace=True, min_length=1, max_length=99),
    BeforeValidator(_single_line_form),
]


class VerbForms(BaseModel):
    model_config = ConfigDict(extra="forbid")
    past_simple: list[VerbFormText] = Field(min_length=1, max_length=10)
    past_participle: list[VerbFormText] = Field(min_length=1, max_length=10)

    @field_validator("past_simple", "past_participle")
    @classmethod
    def unique_forms(cls, value: list[str]) -> list[str]:
        for form in value:
            form.encode("utf-8")
        normalized = {normalize(form) for form in value}
        if "" in normalized or len(normalized) != len(value):
            raise ValueError("verb forms must be nonblank and unique within each tense")
        return value


class WordIn(BaseModel):
    headword: Text200
    translations: list[Text200] = Field(min_length=1, max_length=10)
    transcription: Annotated[Text300 | None, Blank] = None
    transcription_dialect: Literal["US", "UK"] | None = None
    example_en: Annotated[Text2000 | None, Blank] = None
    example_ru: Annotated[Text2000 | None, Blank] = None
    note: Annotated[Text4000 | None, Blank] = None
    tags: list[str] = Field(default_factory=list, max_length=MAX_WORD_TAGS)
    source_refs: list[SourceRef] = Field(default_factory=list, max_length=20)
    verb_forms: VerbForms | None = None

    @model_validator(mode="after")
    def valid_transcription_dialect(self) -> Self:
        if self.transcription_dialect is not None and self.transcription is None:
            raise ValueError("transcription dialect requires a transcription")
        return self

    @model_validator(mode="after")
    def valid_refs(self) -> Self:
        allowed = {ref_key(value) for value in self.translations}
        transcription = ref_key(self.transcription) if self.transcription else None
        if any(
            (
                ref_key(ref.value) not in allowed
                if ref.field == "translation"
                else ref_key(ref.value) != transcription
            )
            for ref in self.source_refs
        ):
            raise ValueError("source refs must match current field values")
        return self

    @field_validator("headword")
    @classmethod
    def meaningful_headword(cls, value: str) -> str:
        if not normalize(value):
            raise ValueError("headword must not be blank")
        return value

    @field_validator("tags")
    @classmethod
    def valid_tags(cls, value: list[str]) -> list[str]:
        names = [tag_name(name) for name in value]
        for name in names:
            name.encode("utf-8")
        if any(not name or len(name) > 80 for name in names):
            raise ValueError("tag names must contain 1..80 characters")
        if len({tag_key(name) for name in names}) != len(names):
            raise ValueError("tags must be unique")
        return names

    @field_validator("translations")
    @classmethod
    def unique_translations(cls, value: list[str]) -> list[str]:
        normalized = [normalize(text) for text in value]
        if any(not text for text in normalized):
            raise ValueError("translations must not be blank")
        if len(set(normalized)) != len(value):
            raise ValueError("translations must be unique")
        return value


class WordOut(BaseModel):
    id: str
    edit_revision: int
    tags: list[TagOut]
    headword: str
    source_refs: list[SourceRef]
    verb_forms: VerbForms | None = None
    verb_base: str | None = None
    translations: list[str]
    transcription: str | None
    transcription_dialect: Literal["US", "UK"] | None
    example_en: str | None
    example_ru: str | None
    note: str | None
    progress: int
    is_excluded: bool
    is_learned: bool
    is_reviewed: bool
    review_token: str | None
    created_at: datetime
    updated_at: datetime

    @classmethod
    def of(cls, word: Word, tags: list[TagOut]) -> WordOut:
        return cls(
            id=word.id,
            edit_revision=word.edit_revision,
            tags=tags,
            headword=word.headword,
            source_refs=word.source_refs or [],
            verb_forms=VerbForms.model_validate(word.verb_forms) if word.verb_forms else None,
            verb_base=irregular_verb_alias_base(word.headword) if word.verb_forms else None,
            translations=[t.text for t in word.translations],
            transcription=word.transcription,
            transcription_dialect=word.transcription_dialect,
            example_en=word.example_en,
            example_ru=word.example_ru,
            note=word.note,
            progress=word.progress,
            is_excluded=word.is_excluded,
            is_learned=word.is_learned,
            is_reviewed=word.is_reviewed,
            review_token=word.review_token,
            created_at=word.created_at,
            updated_at=word.updated_at,
        )


async def owned_word(db: AsyncSession, owner_id: str, word_id: str, *, fresh: bool = False) -> Word:
    query = select(Word).where(Word.id == word_id, Word.owner_id == owner_id)
    if fresh:
        query = query.execution_options(populate_existing=True)
    word = await db.scalar(query)
    if word is None:
        raise WordError("word_not_found")
    return word


async def _ensure_unique_headword(
    db: AsyncSession, owner_id: str, normalized: str, *, except_id: str | None = None
) -> None:
    """Reject a second dictionary entry with the same normalized headword.

    Existing duplicates stay editable until one is removed. A unique index would
    stop the migration on a dictionary that already contains them.
    """
    query = select(Word.id).where(Word.owner_id == owner_id, Word.normalized_headword == normalized)
    if except_id is not None:
        query = query.where(Word.id != except_id)
    if await db.scalar(query.limit(1)) is not None:
        raise WordError("word_exists")


def _forms_key(forms: dict[str, list[str]] | None) -> dict[str, frozenset[str]] | None:
    if forms is None:
        return None
    return {tense: frozenset(map(normalize, variants)) for tense, variants in forms.items()}


def _resolve_verb_forms(body: WordIn) -> dict[str, list[str]] | None:
    if "verb_forms" in body.model_fields_set:
        return body.verb_forms.model_dump() if body.verb_forms else None
    return suggest_irregular_forms(body.headword)


def _fill(word: Word, body: WordIn, verb_forms: dict[str, list[str]] | None) -> None:
    normalized_headword = normalize(body.headword)
    if (
        "transcription_dialect" in body.model_fields_set
        or normalized_headword != word.normalized_headword
        or body.transcription != ((word.transcription or "").strip() or None)
    ):
        word.transcription_dialect = body.transcription_dialect
    word.headword = body.headword
    word.normalized_headword = normalized_headword
    word.verb_forms = verb_forms
    word.transcription = body.transcription
    word.example_en = body.example_en
    word.example_ru = body.example_ru
    word.note = body.note
    candidates = (
        [ref.model_dump() for ref in body.source_refs]
        if "source_refs" in body.model_fields_set
        else (word.source_refs or [])
    )
    translations = {ref_key(value) for value in body.translations}
    transcription = ref_key(body.transcription) if body.transcription else None
    surviving: list[dict[str, object]] = []
    for ref in candidates:
        value = ref_key(str(ref["value"]))
        if (
            value in translations if ref["field"] == "translation" else value == transcription
        ) and ref not in surviving:
            surviving.append(ref)
    word.source_refs = surviving or None
    # Update rows in place: replacing them would clash on the (word_id, position) key.
    rows = word.translations
    for position, translation in enumerate(body.translations):
        if position < len(rows):
            rows[position].text = translation
            rows[position].normalized_text = normalize(translation)
        else:
            rows.append(
                WordTranslation(
                    position=position, text=translation, normalized_text=normalize(translation)
                )
            )
    del rows[len(body.translations) :]


async def list_words(
    db: AsyncSession,
    owner_id: str,
    *,
    q: str = "",
    sort: WordSort = "created_desc",
    training: WordState = "active",
    tag_ids: list[str] | None = None,
    tag_linked: bool = True,
    offset: int = 0,
    limit: int | None = None,
) -> list[Word]:
    query = select(Word).where(Word.owner_id == owner_id)
    if tag_ids:
        if not await owns_tags(db, owner_id, tag_ids):
            raise WordError("tag_not_found")
        membership = (
            select(WordTag.word_id)
            .where(
                WordTag.owner_id == owner_id,
                WordTag.word_id == Word.id,
                WordTag.tag_id.in_(tag_ids),
            )
            .exists()
        )
        query = query.where(membership if tag_linked else ~membership)
    # Learned is an explicit mark at any progress. It leaves the active list.
    if training == "learned":
        query = query.where(Word.is_learned.is_(True))
    elif training == "excluded":
        query = query.where(Word.is_excluded.is_(True))
    elif training == "active":
        query = query.where(Word.is_excluded.is_(False), Word.is_learned.is_(False))
    if needle := normalize(q):
        # Both sides are already normalized. SQLite LIKE truncates at embedded NULs.
        query = query.where(
            or_(
                func.instr(Word.normalized_headword, needle) > 0,
                Word.translations.any(func.instr(WordTranslation.normalized_text, needle) > 0),
            )
        )
    ordering: dict[WordSort, ColumnElement[Any]] = {
        "created_desc": Word.created_at.desc(),
        "created_asc": Word.created_at.asc(),
        "headword_asc": Word.normalized_headword.asc(),
        "headword_desc": Word.normalized_headword.desc(),
        "progress_asc": Word.progress.asc(),
        "progress_desc": Word.progress.desc(),
    }
    query = query.order_by(ordering[sort], Word.id.asc())
    if limit is not None:
        query = query.limit(limit).offset(offset)
    return list((await db.scalars(query)).all())


async def project_words(db: AsyncSession, owner_id: str, words: list[Word]) -> list[WordOut]:
    word_tags = await tags_for_words(db, owner_id, [word.id for word in words])
    return [WordOut.of(word, word_tags.get(word.id, [])) for word in words]


async def create_word(db: AsyncSession, owner_id: str, body: WordIn) -> Word:
    word = Word(owner_id=owner_id)
    _fill(word, body, _resolve_verb_forms(body))
    await _ensure_unique_headword(db, owner_id, word.normalized_headword)
    db.add(word)
    await db.flush()
    db.add(WordProgress(owner_id=owner_id, word_id=word.id))
    await replace_tags(db, owner_id, word.id, body.tags)
    return word


async def word_out(db: AsyncSession, owner_id: str, word: Word) -> WordOut:
    return (await project_words(db, owner_id, [word]))[0]


async def set_tag_membership(db: AsyncSession, word: Word, tag_id: str, linked: bool) -> bool:
    """Set one link for an already validated word/tag pair under the caller's write lock."""
    key = {"owner_id": word.owner_id, "word_id": word.id, "tag_id": tag_id}
    existing = await db.get(WordTag, key)
    if linked:
        if existing is not None:
            return False
        count = await db.scalar(
            select(func.count())
            .select_from(WordTag)
            .where(WordTag.owner_id == word.owner_id, WordTag.word_id == word.id)
        )
        if count is not None and count >= MAX_WORD_TAGS:
            raise WordError("word_tag_limit")
        db.add(WordTag(**key))
    else:
        if existing is None:
            return False
        await db.delete(existing)
    word.edit_revision += 1
    return True


async def word_schedule(db: AsyncSession, word: Word) -> WordProgress | None:
    return await db.get(WordProgress, {"owner_id": word.owner_id, "word_id": word.id})


def reset_word_learning(
    db: AsyncSession, word: Word, schedule: WordProgress | None, *, missing_schedule_version: int
) -> WordProgress:
    word.progress = 0
    if schedule is None:
        schedule = WordProgress(
            owner_id=word.owner_id, word_id=word.id, progress_version=missing_schedule_version
        )
        db.add(schedule)
    else:
        schedule.progress_version += 1
    schedule.stage = 0
    schedule.has_review = False
    schedule.due_at = None
    schedule.last_review_at = None
    schedule.success_streak = 0
    schedule.review_count = 0
    schedule.lapse_count = 0
    return schedule


def reset_word_progress_to(
    db: AsyncSession,
    word: Word,
    schedule: WordProgress | None,
    *,
    target_progress: int,
) -> WordProgress:
    """Explicitly restart learning while keeping a chosen visible progress score."""
    word.training_version += 1
    schedule = reset_word_learning(
        db, word, schedule, missing_schedule_version=word.training_version
    )
    word.progress = target_progress
    word.manual_score_revision += 1
    return schedule


async def replace_word(db: AsyncSession, word: Word, body: WordIn, *, confirm_reset: bool) -> None:
    owner_id = word.owner_id
    headword = normalize(body.headword)
    headword_changed = headword != word.normalized_headword
    if headword_changed:
        await _ensure_unique_headword(db, owner_id, headword, except_id=word.id)

    verb_forms = word.verb_forms
    if headword_changed or "verb_forms" in body.model_fields_set:
        verb_forms = _resolve_verb_forms(body)
    # Variant and translation order do not affect what the user has to learn.
    meaning_changed = (
        headword_changed
        or {row.normalized_text for row in word.translations}
        != {normalize(text) for text in body.translations}
        or _forms_key(verb_forms) != _forms_key(word.verb_forms)
    )
    if meaning_changed and not confirm_reset:
        raise WordError("confirm_word_reset")
    _fill(word, body, verb_forms)
    word.edit_revision += 1
    if meaning_changed:
        # A different word or meaning is a new thing to learn, with a monotonic version.
        word.content_version += 1
        reset_word_learning(
            db, word, await word_schedule(db, word), missing_schedule_version=word.content_version
        )
    if "tags" in body.model_fields_set:
        await replace_tags(db, owner_id, word.id, body.tags)


async def delete_word(db: AsyncSession, word: Word) -> None:
    await db.delete(word)


async def set_excluded(
    db: AsyncSession,
    owner_id: str,
    ids: Sequence[str],
    is_excluded: bool,
    *,
    review_token: str | None = None,
) -> None:
    await db.execute(
        update(Word)
        .where(Word.owner_id == owner_id, Word.id.in_(ids), Word.is_excluded.is_not(is_excluded))
        .values(
            is_excluded=is_excluded,
            training_version=Word.training_version + 1,
            review_token=review_token or new_id(),
        )
    )


async def set_learned(
    db: AsyncSession,
    owner_id: str,
    ids: Sequence[str],
    is_learned: bool,
    *,
    review_token: str | None = None,
) -> None:
    # Independent of progress and meaning. An open item stops scoring while marked.
    await db.execute(
        update(Word)
        .where(Word.owner_id == owner_id, Word.id.in_(ids), Word.is_learned.is_not(is_learned))
        .values(is_learned=is_learned, review_token=review_token or new_id())
    )


async def set_reviewed(
    db: AsyncSession,
    owner_id: str,
    ids: Sequence[str],
    is_reviewed: bool,
    *,
    review_token: str | None = None,
) -> None:
    # Tracks participation in the dictionary review mode, not SRS review counts.
    await db.execute(
        update(Word)
        .where(Word.owner_id == owner_id, Word.id.in_(ids), Word.is_reviewed.is_not(is_reviewed))
        .values(is_reviewed=is_reviewed, review_token=review_token or new_id())
    )
