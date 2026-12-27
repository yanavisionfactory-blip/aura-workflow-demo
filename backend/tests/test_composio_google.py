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
    assert all(cg.configured(settings, slug) for slug in (cg.WORKSPACE, cg.ADS))
    assert not any(cg.configured(settings, slug) for slug in cg.INDIVIDUAL)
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
    settings.composio_callback_verification_enabled = True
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
    assert payload["user_id"] == ref["user"]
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


async def test_new_signin_requires_identity_verification(settings, monkeypatch):
    settings.composio_new_connections_enabled = True
    send = AsyncMock()
    monkeypatch.setattr(cg, "request", send)
    assert await cg.catalog(settings) == []
    with pytest.raises(cg.GoogleConnectionError, match="identity verification"):
        await cg.start(None, None, cg.WORKSPACE, settings)
    send.assert_not_awaited()


async def test_verified_start_uses_a_separate_grant(settings, monkeypatch):
    settings.composio_new_connections_enabled = True
    settings.composio_callback_verification_enabled = True
    context = SimpleNamespace(workspace_id="w", subject="member")
    session = SimpleNamespace(execute=AsyncMock(), commit=AsyncMock(), add=lambda grant: grants.append(grant))
    grants = []
    monkeypatch.setattr(cg, "auth_config_ready", AsyncMock(return_value=True))
    send = AsyncMock(return_value={"redirect_url": "https://connect.composio.dev/link/example",
                                  "connected_account_id": "ca_test"})
    monkeypatch.setattr(cg, "request", send)
    result = await cg.start(session, context, cg.WORKSPACE, settings)
    assert result["backend"] == "composio"
    send.assert_awaited_once_with(settings, "POST", "/connected_accounts/link", {
        "auth_config_id": "ac_test", "user_id": cg.user_id(settings, "w", "member"),
    })
    assert grants[0].id == cg.verified_binding("ca_test")
    assert grants[0].id != cg.binding("state", "ca_test")
    with pytest.raises(cg.GoogleConnectionError, match="Restart"):
        await cg.finish(session, settings, "legacy-state", "ca_test")


@pytest.mark.parametrize("slug", [cg.WORKSPACE, cg.ADS])
async def test_verified_completion_binds_signed_in_tenant_and_grant(settings, monkeypatch, slug):
    settings.composio_callback_verification_enabled = True
    context = SimpleNamespace(workspace_id="w", subject="member")
    grant = SimpleNamespace(id=cg.verified_binding("ca_test"), provider=slug)
    session = SimpleNamespace(scalar=AsyncMock(return_value=True),
                              scalars=AsyncMock(return_value=SimpleNamespace(all=lambda: [grant])))
    send = AsyncMock(return_value={"connected_account_id": "ca_test", "toolkit_slug": cg.PROVIDERS[slug][0]})
    persist = AsyncMock(return_value=("tool", "member"))
    monkeypatch.setattr(cg, "request", send)
    monkeypatch.setattr(cg, "persist_verified_connection", persist)
    assert await cg.finish_verified(session, settings, context, "opaque-session") == ("tool", "member")
    send.assert_awaited_once_with(settings, "POST", "/connected_accounts/complete_auth", {
        "user_id": cg.user_id(settings, "w", "member"), "session_uri": "opaque-session",
    })
    persist.assert_awaited_once_with(session, settings, grant, "w", "member", slug, "ca_test")


@pytest.mark.parametrize("pending, member, uri", [
    ([], True, "valid"), ([], False, "valid"), ([], True, "invalid\nuri"),
])
async def test_verified_completion_without_pending_grant_never_redeems(settings, monkeypatch, pending, member, uri):
    settings.composio_callback_verification_enabled = True
    session = SimpleNamespace(scalar=AsyncMock(return_value=member),
                              scalars=AsyncMock(return_value=SimpleNamespace(all=lambda: pending)))
    send = AsyncMock()
    monkeypatch.setattr(cg, "request", send)
    with pytest.raises(cg.GoogleConnectionError):
        await cg.finish_verified(session, settings, SimpleNamespace(workspace_id="w", subject="member"), uri)
    send.assert_not_awaited()


