from fastapi import APIRouter

from lexicona.application import tags
from lexicona.application.tags import TagOut
from lexicona.interfaces.http.deps import CurrentAuth, Db

router = APIRouter(prefix="/tags", tags=["tags"])


@router.get("")
async def list_tags(auth: CurrentAuth, db: Db) -> list[TagOut]:
    return await tags.list_tags(db, auth.user.id)
