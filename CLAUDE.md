# General Coding Guidelines

## Container Runtime

- **Always use `podman`** for all container operations — never `docker`
- The deploy commands in `bin/container.mjs` only support podman
- For compose operations use `podman compose` (not `docker-compose`)

## Debugging and Hotfixing a Production Container

### Deployment overview

Production instances are deployed with:

```bash
sudo env "PATH=$PATH:/usr/sbin:/sbin" node bin/deploy.mjs .local/.env.deploy.<target>
```

This requires a CI-built image in the registry (`DEPLOY_PULL=true`). For hotfixes without CI, see below.

The deploy env file (`.local/.env.deploy.<target>`) contains `DEPLOY_*` keys that map to `container.mjs deploy` flags, plus container env vars. The critical keys for identifying containers:

```
DEPLOY_FQDN=rag.example.com   # determines container names
DEPLOY_TAG=latest              # image tag
DEPLOY_PORT=9119               # host port
```

### Deriving container names

Container names are derived deterministically from `DEPLOY_FQDN` (dots replaced with hyphens):

```
APP_NAME = "zotero-rag"   (constant, defined in bin/container.mjs)
FQDN     = "rag.example.com"

Main container:      zotero-rag-rag-example-com
Qdrant sidecar:      zotero-rag-rag-example-com-qdrant
Kreuzberg sidecar:   zotero-rag-rag-example-com-kreuzberg
Systemd service:     zotero-rag  (or the value of DEPLOY_SYSTEMD_SERVICE)
Image name:          zotero-rag:latest
```

To confirm names at any time: `sudo podman ps | grep zotero-rag`

### Two separate podman image stores

`podman` (no sudo) and `sudo podman` use **different image stores**:

- User store: `~/.local/share/containers/storage` — used by `node bin/container.mjs build`
- Root store: `/var/lib/containers/storage` — used by systemd / `sudo podman run`

**`node bin/container.mjs build` is useless for production.** Always build with `sudo podman build` when the service runs under systemd as root.

### How the systemd service works

The service definition uses `ExecStartPre=-/usr/bin/podman rm -f <container-name>`, so **every restart creates a fresh container from the current image**. This means:

- `sudo podman cp` file changes into a running container **are lost on the next restart**
- Sending SIGHUP to the container (via `sudo podman kill --signal HUP`) signals PID 1 (the shell wrapper), which kills it; systemd then restarts from the unchanged image
- The only way to make changes survive restarts is to rebuild the image

### Hotfix workflow (no CI required)

For small changes (1–few files), use a thin patch image. Full rebuilds re-download all dependencies and often time out on slow connections.

**1. Edit the source files** normally with Edit/Write tools.

**2. Build a thin patch image** (seconds, no network):

```bash
# Create a temporary patch Dockerfile listing only the changed files
cat > /tmp/Dockerfile.patch << 'EOF'
FROM localhost/zotero-rag:latest
COPY backend/path/to/changed.py /app/backend/path/to/changed.py
EOF

sudo podman build -f /tmp/Dockerfile.patch -t zotero-rag:latest /home/cloud/zotero-rag
```

**3. Verify the new image has the change:**

```bash
sudo podman run --rm zotero-rag:latest grep -c "new_symbol" /app/backend/path/to/changed.py
```

**4. Restart the service:**

```bash
sudo systemctl restart zotero-rag.service   # or the value of DEPLOY_SYSTEMD_SERVICE
```

**5. Verify** (allow ~8s for startup):

```bash
sleep 8 && sudo systemctl status zotero-rag.service | head -5
```

### Inspecting the running container

```bash
# Check logs
sudo podman logs -f zotero-rag-rag-example-com

# Run a one-off command inside the container
sudo podman exec zotero-rag-rag-example-com python3 -c "..."

# Check which image the container is running from
sudo podman inspect zotero-rag-rag-example-com --format '{{.Image}}'

# List env vars (includes API keys — handle carefully)
sudo podman exec zotero-rag-rag-example-com env
```

### Cleanup

After hotfixing, remove non-root (user-space) images to free space:

```bash
podman rmi --all
```

**Also prune the root store** (the one the hotfix `sudo podman build` command above actually
writes to): every `sudo podman build -t zotero-rag:latest ...` leaves the *previous*
`zotero-rag:latest` image dangling (untagged) once the new one takes the tag. Left unchecked
these accumulate indefinitely — seen in production: 47 dangling images, 28GB+, which filled the
disk and caused Qdrant to fail with `No space left on device` and queries to time out with 504s.

```bash
sudo podman image prune -f
```

`bin/container.mjs deploy --pull` already runs this automatically before pulling; the manual
`sudo podman build` hotfix path does not, so run it yourself after confirming the patched image
works and before moving on.

### Debugging the cron indexer

The hourly cron job is defined in `/etc/cron.d/zotero-rag-indexer`. It runs `index_libraries.py` inside the main container via `podman exec` and appends **stderr** to the log file.

**Key flow — auto-index keys (not `--slugs-file` / `ZOTERO_API_KEY`):**

The cron job no longer uses a static slugs file or a global `ZOTERO_API_KEY`. Instead, indexing targets come from the encrypted auto-index key store at `<data_path>/system/autoindex_keys.json`. The same personal Zotero API key a user enters in the plugin's setup wizard (or Preferences) also authenticates their normal plugin use — auto-indexing is just an on/off toggle reusing that key, not a separate credential. Keys are added by users via the plugin (Preferences → Automatic indexing) or on the server with:

```bash
uv run python bin/autoindex_add_key.py <read-only-zotero-api-key>
```

Only **read-only** Zotero API keys are accepted; write-scoped keys are rejected at submission time.

**`AUTOINDEX_SECRET` env var (required):**

`AUTOINDEX_SECRET` must be set in the deploy env file. It is a Fernet symmetric key used to encrypt/decrypt the key store. Without it the cron job exits immediately with "AUTOINDEX_SECRET is not set; no keys can be decrypted. Nothing to index." and the auto-index API endpoints return 503.

Generate a new secret with:

```bash
python -c "from cryptography.fernet import Fernet; print(Fernet.generate_key().decode())"
```

Add the output as `AUTOINDEX_SECRET=<value>` in `.local/.env.deploy.<target>`.

The encrypted key store's path on the host is `<DEPLOY_DATA_DIR>/system/autoindex_keys.json`
(root-owned; `DEPLOY_DATA_DIR` is set per deployment in its `.local/.env.deploy.<target>`
file), and the matching `AUTOINDEX_SECRET` lives in that same deploy env file.
Decrypting the store gives the read-only Zotero keys already on file for
auto-indexing — useful when you need a read-only key (e.g. for the admin
scheduler endpoints below) and don't want to ask the user for a fresh one.
Easiest done from inside the running container via `podman exec`, which
already has `AUTOINDEX_SECRET` in its env and the data volume mounted — see
`backend/services/autoindex_key_store.py`'s `AutoIndexKeyStore.iter_decrypted()`.

