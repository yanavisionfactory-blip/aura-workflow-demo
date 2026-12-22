"""A revoked provider account must not pin the next consent session to its ID."""
from types import SimpleNamespace
from unittest.mock import AsyncMock

import httpx
import jwt
import pytest

from app import main, pipedream_connect
from app.config import Settings
from app.models import CapabilityManifest, ToolConnection, ToolKind, Workspace
from app.pipedream_connect import PipedreamClient, PipedreamConnectError, certify_app


@pytest.fixture
def broker(monkeypatch):
    config = Settings(
        credential_encryption_key="MDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDA=",
        session_signing_key="test-session-signing-key-000000000",
        connector_engineer_signing_key="connector-pack-signing-key-000000000000000",
        pipedream_client_id="client", pipedream_client_secret="secret",
        pipedream_project_id="proj_test", pipedream_environment="production",
        frontend_url="https://aura.example",
    )
    client = PipedreamClient(config)
    client.create_connect_token = AsyncMock(return_value={"token": "fresh-token"})
    client.delete_account = AsyncMock()
    client.list_accounts = AsyncMock(return_value=[{
        "id": "apn_new", "healthy": True, "app": {"name_slug": "google_sheets"},
    }])
    client.list_actions = AsyncMock(return_value=[{
        "key": "google_sheets-list-spreadsheets", "version": "1.0.0",
        "name": "List Spreadsheets", "annotations": {"readOnlyHint": True},
        "configurable_props": [{"name": "google_sheets", "type": "app", "app": "google_sheets"}],
    }])
    monkeypatch.setattr(main, "settings", config)
    monkeypatch.setattr(pipedream_connect, "get_settings", lambda: config)
    monkeypatch.setattr(main, "pipedream_client", lambda: client)
    monkeypatch.setattr(main, "pipedream_client_for_environment", lambda _: client)
    monkeypatch.setattr(main, "pipedream_client_for_tool", lambda _: client)
    monkeypatch.setattr(main, "managed_connector_client", lambda: SimpleNamespace(configured=False))
    return config, client


def connection(tool_id="sheets", *, workspace="workspace", environment="production",
               slug="google-sheets", enabled=True, holder=True):
    return ToolConnection(
        id=tool_id, workspace_id=workspace, slug=slug, display_name="Google Sheets",
        kind=ToolKind.oauth, enabled=enabled,
        external_connection_id="apn_deleted" if holder else None,
        external_account_id="apn_deleted",
        config={"managed_by": "pipedream", "account_id": "apn_deleted",
                "vendor_app": "google_sheets", "external_user_id": "aura_existing",
                "pipedream_environment": environment},
    )


@pytest.mark.parametrize("explicit_id", [False, True])
@pytest.mark.parametrize("environment", ["development", "production"])
async def test_previously_revoked_sheets_can_complete_fresh_consent(
    broker, database, explicit_id, environment,
):
    config, client = broker
    context = main.TenantContext("workspace", "customer", "owner")
    async with database() as session:
        session.add(Workspace(id="workspace", name="Reconnect"))
        # This is the persisted state left by the old disconnect implementation.
        tool = connection(enabled=False, environment=environment)
        session.add(tool)
        await certify_app(session, client, {
            "name_slug": "google_sheets", "name": "Google Sheets",
            "auth_type": "oauth", "has_actions": True,
        }, config)
        await session.commit()

        consent = await main.create_connector_broker_session(
            "google-sheets", connection_id=tool.id if explicit_id else None,
            context=context, session=session,
        )
        assert consent["account_id"] is None
        assert consent["connection_id"] == tool.id
        assert consent["project_environment"] == environment
        assert consent["external_user_id"] == "aura_existing"
        claims = jwt.decode(consent["authorization_state"], config.session_signing_key,
                            algorithms=["HS256"], audience="aura-broker-complete")
        assert claims["connection_id"] == consent["connection_id"]
        client.create_connect_token.assert_awaited_once_with("aura_existing")
        assert tool.enabled is False
        client.list_accounts.assert_not_awaited()

        result = await main.complete_connector_broker_connection(
            "google-sheets", main.ConnectorBrokerComplete(
                account_id="apn_new", connection_id=consent["connection_id"],
                authorization_state=consent["authorization_state"],
            ), context=context, session=session,
        )
        assert result["connected"] is True
        assert result["connection_id"] == tool.id
        assert tool.enabled is True
        assert tool.external_connection_id == tool.external_account_id == "apn_new"
        assert tool.config["account_id"] == "apn_new"
        assert tool.config["pipedream_environment"] == environment
        client.list_accounts.assert_awaited_once_with("aura_existing", "google_sheets")


