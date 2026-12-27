"""External Google customers use managed OAuth without migrating old grants."""
from types import SimpleNamespace
from unittest.mock import AsyncMock

import jwt
import pytest
from fastapi import HTTPException

from app import main, pipedream_connect
from app.config import Settings
from app.models import ToolConnection, ToolKind, Workspace
from app.pipedream_connect import PipedreamClient, certify_app


@pytest.fixture(params=[
    ("gmail", "Gmail"),
    ("google_drive", "Google Drive"),
    ("google_ads", "Google Ads"),
    ("google_analytics", "Google Analytics"),
    ("google_sheets", "Google Sheets"),
    ("google_docs", "Google Docs"),
])
def google_runtime(request, monkeypatch):
    app_id, name = request.param
    provider = app_id.replace("_", "-")
    definition = {"name_slug": app_id, "name": name, "auth_type": "oauth", "has_actions": True}
    config = Settings(
        credential_encryption_key="MDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDA=",
        session_signing_key="test-session-signing-key-000000000",
        connector_engineer_signing_key="connector-pack-signing-key-000000000000000",
        pipedream_client_id="pd-client", pipedream_client_secret="pd-secret",
        pipedream_project_id="proj_public", pipedream_environment="production",
        pipedream_legacy_environment="development", nango_api_key="legacy-nango",
        frontend_url="https://aura.example",
    )
    client = PipedreamClient(config)
    client.list_apps = AsyncMock(return_value=[definition])
    client.get_app = AsyncMock(return_value=definition)
    client.list_actions = AsyncMock(return_value=[{
        "key": provider + "-list-items", "version": "1.0.0", "name": "List Items",
        "annotations": {"readOnlyHint": True},
        "configurable_props": [{"name": app_id, "type": "app", "app": app_id}],
    }])
    client.create_connect_token = AsyncMock(return_value={"token": "short-lived-token"})
    monkeypatch.setattr(main, "settings", config)
    monkeypatch.setattr(pipedream_connect, "get_settings", lambda: config)
    monkeypatch.setattr(main, "pipedream_client", lambda: client)
    monkeypatch.setattr(main, "managed_connector_client", lambda: SimpleNamespace(configured=True))
    monkeypatch.setattr(main, "released_connector", AsyncMock(return_value=SimpleNamespace()))
    managed = AsyncMock(return_value={"connect_link": "https://connect.nango.dev/"})
    monkeypatch.setattr(main, "create_managed_connector_session", managed)
    return provider, definition, config, client, managed


async def test_new_google_customers_get_isolated_production_sessions(database, google_runtime):
    provider, definition, config, client, managed = google_runtime
    # Pipedream remains the exact-app fallback when no certified Nango route exists.
    main.released_connector.return_value = None
    results = []
    async with database() as session:
        session.add_all([Workspace(id="first", name="First"), Workspace(id="second", name="Second")])
        await certify_app(session, client, definition, config)
        await session.commit()
        for workspace in ("first", "second"):
            result = await main.create_connector_broker_session(
                provider, context=main.TenantContext(workspace, f"customer-{workspace}", "owner"), session=session,
            )
            assert result["backend"] == "pipedream"
            assert result["app"] == definition["name_slug"]
            assert result["project_environment"] == "production"
            assert result["connection_strategy"] == "oauth"
            claims = jwt.decode(result["authorization_state"], config.session_signing_key,
                                algorithms=["HS256"], audience="aura-broker-complete")
            assert claims["workspace_id"] == workspace
            assert claims["sub"] == f"customer-{workspace}"
            assert claims["provider"] == provider
            assert claims["environment"] == "production"
            assert result["account_id"] is None
            assert result["connection_id"] is None
            results.append(result)
    assert results[0]["external_user_id"] != results[1]["external_user_id"]
    assert client.create_connect_token.await_count == 2
    managed.assert_not_awaited()


