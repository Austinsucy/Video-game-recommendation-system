"""Build the fixed game map: neighbours, 2D layout and clusters (GM 1, REL 2).

    python -m pipeline.build_map [--publish] [--version-id ID]

The default is a dry run: it builds, validates against the games table and
writes data/artifacts/map_<version>.json. Only `--publish` writes to the
database, through pipeline.publish, then exports data/map.db for the browser
(pipeline.export_map).

Shape of the data:
    vectors  (n, m) L2-normalised rows from pipeline.vectorize, so a dot
             product is the cosine similarity
    game_ids (n,) ascending, one per row

Every step is deterministic: the same corpus and config give the same map.
"""
from __future__ import annotations

import argparse
import json
import sqlite3
import sys
from dataclasses import dataclass
from pathlib import Path

import numpy as np
from scipy.sparse import csr_array
from scipy.spatial import cKDTree
from sklearn.cluster import KMeans
from threadpoolctl import threadpool_limits

from backend.app.db import DB_PATH
from pipeline import config, publish
from pipeline.config import (
    ARTIFACTS_DIR,
    MAP_DB_PATH,
    is_valid_version_id,
    load_config,
)
from pipeline.export_map import export_map_db
from pipeline.layout import layout_2d, separate_collisions
from pipeline.map_vectors import MapVectors
from pipeline.vectorize import (
    EMBEDDING_METHODS,
    SIMILARITY_DECIMALS,
    TagCorpus,
    corpus_hash,
    load_corpus_for,
    neighbor_indices,
    positioned_vectors,
)


@dataclass(frozen=True)
class MapBuild:
    clusters: list[dict]
    positions: list[dict]
    neighbors: list[dict]
    layout_method: str
    neighbors_kept_on_map: float
    cluster_sizes: tuple[int, ...]
    collisions_moved: int
    collisions_spread: bool
    game_ids: np.ndarray
    vectors: np.ndarray


def nearest_neighbors(vectors: np.ndarray, game_ids: np.ndarray, k: int) -> list[dict]:
    """Each game's k most similar other games as publish-ready rows, best first."""
    best = neighbor_indices(vectors, k)
    scores = np.round(np.einsum("ij,ikj->ik", vectors, vectors[best]), SIMILARITY_DECIMALS)
    return [
        {
            "game_id": int(game_ids[row]),
            "neighbor_game_id": int(game_ids[col]),
            "similarity_score": float(scores[row, rank]),
            "rank": rank + 1,
        }
        for row in range(len(game_ids))
        for rank, col in enumerate(best[row])
    ]


def neighbors_kept_on_map(coords: np.ndarray, vectors: np.ndarray, k: int) -> float:
    """Mean share of each game's k cosine neighbours that are among its k closest map points."""
    _, nearest = cKDTree(coords).query(coords, k=k + 1)
    on_map = [row[row != i][:k] for i, row in enumerate(nearest)]  # a duplicate point can push self out of column 0
    true = neighbor_indices(vectors, k)
    return float(np.mean([len(set(a) & set(b)) / k for a, b in zip(on_map, true)]))


def assign_clusters(vectors: np.ndarray, n_clusters: int, n_init: int, seed: int) -> np.ndarray:
    """K-Means on the full weighted vectors, not on the 2D coordinates.

    One OpenMP thread (REL 2): with more, the labels can change between runs on the same input.
    """
    with threadpool_limits(limits=1, user_api="openmp"):
        return KMeans(n_clusters=n_clusters, random_state=seed, n_init=n_init).fit_predict(vectors)


def cluster_rows(n_clusters: int, colors: list[str]) -> list[dict]:
    """CL 1: never invent names; a human names the clusters after review."""
    return [
        {
            "cluster_id": i,
            "display_name": f"Cluster {i}",
            "color": colors[i],
            "description": "",
        }
        for i in range(n_clusters)
    ]


def build_map_from_vectors(
    vectors: np.ndarray, game_ids: np.ndarray, cfg: dict
) -> MapBuild:
    """Above CON 3's size, collision spreading is skipped: the 1-unit spacing cannot be met."""
    spread_collisions = len(game_ids) <= config.CON3_MAX_GAMES
    layout = cfg["layout"]
    seed, n_clusters = cfg["random_seed"], cfg["cluster_count"]
    coords = layout_2d(vectors, layout, seed)
    moved = 0
    if spread_collisions:
        coords, moved = separate_collisions(coords, game_ids, layout["collision_min_distance"])
    labels = assign_clusters(vectors, n_clusters, cfg["kmeans_n_init"], seed)
    positions = [
        {
            "game_id": int(gid),
            "x": float(x),
            "y": float(y),
            "cluster_id": int(label),
        }
        for gid, (x, y), label in zip(game_ids, coords, labels)
    ]
    return MapBuild(
        clusters=cluster_rows(n_clusters, layout["cluster_colors"]),
        positions=positions,
        neighbors=nearest_neighbors(vectors, game_ids, layout["neighbor_count"]),
        layout_method=layout["method"],
        neighbors_kept_on_map=neighbors_kept_on_map(coords, vectors, layout["neighbor_count"]),
        cluster_sizes=tuple(int(c) for c in np.bincount(labels, minlength=n_clusters)),
        collisions_moved=moved,
        collisions_spread=spread_collisions,
        game_ids=game_ids,
        vectors=vectors,
    )