@pytest.mark.parametrize("account, toolkit", [("ca_other", "googlesuper"), ("ca_test", "googleads"), ("ca_test", "github")])
async def test_verified_completion_rejects_mismatched_account_or_toolkit(settings, monkeypatch, account, toolkit):
    settings.composio_callback_verification_enabled = True
    grant = SimpleNamespace(id=cg.verified_binding("ca_test"), provider=cg.WORKSPACE)
    session = SimpleNamespace(scalar=AsyncMock(return_value=True),
                              scalars=AsyncMock(return_value=SimpleNamespace(all=lambda: [grant])))
    monkeypatch.setattr(cg, "request", AsyncMock(return_value={
        "connected_account_id": account, "toolkit_slug": toolkit,
    }))
    persist = AsyncMock()
    monkeypatch.setattr(cg, "persist_verified_connection", persist)
    with pytest.raises(cg.GoogleConnectionError, match="did not match"):
        await cg.finish_verified(session, settings, SimpleNamespace(workspace_id="w", subject="member"), "opaque")
    persist.assert_not_awaited()


@pytest.mark.parametrize("slug", tuple(cg.INDIVIDUAL))
async def test_individual_google_catalog_and_contract(settings, monkeypatch, slug):
    toolkit, label, attr, _ = cg.PROVIDERS[slug]
    setattr(settings, attr, "ac_individual")
    settings.composio_new_connections_enabled = True
    settings.composio_callback_verification_enabled = True
    async def response(settings, method, path, **kwargs):
        assert method == "GET"
        return {"id": "ac_individual", "toolkit": {"slug": toolkit},
                "status": "ENABLED", "auth_scheme": "OAUTH2"}
    monkeypatch.setattr(cg, "request", response)
    entries = await cg.catalog(settings)
    assert len(entries) == 1
    assert entries[0]["provider"] == slug
    assert entries[0]["canonical_provider"] == cg.canonical_provider(slug)
    assert entries[0]["display_name"] == label
    operations = native_operations(slug)
    assert "google.identity.get" in operations
    assert ("gmail.send" in operations) == (slug == "gmail-composio")
    assert ("calendar.create" in operations) == (slug == "google-calendar-composio")
    assert ("sheets.append" in operations) == (slug == "google-sheets-composio")
    assert ("docs.create" in operations) == (slug == "google-docs-composio")
    assert not any(op.startswith("google-ads") for op in operations)


async def test_gmail_grant_cannot_call_calendar_or_drive(settings, monkeypatch):
    ref = reference(settings, "gmail-composio")
    send = AsyncMock(return_value={"status": 200, "data": {}})
    monkeypatch.setattr(cg, "request", send)
    for url in ("https://www.googleapis.com/calendar/v3/calendars/primary/events",
                "https://www.googleapis.com/drive/v3/files"):
        with pytest.raises(cg.GoogleConnectionError):
            await cg.proxy(ref, "GET", url)
    send.assert_not_awaited()
    assert await cg.service_checks(ref) == {"gmail": "unverified"}
    send.return_value = {"status": 200, "data": {"messagesTotal": 0}}
    assert await cg.service_checks(ref) == {"gmail": "verified"}
    assert send.await_args.args[3]["endpoint"].startswith("https://gmail.googleapis.com/")
    send.return_value = {"status": 403, "data": {}}
    assert await cg.service_checks(ref) == {"gmail": "unverified"}


