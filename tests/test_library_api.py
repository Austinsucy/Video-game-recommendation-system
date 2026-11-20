import logging
import shutil
import subprocess
import sys
import threading
from dataclasses import replace

import httpx
import numpy as np
import pytest
from fastapi import FastAPI
from fastapi.exceptions import RequestValidationError
from fastapi.testclient import TestClient
from scipy.sparse import csr_array
from sqlalchemy import func, select
from threadpoolctl import ThreadpoolController, threadpool_info

from backend.app import library
from backend.app.library import (
    ErrorKind,
    LibraryError,
    LibrarySettings,
    SteamClient,
    SteamId64,
    VanityName,
    library_settings,
    parse_steam_ref,
    steam_client,
)
from backend.app.main import app, get_session, invalid_request
from backend.app.models import Base, GameSource
from pipeline.config import REPO_ROOT, load_config
from pipeline.map_vectors import MapVectors, map_vectors_path
from pipeline.publish import publish_map
from tests.conftest import make_clusters, make_neighbors, make_positions

KEY = "KEY-SECRET-123"
STEAM_ID = "76561198000000001"
SOURCE = "test_source"
ON_MAP = list(range(1, 13))


def appid(game_id: int) -> int:
    return 1000 + game_id


class FakeSteam:
    def __init__(self):
        self.owned = {appid(g): 60 * g for g in ON_MAP}
        self.vanity = {"gabe": STEAM_ID}
        self.status = 200
        self.body = None
        self.raises = None
        self.requests = []
        self.now = 0.0
        self.delay = 0.0

    def handler(self, request: httpx.Request) -> httpx.Response:
        self.requests.append(request)
        self.now += self.delay
        if self.raises is not None:
            raise self.raises(f"connection failed for {request.url}")
        if self.status != 200:
            return httpx.Response(self.status, text="nope")
        if self.body is not None:
            return httpx.Response(200, content=self.body)
        if request.url.path.endswith("ResolveVanityURL/v1/"):
            found = self.vanity.get(request.url.params["vanityurl"])
            return httpx.Response(200, json={"response": {"success": 1, "steamid": found} if found else {"success": 42}})
        games = [{"appid": a, "playtime_forever": m} for a, m in self.owned.items()]
        return httpx.Response(200, json={"response": {"game_count": len(games), "games": games}})

    def client(self) -> SteamClient:
        http = httpx.Client(base_url=library.STEAM_API, transport=httpx.MockTransport(self.handler))
        return SteamClient(KEY, http, clock=lambda: self.now)


@pytest.fixture
def steam():
    return FakeSteam()


@pytest.fixture
def settings(tmp_path):
    cfg = load_config()
    return LibrarySettings(
        source_name=SOURCE, seed=cfg["random_seed"], layout=cfg["layout"],
        max_games=10, tsne_min_games=5, steam_timeout_seconds=1.0,
        layout_threads=3, artifacts_dir=tmp_path,
    )


@pytest.fixture
def world(factory, settings):
    with factory() as session, session.begin():
        session.add_all(GameSource(source_name=SOURCE, external_id=str(appid(g)), game_id=g) for g in range(1, 21))
        session.add_all([
            GameSource(source_name=SOURCE, external_id="5012", game_id=12),
            GameSource(source_name="other_source", external_id=str(appid(4)), game_id=13),
        ])
    publish_map(
        "v1", make_clusters(), make_positions(ON_MAP), make_neighbors(ON_MAP),
        dataset_hash="hash-1", session_factory=factory,
    )
    dense = np.random.default_rng(1).random((len(ON_MAP), 6)) + 0.05
    MapVectors("v1", np.array(ON_MAP, dtype=np.int64), csr_array(dense), "hash-1").save(settings.artifacts_dir)
    return factory


@pytest.fixture
def client(world, steam, settings):
    def session():
        with world() as s:
            yield s

    app.dependency_overrides[get_session] = session
    app.dependency_overrides[library_settings] = lambda: settings
    app.dependency_overrides[steam_client] = lambda: steam.client()
    yield TestClient(app)
    app.dependency_overrides.clear()


