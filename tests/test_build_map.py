"""Behaviour of the map builder (GM 1, REL 2)."""
import copy
import math

import numpy as np
import pytest
from sqlalchemy import select

from backend.app.db import DB_PATH
from backend.app.models import MapGame, MapVersion
from pipeline import publish
from pipeline.build_map import (
    assign_clusters,
    build_map,
    main,
    neighbors_kept_on_map,
    nearest_neighbors,
)
from pipeline import layout as layout_module
from pipeline.layout import layout_2d, layout_subset, separate_collisions
from pipeline.config import CON3_MAX_GAMES, alias_lookup, load_config, vectorization_params
from pipeline.vectorize import TagCorpus, load_corpus, vectorize
from tests.conftest import N_GAMES, no_features, order_from_votes

N_TAGS = 12


@pytest.fixture
def cfg() -> dict:
    cfg = copy.deepcopy(load_config())
    cfg["vectorization"]["method"] = "votes_log"
    cfg["cluster_count"] = 3
    return cfg


@pytest.fixture
def corpus() -> TagCorpus:
    """20 games in 3 loose groups. Games 5 and 6 have identical tag votes."""
    rng = np.random.default_rng(0)
    votes = np.zeros((N_GAMES, N_TAGS))
    for i in range(N_GAMES):
        group = i % 3
        own = rng.choice(np.arange(group * 4, group * 4 + 4), 3, replace=False)
        votes[i, own] = rng.integers(50, 500, size=3)
        votes[i, rng.integers(0, N_TAGS)] += rng.integers(1, 20)
    votes[5] = votes[4]
    return TagCorpus(
        game_ids=np.arange(1, N_GAMES + 1),
        titles=[f"Game {i}" for i in range(1, N_GAMES + 1)],
        tags=[f"tag{j:02d}" for j in range(N_TAGS)],
        votes=votes,
        order=order_from_votes(votes),
        descriptions=["" for _ in range(N_GAMES)],
        features=no_features(N_GAMES),
    )


def test_building_twice_gives_the_same_map(corpus, cfg):
    first, second = build_map(corpus, cfg), build_map(corpus, cfg)
    assert first.neighbors == second.neighbors
    assert first.clusters == second.clusters
    assert [p["cluster_id"] for p in first.positions] == [
        p["cluster_id"] for p in second.positions
    ]
    for a, b in zip(first.positions, second.positions):
        assert a["x"] == pytest.approx(b["x"], abs=1e-6)
        assert a["y"] == pytest.approx(b["y"], abs=1e-6)


def test_map_publishes_into_the_database(corpus, cfg, factory):
    build = build_map(corpus, cfg)
    publish.publish_map(
        "v-test",
        build.clusters,
        build.positions,
        build.neighbors,
        session_factory=factory,
    )
    with factory() as s:
        assert s.get(MapVersion, "v-test").is_active == 1
        assert len(s.scalars(select(MapGame)).all()) == N_GAMES


def test_games_with_no_tags_are_left_off_the_map(corpus, cfg):
    tagless = [2, 7]
    corpus.votes[tagless] = 0
    corpus.order[tagless] = order_from_votes(corpus.votes[tagless])
    build = build_map(corpus, cfg)
    on_map = {p["game_id"] for p in build.positions}
    assert on_map == set(corpus.game_ids.tolist()) - set(corpus.game_ids[tagless].tolist())
    assert all(n["game_id"] in on_map and n["neighbor_game_id"] in on_map for n in build.neighbors)


def test_neighbours_exclude_self_and_are_sorted_best_first(corpus, cfg):
    build = build_map(corpus, cfg)
    by_game: dict[int, list[dict]] = {}
    for n in build.neighbors:
        by_game.setdefault(n["game_id"], []).append(n)
    assert len(by_game) == N_GAMES
    for game_id, rows in by_game.items():
        assert len(rows) == cfg["layout"]["neighbor_count"]
        assert [r["rank"] for r in rows] == list(range(1, len(rows) + 1))
        assert game_id not in {r["neighbor_game_id"] for r in rows}
        scores = [r["similarity_score"] for r in rows]
        assert scores == sorted(scores, reverse=True)
        assert all(type(s) is float for s in scores)


def test_equal_similarity_is_broken_by_game_id():
    # Games 10, 20, 30 are identical, so game 40 sees them as an exact tie.
    unit = np.array([1.0, 0.0])
    vectors = np.array([unit, unit, unit, [0.0, 1.0]])
    ids = np.array([10, 20, 30, 40])
    rows = [r for r in nearest_neighbors(vectors, ids, 3) if r["game_id"] == 40]
    assert [r["neighbor_game_id"] for r in rows] == [10, 20, 30]


def test_identical_games_end_up_apart_deterministically(corpus, cfg):
    min_distance = cfg["layout"]["collision_min_distance"]
    first, second = build_map(corpus, cfg), build_map(corpus, cfg)
    assert first.collisions_moved >= 2
    pos = {p["game_id"]: (p["x"], p["y"]) for p in first.positions}
    assert math.dist(pos[5], pos[6]) >= min_distance
    assert first.positions == second.positions


