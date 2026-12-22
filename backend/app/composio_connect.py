"""Read-only Composio project check. No customer accounts or credentials are returned."""
import asyncio
from datetime import UTC, datetime

import httpx

from .config import Settings

BASE_URL = "https://backend.composio.dev/api/v3"


async def project_status(settings: Settings, *, transport=None) -> str:
    key = settings.composio_api_key.get_secret_value().strip()
    if settings.canary_mode or not key:
        return "disabled"
    if not key.isascii() or not key.isprintable():
        return "invalid_key"
    try:
        async with asyncio.timeout(8), httpx.AsyncClient(
            timeout=5, follow_redirects=False, transport=transport
        ) as client:
            response = await client.get(
                BASE_URL + "/auth_configs", params={"limit": 1}, headers={"x-api-key": key},
            )
            if response.status_code == 401:
                return "key_rejected"
            if response.status_code == 403:
                return "access_denied"
            if response.status_code != 200:
                return "unavailable"
            # Configs may contain secrets. Never log, cache or forward the response.
            data = response.json()
            if not isinstance(data, dict) or not isinstance(data.get("items"), list):
                return "invalid_response"
            return "project_verified" if data["items"] else "project_verified_no_configs"
    except (httpx.HTTPError, TimeoutError, ValueError):
        return "unavailable"


async def monitor_project(state, settings: Settings) -> None:
    while True:
        status = await project_status(settings)
        state.composio = {"status": status, "checked_at": datetime.now(UTC).isoformat()}
        await asyncio.sleep(900 if status.startswith("project_verified") else 300)
