from __future__ import annotations

import json
import logging
import os
import re
import threading
import time
from collections.abc import Callable, Iterator, Mapping, Sequence
from contextlib import contextmanager
from dataclasses import dataclass, field
from enum import StrEnum
from functools import cache
from pathlib import Path
from typing import Any
from urllib.parse import urlparse

import httpx
from sqlalchemy import select
from sqlalchemy.orm import Session
from threadpoolctl import threadpool_limits

from backend.app.models import GameSource, MapGame, MapVersion
from pipeline.config import ARTIFACTS_DIR, load_config
from pipeline.layout import layout_subset
from pipeline.map_vectors import MapVectorsUnavailable, load_map_vectors

# httpx logs every request URL at INFO, and the URL carries the key and the Steam ID.
for _noisy in ("httpx", "httpcore"):
    logging.getLogger(_noisy).setLevel(logging.WARNING)

log = logging.getLogger(__name__)

_config = load_config()
_layout_slots = threading.BoundedSemaphore(_config["personal_map"]["max_concurrent_layouts"])
_import_slots = threading.BoundedSemaphore(_config["personal_map"]["max_concurrent_imports"])

STEAM_API = "https://api.steampowered.com"
MATCH_CHUNK = 500


class ErrorKind(StrEnum):
    INVALID_ID = "invalid_id"
    PRIVATE_PROFILE = "private_profile"
    NO_MATCHES = "no_matches"
    RATE_LIMITED = "rate_limited"
    STEAM_UNAVAILABLE = "steam_unavailable"
    NOT_SET_UP = "not_set_up"
    LIBRARY_TOO_LARGE = "library_too_large"
    BUSY = "busy"
    INVALID_REQUEST = "invalid_request"


REFUSALS: dict[ErrorKind, tuple[int, str]] = {
    ErrorKind.INVALID_ID: (
        422,
        "That doesn't look like a Steam ID or profile link. Check it and try again.",
    ),
    ErrorKind.PRIVATE_PROFILE: (
        403,
        "Your Steam game list is private. Set your game details to public in Steam's "
        "privacy settings, then try again.",
    ),
    ErrorKind.NO_MATCHES: (404, "None of your Steam games are on this map."),
    ErrorKind.RATE_LIMITED: (429, "Steam is busy right now. Wait a minute, then try again."),
    ErrorKind.STEAM_UNAVAILABLE: (502, "Steam could not be reached. Try again in a moment."),
    ErrorKind.NOT_SET_UP: (503, "Steam library maps are not set up on this server yet."),
    ErrorKind.LIBRARY_TOO_LARGE: (
        413,
        "That library is too large for one map. Load your Steam library again.",
    ),
    ErrorKind.BUSY: (
        503,
        "The server is busy making other library maps. Try again in a minute.",
    ),
    ErrorKind.INVALID_REQUEST: (
        422,
        "That request wasn't valid. Reload the page and try again.",
    ),
}

_STEAM_STATUS_REFUSALS = {
    429: ErrorKind.RATE_LIMITED,
    401: ErrorKind.NOT_SET_UP,
    403: ErrorKind.NOT_SET_UP,
    400: ErrorKind.INVALID_ID,
}


@contextmanager
def _slot(slots: threading.BoundedSemaphore) -> Iterator[None]:
    if not slots.acquire(blocking=False):
        raise LibraryError(ErrorKind.BUSY)
    try:
        yield
    finally:
        slots.release()


class LibraryError(Exception):
    """The only exception this module lets out. Holds a kind and nothing from the request."""

    def __init__(self, kind: ErrorKind) -> None:
        super().__init__(kind.value)
        self.kind = kind
        self.status, self.message = REFUSALS[kind]


@dataclass(frozen=True)
class SteamId64:
    value: str = field(repr=False)


@dataclass(frozen=True)
class VanityName:
    value: str = field(repr=False)


SteamRef = SteamId64 | VanityName

_ID64 = re.compile(r"[0-9]{17}")
_VANITY = re.compile(r"[A-Za-z0-9_-]{2,32}")
_STEAM_HOSTS = ("steamcommunity.com", "www.steamcommunity.com")


def parse_steam_ref(text: str) -> SteamRef:
    """A 17-digit SteamID64, a vanity name, or a steamcommunity.com profile URL.

    Anything else is INVALID_ID.
    """
    text = text.strip()
    if text.lower().startswith(("http://", "https://")):
        parts = _profile_url_parts(text)
        if parts is None:
            raise LibraryError(ErrorKind.INVALID_ID)
        kind, text = parts
        return _id64_or_invalid(text) if kind == "profiles" else _vanity_or_invalid(text)
    if _ID64.fullmatch(text):
        return SteamId64(text)
    return _vanity_or_invalid(text)


def _profile_url_parts(url: str) -> tuple[str, str] | None:
    try:
        parsed = urlparse(url)
        host = parsed.hostname
    except ValueError:
        return None
    segments = [s for s in parsed.path.split("/") if s]
    if host not in _STEAM_HOSTS or len(segments) != 2 or segments[0] not in ("profiles", "id"):
        return None
    return segments[0], segments[1]


