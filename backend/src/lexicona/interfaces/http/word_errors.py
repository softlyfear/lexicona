from collections.abc import Iterator
from contextlib import contextmanager

from fastapi import HTTPException, status

from lexicona.application.words import WordError


@contextmanager
def word_errors() -> Iterator[None]:
    try:
        yield
    except WordError as error:
        code = (
            status.HTTP_404_NOT_FOUND
            if error.detail in {"word_not_found", "tag_not_found"}
            else status.HTTP_409_CONFLICT
        )
        raise HTTPException(code, error.detail) from None
