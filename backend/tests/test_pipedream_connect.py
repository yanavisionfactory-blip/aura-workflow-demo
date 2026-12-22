import json
import os
from contextlib import asynccontextmanager
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock
from urllib.parse import parse_qs, urlsplit
from uuid import uuid4

import pytest
from sqlalchemy import select
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

from app import connector_engineer as engineer_module
from app import main, migrations, security
from app.config import Settings
from app.connector_engineer import (
    EngineeringSummary,
    connector_engineer_tick,
    engineer_pipedream_catalog,
    queue_pipedream_certification,
)
from app.db import Base
from app.models import (
    BrokerCapabilityPack,
    CapabilityManifest,
    ConnectionRequirement,
    ManagedConnectorCatalog,
    RunStatus,
    ToolConnection,
    ToolKind,
    WorkflowRun,
    Workspace,
)
from app.pipedream_connect import (
    PipedreamClient,
    PipedreamConnectError,
    _salesforce_instance_field,
    app_uses_managed_oauth,
    certify_app,
    compile_action_manifest,
    compile_mcp_manifest,
    compile_proxy_manifest,
    connection_strategy,
    marketplace_entry,
    opaque_external_user_id,
    pack_signature_valid,
    released_pack,
)
from app.security import CredentialVault


@pytest.fixture(autouse=True)
def clear_pending_certifications():
    engineer_module._drain_pipedream_certifications()
    yield
    engineer_module._drain_pipedream_certifications()


@pytest.mark.skipif(
    not os.getenv("AURA_TEST_POSTGRES_URL"),
    reason="Requires PostgreSQL governance triggers",
)
async def test_signed_pack_status_can_change_without_mutating_contents(monkeypatch):
    engine = create_async_engine(os.environ["AURA_TEST_POSTGRES_URL"])
    monkeypatch.setattr(migrations, "engine", engine)
    await migrations.migrate_database()
    factory = async_sessionmaker(engine, expire_on_commit=False)
    provider = f"immutability-{uuid4()}"
    try:
        async with factory() as session:
            pack = BrokerCapabilityPack(
                backend="pipedream",
                provider_slug=provider,
                display_name="Immutability regression",
                version=1,
                status="released",
                definition={"execution_strategy": "mcp"},
                definition_hash="a" * 64,
                signature="b" * 64,
            )
            session.add(pack)
            await session.commit()

            pack.status = "superseded"
            await session.commit()
            assert pack.status == "superseded"

            pack.definition = {"execution_strategy": "action"}
            with pytest.raises(SQLAlchemyError, match="content cannot be changed"):
                await session.commit()
            await session.rollback()
    finally:
        await engine.dispose()


def settings(**overrides) -> Settings:
    values = {
        "credential_encryption_key": "MDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDA=",
        "session_signing_key": "test-session-signing-key-000000000",
        "connector_engineer_signing_key": "connector-pack-signing-key-000000000000000",
        "pipedream_client_id": "client-id",
        "pipedream_client_secret": "client-secret",
        "pipedream_project_id": "proj_abc123",
        "pipedream_environment": "development",
        "frontend_url": "https://aura.example/app",
    }
    values.update(overrides)
    return Settings(**values)


def app_definition(auth_type="oauth") -> dict:
    return {
        "name_slug": "linear",
        "name": "Linear",
        "auth_type": auth_type,
        "has_actions": True,
        "categories": ["Project Management"],
        "img_src": "https://cdn.pipedream.com/app_linear.png",
    }


def actions() -> list[dict]:
    return [
        {
            "key": "linear-list-issues",
            "version": "0.3.0",
            "name": "List issues",
            "description": "Read issues",
            "annotations": {"readOnlyHint": True},
            "configurable_props": [
                {"name": "linear", "type": "app", "app": "linear"},
                {"name": "team", "type": "string", "optional": False},
                {"name": "limit", "type": "integer", "optional": True},
            ],
        },
        {
            "key": "linear-create-issue",
            "version": "1.0.0",
            "name": "Create issue",
            "configurable_props": [
                {"name": "linear", "type": "app", "app": "linear"},
                {"name": "title", "type": "string", "optional": False},
            ],
        },
    ]


async def test_oauth_token_requests_only_documented_connect_scopes():
    client = FakePipedream()
    client._request = AsyncMock(
        return_value={"access_token": "access-token", "expires_in": 3600}
    )

    assert await client._oauth_token() == "access-token"

    request = client._request.await_args
    assert request.args == ("POST", "/v1/oauth/token")
    assert request.kwargs["authenticated"] is False
    assert request.kwargs["json"]["scope"] == "connect:apps:*"


async def test_app_discovery_uses_the_connect_registry_for_catalog_and_actions():
    client = FakePipedream()
    client._request = AsyncMock(
        side_effect=[
            {
                "data": [
                    app_definition(),
                    {
                        **app_definition("keys"),
                        "name_slug": "api-key-app",
                        "name": "API Key App",
                    },
                ]
            },
            {"data": [app_definition()]},
        ]
    )

    apps = await client.list_apps("linear", limit=25)

    assert [item["has_actions"] for item in apps] == [False, True]
    assert [call.args[:2] for call in client._request.await_args_list] == [
        ("GET", "/v1/connect/apps"),
        ("GET", "/v1/connect/apps"),
    ]
    assert "has_actions" not in client._request.await_args_list[0].kwargs["params"]
    assert client._request.await_args_list[1].kwargs["params"]["has_actions"] == "true"


@pytest.mark.parametrize("query", ["Meta", "meta pages", "Meta Facebook Pages"])
async def test_meta_search_discovers_pages_without_relabelling_it_as_ads(query):
    client = FakePipedream()
    pages = {
        **app_definition(),
        "name_slug": "facebook_pages",
        "name": "Facebook Pages",
        "action_count": 9,
    }
    ads = {
        **app_definition(),
        "name_slug": "meta_ads",
        "name": "Meta Ads",
        "has_actions": False,
    }

    async def registry(method, path, *, params):
        assert (method, path) == ("GET", "/v1/connect/apps")
        if params["q"] == "Facebook Pages":
            return {"data": [pages]}
        return {"data": [] if params.get("has_actions") else [ads]}

    client._request = AsyncMock(side_effect=registry)
    apps = await client.list_apps(query)
    assert [item["name_slug"] for item in apps] == ["facebook_pages", "meta_ads"]
    assert {call.kwargs["params"]["q"] for call in client._request.await_args_list} == {
        query, "Facebook Pages",
    }
    page_entry = marketplace_entry(apps[0], connectable=True)
    assert page_entry["display_name"] == "Facebook Pages"
    assert page_entry["provider"] == "facebook-pages"
    assert page_entry["canonical_provider"] == "facebook-pages"
    assert page_entry["routes"][0]["provider"] == "facebook-pages"
    assert page_entry["capability_count"] == 9
    assert "Meta" in page_entry["aliases"]
    assert "Meta Ads" not in page_entry["aliases"]
    assert marketplace_entry(apps[0], connectable=False)["connectable"] is False
    assert marketplace_entry(apps[1], connectable=True)["connectable"] is False