def game_ids(response):
    return [g["gameId"] for g in response.json()["games"]]


def post_steam(client, steam_id=STEAM_ID):
    return client.post("/library/steam", json={"steamId": steam_id})


def refused(response):
    return response.status_code, response.json()["detail"]["kind"]


@pytest.mark.parametrize(
    ("text", "expected"),
    [
        (STEAM_ID, SteamId64(STEAM_ID)),
        (f"  {STEAM_ID} ", SteamId64(STEAM_ID)),
        ("gabelogannewell", VanityName("gabelogannewell")),
        ("a_b-9", VanityName("a_b-9")),
        (f"https://steamcommunity.com/profiles/{STEAM_ID}/", SteamId64(STEAM_ID)),
        ("https://steamcommunity.com/id/gabe", VanityName("gabe")),
        ("http://www.steamcommunity.com/id/gabe/", VanityName("gabe")),
    ],
)
def test_parse_accepts_ids_names_and_profile_urls(text, expected):
    assert parse_steam_ref(text) == expected


@pytest.mark.parametrize(
    "text",
    [
        "",
        "   ",
        "7656119800000000",
        "a b",
        "x" * 300,
        "x",
        "https://example.com/id/gabe",
        "https://steamcommunity.com.evil.com/id/gabe",
        "https://steamcommunity.com/groups/gabe",
        "https://steamcommunity.com/profiles/123",
        "javascript:alert(1)",
    ],
)
def test_parse_rejects_anything_else(text):
    with pytest.raises(LibraryError) as caught:
        parse_steam_ref(text)
    assert caught.value.kind is ErrorKind.INVALID_ID


def test_a_parsed_steam_id_never_prints():
    assert STEAM_ID not in repr(parse_steam_ref(STEAM_ID))
    assert "gabe" not in repr(parse_steam_ref("gabe"))


def test_import_buckets_and_counts(client, steam):
    steam.owned = {appid(1): 30, appid(2): 10, appid(15): 5, 9999: 1, 5012: 900, appid(12): 40}
    body = post_steam(client).json()
    assert body["games"] == [
        {"gameId": 1, "minutes": 30},
        {"gameId": 2, "minutes": 10},
        {"gameId": 12, "minutes": 900},
    ]
    assert body["counts"] == {"owned": 5, "onMap": 3, "offMap": 1, "notInDataset": 1}


def test_import_matches_only_the_configured_source(client, steam):
    steam.owned = {appid(4): 10, appid(1): 10}
    assert game_ids(post_steam(client)) == [1, 4]
    steam.owned = {appid(1): 10}
    assert post_steam(client).json()["counts"]["owned"] == 1


def test_a_game_with_two_appids_counts_once_with_its_larger_playtime(client, steam, settings):
    steam.owned = {appid(12): 10, 5012: 999, appid(1): 500}
    app.dependency_overrides[library_settings] = lambda: replace(settings, max_games=1)
    body = post_steam(client).json()
    assert body["counts"]["owned"] == 2
    assert body["games"] == [{"gameId": 12, "minutes": 999}]


def test_on_map_means_the_active_map_version(client, world, steam):
    steam.owned = {appid(g): 10 for g in (1, 15)}
    assert post_steam(client).json()["counts"] == {"owned": 2, "onMap": 1, "offMap": 1, "notInDataset": 0}
    later = list(range(9, 21))
    publish_map("v2", make_clusters(), make_positions(later), make_neighbors(later), session_factory=world)
    assert post_steam(client).json()["counts"] == {"owned": 2, "onMap": 1, "offMap": 1, "notInDataset": 0}
    assert game_ids(post_steam(client)) == [15]


def test_the_cap_keeps_the_most_played_then_the_lowest_id(client, steam, settings):
    steam.owned = {appid(1): 100, appid(2): 100, appid(3): 500, appid(4): 1}
    app.dependency_overrides[library_settings] = lambda: replace(settings, max_games=2)
    body = post_steam(client).json()
    assert body["games"] == [{"gameId": 1, "minutes": 100}, {"gameId": 3, "minutes": 500}]
    assert body["counts"]["onMap"] == 4