def test_separate_collisions_spreads_a_stack_and_leaves_others_alone():
    coords = np.array([[0.0, 0.0]] * 4 + [[50.0, 50.0]])
    ids = np.array([4, 3, 2, 1, 9])
    out, moved = separate_collisions(coords, ids, 1.0)
    assert moved == 4
    np.testing.assert_array_equal(out[4], coords[4])
    for i in range(4):
        for j in range(i + 1, 4):
            assert math.dist(out[i], out[j]) >= 1.0
    again, _ = separate_collisions(coords, ids, 1.0)
    np.testing.assert_array_equal(out, again)


def test_separation_keeps_a_ring_away_from_a_point_just_outside_the_group():
    # Two coincident games form a ring of radius ~0.5; the third sits 1.2 from
    # the pair's centre, so it starts outside the group but lands inside the ring's reach.
    coords = np.array([[0.0, 0.0], [0.0, 0.0], [1.2, 0.0]])
    out, _ = separate_collisions(coords, np.array([1, 2, 3]), 1.0)
    for i in range(3):
        for j in range(i + 1, 3):
            assert math.dist(out[i], out[j]) >= 1.0


def test_every_game_has_exactly_one_known_cluster(corpus, cfg):
    build = build_map(corpus, cfg)
    cluster_ids = {c["cluster_id"] for c in build.clusters}
    assert len(build.positions) == N_GAMES
    assert {p["game_id"] for p in build.positions} == set(corpus.game_ids.tolist())
    assert all(p["cluster_id"] in cluster_ids for p in build.positions)
    assert sum(build.cluster_sizes) == N_GAMES
    assert all(c["display_name"] == f"Cluster {c['cluster_id']}" for c in build.clusters)
    assert len({c["color"] for c in build.clusters}) == len(build.clusters)


def test_coordinates_are_scaled_to_the_configured_extent(corpus, cfg):
    build = build_map(corpus, cfg)
    peak = max(max(abs(p["x"]), abs(p["y"])) for p in build.positions)
    assert peak == pytest.approx(cfg["layout"]["coordinate_extent"], rel=0.05)


def test_clusters_separate_groups_that_the_2d_layout_merges():
    # Groups a and b differ only along a low-variance axis that PCA drops.
    rng = np.random.default_rng(1)

    def blob(centre):
        return rng.normal(centre, 0.02, size=(10, 3))

    a, b = blob([5, 0, 0]), blob([5, 0, 0.5])
    far = [blob([-5, 4, 0]), blob([-5, -4, 0])]
    vectors = np.vstack([a, b, *far])
    labels = assign_clusters(vectors, 4, n_init=10, seed=42)
    assert len(set(labels[:10])) == 1 and len(set(labels[10:20])) == 1
    assert labels[0] != labels[10]

    coords = layout_2d(vectors, {"method": "pca", "coordinate_extent": 1000.0}, seed=42)
    gap_2d = np.linalg.norm(coords[:10].mean(axis=0) - coords[10:20].mean(axis=0))
    assert gap_2d < 10.0  # under 1% of the extent: the layout cannot tell them apart


@pytest.mark.skipif(not DB_PATH.exists(), reason="run `python -m pipeline.ingest` first")
def test_real_database_dry_build_validates():
    cfg = load_config()
    corpus = load_corpus(DB_PATH, alias_lookup(load_config()))
    # test/full-90k-database only: a full-catalogue build embeds ~90,000
    # descriptions and runs t-SNE on ~73,000 games, which takes minutes. Run it
    # with `python -m pipeline.build_map` instead of on every test run.
    if len(corpus.game_ids) > CON3_MAX_GAMES:
        pytest.skip(
            f"{len(corpus.game_ids):,} games is over {CON3_MAX_GAMES:,} (CON 3); "
            "a build this size is too slow for the test suite, run `python -m pipeline.build_map`"
        )
    build = build_map(corpus, cfg)
    publish.validate(
        build.clusters,
        build.positions,
        build.neighbors,
        set(corpus.game_ids.tolist()),
        max_games=cfg["max_map_games"],
    )
    assert len(build.clusters) == cfg["cluster_count"]


def test_tsne_keeps_more_true_neighbours_close_than_pca():
    rng = np.random.default_rng(0)
    centres = rng.normal(size=(8, 40))
    vectors = np.vstack([rng.normal(c, 0.3, size=(25, 40)) for c in centres])
    vectors /= np.linalg.norm(vectors, axis=1, keepdims=True)
    kept = {
        method: neighbors_kept_on_map(
            layout_2d(vectors, {"method": method, "coordinate_extent": 1000.0, "tsne_perplexity": 30}, seed=42),
            vectors,
            10,
        )
        for method in ("pca", "tsne")
    }
    assert kept["tsne"] > kept["pca"]


