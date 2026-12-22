from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from pydantic import SecretStr

from app import composio_google as cg
from app.native_connectors import native_manifest, native_operations
from app.providers import ProviderExecutor


@pytest.fixture
def settings(monkeypatch):
    cfg = SimpleNamespace(session_signing_key="test-key" * 6,
                          composio_api_key=SecretStr("test-only"),
                          composio_google_auth_config="ac_test", composio_ads_auth_config="ac_ads")
    monkeypatch.setattr(cg, "get_settings", lambda: cfg)
    return cfg


def reference(settings, provider=cg.WORKSPACE):
    ref = {"provider": provider, "account": "ca_test", "user": cg.user_id(settings, "w", "member")}
    return {**ref, "signature": cg.sign_reference(settings, ref)}


def test_project_isolation(settings):
    ref = reference(settings)
    account = {"id": "ca_test", "status": "ACTIVE", "user_id": ref["user"],
               "auth_config": {"id": "ac_test"}, "toolkit": {"slug": "googlesuper"}}
    cg.validate_account(settings, ref, account)
    for change in [{"user_id": cg.user_id(settings, "other", "member")}, {"id": "ca_other"},
                   {"status": "INITIATED"}, {"toolkit": {"slug": "googleads"}},
                   {"auth_config": {"id": "ac_unrelated"}}]:
        with pytest.raises(cg.GoogleConnectionError):
            cg.validate_account(settings, ref, {**account, **change})
    assert cg.binding("first", "ca_test") != cg.binding("first", "ca_other")
    with pytest.raises(cg.GoogleConnectionError):
        cg.trusted_ref({"composio_google": {**ref, "account": "ca_other"}})
    assert all(cg.configured(settings, slug) for slug in cg.PROVIDERS)
    settings.composio_api_key = SecretStr("")
    assert not any(cg.configured(settings, slug) for slug in cg.PROVIDERS)


@pytest.mark.parametrize("slug", [cg.WORKSPACE, cg.ADS])
async def test_no_standalone_composio_sign_in(settings, monkeypatch, slug):
    send = AsyncMock()
    monkeypatch.setattr(cg, "request", send)
    with pytest.raises(cg.GoogleConnectionError, match="Only existing"):
        await cg.start(None, None, slug, settings)
    send.assert_not_awaited()


async def test_composio_config_preflight_is_read_only(settings, monkeypatch):
    settings.composio_new_connections_enabled = True
    send = AsyncMock(return_value={"id": "ac_test", "toolkit": {"slug": "googlesuper"},
                                  "status": "ENABLED", "auth_scheme": "OAUTH2"})
    monkeypatch.setattr(cg, "request", send)
    assert await cg.auth_config_ready(settings, cg.WORKSPACE)
    send.assert_awaited_once_with(settings, "GET", "/auth_configs/ac_test", timeout=5)
    send.return_value = {**send.return_value, "status": "DISABLED"}
    assert not await cg.auth_config_ready(settings, cg.WORKSPACE)
    send.return_value = {**send.return_value, "status": "ENABLED", "id": "ac_other"}
    assert not await cg.auth_config_ready(settings, cg.WORKSPACE)


async def test_new_composio_signin_fails_closed_on_unverified_config(settings, monkeypatch):
    settings.composio_new_connections_enabled = True
    monkeypatch.setattr(cg, "auth_config_ready", AsyncMock(return_value=False))
    send = AsyncMock()
    monkeypatch.setattr(cg, "request", send)
    with pytest.raises(cg.GoogleConnectionError, match="could not be verified"):
        await cg.start(None, None, cg.WORKSPACE, settings)
    send.assert_not_awaited()


async def test_fixed_transport_and_native_contract(settings, monkeypatch):
    ref = reference(settings)
    send = AsyncMock(return_value={"status": 200, "data": {"messages": []}})
    monkeypatch.setattr(cg, "request", send)
    with pytest.raises(cg.GoogleConnectionError):
        await cg.proxy(ref, "GET", "https://www.googleapis.com.example.org/test")
    send.assert_not_awaited()
    executor = ProviderExecutor({"composio_google": ref}, capability_manifest=native_manifest(cg.WORKSPACE))
    assert await executor.execute("gmail.list", {"limit": 1}) == {"messages": []}
    payload = send.await_args.args[3]
    assert payload["connected_account_id"] == "ca_test"
    assert payload["endpoint"].startswith("https://gmail.googleapis.com/")
    assert set(native_operations("google")) <= set(native_operations(cg.WORKSPACE))
    assert "analytics.traffic.report" in native_operations(cg.WORKSPACE)
    assert "slides.presentation.get" in native_operations(cg.WORKSPACE)
    assert "gmail.send" not in native_operations(cg.ADS)


async def test_read_checks_do_not_fabricate_access(settings, monkeypatch):
    send = AsyncMock(return_value={"status": 200, "data": {"files": []}})
    monkeypatch.setattr(cg, "request", send)
    result = await cg.service_checks(reference(settings))
    assert result["slides"] == "no_sample_file"
    assert result["analytics"] == "no_visible_properties"
    assert all(call.args[3]["method"] == "GET" for call in send.await_args_list)
    send.return_value = {"status": 403, "data": {}}
    assert set((await cg.service_checks(reference(settings))).values()) == {"unverified"}


async def test_ads_reads_only(settings, monkeypatch):
    send = AsyncMock(return_value={"successful": True, "data": {"resourceNames": ["customers/123"]}})
    monkeypatch.setattr(cg, "request", send)
    await cg.ads_tool(reference(settings, cg.ADS), "google-ads-composio.accounts.list", {})
    assert send.await_args.args[2].endswith("GOOGLEADS_LIST_ACCESSIBLE_CUSTOMERS")
    with pytest.raises(cg.GoogleConnectionError):
        await cg.ads_tool(reference(settings), "google-ads-composio.accounts.list", {})