**Key validation and pruning:**

Each run re-validates all stored keys against `api.zotero.org/keys`. Keys that are permanently invalid (revoked, expired, or write-scoped) are pruned from the store. Keys that fail due to transient errors (network issues, 5xx responses) are kept and their previously-stored targets are reused for that run. Pruned keys appear in `cron_status.json` under `key_issues` and in the plugin Preferences.

**Log file location (on the host):**

```text
/home/cloud/data/zotero-rag/logs/cron_indexer.log
```

**Important:** Timestamps in the log are **UTC**, not local time (CEST = UTC+2).

**Watch live progress (filter out noisy HTTP lines):**

```bash
tail -f /home/cloud/data/zotero-rag/logs/cron_indexer.log | grep -v "HTTP Request"
```

**Check recent meaningful events:**

```bash
grep -v "HTTP Request" /home/cloud/data/zotero-rag/logs/cron_indexer.log | tail -20
```

**Run manually (writes to log file, matches what cron does):**

```bash
sudo podman exec zotero-rag-zotero-rag-panya-de python bin/index_libraries.py \
  > /dev/null 2>> /home/cloud/data/zotero-rag/logs/cron_indexer.log &
```

Running without `2>>` redirects output to the terminal/background and nothing appears in the log.

**Enable/disable indexing:**

If the deployment uses the built-in scheduler (`AUTOINDEX_INTERVAL_MINUTES`
set in the deploy env file), pause/resume it without a restart, as an admin
— the calling Zotero key must belong to an owner/admin of the server's
`AUTHORIZED_GROUP_ID` (see `docs/cron-indexing.md`'s "Admin Controls"
section):

```bash
curl -X POST https://rag.example.com/api/autoindex/scheduler/pause \
  -H "X-Zotero-API-Key: <admin-read-only-key>"
curl -X POST https://rag.example.com/api/autoindex/scheduler/resume \
  -H "X-Zotero-API-Key: <admin-read-only-key>"
```

To force an immediate full run instead of waiting for the next tick:

```bash
curl -X POST https://rag.example.com/api/autoindex/scheduler/run-now \
  -H "X-Zotero-API-Key: <admin-read-only-key>"
```

To disable scheduling entirely, unset `AUTOINDEX_INTERVAL_MINUTES` in the
deploy env file and restart the service; setting it again and restarting
re-enables it.