def test_tsne_layout_is_reproducible():
    rng = np.random.default_rng(1)
    vectors = rng.normal(size=(60, 12))
    vectors /= np.linalg.norm(vectors, axis=1, keepdims=True)
    layout = {"method": "tsne", "coordinate_extent": 1000.0, "tsne_perplexity": 15}
    np.testing.assert_array_equal(layout_2d(vectors, layout, seed=42), layout_2d(vectors, layout, seed=42))


def test_points_exactly_min_distance_apart_are_not_close():
    coords = np.array([[0.0, 0.0], [1.0, 0.0], [2.5, 0.0]])
    out, moved = separate_collisions(coords, np.array([1, 2, 3]), 1.0)
    assert moved == 0
    np.testing.assert_array_equal(out, coords)


def test_a_chain_of_close_points_is_one_group():
    coords = np.array([[0.0, 0.0], [0.9, 0.0], [1.8, 0.0], [50.0, 0.0]])
    out, moved = separate_collisions(coords, np.array([1, 2, 3, 4]), 1.0)
    assert moved == 3
    np.testing.assert_array_equal(out[3], coords[3])
    assert min(math.dist(out[i], out[j]) for i in range(3) for j in range(i + 1, 3)) >= 1.0


def test_neighbours_kept_on_map_counts_the_true_neighbours_among_the_closest_points():
    vectors = np.array([[1.0, 0], [0.99, 0.1], [0, 1.0], [0.1, 0.99]])
    vectors /= np.linalg.norm(vectors, axis=1, keepdims=True)
    together = np.array([[0.0, 0], [1, 0], [10, 10], [11, 10]])
    apart = np.array([[0.0, 0], [10, 10], [1, 0], [11, 10]])
    assert neighbors_kept_on_map(together, vectors, 1) == 1.0
    assert neighbors_kept_on_map(apart, vectors, 1) == 0.0


def test_publish_refuses_a_non_cpu_embedding_build(cfg, monkeypatch, capsys):
    cfg["vectorization"].update(method="hybrid_embed", embedding_device="cuda")
    monkeypatch.setattr("pipeline.build_map.load_config", lambda: cfg)
    monkeypatch.setattr(
        "pipeline.build_map.load_corpus_for", lambda *a: pytest.fail("the build must not start")
    )
    monkeypatch.setattr(
        publish, "publish_map", lambda *a, **k: pytest.fail("nothing may be published")
    )
    with pytest.raises(SystemExit, match="CPU-built"):
        main(["--publish"])



def personal_rows(corpus, cfg):
    vectors = vectorize(corpus, "votes_log", vectorization_params(cfg))
    return vectors, corpus.game_ids


def test_layout_subset_gives_the_same_x_y_twice(corpus, cfg):
    rows, ids = personal_rows(corpus, cfg)
    first = layout_subset(rows, ids, cfg["layout"], cfg["random_seed"], 10)
    second = layout_subset(rows, ids, cfg["layout"], cfg["random_seed"], 10)
    assert np.round(first, 6).tolist() == np.round(second, 6).tolist()


def test_layout_subset_of_one_game_is_the_origin():
    out = layout_subset(np.ones((1, 4)), np.array([7]), load_config()["layout"], 42, 50)
    assert out.tolist() == [[0.0, 0.0]]


def test_layout_subset_uses_pca_below_the_cutoff_and_tsne_at_it(corpus, cfg, monkeypatch):
    rows, ids = personal_rows(corpus, cfg)
    calls = []

    def spy(vectors, layout, seed):
        calls.append(len(vectors))
        return layout_module.pca_layout(vectors, layout, seed)

    monkeypatch.setitem(layout_module.LAYOUTS, "tsne", spy)
    layout_subset(rows, ids, cfg["layout"], cfg["random_seed"], N_GAMES + 1)
    assert calls == []
    layout_subset(rows, ids, cfg["layout"], cfg["random_seed"], N_GAMES)
    assert calls == [N_GAMES]


def test_layout_subset_separates_identical_vectors(cfg):
    rows = np.vstack([np.tile([1.0, 0.0, 0.0], (4, 1)), [[0.0, 1.0, 0.0]], [[0.0, 0.0, 1.0]]])
    out = layout_subset(rows, np.arange(1, 7), cfg["layout"], cfg["random_seed"], 50)
    gaps = np.hypot(*(out[:, None, :] - out[None, :, :]).transpose(2, 0, 1))
    assert gaps[np.triu_indices(6, 1)].min() >= cfg["layout"]["collision_min_distance"]


def test_layout_subset_fits_the_coordinate_extent(corpus, cfg):
    rows, ids = personal_rows(corpus, cfg)
    out = layout_subset(rows, ids, cfg["layout"], cfg["random_seed"], 10)
    slack = cfg["layout"]["collision_min_distance"] * 5
    assert np.abs(out).max() <= cfg["layout"]["coordinate_extent"] + slack