async def test_meta_search_keeps_pages_when_the_brand_lookup_fails():
    client = FakePipedream()

    async def registry(method, path, *, params):
        if params["q"] == "Meta":
            raise PipedreamConnectError("Unavailable")
        return {"data": [{
            **app_definition(), "name_slug": "facebook_pages", "name": "Facebook Pages",
        }]}

    client._request = AsyncMock(side_effect=registry)
    assert (await client.list_apps("Meta"))[0]["name_slug"] == "facebook_pages"


async def test_meta_ads_search_does_not_substitute_a_page_connection():
    client = FakePipedream()
    client._request = AsyncMock(return_value={"data": []})
    assert await client.list_apps("Meta Ads") == []
    assert [call.kwargs["params"]["q"] for call in client._request.await_args_list] == [
        "Meta Ads", "Meta Ads",
    ]


async def test_get_app_uses_the_documented_connect_registry_route():
    client = FakePipedream()
    client._request = AsyncMock(return_value={"data": app_definition()})

    result = await client.get_app("linear")

    assert result["name_slug"] == "linear"
    client._request.assert_awaited_once_with("GET", "/v1/connect/apps/linear")


async def test_get_app_resolves_aura_slug_to_canonical_pipedream_app_id():
    client = FakePipedream()
    canonical = {**app_definition(), "name_slug": "google_sheets", "name": "Google Sheets"}
    client._request = AsyncMock(
        side_effect=[
            PipedreamConnectError("not found", retryable=False, status_code=404),
            {"data": [canonical]},
            {"data": [canonical]},
        ]
    )

    result = await client.get_app("google-sheets")

    assert result["name_slug"] == "google_sheets"
    assert client._request.await_args_list[0].args == (
        "GET",
        "/v1/connect/apps/google-sheets",
    )


def test_marketplace_exposes_every_secure_executable_connection_strategy():
    oauth = marketplace_entry(app_definition(), connectable=True)
    api_key = marketplace_entry(app_definition("keys"), connectable=True)
    service_account = marketplace_entry(
        app_definition("client_credentials"), connectable=True
    )
    unsupported = marketplace_entry(
        {**app_definition("none"), "has_actions": False}, connectable=True
    )

    assert app_uses_managed_oauth(app_definition()) is True
    assert connection_strategy(app_definition("keys")) == "secure_credentials"
    assert oauth["availability"] == "available"
    assert oauth["connection_strategy"] == "oauth"
    assert oauth["setup_hint"] == "Provider consent"
    assert oauth["connection_backend"] == "pipedream"
    assert api_key["availability"] == "available"
    assert api_key["connectable"] is True
    assert api_key["connection_strategy"] == "secure_credentials"
    assert api_key["setup_hint"] == "Secure credentials required"
    assert service_account["connection_strategy"] == "service_account"
    assert service_account["setup_hint"] == "Administrator setup required"
    assert unsupported["availability"] == "requestable"
    assert unsupported["requestable"] is True
    assert "logo_url" not in marketplace_entry(
        {**app_definition(), "img_src": "https://tracking.example/linear.png"},
        connectable=True,
    )


@pytest.mark.parametrize("as_json", [False, True])
def test_oauth_with_developer_credentials_is_not_one_click_consent(as_json):
    fields = [{"name": "client_id"}, {"name": "client_secret"}]
    app = {**app_definition(), "custom_fields_json": json.dumps(fields) if as_json else fields}
    entry = marketplace_entry(app, connectable=True)
    assert app_uses_managed_oauth(app) is False
    assert entry["eligible_for_one_click"] is False
    assert entry["connection_strategy"] == "service_account"
    assert entry["setup_hint"] == "Administrator setup required"


def test_external_user_reference_is_stable_opaque_and_tenant_scoped():
    config = settings()
    first = opaque_external_user_id("workspace-1", "person@example.com", config)
    again = opaque_external_user_id("workspace-1", "person@example.com", config)
    other = opaque_external_user_id("workspace-2", "person@example.com", config)

    assert first == again
    assert first != other
    assert first.startswith("aura_")
    assert "person" not in first
    assert "workspace" not in first


def test_action_contract_removes_auth_prop_and_requires_approval_for_writes():
    manifest = compile_action_manifest(app_definition(), actions(), settings())
    listed, created = manifest["capabilities"]

    assert listed["name"] == "linear.list-issues"
    assert listed["permission_scope"] == "read"
    assert listed["requires_approval"] is False
    assert listed["input_schema"]["required"] == ["team"]
    assert "linear" not in listed["input_schema"]["properties"]
    assert created["permission_scope"] == "write"
    assert created["requires_approval"] is True
    assert created["transport"] == {
        "type": "pipedream_action",
        "action_id": "linear-create-issue",
        "version": "1.0.0",
        "auth_prop": "linear",
    }
    assert manifest["identity"] == {"app": "linear"}


def test_mcp_contract_preserves_schema_and_requires_approval_by_default():
    manifest = compile_mcp_manifest(
        {**app_definition(), "name": "Lovable (MCP)", "name_slug": "lovable-mcp"},
        [
            {
                "name": "create_project",
                "description": "Create a project",
                "inputSchema": {
                    "type": "object",
                    "properties": {"name": {"type": "string"}},
                    "required": ["name"],
                },
            }
        ],
        settings(),
    )

    capability = manifest["capabilities"][0]
    assert manifest["execution_strategy"] == "mcp"
    assert manifest["connection_strategy"] == "mcp"
    assert capability["transport"] == {
        "type": "pipedream_mcp",
        "tool_name": "create_project",
        "app": "lovable-mcp",
    }
    assert capability["requires_approval"] is True
    assert capability["input_schema"]["required"] == ["name"]


