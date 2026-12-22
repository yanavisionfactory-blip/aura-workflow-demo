"""Project-scoped Composio transport for AURA's Google operations."""
import asyncio
import base64
import hashlib
import hmac
import re
from datetime import UTC, datetime, timedelta
from urllib.parse import urlencode, urlsplit

import httpx
import jwt
from sqlalchemy import select, update

from .config import get_settings
from .db import set_tenant_context
from .models import (
    CapabilityManifest,
    NativeOAuthAuthorization,
    TenantMembership,
    ToolConnection,
    ToolKind,
    Workspace,
)
from .security import CredentialVault, create_oauth_state, decode_oauth_state

ROOT = "https://backend.composio.dev/api/v3.1"
WORKSPACE = "google-composio"
ADS = "google-ads-composio"
PROVIDERS = {
    WORKSPACE: ("googlesuper", "Google Workspace (Composio)", "composio_google_auth_config",
                "Gmail, Drive, Docs, Sheets, Calendar, Slides and read-only Google Analytics"),
    ADS: ("googleads", "Google Ads (Composio)", "composio_ads_auth_config",
          "List accessible accounts and read campaign performance"),
}
# Public app slugs stay stable across transports. Never list the internal grants.
APPS = {
    "gmail": ("Gmail", "gmail"),
    "google-drive": ("Google Drive", "drive"),
    "google-docs": ("Google Docs", "docs"),
    "google-sheets": ("Google Sheets", "sheets"),
    "google-calendar": ("Google Calendar", "calendar"),
    "google-slides": ("Google Slides", "slides"),
    "google-analytics": ("Google Analytics", "analytics"),
    "google-ads": ("Google Ads", "google-ads-composio"),
}


def route(slug):
    if slug not in APPS:
        return slug
    return ADS if slug == "google-ads" else WORKSPACE


def app_manifest(slug):
    from .native_connectors import native_manifest
    manifest = native_manifest(route(slug))
    if slug in APPS:
        name, prefix = APPS[slug]
        manifest.update(name=name, identity={"provider": slug}, description=name)
        manifest["capabilities"] = [item for item in manifest["capabilities"]
                                    if item["name"].startswith(prefix + ".")]
    return manifest


def catalog(settings):
    items = []
    for slug, (name, _) in APPS.items():
        if not configured(settings, slug):
            continue
        operations = [x["name"] for x in app_manifest(slug)["capabilities"]]
        if operations:
            items.append({"provider": slug, "display_name": name, "source": "native", "managed": True,
                              "capability_count": len(operations), "capabilities": operations,
                              "connection_backend": "composio", "connection_strategy": "oauth",
                              "preferred_connection": True, "auth_mode": "OAUTH2", "setup_hint": "Sign in with Google",
                              "availability": "available", "connectable": True, "eligible_for_one_click": True})
    return items


HOSTS = {
    "www.googleapis.com", "gmail.googleapis.com", "openidconnect.googleapis.com",
    "docs.googleapis.com", "sheets.googleapis.com", "slides.googleapis.com",
    "analyticsadmin.googleapis.com", "analyticsdata.googleapis.com",
}


class GoogleConnectionError(ValueError):
    pass


class TemporaryFailure(GoogleConnectionError):
    """Transient upstream errors do not mean the user must consent again."""


class LinkUnavailable(GoogleConnectionError):
    """No consent URL was returned by the broker."""


def configured(settings, provider):
    provider = route(provider)
    return bool(getattr(settings, "composio_api_key", None) and settings.composio_api_key.get_secret_value().strip()
                and getattr(settings, PROVIDERS[provider][2]).strip())


def user_id(settings, workspace_id, subject):
    return "aura_" + hmac.new(settings.session_signing_key.encode(),
        f"composio:{workspace_id}:{subject}".encode(), hashlib.sha256).hexdigest()


def account_id(value):
    if not isinstance(value, str) or not re.fullmatch(r"ca_[A-Za-z0-9_-]{1,140}", value):
        raise GoogleConnectionError("Invalid Google connection reference.")
    return value