def test_a_vanity_name_is_resolved_before_the_library_is_asked_for(client, steam):
    assert post_steam(client, "https://steamcommunity.com/id/gabe").status_code == 200
    paths = [r.url.path for r in steam.requests]
    assert paths == ["/ISteamUser/ResolveVanityURL/v1/", "/IPlayerService/GetOwnedGames/v1/"]
    assert steam.requests[1].url.params["steamid"] == STEAM_ID
    assert steam.requests[1].url.params["include_played_free_games"] == "1"


def test_an_invalid_id_is_refused_without_calling_steam(client, steam):
    assert refused(post_steam(client, "not a steam id")) == (422, "invalid_id")
    assert steam.requests == []


def test_a_missing_key_is_refused_without_calling_steam(client, steam, monkeypatch):
    monkeypatch.delenv("STEAM_API_KEY", raising=False)
    monkeypatch.setattr(library.httpx, "Client", lambda *a, **k: pytest.fail("no request may be built"))
    app.dependency_overrides.pop(steam_client)
    assert refused(post_steam(client)) == (503, "not_set_up")
    assert steam.requests == []


def test_a_bad_steam_request_gets_the_invalid_id_422_and_echoes_nothing(client):
    for body in ({}, {"steamId": [STEAM_ID]}, {"steamId": {"id": STEAM_ID}}):
        response = client.post("/library/steam", json=body)
        assert refused(response) == (422, "invalid_id")
        assert STEAM_ID not in response.text and "input" not in response.text


def test_a_bad_map_request_echoes_nothing(client):
    response = client.post("/library/map", json={"gameIds": ["secret-text"]})
    assert "secret-text" not in response.text and "input" not in response.text


def test_a_route_added_under_library_gets_the_fixed_422_and_echoes_nothing():
    future = FastAPI()
    future.add_exception_handler(RequestValidationError, invalid_request)

    def count_games(count: int) -> int:
        return count

    future.add_api_route("/library/future", count_games, methods=["POST"])
    response = TestClient(future).post("/library/future", params={"count": "secret-text"})
    assert refused(response) == (422, "invalid_request")
    assert "secret-text" not in response.text and "input" not in response.text


def test_other_routes_keep_the_default_422(client):
    assert isinstance(client.get("/games/abc").json()["detail"], list)


def test_the_steam_route_is_post_only(client):
    assert client.get("/library/steam", params={"steamId": STEAM_ID}).status_code == 405


@pytest.mark.parametrize(
    "fault",
    [
        {},
        {"raises": httpx.ConnectError},
        {"raises": httpx.ReadTimeout},
        {"status": 429},
        {"status": 500},
        {"status": 403},
        {"body": b'{"response": {}}'},
        {"body": b"garbage"},
        {"owned": {9999: 1}},
    ],
)
def test_neither_the_key_nor_the_steam_id_reaches_a_response_or_a_log(client, steam, caplog, fault):
    caplog.set_level(logging.DEBUG)
    for name, value in fault.items():
        setattr(steam, name, value)
    for who in (STEAM_ID, f"https://steamcommunity.com/profiles/{STEAM_ID}", "gabe"):
        response = post_steam(client, who)
        assert KEY not in response.text and STEAM_ID not in response.text
    assert KEY not in caplog.text and STEAM_ID not in caplog.text
    assert "gabe" not in caplog.text


def test_a_failed_steam_call_leaves_no_trace_on_the_exception(steam):
    steam.raises = httpx.ConnectError
    with pytest.raises(LibraryError) as caught:
        steam.client().owned_games(SteamId64(STEAM_ID), 1.0)
    error = caught.value
    assert error.__context__ is None and error.__cause__ is None
    assert KEY not in repr(error) and STEAM_ID not in repr(error)
    assert KEY not in str(error) and STEAM_ID not in str(error)


def post_map(client, ids):
    return client.post("/library/map", json={"gameIds": ids})


def xy(response):
    return [(p["gameId"], p["x"], p["y"]) for p in response.json()["positions"]]