def test_proxy_contract_accepts_only_fixed_reviewed_routes():
    proxy_app = {
        **app_definition("keys"),
        "connect": {"proxy_enabled": True},
    }
    manifest = compile_proxy_manifest(
        proxy_app,
        [
            {
                "name": "list-items",
                "method": "GET",
                "path": "/v1/items",
                "permission_scope": "read",
            },
            {
                "name": "unsafe",
                "method": "POST",
                "path": "https://attacker.example/items",
            },
        ],
        settings(),
    )

    assert [item["name"] for item in manifest["capabilities"]] == [
        "linear.list-items"
    ]
    assert manifest["capabilities"][0]["transport"] == {
        "type": "pipedream_proxy",
        "method": "GET",
        "path": "/v1/items",
    }


class FakePipedream(PipedreamClient):
    def __init__(self):
        super().__init__(settings())
        self.calls = []

    async def list_actions(self, provider):
        self.calls.append(("list_actions", provider))
        return actions()


@pytest.fixture
async def database():
    engine = create_async_engine("sqlite+aiosqlite:///:memory:")
    async with engine.begin() as connection:
        await connection.run_sync(Base.metadata.create_all)
    factory = async_sessionmaker(engine, expire_on_commit=False)
    yield factory
    await engine.dispose()


async def test_certification_creates_a_signed_data_only_pack(database):
    async with database() as session:
        pack = await certify_app(session, FakePipedream(), app_definition(), settings())
        await session.commit()

        assert pack.status == "released"
        assert pack_signature_valid(pack, settings()) is True
        assert pack.evidence["registry_canary"]["customer_account_used"] is False
        assert len(pack.definition["capabilities"]) == 2


async def test_certification_preserves_vendor_app_id_for_action_discovery(database):
    client = FakePipedream()
    app = {**app_definition(), "name_slug": "google_sheets", "name": "Google Sheets"}

    async with database() as session:
        pack = await certify_app(session, client, app, settings())

    assert ("list_actions", "google_sheets") in client.calls
    assert pack.provider_slug == "google-sheets"
    assert pack.definition["identity"] == {"app": "google_sheets"}


async def test_app_without_actions_falls_back_to_mcp_discovery(database):
    client = FakePipedream()
    client.list_actions = AsyncMock(return_value=[])
    client.list_mcp_tools = AsyncMock(
        return_value=[
            {
                "name": "list_items",
                "annotations": {"readOnlyHint": True},
                "inputSchema": {"type": "object"},
            }
        ]
    )

    async with database() as session:
        pack = await certify_app(
            session,
            client,
            {**app_definition("keys"), "has_actions": False},
            settings(),
        )

    client.list_mcp_tools.assert_awaited_once_with("linear")
    assert pack.definition["execution_strategy"] == "mcp"
    assert pack.definition["capabilities"][0]["transport"]["app"] == "linear"


async def test_mcp_bridge_preserves_marketplace_slug_and_vendor_app(database):
    client = FakePipedream()
    client.list_actions = AsyncMock(return_value=[])
    client.list_mcp_tools = AsyncMock(
        return_value=[{"name": "list_projects", "inputSchema": {"type": "object"}}]
    )
    app = {
        "name_slug": "lovable-mcp",
        "vendor_app": "lovable",
        "name": "Lovable (MCP)",
        "categories": ["mcp"],
        "auth_type": "oauth2",
    }

    async with database() as session:
        pack = await certify_app(session, client, app, settings())

    client.list_actions.assert_not_awaited()
    client.list_mcp_tools.assert_awaited_once_with("lovable")
    assert pack.provider_slug == "lovable-mcp"
    assert pack.definition["identity"] == {"app": "lovable"}
    assert pack.definition["capabilities"][0]["transport"]["app"] == "lovable"


async def test_connector_engineer_prewarms_catalog_without_customer_account(database):
    client = FakePipedream()
    client.list_apps = AsyncMock(
        return_value=[
            app_definition(),
            {**app_definition("keys"), "name_slug": "api-key-app", "name": "API Key App"},
        ]
    )
    async with database() as session:
        summary = await engineer_pipedream_catalog(
            session,
            client=client,
            settings=settings(connector_engineer_max_integrations_per_scan=5),
        )

        snapshot = await session.scalar(
            select(ManagedConnectorCatalog).where(
                ManagedConnectorCatalog.source == "pipedream"
            )
        )
        packs = list((await session.scalars(select(BrokerCapabilityPack))).all())
        assert summary.status == "completed"
        assert summary.discovered == 2
        assert summary.compiled == 2
        assert snapshot.provider_count == 2
        assert [item["availability"] for item in snapshot.providers] == [
            "available",
            "available",
        ]
        assert len(packs) == 2
        assert all(
            pack.evidence["registry_canary"]["customer_account_used"] is False
            for pack in packs
        )


async def test_search_queued_long_tail_app_is_certified_backstage(database):
    obscure = {
        **app_definition(),
        "name_slug": "obscure-pilot-app",
        "name": "Obscure Pilot App",
    }
    client = FakePipedream()
    client.list_apps = AsyncMock(return_value=[])
    assert queue_pipedream_certification(obscure) is True

    async with database() as session:
        summary = await engineer_pipedream_catalog(
            session,
            client=client,
            settings=settings(connector_engineer_max_integrations_per_scan=1),
        )
        pack = await released_pack(session, "obscure-pilot-app", settings())
        snapshot = await session.scalar(
            select(ManagedConnectorCatalog).where(
                ManagedConnectorCatalog.source == "pipedream"
            )
        )

    assert summary.released == 1
    assert pack is not None
    entry = next(
        item for item in snapshot.providers if item["provider"] == "obscure-pilot-app"
    )
    assert entry["connectable"] is True
    assert entry["availability"] == "available"


async def test_connector_engineer_prioritizes_actions_before_mcp_discovery(database):
    client = FakePipedream()
    client.list_apps = AsyncMock(
        return_value=[
            {
                **app_definition("keys"),
                "name_slug": "slow_mcp",
                "name": "Slow (MCP)",
                "has_actions": False,
            },
            app_definition(),
        ]
    )

    async with database() as session:
        summary = await engineer_pipedream_catalog(
            session,
            client=client,
            settings=settings(connector_engineer_max_integrations_per_scan=1),
        )

    assert summary.compiled == 1
    assert client.calls[0] == ("list_actions", "linear")