def build_map(corpus: TagCorpus, cfg: dict) -> MapBuild:
    game_ids, vectors = positioned_vectors(corpus, cfg)
    return build_map_from_vectors(vectors, game_ids, cfg)


def map_version_exists(db_path: Path, version: str) -> bool:
    conn = sqlite3.connect(Path(db_path).resolve().as_uri() + "?mode=ro", uri=True)
    try:
        return conn.execute(
            "SELECT 1 FROM map_versions WHERE map_version_id = ?", (version,)
        ).fetchone() is not None
    finally:
        conn.close()


def summary(build: MapBuild, version: str, method: str, left_out: int) -> str:
    return "\n".join(
        [
            f"map version: {version} (method {method})",
            f"games: {len(build.positions)} ({left_out} left out with no vector), neighbours/game: "
            f"{len(build.neighbors) // len(build.positions)}",
            f"layout: {build.layout_method}, neighbours kept on map: "
            f"{build.neighbors_kept_on_map:.0%}",
            f"cluster sizes: {list(build.cluster_sizes)}",
            f"collisions moved: {build.collisions_moved}"
            if build.collisions_spread
            else f"collisions: not spread (over {config.CON3_MAX_GAMES} games)",
        ]
    )


def main(argv: list[str] | None = None) -> None:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--publish", action="store_true", help="write and activate the map in the database")
    parser.add_argument("--version-id", help="defaults to map_version in the config")
    args = parser.parse_args(argv)

    cfg = load_config()
    version = args.version_id or cfg["map_version"]
    if not is_valid_version_id(version):
        parser.error("--version-id must match [A-Za-z0-9._-]+ and not contain '..'")
    method = cfg["vectorization"]["method"]
    device = cfg["vectorization"]["embedding_device"]
    if args.publish and method in EMBEDDING_METHODS and device != "cpu":
        sys.exit(
            f"method {method!r} embeds text on embedding_device {device!r}; published maps are "
            "CPU-built (REL 2). Set vectorization.embedding_device to \"cpu\". Nothing was written."
        )
    if map_version_exists(DB_PATH, version):
        if args.publish:
            sys.exit(
                f"map version {version!r} already exists in the database; "
                "choose a new --version-id or map_version. Nothing was written."
            )
        print(
            f"WARNING: map version {version!r} already exists; "
            "--publish would refuse it. Use a new --version-id or map_version."
        )
    corpus = load_corpus_for(DB_PATH, cfg)
    build = build_map(corpus, cfg)
    publish.validate(
        build.clusters,
        build.positions,
        build.neighbors,
        set(corpus.game_ids.tolist()),
        max_games=cfg["max_map_games"],
    )

    ARTIFACTS_DIR.mkdir(parents=True, exist_ok=True)
    artifact = ARTIFACTS_DIR / f"map_{version}.json"
    artifact.write_text(
        json.dumps(
            {
                "map_version": version,
                "clusters": build.clusters,
                "positions": build.positions,
                "neighbors": build.neighbors,
            }
        ),
        encoding="utf-8",
    )
    print(summary(build, version, method, len(corpus.game_ids) - len(build.positions)))
    print("validate: ok")
    print(f"artifact: {artifact}")

    if args.publish:
        dataset_hash = corpus_hash(corpus)
        vectors_path = MapVectors(
            version, build.game_ids, csr_array(build.vectors), dataset_hash
        ).save(ARTIFACTS_DIR)
        print(f"saved {vectors_path}")
        publish.publish_map(
            version,
            build.clusters,
            build.positions,
            build.neighbors,
            dataset_hash=dataset_hash,
            config_snapshot={**cfg, "map_version": version},
            feature_artifact_ref=f"vectorization:{method}",
            max_games=cfg["max_map_games"],
        )
        print(f"published {version}")
        try:
            export_map_db(DB_PATH, MAP_DB_PATH)
        except Exception as exc:
            sys.exit(
                f"published {version}, but exporting {MAP_DB_PATH} failed: {exc}\n"
                "The browser map is stale. Fix the cause, then run python -m pipeline.export_map."
            )
        print(f"exported {MAP_DB_PATH}")
    else:
        print("dry run: nothing written to the database (use --publish)")


if __name__ == "__main__":
    main()
