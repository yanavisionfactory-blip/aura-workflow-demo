import httpx
import pytest

from app.composio_connect import project_status
from app.config import Settings


@pytest.mark.parametrize("code,payload,expected", [
    (200, {"items": [{"credentials": {"secret": "private"}}]}, "project_verified"),
    (200, {"items": []}, "project_verified_no_configs"),
    (200, {"error": "private"}, "invalid_response"),
    (401, {}, "key_rejected"),
    (403, {}, "access_denied"),
    (302, {}, "unavailable"),
    (429, {}, "unavailable"),
    (503, {}, "unavailable"),
])
async def test_project_read_only(code, payload, expected):
    calls = []

    def respond(request):
        calls.append(request)
        assert request.method == "GET"
        assert str(request.url) == "https://backend.composio.dev/api/v3/auth_configs?limit=1"
        assert request.headers["x-api-key"] == "private"
        return httpx.Response(code, json=payload, headers={"location": "https://untrusted.invalid"})

    settings = Settings(composio_api_key=" private ")
    assert "private" not in repr(settings.composio_api_key)
    assert await project_status(settings, transport=httpx.MockTransport(respond)) == expected
    assert len(calls) == 1


@pytest.mark.parametrize("key,canary", [("", False), ("key", True)])
async def test_no_project_access_without_key_or_on_canary(key, canary):
    settings = Settings(composio_api_key=key, canary_mode=canary)
    assert await project_status(settings, transport=httpx.MockTransport(lambda _: pytest.fail())) == "disabled"