async def test_popular_connector_scan_advances_across_small_batches(database):
    client = FakePipedream()
    client.list_apps = AsyncMock(return_value=[
        {**app_definition(), "name_slug": name, "name": name.title()}
        for name in ("first-app", "second-app", "third-app")
    ])
    async with database() as session:
        for _ in range(3):
            result = await engineer_pipedream_catalog(
                session, client=client,
                settings=settings(connector_engineer_max_integrations_per_scan=1),
            )
            assert result.released == 1
        packs = list((await session.scalars(select(BrokerCapabilityPack))).all())
        assert {pack.provider_slug for pack in packs} == {
            "first-app", "second-app", "third-app",
        }


async def test_requested_apps_survive_a_batch_smaller_than_the_queue(database):
    client = FakePipedream()
    client.list_apps = AsyncMock(return_value=[])
    for name in ("requested-first", "requested-second", "requested-third"):
        assert queue_pipedream_certification(
            {**app_definition(), "name_slug": name, "name": name.title()}
        )
    async with database() as session:
        for _ in range(3):
            await engineer_pipedream_catalog(
                session, client=client,
                settings=settings(connector_engineer_max_integrations_per_scan=1),
            )
        packs = list((await session.scalars(select(BrokerCapabilityPack))).all())
        assert {pack.provider_slug for pack in packs} == {
            "requested-first", "requested-second", "requested-third",
        }
    assert engineer_module._drain_pipedream_certifications() == {}


async def test_requested_apps_survive_popular_catalog_failure(database):
    client = FakePipedream()
    client.list_apps = AsyncMock(side_effect=PipedreamConnectError("Unavailable"))
    requested = {**app_definition(), "name_slug": "requested-app", "name": "Requested"}
    assert queue_pipedream_certification(requested)
    async with database() as session:
        with pytest.raises(PipedreamConnectError):
            await engineer_pipedream_catalog(session, client=client, settings=settings())
    assert set(engineer_module._drain_pipedream_certifications()) == {"requested-app"}


async def test_scheduler_does_not_let_fresh_nango_snapshot_hide_missing_pipedream_scan(
    database, monkeypatch
):
    async with database() as session:
        session.add(ManagedConnectorCatalog(source="nango", providers=[], provider_count=0))
        await session.commit()

    nango_scan = AsyncMock(return_value=EngineeringSummary(status="completed"))
    pipedream_scan = AsyncMock(return_value=EngineeringSummary(status="completed", discovered=1))
    monkeypatch.setattr(
        engineer_module,
        "NangoClient",
        lambda _settings: SimpleNamespace(configured=True),
    )
    monkeypatch.setattr(
        engineer_module,
        "PipedreamClient",
        lambda _settings: SimpleNamespace(configured=True),
    )
    monkeypatch.setattr(engineer_module, "engineer_nango_catalog", nango_scan)
    monkeypatch.setattr(engineer_module, "engineer_pipedream_catalog", pipedream_scan)

    @asynccontextmanager
    async def local_leadership():
        yield True

    monkeypatch.setattr(engineer_module, "_catalog_leadership", local_leadership)

    result = await connector_engineer_tick(
        database,
        settings=settings(nango_api_key="nango-key", connector_engineer_enabled=True),
    )

    assert result.status == "completed"
    assert result.discovered == 1
    nango_scan.assert_awaited_once()
    pipedream_scan.assert_awaited_once()


async def test_account_probe_is_scoped_and_does_not_request_credentials():
    client = FakePipedream()
    client.list_accounts = AsyncMock(
        return_value=[
            {
                "id": "apn_123",
                "healthy": True,
                "dead": False,
                "name": "Taylor's Linear",
                "authorized_scopes": ["read", "write"],
                "app": {"name_slug": "linear", "name": "Linear"},
            }
        ]
    )

    result = await client.verify_account("aura_user", "linear", "apn_123")

    assert result["ok"] is True
    assert result["account_id"] == "apn_123"
    assert result["identity"]["display_name"] == "Taylor's Linear"
    client.list_accounts.assert_awaited_once_with("aura_user", "linear")


async def test_action_execution_injects_only_the_opaque_account_reference():
    client = FakePipedream()
    client._request = AsyncMock(return_value={"exports": {"issues": []}, "os": []})
    capability = compile_action_manifest(app_definition(), actions(), settings())["capabilities"][0]

    result = await client.run_action(
        "aura_user",
        "apn_123",
        capability,
        {"team": "ENG", "limit": 10},
    )

    assert result["exports"] == {"issues": []}
    payload = client._request.await_args.kwargs["json"]
    assert payload["external_user_id"] == "aura_user"
    assert payload["configured_props"]["linear"] == {"authProvisionId": "apn_123"}
    assert "client_secret" not in str(payload)


async def test_mcp_execution_passes_only_opaque_account_context():
    client = FakePipedream()
    client.call_mcp_tool = AsyncMock(return_value={"content": []})
    capability = compile_mcp_manifest(
        {**app_definition(), "name": "Lovable (MCP)", "name_slug": "lovable-mcp"},
        [{"name": "list_projects", "inputSchema": {"type": "object"}}],
        settings(),
    )["capabilities"][0]

    result = await client.run_action(
        "aura_user", "apn_123", capability, {"limit": 10}
    )

    assert result == {"content": []}
    client.call_mcp_tool.assert_awaited_once_with(
        "aura_user",
        "apn_123",
        "lovable-mcp",
        "list_projects",
        {"limit": 10},
    )


async def test_proxy_execution_cannot_accept_a_model_supplied_url():
    client = FakePipedream()
    client._request = AsyncMock(return_value={"items": []})
    transport = {
        "type": "pipedream_proxy",
        "method": "GET",
        "path": "/v1/items",
    }

    result = await client.proxy_request(
        "aura_user",
        "apn_123",
        transport,
        {"query": {"limit": 10}, "url": "https://attacker.example"},
    )

    assert result == {"items": []}
    request = client._request.await_args
    assert request.args[0] == "GET"
    assert request.args[1].endswith("/proxy/L3YxL2l0ZW1zP2xpbWl0PTEw")
    assert "attacker" not in str(request)


async def test_broker_session_prefers_nango_for_certified_provider(monkeypatch):
    nango = SimpleNamespace(configured=True)
    monkeypatch.setattr(main, "managed_connector_client", lambda: nango)
    managed_session = AsyncMock(return_value={"connect_link": "https://connect.example"})
    monkeypatch.setattr(main, "create_managed_connector_session", managed_session)
    session = SimpleNamespace(scalar=AsyncMock(return_value=None))

    result = await main.create_connector_broker_session(
        "google",
        context=main.TenantContext("workspace-1", "user-1", "owner"),
        session=session,
    )

    assert result["backend"] == "nango"
    managed_session.assert_awaited_once()


