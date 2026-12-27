"""Composio's native managed OAuth catalog, with signed, tenant-bound tool contracts.

Discovery and schema isolation are not live action tests. Consent is initiated
only on an explicit connection request; writes are never used as probes.
"""
from __future__ import annotations

import hashlib
import hmac
import json
import re
from datetime import UTC, datetime, timedelta
from urllib.parse import urlencode, urlsplit

from jsonschema import Draft202012Validator
from jsonschema.exceptions import SchemaError
from sqlalchemy import select, update

from . import composio_google
from .models import (
    BrokerCapabilityPack,
    CapabilityManifest,
    NativeOAuthAuthorization,
    ToolConnection,
    ToolKind,
)
from .pipedream_connect import (
    _canonical,
    _pack_signature_payload,
    canonical_provider_slug,
    pack_signature_valid,
)
from .security import CredentialVault

BACKEND = "composio_generic"
PREFIX = "composio-app-"
MAX_ACTIONS = 1000
# An arbitrary vendor action name is not proof of a harmless read. These are
# narrowly reviewed identity reads; every other unannotated action is governed.
IDENTITY_READS = {
    "GITHUB_GET_THE_AUTHENTICATED_USER", "SLACK_AUTH_TEST",
    "NOTION_GET_SELF", "NOTION_RETRIEVE_YOUR_TOKEN_S_BOT_USER",
}
RAW_ACTIONS = re.compile(r"(?:^|_)(?:PROXY_REQUEST|API_REQUEST|HTTP_REQUEST|EXECUTE_CODE|RUN_COMMAND|EXECUTE_COMMAND)(?:_|$)")


class ComposioUnsupported(ValueError):
    """No eligible Composio route, before creating an authorization link."""


class ComposioError(ValueError):
    """Safe, credential-free error from the generic connector."""


def marketplace_settings(settings):
    """Use a separately scoped project key without replacing the Google key."""
    key = getattr(settings, "composio_marketplace_api_key", None)
    if key and key.get_secret_value().strip():
        return settings.model_copy(update={"composio_api_key": key})
    return settings


async def request(settings, method, path, body=None, timeout=25):
    effective = marketplace_settings(settings)
    if body is None:
        return await composio_google.request(effective, method, path, timeout=timeout)
    return await composio_google.request(effective, method, path, body, timeout=timeout)


def enabled(settings):
    settings = marketplace_settings(settings)
    return bool(getattr(settings, "composio_api_key", None)
                and settings.composio_api_key.get_secret_value().strip()
                and getattr(settings, "composio_new_connections_enabled", False)
                and getattr(settings, "composio_callback_verification_enabled", False)
                and len(getattr(settings, "connector_release_signing_key", "")) >= 32)


def route_slug(toolkit):
    if not isinstance(toolkit, str) or not re.fullmatch(r"[a-z0-9][a-z0-9_-]{0,99}", toolkit):
        raise ComposioUnsupported("Invalid toolkit")
    return PREFIX + toolkit.replace("_", "-")


def eligible_toolkit(toolkit):
    if not isinstance(toolkit, dict):
        return False
    slug = toolkit.get("slug")
    if not isinstance(slug, str):
        return False
    known_google = {"google", "youtubedata"}
    for definition in (*composio_google.PROVIDERS.values(), *composio_google.EXTENDED.values()):
        known_google.update(re.sub(r"[^a-z0-9]", "", value.casefold()) for value in definition[:2])
    if any(re.sub(r"[^a-z0-9]", "", value.casefold()) in known_google
           for value in (slug, str(toolkit.get("name") or ""))):
        return False
    return (
        toolkit.get("type") == "native"
        and toolkit.get("access") in (None, "all", "public")
        and toolkit.get("is_local_toolkit") is not True
        and toolkit.get("no_auth") is not True
        and "oauth2" in [str(scheme).lower() for scheme in toolkit.get("composio_managed_auth_schemes") or []]
        and canonical_provider_slug(toolkit.get("name") or slug) != "reddit-ads"
        and bool(re.fullmatch(r"[a-z0-9][a-z0-9_-]{0,99}", slug))
    )