async def test_new_google_customers_prefer_certified_nango_over_pipedream(database, google_runtime):
    provider, definition, config, client, managed = google_runtime
    async with database() as session:
        session.add_all([Workspace(id="first", name="First"), Workspace(id="second", name="Second")])
        await certify_app(session, client, definition, config)
        await session.commit()
        for workspace in ("first", "second"):
            context = main.TenantContext(workspace, f"customer-{workspace}", "owner")
            result = await main.create_connector_broker_session(provider, context=context, session=session)
            assert result["backend"] == "nango"
            assert result["provider"] == provider
            assert managed.await_args.kwargs["context"] == context
            assert managed.await_args.kwargs["connection_id"] is None
    assert managed.await_count == 2
    client.create_connect_token.assert_not_awaited()


async def test_google_catalog_and_search_prefer_only_signed_managed_routes(monkeypatch, database, google_runtime):
    provider, definition, config, client, _ = google_runtime
    legacy = SimpleNamespace(provider_slug=provider)
    monkeypatch.setattr(main, "released_connectors", AsyncMock(return_value=[legacy]))
    monkeypatch.setattr(main, "release_descriptor", lambda _: {
        "provider": provider, "display_name": definition["name"], "capability_count": 1,
    })
    context = main.TenantContext("workspace", "customer", "owner")
    async with database() as session:
        pack = await certify_app(session, client, definition, config)
        await session.commit()
        status = await main.managed_connector_status(context=context, session=session)
        search = await main.search_connector_broker_apps(q=definition["name"], limit=30,
                                                       context=context, session=session)
        for catalog in (status["marketplace"], search["apps"]):
            entry = next(item for item in catalog if item["provider"] == provider)
            assert entry["connection_backend"] == "nango"
            assert entry["connectable"] is True
            assert any(route["connection_backend"] == "nango" for route in entry["routes"])
            assert entry["connectable"] is True
        pack.signature = "tampered"
        await session.commit()
        # Without another registered route, an invalid pack must never mint a token.
        main.released_connector.return_value = None
        with pytest.raises(HTTPException) as failure:
            await main.create_connector_broker_session(provider, context=context, session=session)
        assert failure.value.detail["code"] == "connector_certification_in_progress"
        client.create_connect_token.assert_not_awaited()


@pytest.mark.parametrize("backend", ["nango", "native", "pipedream"])
@pytest.mark.parametrize("explicit_id", [False, True])
async def test_existing_google_accounts_keep_backend_and_environment(
    monkeypatch, database, google_runtime, backend, explicit_id,
):
    provider, definition, config, client, managed = google_runtime
    reconnect = AsyncMock(return_value={"authorization_url": "https://accounts.google.com/"})
    monkeypatch.setattr(main, "reconnect_connection", reconnect)
    legacy = PipedreamClient(config.model_copy(update={"pipedream_environment": "development"}))
    legacy.create_connect_token = AsyncMock(return_value={"token": "legacy-reconnect-token"})
    monkeypatch.setattr(main, "pipedream_client_for_environment", lambda _: legacy)
    async with database() as session:
        session.add(Workspace(id="existing", name="Existing"))
        session.add(ToolConnection(
            id="google-existing", workspace_id="existing", slug=provider,
            display_name=definition["name"], kind=ToolKind.oauth, enabled=False,
            external_connection_id="apn_existing",
            config={"managed_by": backend, "pipedream_environment": "development",
                    "external_user_id": "aura_existing"},
        ))
        await certify_app(session, client, definition, config)
        await session.commit()
        result = await main.create_connector_broker_session(
            provider, connection_id="google-existing" if explicit_id else None,
            context=main.TenantContext("existing", "customer", "owner"), session=session,
        )
    assert result["backend"] == backend
    client.create_connect_token.assert_not_awaited()
    if backend == "pipedream":
        assert result["project_environment"] == "development"
        legacy.create_connect_token.assert_awaited_once_with("aura_existing")
    elif backend == "nango":
        managed.assert_awaited_once()
    else:
        reconnect.assert_awaited_once()