async def test_broker_preserves_existing_native_account_without_explicit_id(monkeypatch):
    monkeypatch.setattr(main, "managed_connector_client", lambda: SimpleNamespace(configured=True))
    existing = SimpleNamespace(id="google-connection", config={})
    session = SimpleNamespace(scalar=AsyncMock(return_value=existing))
    reconnect = AsyncMock(return_value={"authorization_url": "https://accounts.google.com/"})
    monkeypatch.setattr(main, "reconnect_connection", reconnect)
    managed_session = AsyncMock()
    monkeypatch.setattr(main, "create_managed_connector_session", managed_session)

    result = await main.create_connector_broker_session(
        "google",
        context=main.TenantContext("workspace-1", "user-1", "owner"),
        session=session,
    )

    assert result["backend"] == "native"
    reconnect.assert_awaited_once()
    managed_session.assert_not_awaited()


@pytest.mark.parametrize("provider,callback", [
    ("mailchimp", "installation"),
    ("hubspot", "hubspot"),
])
async def test_registered_app_broker_uses_its_native_callback(monkeypatch, provider, callback):
    config = settings(
        **{
            f"{provider}_client_id": "registered-provider-app",
            f"{provider}_client_secret": "registered-provider-secret",
        },
        public_url="https://api.aura.example",
    )
    monkeypatch.setattr(main, "settings", config)
    monkeypatch.setattr(security, "get_settings", lambda: config)
    monkeypatch.setattr(main, "managed_connector_client", lambda: SimpleNamespace(configured=True))
    managed_session = AsyncMock()
    monkeypatch.setattr(main, "create_managed_connector_session", managed_session)
    session = SimpleNamespace(scalar=AsyncMock(return_value=None))
    context = main.TenantContext("workspace-1", "user-1", "owner")

    result = await main.create_connector_broker_session(
        provider, context=context, session=session,
    )

    assert result["backend"] == "native"
    params = parse_qs(urlsplit(result["authorization_url"]).query)
    assert params["redirect_uri"] == [
        f"https://api.aura.example/v1/oauth/{callback}/callback"
    ]
    assert params["client_id"] == ["registered-provider-app"]
    assert security.decode_oauth_state(params["state"][0])["provider"] == provider
    managed_session.assert_not_awaited()


@pytest.mark.parametrize("provider", ["mailchimp", "hubspot", "tiktok"])
async def test_registered_app_existing_nango_account_stays_on_nango(monkeypatch, provider):
    monkeypatch.setattr(main, "settings", settings(
        **{
            f"{provider}_client_id": "registered-provider-app",
            f"{provider}_client_secret": "registered-provider-secret",
        },
    ))
    monkeypatch.setattr(main, "managed_connector_client", lambda: SimpleNamespace(configured=True))
    managed_session = AsyncMock(return_value={"connect_link": "https://connect.example"})
    monkeypatch.setattr(main, "create_managed_connector_session", managed_session)
    native_session = AsyncMock()
    monkeypatch.setattr(main, "oauth_start", native_session)
    existing = SimpleNamespace(config={"managed_by": "nango"})
    session = SimpleNamespace(scalar=AsyncMock(return_value=existing))

    result = await main.create_connector_broker_session(
        provider,
        context=main.TenantContext("workspace-1", "user-1", "owner"),
        session=session,
    )

    assert result["backend"] == "nango"
    managed_session.assert_awaited_once()
    native_session.assert_not_awaited()


@pytest.mark.parametrize("missing", ["client_id", "client_secret"])
async def test_hubspot_without_complete_native_app_keeps_managed_route(monkeypatch, missing):
    credentials = {"hubspot_client_id": "registered-app", "hubspot_client_secret": "secret"}
    credentials[f"hubspot_{missing}"] = ""
    monkeypatch.setattr(main, "settings", settings(**credentials))
    monkeypatch.setattr(main, "managed_connector_client", lambda: SimpleNamespace(configured=True))
    managed_session = AsyncMock(return_value={"connect_link": "https://connect.example"})
    monkeypatch.setattr(main, "create_managed_connector_session", managed_session)
    native_session = AsyncMock()
    monkeypatch.setattr(main, "oauth_start", native_session)
    session = SimpleNamespace(scalar=AsyncMock(return_value=None))

    result = await main.create_connector_broker_session(
        "hubspot", context=main.TenantContext("workspace-1", "user-1", "owner"), session=session,
    )

    assert result["backend"] == "nango"
    managed_session.assert_awaited_once()
    native_session.assert_not_awaited()


async def test_foreign_oauth_state_returns_a_safe_error_instead_of_500(monkeypatch):
    exchange = AsyncMock()
    monkeypatch.setattr(main, "exchange_oauth_code", exchange)

    response = await main.oauth_callback(
        "installation", state="broker-state-from-another-service",
        code="unused-code", session=SimpleNamespace(),
    )

    assert response.status_code == 307
    params = parse_qs(urlsplit(response.headers["location"]).query)
    assert params["oauth_provider"] == ["installation"]
    assert params["oauth_status"] == ["error"]
    assert "unused-code" not in response.headers["location"]
    exchange.assert_not_awaited()


async def test_exact_nango_mcp_search_queues_pipedream_bridge(monkeypatch, database):
    config = settings()
    client = SimpleNamespace(
        configured=True,
        list_apps=AsyncMock(return_value=[]),
        get_app=AsyncMock(
            return_value={
                "name_slug": "lovable",
                "name": "Lovable",
                "auth_type": "oauth2",
                "categories": ["developer-tools"],
            }
        ),
    )
    queued = Mock(return_value=True)
    monkeypatch.setattr(main, "settings", config)
    monkeypatch.setattr(
        main, "managed_connector_client", lambda: SimpleNamespace(configured=True)
    )
    monkeypatch.setattr(main, "pipedream_client", lambda: client)
    monkeypatch.setattr(main, "released_connectors", AsyncMock(return_value=[]))
    monkeypatch.setattr(
        main,
        "discovered_marketplace",
        AsyncMock(
            return_value={
                "providers": [
                    {
                        "provider": "lovable-mcp",
                        "display_name": "Lovable (MCP)",
                        "categories": ["dev-tools", "mcp"],
                        "auth_mode": "OAUTH2",
                    }
                ]
            }
        ),
    )
    monkeypatch.setattr(main, "released_pipedream_pack", AsyncMock(return_value=None))
    monkeypatch.setattr(main, "queue_pipedream_certification", queued)

    async with database() as session:
        result = await main.search_connector_broker_apps(
            q="Lovable",
            limit=30,
            context=main.TenantContext("workspace-1", "user-1", "owner"),
            session=session,
        )

    entry = result["apps"][0]
    assert entry["provider"] == "lovable-mcp"
    assert entry["connectable"] is False
    assert entry["certification_status"] == "queued"
    synthetic = queued.call_args.args[0]
    assert synthetic["name_slug"] == "lovable-mcp"
    assert synthetic["vendor_app"] == "lovable"
    assert synthetic["auth_type"] == "oauth2"
    client.get_app.assert_awaited_once_with("lovable")