def test_the_same_library_in_any_order_with_duplicates_gives_the_same_positions(client):
    ids = [1, 2, 3, 4, 5, 6, 7, 8]
    first = post_map(client, ids)
    shuffled = post_map(client, [8, 3, 1, 6, 2, 7, 4, 5, 3, 3, 8])
    assert first.status_code == 200
    assert [g for g, _, _ in xy(first)] == ids
    for (_, x1, y1), (_, x2, y2) in zip(xy(first), xy(shuffled)):
        assert x1 == pytest.approx(x2, abs=1e-6) and y1 == pytest.approx(y2, abs=1e-6)


def test_games_not_on_the_active_map_are_skipped(client):
    response = post_map(client, [1, 2, 3, 15, 999])
    assert [g for g, _, _ in xy(response)] == [1, 2, 3]
    assert response.json()["mapVersion"] == "v1"


def test_a_missing_vectors_file_does_not_leak_its_path(client, settings):
    map_vectors_path("v1", settings.artifacts_dir).unlink()
    assert str(settings.artifacts_dir) not in post_map(client, [1, 2, 3]).text


def test_vectors_saved_for_another_version_are_not_used(client, settings):
    path = map_vectors_path("v1", settings.artifacts_dir)
    v2 = MapVectors("v2", np.array([1, 2], dtype=np.int64), csr_array(np.eye(2)), "hash-1").save(settings.artifacts_dir)
    path.unlink()
    assert refused(post_map(client, [1, 2])) == (503, "not_set_up")
    shutil.copy(v2, path)
    assert refused(post_map(client, [1, 2])) == (503, "not_set_up")


def test_one_game_is_placed_at_the_origin(client):
    assert xy(post_map(client, [4])) == [(4, 0.0, 0.0)]


def row_counts(factory):
    with factory() as session:
        return {t.name: session.scalar(select(func.count()).select_from(t)) for t in Base.metadata.sorted_tables}


def test_neither_route_writes_to_the_database(client, world, steam):
    before = row_counts(world)
    assert post_steam(client).status_code == 200
    assert post_map(client, [1, 2, 3, 4, 5, 6]).status_code == 200
    post_steam(client, "bad id")
    post_map(client, [15])
    assert row_counts(world) == before


def test_a_json_post_preflight_from_an_allowed_origin_is_answered(client):
    response = client.options(
        "/library/steam",
        headers={
            "Origin": "http://localhost:5173",
            "Access-Control-Request-Method": "POST",
            "Access-Control-Request-Headers": "content-type",
        },
    )
    assert response.status_code == 200
    assert response.headers["access-control-allow-origin"] == "http://localhost:5173"
    assert "POST" in response.headers["access-control-allow-methods"]


def test_game_details_work_with_no_key_and_no_artifact(factory, monkeypatch, tmp_path):
    monkeypatch.delenv("STEAM_API_KEY", raising=False)

    def session():
        with factory() as s:
            yield s

    app.dependency_overrides[get_session] = session
    try:
        response = TestClient(app).get("/games/1")
    finally:
        app.dependency_overrides.clear()
    assert response.status_code == 200
    assert response.json()["title"] == "Game 1"


def test_the_api_does_not_import_the_offline_pipeline():
    code = (
        "import sys, backend.app.main\n"
        "offline = ('pipeline.build_map', 'pipeline.publish', 'pipeline.export_map')\n"
        "print([m for m in offline if m in sys.modules])\n"
    )
    done = subprocess.run([sys.executable, "-c", code], cwd=REPO_ROOT, capture_output=True, text=True, check=True)
    assert done.stdout.strip() == "[]"


def exhaust(monkeypatch, name):
    full = threading.BoundedSemaphore(1)
    full.acquire()
    monkeypatch.setattr(library, name, full)


def steam_call(steam_id=STEAM_ID, **fault):
    def trigger(client, steam, settings, monkeypatch):
        for name, value in fault.items():
            setattr(steam, name, value)
        return post_steam(client, steam_id)

    return trigger


