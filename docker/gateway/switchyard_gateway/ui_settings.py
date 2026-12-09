"""Apply the Admin UI switches this gateway manages, at proxy start.

LiteLLM keeps its UI switches (for example `enable_chat_ui`, the Chat page) in
the database and only lets an admin change them when `store_model_in_db` is
on. The catalog keeps `store_model_in_db: false`, so that models and settings
come from the reviewed files only. This module writes the managed switches to
the same database row LiteLLM reads, from GATEWAY_UI_SETTINGS, each time the
proxy starts:

    GATEWAY_UI_SETTINGS={"enable_chat_ui": true}

Only the keys in MANAGED are accepted, and only booleans. Other stored
switches are left as they are. `desired` and `merge` have no third-party
imports, so the host-side unit tests load this module on its own.
"""

from __future__ import annotations

import asyncio
from collections.abc import Mapping
import json
import sys

VARIABLE = "GATEWAY_UI_SETTINGS"
# UI switches the deployment sets. Add a key here to manage another one.
MANAGED = frozenset({"enable_chat_ui"})
ROW_ID = "ui_settings"
# The database client appears once the migrations ran: three minutes covers a first start.
ATTEMPTS = 90
DELAY_SECONDS = 2.0
_tasks: set[asyncio.Task] = set()


def desired(environ: Mapping[str, str]) -> dict[str, bool]:
    """The switches GATEWAY_UI_SETTINGS asks for; raises ValueError on anything else."""
    text = (environ.get(VARIABLE) or "").strip()
    if not text or text == "unset":
        return {}
    try:
        value = json.loads(text)
    except json.JSONDecodeError as error:
        raise ValueError(f"{VARIABLE} must be a JSON object: {error}") from error
    if not isinstance(value, dict):
        raise ValueError(f"{VARIABLE} must be a JSON object")
    for key, setting in value.items():
        if key not in MANAGED:
            raise ValueError(f"{VARIABLE}: {key} is not a managed UI switch ({', '.join(sorted(MANAGED))})")
        if not isinstance(setting, bool):
            raise ValueError(f"{VARIABLE}: {key} must be true or false")
    return value


def merge(existing: Mapping[str, object], wanted: Mapping[str, bool]) -> tuple[dict, bool]:
    """Stored switches with the managed ones applied, and whether anything changed."""
    merged = {**existing, **wanted}
    return merged, merged != dict(existing)


def _log(event: str, **fields: object) -> None:
    sys.stdout.write(json.dumps({"event": event, **fields}) + "\n")
    sys.stdout.flush()


async def apply(wanted: Mapping[str, bool], attempts: int = ATTEMPTS, delay: float = DELAY_SECONDS) -> bool:
    """Write the switches once the proxy's database client is ready; True when stored."""
    try:
        from litellm.proxy import proxy_server
        from litellm.proxy.ui_crud_endpoints import proxy_setting_endpoints as endpoints
        from litellm.repositories.table_repositories import UISettingsRepository
    except ImportError as failure:
        # This runs as a background task: an exception here would be lost, so log it.
        _log("ui_settings_failed", settings=dict(wanted), error=f"LiteLLM moved a module this uses: {failure}"[:300])
        return False

    error = "the database client never became ready"
    for _ in range(attempts):
        client = getattr(proxy_server, "prisma_client", None)
        if client is not None:
            try:
                table = UISettingsRepository(client).table
                row = await table.find_unique(where={"id": ROW_ID})
                raw = getattr(row, "ui_settings", None) if row else None
                existing = (json.loads(raw) if isinstance(raw, str) else dict(raw)) if raw else {}
                merged, changed = merge(existing, wanted)
                if changed:
                    stored = json.dumps(merged)
                    await table.upsert(
                        where={"id": ROW_ID},
                        data={"create": {"id": ROW_ID, "ui_settings": stored}, "update": {"ui_settings": stored}},
                    )
                # LiteLLM caches the row for ten minutes (in ui_settings_cache since 1.113); drop a stale copy.
                await proxy_server.ui_settings_cache.async_set_cache(
                    key=endpoints.UI_SETTINGS_CACHE_KEY,
                    value={k: v for k, v in merged.items() if k in endpoints.ALLOWED_UI_SETTINGS_FIELDS},
                    ttl=endpoints.UI_SETTINGS_CACHE_TTL,
                )
                _log("ui_settings_applied", settings=dict(wanted), changed=changed)
                return True
            except Exception as failure:  # noqa: BLE001 - the tables may not exist until the migrations finish
                error = f"{type(failure).__name__}: {failure}"
        await asyncio.sleep(delay)
    _log("ui_settings_failed", settings=dict(wanted), error=error[:300])
    return False


def schedule(environ: Mapping[str, str]) -> bool:
    """Start `apply` on the proxy's event loop; False when there is nothing to do."""
    wanted = desired(environ)
    if not wanted:
        return False
    try:
        loop = asyncio.get_running_loop()
    except RuntimeError:
        _log("ui_settings_skipped", reason="no running event loop")
        return False
    task = loop.create_task(apply(wanted))
    _tasks.add(task)
    task.add_done_callback(_tasks.discard)
    return True
