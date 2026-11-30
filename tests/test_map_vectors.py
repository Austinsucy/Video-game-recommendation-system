import copy
import json
import shutil
from functools import partial

import numpy as np
import pytest
from scipy.sparse import csr_array
from sqlalchemy import create_engine, text
from sqlalchemy.orm import sessionmaker

from backend.app.models import Base, Game
from pipeline import build_map, map_vectors, publish
from pipeline.build_map import build_map as build_map_from_corpus
from pipeline.config import load_config
from pipeline.map_vectors import (
    MapVectors,
    MapVectorsUnavailable,
    build_map_vectors,
    load_map_vectors,
    map_vectors_path,
)
from pipeline.vectorize import corpus_hash, load_corpus_for, positioned_vectors

N_GAMES = 20
TAGLESS = 3


@pytest.fixture
def vectors() -> MapVectors:
    dense = np.array([[1.0, 0, 0.5], [0, 2.0, 0], [0.3, 0.3, 0.3], [0, 0, 1.0]])
    return MapVectors("v-test", np.array([2, 5, 9, 11], dtype=np.int64), csr_array(dense), "hash-1")


def test_save_then_load_round_trips(vectors, tmp_path):
    vectors.save(tmp_path)
    loaded = load_map_vectors("v-test", tmp_path)
    assert loaded.map_version == "v-test"
    assert loaded.dataset_hash == "hash-1"
    assert loaded.game_ids.tolist() == [2, 5, 9, 11]
    assert np.array_equal(loaded.matrix.toarray(), vectors.matrix.toarray())


def test_load_refuses_a_missing_file(tmp_path):
    with pytest.raises(MapVectorsUnavailable):
        load_map_vectors("v-test", tmp_path)


def test_load_refuses_a_file_renamed_to_another_version(vectors, tmp_path):
    saved = vectors.save(tmp_path)
    shutil.copy(saved, map_vectors_path("v-other", tmp_path))
    with pytest.raises(MapVectorsUnavailable):
        load_map_vectors("v-other", tmp_path)


def test_load_refuses_a_corrupt_file(tmp_path):
    map_vectors_path("v-test", tmp_path).write_bytes(b"not an npz file")
    with pytest.raises(MapVectorsUnavailable):
        load_map_vectors("v-test", tmp_path)


def test_load_refuses_a_file_with_unsorted_ids(vectors, tmp_path):
    bad = MapVectors("v-test", np.array([5, 2, 9, 11], dtype=np.int64), vectors.matrix, "hash-1")
    bad.save(tmp_path)
    with pytest.raises(MapVectorsUnavailable):
        load_map_vectors("v-test", tmp_path)


def test_saved_file_is_world_readable(vectors, tmp_path):
    assert vectors.save(tmp_path).stat().st_mode & 0o777 == 0o644


def test_load_refuses_a_format_1_file_and_says_how_to_rebuild(vectors, tmp_path):
    path = vectors.save(tmp_path)
    with np.load(path) as z:
        fields = {name: z[name] for name in z.files if name != "dataset_hash"}
    np.savez(path, **{**fields, "format": np.array(1)})
    with pytest.raises(MapVectorsUnavailable, match="python -m pipeline.map_vectors"):
        load_map_vectors("v-test", tmp_path)


def test_load_refuses_a_file_whose_format_is_not_a_number(vectors, tmp_path):
    path = vectors.save(tmp_path)
    with np.load(path) as z:
        fields = {name: z[name] for name in z.files}
    np.savez(path, **{**fields, "format": np.array([1, 2])})
    with pytest.raises(MapVectorsUnavailable):
        load_map_vectors("v-test", tmp_path)


def test_load_refuses_an_empty_indptr(vectors, tmp_path):
    path = vectors.save(tmp_path)
    with np.load(path) as z:
        fields = {name: z[name] for name in z.files}
    np.savez(path, **{**fields, "indptr": np.array([], dtype=fields["indptr"].dtype)})
    with pytest.raises(MapVectorsUnavailable):
        load_map_vectors("v-test", tmp_path)


def test_main_points_at_the_embeddings_requirements_when_sentence_transformers_is_missing(monkeypatch):
    def missing(*args, **kwargs):
        raise ModuleNotFoundError("No module named 'sentence_transformers'", name="sentence_transformers")

    monkeypatch.setattr(map_vectors, "build_map_vectors", missing)
    with pytest.raises(SystemExit, match="requirements-embeddings.txt"):
        map_vectors.main([])


def test_main_does_not_hide_another_missing_module(monkeypatch):
    def missing(*args, **kwargs):
        raise ModuleNotFoundError("No module named 'scipy'", name="scipy")

    monkeypatch.setattr(map_vectors, "build_map_vectors", missing)
    with pytest.raises(ModuleNotFoundError):
        map_vectors.main([])


def test_a_regenerated_file_is_seen(vectors, tmp_path):
    vectors.save(tmp_path)
    assert load_map_vectors("v-test", tmp_path).dataset_hash == "hash-1"
    MapVectors("v-test", vectors.game_ids, vectors.matrix, "hash-2").save(tmp_path)
    assert load_map_vectors("v-test", tmp_path).dataset_hash == "hash-2"