def map_of(*game_ids):
    return lambda client, steam, settings, monkeypatch: post_map(client, list(game_ids))


def no_key(client, steam, settings, monkeypatch):
    monkeypatch.delenv("STEAM_API_KEY", raising=False)
    app.dependency_overrides.pop(steam_client)
    return post_steam(client)


def over_the_cap(client, steam, settings, monkeypatch):
    return post_map(client, list(range(1, settings.max_games + 2)))


def no_free_layout_slot(client, steam, settings, monkeypatch):
    exhaust(monkeypatch, "_layout_slots")
    return post_map(client, [1, 2, 3])


def vectors_from_other_data(client, steam, settings, monkeypatch):
    MapVectors("v1", np.array(ON_MAP, dtype=np.int64), csr_array(np.eye(len(ON_MAP))), "other-hash").save(
        settings.artifacts_dir
    )
    return post_map(client, [1, 2, 3])


def no_vectors_file(client, steam, settings, monkeypatch):
    map_vectors_path("v1", settings.artifacts_dir).unlink()
    return post_map(client, [1, 2, 3])


REFUSALS_BY_SCENARIO = [
    ("not a steam id", steam_call("not a steam id"), 422, "invalid_id"),
    ("unknown vanity name", steam_call("nobody-here"), 422, "invalid_id"),
    ("steam status 400", steam_call(status=400), 422, "invalid_id"),
    ("private profile", steam_call(body=b'{"response": {}}'), 403, "private_profile"),
    ("no steam games on the map", steam_call(owned={9999: 1}), 404, "no_matches"),
    ("empty library on the map", map_of(15, 16), 404, "no_matches"),
    ("no library at all", map_of(), 404, "no_matches"),
    ("steam status 429", steam_call(status=429), 429, "rate_limited"),
    ("steam status 500", steam_call(status=500), 502, "steam_unavailable"),
    ("steam timeout", steam_call(raises=httpx.ReadTimeout), 502, "steam_unavailable"),
    ("one call outlasts the deadline", steam_call(delay=2.0), 502, "steam_unavailable"),
    ("steam answers html", steam_call(body=b"<html>oops</html>"), 502, "steam_unavailable"),
    ("steam answers a list", steam_call(body=b"[1, 2]"), 502, "steam_unavailable"),
    ("steam answers a bad response", steam_call(body=b'{"response": 5}'), 502, "steam_unavailable"),
    (
        "steam games is a string",
        steam_call(body=b'{"response": {"game_count": 1, "games": "none"}}'),
        502,
        "steam_unavailable",
    ),
    (
        "steam games is an object",
        steam_call(body=b'{"response": {"game_count": 1, "games": {"appid": 1}}}'),
        502,
        "steam_unavailable",
    ),
    ("no api key", no_key, 503, "not_set_up"),
    ("steam status 401", steam_call(status=401), 503, "not_set_up"),
    ("steam status 403", steam_call(status=403), 503, "not_set_up"),
    ("no vectors file", no_vectors_file, 503, "not_set_up"),
    ("vectors from other data", vectors_from_other_data, 503, "not_set_up"),
    ("more games than the cap", over_the_cap, 413, "library_too_large"),
    ("no free layout slot", no_free_layout_slot, 503, "busy"),
    ("game ids that are text", map_of("secret-text"), 422, "invalid_request"),
]


def test_the_refusal_table_covers_every_error_kind():
    assert {kind for _, _, _, kind in REFUSALS_BY_SCENARIO} == {k.value for k in ErrorKind}


@pytest.mark.parametrize(
    ("trigger", "status", "kind"),
    [pytest.param(*row[1:], id=row[0]) for row in REFUSALS_BY_SCENARIO],
)
def test_each_refusal_reaches_the_client_with_its_status_and_kind(
    client, steam, settings, monkeypatch, trigger, status, kind
):
    response = trigger(client, steam, settings, monkeypatch)
    assert refused(response) == (status, kind)
    message = response.json()["detail"]["message"]
    assert isinstance(message, str) and message.strip()