def offer(entry, settings):
    """A supported auth route may prepare a pack on demand, but has no verified actions yet."""
    if not enabled(settings) or not entry.get("composio_managed_oauth") or not entry.get("tool_count_hint"):
        return None
    vendor = entry.get("vendor_toolkit")
    return {
        **entry, "provider": route_slug(vendor), "connection_backend": "composio",
        "source": "composio_generic", "availability": "available",
        "connectable": True, "eligible_for_one_click": True, "requestable": False,
        "connection_strategy": "oauth", "auth_mode": "OAUTH2",
        "setup_hint": "Sign in with Composio · Actions prepared on demand",
        "capability_count": 0,
    }


def _schema(raw):
    """Normalize documented Composio JSON Schema or field-map responses."""
    if not isinstance(raw, dict):
        raise TypeError("Invalid tool schema")
    if "type" in raw or "properties" in raw or "anyOf" in raw:
        schema = json.loads(json.dumps(raw))
    else:
        if any(not isinstance(value, dict) for value in raw.values()):
            raise TypeError("Invalid field map")
        properties = {key: dict(value) for key, value in raw.items()}
        required = [key for key, value in properties.items() if value.get("required") is True]
        for value in properties.values():
            if isinstance(value.get("required"), bool):
                value.pop("required")
        schema = {"type": "object", "properties": properties, "required": required}
    # Reject references rather than invoking an external schema resolver.
    encoded = json.dumps(schema)
    if len(encoded) > 100_000:
        raise ValueError("Oversized tool schema")

    def validate_nodes(node, depth=0):
        if depth > 25:
            raise ValueError("Deep tool schema")
        if isinstance(node, dict):
            if any(key in node for key in ("$ref", "$dynamicRef", "$recursiveRef", "$schema", "$id")):
                raise ValueError("External or recursive schema reference")
            for value in node.values():
                validate_nodes(value, depth + 1)
        elif isinstance(node, list):
            for value in node:
                validate_nodes(value, depth + 1)

    validate_nodes(schema)
    Draft202012Validator.check_schema(schema)
    return schema


def compile_manifest(toolkit, actions):
    if not eligible_toolkit(toolkit):
        raise ComposioUnsupported("This toolkit does not offer eligible managed OAuth")
    vendor = toolkit["slug"]
    provider = route_slug(vendor)
    capabilities = {}
    for action in actions[:MAX_ACTIONS]:
        if not isinstance(action, dict) or action.get("is_deprecated") is True or action.get("no_auth") is True:
            continue
        slug = action.get("slug")
        version = action.get("version")
        if (
            not isinstance(slug, str) or not re.fullmatch(r"[A-Z0-9_]{1,160}", slug)
            or not slug.startswith(vendor.upper().replace("-", "_") + "_")
            or (action.get("toolkit") or {}).get("slug") != vendor
            or not isinstance(version, str) or not re.fullmatch(r"\d{8}_\d{2}", version)
            or RAW_ACTIONS.search(slug)
        ):
            continue
        try:
            inputs = _schema(action.get("input_parameters", {}))
            if inputs.get("type") != "object":
                continue
            inputs["additionalProperties"] = False
            outputs = _schema(action.get("output_parameters") or {})
            # Composio wraps the action output in "data"; empty output metadata
            # means only the envelope is verified, not a made-up response shape.
            data_schema = outputs if action.get("output_parameters") else {}
        except (ValueError, TypeError, SchemaError, RecursionError):
            continue
        annotation = action.get("annotations") or {}
        if not isinstance(annotation, dict):
            annotation = {}
        destructive = annotation.get("destructiveHint") is True or bool(
            re.search(r"(?:^|_)(?:DELETE|DESTROY|PURGE|REVOKE|REMOVE)(?:_|$)", slug)
        )
        read = not destructive and (slug in IDENTITY_READS or annotation.get("readOnlyHint") is True)
        scope = "destructive" if destructive else "read" if read else "write"
        operation = f"{canonical_provider_slug(toolkit.get('name') or vendor)}.composio-{scope}.{slug.lower()}"
        capabilities[operation] = {
            "name": operation,
            "description": str(action.get("description") or action.get("name") or slug)[:2000],
            "module_type": "search" if read else "action",
            "input_schema": inputs,
            "output_schema": {"type": "object", "required": ["data"], "properties": {"data": data_schema}},
            "permission_scope": scope, "requires_approval": not read,
            "transport": {"type": "composio_tool", "tool_slug": slug, "version": version, "toolkit": vendor},
            "metadata": {"connector_broker": {"backend": "composio", "provider": provider}},
        }
    if not capabilities:
        raise ComposioUnsupported("This app has no isolated, versioned actions")
    return {
        "schema_version": "1.0", "provider_type": BACKEND,
        "name": str(toolkit.get("name") or vendor)[:200],
        "identity": {"app": vendor, "canonical_provider": canonical_provider_slug(toolkit.get("name") or vendor)},
        "connection_strategy": "oauth", "execution_strategy": "tool",
        "delegation": {"allowed": False, "maximum_depth": 0},
        "capabilities": list(capabilities.values()),
    }