async def request(settings, method, path, body=None, timeout=25):
    key = settings.composio_api_key.get_secret_value().strip()
    if not key:
        raise GoogleConnectionError("Google sign-in is not configured.")
    try:
        async with httpx.AsyncClient(timeout=timeout, follow_redirects=False) as client:
            response = await client.request(method, ROOT + path, headers={"x-api-key": key},
                                            **({"json": body} if body is not None else {}))
            response.raise_for_status()
            if method == "DELETE":
                return {}
            result = response.json()
            if not isinstance(result, dict):
                raise TypeError
            return result
    except (httpx.ConnectError, httpx.ConnectTimeout, httpx.HTTPStatusError) as exc:
        if path == "/connected_accounts/link" and (
            not isinstance(exc, httpx.HTTPStatusError) or exc.response.status_code in {400, 401, 403, 404, 429}
        ):
            raise LinkUnavailable("Google sign-in is temporarily unavailable.") from None
        if not isinstance(exc, httpx.HTTPStatusError) or exc.response.status_code == 429 or exc.response.status_code >= 500:
            raise TemporaryFailure("Google is temporarily unavailable.") from None
        raise GoogleConnectionError("Google could not complete the request.") from None
    except httpx.TransportError:
        raise TemporaryFailure("Google is temporarily unavailable.") from None
    except (httpx.HTTPError, ValueError, TypeError):
        raise GoogleConnectionError("Google could not complete the request.") from None


def binding(state, account):
    return hashlib.sha256(f"{state}:{account_id(account)}".encode()).hexdigest()


async def start(session, context, provider, settings, tool=None):
    if not configured(settings, provider):
        raise GoogleConnectionError("Google sign-in is not configured.")
    if (not tool and provider not in APPS) or (tool and (tool.config or {}).get("managed_by") != "composio"):
        raise GoogleConnectionError("Only existing Google connections can reconnect here.")
    if tool and tool.enabled and (tool.config or {}).get("user") != user_id(settings, context.workspace_id, context.subject):
        raise GoogleConnectionError("Ask the connected account owner to reconnect this app.")
    state = create_oauth_state(context.workspace_id, provider, context.subject)
    callback = settings.public_url.rstrip("/") + "/v1/composio/google/callback?" + urlencode({"s": state})
    result = await request(settings, "POST", "/connected_accounts/link", {
        "auth_config_id": getattr(settings, PROVIDERS[route(provider)][2]),
        "user_id": user_id(settings, context.workspace_id, context.subject),
        "callback_url": callback,
    })
    url = result.get("redirect_url") or ""
    parsed = urlsplit(url)
    if (parsed.scheme != "https" or parsed.netloc != "connect.composio.dev"
            or not parsed.path.startswith("/link/") or not parsed.path[6:].strip("/")):
        raise GoogleConnectionError("The Google authorization link could not be verified.")
    grant_id = binding(state, result.get("connected_account_id"))
    await session.execute(update(NativeOAuthAuthorization).where(
        NativeOAuthAuthorization.workspace_id == context.workspace_id,
        NativeOAuthAuthorization.subject == context.subject,
        NativeOAuthAuthorization.provider == provider,
        NativeOAuthAuthorization.consumed.is_(False),
    ).values(consumed=True))
    session.add(NativeOAuthAuthorization(
        id=grant_id, workspace_id=context.workspace_id, subject=context.subject,
        provider=provider, expires_at=datetime.now(UTC) + timedelta(minutes=10), consumed=False,
    ))
    await session.commit()
    return {"backend": "composio", "provider": provider, "authorization_url": url,
            "previous_updated_at": tool.updated_at.isoformat() if tool and tool.updated_at else None}


def validate_account(settings, ref, data):
    slug = ref["provider"]
    toolkit, _, attr, _ = PROVIDERS[slug]
    config = data.get("auth_config") or {}
    if (data.get("id") != account_id(ref["account"]) or not ref.get("user")
            or data.get("user_id") != ref["user"] or config.get("id") != getattr(settings, attr)
            or config.get("is_disabled") or data.get("is_disabled")
            or (data.get("toolkit") or {}).get("slug") != toolkit or data.get("status") != "ACTIVE"):
        raise GoogleConnectionError("The Google account did not match this authorization.")


