"""
The read-only game API (GIP 1).

The API never writes.
"""
import os
from collections.abc import Iterator
from typing import Annotated

from fastapi import Depends, FastAPI, HTTPException, Path, Request
from fastapi.exception_handlers import request_validation_exception_handler
from fastapi.exceptions import RequestValidationError
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
from pydantic import BaseModel, ConfigDict, Field
from pydantic.alias_generators import to_camel
from sqlalchemy import select
from sqlalchemy.orm import Session

from backend.app.db import ReadOnlySessionLocal
from backend.app.env import load_env_file
from backend.app.library import (
    ErrorKind,
    LibraryError,
    LibrarySettings,
    SteamClient,
    import_library,
    lay_out_library,
    library_settings,
    steam_client,
)
from backend.app.models import Feature, Game, GameFeature, MapNeighbor, MapVersion

load_env_file()


class ApiModel(BaseModel):
    model_config = ConfigDict(alias_generator=to_camel, populate_by_name=True)


class SimilarGame(ApiModel):
    id: int
    title: str


class GameDetails(ApiModel):
    id: int
    title: str
    cover_url: str | None
    release_year: int | None
    description: str | None
    tags: list[str]
    platforms: list[str]
    rating: float | None
    rating_max: int | None
    average_playtime_hours: float | None
    store_url: str | None
    similar_games: list[SimilarGame]


class SteamLibraryRequest(ApiModel):
    steam_id: str


class LibraryCounts(ApiModel):
    owned: int
    on_map: int
    off_map: int
    not_in_dataset: int


class LibraryGame(ApiModel):
    game_id: int
    minutes: int


class SteamLibraryResponse(ApiModel):
    games: list[LibraryGame]
    counts: LibraryCounts


class LibraryMapRequest(ApiModel):
    game_ids: list[Annotated[int, Field(ge=1, le=2**63 - 1)]]


class Position(ApiModel):
    game_id: int
    x: float
    y: float


class LibraryMapResponse(ApiModel):
    map_version: str
    positions: list[Position]


def get_session() -> Iterator[Session]:
    with ReadOnlySessionLocal() as session:
        yield session


SessionDep = Annotated[Session, Depends(get_session)]
SettingsDep = Annotated[LibrarySettings, Depends(library_settings)]
SteamDep = Annotated[SteamClient, Depends(steam_client)]

# SQLite integers stop at 2**63 - 1; a larger id would fail inside the driver.
GameId = Annotated[int, Path(ge=1, le=2**63 - 1)]


CATEGORIES_THE_WEBSITE_READS_FROM_MAP_DB = ("genre",)


def scale_max(rating_scale: str) -> int:
    """'0-100' -> 100"""
    return int(rating_scale.rpartition("-")[2])


app = FastAPI(title="Video game map API")

app.add_middleware(
    CORSMiddleware,
    allow_origins=[
        origin.strip()
        for origin in os.environ.get(
            "CORS_ALLOW_ORIGINS", "http://localhost:5173,http://localhost:4173"
        ).split(",")
        if origin.strip()
    ],
    allow_methods=["GET", "POST"],
    allow_headers=["Content-Type"],
)


@app.exception_handler(LibraryError)
def library_refused(_request: Request, exc: LibraryError) -> JSONResponse:
    return JSONResponse({"detail": {"kind": exc.kind, "message": exc.message}}, status_code=exc.status)


@app.exception_handler(RequestValidationError)
async def invalid_request(request: Request, exc: RequestValidationError):
    """FastAPI's default 422 echoes the request input, and on /library that is a Steam ID (SEC 4)."""
    path = request.url.path
    if path.startswith("/library/"):
        kind = ErrorKind.INVALID_ID if path == "/library/steam" else ErrorKind.INVALID_REQUEST
        return library_refused(request, LibraryError(kind))
    return await request_validation_exception_handler(request, exc)


@app.post("/library/steam")
def steam_library(
    body: SteamLibraryRequest, session: SessionDep, steam: SteamDep, settings: SettingsDep
) -> SteamLibraryResponse:
    imported = import_library(body.steam_id, session, steam, settings)
    match = imported.match
    return SteamLibraryResponse(
        games=[LibraryGame(game_id=g.game_id, minutes=g.minutes) for g in imported.games],
        counts=LibraryCounts(
            owned=match.owned,
            on_map=len(match.on_map),
            off_map=len(match.off_map),
            not_in_dataset=len(match.not_in_dataset),
        ),
    )


@app.post("/library/map")
def library_map(
    body: LibraryMapRequest, session: SessionDep, settings: SettingsDep
) -> LibraryMapResponse:
    layout = lay_out_library(body.game_ids, session, settings)
    return LibraryMapResponse(
        map_version=layout.map_version,
        positions=[Position(game_id=g, x=x, y=y) for g, x, y in layout.positions],
    )


@app.get("/games/{game_id}")
def get_game(game_id: GameId, session: SessionDep) -> GameDetails:
    game = session.get(Game, game_id)
    if game is None:
        raise HTTPException(status_code=404, detail="Game not found")

    features = session.execute(
        select(Feature.category, Feature.display_name)
        .join(GameFeature, GameFeature.feature_id == Feature.feature_id)
        .where(
            GameFeature.game_id == game_id,
            Feature.category.not_in(CATEGORIES_THE_WEBSITE_READS_FROM_MAP_DB),
        )
        .order_by(Feature.category, Feature.display_name)
    ).all()

    neighbours = session.execute(
        select(MapNeighbor.neighbor_game_id, Game.title)
        .join(MapVersion, MapVersion.map_version_id == MapNeighbor.map_version_id)
        .join(Game, Game.game_id == MapNeighbor.neighbor_game_id)
        .where(MapVersion.is_active == 1, MapNeighbor.game_id == game_id)
        .order_by(MapNeighbor.rank)
    ).all()

    has_reviews = game.rating is not None and game.rating >= 0

    return GameDetails(
        id=game.game_id,
        title=game.title,
        cover_url=game.cover_image_url,
        release_year=game.release_year,
        description=game.description,
        tags=[name for category, name in features if category != "platform"],
        platforms=[name for category, name in features if category == "platform"],
        rating=game.rating if has_reviews else None,
        rating_max=(
            scale_max(game.rating_scale)
            if has_reviews and game.rating_scale else None
        ),
        average_playtime_hours=game.playtime_hours,
        store_url=game.store_url,
        similar_games=[SimilarGame(id=gid, title=title) for gid, title in neighbours],
    )
