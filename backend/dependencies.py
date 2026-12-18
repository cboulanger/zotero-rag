"""
Shared FastAPI dependencies.

Provides the application-level VectorStore singleton and embedding service
factory, consumed via FastAPI's Depends() injection.
"""

import json
import logging
import re
import threading
import time
from pathlib import Path
from typing import Optional
from fastapi import HTTPException, Request

from backend.config.settings import get_settings
from backend.db.vector_store import VectorStore
from backend.services.access_gate import is_loopback, passes_gate
from backend.services.index_event_log import IndexEventLog
from backend.providers import get_provider_or_none
from backend.services.embeddings import EmbeddingService, create_embedding_service, RemoteEmbeddingService
from backend.services.llm import LLMService, create_llm_service, RemoteLLMService
from backend.services.zotero_identity import ZoteroIdentity, get_identity_cache
from backend.zotero.group_roles import get_admin_role_cache

logger = logging.getLogger(__name__)


async def resolve_zotero_identity(request: Request) -> Optional[ZoteroIdentity]:
    """Resolve and gate the caller's Zotero identity for the current request.

    Returns None for the loopback no-auth path (Part 4) — single trusted local
    user, no per-library enforcement needed (see access_gate.assert_can_access()).
    Raises HTTPException: 401 for a missing/invalid/revoked key, 403 if the
    Part 2 gate rejects an otherwise-valid identity, 503 if zotero.org is
    unreachable with no cached validation to fall back on.

    Called once per request by the auth middleware in backend/main.py, which
    stashes the result on request.state.zotero_identity for every /api/*
    request. Route handlers should depend on get_zotero_identity instead,
    not this function directly, to avoid re-validating the key a second time.
    """
    settings = get_settings()
    if is_loopback(settings):
        return None

    zotero_key = request.headers.get("X-Zotero-API-Key")
    if not zotero_key:
        raise HTTPException(status_code=401, detail="Missing X-Zotero-API-Key header.")

    validation = await get_identity_cache().resolve(zotero_key)
    if not validation.read_only:
        status_code = 503 if validation.transient else 401
        raise HTTPException(status_code=status_code, detail=validation.reason or "Invalid Zotero API key.")

    identity = ZoteroIdentity(user_id=validation.user_id, username=validation.username, targets=validation.targets)
    if not passes_gate(identity, settings):
        raise HTTPException(status_code=403, detail="This Zotero account is not authorized to use this server.")
    return identity


def get_zotero_identity(request: Request) -> Optional[ZoteroIdentity]:
    """FastAPI dependency: read back the identity the auth middleware resolved.

    Route handlers should depend on this — not resolve_zotero_identity
    directly — to avoid re-validating the key a second time per request.

    The auth middleware in backend/main.py sets request.state.zotero_identity
    on every /api/* request (calling resolve_zotero_identity once), so this
    simply reads back that live value. It returns None on loopback
    deployments, which access_gate.assert_can_access() treats as "skip
    per-library enforcement".
    """
    return getattr(request.state, "zotero_identity", None)


async def require_authorized_group_admin(request: Request) -> Optional[ZoteroIdentity]:
    """FastAPI dependency gating admin-only auto-index control routes.

    Loopback deployments bypass this (same trust boundary as
    resolve_zotero_identity's Part 4 exception) — localhost access already
    implies shell access to the host. Everywhere else, AUTHORIZED_GROUP_ID
    must be configured and the caller's Zotero key must belong to an
    owner/admin of that group (backend.zotero.group_roles.is_group_admin).
    """
    settings = get_settings()
    if is_loopback(settings):
        return None
    if not settings.authorized_group_id:
        raise HTTPException(status_code=503, detail="Admin controls require AUTHORIZED_GROUP_ID to be configured.")
    identity = get_zotero_identity(request)
    if identity is None:
        raise HTTPException(status_code=401, detail="Missing or invalid Zotero API key.")
    api_key = request.headers.get("X-Zotero-API-Key", "")
    if not await get_admin_role_cache().is_admin(identity.user_id, settings.authorized_group_id, api_key):
        raise HTTPException(status_code=403, detail="This Zotero account is not an admin of the authorizing group.")
    return identity


def get_client_api_keys(request: Request) -> dict[str, str]:
    """Extract client-supplied *personal* API keys from request headers.

    Only `kind == "api_key"` fields are read from headers — a `shared_base_url`/
    `shared_api_key` field (e.g. remote-mpcdf) is deliberately never read from a
    per-request header; it's admin-set globally via POST /api/config/remote-fields
    and resolved server-side (backend.services.admin_settings_store), the same for
    every caller and for the cron indexer.
    """
    settings = get_settings()
    preset = settings.get_hardware_preset()
    keys: dict[str, str] = {}
    for key_info in RemoteEmbeddingService.required_client_fields(preset.embedding):
        if key_info["kind"] != "api_key":
            continue
        val = request.headers.get(key_info["header_name"])
        if val:
            keys[key_info["key_name"]] = val
    for key_info in RemoteLLMService.required_client_fields(settings):
        if key_info["kind"] != "api_key":
            continue
        val = request.headers.get(key_info["header_name"])
        if val:
            keys[key_info["key_name"]] = val
    from backend.services.rerank import rerank_client_fields

    for key_info in rerank_client_fields(preset.rerank):
        val = request.headers.get(key_info["header_name"])
        if val:
            keys[key_info["key_name"]] = val
    return keys


