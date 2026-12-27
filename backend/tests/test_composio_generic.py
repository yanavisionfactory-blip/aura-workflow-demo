from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from pydantic import SecretStr

from app import composio_generic as cg


def toolkit(slug="github", name="GitHub"):
    return {"slug": slug, "name": name, "type": "native", "access": "all",
            "composio_managed_auth_schemes": ["oauth2"]}


def action(slug, **overrides):
    return {"slug": slug, "toolkit": {"slug": "github"}, "version": "20251201_00",
            "input_parameters": {"type": "object", "properties": {}},
            "output_parameters": {"type": "object", "properties": {"id": {"type": "string"}},
                                  "required": ["id"]}, **overrides}


def settings():
    return SimpleNamespace(composio_api_key=SecretStr("fixture"), composio_new_connections_enabled=True,
                           composio_callback_verification_enabled=True, connector_release_signing_key="x" * 40,
                           session_signing_key="y" * 40)


def manifest(*actions):
    return cg.compile_manifest(toolkit(), list(actions))


def reference():
    return {"account": "ca_fixture", "toolkit": "github", "provider": "composio-app-github",
            "user": "workspace-user", "config_id": "ac_fixture"}


def account():
    return {"id": "ca_fixture", "user_id": "workspace-user", "status": "ACTIVE",
            "toolkit": {"slug": "github"}, "auth_config": {"id": "ac_fixture"}}


def test_catalog_never_claims_untested_actions():
    entry = {"vendor_toolkit": "github", "composio_managed_oauth": True, "tool_count_hint": 12}
    offer = cg.offer(entry, settings())
    assert offer["provider"] == "composio-app-github"
    assert offer["capability_count"] == 0
    assert offer["eligible_for_one_click"] is True
    assert cg.offer({**entry, "composio_managed_oauth": False}, settings()) is None
    assert not cg.eligible_toolkit(toolkit("google_search_console", "Google Search Console"))
    assert not cg.eligible_toolkit(toolkit("youtube", "YouTube"))
    assert not cg.eligible_toolkit({**toolkit(), "type": "custom"})
    assert not cg.eligible_toolkit({**toolkit(), "composio_managed_auth_schemes": ["api_key"]})


def test_schema_version_isolation_and_conservative_approval():
    pack = manifest(action("GITHUB_GET_THE_AUTHENTICATED_USER"), action("GITHUB_LIST_REPOS"),
                    action("GITHUB_DELETE_REPO"), action("GITHUB_READ", annotations={"readOnlyHint": True}),
                    action("GITHUB_API_REQUEST"), action("GITHUB_RAW", version="latest"),
                    action("SLACK_READ"), action("GITHUB_WRONG", toolkit={"slug": "slack"}),
                    action("GITHUB_REF", input_parameters={"type": "object", "properties": {"x": {"$ref": "https://invalid.test"}}}))
    caps = {item["transport"]["tool_slug"]: item for item in pack["capabilities"]}
    assert set(caps) == {"GITHUB_GET_THE_AUTHENTICATED_USER", "GITHUB_LIST_REPOS", "GITHUB_DELETE_REPO", "GITHUB_READ"}
    assert caps["GITHUB_GET_THE_AUTHENTICATED_USER"]["permission_scope"] == "read"
    assert caps["GITHUB_LIST_REPOS"]["requires_approval"] is True
    assert caps["GITHUB_DELETE_REPO"]["permission_scope"] == "destructive"
    assert caps["GITHUB_READ"]["requires_approval"] is False
    assert caps["GITHUB_LIST_REPOS"]["input_schema"]["additionalProperties"] is False
    with pytest.raises(cg.ComposioUnsupported):
        manifest(action("GITHUB_API_REQUEST"))


@pytest.mark.parametrize("patch", [
    {"id": "ca_wrong"}, {"user_id": "wrong"}, {"status": "EXPIRED"},
    {"toolkit": {"slug": "slack"}}, {"auth_config": {"id": "ac_wrong"}},
    {"is_disabled": True},
])
def test_account_binding_rejects_mismatch(patch):
    cg.validate_account(reference(), account())
    with pytest.raises(cg.ComposioError):
        cg.validate_account(reference(), {**account(), **patch})