async def test_broker_session_uses_released_mcp_bridge_without_registry_lookup(
    monkeypatch, database
):
    config = settings()
    client = SimpleNamespace(
        configured=True,
        get_app=AsyncMock(),
        create_connect_token=AsyncMock(
            return_value={"token": "short-token", "expires_at": "soon"}
        ),
    )
    pack = SimpleNamespace(
        id="pack-mcp",
        definition={
            "identity": {"app": "lovable"},
            "connection_strategy": "mcp",
            "connection_setup": "Provider consent",
            "capabilities": [{"name": "lovable-mcp.list-projects"}],
        },
    )
    monkeypatch.setattr(main, "settings", config)
    monkeypatch.setattr(
        main, "managed_connector_client", lambda: SimpleNamespace(configured=False)
    )
    monkeypatch.setattr(main, "pipedream_client", lambda: client)
    monkeypatch.setattr(main, "released_pipedream_pack", AsyncMock(return_value=pack))

    async with database() as session:
        session.add(Workspace(id="workspace-1", name="MCP bridge"))
        await session.commit()
        result = await main.create_connector_broker_session(
            "lovable-mcp",
            context=main.TenantContext("workspace-1", "user-1", "owner"),
            session=session,
        )

    assert result["backend"] == "pipedream"
    assert result["app"] == "lovable"
    assert result["connection_strategy"] == "mcp"
    client.get_app.assert_not_awaited()


async def test_explicit_pipedream_reconnect_offers_fresh_consent_even_if_healthy(
    monkeypatch, database
):
    config = settings()
    user_id = opaque_external_user_id("workspace-1", "user-1", config)
    client = SimpleNamespace(
        configured=True,
        verify_account=AsyncMock(return_value={"ok": True}),
        create_connect_token=AsyncMock(
            return_value={"token": "new-consent-token", "expires_at": "soon"}
        ),
    )
    pack = SimpleNamespace(
        id="pack-1",
        definition={"identity": {"app": "google_docs"}, "connection_strategy": "oauth"},
    )
    monkeypatch.setattr(main, "settings", config)
    monkeypatch.setattr(
        main, "managed_connector_client", lambda: SimpleNamespace(configured=True)
    )
    monkeypatch.setattr(main, "pipedream_client", lambda: client)
    monkeypatch.setattr(main, "released_pipedream_pack", AsyncMock(return_value=pack))

    async with database() as session:
        session.add(Workspace(id="workspace-1", name="Reconnect test"))
        tool = ToolConnection(
            id="tool-docs",
            workspace_id="workspace-1",
            slug="google-docs",
            display_name="Google Docs",
            kind=ToolKind.oauth,
            external_connection_id="apn_existing",
            config={"managed_by": "pipedream", "external_user_id": user_id},
            enabled=True,
        )
        session.add(tool)
        await session.commit()

        result = await main.create_connector_broker_session(
            "google_docs",
            connection_id=tool.id,
            context=main.TenantContext("workspace-1", "user-1", "owner"),
            session=session,
        )

        assert result["backend"] == "pipedream"
        assert result["token"] == "new-consent-token"
        assert result["account_id"] == "apn_existing"
        assert result["connection_id"] == tool.id
        assert "already_connected" not in result
        assert tool.external_connection_id == "apn_existing"
        client.create_connect_token.assert_awaited_once_with(user_id)
        client.verify_account.assert_not_awaited()


async def test_verified_connection_resumes_only_a_fully_satisfied_run(database):
    async with database() as session:
        session.add(Workspace(id="workspace-1", name="Broker test"))
        run = WorkflowRun(
            id="run-1",
            workspace_id="workspace-1",
            prompt="List Linear issues",
            status=RunStatus.waiting_for_action,
        )
        tool = ToolConnection(
            id="tool-1",
            workspace_id="workspace-1",
            slug="linear",
            display_name="Linear",
            kind=ToolKind.oauth,
            allowed_operations=["linear.list-issues"],
        )
        session.add_all(
            [
                run,
                tool,
                ConnectionRequirement(
                    id="requirement-1",
                    workspace_id="workspace-1",
                    run_id="run-1",
                    capability="linear.list-issues",
                    provider_hint="linear",
                    reason="Linear is required",
                ),
            ]
        )
        await session.commit()

        resumed = await main._satisfy_matching_connection_requirements(
            session,
            main.TenantContext("workspace-1", "user-1", "owner"),
            tool,
        )
        await session.commit()

        stored_run = await session.get(WorkflowRun, "run-1")
        requirement = await session.scalar(select(ConnectionRequirement))
        assert resumed == ["run-1"]
        assert stored_run.status == RunStatus.queued
        assert requirement.status == "satisfied"
        assert requirement.satisfied_by_tool_id == "tool-1"


async def test_completion_persists_reference_verifies_manifest_and_dispatches(monkeypatch, database):
    config = settings()
    async with database() as session:
        session.add(Workspace(id="workspace-1", name="Broker completion"))
        pack = BrokerCapabilityPack(
            id="pack-1",
            backend="pipedream",
            provider_slug="linear",
            display_name="Linear",
            version=1,
            status="released",
            definition=compile_action_manifest(app_definition(), actions(), config),
            definition_hash="test-hash",
            signature="test-signature",
            evidence={"registry_canary": {"passed": True}},
        )
        session.add(pack)
        await session.commit()

        client = SimpleNamespace(
            configured=True,
            verify_account=AsyncMock(
                return_value={
                    "ok": True,
                    "identity": {"id": "linear-user", "display_name": "Taylor"},
                    "authorized_scopes": ["read", "write"],
                }
            ),
        )
        monkeypatch.setattr(main, "settings", config)
        monkeypatch.setattr(main, "pipedream_client", lambda: client)
        monkeypatch.setattr(
            main,
            "released_pipedream_pack",
            AsyncMock(return_value=pack),
        )
        monkeypatch.setattr(main, "pipedream_pack_signature_valid", lambda item: item is pack)
        dispatch = AsyncMock()
        monkeypatch.setattr(main, "dispatch_pending", dispatch)

        result = await main.complete_connector_broker_connection(
            "linear",
            main.ConnectorBrokerComplete(account_id="apn_123"),
            context=main.TenantContext("workspace-1", "user-1", "owner"),
            session=session,
        )

        tool = await session.scalar(select(ToolConnection))
        manifest = await session.scalar(select(CapabilityManifest))
        assert result["connected"] is True
        assert result["authorized_scopes"] == ["read", "write"]
        assert tool.external_connection_id == "apn_123"
        assert tool.config["managed_by"] == "pipedream"
        assert tool.config["external_user_id"].startswith("aura_")
        assert CredentialVault().decrypt(tool.encrypted_credentials) == {}
        assert manifest.status == "verified"
        assert manifest.verification["backend"] == "pipedream"
        dispatch.assert_not_awaited()