async def _pages(settings, endpoint, params, *, max_pages=5):
    cursor = None
    seen = set()
    for _ in range(max_pages):
        query = {**params, **({"cursor": cursor} if cursor else {})}
        page = await request(settings, "GET", endpoint + "?" + urlencode(query), timeout=8)
        items = page.get("items")
        if not isinstance(items, list):
            raise ComposioError("Provider directory returned an invalid response")
        for item in items:
            if isinstance(item, dict):
                yield item
        cursor = page.get("next_cursor")
        if not cursor:
            return
        if not isinstance(cursor, str) or cursor in seen:
            raise ComposioError("Provider directory pagination failed")
        seen.add(cursor)
    raise ComposioError("Provider directory exceeded the preparation limit")


async def released_pack(session, provider, settings):
    rows = (await session.scalars(select(BrokerCapabilityPack).where(
        BrokerCapabilityPack.backend == "composio",
        BrokerCapabilityPack.provider_slug == provider,
        BrokerCapabilityPack.status == "released",
    ).order_by(BrokerCapabilityPack.version.desc()))).all()
    return next((row for row in rows if pack_signature_valid(row, settings)), None)


async def toolkit_actions(settings, vendor):
    """Read up to the supported action bound, even when the provider uses small pages."""
    actions = []
    async for item in _pages(settings, "/tools", {
        "toolkit_slug": vendor, "include_deprecated": "false", "toolkit_versions": "latest", "limit": 250,
    }, max_pages=40):
        actions.append(item)
        if len(actions) >= MAX_ACTIONS:
            break
    return actions


async def prepare_pack(session, settings, vendor):
    provider = route_slug(vendor)
    previous = await released_pack(session, provider, settings)
    if previous:
        return previous
    toolkit = await request(settings, "GET", "/toolkits/" + vendor, timeout=8)
    if toolkit.get("slug") != vendor or not eligible_toolkit(toolkit):
        raise ComposioUnsupported("Composio managed sign-in is not available for this app")
    actions = await toolkit_actions(settings, vendor)
    definition = compile_manifest(toolkit, actions)
    digest = hashlib.sha256(_canonical(definition)).hexdigest()
    versions = (await session.scalars(select(BrokerCapabilityPack).where(
        BrokerCapabilityPack.backend == "composio", BrokerCapabilityPack.provider_slug == provider,
    ))).all()
    # Concurrent requests must not mutate existing releases. The unique version
    # constraint fails closed if another request wins the first preparation.
    for row in versions:
        if row.definition_hash == digest and row.status == "released" and pack_signature_valid(row, settings):
            return row
    for row in versions:
        if row.status == "released":
            row.status = "superseded"
    pack = BrokerCapabilityPack(
        backend="composio", provider_slug=provider, display_name=definition["name"],
        version=max((row.version for row in versions), default=0) + 1,
        status="released", definition=definition, definition_hash=digest,
        evidence={"isolation": {"passed": True, "checks": ["native_registry", "pinned_versions", "schemas", "approval_default"]},
                  "live_actions_tested": False},
        certified_at=datetime.now(UTC),
    )
    pack.signature = hmac.new(settings.connector_release_signing_key.encode(), _pack_signature_payload(pack), hashlib.sha256).hexdigest()
    session.add(pack)
    await session.flush()
    return pack


def descriptor(pack, entry):
    operations = [item["name"] for item in pack.definition["capabilities"]]
    return {**entry, "capabilities": operations, "capability_count": len(operations),
            "setup_hint": "Sign in with Composio · Versioned actions", "execution_backend": "composio_tool"}


async def catalog(session, settings, directory):
    offers = [item for entry in directory if (item := offer(entry, settings))]
    if not offers:
        return []
    packs = (await session.scalars(select(BrokerCapabilityPack).where(
        BrokerCapabilityPack.backend == "composio", BrokerCapabilityPack.status == "released",
    ).order_by(BrokerCapabilityPack.version.desc()))).all()
    by_provider = {}
    for pack in packs:
        if pack.provider_slug not in by_provider and pack_signature_valid(pack, settings):
            by_provider[pack.provider_slug] = pack
    return [descriptor(by_provider[item["provider"]], item) if item["provider"] in by_provider else item
            for item in offers]