async def test_first_login_uses_signed_same_app_route_during_broker_failure(
    database, google_runtime, monkeypatch,
):
    provider, definition, config, client, managed = google_runtime
    monkeypatch.setitem(main.connector_engineer_observation, "pipedream_authorization", "client_rejected")
    async with database() as session:
        await certify_app(session, client, definition, config)
        await session.commit()
        result = await main.create_connector_broker_session(
            provider, context=main.TenantContext("external", "someone", "owner"), session=session,
        )
        assert result["backend"] == "nango" and result["provider"] == provider
        managed.assert_awaited_once()
        client.create_connect_token.assert_not_awaited()
        main.released_connector.return_value = None
        card = main._connection_availability({"connection_backend": "pipedream",
            "connectable": True, "routes": [{"provider": provider, "connectable": True}]})
        assert not card["connectable"] and not card["routes"][0]["connectable"]


@pytest.mark.parametrize("provider", ["gmail-composio", "google-slides-composio", "google-drive-composio"])
def test_marketplace_alternatives_are_exact_and_prioritized(provider):
    app = provider.removesuffix("-composio")
    routes = [
        {"provider": app, "connection_backend": "pipedream", "connection_strategy": "oauth", "connectable": True},
        {"provider": "google", "connection_backend": "nango", "connection_strategy": "oauth", "connectable": True},
        {"provider": app, "connection_backend": "nango", "connection_strategy": "oauth", "connectable": True},
        {"provider": app, "connection_backend": "pipedream", "connection_strategy": "secure_credentials", "connectable": True},
        {"provider": app, "connection_backend": "nango", "connection_strategy": "oauth", "connectable": False},
    ]
    result = main._marketplace_oauth_alternatives({"routes": routes}, provider)
    assert [(r["provider"], r["connection_backend"]) for r in result] == [(app, "nango"), (app, "pipedream")]


async def test_marketplace_explicit_alternative_rejects_unavailable_route(monkeypatch, database):
    monkeypatch.setattr(main, "managed_connector_status", AsyncMock(return_value={"catalog": []}))
    async with database() as session:
        with pytest.raises(HTTPException) as exc:
            await main.create_connector_broker_session(
                "gmail", context=main.TenantContext("workspace", "user", "owner"), session=session,
                marketplace_selection=True, marketplace_backend="nango")
        assert exc.value.status_code == 409


async def test_marketplace_preflight_never_replaces_existing_and_can_use_distinct_pipedream_route(monkeypatch):
    card = {"canonical_provider": "slack", "provider": "composio-app-slack", "routes": [
        {"provider": "slack", "connection_backend": "nango", "connection_strategy": "oauth", "connectable": True},
        {"provider": "slack-pipedream", "connection_backend": "pipedream", "connection_strategy": "oauth", "connectable": True},
    ]}
    monkeypatch.setattr(main, "managed_connector_status", AsyncMock(return_value={"catalog": [card]}))
    start = AsyncMock(return_value={"backend": "pipedream"})
    monkeypatch.setattr(main, "create_connector_broker_session", start)
    session = SimpleNamespace(scalar=AsyncMock(side_effect=[SimpleNamespace(), None]))
    context = main.TenantContext("workspace", "user", "owner")
    assert await main._marketplace_preflight_fallback(context, session, "composio-app-slack", "slack") == {"backend": "pipedream"}
    start.assert_awaited_once_with(provider="slack-pipedream", context=context, session=session,
                                   marketplace_selection=True, marketplace_backend="pipedream")
    start.reset_mock()
    session.scalar = AsyncMock(return_value=None)
    assert await main._marketplace_preflight_fallback(context, session, "slack", after_nango=True) == {"backend": "pipedream"}
    start.assert_awaited_once_with(provider="slack-pipedream", context=context, session=session,
                                   marketplace_selection=True, marketplace_backend="pipedream")