async def test_completion_reuses_one_account_for_action_and_mcp_routes(monkeypatch, database):
    config = settings()
    async with database() as session:
        session.add(Workspace(id="workspace-1", name="Shared connector account"))
        action_pack = BrokerCapabilityPack(
            id="pack-action",
            backend="pipedream",
            provider_slug="notion",
            display_name="Notion",
            version=1,
            status="released",
            definition={
                **compile_action_manifest(app_definition(), actions(), config),
                "identity": {"app": "notion"},
            },
            definition_hash="action-hash",
            signature="action-signature",
        )
        mcp_pack = BrokerCapabilityPack(
            id="pack-mcp",
            backend="pipedream",
            provider_slug="notion-mcp",
            display_name="Notion (MCP)",
            version=1,
            status="released",
            definition={
                "schema_version": "1.0",
                "provider": "notion-mcp",
                "identity": {"app": "notion"},
                "connection_strategy": "mcp",
                "connection_setup": "Provider consent",
                "execution_strategy": "mcp",
                "capabilities": [
                    {
                        "name": "notion-mcp.search",
                        "transport": {
                            "type": "pipedream_mcp",
                            "app": "notion",
                            "tool_name": "search",
                        },
                    }
                ],
            },
            definition_hash="mcp-hash",
            signature="mcp-signature",
        )
        session.add_all([action_pack, mcp_pack])
        await session.commit()

        client = SimpleNamespace(
            configured=True,
            verify_account=AsyncMock(return_value={"ok": True, "identity": {"id": "user-1"}}),
        )
        monkeypatch.setattr(main, "settings", config)
        monkeypatch.setattr(main, "pipedream_client", lambda: client)
        monkeypatch.setattr(main, "released_pipedream_pack", AsyncMock(return_value=action_pack))
        monkeypatch.setattr(main, "pipedream_pack_signature_valid", lambda _item: True)
        monkeypatch.setattr(main, "dispatch_pending", AsyncMock())

        result = await main.complete_connector_broker_connection(
            "notion",
            main.ConnectorBrokerComplete(account_id="apn_shared123"),
            context=main.TenantContext("workspace-1", "user-1", "owner"),
            session=session,
        )

        tools = list(
            (
                await session.scalars(
                    select(ToolConnection).order_by(ToolConnection.slug)
                )
            ).all()
        )
        assert result["activated_routes"] == ["notion", "notion-mcp"]
        assert [tool.slug for tool in tools] == ["notion", "notion-mcp"]
        assert {tool.external_account_id for tool in tools} == {"apn_shared123"}
        assert sum(tool.external_connection_id == "apn_shared123" for tool in tools) == 1
        assert {tool.config["account_id"] for tool in tools} == {"apn_shared123"}
        assert {tool.config["canonical_provider"] for tool in tools} == {"notion"}
        client.verify_account.assert_awaited_once_with(
            main.opaque_external_user_id("workspace-1", "user-1", config),
            "notion",
            "apn_shared123",
        )


async def test_resume_after_connection_waits_for_every_compatible_account(monkeypatch, database):
    async with database() as session:
        session.add(Workspace(id="workspace-1", name="Connection checklist"))
        run = WorkflowRun(
            id="run-1",
            workspace_id="workspace-1",
            prompt="Read Linear and send Slack",
            status=RunStatus.waiting_for_action,
        )
        linear = ToolConnection(
            id="tool-linear",
            workspace_id="workspace-1",
            slug="linear",
            display_name="Linear",
            kind=ToolKind.oauth,
            allowed_operations=["linear.list"],
            enabled=True,
        )
        slack = ToolConnection(
            id="tool-slack",
            workspace_id="workspace-1",
            slug="slack",
            display_name="Slack",
            kind=ToolKind.oauth,
            allowed_operations=["slack.send"],
            enabled=True,
        )
        session.add_all(
            [
                run,
                linear,
                slack,
                CapabilityManifest(
                    workspace_id="workspace-1",
                    tool_id=linear.id,
                    provider_type="oauth",
                    status="verified",
                ),
                CapabilityManifest(
                    workspace_id="workspace-1",
                    tool_id=slack.id,
                    provider_type="oauth",
                    status="verified",
                ),
                ConnectionRequirement(
                    workspace_id="workspace-1",
                    run_id=run.id,
                    capability="linear.list",
                    provider_hint="linear",
                    reason="Linear is required",
                ),
                ConnectionRequirement(
                    workspace_id="workspace-1",
                    run_id=run.id,
                    capability="slack.send",
                    provider_hint="slack",
                    reason="Slack is required",
                ),
            ]
        )
        await session.commit()
        dispatch = AsyncMock()
        monkeypatch.setattr(main, "dispatch_pending", dispatch)
        context = main.TenantContext("workspace-1", "user-1", "owner")

        first = await main.resume_after_connection(
            run.id,
            main.ConnectionResume(connection_id=linear.id),
            context=context,
            session=session,
        )
        assert first["remaining"] == 1
        assert (await session.get(WorkflowRun, run.id)).status == RunStatus.waiting_for_action
        dispatch.assert_not_awaited()

        second = await main.resume_after_connection(
            run.id,
            main.ConnectionResume(connection_id=slack.id),
            context=context,
            session=session,
        )
        assert second["remaining"] == 0
        assert (await session.get(WorkflowRun, run.id)).status == RunStatus.queued
        dispatch.assert_awaited_once_with("workspace-1")