async def proxy(ref, method, url, *, timeout=35, text=False, **kwargs):
    parsed = urlsplit(url)
    if (ref.get("provider") != WORKSPACE or parsed.scheme != "https" or parsed.netloc not in HOSTS
            or method not in {"GET", "POST"} or parsed.fragment):
        raise GoogleConnectionError("Unsupported Google operation.")
    params = kwargs.get("params")
    if params:
        url += ("&" if parsed.query else "?") + str(httpx.QueryParams(params))
    payload = {"connected_account_id": account_id(ref.get("account")), "method": method, "endpoint": url}
    if "json" in kwargs:
        payload["body"] = kwargs["json"]
    if "content" in kwargs:
        payload["binary_body"] = {"base64": base64.b64encode(kwargs["content"]).decode(),
                                  "content_type": kwargs["headers"]["Content-Type"]}
    result = await request(get_settings(), "POST", "/tools/execute/proxy", payload, timeout)
    status = result.get("status")
    if not isinstance(status, int) or not 200 <= status < 300:
        if isinstance(status, int) and (status == 429 or status >= 500):
            raise TemporaryFailure("Google is temporarily unavailable.")
        if status in {403, 404}:
            # Existing Docs and Drive read handlers use these codes for fallback.
            response = httpx.Response(status, json={}, request=httpx.Request(method, "https://www.googleapis.com"))
            response.raise_for_status()
        raise GoogleConnectionError("Google did not authorize or complete this operation.")
    data = result.get("data")
    if status == 204:
        return {"status_code": 204}
    if text and isinstance(data, str) and len(data.encode()) <= 10_000_000:
        return data
    if not text and isinstance(data, dict) and "error" not in data:
        return data
    raise GoogleConnectionError("Google returned an unexpected response.")


async def ads_tool(ref, operation, args):
    if ref.get("provider") != ADS or not ref.get("user"):
        raise GoogleConnectionError("Select a Google Ads account.")
    if operation == "google-ads-composio.accounts.list":
        action, arguments = "GOOGLEADS_LIST_ACCESSIBLE_CUSTOMERS", {}
    elif operation == "google-ads-composio.campaigns.list":
        action = "GOOGLEADS_SEARCH_GAQL"
        arguments = {"customer_id": args["customer_id"],
                     "query": "SELECT campaign.id, campaign.name, campaign.status, metrics.clicks, "
                              "metrics.impressions, metrics.cost_micros FROM campaign "
                              "WHERE segments.date DURING LAST_30_DAYS LIMIT 100"}
        if args.get("login_customer_id"):
            arguments["login_customer_id"] = args["login_customer_id"]
    else:
        raise GoogleConnectionError("Unsupported Google Ads operation.")
    result = await request(get_settings(), "POST", "/tools/execute/" + action, {
        "connected_account_id": account_id(ref["account"]), "user_id": ref["user"],
        "arguments": arguments, "version": "20261211_00",
    })
    if result.get("successful") is not True or result.get("error") or not isinstance(result.get("data"), dict):
        raise GoogleConnectionError("Check Google Ads authorization and customer access.")
    return result["data"]


async def extra_operation(ref, operation, args):
    if operation.startswith("google-ads-composio."):
        return await ads_tool(ref, operation, args)
    if operation == "slides.presentation.get":
        pid = args["presentation_id"]
        if not re.fullmatch(r"[a-zA-Z0-9_-]+", pid):
            raise GoogleConnectionError("Invalid presentation ID.")
        return await proxy(ref, "GET", "https://slides.googleapis.com/v1/presentations/" + pid)
    if operation == "analytics.properties.list":
        return await proxy(ref, "GET", "https://analyticsadmin.googleapis.com/v1beta/accountSummaries",
                           params={"pageSize": 100})
    if operation == "analytics.traffic.report":
        pid = args["property_id"]
        if not re.fullmatch(r"[0-9]+", pid):
            raise GoogleConnectionError("Invalid Analytics property ID.")
        return await proxy(ref, "POST", f"https://analyticsdata.googleapis.com/v1beta/properties/{pid}:runReport",
                           json={"dateRanges": [{"startDate": "30daysAgo", "endDate": "yesterday"}],
                                 "dimensions": [{"name": "date"}],
                                 "metrics": [{"name": "sessions"}, {"name": "activeUsers"}]})
    raise GoogleConnectionError("Unsupported Google operation.")


