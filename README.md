# Interactive Map of Video Games

A web application for exploring approximately 1,000 video games on a zoomable, two-dimensional map. Games are positioned using their genres, mechanics, themes, and other characteristics.

Users will be able to search for games, view game information, filter by genre, and explore similar games. Personalized feature weighting is planned after the default map works.

## Project Status

We are beginning our first scrum cycle. Current work focuses on:

- Building the initial landing page.
- Selecting and cleaning the dataset.
- Creating the game database and import process.
- Developing the initial similarity and map-generation pipeline.

## Repository Layout

```text
.
├── frontend/                  # React + Vite website
│   ├── src/
│   │   ├── components/        # Map and other interface components
│   │   └── services/          # Loads data/map.db in the browser
│   ├── vite.config.ts
│   └── package.json
│
├── backend/app/
│   ├── db.py                  # SQLite connection for data/games.db
│   ├── main.py                # Read-only FastAPI app (GET /games/{id})
│   └── models.py              # SQLAlchemy tables (see DATABASE.md)
│
├── pipeline/
│   ├── create_tables.py       # Creates the database schema
│   ├── ingest.py, report.py   # Imports 1,000 games and writes the import report
│   ├── vectorize.py           # Turns each game's tags into a vector
│   ├── compare_vectors.py     # Compares vectorization methods
│   ├── tune_weights.py        # Searches category weights for category_weighted
│   ├── build_map.py           # Neighbours, t-SNE layout, K-Means clusters
│   ├── publish.py             # Saves a map version safely
│   └── export_map.py          # Writes data/map.db for the website
│
├── config/
│   ├── map_config.yaml        # Every tunable setting (MAINT 2)
│   └── similar_pairs.yaml     # Approved similar-game pairs (DATA 2)
│
├── data/
│   ├── games.db               # Full game data and map versions; NOT committed, build it (step 6)
│   ├── map.db                 # The published map the website loads
│   ├── import_report.md       # Report from the last import
│   ├── raw/                   # Downloaded dataset; ignored by Git
│   └── artifacts/             # Pipeline reports and build outputs; ignored by Git
│
├── docs/
│   ├── decisions.md           # Why the pipeline works the way it does
│   └── map-db.md              # Tables in data/map.db
├── tests/                     # pytest tests
├── DATABASE.md                # Database schema, import process, requirement-to-test map
├── requirements.txt           # Pinned Python dependencies
└── requirements-embeddings.txt  # Optional, for the two embedding methods
```

The FastAPI backend is `backend/app/main.py`. So far it serves `GET /games/{id}`.

## Technology

- **Frontend:** React, TypeScript, Vite, Material UI, Cytoscape.js.
- **Backend:** FastAPI, SQLite, SQLAlchemy.
- **Data pipeline:** pandas, NumPy, scikit-learn.
- **Testing:** pytest, Vitest, React Testing Library.

## Data Flow

1. Obtain a dataset and preserve its original export.
2. Clean records, standardize labels, and review duplicates.
3. Import the cleaned records and feature relationships into SQLite.
4. Encode features, normalize numerical values, and apply category weights.
5. Calculate cosine similarity and save 10–15 neighbors per game.
6. Generate t-SNE coordinates and K-Means clusters (see `docs/decisions.md`).
7. Validate and publish a complete map version.
8. Load the saved map in the frontend and request full game details when needed.

Published maps are generated offline. Their coordinates remain fixed for that version. Personalized maps use separate session results.

## First Scrum Cycle Responsibilities

| Team member | Focus |
|---|---|
| AJ | Landing page and interface components using sample responses. |
| Ronnie | Database schema, relationships, import process, and database validation. |
| Austin | Dataset selection, cleaning, feature definitions, and feature preparation. |
| Kayne | Similarity, map generation, clustering, and pipeline reproducibility. |

Austin and Kayne will coordinate the feature format before developing their pipeline stages independently.

## Shared Data Contract

Start with the same 1000 sample games across the database, pipeline, and frontend.

