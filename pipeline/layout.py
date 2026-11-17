"""2D layout of a map: PCA or t-SNE, then collision separation (GM 1, REL 2, SI 1)."""
from __future__ import annotations

import numpy as np
from scipy.sparse import csr_matrix
from scipy.sparse.csgraph import connected_components
from scipy.spatial import cKDTree
from sklearn.decomposition import PCA
from sklearn.manifold import TSNE

MAX_SEPARATION_PASSES = 100


def _scale_to_extent(coords: np.ndarray, extent: float) -> np.ndarray:
    """Centre on the origin and scale so the largest |coordinate| is `extent`.

    Collision separation afterwards can push a point slightly past `extent`.
    """
    coords = coords - coords.mean(axis=0)
    peak = np.abs(coords).max()
    return coords * (extent / peak) if peak > 0 else coords


def pca_layout(vectors: np.ndarray, layout: dict, seed: int) -> np.ndarray:
    """The two directions of largest spread. The full SVD solver needs no seed."""
    return PCA(n_components=2, svd_solver="full").fit_transform(vectors)


def tsne_layout(vectors: np.ndarray, layout: dict, seed: int) -> np.ndarray:
    """Keeps each game near its cosine neighbours; distances between islands mean little.

    sklearn requires perplexity < n games, which only bites on tiny test corpora.
    """
    perplexity = min(layout["tsne_perplexity"], len(vectors) - 1)
    return TSNE(
        n_components=2, metric="cosine", init="pca", perplexity=perplexity, random_state=seed
    ).fit_transform(vectors)


LAYOUTS = {"pca": pca_layout, "tsne": tsne_layout}


def layout_2d(vectors: np.ndarray, layout: dict, seed: int) -> np.ndarray:
    """(n, 2) coordinates from the configured `layout.method`, scaled to `coordinate_extent`."""
    coords = LAYOUTS[layout["method"]](vectors, layout, seed)
    return _scale_to_extent(coords, layout["coordinate_extent"])


def layout_subset(
    rows: np.ndarray, game_ids: np.ndarray, layout: dict, seed: int, tsne_min_games: int
) -> np.ndarray:
    """(n, 2) for n >= 1 games, scaled and collision-separated. Inputs are in game_id order."""
    if len(rows) == 1:
        return np.zeros((1, 2))
    method = "tsne" if len(rows) >= tsne_min_games else "pca"
    coords = _scale_to_extent(LAYOUTS[method](rows, layout, seed), layout["coordinate_extent"])
    return separate_collisions(coords, game_ids, layout["collision_min_distance"])[0]


def _closest_pair_distance(coords: np.ndarray) -> float:
    if len(coords) < 2:
        return float("inf")
    _, nearest = cKDTree(coords).query(coords, k=2)
    other = np.array([row[row != i][0] for i, row in enumerate(nearest)])
    return float(np.hypot(*(coords - coords[other]).T).min())


def _close_groups(coords: np.ndarray, min_distance: float) -> np.ndarray:
    """Component label per point; points are joined when strictly closer than `min_distance`."""
    n = len(coords)
    # cKDTree counts a pair at exactly the radius as close, so widen it and filter with hypot.
    pairs = cKDTree(coords).query_pairs(min_distance * (1 + 1e-9), output_type="ndarray")
    gap = np.hypot(*(coords[pairs[:, 0]] - coords[pairs[:, 1]]).T)
    pairs = pairs[gap < min_distance]
    close = csr_matrix((np.ones(len(pairs), dtype=bool), (pairs[:, 0], pairs[:, 1])), shape=(n, n))
    return connected_components(close, directed=False)[1]


def separate_collisions(
    coords: np.ndarray, game_ids: np.ndarray, min_distance: float
) -> tuple[np.ndarray, int]:
    """Spread apart points that sit closer than `min_distance`.

    Games with identical tag vectors share one coordinate, which would hide all
    but one of them. Each group of mutually close points (joined through chains
    of close points) is placed on a small ring around its centre, in game_id
    order. A ring can land near a point outside its group, so grouping and
    placement repeat until a pass moves nothing.

    Guarantee: on return every pair of points is at least `min_distance` apart,
    or this raises. Points can end slightly farther from the origin than they
    started. Returns the new coordinates and how many distinct points moved.
    """
    out = coords.copy()
    moved: set[int] = set()
    for _ in range(MAX_SEPARATION_PASSES):
        group = _close_groups(out, min_distance)
        by_group = np.argsort(group, kind="stable")
        sizes = np.bincount(group)
        bounds = np.concatenate([[0], np.cumsum(sizes)])
        placed = out.copy()
        changed = False
        for g in np.flatnonzero(sizes >= 2):
            members = by_group[bounds[g] : bounds[g + 1]]
            members = members[np.argsort(game_ids[members], kind="stable")]
            centre = out[members].mean(axis=0)
            # Chord between ring neighbours is 2 r sin(pi/k); the factor adds float margin.
            radius = 1.001 * min_distance / (2 * np.sin(np.pi / len(members)))
            angles = 2 * np.pi * np.arange(len(members)) / len(members)
            placed[members] = centre + radius * np.column_stack([np.cos(angles), np.sin(angles)])
            moved.update(members.tolist())
            changed = True
        out = placed
        if not changed:
            break
    else:
        raise RuntimeError(
            f"collision separation did not settle in {MAX_SEPARATION_PASSES} passes"
        )
    closest = _closest_pair_distance(out)
    if closest < min_distance:
        raise RuntimeError(
            f"collision separation left two games {closest:.6g} apart, "
            f"below collision_min_distance {min_distance}"
        )
    return out, len(moved)