@pytest.mark.parametrize("slug", list(cg.EXTENDED))
async def test_extended_google_contracts(settings, monkeypatch, slug):
    toolkit, _, endpoint, operation, _, collection = cg.EXTENDED[slug]
    settings.composio_google_extra_auth_configs = {cg.canonical_provider(slug): "ac_extended"}
    settings.composio_new_connections_enabled = True
    settings.composio_callback_verification_enabled = True
    async def send(cfg, method, path, body=None, timeout=25):
        if path.startswith("/auth_configs/"):
            return {"id": "ac_extended", "toolkit": {"slug": toolkit}, "status": "ENABLED", "auth_scheme": "OAUTH2"}
        if path.startswith("/connected_accounts/"):
            return {"id": "ca_test", "user_id": ref["user"], "auth_config": {"id": "ac_extended"}, "toolkit": {"slug": toolkit}, "status": "ACTIVE"}
        assert path == "/tools/execute/proxy"
        if body["endpoint"] == "https://openidconnect.googleapis.com/v1/userinfo":
            return {"status": 200, "data": {"sub": "id", "email": "test@example.test", "email_verified": True}}
        assert body["method"] == "GET" and body["endpoint"].split("?")[0] == endpoint
        return {"status": 200, "data": {collection: []}}
    ref = reference(settings, slug)
    monkeypatch.setattr(cg, "request", send)
    assert cg.configured(settings, slug)
    assert await cg.auth_config_ready(settings, slug)
    assert any(entry["provider"] == slug for entry in await cg.catalog(settings))
    assert operation in native_operations(slug)
    assert (await cg.verify(settings, ref))["services"][cg.canonical_provider(slug)] == "no_visible_resources"
    assert await cg.extra_operation(ref, operation, {}) == {collection: []}
    with pytest.raises(cg.GoogleConnectionError):
        await cg.proxy(ref, "POST", endpoint)
    with pytest.raises(cg.GoogleConnectionError):
        await cg.proxy(ref, "GET", "https://gmail.googleapis.com/gmail/v1/users/me/profile")
    with pytest.raises(cg.GoogleConnectionError):
        await cg.extra_operation(ref, "gmail.send", {})


@pytest.mark.asyncio
async def test_data_studio_search_requires_exactly_one_asset_type(settings, monkeypatch):
    ref = reference(settings, "google-data-studio-composio")
    async def capture(received_ref, method, url, *, params):
        assert received_ref == ref
        assert method == "GET"
        assert url == "https://datastudio.googleapis.com/v1/assets:search"
        assert params == {"assetTypes": "REPORT", "pageSize": 50}
        return {"assets": []}
    monkeypatch.setattr(cg, "proxy", capture)
    assert await cg.extra_operation(ref, "google-data-studio.assets.search", {}) == {"assets": []}


@pytest.mark.asyncio
async def test_youtube_analytics_report_is_bounded_and_read_only(settings, monkeypatch):
    from datetime import UTC, datetime, timedelta
    ref = reference(settings, "youtube-analytics-composio")
    async def capture(received_ref, method, url, *, params):
        assert received_ref == ref
        assert method == "GET"
        assert url == "https://youtubeanalytics.googleapis.com/v2/reports"
        today = datetime.now(UTC).date()
        assert params == {"ids": "channel==MINE", "metrics": "views,estimatedMinutesWatched,subscribersGained",
                          "dimensions": "day", "sort": "day", "startDate": str(today - timedelta(days=30)),
                          "endDate": str(today - timedelta(days=1))}
        return {"rows": []}
    monkeypatch.setattr(cg, "proxy", capture)
    assert await cg.extra_operation(ref, "youtube-analytics.reports.query", {}) == {"rows": []}
    assert not cg.individual_endpoint_allowed("youtube-analytics-composio", "POST", "youtubeanalytics.googleapis.com", "/v2/reports")
    assert not cg.individual_endpoint_allowed("youtube-analytics-composio", "GET", "youtube.googleapis.com", "/youtube/v3/channels")


@pytest.mark.parametrize("slug", tuple(cg.PROVIDERS))
def test_google_provider_aliases_use_exact_composio_route(slug):
    toolkit, label, _, _ = cg.PROVIDERS[slug]
    assert cg.connection_provider(slug) == slug
    assert cg.connection_provider(cg.canonical_provider(slug)) == slug
    assert cg.connection_provider(toolkit) == slug
    assert cg.connection_provider(label) == slug
    assert cg.connection_provider("github") is None