@pytest.mark.parametrize(
    ("slots", "request_"),
    [
        ("_layout_slots", lambda client: post_map(client, [1, 2, 3])),
        ("_import_slots", lambda client: post_steam(client)),
    ],
)
def test_a_full_server_answers_busy_at_once_and_still_serves_game_details(client, monkeypatch, slots, request_):
    exhaust(monkeypatch, slots)
    assert refused(request_(client)) == (503, "busy")
    assert client.get("/games/1").status_code == 200


@pytest.mark.parametrize(
    ("slots", "request_"),
    [
        ("_layout_slots", lambda client: post_map(client, [15])),
        ("_import_slots", lambda client: post_steam(client, "nobody-here")),
    ],
)
def test_a_failed_request_gives_its_slot_back(client, monkeypatch, slots, request_):
    monkeypatch.setattr(library, slots, threading.BoundedSemaphore(1))
    assert refused(request_(client))[1] != "busy"
    assert refused(request_(client))[1] != "busy"


def test_a_request_that_is_not_valid_never_takes_a_slot(client, monkeypatch):
    exhaust(monkeypatch, "_import_slots")
    assert refused(post_steam(client, "not a steam id")) == (422, "invalid_id")


def test_the_whole_steam_import_shares_one_deadline(client, steam):
    steam.delay = 0.6
    assert refused(post_steam(client, "gabe")) == (502, "steam_unavailable")
    assert len(steam.requests) == 2


def test_a_spent_deadline_makes_no_steam_call(steam):
    with pytest.raises(LibraryError) as caught:
        steam.client().owned_games(SteamId64(STEAM_ID), 0)
    assert caught.value.kind is ErrorKind.STEAM_UNAVAILABLE
    assert steam.requests == []


@pytest.fixture
def uncapped_pools(settings):
    """Every thread pool above the configured cap, put back as it was afterwards."""
    pools = ThreadpoolController().lib_controllers
    before = [(pool, pool.num_threads) for pool in pools]
    for pool in pools:
        pool.set_num_threads(settings.layout_threads + 1)
    yield
    for pool, count in before:
        pool.set_num_threads(count)


def test_a_layout_caps_every_thread_pool_at_the_configured_count(client, settings, monkeypatch, uncapped_pools):
    seen = []
    real = library.layout_subset

    def record(*args, **kwargs):
        seen.append({i["num_threads"] for i in threadpool_info()})
        return real(*args, **kwargs)

    monkeypatch.setattr(library, "layout_subset", record)
    assert post_map(client, [1, 2, 3, 4, 5, 6]).status_code == 200
    assert seen == [{settings.layout_threads}]


def test_the_blas_cap_holds_after_a_layout_finishes(client, settings, uncapped_pools):
    assert post_map(client, [1, 2, 3, 4, 5, 6]).status_code == 200
    blas = {pool["num_threads"] for pool in threadpool_info() if pool["user_api"] == "blas"}
    assert blas == {settings.layout_threads}


def test_overlapping_layouts_both_run_under_the_cap(client, settings, monkeypatch, uncapped_pools):
    seen = []
    arrivals = []
    first_done = threading.Event()
    second_inside = threading.Event()
    real = library.layout_subset

    def record(*args, **kwargs):
        arrivals.append(None)
        if len(arrivals) == 1:
            assert second_inside.wait(10)
        else:
            second_inside.set()
            assert first_done.wait(10)
        seen.append({pool["num_threads"] for pool in threadpool_info()})
        return real(*args, **kwargs)

    monkeypatch.setattr(library, "layout_subset", record)
    codes = []

    def layout(ids, finished=None):
        codes.append(post_map(client, ids).status_code)
        if finished:
            finished.set()

    first = threading.Thread(target=layout, args=([1, 2, 3, 4, 5, 6], first_done))
    second = threading.Thread(target=layout, args=([2, 3, 4, 5, 6, 7],))
    first.start()
    while not arrivals:
        first.join(0.01)
    second.start()
    first.join(20)
    second.join(20)
    assert codes == [200, 200]
    assert seen == [{settings.layout_threads}] * 2