def sign_reference(settings, ref):
    payload = "\n".join([ref["provider"], ref["account"], ref["user"]])
    if "app" in ref:
        payload += "\n" + ref["app"]
    return hmac.new(settings.session_signing_key.encode(), ("google-ref:" + payload).encode(),
                    hashlib.sha256).hexdigest()


def trusted_ref(credentials):
    ref = credentials.get("composio_google")
    if not isinstance(ref, dict) or ref.get("provider") not in PROVIDERS:
        raise GoogleConnectionError("This Google connection needs authorization.")
    if "app" in ref and (ref["app"] not in APPS or route(ref["app"]) != ref["provider"]):
        raise GoogleConnectionError("Google app mismatch.")
    if not hmac.compare_digest(str(ref.get("signature") or ""), sign_reference(get_settings(), ref)):
        raise GoogleConnectionError("Unverified Google connection.")
    return ref


async def service_checks(ref, only=None):
    # Non-mutating probes only. Never return file IDs, subject lines, or events.
    async def probe(label, url, params, mime=None):
        if only and label != only:
            return label, "skipped"
        try:
            result = await proxy(ref, "GET", url, params=params, timeout=10)
            if mime:
                files = result.get("files") or []
                if not files:
                    return label, "no_sample_file"
                key = files[0].get("id", "")
                if not re.fullmatch(r"[a-zA-Z0-9_-]+", key):
                    return label, "unverified"
                await proxy(ref, "GET", mime[0] + key, params={"fields": mime[1]}, timeout=10)
            elif label == "analytics" and not result.get("accountSummaries"):
                return label, "no_visible_properties"
            return label, "verified"
        except TemporaryFailure:
            if only:
                raise
            return label, "unverified"
        except (ValueError, httpx.HTTPError):
            return label, "unverified"

    drive = "https://www.googleapis.com/drive/v3/files"
    jobs = [
        probe("gmail", "https://gmail.googleapis.com/gmail/v1/users/me/profile", {"fields": "messagesTotal"}),
        probe("calendar", "https://www.googleapis.com/calendar/v3/calendars/primary", {"fields": "id"}),
        probe("drive", drive, {"pageSize": 1, "fields": "files(id)"}),
        probe("analytics", "https://analyticsadmin.googleapis.com/v1beta/accountSummaries", {"pageSize": 1}),
    ]
    for label, kind, base, field in [
        ("docs", "document", "https://docs.googleapis.com/v1/documents/", "documentId"),
        ("sheets", "spreadsheet", "https://sheets.googleapis.com/v4/spreadsheets/", "spreadsheetId"),
        ("slides", "presentation", "https://slides.googleapis.com/v1/presentations/", "presentationId"),
    ]:
        jobs.append(probe(label, drive, {"q": f"trashed=false and mimeType='application/vnd.google-apps.{kind}'",
                                         "fields": "files(id)", "pageSize": 1}, (base, field)))
    return dict(await asyncio.gather(*jobs))


async def verify(settings, ref):
    data = await request(settings, "GET", "/connected_accounts/" + account_id(ref["account"]))
    validate_account(settings, ref, data)
    if ref["provider"] == ADS:
        accounts = await ads_tool(ref, "google-ads-composio.accounts.list", {})
        return {"ok": True, "source": "composio", "customers_listed": bool(
            accounts.get("resourceNames") or accounts.get("resource_names") or accounts.get("customers"))}
    identity = await proxy(ref, "GET", "https://openidconnect.googleapis.com/v1/userinfo")
    if not identity.get("sub") or not identity.get("email") or identity.get("email_verified") is not True:
        raise GoogleConnectionError("Google did not verify the account identity.")
    if ref.get("app"):
        service = APPS[ref["app"]][1]
        checks = await service_checks(ref, only=service)
        if checks.get(service) not in {"verified", "no_sample_file", "no_visible_properties"}:
            raise GoogleConnectionError("Google app access could not be verified.")
    return {"ok": True, "source": "composio", "identity": {"email": identity["email"], "sub": identity["sub"]}}