@pytest.mark.asyncio
async def test_execute_pinned_contract_and_rejects_bad_arguments(monkeypatch):
    request = AsyncMock(return_value={"successful": True, "data": {"id": "fixture"}})
    monkeypatch.setattr(cg.composio_google, "request", request)
    cap = manifest(action("GITHUB_GET_THE_AUTHENTICATED_USER"))["capabilities"][0]
    cfg = settings()
    assert await cg.execute(cfg, reference(), cap, {}) == {"data": {"id": "fixture"}}
    request.assert_awaited_once_with(cfg, "POST", "/tools/execute/GITHUB_GET_THE_AUTHENTICATED_USER",
                                     {"connected_account_id": "ca_fixture", "user_id": "workspace-user",
                                      "version": "20251201_00", "arguments": {}}, timeout=30)
    with pytest.raises(cg.ComposioError):
        await cg.execute(cfg, reference(), cap, {"unexpected": True})
    with pytest.raises(cg.ComposioError):
        await cg.execute(cfg, {**reference(), "toolkit": "slack"}, cap, {})
    assert request.await_count == 1
    for invalid in ({"successful": False, "data": {"id": "x"}}, {"successful": True, "data": {"id": 7}}):
        request.return_value = invalid
        with pytest.raises(cg.ComposioError):
            await cg.execute(cfg, reference(), cap, {})


@pytest.mark.asyncio
async def test_probe_never_runs_unknown_actions(monkeypatch):
    execute = AsyncMock(return_value={"data": {"id": "fixture"}})
    monkeypatch.setattr(cg, "execute", execute)
    pack = SimpleNamespace(definition=manifest(action("GITHUB_LIST_REPOS"), action("GITHUB_DELETE_REPO")))
    assert (await cg.probe_identity(settings(), reference(), pack))["live_actions_tested"] is False
    execute.assert_not_awaited()
    pack.definition = manifest(action("GITHUB_LIST_REPOS"), action("GITHUB_GET_THE_AUTHENTICATED_USER"))
    assert (await cg.probe_identity(settings(), reference(), pack))["identity_probe"] == "passed"
    assert execute.await_args.args[2]["transport"]["tool_slug"] == "GITHUB_GET_THE_AUTHENTICATED_USER"


@pytest.mark.asyncio
async def test_reuse_managed_auth_without_modifying_it(monkeypatch):
    request = AsyncMock(return_value={"items": [{"id": "ac_fixture", "toolkit": {"slug": "github"},
                 "status": "ENABLED", "is_composio_managed": True, "auth_scheme": "OAUTH2"}]})
    monkeypatch.setattr(cg.composio_google, "request", request)
    pack = SimpleNamespace(definition=manifest(action("GITHUB_GET_THE_AUTHENTICATED_USER")))
    assert await cg.auth_config(settings(), "github", pack) == "ac_fixture"
    assert request.await_count == 1
    assert request.await_args.args[1] == "GET"


@pytest.mark.asyncio
async def test_separate_marketplace_credential_preserves_google_key(monkeypatch):
    cfg = settings()
    cfg.composio_marketplace_api_key = SecretStr("marketplace-fixture")
    scoped = SimpleNamespace(**{**vars(cfg), "composio_api_key": cfg.composio_marketplace_api_key})
    cfg.model_copy = lambda *, update: scoped
    request = AsyncMock(return_value={"items": []})
    monkeypatch.setattr(cg.composio_google, "request", request)
    await cg.request(cfg, "GET", "/toolkits", timeout=8)
    request.assert_awaited_once_with(scoped, "GET", "/toolkits", timeout=8)
    assert cfg.composio_api_key.get_secret_value() == "fixture"
    assert cg.marketplace_settings(settings()).composio_api_key.get_secret_value() == "fixture"


@pytest.mark.asyncio
async def test_large_toolkit_uses_more_than_five_pages(monkeypatch):
    pages = [{"items": [action(f"GITHUB_ACTION_{i}")], "next_cursor": str(i + 1)}
             for i in range(6)]
    pages.append({"items": [action("GITHUB_GET_THE_AUTHENTICATED_USER")]})
    request = AsyncMock(side_effect=pages)
    monkeypatch.setattr(cg, "request", request)
    items = await cg.toolkit_actions(settings(), "github")
    assert len(items) == 7
    assert items[-1]["slug"] == "GITHUB_GET_THE_AUTHENTICATED_USER"
    assert request.await_count == 7


@pytest.mark.asyncio
async def test_large_toolkit_stops_at_explicit_action_bound(monkeypatch):
    monkeypatch.setattr(cg, "MAX_ACTIONS", 3)
    request = AsyncMock(side_effect=[
        {"items": [action("GITHUB_A"), action("GITHUB_B")], "next_cursor": "one"},
        {"items": [action("GITHUB_C"), action("GITHUB_D")], "next_cursor": "two"},
    ])
    monkeypatch.setattr(cg, "request", request)
    assert [item["slug"] for item in await cg.toolkit_actions(settings(), "github")] == [
        "GITHUB_A", "GITHUB_B", "GITHUB_C",
    ]
    assert request.await_count == 2