@pytest.mark.parametrize("slug", tuple(cg.PROVIDERS))
async def test_google_new_canonical_route_never_falls_back(settings, monkeypatch, slug):
    from fastapi import HTTPException

    from app import main
    settings.composio_new_connections_enabled = True
    settings.composio_callback_verification_enabled = True
    settings.hubspot_connection_mode = "native"
    monkeypatch.setattr(main, "settings", settings)
    monkeypatch.setattr(main, "managed_connector_client", lambda: SimpleNamespace(configured=True))
    monkeypatch.setattr(cg, "auth_config_ready", AsyncMock(return_value=True))
    start = AsyncMock(return_value={"backend": "composio", "provider": slug})
    monkeypatch.setattr(cg, "start", start)
    context = main.TenantContext("w", "member", "owner")
    session = SimpleNamespace(scalar=AsyncMock(return_value=None))
    result = await main.create_connector_broker_session(cg.canonical_provider(slug), context=context, session=session)
    assert result == {"backend": "composio", "provider": slug}
    start.assert_awaited_once_with(session, context, slug, settings, None)
    start.reset_mock()
    cg.auth_config_ready.return_value = False
    with pytest.raises(HTTPException) as error:
        await main.create_connector_broker_session(cg.canonical_provider(slug), context=context, session=session)
    assert error.value.status_code == 503
    start.assert_not_awaited()


async def test_core_google_configuration_scope(settings, monkeypatch):
    providers = (*cg.INDIVIDUAL, cg.ADS)
    for slug in providers:
        setattr(settings, cg.PROVIDERS[slug][2], "ac_" + slug)

    async def fetch(cfg, method, path, **kwargs):
        assert method == "GET" and path.startswith("/auth_configs/ac_")
        slug = path.split("ac_", 1)[1]
        return {"id": "ac_" + slug, "auth_scheme": "OAUTH2", "status": "ENABLED",
                "toolkit": {"slug": cg.PROVIDERS[slug][0]}}

    monkeypatch.setattr(cg, "request", fetch)
    expected = {cg.canonical_provider(slug): True for slug in providers}
    assert len(expected) == 8
    assert await cg.core_readiness(settings) == expected
    settings.composio_docs_auth_config = ""
    assert await cg.core_readiness(settings) == {**expected, "google-docs": False}


@pytest.mark.parametrize("slug", tuple(cg.INDIVIDUAL))
async def test_exact_google_read_contract(settings, monkeypatch, slug):
    label = cg.canonical_provider(slug).removeprefix("google-")
    fields = {"docs": "documentId", "slides": "presentationId", "sheets": "spreadsheetId"}

    async def fetch(cfg, method, path, body, timeout):
        assert path == "/tools/execute/proxy" and body["method"] == "GET"
        if label in fields:
            data = {"files": [{"id": "sample"}]} if "/drive/v3/" in body["endpoint"] else {fields[label]: "sample"}
        else:
            data = {"gmail": {"messagesTotal": 1}, "calendar": {"kind": "calendar#events"},
                    "drive": {"files": []}, "analytics": {"accountSummaries": [
                        {"propertySummaries": [{"property": "properties/123"}]}]}}[label]
        return {"status": 200, "data": data}

    monkeypatch.setattr(cg, "request", fetch)
    assert await cg.service_checks(reference(settings, slug)) == {label: "verified"}


@pytest.mark.parametrize("slug", ["google-docs-composio", "google-sheets-composio", "google-slides-composio"])
async def test_drive_listing_alone_does_not_verify_file_read(settings, monkeypatch, slug):
    send = AsyncMock(side_effect=[{"status": 200, "data": {"files": [{"id": "sample"}]}},
                                  {"status": 200, "data": {}}])
    monkeypatch.setattr(cg, "request", send)
    assert list((await cg.service_checks(reference(settings, slug))).values()) == ["unverified"]


