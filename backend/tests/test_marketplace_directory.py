from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from app import marketplace_directory as directory


@pytest.mark.asyncio
async def test_composio_catalog_paginates_and_does_not_certify(monkeypatch):
    request = AsyncMock(side_effect=[
        {"items": [{"slug": "gmail", "name": "Gmail"}, {"slug": "private", "access": "private"}], "next_cursor": "next"},
        {"items": [{"slug": "googlesheets", "name": "Googlesheets"}, {"slug": "slack", "name": "Slack"}]},
    ])
    monkeypatch.setattr(directory.composio_google, "request", request)
    rows = await directory.composio_directory(object())
    assert {row["display_name"] for row in rows} == {"Gmail", "Google Sheets", "Slack"}
    assert all(not row["connectable"] and row["capability_count"] == 0 for row in rows)
    assert all(row["connection_backend"] == "composio" for row in rows)
    assert "cursor=next" in request.call_args_list[1].args[2]
    assert all(call.args[1] == "GET" for call in request.call_args_list)


@pytest.mark.asyncio
async def test_pipedream_catalog_paginates_without_actions_or_consent():
    request = AsyncMock(side_effect=[
        {"data": [{"name_slug": "slack", "name": "Slack"}], "page_info": {"total_count": 2, "end_cursor": "next"}},
        {"data": [{"name_slug": "notion", "name": "Notion"}], "page_info": {"total_count": 2, "has_more": False}},
    ])
    rows = await directory.pipedream_directory(SimpleNamespace(_request=request))
    assert {row["provider"] for row in rows} == {"slack", "notion"}
    assert all(not row["connectable"] and row["capability_count"] == 0 for row in rows)
    assert request.call_args_list[1].kwargs["params"]["after"] == "next"
    assert all(call.args == ("GET", "/v1/connect/apps") for call in request.call_args_list)


@pytest.mark.asyncio
async def test_repeated_pagination_cursor_does_not_return_partial_directory(monkeypatch):
    request = AsyncMock(return_value={"items": [{"slug": "gmail", "name": "Gmail"}], "next_cursor": "repeat"})
    monkeypatch.setattr(directory.composio_google, "request", request)
    with pytest.raises(ValueError, match="Repeated"):
        await directory.composio_directory(object())


@pytest.mark.asyncio
async def test_incomplete_pipedream_directory_raises():
    request = AsyncMock(return_value={"data": [{"name_slug": "slack", "name": "Slack"}], "page_info": {"total_count": 99}})
    with pytest.raises(ValueError, match="Incomplete"):
        await directory.pipedream_directory(SimpleNamespace(_request=request))