- Game IDs must remain consistent across all components.
- Feature categories and approved labels come from `config/map_config.yaml`.
- `DATABASE.md` defines stored tables and relationships.
- `docs/map-db.md` defines the map data the website reads.
- Changes to shared fields must be coordinated with the people using them.

## Branch Workflow

- `main` contains reviewed work that runs together.
- `ml` temporarily combines dataset and ML work for the current milestone.
- Austin and Kayne create individual branches from `ml` and submit pull requests into it.
- Once the combined work passes its checks, submit a pull request from `ml` into `main`.
- Frontend and database task branches normally start from `main`.
- Keep `ml` updated with relevant changes from `main`.

Pull requests require at least one reviewer and passing checks before merging.

## Data and Generated Files

Record dataset sources, collection dates, licenses, required attribution, and field definitions in `data/README.md`.

Keep credentials, local environments, downloaded datasets, generated databases, and temporary outputs out of Git. Share a small sample only when its license permits redistribution.

Preserve versioned input snapshots, configuration, feature order, and generated results in an agreed artifact location so published maps can be reproduced.

## Running Locally

A fresh clone contains the published map (`data/map.db`), so the website's map works straight away. It does **not** contain the game database (`data/games.db`): the full catalogue build is about 330 MB, over GitHub's file limit. To get the info panel's details and the database tests, download the dataset and build it (step 6). Tests that need the database skip until it exists.

### What you need

- **Git**
- **Python 3.14** (the version in `.python-version`; the pinned packages are tested on it)
- **Node.js LTS** with npm (tested with Node 26)

### 1. Set up Python

Run these from the repository root.

Windows:

```bash
py -3.14 -m venv .venv
.venv\Scripts\python -m pip install -r requirements.txt
```

macOS or Linux:

```bash
python3.14 -m venv .venv
.venv/bin/python -m pip install -r requirements.txt
```

The commands below call Python as `python`. Either activate the environment first (`.venv\Scripts\Activate.ps1` on Windows, `source .venv/bin/activate` on macOS or Linux), or replace `python` with `.venv\Scripts\python` or `.venv/bin/python`.

Optional: `pip install -r requirements-embeddings.txt` adds the two embedding-based vectorization methods to the comparison. It downloads PyTorch, which is large. Nothing else needs it.

### 2. Run the tests

```bash
python -m pytest -q
```

Every test should pass. Without the optional embedding packages, one test is skipped.

### 3. Run the website

```bash
cd frontend
npm install
npm run dev
```

Open the address it prints, usually http://localhost:5173. The page reloads when you save a file in `frontend/src/`. Press Ctrl+C in the terminal to stop the server.

- Run `npm install` again whenever a pull changes `frontend/package.json`.
- The website reads `data/map.db` directly. After a new map is published, refresh the page; nothing needs copying.
- `npm run build` makes a production build in `frontend/dist/`, and `npm run lint` checks the code.

### 4. Run the API

The info panel loads game details from the API, so start it in a second terminal from the repository root:

```bash
python -m uvicorn backend.app.main:app --port 8000
```

Then open http://localhost:8000/games/58 to check it (the interactive docs are at `/docs`). The API opens `data/games.db` read-only. It answers GET requests, plus the two POST routes for "My library" maps (see "Steam library maps" below), which read the database and write nothing.

| Variable | Used by | Default |
|---|---|---|
| `CORS_ALLOW_ORIGINS` | API: comma-separated website origins allowed to call it | `http://localhost:5173,http://localhost:4173` |
| `VITE_API_BASE_URL` | Website: where the API lives, with no trailing slash. Set it when building for a host; the default only works on your own machine | `http://localhost:8000` |

#### Steam library maps (SI 1)

"My library" lays out the games a user owns on Steam, using the same vectors as the published map. It needs two things, both set up once on the machine that runs the API.