async def finish(session, settings, state, account):
    try:
        claims = decode_oauth_state(state)
    except jwt.InvalidTokenError:
        raise GoogleConnectionError("Google authorization expired. Please start again.") from None
    wid, provider, subject = claims.get("workspace_id"), claims.get("provider"), claims.get("sub")
    if not wid or not subject or route(provider) not in PROVIDERS:
        raise GoogleConnectionError("Invalid Google authorization.")
    await set_tenant_context(session, wid)
    grant = await session.scalar(select(NativeOAuthAuthorization).where(
        NativeOAuthAuthorization.id == binding(state, account),
        NativeOAuthAuthorization.workspace_id == wid, NativeOAuthAuthorization.subject == subject,
        NativeOAuthAuthorization.provider == provider, NativeOAuthAuthorization.consumed.is_(False),
        NativeOAuthAuthorization.expires_at > datetime.now(UTC),
    ).with_for_update())
    if not grant or not await session.scalar(select(TenantMembership).where(
        TenantMembership.workspace_id == wid, TenantMembership.subject == subject,
        TenantMembership.active.is_(True),
    )):
        raise GoogleConnectionError("Google authorization expired. Please start again.")
    ref = {"provider": route(provider), "account": account, "user": user_id(settings, wid, subject)}
    if provider in APPS:
        ref["app"] = provider
    verification = await verify(settings, ref)
    ref["signature"] = sign_reference(settings, ref)
    await session.scalar(select(Workspace.id).where(Workspace.id == wid).with_for_update())
    tool = await session.scalar(select(ToolConnection).where(
        ToolConnection.workspace_id == wid, ToolConnection.slug == provider).with_for_update())
    if tool and ((tool.config or {}).get("managed_by") != "composio"
                 or (tool.enabled and (tool.config or {}).get("user") != ref["user"])):
        raise GoogleConnectionError("The existing connection belongs to another account.")
    if tool and tool.enabled and route(provider) == WORKSPACE and tool.external_account_id != verification["identity"]["sub"]:
        raise GoogleConnectionError("Select the original account to reconnect.")
    if not tool:
        tool = ToolConnection(workspace_id=wid, slug=provider, display_name=APPS[provider][0] if provider in APPS else PROVIDERS[provider][1],
                              kind=ToolKind.oauth)
        session.add(tool)
    contract = app_manifest(provider)
    grant.consumed = True
    tool.config = {"managed_by": "composio", "user": ref["user"]}
    tool.external_connection_id = "composio:" + account
    tool.external_account_id = verification.get("identity", {}).get("sub") or account
    tool.encrypted_credentials = CredentialVault().encrypt({"composio_google": ref})
    tool.enabled = True
    tool.updated_at = datetime.now(UTC)
    tool.allowed_operations = [op["name"] for op in contract["capabilities"]]
    await session.flush()
    manifest = await session.scalar(select(CapabilityManifest).where(CapabilityManifest.tool_id == tool.id))
    if not manifest:
        manifest = CapabilityManifest(workspace_id=wid, tool_id=tool.id, provider_type="composio")
        session.add(manifest)
    manifest.manifest = contract
    manifest.status = "verified"
    manifest.verification = verification
    manifest.verified_at = datetime.now(UTC)
    await session.flush()
    return tool, subject


def stored_ref(tool):
    ref = trusted_ref(CredentialVault().decrypt(tool.encrypted_credentials))
    if tool.slug != ref.get("app", ref["provider"]) or tool.external_connection_id != "composio:" + account_id(ref["account"]):
        raise GoogleConnectionError("Google reference mismatch.")
    return ref


async def disconnect(session, settings, tool):
    if tool.encrypted_credentials:
        ref = stored_ref(tool)
        await request(settings, "DELETE", "/connected_accounts/" + account_id(ref["account"]))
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