@pytest.mark.parametrize("revocation_succeeds", [True, False])
async def test_disconnect_clears_deleted_account_references_only_in_its_family(
    broker, database, revocation_succeeds,
):
    _, client = broker
    if not revocation_succeeds:
        client.delete_account.side_effect = PipedreamConnectError("Unavailable")
    async with database() as session:
        session.add_all([Workspace(id="workspace", name="One"), Workspace(id="other", name="Two")])
        primary = connection()
        alias = connection("alias", slug="google-sheets-mcp", holder=False)
        other_environment = connection("legacy", slug="sheets-legacy", environment="development",
                                       holder=False)
        other_workspace = connection("other", workspace="other")
        session.add_all([primary, alias, other_environment, other_workspace])
        manifest = CapabilityManifest(workspace_id="workspace", tool_id=primary.id,
                                      provider_type="oauth", status="verified")
        session.add(manifest)
        await session.commit()

        result = await main.disconnect_connection(
            primary.id, context=main.TenantContext("workspace", "customer", "owner"),
            session=session,
        )
        assert result["provider_revocation"]["ok"] is revocation_succeeds
        client.delete_account.assert_awaited_once_with("apn_deleted")
        assert manifest.status == "revoked"
        for tool in (primary, alias):
            assert tool.enabled is False
            assert tool.config["external_user_id"] == "aura_existing"
            if revocation_succeeds:
                assert tool.external_connection_id is None
                assert tool.external_account_id is None
                assert not tool.config.get("account_id")
            else:
                # Retain the reference when remote revocation needs a retry.
                assert tool.external_account_id == tool.config["account_id"] == "apn_deleted"
        assert other_environment.enabled is True
        assert other_workspace.enabled is True
        assert other_environment.config["account_id"] == "apn_deleted"
        assert other_workspace.external_connection_id == "apn_deleted"


@pytest.mark.parametrize("status", [204, 403])
async def test_delete_account_handles_no_content_without_hiding_rejection(broker, monkeypatch, status):
    config, _ = broker
    client = PipedreamClient(config)
    client._oauth_token = AsyncMock(return_value="server-token")
    transport = AsyncMock()
    transport.__aenter__.return_value = transport
    transport.request.return_value = httpx.Response(status)
    monkeypatch.setattr(pipedream_connect.httpx, "AsyncClient", lambda **_: transport)

    if status == 204:
        await client.delete_account("apn_deleted")
    else:
        with pytest.raises(PipedreamConnectError) as raised:
            await client.delete_account("apn_deleted")
        assert raised.value.status_code == 403
    assert transport.request.await_args.args == (
        "DELETE", "https://api.pipedream.com/v1/connect/proj_test/accounts/apn_deleted",
    )