If the deployment still uses the external `/etc/cron.d/zotero-rag-indexer`
job instead (see `docs/cron-indexing.md`'s "Alternative: external scheduler"):

```bash
# Disable (comment out)
sudo sed -i 's|^0 \* \* \* \* root /usr/bin/podman exec|#DISABLED 0 * * * * root /usr/bin/podman exec|' /etc/cron.d/zotero-rag-indexer

# Re-enable
sudo sed -i 's|^#DISABLED 0 \* \* \* \* root|0 * * * * root|' /etc/cron.d/zotero-rag-indexer

# Verify
sudo cat /etc/cron.d/zotero-rag-indexer
```

**Monitor memory and process RSS during a run** (`ps --sort` flag not available on this Debian system — use `sort` pipe):

```bash
free -h
ps -eo pid,rss,pcpu,comm | sort -k2 -rn | grep -E "python|qdrant|uvicorn" | head -8
```

**Check for OOM kills:**

```bash
sudo dmesg --since "1 hour ago" | grep -i "oom\|killed process"
```

**Note on Qdrant RSS:** Qdrant shows a very large RSS (e.g. 13 GB) in `ps` because it uses memory-mapped files for its vector store. This is normal — those pages are file-backed and the kernel can evict them. Check `free -h`'s **available** column (not `free`) to assess actual memory pressure.

**Host swap:** An 8 GB swapfile lives at `/swapfile` (persistent via `/etc/fstab`). It must be set up manually on each new server — it is intentionally not in the deploy scripts because disk capacity varies per host.

## Secrets and Credentials

All encrypted-at-rest secrets go through one module, `backend/services/secret_store.py`.
Never build a `Fernet`/`AutoIndexKeyStore` or resolve `DATA_PATH` in a call site:
the module takes `AUTOINDEX_SECRET` and the data directory (`<data_path>/system`) from
the process settings (environment / `.env`), identically for the backend, the indexer
and CLI scripts.

- `get_key_store()` -> the encrypted Zotero/embedding key store (`autoindex_keys.json`).
- `encrypt()`/`decrypt()`, `seal()`/`unseal()` -> Fernet helpers; sealed values are stored as `{"enc": "<token>"}`.
- Shared remote-config values (`admin_settings.json`, `remote_config`) are read/written with
  `admin_settings_store.resolve_shared_value(name)` / `update_remote_config({...})`. Every `*_API_KEY`
  value is encrypted, URLs stay plaintext, and saving a key without `AUTOINDEX_SECRET` raises
  `SecretsUnavailableError` (HTTP 503 from the API). Plaintext keys from older files are still read and
  are encrypted at the next write or backend startup.

`bin/provision.py --preset <name>` stores provider-reported endpoint URLs this way instead of in `.env`. In a
container run it inside the container (`podman exec <container> python bin/provision.py --preset runpod`)
so the data volume is shared (`--pause` stops an endpoint's billing without deleting it, `--teardown` deletes it; resuming is provisioning again). To copy provisioned credentials to another instance, `POST` the values to
`/api/config/remote-fields` on it (it encrypts them with its own `AUTOINDEX_SECRET`).
RunPod and MPCDF credentials are never admin-shared (their terms forbid sharing an account): `runpod` sides
take each user's own key (the CLI prompts for it), and per-user MPCDF sides run in each user's own login session.

## Migrating Library RAG Data Between Instances

`bin/migrate_library.py` copies one Zotero library's indexed RAG data
(vectors, dedup records, index metadata) from one zotero-rag backend
instance to another — e.g. pulling a production library's real indexed
data down to a local dev instance to test retrieval/routing changes
against it, without re-indexing or copying the entire shared vector
database. See `docs/superpowers/specs/2026-10-05-library-rag-migration-design.md`
for the full design.

The destination's existing data for that library is **fully overwritten**.
Both instances are reached only through their HTTP APIs
(`/api/migration/*`, `backend/api/migration.py`) — never direct Qdrant
access — and every endpoint requires an admin of that instance's own
`AUTHORIZED_GROUP_ID` (the same `require_authorized_group_admin`
dependency gating the autoindex scheduler's admin controls). A
loopback-mode instance (local dev with no `AUTHORIZED_GROUP_ID`
configured) needs no admin key for that side.

```bash
uv run python bin/migrate_library.py <slug> <source-url> <dest-url> \
  --source-key <source-admin-zotero-api-key> \
  --dest-key <dest-admin-zotero-api-key> \
  [--batch-size 200] [--dry-run] [--mode clean|resume] \
  [--max-outage-minutes 240]
```

`<slug>` is a Zotero.org library slug (`users/<id>` or `groups/<id>`), e.g.
`groups/6297749` for the `test-rag-plugin` library. `--dry-run` reports the
source library's indexed size and checks embedding-model compatibility
without writing anything. The script aborts before any write if source
and destination use different embedding models/dimensions — re-index on
the destination in that case rather than migrating incompatible vectors.

If a run is interrupted (crash, network outage, kill), it can resume
instead of restarting: progress is checkpointed to
`<data_path>/system/migration_state/` after every batch. Re-running the
same command with no `--mode` flag finds the incomplete state and prompts
`Resume, Clean, or Abort? [r/c/a]`; pass `--mode=resume` to continue
non-interactively or `--mode=clean` to discard it and start over (the
original "always re-clear the destination" behavior). See
`docs/superpowers/specs/2026-10-05-library-rag-migration-resume-design.md`.

A single stuck request is retried in two tiers: a few quick attempts for
brief blips, then — rather than giving up — a slower retry every 30s for
up to `--max-outage-minutes` (default 240 = 4h) before finally failing.
This is meant for running unattended on a laptop: closing the lid
suspends the process entirely, so sleep time is free against that budget,
and the slower tier rides out a long stretch of bad/no wifi (e.g. a train
commute). Ctrl-C during a wait exits cleanly; resume with `--mode=resume`
afterward either way.

### Portable snapshots (restore an index where Kreuzberg can't run)

`bin/library_snapshot.py` reuses the same `/api/migration/*` endpoints but writes
one library's chunks, dedup records and index metadata to a single
`.jsonl.gz` file instead of a second live instance, so an index built in the full
local environment can be restored in a session without the extraction sidecar
(e.g. a cloud session with embedded Qdrant). Import overwrites that library on
the destination and refuses on an embedding model/dimension mismatch.

```bash
# local, full environment (backend on the sidecar, gold library fully indexed):
uv run rag-check-gold-index
uv run python bin/library_snapshot.py export groups/6297749 http://localhost:8119 .local/gold.jsonl.gz
# elsewhere (backend running, same embedding preset):
uv run python bin/library_snapshot.py import .local/gold.jsonl.gz http://localhost:8119
uv run python bin/library_snapshot.py info .local/gold.jsonl.gz
```

Pass `--source-key`/`--dest-key` (admin read-only Zotero keys) unless the instance is loopback-mode.

The rag-quality-eval skill keeps this snapshot in a Hugging Face dataset repo and wraps these commands; see "Cloud runs and the Hugging Face evaluation store" below.

## Cloud runs and the Hugging Face evaluation store

The `rag-quality-eval` skill (`skills/rag-quality-eval/`) can run in a cloud session without
the full local stack. Everything the evaluation needs besides this repo is kept in one
**public Hugging Face dataset repo** (default `cmboulanger/zotero-rag-gold`, override with
`RAG_EVAL_HF_REPO`; the gold library's documents are open access, CC BY 4.0):

| Path in the HF repo | Content |
|---|---|
| `sources/` | the 41 PDFs of `groups/6297749` plus `manifest.json` (item metadata, sha256) |
| `snapshots/<embedding-model>/latest.jsonl.gz` + `latest.json` | the production-equivalent index (chunks, vectors, metadata; `bin/library_snapshot.py` format) and how it was built (extractor, code commit, counts) |
| `snapshots/<embedding-model>/docling/latest.*` | the same, built with the Docling extractor (`kisski-docling`) |
| `reports/<run>/` | the archive: every published eval run is kept |
| `reports/latest/` | a copy of the newest run (HF has no symlinks), replaced in the same commit as the archive copy |
| `reports/index.json`, `README.md` | run summaries; the dataset card, regenerated from the repo's contents |

Tools: `scripts/gold_env.py` (`up`/`down`/`status` create the environment, `fetch-sources`/`index`/`publish`
build and upload it) and `scripts/hf_store.py` (`status`, `init`, `pull-*`, `push-*`, `card`), both under
`skills/rag-quality-eval/`. Full workflow in its `SKILL.md`.

### What a cloud session can and cannot do

- **Can:** start a backend on embedded Qdrant, restore the snapshot, run the whole eval workflow
  (`run_eval`, judging, reports, `--baseline` against `pull-report latest`), and evaluate anything at or after
  retrieval: `top_k`, thresholds, dedup/cap/MMR, reranking, prompts, models, routing. Provider calls
  (KISSKI, Hugging Face) work because the session's outbound proxy injects the credentials; `gold_env.py up`
  sends a placeholder key header, so no key is needed in the session.
- **Cannot:** run Kreuzberg (`ghcr.io/xberg-io/xberg` is denied by the proxy) or podman (only a
  manually started `dockerd` exists, and Qdrant's image pulls from Docker Hub, but embedded mode makes it
  unnecessary). Re-indexing under a Kreuzberg preset there falls back to the `legacy` extractor, whose chunks
  differ from production, so **never judge Kreuzberg chunking or extraction changes in the cloud**; do those
  locally and `publish` again. The snapshot is only valid for the embedding model it was built with (import
  refuses a mismatch).
- **Can, with Docling:** build and evaluate a whole index end to end with the `kisski-docling` preset, which
  converts documents with KISSKI/SAIA's Docling endpoint (`gold_env.py up --preset kisski-docling`; it restores
  the store's Docling snapshot or builds one from the store's PDFs, and `publish` uploads it under
  `snapshots/<model>/docling/`). Compare such runs only with other Docling runs. The session's outbound proxy
  closes a request after about 30 s (`502 upstream request failed`), which is why the preset sends PDFs in
  10-page ranges and the extractor halves a range that still fails.
- Transient HTTP 500 from one KISSKI model (the preset's default has done this) is the provider, not the code:
  use another model of the preset, as with any live query (see "Replaying a query against the live backend").

### Preparing for a cloud run (once, in the full local environment)

1. Have the backend running on the sidecar with the Kreuzberg extractor (`npm start`), a read-only Zotero key
   in `RAG_EVAL_ZOTERO_KEY`, and a Hugging Face token with **write** access in `HF_TOKEN` (keep both out of `.env`
   and out of command output).
2. `uv run python skills/rag-quality-eval/scripts/gold_env.py fetch-sources`: downloads the PDFs and
   `manifest.json` into `.local/rag_eval_sources/`.
3. `uv run python skills/rag-quality-eval/scripts/hf_store.py init`: creates the public dataset repo (first time only).
4. `uv run python skills/rag-quality-eval/scripts/gold_env.py publish`: indexes the PDFs through the real
   extractor, exports the snapshot and uploads sources, snapshot and the regenerated card. Re-run it whenever
   chunking, extraction, the embedding model or the source set changes; `hf_store.py status` shows what the
   store currently holds and the commit it was built from.
5. In the cloud environment's settings allow outbound access to `huggingface.co`, `chat-ai.academiccloud.de`,
   `github.com` (the spaCy wheel) and `pypi.org`, and make sure the environment has the connected services
   (KISSKI, Hugging Face) so the proxy injects their credentials (`read_documentation` topics
   `environment.network`, `connectors.add`). A setup script that runs `uv sync` saves time.

Then start the session with a prompt such as: *"Use the rag-quality-eval skill. Run
`gold_env.py up`, then <the task>"*. The session restores the index (about a minute), checks that every gold
document has chunks, and proceeds with the skill's preflight. When it finishes a run worth keeping it publishes it with
`hf_store.py push-report <run dir>` (needs write access; without a token the report stays local, which the session should say).

### Rules for agents working with the store

- Compare only runs with the same gold version and the same snapshot (the report shows the gold version, the card
  the snapshot's provenance).
- Publish only judged, final runs, never smoke tests; add `--with-raw` only when the traces are needed.
- Never start or stop processes by name pattern (`pkill -f uvicorn` kills the shell that runs it); use
  `gold_env.py down`, which kills the process group it started.

## Python Environment

- **Python Version**: 3.12 (downgraded from 3.13 due to PyTorch compatibility issues on Windows)
- **Package Manager**: Always use `uv` for all Python operations
- **Virtual Environment**: All Python commands must be executed within the uv-managed virtual environment
  - Use `uv run <command>` for one-off commands
  - Use `uv pip install <package>` for installing dependencies
  - Never use global Python or pip directly

## Live Server

`npm start`

[OK] Server started successfully (PID: 55430)
[OK] Access at: <http://localhost:8119>
[OK] API docs at: <http://localhost:8119/docs>
[OK] Logs: /Volumes/Data-SSD/Code/zotero-rag/logs/server.log

## Live Query Debugging

To reproduce a real user-reported query result against the actual local backend +
Zotero library (e.g. to debug why an answer was wrong), you need API keys and,
for plugin-side logic, a way to execute code inside the running Zotero instance.

**Always use the group library "test-rag-plugin"** (`groups/6297749`,
<https://www.zotero.org/groups/6297749/test-rag-plugin>) for this kind of live/manual
testing — never a real personal or project library. Every entry in it is about Zotero
or reference management in general, so phrase test questions accordingly (e.g. "What
is Zotero used for?", "Compare reference management tools", "What citation styles are
discussed?"). Its items exist specifically to be queried and can be freely mutated
(edited, tagged, added, deleted) for test purposes — no need to be careful with it the
way you would with real user data.

### Quick start: one-shot debug script

For most answer-quality bug reports, skip the manual key-extraction/library-id/
trace-request steps below and use `scripts/debug_live_query.py` — it does all of
that in one process (keys are decrypted in-memory and never printed or passed as
a subprocess argument), auto-resolves the test-rag-plugin library id, and prints
a compact per-run summary (agents used, `documents_grouped` retrieval diversity,
whether every source has a `[SN]` citation) plus the full trace JSON per run:

```bash
uv run rag-debug-query "the exact question" \
  --llm-model meta-llama-3.1-8b-instruct \
  --repeat 5
```

Given router/LLM non-determinism (routing runs at temperature 0.7), always use
`--repeat 3` or more before drawing conclusions from a single run — see
"Root-caused (not a bug)" pattern below. Add `--no-routing` to bypass the router
and go straight to the `rag` agent when you want a deterministic single-agent
comparison. Add `--inspect-index` to additionally report how many chunks each
indexed item contributes to the library (helpful when `documents_grouped` looks
suspiciously low and you suspect a few over-chunked documents are crowding out
others in nearest-neighbor search) — this stops the backend via
`scripts/server.py stop` and restarts it via `scripts/server.py start` afterward,
so expect ~10s of downtime and, on the first `start` after a manual `kill` of the
uvicorn process, a rebuild of the Qdrant/Kreuzberg sidecar containers (`podman ps`
to confirm they're up) — this is normal, not a sign of data loss.

**There is exactly one Qdrant dataset that matters: the sidecar container** on
`localhost:6333` (the one `scripts/server.py start` launches and points the
backend at via a `QDRANT_URL` env var it injects — see `.env`'s own `QDRANT_URL`
line, which now forces this for every invocation, not just ones launched through
that script). Any script that constructs a `VectorStore` without `QDRANT_URL` set
falls back to a separate, disconnected **embedded local-mode** store at
`data/qdrant/<model-slug>/` — a real, silently-created, independently-writable
Qdrant instance, not a read view onto the sidecar's data. The two are **not** the
same data (an earlier version of this doc wrongly claimed they were): a 2026-10-11
debugging session spent hours fixing an "indexing gap" by writing to the embedded
store via plain `uv run rag-index ...` (no `QDRANT_URL` in
that shell), then couldn't understand why the live backend's `/api/query` and
`/api/indexed-tags/check` still showed the original symptom — because the backend
was reading the sidecar the whole time, which the fix never touched. `.env` now
sets `QDRANT_URL=http://localhost:6333` unconditionally so this can't recur
silently; the stale embedded data from that session was moved aside to
`data/qdrant.stale-embedded-local-mode-DO-NOT-USE/` (not deleted, in case it's
ever needed forensically) rather than left at the path a future accidental
fallback would read from. If you ever need embedded mode on purpose (see
"Running the backend + plugin dev servers from a worktree" above, which relies on
it for a worktree without its own sidecar), unset `QDRANT_URL` for that specific
invocation — don't remove it from this checkout's `.env`.

Use the manual steps below only when you need something the script doesn't do
yet (a non-default library, testing plugin-side JS, or inspecting the index
without running a query first).

### Getting API keys without ever printing them to the terminal

Both the read-only Zotero identity key and any remote-model provider key
(e.g. `KISSKI_API_KEY`) the user has configured are stored encrypted in
`data/system/autoindex_keys.json`, decryptable with `AUTOINDEX_SECRET` (see
"Debugging the cron indexer" above for the store's normal purpose). Use
`bin/debug_get_zotero_key.py` to extract them for debugging — it prints only
the requested key to stdout, so pipe it directly into a variable rather than
echoing it:

```bash
ZOTERO_KEY=$(uv run python bin/debug_get_zotero_key.py)
KISSKI_HEADER=$(uv run python bin/debug_get_zotero_key.py --embedding-key)  # prints "KISSKI_API_KEY=<value>"
HF_HEADER=$(uv run python bin/debug_get_zotero_key.py --embedding-key --key-name HF_TOKEN)  # a user can store one key per provider key name
uv run python bin/debug_get_zotero_key.py --list   # see what's available first (including the provider key names), no key values printed
```

If no key is stored yet (e.g. a fresh dev profile), the plugin's own
`extensions.zotero-rag.serviceApiKey.<NAME>` preference has it — read it via
the MCP Bridge for Zotero plugin's `zotero_execute_js` tool and write it
directly to a **gitignored** file (`.local/*` is ignored) rather than
returning it in the tool result, so it never appears in the conversation:

```js
const key = Zotero.Prefs.get('extensions.zotero-rag.serviceApiKey.KISSKI_API_KEY', true) || '';
await IOUtils.writeUTF8('/absolute/path/to/.local/scratch_key.txt', key);
return { present: !!key, length: key.length };  // confirm without ever returning the value itself
```

### Replaying a query against the live backend

`scripts/query_trace.py` calls `POST /api/query` with `include_trace=true` and
supports arbitrary extra headers (needed for remote-model presets, which
require a client-supplied provider key header like `X-Kisski-Api-Key`):

```bash
uv run rag-query "the exact question" \
  --library-ids <backend-library-id> \
  --api-key "$ZOTERO_KEY" \
  --header "X-Kisski-Api-Key: <value>" \
  --llm-model <model-name> \
  --output .local/trace.json
```

If the response comes back with `status: "needs_client_evidence"` (a citation/
`mentions` query — see `docs/query-routing.md`'s two-phase protocol), this
script prints the extracted `citation_targets`/`query_plan` to stderr and
stops — it cannot gather full-text evidence itself, since that requires
Zotero's own local index (see below). Remote-model providers can be
transiently flaky; if you get a `500` from the LLM call, retry with
`--llm-model` set to a model confirmed working (check with
`uv run python scripts/test_kisski_api.py` for the KISSKI preset) before
concluding there's a code bug.

### Testing plugin JS directly against the live Zotero library

For bugs in `plugin/src/*.js` logic (not just the backend), load the file
into the running Zotero instance via the MCP Bridge for Zotero plugin's
`zotero_execute_js` tool and call its functions directly — this is far more
direct than reproducing a bug only through the full UI flow, and lets you
instrument each internal step to isolate exactly where a pipeline breaks
(see "Gather Evidence in Multi-Component Systems" in the
`superpowers:systematic-debugging` skill):

```js
return await (async () => {
  const sandbox = {};
  // allowUnsafeURL: Zotero 11 (Firefox 153) refuses file: subscripts without it
  Services.scriptloader.loadSubScriptWithOptions("file:///absolute/path/to/plugin/src/mentions.js",
    { target: sandbox, allowUnsafeURL: true });
  const MentionSearch = sandbox.MentionSearch;
  const result = await MentionSearch.findMentionEvidence(
    [{ author: "sarat" }, { author: "silbey" }], [31]  // [31] = a Zotero internal libraryID
  );
  return JSON.stringify(result);
})();
```

Notes on quirks hit while doing this:

- Top-level `await` requires the code to already be inside an `async` function
  — wrap in `return await (async () => { ... })();` rather than relying on
  auto-wrapping if you also use a top-level `try`/`catch`.
- `Zotero.DB.queryAsync(sql, params)` rejects a literal (unparameterized)
  `LIKE` clause ("Please enter a LIKE clause with bindings") — always pass
  the pattern as a bound `?` parameter.
- Returning nested arrays/objects directly can render as `"[Array]"`/`"[Object]"`
  in the tool's summarized output; use `JSON.stringify(...)` (or reduce to a
  plain string) when you need to actually see the values.
- A real bug found this way: `Zotero.FullText.getIndexedState()`/`getPages()`
  can report an attachment as fully indexed purely from metadata that synced
  via Zotero library sync (word index + page counts), even when the local
  `.zotero-ft-cache` **text** file was never regenerated on this machine
  (e.g. a group-library member who hasn't personally opened that PDF) —
  `IOUtils.readUTF8(Zotero.FullText.getItemCacheFile(item).path)` throws
  despite the item showing as indexed. `await Zotero.FullText.indexItems([id],
  { complete: true })` regenerates the cache from the (separately-synced)
  attachment file, when present locally.

### Never kill/restart Zotero by name — always target the dev instance's PID

The user's **main personal Zotero instance** may be running at the same time
as the **zotero-rag development instance** used for live plugin/backend
testing. They are separate OS processes, distinguished only by the
`-profile` argument on the command line — **never** use `pkill -f zotero`,
`killall Zotero`, or any name-based match to stop/relaunch "the" Zotero
process. A name match hits both and can silently kill the user's main
instance and any unsaved work in it.

**Always resolve the dev instance's actual PID first**, and confirm it
before touching it:

```bash
ps aux | grep -i "Zotero.app/Contents/MacOS/zotero " | grep -v grep
```

The dev instance's command line includes `-profile "$ZOTERO_PLUGIN_PROFILE_PATH"`
(that env var is defined in `.env`, e.g. ending in
`.../Profiles/<id>.zotero-rag`). A Zotero process running **without** that
`-profile` flag, or with a different profile path, is the main instance —
leave it alone; do not kill it, do not restart it, do not touch it.

**If the dev instance's RDP bridge stops responding** (`zotero_ping` fails
with `ECONNREFUSED` on port 6100 — it can quit or crash independently of
anything you did), relaunch only that profile:

```bash
nohup "$ZOTERO_PLUGIN_ZOTERO_BIN_PATH" -profile "$ZOTERO_PLUGIN_PROFILE_PATH" \
  > data/logs/zotero_relaunch.log 2>&1 &
disown
```

(Both env vars come from `.env` — see "Running the backend + plugin dev
servers from a worktree" above.) The previous process's temporary plugin
add-on install is gone after a relaunch — restart the plugin dev server too
so it reinstalls into the new process:

```bash
nohup uv run python scripts/zotero_plugin.py start > data/logs/zplugin_dev.log 2>&1 &
disown
```

Wait for `zotero_ping` to succeed (and `Zotero.ZoteroRAG` to be defined via
`zotero_execute_js`) before issuing further `zotero_execute_js`/
`zotero_plugin_reload` calls — both can silently return `undefined` if
called too early.

## Testing

### Python Tests

- Use Python's built-in `unittest` framework
- Test files should be named `test_*.py` and placed in a `tests/` directory
- **Tests for a backend plugin ship with the plugin** in `backend/plugins/<id>/tests/` (or the external plugin's own `tests/`), never in `backend/tests`; they use `backend.providers.testing` (fakes, `ProviderContractSuite`) and `backend.pytest_plugin`, not `backend/tests` helpers. See `docs/backend-plugins.md`.
- **Core tests (`backend/tests`) never depend on a shipped plugin**: they run on the test-only fake plugin in `backend/tests/fake_plugins/` (fake providers and `test-*` presets; helpers in `backend/tests/fakes.py`), and CI runs them again with every shipped plugin disabled.
- Run tests with: `uv run pytest` (after installing pytest) or `uv run python -m unittest discover`
- Aim for comprehensive coverage of all library methods and services
- Write tests before or alongside implementation (TDD encouraged)

### Container Smoke Test

After any change to `Dockerfile`, `docker-compose.yml`, `docker-compose.smoke.yml`, or the container startup path (e.g. `backend/main.py`, `backend/dependencies.py`, `backend/config/settings.py`), run the container smoke test to verify the full stack builds and starts correctly:

```bash
uv run pytest -m container -v -s
```

This test is excluded from the default `uv run pytest` run. It requires podman or docker and is skipped automatically if neither is available.

### Startup Sequence Test

After any change to `docker-compose.yml` or `bin/container.mjs` (especially the Qdrant wait logic, healthcheck, or sidecar startup order), run the startup sequence test:

```bash
uv run python scripts/test_startup_sequence.py
```

This verifies that:

- `podman compose up` waits for Qdrant to be healthy before starting `zotero-rag`
- `container.mjs start` calls `waitForQdrant` and resolves it before launching the main container
- `container.mjs restart` does the same during a restart cycle

### Node.js Tests

- Use Node.js built-in test runner (available in Node 23)
- Test files should be named `*.test.js` or placed in a `test/` directory
- Run tests with: `node --test`
- Test all plugin UI interactions and API communication logic

## Code Organization

- **Modularity**: Organize code into reusable modules to keep business logic clean and lightweight
- **Separation of Concerns**: Separate API routes, business logic, data access, and utilities into distinct modules
- **Single Responsibility**: Each module/class should have a single, well-defined purpose
- **DRY Principle**: Avoid code duplication by extracting common functionality into shared utilities

## Project Structure

### Backend (Python/FastAPI)

```text
backend/
├── api/              # FastAPI routes and endpoint handlers
├── services/         # Core business logic (embeddings, LLM, RAG)
├── models/           # Pydantic models and data schemas
├── db/               # Database interfaces and repositories
├── utils/            # Shared utilities and helpers
├── tests/            # Unit and integration tests
└── pyproject.toml    # UV project configuration
```

**Note:** Environment configuration template is at project root: `.env.dist`

### Plugin (Node.js/JavaScript)

```text
plugin/
├── src/
│   ├── bootstrap.js      # Plugin lifecycle
│   ├── ui/               # Dialog and UI components
│   ├── api/              # Backend communication
│   ├── zotero/           # Zotero API interactions
│   └── utils/            # Shared utilities
├── locale/               # Localization files
├── test/                 # Plugin tests
├── manifest.json         # Plugin manifest
└── package.json          # Node.js dependencies
```

## Zotero Plugin Development

### Reference Documentation

Zotero plugin development knowledge (bootstrap lifecycle, chrome protocol, dialogs, menus, preferences, logging, Zotero API patterns, toolkit helpers, useful APIs) has been moved to Claude Skills at **<https://github.com/cboulanger/zotero-skills/>**.

Available skills (invoke via `/skill-name` in Claude Code):

- **`zotero-plugin-dev`** — vanilla plugin development, Zotero APIs, and discovered API index
- **`zotero-plugin-toolkit`** — `UITool`, `DialogHelper`, `VirtualizedTableHelper`, and other toolkit helpers

A separate, local (in-repo) skill lives at [skills/rag-quality-eval/SKILL.md](skills/rag-quality-eval/SKILL.md) — evaluates the RAG query pipeline (routing, retrieval, generation, citations) against a 16-question gold standard over the `test-rag-plugin` library, for benchmarking a preset/model/retrieval change. It is not auto-discovered by Claude Code; make it invocable with `ln -s ../../skills/rag-quality-eval .claude/skills/rag-quality-eval`, or just read the SKILL.md directly.

### Development Workflow

**Hot Reload Plugin Development Server:**

- This project uses the `zotero-plugin` development scaffold (<https://zotero-plugin-dev.github.io/zotero-plugin-scaffold/quick-start.html>)
- **DO NOT rebuild the plugin** after making changes to plugin source files
- The development server automatically reloads changes in Zotero
- To start development mode: `npm run start` (or appropriate command from package.json)
- Only use `scripts/build_plugin.py` for creating final distribution builds

### UI Development - Pragmatic Approach

**XUL (XML User Interface Language) is deprecated in Firefox but still functional in Zotero 7/8.**

**Recommended Approach:**

- Use **HTML elements with `html:` namespace** when possible for future-proofing
- **XUL is acceptable** for dialogs, preferences, and UI components if it simplifies development
- Prefer HTML for new code, but don't block on XUL if it works
- Focus on functionality over ideological purity

**Common Patterns:**

- XUL `<dialog>` with HTML children using `html:` namespace works well
- Mix XUL layout (`<vbox>`, `<hbox>`) with HTML form elements
- Use `createXULElement()` for menu items and structural elements
- Use `html:` prefix for form inputs, labels, buttons when feasible

### Dialog and Window Creation

For creating dialog windows in Zotero plugins:

1. Use XUL `<dialog>` or `<window>` as root element for `window.openDialog()`
2. Mix HTML elements (with `html:` namespace) for form controls
3. Apply styles using standard CSS files
4. Reference working plugin examples in `zotero-addons/` directory

## Code Quality

- **Type Hints**: Use Python type hints for all function signatures and class attributes
- **Docstrings**: Document all public functions, classes, and modules using clear docstrings
- **Error Handling**: Implement proper error handling with specific exception types
- **Logging**: Use appropriate logging levels (DEBUG, INFO, WARNING, ERROR) for operational visibility. In Zotero plugin scripts, use `console.log/warn/error` as normal — the `console` object is patched at the top of each script to route output through `Services.console` so messages appear in the Browser Console (Tools > Developer > Browser Console). See `docs/zotero-plugin-dev.md` for details.
- **Code Style**: Follow PEP 8 for Python, Standard JavaScript style for Node.js
- **Console Output**: Avoid Unicode emoji characters (✅ ❌ ➜ etc.) in print statements as they cause UnicodeEncodeError on Windows. Use ASCII alternatives like `[PASS]`, `[FAIL]`, `->` instead

## Version Control

- Write clear, descriptive commit messages
- Make atomic commits that represent single logical changes
- Reference issues/tasks in commit messages when applicable

### Branching Strategy

- **`devel` is the default branch for day-to-day work.** Commit directly to it, or use a short-lived feature branch off it for larger/riskier changes. CI runs on `devel`, but nothing is ever released from it.
- **`main` is protected and release-only.** Changes land there only via a pull request from `devel` (the repo owner can override this for an emergency hotfix). Merging into `main` runs CI and, on success, triggers an automatic semantic-release (version bump, changelog, GitHub release, Docker image, XPI).
- Unless told otherwise, do new work on `devel` (or a feature branch off it), not `main`. Only open a `devel` → `main` PR when the user explicitly asks to release.
- See [docs/ci-cd.md](docs/ci-cd.md) for the full CI/CD and release workflow.

### Working with git worktrees and subagents

- When implementation work is happening in a git worktree (e.g. via subagent-driven-development or executing-plans), every subagent prompt dispatched for that work MUST explicitly state the worktree's absolute path and instruct the subagent to `cd` there and verify (`pwd`, `git branch --show-current`) as its first action, and to make **all** file edits, test runs, and commits from that directory — never from the original repo checkout.
- Explicitly tell every such subagent **not to commit to `main`** (or whatever the original checkout's branch is) under any circumstances. A subagent that ignores or loses track of its working-directory instruction can silently commit to the main checkout instead of the worktree, defeating the entire purpose of the isolation and requiring a manual fix (cherry-pick the stray commit into the worktree, then reset the main checkout back to before it).
- Before trusting a subagent's "commit created" report, verify the commit actually landed on the worktree's branch (e.g. `git log --oneline -1` from the worktree, or `git branch --contains <sha>`), not just that a SHA was produced.

### Running the backend + plugin dev servers from a worktree

A fresh worktree only has git-tracked files, so several things the main checkout already has (env config, a downloaded spaCy model, indexed Qdrant data) are missing and must be set up before `npm start` / `zotero-plugin dev` will work there. Steps, in order:

1. **Copy `.env` from the main checkout.** It's gitignored, so a new worktree has none:

   ```bash
   cp /path/to/main-checkout/.env /path/to/worktree/.env
   ```

   Without this, the plugin dev server fails immediately with `ZOTERO_PLUGIN_ZOTERO_BIN_PATH environment variable is not set`, and the backend fails at request time on missing API keys.
   **Careful with shell redirection here** — if the source file doesn't end in a newline, `>>`-appending a new line to it (see step 3) will silently concatenate onto the last existing line instead of starting a new one (e.g. `ZOTERO_API_KEY=abc` + append `DATA_PATH=...` → `ZOTERO_API_KEY=abcDATA_PATH=...`, corrupting both values). Always `Read` the tail of the file after any append to confirm it landed on its own line.

2. **Install any Python packages the worktree's own `.venv` is missing that aren't declared as project dependencies** (e.g. the `en_core_web_sm` spaCy model, which is downloaded as a standalone wheel, not a `pyproject.toml` dependency — the main checkout's `.venv` already has it, a fresh worktree `.venv` doesn't). Symptom: a backend request fails with `spaCy model 'en_core_web_sm' not found`. Fix:

   ```bash
   cd /path/to/worktree
   unset VIRTUAL_ENV   # otherwise uv may silently install into the main checkout's .venv instead
   uv pip install --python .venv/bin/python3 "https://github.com/explosion/spacy-models/releases/download/en_core_web_sm-3.8.0/en_core_web_sm-3.8.0-py3-none-any.whl"
   ```

   Verify it landed in the right place: `.venv/bin/python3 -c "import en_core_web_sm; print(en_core_web_sm.__file__)"` should print a path inside the worktree, not the main checkout.

3. **To reuse the main checkout's already-indexed Qdrant/vector data** (instead of starting from an empty index — useful for testing metadata-sync/query features against real data without re-indexing), add `DATA_PATH` to the worktree's `.env` pointing at the main checkout's `data/` directory:

   ```bash
   printf '\nDATA_PATH=/path/to/main-checkout/data\n' >> /path/to/worktree/.env
   ```

   **Only one backend process can hold that embedded-Qdrant storage directory open at a time** (local/embedded mode uses a file lock) — stop the main checkout's backend (and any other process pointed at the same `data/` dir) before starting the worktree's, or you'll get a lock error. Since this makes the worktree write into what is otherwise the main checkout's data, treat any data mutated during testing as real (e.g. metadata pushed to an item during a live-sync test really changes that item's stored payload) — acceptable for verifying a feature that's *supposed* to mutate exactly that, but don't do this against data you care about keeping pristine.

4. **Start the two dev servers** (in separate terminals, from the worktree directory): `npm start` for the backend, `npm run start` (or the scaffold's dev command) for the plugin — see "Live Server" and "Hot Reload Plugin Development Server" above for the normal (non-worktree) versions of these steps; nothing else about starting them differs once steps 1-3 are done.

5. **Sanity-check before testing:** `ps aux | grep -i "uvicorn\|zotero-plugin dev"` should show both processes running from the worktree path (`.../.claude/worktrees/<name>/...`), not the main checkout — a stale server left running from the main checkout will silently serve old code on the same port.

## Debugging

- if you insert code that is only for debugging, mark it as such so that it can be easily idenitified and removed after the code has been fixed (e.g., by a `# DEBUG` trailing comment or `# BEGIN DEBUG`/`# END DEBUG` header and footer for longer code fragments).
- **Any script that creates a `VectorStore` must have `QDRANT_URL` set** (the live backend's `.env` now sets it unconditionally) — without it, Qdrant silently falls back to a separate, disconnected embedded-mode store instead of the sidecar container everything else reads from. See "Live Query Debugging" below (`--inspect-index`) for the full incident this caused and why the embedded store is no longer at its default path.
- A document's library being "indexed" does not mean that document has chunks in the *currently active* embedding collection. The Zotero "✅ rag-indexed" tag is per-attachment, not per-embedding-model — it survives a preset/embedding-model switch even though the new model's collection starts empty for every item, and nothing forces a re-index until the incremental indexer actually runs again. Before concluding a retrieval or generation bug ("the model ignored source X", "recall is low on this question"), confirm the relevant attachment actually has chunks right now: `POST /api/indexed-tags/check` with `{library_id, attachment_keys}` gives a live, API-only answer (no direct DB access, safe to call anytime) — don't infer indexed state from the tag, from `/api/libraries` listing the library at all, or from a trace's `documents_grouped` count alone. A whole class of "retrieval misses facts" reports can be this instead of a ranking/tuning problem; checking first avoids tuning `top_k`/`score_threshold` against a symptom that re-indexing fixes outright.
- A long-running maintenance script that isn't atomic per item (e.g. `bin/index_libraries.py`, which deletes an item's old chunks before re-inserting the new ones) must not be run under an aggressive external timeout (`gtimeout`, a short background-job deadline, etc.) — killing it between the delete and the re-insert leaves that item with zero chunks, strictly worse than before the run started. It resumes correctly on its own (it detects its own stale lock file and continues), but prefer letting it run to natural completion, or at least re-run it immediately to completion after any interruption, rather than treating a partial run as good enough.
- `scripts/server.py stop` also stops the plugin dev server, which in turn kills any Zotero process whose name matches "zotero" (`scripts/zotero_plugin.py`'s `get_zotero_processes()` matches by process name, not by `-profile`) — the exact anti-pattern "Never kill/restart Zotero by name" below warns about, just reached indirectly through a command that looks like it only touches the backend. Check `ps aux | grep -i zotero` for the `-profile` flag before running `scripts/server.py stop` (or `npm run dev:stop`) if a plugin dev server might be running alongside a separate main Zotero instance.

## Documentation

- Maintain up-to-date README.md files in each major directory
- Document API endpoints with request/response examples
- Include setup and installation instructions
- Document configuration options and environment variables
- Keep inline comments focused on "why" rather than "what"
- In Javascript files, use TypeScript-compatible JSDOC annotations throughout for typing variables and documenting function parameters. Use the full power or typescript embedded in JSDoc, don't use generic types. Remember this is plain javascript, don't use Typescript directly.
- **Never fix markdown lint issues (formatting, table style, etc.) in files under `docs/history/`** (including `docs/history/implementation/`). These are historical/implementation-progress records written for agent consumption when resuming work, not published documentation — don't spend edits polishing their formatting.
- **User-facing documentation (README, CLAUDE.md's operational sections, `docs/*.md` architecture/setup guides, `.env.dist` comments, plugin UI/help text) must describe only the current status-quo behavior — do not reference prior behavior a feature migrated from ("previously X, now Y", "as of the Z migration", etc.).** The software is not yet publicly released, so there is no installed base that needs migration context; mentioning a superseded behavior only confuses a reader who never saw it. This rule applies for any `1.*` release; it no longer applies once the project reaches `2.0` or later (at that point documenting migrations for upgrading users becomes appropriate). This does **not** apply to `docs/history/` and `docs/superpowers/` records, which are explicitly historical/planning documents for agent consumption, not user-facing docs.

## Implementation progress documentation

- When implementing the master implementation plan,  create an document for each phase where you document what has been implemented and, after a phase is complete,  add short summary at the end of `master.md` and link to this document.
- If a step in a phase is complex, document that step separately. The master and the implementation documents should allow you to resume work in separate sessions any time.

## Security

- Never commit secrets, API keys, or credentials to version control
- Use environment variables for all sensitive configuration
- **Never put a secret in `.env` unless absolutely necessary** (i.e. nothing else can hold it — `AUTOINDEX_SECRET`, the Fernet key that decrypts the secret store, is the canonical example: it can't be stored by the thing it unlocks). Provider/API credentials belong in the encrypted secret store (`backend/services/secret_store.py`; add one interactively with `uv run python scripts/setup_credentials.py`) instead of as plaintext `.env` lines. When a script needs a stored secret, extract it programmatically into a variable — e.g. `backend.services.secret_store.get_key_store()` /`AutoIndexKeyStore.get_decrypted_embedding_key()`, the pattern `bin/debug_get_zotero_key.py` uses — rather than reading it from an env var or a `.env` file.
- Validate and sanitize all user inputs
- Use parameterized queries to prevent injection attacks
- Keep dependencies updated to patch security vulnerabilities
- **Never echo, print, or otherwise expose a credential's literal value in a session** — not in command output, not in a tool call's own command text, not in a file. This includes indirect leaks: a captured `$VAR` is still exposed if a later command prints it (directly, via `echo`/`printf`, or incidentally via something like `ps -o command`/`ps aux`, which prints full argv including any secret passed as a CLI argument), and a key fetched into a shell variable is still exposed if that fetch command itself embeds the plaintext value in its own invocation rather than reading it from a file/env var. Prefer sourcing `.env` (or whatever env file holds the credential) and referencing the resulting shell/environment variable via bash expansion (`"$API_KEY"`) in subsequent commands, rather than ever typing, printing, or re-displaying the literal value. When a command must pass a secret as a CLI argument to another program (unavoidable for some CLIs), avoid any follow-up command that would echo that process's argv back (e.g. check a background job with `ps -p <pid> -o pid,etime,%cpu` — omit the `command`/`args`/`cmd` column — rather than `ps aux | grep ...` or any `ps -o command`).

## Performance

- Implement batch processing for large datasets
- Use async/await for I/O-bound operations
- Consider caching for frequently accessed data
- Profile code to identify bottlenecks before optimizing
- Document performance considerations for resource-intensive operations

## FastAPI: Never block the event loop

In FastAPI, **`async def` route handlers must not call synchronous blocking I/O** (e.g. synchronous Qdrant `scroll()`, `set_payload()`, file reads, or any other blocking call). Doing so freezes the entire asyncio event loop for the duration of the call — no other requests can be processed, active HTTP connections go silent, and clients drop them with `NetworkError` before the response is ever sent.

**Rule**: If a route handler only calls synchronous (non-awaitable) code, declare it as `def`, not `async def`. FastAPI automatically runs `def` handlers in a thread pool (`anyio.to_thread`), keeping the event loop free.

```python
# WRONG — blocks the event loop for every Qdrant call in the loop
async def batch_update_metadata(request: ..., vector_store = Depends(...)):
    for item in request.items:
        vector_store.update_item_metadata(...)   # synchronous Qdrant I/O

# CORRECT — FastAPI runs this in a thread pool
def batch_update_metadata(request: ..., vector_store = Depends(...)):
    for item in request.items:
        vector_store.update_item_metadata(...)
```

If a handler mixes `await` calls with blocking I/O, wrap the blocking parts in `asyncio.to_thread()`:

```python
async def mixed_handler(...):
    await some_async_operation()
    result = await asyncio.to_thread(vector_store.slow_sync_call, ...)
```

## Calling command line utilities

- Remember or check what platform you are running on to generate the right CLI commands (e.g. Windows PowerShell vs. Mac ZSH or Linux bash)
- When using python on the command line, always use `uv run python`
- For more complex tasks, create a python script in the `scripts` dir and run it.
