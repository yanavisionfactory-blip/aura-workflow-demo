"""Read-only provider directories; discovery never authorizes or certifies an app."""
import re
from datetime import UTC, datetime, timedelta
from urllib.parse import urlencode

from sqlalchemy import select

from . import composio_google
from .composio_generic import eligible_toolkit, marketplace_settings
from .models import ManagedConnectorCatalog
from .pipedream_connect import PipedreamClient, canonical_provider_slug, marketplace_entry

REFRESH_INTERVAL = timedelta(hours=6)
MAX_PAGES = 200


def composio_entry(item):
    if not isinstance(item, dict) or item.get("is_custom") is True:
        return None
    if item.get("type") not in (None, "native") or item.get("access") not in (None, "all", "public"):
        return None
    slug = str(item.get("slug") or "").strip().lower()
    if not re.fullmatch(r"[a-z0-9][a-z0-9_-]{0,149}", slug):
        return None
    name = str(item.get("name") or slug).strip()[:200]
    # Match existing exact Google integrations even when vendor spelling differs.
    for definition in composio_google.PROVIDERS.values():
        if slug == definition[0]:
            name = definition[1]
            break
    if not name:
        return None
    meta = item.get("meta") or {}
    if not isinstance(meta, dict):
        meta = {}
    categories = [
        str(value.get("name") or value.get("slug") or "")[:80]
        for value in (meta.get("categories") or [])
        if isinstance(value, dict)
    ][:12]
    return {
        "provider": "composio-discovery-" + slug.replace("_", "-"),
        "canonical_provider": canonical_provider_slug(name),
        "display_name": name,
        "aliases": [slug, name],
        "categories": [value for value in categories if value],
        "source": "composio_directory",
        "vendor_toolkit": slug,
        "composio_managed_oauth": eligible_toolkit(item),
        "tool_count_hint": meta.get("tools_count") if isinstance(meta.get("tools_count"), int) else 0,
        "connection_backend": "composio",
        "availability": "coming_soon",
        "connectable": False,
        "eligible_for_one_click": False,
        "requestable": False,
        "capability_count": 0,
        "setup_hint": "Available in Composio · AURA verification required",
    }


async def composio_directory(settings):
    settings = marketplace_settings(settings)
    result = {}
    cursor = None
    seen = set()
    for _ in range(MAX_PAGES):
        params = {"type": "native", "limit": 100, "sort_by": "alphabetically"}
        if cursor:
            params["cursor"] = cursor
        page = await composio_google.request(settings, "GET", "/toolkits?" + urlencode(params))
        items = page.get("items")
        if not isinstance(items, list):
            raise TypeError("Invalid Composio directory page")
        for item in items:
            entry = composio_entry(item)
            if entry:
                result[entry["provider"]] = entry
        cursor = page.get("next_cursor")
        if not cursor:
            return list(result.values())
        if not isinstance(cursor, str) or cursor in seen:
            raise ValueError("Repeated Composio directory cursor")
        seen.add(cursor)
    raise ValueError("Composio directory pagination limit exceeded")


async def pipedream_directory(client):
    result = {}
    cursor = None
    seen = set()
    for _ in range(MAX_PAGES):
        params = {"limit": 100, "sort_key": "name", "sort_direction": "asc"}
        if cursor:
            params["after"] = cursor
        page = await client._request("GET", "/v1/connect/apps", params=params)
        if not isinstance(page, dict) or not isinstance(page.get("data"), list):
            raise TypeError("Invalid Pipedream directory page")
        for app in page["data"]:
            if not isinstance(app, dict) or not (app.get("name_slug") or app.get("name")):
                continue
            entry = marketplace_entry(app, connectable=False)
            entry.update(capability_count=0, eligible_for_one_click=False)
            result[entry["provider"]] = entry
        info = page.get("page_info") or {}
        cursor = info.get("end_cursor")
        if info.get("has_more") is False or not page["data"] or not cursor:
            if isinstance(info.get("total_count"), int) and len(result) < info["total_count"]:
                raise ValueError("Incomplete Pipedream directory")
            return list(result.values())
        if not isinstance(cursor, str) or cursor in seen:
            raise ValueError("Repeated Pipedream directory cursor")
        seen.add(cursor)
    raise ValueError("Pipedream directory pagination limit exceeded")


async def read_directory(session, source):
    row = await session.scalar(select(ManagedConnectorCatalog).where(ManagedConnectorCatalog.source == source))
    return {
        "providers": list(row.providers or []) if row else [],
        "provider_count": row.provider_count if row else 0,
        "refreshed_at": row.refreshed_at.isoformat() if row and row.refreshed_at else None,
    }


async def refresh_directory(session, source, settings):
    row = await session.scalar(select(ManagedConnectorCatalog).where(ManagedConnectorCatalog.source == source))
    now = datetime.now(UTC)
    if row and row.refreshed_at:
        refreshed = row.refreshed_at
        if refreshed.tzinfo is None:
            refreshed = refreshed.replace(tzinfo=UTC)
        metadata_ready = source != "composio" or all("vendor_toolkit" in entry for entry in (row.providers or []))
        if now - refreshed < REFRESH_INTERVAL and metadata_ready:
            return None
    if source == "composio":
        if not marketplace_settings(settings).composio_api_key.get_secret_value().strip():
            return None
        entries = await composio_directory(settings)
    elif source == "pipedream_directory":
        client = PipedreamClient(settings)
        if not client.configured:
            return None
        entries = await pipedream_directory(client)
    else:
        raise ValueError("Unknown marketplace directory")
    if not entries:
        raise ValueError("Empty provider directory; keeping previous snapshot")
    if row is None:
        row = ManagedConnectorCatalog(source=source)
        session.add(row)
    row.providers = sorted(entries, key=lambda item: (item["display_name"].casefold(), item["provider"]))
    row.provider_count = len(entries)
    row.refreshed_at = now
    await session.flush()
    return len(entries)