async def auth_config(settings, vendor, pack):
    action_ids = {item["transport"]["tool_slug"] for item in pack.definition["capabilities"]}
    async for item in _pages(settings, "/auth_configs", {"toolkit_slug": vendor, "is_composio_managed": "true", "limit": 100}):
        restricted = item.get("restrict_to_following_tools") or []
        access = (item.get("tool_access_config") or {}).get("tools_available_for_execution") or []
        config_id = item.get("id")
        if (item.get("is_composio_managed") is True and item.get("status") == "ENABLED"
                and item.get("auth_scheme") == "OAUTH2" and (item.get("toolkit") or {}).get("slug") == vendor
                and isinstance(config_id, str) and re.fullmatch(r"ac_[A-Za-z0-9_-]{1,140}", config_id)
                and not any((item.get("proxy_config") or {}).values())
                and (not restricted or action_ids <= set(restricted))
                and (not access or action_ids <= set(access))):
            return config_id
    # Only a user-requested Connect creates a new managed config. Never alter an
    # existing config or its credentials/scopes. Provider may reject some apps.
    created = await request(settings, "POST", "/auth_configs", {
        "toolkit": {"slug": vendor},
        "auth_config": {"type": "use_composio_managed_auth", "restrict_to_following_tools": sorted(action_ids)},
    }, timeout=10)
    config = created.get("auth_config") or {}
    config_id = config.get("id")
    if ((created.get("toolkit") or {}).get("slug") != vendor or config.get("is_composio_managed") is not True
            or config.get("auth_scheme") != "OAUTH2" or not isinstance(config_id, str)
            or not re.fullmatch(r"ac_[A-Za-z0-9_-]{1,140}", config_id)):
        raise ComposioError("Composio did not prepare the requested auth configuration")
    return config_id


def _binding(account, provider, config_id, pack_hash):
    return hashlib.sha256(f"composio-generic:{account}:{provider}:{config_id}:{pack_hash}".encode()).hexdigest()


def _ref_signature(settings, ref):
    content = {key: value for key, value in ref.items() if key != "signature"}
    return hmac.new(settings.session_signing_key.encode(), _canonical(content), hashlib.sha256).hexdigest()


def stored_ref(settings, tool):
    try:
        ref = CredentialVault().decrypt(tool.encrypted_credentials)["composio_generic"]
        if (not hmac.compare_digest(str(ref["signature"]), _ref_signature(settings, ref))
                or tool.slug != ref["provider"] or tool.workspace_id != ref["workspace"]
                or tool.external_connection_id != "composio:" + composio_google.account_id(ref["account"])
                or tool.external_account_id != ref["account"]
                or tool.config.get("user") != ref["user"]
                or tool.config.get("capability_pack_hash") != ref["pack_hash"]
                or route_slug(ref["toolkit"]) != tool.slug):
            raise ValueError("Invalid reference")
    except (ValueError, KeyError, TypeError, AttributeError) as exc:
        raise ComposioError("The app connection requires authorization") from exc
    return ref


def validate_account(ref, account, *, require_active=True):
    config = account.get("auth_config") or {}
    if (account.get("id") != ref["account"] or account.get("user_id") != ref["user"]
            or config.get("id") != ref["config_id"] or config.get("is_disabled")
            or (account.get("toolkit") or {}).get("slug") != ref["toolkit"]
            or (require_active and (account.get("status") != "ACTIVE" or account.get("is_disabled")))):
        raise ComposioError("The application account did not match this authorization")


async def trusted_pack(session, settings, tool):
    ref = stored_ref(settings, tool)
    pack = await session.get(BrokerCapabilityPack, tool.config.get("capability_pack_id"))
    if (not pack or pack.backend != "composio" or pack.provider_slug != tool.slug
            or pack.status not in {"released", "superseded"} or pack.definition_hash != ref["pack_hash"]
            or (pack.definition.get("identity") or {}).get("app") != ref["toolkit"]
            or not pack_signature_valid(pack, settings)):
        raise ComposioError("The application action pack is no longer trusted")
    return ref, pack


