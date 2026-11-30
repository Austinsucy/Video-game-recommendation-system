"""The map vectors artifact.

Shape of the data:
    game_ids (n,) int64, strictly increasing: exactly the games positioned on the map
    matrix   (n, d) CSR, row i is game_ids[i], no all-zero rows
    dataset_hash  the corpus hash the map was built from, so a stale file can be told apart
"""
from __future__ import annotations

import json
import os
import sqlite3
import sys
import tempfile
import zipfile
from dataclasses import dataclass
from pathlib import Path
from typing import Iterable

import numpy as np
from scipy.sparse import csr_array

from backend.app.db import DB_PATH
from pipeline.config import ARTIFACTS_DIR
from pipeline.vectorize import corpus_hash, load_corpus_for, positioned_vectors

FORMAT = 2
REGENERATE = "rerun python -m pipeline.map_vectors"


class MapVectorsUnavailable(Exception):
    pass


def map_vectors_path(map_version: str, artifacts_dir: Path = ARTIFACTS_DIR) -> Path:
    return Path(artifacts_dir) / f"map_vectors_{map_version}.npz"


@dataclass(frozen=True)
class MapVectors:
    map_version: str
    game_ids: np.ndarray
    matrix: csr_array
    dataset_hash: str

    def subset(self, game_ids: Iterable[int]) -> tuple[np.ndarray, np.ndarray]:
        """(ids, rows) for the requested games that are on this map.

        Ids come back ascending and unique, rows dense and aligned, and unknown ids are
        dropped.
        """
        ids = np.intersect1d(self.game_ids, np.fromiter(game_ids, np.int64))
        rows = self.matrix[np.searchsorted(self.game_ids, ids)].toarray()
        return ids, rows

    def save(self, artifacts_dir: Path = ARTIFACTS_DIR) -> Path:
        """Atomic: readers see the old file or the new one."""
        path = map_vectors_path(self.map_version, artifacts_dir)
        path.parent.mkdir(parents=True, exist_ok=True)
        fd, temp = tempfile.mkstemp(dir=path.parent, prefix=path.stem + ".", suffix=".tmp")
        try:
            with os.fdopen(fd, "wb") as fh:
                np.savez(
                    fh,
                    format=np.array(FORMAT),
                    map_version=np.array(self.map_version),
                    dataset_hash=np.array(self.dataset_hash),
                    game_ids=self.game_ids,
                    data=self.matrix.data,
                    indices=self.matrix.indices,
                    indptr=self.matrix.indptr,
                    n_cols=np.array(self.matrix.shape[1]),
                )
            os.chmod(temp, 0o644)  # mkstemp makes it 0600, which another service account could not read
            os.replace(temp, path)
        except BaseException:
            Path(temp).unlink(missing_ok=True)
            raise
        return path


def load_map_vectors(map_version: str, artifacts_dir: Path = ARTIFACTS_DIR) -> MapVectors:
    """Raises MapVectorsUnavailable if the file is missing, unreadable, an old format,
    inconsistent in shape, or stores a different map_version.
    """
    path = map_vectors_path(map_version, artifacts_dir)
    try:
        with np.load(path, allow_pickle=False) as z:
            if int(z["format"]) != FORMAT:
                raise MapVectorsUnavailable(f"{path} is not format {FORMAT}; {REGENERATE}")
            stored = str(z["map_version"])
            if stored != map_version:
                raise MapVectorsUnavailable(f"{path} holds map {stored!r}, not {map_version!r}")
            dataset_hash = str(z["dataset_hash"])
            game_ids = z["game_ids"]
            data, indices, indptr, n_cols = z["data"], z["indices"], z["indptr"], int(z["n_cols"])
        n = len(game_ids)
        if game_ids.dtype != np.int64 or game_ids.ndim != 1 or np.any(np.diff(game_ids) <= 0):
            raise MapVectorsUnavailable(f"{path} has malformed game ids")
        if len(indptr) != n + 1 or indptr[-1] != len(data):
            raise MapVectorsUnavailable(f"{path} has an inconsistent matrix")
        matrix = csr_array((data, indices, indptr), shape=(n, n_cols))
        matrix.check_format(full_check=True)
    except MapVectorsUnavailable:
        raise
    except (OSError, ValueError, TypeError, KeyError, EOFError, zipfile.BadZipFile) as exc:
        raise MapVectorsUnavailable(f"cannot read {path}: {type(exc).__name__}") from None
    return MapVectors(map_version, game_ids, matrix, dataset_hash)


def build_map_vectors(db_path: Path = DB_PATH) -> MapVectors:
    """Recompute the ACTIVE map's vectors from its own config snapshot.

    Proves they are the vectors that map was built from, by corpus hash and by the set of
    positioned games. Raises MapVectorsUnavailable on any mismatch. Writes nothing.
    """
    conn = sqlite3.connect(Path(db_path).resolve().as_uri() + "?mode=ro", uri=True)
    try:
        row = conn.execute(
            "SELECT map_version_id, config_snapshot_json, dataset_hash "
            "FROM map_versions WHERE is_active = 1"
        ).fetchone()
        if row is None:
            raise MapVectorsUnavailable("no map version is active")
        version, snapshot, dataset_hash = row
        on_map = [
            r[0]
            for r in conn.execute(
                "SELECT game_id FROM map_games WHERE map_version_id = ? ORDER BY game_id",
                (version,),
            )
        ]
    finally:
        conn.close()
    if not snapshot:
        raise MapVectorsUnavailable(f"map {version!r} has no config snapshot")
    cfg = json.loads(snapshot)
    corpus = load_corpus_for(db_path, cfg)
    if corpus_hash(corpus) != dataset_hash:
        raise MapVectorsUnavailable(
            f"games.db changed since map {version!r} was published, so its vectors cannot be rebuilt"
        )
    game_ids, vectors = positioned_vectors(corpus, cfg)
    if game_ids.tolist() != on_map:
        raise MapVectorsUnavailable(
            f"the rebuilt vectors do not cover the games positioned on map {version!r}"
        )
    return MapVectors(version, game_ids, csr_array(vectors), dataset_hash)


def main(argv: list[str] | None = None) -> None:
    try:
        path = build_map_vectors(DB_PATH).save(ARTIFACTS_DIR)
    except MapVectorsUnavailable as exc:
        sys.exit(f"map vectors not written: {exc}")
    except ModuleNotFoundError as exc:
        if (exc.name or "").partition(".")[0] != "sentence_transformers":
            raise
        sys.exit(
            "map vectors not written: this map's text embeddings are not cached and "
            "sentence-transformers is not installed. Run pip install -r requirements-embeddings.txt"
        )
    print(f"map vectors: {path}")


if __name__ == "__main__":
    main()