def _id64_or_invalid(text: str) -> SteamId64:
    if not _ID64.fullmatch(text):
        raise LibraryError(ErrorKind.INVALID_ID)
    return SteamId64(text)


def _vanity_or_invalid(text: str) -> VanityName:
    if text.isdigit() or not _VANITY.fullmatch(text):
        raise LibraryError(ErrorKind.INVALID_ID)
    return VanityName(text)


class SteamClient:
    def __init__(self, api_key: str, http: httpx.Client, clock: Callable[[], float] = time.monotonic) -> None:
        self._key = api_key
        self._http = http
        self._clock = clock

    def owned_games(self, who: SteamRef, timeout_seconds: float) -> dict[int, int]:
        """appid -> minutes played, one entry per appid. All Steam calls share `timeout_seconds`.

        Raises LibraryError: INVALID_ID (no such profile), PRIVATE_PROFILE, RATE_LIMITED,
        NOT_SET_UP (Steam rejected our key), STEAM_UNAVAILABLE (including past the deadline).
        """
        deadline = self._clock() + timeout_seconds
        if isinstance(who, VanityName):
            who = self._resolve_vanity(who, deadline)
        body = self._get(
            "/IPlayerService/GetOwnedGames/v1/",
            {"steamid": who.value, "include_played_free_games": "1"},
            deadline,
        )
        response = body.get("response")
        if not isinstance(response, dict):
            raise LibraryError(ErrorKind.STEAM_UNAVAILABLE)
        if "games" not in response and "game_count" not in response:
            raise LibraryError(ErrorKind.PRIVATE_PROFILE)
        games = response.get("games", [])
        if not isinstance(games, list):
            raise LibraryError(ErrorKind.STEAM_UNAVAILABLE)
        owned: dict[int, int] = {}
        for game in games:
            try:
                appid, minutes = int(game["appid"]), int(game.get("playtime_forever", 0))
            except (KeyError, TypeError, ValueError, AttributeError):
                raise LibraryError(ErrorKind.STEAM_UNAVAILABLE) from None
            owned[appid] = max(minutes, owned.get(appid, 0))
        return owned

    def _resolve_vanity(self, who: VanityName, deadline: float) -> SteamId64:
        body = self._get("/ISteamUser/ResolveVanityURL/v1/", {"vanityurl": who.value}, deadline)
        response = body.get("response")
        if not isinstance(response, dict):
            raise LibraryError(ErrorKind.STEAM_UNAVAILABLE)
        steam_id = response.get("steamid")
        if response.get("success") != 1 or not isinstance(steam_id, str) or not _ID64.fullmatch(steam_id):
            raise LibraryError(ErrorKind.INVALID_ID)
        return SteamId64(steam_id)

    def _get(self, path: str, params: dict[str, str], deadline: float) -> dict:
        remaining = deadline - self._clock()
        if remaining <= 0:
            raise LibraryError(ErrorKind.STEAM_UNAVAILABLE)
        failed = False
        status = 0
        body: Any = None
        try:
            with self._http.stream("GET", path, params={**params, "key": self._key}, timeout=remaining) as response:
                status = response.status_code
                if status == 200:
                    body = self._read_json(response, deadline)
        except (httpx.HTTPError, httpx.InvalidURL, ValueError):
            # Raised outside this block so the httpx error, whose .request.url holds
            # the key and Steam ID, never rides along as __context__ (SEC 2, SEC 4).
            failed = True
        if failed:
            raise LibraryError(ErrorKind.STEAM_UNAVAILABLE)
        if status != 200:
            raise LibraryError(_STEAM_STATUS_REFUSALS.get(status, ErrorKind.STEAM_UNAVAILABLE))
        if not isinstance(body, dict):
            raise LibraryError(ErrorKind.STEAM_UNAVAILABLE)
        return body

    def _read_json(self, response: httpx.Response, deadline: float) -> Any:
        """httpx times out each read, not the whole body, so this returns None once the deadline passes."""
        chunks = []
        for chunk in response.iter_bytes():
            if self._clock() > deadline:
                return None
            chunks.append(chunk)
        return json.loads(b"".join(chunks))


@dataclass(frozen=True)
class LibrarySettings:
    source_name: str
    seed: int
    layout: dict[str, Any]
    max_games: int
    tsne_min_games: int
    steam_timeout_seconds: float
    layout_threads: int
    artifacts_dir: Path


@cache
def library_settings() -> LibrarySettings:
    personal = _config["personal_map"]
    return LibrarySettings(
        source_name=_config["dataset"]["source_name"],
        seed=_config["random_seed"],
        layout=_config["layout"],
        max_games=personal["max_games"],
        tsne_min_games=personal["tsne_min_games"],
        steam_timeout_seconds=float(personal["steam_timeout_seconds"]),
        layout_threads=personal["layout_threads"],
        artifacts_dir=ARTIFACTS_DIR,
    )


def steam_client() -> Iterator[SteamClient]:
    key = os.environ.get("STEAM_API_KEY", "").strip()
    if not key:
        raise LibraryError(ErrorKind.NOT_SET_UP)
    with httpx.Client(base_url=STEAM_API) as http:
        yield SteamClient(key, http)