async def verify_saved(session, settings, tool, *, probe=False):
    ref, pack = await trusted_pack(session, settings, tool)
    data = await request(settings, "GET", "/connected_accounts/" + ref["account"], timeout=8)
    validate_account(ref, data)
    result = {"ok": True, "source": "composio_account", "identity": {"id": ref["account"]},
              "authorization_verified": True, "live_actions_tested": False}
    if probe:
        result.update(await probe_identity(settings, ref, pack))
    return ref, pack, result


async def start(session, context, settings, provider, entry, tool=None):
    if not enabled(settings):
        raise ComposioUnsupported("Composio sign-in is unavailable")
    user = composio_google.user_id(settings, context.workspace_id, context.subject)
    if tool and tool.encrypted_credentials:
        ref, pack = await trusted_pack(session, settings, tool)
        if ref["user"] != user:
            raise ComposioError("Reconnect in the account that originally authorized the app")
        # Do not replace an existing account with a different provider identity.
        data = await request(settings, "GET", "/connected_accounts/" + ref["account"], timeout=8)
        validate_account(ref, data, require_active=False)
        if data.get("status") == "ACTIVE" and not data.get("is_disabled"):
            return {"backend": "composio", "provider": provider, "already_connected": True, "connection_id": tool.id}
        raise ComposioError("Disconnect the expired app account explicitly before connecting it again")
    if tool and (tool.config or {}).get("managed_by") != BACKEND:
        raise ComposioError("This account uses a different connection provider")
    if not entry or route_slug(entry["vendor_toolkit"]) != provider:
        raise ComposioUnsupported("Composio does not support this app")
    pack = await prepare_pack(session, settings, entry["vendor_toolkit"])
    try:
        config_id = await auth_config(settings, entry["vendor_toolkit"], pack)
    except composio_google.GoogleUnavailable:
        raise
    except composio_google.GoogleConnectionError as exc:
        # No authorization link has been minted. The marketplace may offer a
        # lower-priority route for this app, never for a pinned workflow.
        raise ComposioUnsupported("Composio could not configure managed sign-in") from exc
    result = await request(settings, "POST", "/connected_accounts/link", {
        "auth_config_id": config_id, "user_id": user,
    }, timeout=8)
    url = result.get("redirect_url") or ""
    parsed = urlsplit(url)
    if parsed.scheme != "https" or parsed.netloc != "connect.composio.dev" or not parsed.path.startswith("/link/"):
        raise ComposioError("Composio did not return a recognized authorization link")
    account = composio_google.account_id(result.get("connected_account_id"))
    await session.execute(update(NativeOAuthAuthorization).where(
        NativeOAuthAuthorization.workspace_id == context.workspace_id,
        NativeOAuthAuthorization.subject == context.subject,
        NativeOAuthAuthorization.provider == provider,
        NativeOAuthAuthorization.consumed.is_(False),
    ).values(consumed=True))
    session.add(NativeOAuthAuthorization(
        id=_binding(account, provider, config_id, pack.definition_hash),
        workspace_id=context.workspace_id, subject=context.subject, provider=provider,
        expires_at=datetime.now(UTC) + timedelta(minutes=10), consumed=False,
    ))
    await session.commit()
    return {"backend": "composio", "provider": provider, "authorization_url": url}