@pytest.mark.parametrize("sandbox,workspace_domain,instance", [
    (False, None, "production"), (True, None, "sandbox"),
    (False, "example.my.salesforce.com", "example.my.salesforce.com"),
    (True, "example.my.salesforce.com", "sandbox"),
])
async def test_salesforce_connect_selects_instance_and_reconnect_keeps_it(
    broker, database, sandbox, workspace_domain, instance,
):
    config, client = broker
    vendor = "salesforce_rest_api"
    provider = "salesforce-rest-api"
    config.salesforce_workspace_domains = {"other-workspace": "other.my.salesforce.com"}
    if workspace_domain:
        config.salesforce_workspace_domains["workspace"] = workspace_domain
    context = main.TenantContext("workspace", "customer", "owner")
    client.list_actions.return_value = [{
        "key": f"{vendor}-list-records", "version": "1.0", "name": "List records",
        "annotations": {"readOnlyHint": True},
        "configurable_props": [{"name": vendor, "type": "app", "app": vendor}],
    }]
    client.list_accounts.return_value = [{"id": "apn_sf", "healthy": True, "app": {"name_slug": vendor}}]
    client.salesforce_login_override = AsyncMock(return_value=f"ao_{instance}")
    async with database() as session:
        session.add(Workspace(id="workspace", name="CRM"))
        await certify_app(session, client, {
            "name_slug": vendor, "name": "Salesforce", "auth_type": "oauth", "has_actions": True,
        }, config)
        await session.commit()
        consent = await main.create_connector_broker_session(provider, context=context, session=session,
                                                            salesforce_sandbox=sandbox)
        assert consent["salesforce_instance"] == instance
        assert consent["app_override_id"] == f"ao_{instance}"
        assert consent["account_id"] is None
        assert consent["project_environment"] == "production"
        client.salesforce_login_override.assert_awaited_once_with(vendor, instance)
        result = await main.complete_connector_broker_connection(provider, main.ConnectorBrokerComplete(
            account_id="apn_sf", authorization_state=consent["authorization_state"],
        ), context=context, session=session)
        tool = await session.get(ToolConnection, result["connection_id"])
        assert tool.config["salesforce_instance"] == instance
        reconnect = await main.create_connector_broker_session(provider, tool.id, context, session)
        assert reconnect["salesforce_instance"] == instance
        assert reconnect["account_id"] == "apn_sf"
        reused = await main.create_connector_broker_session(provider, context=context, session=session,
                                                           salesforce_sandbox=sandbox)
        assert reused["already_connected"] and reused["salesforce_instance"] == instance

        if not sandbox:
            with pytest.raises(main.HTTPException) as refused:
                await main.create_connector_broker_session(provider, context=context, session=session,
                                                           salesforce_sandbox=True)
            assert refused.value.status_code == 409

        # An older grant can be either type. Reconnect its original account.
        tool.config = {k: v for k, v in tool.config.items() if k != "salesforce_instance"}
        await session.commit()
        client.salesforce_login_override.reset_mock()
        legacy = await main.create_connector_broker_session(provider, tool.id, context, session)
        assert legacy["account_id"] == "apn_sf"
        assert "app_override_id" not in legacy
        client.salesforce_login_override.assert_not_awaited()



@pytest.mark.parametrize("workspace", ["workspace", "new-company"])
async def test_company_salesforce_connect_uses_released_domain_aware_route(broker, database, monkeypatch, workspace):
    config, _ = broker
    config.salesforce_workspace_domains = {"workspace": "example.my.salesforce.com"}
    monkeypatch.setattr(main, "managed_connector_client", lambda: SimpleNamespace(configured=True))
    monkeypatch.setattr(main, "released_connector", AsyncMock(return_value=SimpleNamespace(integration_id="crm")))
    managed = AsyncMock(return_value={"connect_link": "https://connect.example"})
    monkeypatch.setattr(main, "create_managed_connector_session", managed)
    public = AsyncMock(return_value=True)
    monkeypatch.setattr(main, "released_pipedream_pack", public)
    async with database() as session:
        context = main.TenantContext(workspace, "user", "owner")
        result = await main.create_connector_broker_session("salesforce", context=context, session=session)
        assert result["backend"] == "nango"
        assert managed.await_args.kwargs["provider"] == "salesforce"
        public.assert_not_awaited()


def mock_http(monkeypatch, responses):
    transport = AsyncMock()
    transport.__aenter__.return_value = transport
    transport.request.side_effect = responses
    monkeypatch.setattr(pipedream_connect.httpx, "AsyncClient", lambda **_: transport)
    return transport.request