@pytest.mark.parametrize("slug", (*cg.INDIVIDUAL, cg.ADS))
def test_google_card_only_advertises_current_operations(slug):
    from app.main import _canonical_marketplace_entries
    label = cg.PROVIDERS[slug][1]
    canonical = cg.canonical_provider(slug)
    base = {"display_name": label, "canonical_provider": canonical, "connectable": True}
    operations = native_operations(slug)
    entries = _canonical_marketplace_entries([
        {**base, "provider": canonical, "connection_backend": "native", "capabilities": ["legacy.only"]},
        {**base, "provider": slug, "connection_backend": "composio", "capabilities": operations},
    ])
    assert len(entries) == 1
    assert entries[0]["provider"] == slug
    assert entries[0]["capabilities"] == sorted(set(operations))
    assert entries[0]["capability_count"] == len(set(operations))
    assert len(entries[0]["routes"]) == 2


@pytest.mark.parametrize("slug", (*cg.INDIVIDUAL, cg.ADS))
async def test_workflow_preflight_uses_bound_composio_credentials(settings, monkeypatch, slug):
    from app import execution_preflight as preflight

    ref = reference(settings, slug)
    tool = SimpleNamespace(slug=slug, id="tool", display_name=cg.PROVIDERS[slug][1],
                           config={"managed_by": "composio", "user": ref["user"]},
                           external_connection_id="composio:ca_test", encrypted_credentials="sealed",
                           external_account_id="ca_test" if slug == cg.ADS else "subject",
                           enabled=True, allowed_operations=["restricted"])
    manifest = SimpleNamespace(manifest=native_manifest(slug))
    monkeypatch.setattr(preflight, "get_settings", lambda: settings)
    monkeypatch.setattr(cg, "CredentialVault", lambda: SimpleNamespace(
        decrypt=lambda _: {"composio_google": ref}))
    generic = AsyncMock()
    monkeypatch.setattr(preflight, "verify_provider", generic)
    check = AsyncMock(return_value={"ok": True, "source": "composio", "identity": {"sub": "subject"}})
    monkeypatch.setattr(cg, "verify", check)
    credentials, result, blocker = await preflight._connection_credentials(None, tool, manifest)
    check.assert_awaited_once_with(settings, ref)
    assert credentials == {"composio_google": ref} and result["ok"] and blocker is None
    assert tool.allowed_operations == ["restricted"] and manifest.status == "verified"
    tool.external_account_id = "changed"
    credentials, _, blocker = await preflight._connection_credentials(None, tool, manifest)
    assert credentials is None and blocker["action"] == "reconnect_account"
    check.side_effect = cg.GoogleUnavailable("temporary")
    with pytest.raises(RuntimeError, match="provider_temporarily_unavailable"):
        await preflight._connection_credentials(None, tool, manifest)
    assert tool.enabled
    generic.assert_not_awaited()


async def test_throttled_google_read_is_retryable(settings, monkeypatch):
    monkeypatch.setattr(cg, "request", AsyncMock(return_value={"status": 429}))
    with pytest.raises(cg.GoogleUnavailable):
        await cg.service_checks(reference(settings, "gmail-composio"))


@pytest.mark.parametrize("slug", list(cg.EXTENDED) + ["google-analytics-composio"])
async def test_successful_empty_google_reads_have_explicit_collection(settings, monkeypatch, slug):
    ref = reference(settings, slug)
    if slug == "google-analytics-composio":
        operation, collection = "analytics.properties.list", "accountSummaries"
    else:
        _, _, _, operation, _, collection = cg.EXTENDED[slug]
    async def successful_empty(received_ref, method, url, *, params):
        assert received_ref == ref
        assert method == "GET"
        return {}
    monkeypatch.setattr(cg, "proxy", successful_empty)
    assert await cg.extra_operation(ref, operation, {}) == {collection: []}