def test_google_workspace_connection_satisfies_bare_gmail_requirement():
    tool = ToolConnection(
        id="tool-google",
        workspace_id="workspace-1",
        slug="google",
        display_name="Google Workspace",
        kind=ToolKind.oauth,
        allowed_operations=["gmail.list", "gmail.send", "calendar.list"],
        enabled=True,
    )
    requirement = ConnectionRequirement(
        workspace_id="workspace-1",
        run_id="run-1",
        capability="gmail",
        provider_hint="gmail",
        reason="Gmail is required",
    )

    assert main._requirement_accepts_tool(requirement, tool) is True


def test_google_workspace_connection_satisfies_calendar_marketplace_requirement():
    tool = ToolConnection(
        id="tool-google", workspace_id="workspace-1", slug="google",
        display_name="Google Workspace", kind=ToolKind.oauth,
        allowed_operations=["calendar.create", "docs.create"], enabled=True,
    )
    requirement = ConnectionRequirement(
        workspace_id="workspace-1", run_id="run-1", capability="google-calendar",
        provider_hint="google-calendar", reason="Calendar is required",
    )
    assert main._requirement_accepts_tool(requirement, tool) is True


@pytest.mark.parametrize("instance,value", [("production", "login"), ("sandbox", "test")])
async def test_salesforce_overrides_use_the_connectors_option_and_project(instance, value):
    client = PipedreamClient(settings())
    vendor = "salesforce_rest_api"
    client.get_app = AsyncMock(return_value={
        "name_slug": vendor, "custom_fields_json": json.dumps([{
            "name": "login_type", "type": "options", "options": [
                {"label": "Sandbox instance", "value": "test"},
                {"label": "Production instance", "value": "login"},
            ],
        }]),
    })
    row = {"id": f"ao_{value}", "app": {"name_slug": vendor}, "owner_id": "proj_abc123",
           "name": f"AURA {vendor} {instance}", "cfmap": {"login_type": value}}
    page = {"data": [{**row, "id": "ao_parent", "owner_id": "o_parent"}]}
    client._request = AsyncMock(side_effect=[page, row])
    assert await client.salesforce_login_override(vendor, instance) == row["id"]
    assert client._request.await_args.kwargs["json"] == {
        "name": row["name"], "app": vendor, "cfmap": row["cfmap"],
    }
    # A parallel first connection won the unique-name race.
    client._request = AsyncMock(side_effect=[page, PipedreamConnectError("Conflict", status_code=409),
                                            {"data": [row]}])
    assert await client.salesforce_login_override(vendor, instance) == row["id"]
    client._request = AsyncMock(return_value={"data": [row]})
    assert await client.salesforce_login_override(vendor, instance) == row["id"]
    assert client._request.await_count == 1
    client.get_app.return_value["custom_fields_json"] = "[]"
    with pytest.raises(PipedreamConnectError):
        await client.salesforce_login_override(vendor, instance)

@pytest.mark.parametrize("field,expected", [
    ({"name": "is_sandbox", "type": "boolean"}, (False, True)),
    ({"name": "yourinstance", "type": "string",
      "description": "Use login for production and test for sandbox."}, ("login", "test")),
])
def test_salesforce_instance_alternate_forms(field, expected):
    app = {"custom_fields_json": [field]}
    assert [_salesforce_instance_field(app, env)[field["name"]]
            for env in ("production", "sandbox")] == list(expected)



@pytest.mark.parametrize("field,expected", [
    ({"name": "yourinstance", "type": "string", "description": "Use login for production and test for sandbox."},
     {"yourinstance": "acme.my"}),
    ({"name": "login_hostname", "type": "text", "description": "Company hostname, e.g. acme.my.salesforce.com"},
     {"login_hostname": "acme.my.salesforce.com"}),
])
async def test_company_sign_in_uses_a_project_owned_domain_preset(field, expected):
    client = PipedreamClient(settings())
    vendor, host = "salesforce_rest_api", "acme.my.salesforce.com"
    client.get_app = AsyncMock(return_value={"name_slug": vendor, "custom_fields_json": [field]})
    row = {"id": "ao_acme", "app": {"name_slug": vendor}, "owner_id": "proj_abc123",
           "name": f"AURA {vendor} {host}", "cfmap": expected}
    client._request = AsyncMock(side_effect=[{"data": []}, row])
    assert await client.salesforce_login_override(vendor, host) == "ao_acme"
    assert client._request.await_args.kwargs["json"]["cfmap"] == expected
    client.get_app.return_value["custom_fields_json"] = [{"type": "options", "name": "yourinstance",
        "options": [{"label": "Production instance", "value": "login"}, {"label": "Sandbox instance", "value": "test"}]}]
    with pytest.raises(PipedreamConnectError, match="does not offer company sign-in"):
        await client.salesforce_login_override(vendor, host)


@pytest.mark.parametrize("host", ["other.example", "acme.my.salesforce.com.evil.example",
                                  "acme.my.salesforce.com/path", "https://acme.my.salesforce.com"])
def test_company_login_configuration_requires_an_exact_salesforce_host(host):
    with pytest.raises(ValueError):
        settings(salesforce_workspace_domains={"workspace": host})


async def test_exact_search_probes_unadvertised_tools_before_enabling(database, monkeypatch):
    app = {**app_definition("keys"), "name_slug": "probe_app", "name": "Probe App",
           "has_actions": False, "action_count": 0}
    monkeypatch.setattr(engineer_module, "_last_tool_probe", {})
    monkeypatch.setattr(engineer_module, "_pending_pipedream_certifications", {})
    assert not queue_pipedream_certification(engineer_module.request_tool_probe(app, "probe"))
    probe = engineer_module.request_tool_probe(app, "Probe App")
    assert queue_pipedream_certification(probe)
    assert not queue_pipedream_certification(probe)
    assert not marketplace_entry(app, connectable=False)["connectable"]
    client = FakePipedream()
    client.list_apps = AsyncMock(return_value=[])
    client.list_actions = AsyncMock(return_value=[])
    client.list_mcp_tools = AsyncMock(return_value=[{
        "name": "list_items", "annotations": {"readOnlyHint": True},
        "inputSchema": {"type": "object"},
    }])
    async with database() as session:
        await engineer_pipedream_catalog(session, client=client, settings=settings())
        pack = await released_pack(session, "probe-app", settings())
        assert pack is not None
        assert pack.definition["execution_strategy"] == "mcp"
        assert not marketplace_entry(app, connectable=True)["connectable"]
        assert marketplace_entry(app, connectable=True, released_strategy="mcp")["connectable"]
    client.list_mcp_tools.assert_awaited_once_with("probe_app")
