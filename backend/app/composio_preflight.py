"""Read-only Composio readiness check. Run in the existing backend environment.

Never emits API keys, authorization IDs, vendor response bodies, or account data.
"""
import asyncio
import json

from . import composio_google
from .config import get_settings


async def checks():
    settings = get_settings()
    results = {}
    for provider in composio_google.PROVIDERS:
        results[provider] = {
            "configured": composio_google.configured(settings, provider),
            "auth_config_verified": await composio_google.auth_config_ready(settings, provider),
        }
    return results


def main():
    output = asyncio.run(checks())
    print(json.dumps(output, sort_keys=True))
    return 0 if all(item["auth_config_verified"] for item in output.values()) else 1


if __name__ == "__main__":
    raise SystemExit(main())