async def test_first_consent_separates_server_and_browser_permissions(broker, monkeypatch):
    config, _ = broker
    client = PipedreamClient(config)
    calls = mock_http(monkeypatch, [
        httpx.Response(200, json={"access_token": "server-consent"}),
        httpx.Response(200, json={"token": "browser"}),
        httpx.Response(200, json={"access_token": "server-accounts"}),
        httpx.Response(200, json={"data": []}),
    ])
    await client.check_consent_setup()
    assert calls.await_count == 1
    assert (await client.create_connect_token("user"))["token"] == "browser"
    await client.list_accounts("user", "google_sheets")
    auth, grant, lookup, account = calls.await_args_list
    assert set(auth.kwargs["json"]["scope"].split()) == {
        "connect:tokens:create", "connect:accounts:read", "connect:accounts:write",
    }
    assert grant.kwargs["json"]["scope"] == "connect:accounts:write"
    assert grant.kwargs["json"]["allowed_origins"] == ["https://aura.example"]
    assert grant.kwargs["headers"]["Authorization"] == "Bearer server-consent"
    assert lookup.kwargs["json"]["scope"] == "connect:accounts:read"
    assert account.kwargs["headers"]["Authorization"] == "Bearer server-accounts"


@pytest.mark.parametrize("status,reason,code", [
    (401, "invalid_client", "client_rejected"), (400, "invalid_scope", "client_scope_missing"),
])
async def test_failed_service_login_is_not_user_consent(broker, monkeypatch, status, reason, code):
    config, _ = broker
    client = PipedreamClient(config)
    calls = mock_http(monkeypatch, [httpx.Response(status, json={"error": reason, "message": "secret"})])
    with pytest.raises(pipedream_connect.PipedreamSetupError) as raised:
        await client.check_consent_setup()
    assert raised.value.setup_code == code
    assert calls.await_count == 1
    problem = main._connection_error(raised.value)
    assert problem.status_code == 503
    assert problem.detail["code"] == "connector_setup_required"
    assert "secret" not in str(problem)


async def test_only_stale_broker_reads_refresh_once(broker, monkeypatch):
    config, _ = broker
    client = PipedreamClient(config)
    calls = mock_http(monkeypatch, [
        httpx.Response(200, json={"access_token": "stale"}), httpx.Response(401),
        httpx.Response(200, json={"access_token": "new"}), httpx.Response(200, json={"data": []}),
        httpx.Response(200, json={"access_token": "proxy"}), httpx.Response(401),
    ])
    await client._oauth_token(pipedream_connect.ACCOUNT_SCOPE)
    assert await client.list_accounts("user", "google_sheets") == []
    assert calls.await_args_list[3].kwargs["headers"]["Authorization"] == "Bearer new"
    await client._oauth_token("connect:proxy")
    with pytest.raises(PipedreamConnectError):
        await client._request("POST", "/v1/connect/proj_test/proxy/abc")
    assert calls.await_count == 6


async def test_first_consent_waits_for_exact_account_and_keeps_first_install(broker, database, monkeypatch):
    config, client = broker
    app = {"name_slug": "google_sheets", "name": "Google Sheets", "auth_type": "oauth", "has_actions": True}
    first = main.TenantContext("workspace", "first", "owner")
    second = main.TenantContext("workspace", "second", "member")
    async with database() as session:
        session.add(Workspace(id="workspace", name="Team"))
        await certify_app(session, client, app, config)
        await session.commit()
        start = await main.create_connector_broker_session("google-sheets", context=first, session=session)
        other = await main.create_connector_broker_session("google-sheets", context=second, session=session)
        assert start["external_user_id"] != other["external_user_id"]
        payload = main.ConnectorBrokerComplete(account_id="apn_new", authorization_state=start["authorization_state"])
        with pytest.raises(main.HTTPException, match="Restart this connection"):
            await main.complete_connector_broker_connection("google-sheets", payload, second, session)
        client.list_accounts.assert_not_awaited()
        client.list_accounts.side_effect = [[], client.list_accounts.return_value,
            [{"id": "apn_other", "healthy": True, "app": {"name_slug": "google_sheets"}}]]
        completed = await main.complete_connector_broker_connection("google-sheets", payload, first, session)
        assert completed["connected"]
        assert client.list_accounts.await_count == 2
        for request in client.list_accounts.await_args_list:
            assert request.args == (start["external_user_id"], "google_sheets")
        with pytest.raises(main.HTTPException, match="already connected"):
            await main.complete_connector_broker_connection("google-sheets", main.ConnectorBrokerComplete(
                account_id="apn_other", authorization_state=other["authorization_state"]), second, session)
        assert (await session.get(ToolConnection, completed["tool_id"])).external_account_id == "apn_new"
        assert client.create_connect_token.await_count == 2