def make_embedding_service(client_api_keys: dict[str, str] | None = None) -> EmbeddingService:
    """Create an EmbeddingService from current settings, overriding API key with client-supplied value."""
    settings = get_settings()
    if settings.testing:
        from backend.services.embeddings import MockEmbeddingService, _KNOWN_DIMS
        model_name = settings.get_hardware_preset().embedding.model_name
        dim = next((d for k, d in _KNOWN_DIMS.items() if k in model_name), 1024)
        return MockEmbeddingService(embedding_dim=dim)
    preset = settings.get_hardware_preset()
    api_key_env = preset.embedding.model_kwargs.get("api_key_env")
    client_key = (client_api_keys or {}).get(api_key_env) if api_key_env else None
    return create_embedding_service(
        preset.embedding,
        cache_dir=str(settings.model_weights_path),
        api_key=client_key,
        hf_token=settings.get_api_key("HF_TOKEN"),
        data_path=settings.data_path,
        provider=get_provider_or_none(preset, "embedding"),
    )


def make_llm_service(client_api_keys: dict[str, str] | None = None, model_name_override: str | None = None) -> LLMService:
    """Create an LLMService from current settings, overriding API key with client-supplied value."""
    settings = get_settings()
    if settings.testing:
        from backend.services.llm import MockLLMService
        return MockLLMService()
    preset = settings.get_hardware_preset()
    api_key_env = preset.llm.model_kwargs.get("api_key_env")
    client_key = (client_api_keys or {}).get(api_key_env) if api_key_env else None
    return create_llm_service(settings, api_key=client_key, model_name_override=model_name_override)


def _model_slug(model_name: str) -> str:
    """Convert a model name to a filesystem-safe directory name."""
    return re.sub(r"[^a-zA-Z0-9_-]", "-", model_name).strip("-")


def _migrate_legacy_db(vector_db_path: Path) -> None:
    """Rename a legacy flat Qdrant DB into the new per-model subdirectory layout.

    NOTE FOR FUTURE AGENTS: This migration helper exists only for users upgrading
    from the pre-subdirectory layout. Once all deployed instances have been migrated
    (i.e., no flat `embedding_config.json` will exist at `vector_db_path` root),
    this function and its call site in `make_vector_store()` can be removed.
    Ask the user before removing it.
    """
    config_file = vector_db_path / "embedding_config.json"
    if not config_file.exists():
        return  # already migrated or no DB yet

    config = json.loads(config_file.read_text(encoding="utf-8"))
    legacy_slug = _model_slug(config.get("model_name", "unknown"))

    # Atomically: rename vector_db_path → sibling temp, recreate it, move temp inside
    tmp = vector_db_path.parent / (vector_db_path.name + "_migrating")
    vector_db_path.rename(tmp)
    vector_db_path.mkdir(parents=True, exist_ok=True)
    tmp.rename(vector_db_path / legacy_slug)
    logger.info("Migrated legacy Qdrant DB to %s", vector_db_path / legacy_slug)


def make_vector_store() -> VectorStore:
    """Open a VectorStore instance using the current settings."""
    settings = get_settings()
    embedding_service = make_embedding_service()
    model_name = embedding_service.get_model_name()
    storage_path = settings.vector_db_path / _model_slug(model_name)
    qdrant_url = settings.qdrant_url or None
    if not qdrant_url:
        _migrate_legacy_db(settings.vector_db_path)
    store = VectorStore(
        storage_path=storage_path,
        embedding_dim=embedding_service.get_embedding_dim(),
        embedding_model_name=model_name,
        url=qdrant_url,
        timeout=settings.qdrant_timeout,
    )
    store.index_events = IndexEventLog(settings.index_events_path)
    return store


# Minimum seconds between attempts to open the VectorStore after it failed.
VECTOR_STORE_RETRY_INTERVAL_S = 30.0
_vector_store_lock = threading.Lock()
_vector_store_last_attempt: float = float("-inf")


def get_vector_store(request: Request) -> Optional[VectorStore]:
    """
    FastAPI dependency that returns the application-wide VectorStore singleton.

    The singleton is opened once at startup (lifespan) and closed on shutdown,
    so all requests share a single Qdrant client and avoid the per-request
    lock-acquisition race that causes BlockingIOError / "already accessed by
    another instance" errors with the local Qdrant storage backend.

    If it could not be opened at startup (e.g. Qdrant or the embedding service
    was not yet reachable), it is opened on a later request, at most once every
    ``VECTOR_STORE_RETRY_INTERVAL_S`` seconds. Returns None while that fails;
    routes answer 503 then.
    """
    store = getattr(request.app.state, "vector_store", None)
    if store is not None:
        return store
    return reconnect_vector_store(request.app)


def reconnect_vector_store(app) -> Optional[VectorStore]:
    """
    Open the VectorStore singleton on ``app.state`` if it is missing, rate-limited
    to one attempt every ``VECTOR_STORE_RETRY_INTERVAL_S`` seconds across all
    requests. Returns the store, or None if it is still unavailable.
    """
    global _vector_store_last_attempt
    with _vector_store_lock:
        store = getattr(app.state, "vector_store", None)
        if store is not None:
            return store
        now = time.monotonic()
        if now - _vector_store_last_attempt < VECTOR_STORE_RETRY_INTERVAL_S:
            return None
        _vector_store_last_attempt = now
        try:
            store = make_vector_store()
        except Exception as e:
            logger.warning(
                f"VectorStore still unavailable: {e} — next attempt in "
                f"{VECTOR_STORE_RETRY_INTERVAL_S:.0f}s"
            )
            return None
        app.state.vector_store = store
        logger.info("VectorStore singleton initialised after startup")
        return store