1. Generate the vectors artifact: `python -m pipeline.map_vectors`. It rebuilds the active map's vectors from the settings saved with that map, checks them against the published map, and writes `data/artifacts/map_vectors_<version>.npz` (Git ignores it). `python -m pipeline.build_map --publish` writes the file itself, from the vectors it just built. A map published before this feature existed needs the command once, and so does a file written by an older version of it. Until then the library routes answer "not set up" and the rest of the API works as usual. If a map's text embeddings are not cached, the command needs `pip install -r requirements-embeddings.txt` first.
2. Put a Steam Web API key in `.env` in the repository root, as `STEAM_API_KEY=your-key` (a leading `export ` is fine). Get a key from https://steamcommunity.com/dev/apikey. `.env` is ignored by Git, and the key is never logged or sent to the browser. A variable already set in the shell wins over `.env`.

`POST /library/steam` takes `{"steamId": "..."}` (a SteamID64, a vanity name, or a profile link) and answers `{"games": [{"gameId": 1, "minutes": 30}], "counts": {...}}`. `games` holds the on-map games, at most the most-played `max_games`, sorted by `gameId`, and `minutes` is Steam's `playtime_forever`. `POST /library/map` takes `{"gameIds": [...]}` and answers `{"mapVersion": "...", "positions": [{"gameId": 1, "x": 0.0, "y": 0.0}]}`.

The tunable values (games kept per map, the size where t-SNE replaces PCA, the total Steam timeout, the thread count for each layout, and how many layouts and Steam imports may run at once) are in the `personal_map` section of `config/map_config.yaml`. When the server is already running that many, a further request is answered "busy" at once.

### 5. Change the map (pipeline)

You only need this to build a new map version. Every setting lives in `config/map_config.yaml`, and `docs/decisions.md` explains the current choices.

| Command | What it does |
|---|---|
| `python -m pipeline.compare_vectors` | Compares the vectorization methods and writes `data/artifacts/vector_comparison.md` |
| `python -m pipeline.tune_weights` | Searches the category weights for `category_weighted` and writes `data/artifacts/weight_tuning.md` |
| `python -m pipeline.build_map` | Builds and validates a map without saving it (a dry run) |
| `python -m pipeline.build_map --publish --version-id v3` | Saves map version `v3` in `data/games.db` and rewrites `data/map.db` |
| `python -m pipeline.export_map` | Rewrites `data/map.db` from the active map version |
| `python -m pipeline.map_vectors` | Writes the active map's vectors for Steam library maps |

- Use a new version id for each published map. The pipeline refuses to reuse one, and a dry run prints a warning while `map_version` in the config names a published map (currently `v3`). Set it to the next id before building, or pass `--version-id`.
- Build published maps from a clean environment with the pinned `requirements.txt`, so the layout matches on every machine (REL 2).
- After publishing, commit `data/map.db`. `data/games.db` is too big to commit (about 330 MB), so share the build steps instead.

### 6. Build or re-import the game database

On a fresh clone there is no `data/games.db`, so build it once: download the dataset (step 1 below), then run `python -m pipeline.create_tables` and `python -m pipeline.ingest`. After that, re-importing is only needed after changing the dataset, the selection rule, or the tag vocabulary and aliases.

1. Download the [Steam games dataset](https://www.kaggle.com/datasets/artermiloff/steam-games-dataset) and save it as `data/raw/games_march2025_cleaned.csv` (about 447 MB; Git ignores it). Its SHA-256 should match the one in `data/import_report.md`.
2. Run `python -m pipeline.ingest --reset`. It rebuilds the games and keeps their ids.

While a published map exists, the import refuses to run so it cannot invalidate that map. Clearing the published map first is a deliberate team decision; see `DATABASE.md`.

To add a new display column to `games` (one the map does not use), you do not need to re-import: `python -m pipeline.add_columns` adds and fills it while the map stays published. See "Adding a column without re-importing" in `DATABASE.md`.

### Troubleshooting

| Problem | Fix |
|---|---|
| PowerShell says "running scripts is disabled" for `npm` or `Activate.ps1` | Use `npm.cmd run dev`, or run the commands in Command Prompt, or call `.venv\Scripts\python` directly. |
| Vite says "Failed to resolve import" | Run `npm install` in `frontend/`. A pull probably added a package. |
| The page says "The map could not load" | Check that `data/map.db` exists. Pull from `main` if it is missing. |
| `py -3.14` is not found | Install Python 3.14 from python.org, then open a new terminal. |
