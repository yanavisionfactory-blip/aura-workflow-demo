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


@pytest.mark.parametrize("slug", list(cg.APPS))
async def test_first_google_signin_through_public_app(database, settings, monkeypatch, slug):
    from sqlalchemy import select

    from app import execution_preflight, main
    from app.models import CapabilityManifest, TenantMembership, Workspace

    settings.public_url = "https://aura.example"
    monkeypatch.setattr(main, "settings", settings)
    monkeypatch.setattr(execution_preflight, "get_settings", lambda: settings)
    send = AsyncMock(return_value={"redirect_url": "https://connect.composio.dev/link/test",
                                   "connected_account_id": "ca_test"})
    monkeypatch.setattr(cg, "request", send)
    ctx = main.TenantContext("w", "first-time", "member")
    async with database() as session:
        session.add(Workspace(id="w", name="External customer"))
        session.add(TenantMembership(workspace_id="w", subject=ctx.subject, role="member", active=True))
        await session.commit()
        result = await main.create_connector_broker_session(slug, context=ctx, session=session)
        assert result["backend"] == "composio" and result["provider"] == slug
        assert "test-only" not in str(result)
        body = send.await_args.args[3]
        assert body["auth_config_id"] == ("ac_ads" if slug == "google-ads" else "ac_test")
        assert body["user_id"] == cg.user_id(settings, "w", "first-time")
        state = body["callback_url"].split("?s=")[1]
        send.return_value = {"id": "ca_test", "user_id": body["user_id"], "status": "ACTIVE",
                             "toolkit": {"slug": cg.PROVIDERS[cg.route(slug)][0]},
                             "auth_config": {"id": body["auth_config_id"]}}
        monkeypatch.setattr(cg, "proxy", AsyncMock(return_value={
            "sub": "google-first", "email": "first@example.org", "email_verified": True}))
        monkeypatch.setattr(cg, "ads_tool", AsyncMock(return_value={"customers": ["example"]}))
        tool, subject = await cg.finish(session, settings, state, "ca_test")
        await session.commit()
        assert subject == ctx.subject and tool.slug == slug and tool.enabled
        assert cg.stored_ref(tool)["app"] == slug
        manifest = await session.scalar(select(CapabilityManifest))
        credentials, verification, blocker = await execution_preflight._connection_credentials(session, tool, manifest)
        assert verification["ok"] and not blocker and credentials["composio_google"]["app"] == slug
        assert tool.allowed_operations and all(x.startswith(cg.APPS[slug][1]+".") for x in tool.allowed_operations)
        with pytest.raises(cg.GoogleConnectionError, match="expired"):
            await cg.finish(session, settings, state, "ca_test")
        with pytest.raises(cg.GoogleConnectionError, match="owner"):
            await cg.start(session, main.TenantContext("w", "different", "member"), slug, settings, tool)


def test_only_google_apps_are_advertised(settings):
    apps = cg.catalog(settings)
    assert {a["provider"] for a in apps} == set(cg.APPS)
    assert all("composio" not in a["display_name"].lower() for a in apps)
    settings.composio_google_auth_config = ""
    assert [a["provider"] for a in cg.catalog(settings)] == ["google-ads"]


async def test_planner_sees_apps_without_claiming_consent(database, settings, monkeypatch):
    from app import orchestrator
    from app.config import Settings

    config = Settings(composio_api_key=settings.composio_api_key,
                      composio_google_auth_config="ac_google", composio_ads_auth_config="ac_ads")
    monkeypatch.setattr(orchestrator, "get_settings", lambda: config)
    async with database() as session:
        existing = {"slug": "google", "connected": True, "allowed_operations": ["gmail.send"]}
        inventory = await orchestrator.connection_requirement_inventory(session, "Gmail", [existing], ["Gmail"])
        assert not any(row["slug"] == "gmail" for row in inventory)
        assert any(row["slug"] == "google-drive" and not row["connected"] for row in inventory)
        assert not any(row["slug"] in cg.PROVIDERS for row in inventory)