def test_a_file_built_after_a_refusal_is_seen(vectors, tmp_path):
    with pytest.raises(MapVectorsUnavailable):
        load_map_vectors("v-test", tmp_path)
    vectors.save(tmp_path)
    assert load_map_vectors("v-test", tmp_path).game_ids.tolist() == [2, 5, 9, 11]


def test_a_failed_save_keeps_the_previous_file_and_leaves_no_temp_file(vectors, tmp_path, monkeypatch):
    path = vectors.save(tmp_path)
    before = path.read_bytes()

    def explode(*args, **kwargs):
        raise OSError("disk full")

    monkeypatch.setattr(map_vectors.np, "savez", explode)
    with pytest.raises(OSError):
        vectors.save(tmp_path)
    assert path.read_bytes() == before
    assert [p.name for p in tmp_path.iterdir()] == [path.name]


def test_subset_returns_sorted_unique_ids_and_aligned_rows(vectors):
    ids, rows = vectors.subset([11, 2, 2, 777, 9])
    assert ids.tolist() == [2, 9, 11]
    assert np.array_equal(rows, vectors.matrix.toarray()[[0, 2, 3]])


def test_subset_of_nothing_on_the_map_is_empty(vectors):
    ids, rows = vectors.subset([1, 3])
    assert len(ids) == 0 and len(rows) == 0


@pytest.fixture
def cfg() -> dict:
    cfg = copy.deepcopy(load_config())
    cfg["vectorization"]["method"] = "votes_log"
    cfg["cluster_count"] = 3
    return cfg


@pytest.fixture
def games_db(tmp_path):
    path = tmp_path / "games.db"
    engine = create_engine(f"sqlite:///{path}")
    Base.metadata.create_all(engine)
    rng = np.random.default_rng(0)
    with sessionmaker(engine)() as session, session.begin():
        for i in range(1, N_GAMES + 1):
            tags = {}
            if i != TAGLESS:
                group = i % 3
                for tag in rng.choice(np.arange(group * 4, group * 4 + 4), 3, replace=False):
                    tags[f"tag{tag:02d}"] = int(rng.integers(50, 500))
            session.add(Game(
                game_id=i, title=f"Game {i}", title_search=f"game {i}",
                raw_tags_json=json.dumps(tags),
            ))
    return path, sessionmaker(engine)


def publish_active(games_db, cfg, version="v-test"):
    path, make_session = games_db
    corpus = load_corpus_for(path, cfg)
    built = build_map_from_corpus(corpus, cfg)
    publish.publish_map(
        version, built.clusters, built.positions, built.neighbors,
        dataset_hash=corpus_hash(corpus), config_snapshot={**cfg, "map_version": version},
        session_factory=make_session,
    )
    return corpus


def test_build_equals_the_positioned_vectors_of_the_published_snapshot(games_db, cfg):
    assert load_config()["vectorization"]["method"] != "votes_log"
    corpus = publish_active(games_db, cfg)
    built = build_map_vectors(games_db[0])
    game_ids, vectors = positioned_vectors(corpus, cfg)
    assert built.map_version == "v-test"
    assert built.dataset_hash == corpus_hash(corpus)
    assert built.game_ids.tolist() == game_ids.tolist()
    assert TAGLESS not in built.game_ids
    assert np.allclose(built.matrix.toarray(), vectors)


def test_build_refuses_when_games_changed_since_publish(games_db, cfg):
    publish_active(games_db, cfg)
    _, make_session = games_db
    with make_session() as session, session.begin():
        session.get(Game, 1).description = "edited after publish"
    with pytest.raises(MapVectorsUnavailable, match="changed since"):
        build_map_vectors(games_db[0])


def test_build_refuses_when_no_map_is_active(games_db):
    with pytest.raises(MapVectorsUnavailable, match="active"):
        build_map_vectors(games_db[0])


def test_build_refuses_when_the_map_covers_other_games(games_db, cfg):
    publish_active(games_db, cfg)
    _, make_session = games_db
    with make_session() as session, session.begin():
        session.execute(text("DELETE FROM map_neighbors WHERE game_id = 1 OR neighbor_game_id = 1"))
        session.execute(text("DELETE FROM map_games WHERE game_id = 1"))
    with pytest.raises(MapVectorsUnavailable, match="do not cover"):
        build_map_vectors(games_db[0])


def test_publishing_saves_the_vectors_for_the_new_version(games_db, cfg, tmp_path, monkeypatch):
    path, make_session = games_db
    out = tmp_path / "artifacts"
    monkeypatch.setattr(build_map, "load_config", lambda: cfg)
    monkeypatch.setattr(build_map, "DB_PATH", path)
    monkeypatch.setattr(build_map, "ARTIFACTS_DIR", out)
    monkeypatch.setattr(build_map, "export_map_db", lambda *a: None)
    monkeypatch.setattr(publish, "publish_map", partial(publish.publish_map, session_factory=make_session))
    build_map.main(["--publish", "--version-id", "v-main"])
    loaded = load_map_vectors("v-main", out)
    game_ids, vectors = positioned_vectors(load_corpus_for(path, cfg), cfg)
    assert loaded.map_version == "v-main"
    assert loaded.dataset_hash == corpus_hash(load_corpus_for(path, cfg))
    assert TAGLESS not in loaded.game_ids
    assert loaded.game_ids.tolist() == game_ids.tolist()
    assert np.allclose(loaded.matrix.toarray(), vectors)