async def finish_pending(session, settings, context, pending, account, vendor):
    if not enabled(settings):
        raise ComposioError("Composio sign-in is unavailable")
    provider = route_slug(vendor)
    if not any(grant.provider == provider for grant in pending):
        raise ComposioError("No pending authorization for this app")
    pack = await released_pack(session, provider, settings)
    if not pack or (pack.definition.get("identity") or {}).get("app") != vendor:
        raise ComposioError("The requested app action pack is unavailable")
    user = composio_google.user_id(settings, context.workspace_id, context.subject)
    data = await request(settings, "GET", "/connected_accounts/" + account, timeout=8)
    config_id = (data.get("auth_config") or {}).get("id")
    grant = next((grant for grant in pending if grant.provider == provider and grant.id == _binding(
        account, provider, config_id, pack.definition_hash)), None)
    if not grant:
        raise ComposioError("The app authorization did not match the pending connection")
    ref = {"provider": provider, "workspace": context.workspace_id, "account": account,
           "user": user, "toolkit": vendor, "config_id": config_id, "pack_hash": pack.definition_hash}
    validate_account(ref, data)
    ref["signature"] = _ref_signature(settings, ref)
    tool = await session.scalar(select(ToolConnection).where(
        ToolConnection.workspace_id == context.workspace_id, ToolConnection.slug == provider,
    ).with_for_update())
    if tool and ((tool.config or {}).get("managed_by") != BACKEND
                 or (tool.encrypted_credentials and tool.external_account_id != account)):
        raise ComposioError("The existing application account was kept")
    if not tool:
        tool = ToolConnection(workspace_id=context.workspace_id, slug=provider, display_name=pack.display_name,
                              kind=ToolKind.oauth)
        session.add(tool)
    tool.config = {"managed_by": BACKEND, "user": user, "canonical_provider": pack.definition["identity"]["canonical_provider"],
                   "capability_pack_id": pack.id, "capability_pack_hash": pack.definition_hash}
    tool.encrypted_credentials = CredentialVault().encrypt({"composio_generic": ref})
    tool.external_connection_id = "composio:" + account
    tool.external_account_id = account
    tool.allowed_operations = [item["name"] for item in pack.definition["capabilities"]]
    tool.enabled = True
    tool.updated_at = datetime.now(UTC)
    grant.consumed = True
    await session.flush()
    manifest = await session.scalar(select(CapabilityManifest).where(CapabilityManifest.tool_id == tool.id))
    if not manifest:
        manifest = CapabilityManifest(workspace_id=context.workspace_id, tool_id=tool.id, provider_type=BACKEND)
        session.add(manifest)
    manifest.manifest = pack.definition
    manifest.status = "verified"
    manifest.verification = {"ok": True, "source": "composio_account", "identity": {"id": account},
                             "authorization_verified": True, **(await probe_identity(settings, ref, pack))}
    manifest.verified_at = datetime.now(UTC)
    await session.flush()
    return tool, context.subject


async def execute(settings, ref, capability, arguments):
    transport = capability.get("transport") or {}
    slug = transport.get("tool_slug")
    version = transport.get("version")
    if (transport.get("type") != "composio_tool" or transport.get("toolkit") != ref["toolkit"]
            or not isinstance(slug, str) or not re.fullmatch(r"[A-Z0-9_]{1,160}", slug)
            or not isinstance(version, str) or not re.fullmatch(r"\d{8}_\d{2}", version)):
        raise ComposioError("The requested action is not a trusted app operation")
    if not Draft202012Validator(capability["input_schema"]).is_valid(arguments):
        raise ComposioError("The app action inputs are invalid")
    response = await request(settings, "POST", "/tools/execute/" + slug, {
        "connected_account_id": composio_google.account_id(ref["account"]),
        "user_id": ref["user"], "version": version, "arguments": arguments,
    }, timeout=30)
    if response.get("successful") is not True or "data" not in response:
        raise ComposioError("The app did not confirm successful execution")
    result = {"data": response["data"]}
    if not Draft202012Validator(capability["output_schema"]).is_valid(result):
        raise ComposioError("The app response did not match its action contract")
    return result


async def probe_identity(settings, ref, pack):
    # Never exercise a guessed read or a write on a customer account. The
    # provider account is still verified separately even when no probe exists.
    for capability in pack.definition["capabilities"]:
        if (capability["transport"]["tool_slug"] in IDENTITY_READS
                and capability["permission_scope"] == "read"
                and Draft202012Validator(capability["input_schema"]).is_valid({})):
            try:
                await execute(settings, ref, capability, {})
            except (ComposioError, composio_google.GoogleConnectionError):
                return {"live_actions_tested": False, "identity_probe": "failed"}
            return {"live_actions_tested": True, "identity_probe": "passed"}
    return {"live_actions_tested": False, "identity_probe": "not_available"}


async def disconnect(session, settings, tool):
    if tool.encrypted_credentials:
        ref = stored_ref(settings, tool)
        await request(settings, "DELETE", "/connected_accounts/" + ref["account"], timeout=8)
    await session.execute(update(NativeOAuthAuthorization).where(
        NativeOAuthAuthorization.workspace_id == tool.workspace_id,
        NativeOAuthAuthorization.provider == tool.slug,
    ).values(consumed=True))
    tool.enabled = False
    tool.encrypted_credentials = None
    tool.external_connection_id = None
    tool.external_account_id = None
    manifest = await session.scalar(select(CapabilityManifest).where(CapabilityManifest.tool_id == tool.id))
    if manifest:
        manifest.status = "revoked"
        manifest.verification = {"ok": False}