@dataclass(frozen=True)
class OwnedGame:
    game_id: int
    minutes: int


@dataclass(frozen=True)
class LibraryMatch:
    on_map: Mapping[int, int]
    off_map: frozenset[int]
    not_in_dataset: frozenset[int]

    @property
    def owned(self) -> int:
        return len(self.on_map) + len(self.off_map) + len(self.not_in_dataset)

    def most_played(self, limit: int) -> tuple[OwnedGame, ...]:
        """At most `limit` on-map games, most minutes first then lowest id, returned by ascending game_id."""
        best = sorted(self.on_map, key=lambda game_id: (-self.on_map[game_id], game_id))
        return tuple(OwnedGame(game_id, self.on_map[game_id]) for game_id in sorted(best[:limit]))


@dataclass(frozen=True)
class ImportedLibrary:
    match: LibraryMatch
    games: tuple[OwnedGame, ...]


@dataclass(frozen=True)
class PersonalLayout:
    map_version: str
    positions: tuple[tuple[int, float, float], ...]


def import_library(steam_id: str, session: Session, steam: SteamClient, settings: LibrarySettings) -> ImportedLibrary:
    """Reads the database and calls Steam. Writes nothing."""
    who = parse_steam_ref(steam_id)
    active, _ = _active_map(session)
    with _slot(_import_slots):
        owned = steam.owned_games(who, settings.steam_timeout_seconds)
    match = _match(session, owned, settings.source_name, active)
    if not match.on_map:
        raise LibraryError(ErrorKind.NO_MATCHES)
    return ImportedLibrary(match, match.most_played(settings.max_games))


def lay_out_library(game_ids: Sequence[int], session: Session, settings: LibrarySettings) -> PersonalLayout:
    """Positions for the given games that are on the active map (SI 1, REL 2).

    Order and duplicates in `game_ids` do not change the result. No Steam, no key, no writes.
    """
    wanted = set(game_ids)
    if len(wanted) > settings.max_games:
        raise LibraryError(ErrorKind.LIBRARY_TOO_LARGE)
    version, dataset_hash = _active_map(session)
    with _slot(_layout_slots):
        # Not a context manager: leaving one restores every pool to what it saw on entry, which
        # would undo the cap of a layout still running. OpenMP's count belongs to this thread,
        # so each layout sets its own.
        threadpool_limits(limits=settings.layout_threads)
        return _lay_out(wanted, version, dataset_hash, settings)


def _lay_out(wanted: set[int], version: str, dataset_hash: str | None, settings: LibrarySettings) -> PersonalLayout:
    try:
        vectors = load_map_vectors(version, settings.artifacts_dir)
    except MapVectorsUnavailable as exc:
        log.warning("map vectors for the active map are unusable: %s", exc)
        raise LibraryError(ErrorKind.NOT_SET_UP) from None
    if vectors.dataset_hash != dataset_hash:
        log.warning("map vectors were built from different data than map %s; rerun python -m pipeline.map_vectors", version)
        raise LibraryError(ErrorKind.NOT_SET_UP)
    ids, rows = vectors.subset(wanted)
    if len(ids) == 0:
        raise LibraryError(ErrorKind.NO_MATCHES)
    coords = layout_subset(rows, ids, settings.layout, settings.seed, settings.tsne_min_games)
    positions = tuple(
        (int(game_id), round(float(x), 6), round(float(y), 6)) for game_id, (x, y) in zip(ids, coords)
    )
    return PersonalLayout(version, positions)


def _active_map(session: Session) -> tuple[str, str | None]:
    row = session.execute(
        select(MapVersion.map_version_id, MapVersion.dataset_hash).where(MapVersion.is_active == 1)
    ).first()
    if row is None:
        raise LibraryError(ErrorKind.NOT_SET_UP)
    return row.map_version_id, row.dataset_hash


def _match(session: Session, owned: Mapping[int, int], source_name: str, active: str) -> LibraryMatch:
    appids = list(owned)
    known: dict[str, tuple[int, bool]] = {}
    for start in range(0, len(appids), MATCH_CHUNK):
        chunk = [str(appid) for appid in appids[start : start + MATCH_CHUNK]]
        rows = session.execute(
            select(GameSource.external_id, GameSource.game_id, MapGame.game_id.is_not(None))
            .outerjoin(
                MapGame,
                (MapGame.game_id == GameSource.game_id) & (MapGame.map_version_id == active),
            )
            .where(GameSource.source_name == source_name, GameSource.external_id.in_(chunk))
        ).all()
        known.update((external_id, (game_id, on_map)) for external_id, game_id, on_map in rows)

    on_map: dict[int, int] = {}
    off_map: set[int] = set()
    missing: set[int] = set()
    for appid, minutes in owned.items():
        found = known.get(str(appid))
        if found is None:
            missing.add(appid)
        elif found[1]:
            on_map[found[0]] = max(minutes, on_map.get(found[0], 0))
        else:
            off_map.add(found[0])
    return LibraryMatch(on_map, frozenset(off_map), frozenset(missing))
