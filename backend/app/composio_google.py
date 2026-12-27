"""Project-scoped Composio transport for AURA's Google operations."""
import asyncio
import base64
import hashlib
import hmac
import re
from datetime import UTC, datetime, timedelta
from urllib.parse import quote, urlencode, urlsplit

import httpx
import jwt
from sqlalchemy import or_, select, update

from .config import get_settings
from .db import set_tenant_context
from .models import (
    CapabilityManifest,
    NativeOAuthAuthorization,
    TenantMembership,
    ToolConnection,
    ToolKind,
)
from .security import CredentialVault, create_oauth_state, decode_oauth_state

ROOT = "https://backend.composio.dev/api/v3.1"
WORKSPACE = "google-composio"
ADS = "google-ads-composio"
PROVIDERS = {
    WORKSPACE: ("googlesuper", "Google Workspace", "composio_google_auth_config",
                "Gmail, Drive, Docs, Sheets, Calendar, Slides and read-only Google Analytics"),
    ADS: ("googleads", "Google Ads", "composio_ads_auth_config",
          "List accessible accounts and read campaign performance"),
}
INDIVIDUAL = {
    "gmail-composio": ("gmail", "Gmail", "composio_gmail_auth_config", "Read and send approved Gmail messages"),
    "google-drive-composio": ("googledrive", "Google Drive", "composio_drive_auth_config", "Search Google Drive files"),
    "google-calendar-composio": ("googlecalendar", "Google Calendar", "composio_calendar_auth_config", "Read and create approved calendar events"),
    "google-docs-composio": ("googledocs", "Google Docs", "composio_docs_auth_config", "Read and create approved documents"),
    "google-sheets-composio": ("googlesheets", "Google Sheets", "composio_sheets_auth_config", "Read and update approved spreadsheets"),
    "google-slides-composio": ("googleslides", "Google Slides", "composio_slides_auth_config", "Read presentations"),
    "google-analytics-composio": ("google_analytics", "Google Analytics", "composio_analytics_auth_config", "Read GA4 properties and traffic reports"),
}
PROVIDERS.update(INDIVIDUAL)

# Exact read-only contracts; unconfigured entries are not advertised.
EXTENDED = {
    "google-business-profile-composio": ("google_business_profile", "Google Business Profile", "https://mybusinessaccountmanagement.googleapis.com/v1/accounts", "google-business-profile.accounts.list", {"pageSize": 20}, "accounts"),
    "youtube-analytics-composio": ("youtube_analytics", "YouTube Analytics", "https://youtubeanalytics.googleapis.com/v2/reports", "youtube-analytics.reports.query", {"ids":"channel==MINE","metrics":"views,estimatedMinutesWatched,subscribersGained","dimensions":"day","sort":"day"}, "rows"),
    "youtube-composio": ("youtube", "YouTube", "https://youtube.googleapis.com/youtube/v3/channels", "youtube.channels.list", {"part":"snippet,statistics,contentDetails","mine":"true","maxResults":50}, "items"),
    "google-search-console-composio": ("google_search_console", "Google Search Console", "https://www.googleapis.com/webmasters/v3/sites", "search-console.sites.list", {}, "siteEntry"),
    "google-tasks-composio": ("googletasks", "Google Tasks", "https://tasks.googleapis.com/tasks/v1/users/@me/lists", "google-tasks.tasklists.list", {"maxResults":100}, "items"),
    "google-meet-composio": ("googlemeet", "Google Meet", "https://meet.googleapis.com/v2/conferenceRecords", "google-meet.conferences.list", {"pageSize":50}, "conferenceRecords"),
    "google-chat-composio": ("google_chat", "Google Chat", "https://chat.googleapis.com/v1/spaces", "google-chat.spaces.list", {"pageSize":100}, "spaces"),
    "google-classroom-composio": ("google_classroom", "Google Classroom", "https://classroom.googleapis.com/v1/courses", "google-classroom.courses.list", {"pageSize":100}, "courses"),
    "google-bigquery-composio": ("googlebigquery", "Google BigQuery", "https://bigquery.googleapis.com/bigquery/v2/projects", "google-bigquery.projects.list", {"maxResults":50}, "projects"),
    "google-photos-composio": ("googlephotos", "Google Photos", "https://photoslibrary.googleapis.com/v1/albums", "google-photos.albums.list", {"pageSize":50}, "albums"),
    "google-contacts-composio": ("googlecontacts", "Google Contacts", "https://people.googleapis.com/v1/people/me/connections", "google-contacts.connections.list", {"personFields":"names,emailAddresses","pageSize":50}, "connections"),
    "google-adsense-composio": ("google_adsense", "Google AdSense", "https://adsense.googleapis.com/v2/accounts", "google-adsense.accounts.list", {"pageSize":50}, "accounts"),
    "google-tag-manager-composio": ("google_tag_manager", "Google Tag Manager", "https://tagmanager.googleapis.com/tagmanager/v2/accounts", "google-tag-manager.accounts.list", {}, "account"),
    "google-admin-composio": ("google_admin", "Google Admin", "https://admin.googleapis.com/admin/directory/v1/users", "google-admin.users.list", {"customer":"my_customer","maxResults":50}, "users"),
    "google-keep-composio": ("googlekeep", "Google Keep", "https://keep.googleapis.com/v1/notes", "google-keep.notes.list", {"pageSize":50}, "notes"),
    "google-data-studio-composio": ("google_data_studio", "Google Data Studio", "https://datastudio.googleapis.com/v1/assets:search", "google-data-studio.assets.search", {"assetTypes":"REPORT","pageSize":50}, "assets"),
    "google-cloud-console-composio": ("google_cloud_console", "Google Cloud Console", "https://cloudresourcemanager.googleapis.com/v1/projects", "google-cloud-console.projects.list", {"pageSize":50}, "projects"),
    "google-forms-composio": ("googleforms", "Google Forms", "https://www.googleapis.com/drive/v3/files", "google-forms.forms.list", {"q":"trashed=false and mimeType='application/vnd.google-apps.form'","fields":"nextPageToken,files(id,name)","pageSize":50}, "files"),
    "google-apps-script-composio": ("google_apps_script", "Google Apps Script", "https://www.googleapis.com/drive/v3/files", "google-apps-script.projects.list", {"q":"trashed=false and mimeType='application/vnd.google-apps.script'","fields":"nextPageToken,files(id,name)","pageSize":50}, "files"),
}
PROVIDERS.update({slug: (spec[0], spec[1], "composio_google_extra_auth_configs",
                         ("Read business accounts; Google requires management consent" if slug == "google-business-profile-composio" else "Read " + spec[1] + " resources")) for slug, spec in EXTENDED.items()})


def auth_config_id(settings, provider):
    if provider in EXTENDED:
        return getattr(settings, "composio_google_extra_auth_configs", {}).get(canonical_provider(provider), "").strip()
    return getattr(settings, PROVIDERS[provider][2], "").strip()


def canonical_provider(provider):
    return "google" if provider == WORKSPACE else provider.removesuffix("-composio")


def connection_provider(provider):
    """Map exact Google app identifiers to their dedicated Composio configuration."""
    key = re.sub(r"[^a-z0-9]+", "-", str(provider).lower()).strip("-")
    for slug, (toolkit, label, _, _) in PROVIDERS.items():
        aliases = {slug, canonical_provider(slug),
                   re.sub(r"[^a-z0-9]+", "-", toolkit.lower()).strip("-"),
                   re.sub(r"[^a-z0-9]+", "-", label.lower()).strip("-").removesuffix("-composio")}
        if slug == WORKSPACE:
            aliases.update({"google-workspace", "google-workspace-composio"})
        if slug == "youtube-composio":
            aliases.add("youtube-data")
        if slug == "google-data-studio-composio":
            aliases.add("looker-studio")
        if key in aliases:
            return slug
    return None


HOSTS = {
    "www.googleapis.com", "gmail.googleapis.com", "openidconnect.googleapis.com",
    "docs.googleapis.com", "sheets.googleapis.com", "slides.googleapis.com",
    "analyticsadmin.googleapis.com", "analyticsdata.googleapis.com",
}


class GoogleConnectionError(ValueError):
    pass


class GoogleUnavailable(GoogleConnectionError):
    """Transient provider failure. Keep the saved grant intact."""


def configured(settings, provider):
    return bool(getattr(settings, "composio_api_key", None) and settings.composio_api_key.get_secret_value().strip()
                and auth_config_id(settings, provider))


async def auth_config_ready(settings, provider):
    """Read-only, project-scoped preflight. Do not expose credential response bodies."""
    if not configured(settings, provider):
        return False
    toolkit, _, _, _ = PROVIDERS[provider]
    config_id = auth_config_id(settings, provider)
    if not re.fullmatch(r"ac_[A-Za-z0-9_-]{1,140}", config_id):
        return False
    try:
        config = await request(settings, "GET", "/auth_configs/" + config_id, timeout=5)
    except GoogleConnectionError:
        return False
    if not isinstance(config.get("toolkit"), dict):
        return False
    return bool(config.get("id") == config_id
                and (config.get("toolkit") or {}).get("slug") == toolkit
                and config.get("auth_scheme") == "OAUTH2"
                and config.get("status") == "ENABLED")


async def core_readiness(settings):
    """Only project configuration, never a customer authorization or account probe."""
    providers = (*INDIVIDUAL, ADS)
    ready = await asyncio.gather(*(auth_config_ready(settings, slug) for slug in providers))
    return {canonical_provider(slug): ok for slug, ok in zip(providers, ready)}


async def catalog(settings):
    """Publish only supported Google contracts with verified project configuration."""
    if not (getattr(settings, "composio_new_connections_enabled", False)
            and getattr(settings, "composio_callback_verification_enabled", False)):
        return []
    from .native_connectors import native_operations
    entries = []
    ready = await asyncio.gather(*(auth_config_ready(settings, slug) for slug in PROVIDERS))
    for (slug, (_, display, _, hint)), available in zip(PROVIDERS.items(), ready):
        if not available:
            continue
        canonical = canonical_provider(slug)
        label = "Google Workspace" if slug == WORKSPACE else "Google Ads" if slug == ADS else display
        entries.append({
            "provider": slug, "canonical_provider": canonical, "display_name": label,
            "connection_backend": "composio", "source": "composio",
            "connection_strategy": "oauth", "preferred_connection": True,
            "connectable": True, "availability": "available", "auth_mode": "OAUTH2",
            "setup_hint": hint, "aliases": [label, canonical],
            "capability_count": len(native_operations(slug)),
            "capabilities": native_operations(slug),
        })
    return entries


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
    except httpx.HTTPStatusError as exc:
        if exc.response.status_code in {408, 429} or exc.response.status_code >= 500:
            raise GoogleUnavailable("Google is temporarily unavailable.") from None
        raise GoogleConnectionError("Composio could not complete the Google request.") from None
    except httpx.RequestError:
        raise GoogleUnavailable("Google is temporarily unavailable.") from None
    except (httpx.HTTPError, ValueError, TypeError):
        raise GoogleConnectionError("Composio could not complete the Google request.") from None


def binding(state, account):
    return hashlib.sha256(f"{state}:{account_id(account)}".encode()).hexdigest()


def verified_binding(account):
    """Separate verified grants from legacy signed-state callback grants."""
    return hashlib.sha256(f"composio-verified:{account_id(account)}".encode()).hexdigest()


async def start(session, context, provider, settings, tool=None):
    if not configured(settings, provider):
        raise GoogleConnectionError("Google sign-in is not configured.")
    if tool and (tool.config or {}).get("managed_by") != "composio":
        raise GoogleConnectionError("This account uses another provider.")
    if not tool:
        if not getattr(settings, "composio_new_connections_enabled", False):
            raise GoogleConnectionError("Only existing Google connections can reconnect here.")
        if not getattr(settings, "composio_callback_verification_enabled", False):
            raise GoogleConnectionError("Google sign-in identity verification is not configured.")
        if not await auth_config_ready(settings, provider):
            raise GoogleConnectionError("Google sign-in configuration could not be verified.")
    verified = getattr(settings, "composio_callback_verification_enabled", False)
    state = None if verified else create_oauth_state(context.workspace_id, provider, context.subject)
    payload = {"auth_config_id": auth_config_id(settings, provider),
               "user_id": user_id(settings, context.workspace_id, context.subject)}
    if state:
        payload["callback_url"] = (settings.public_url.rstrip("/")
                                   + "/v1/composio/google/callback?" + urlencode({"s": state}))
    result = await request(settings, "POST", "/connected_accounts/link", payload)
    url = result.get("redirect_url") or ""
    parsed = urlsplit(url)
    if parsed.scheme != "https" or parsed.netloc != "connect.composio.dev" or not parsed.path.startswith("/link/"):
        raise GoogleConnectionError("Composio did not return a recognized authorization link.")
    account = result.get("connected_account_id")
    grant_id = verified_binding(account) if verified else binding(state, account)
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
    toolkit, _, _, _ = PROVIDERS[slug]
    config = data.get("auth_config") or {}
    if (data.get("id") != account_id(ref["account"]) or not ref.get("user")
            or data.get("user_id") != ref["user"] or config.get("id") != auth_config_id(settings, slug)
            or config.get("is_disabled") or data.get("is_disabled")
            or (data.get("toolkit") or {}).get("slug") != toolkit or data.get("status") != "ACTIVE"):
        raise GoogleConnectionError("The Google account did not match this authorization.")


def individual_endpoint_allowed(provider, method, host, path):
    # Keep each signed grant restricted to its own supported Google API.
    def under(root):
        return path == root or path.startswith(root + "/")
    if method == "GET" and host == "openidconnect.googleapis.com" and path == "/v1/userinfo":
        return True
    if provider in EXTENDED:
        endpoint = urlsplit(EXTENDED[provider][2])
        if provider == "youtube-composio" and method == "GET" and host == endpoint.netloc and path == "/youtube/v3/playlists":
            return True
        if provider == "google-search-console-composio" and method == "POST" and host == endpoint.netloc:
            return bool(re.fullmatch(r"/webmasters/v3/sites/[^/]+/searchAnalytics/query", path))
        return method == "GET" and host == endpoint.netloc and path == endpoint.path
    drive_read = method == "GET" and host == "www.googleapis.com" and under("/drive/v3/files")
    if provider == "gmail-composio":
        return host == "gmail.googleapis.com" and under("/gmail/v1/users/me") and (
            method == "GET" or (method == "POST" and path == "/gmail/v1/users/me/messages/send"))
    if provider == "google-drive-composio":
        return drive_read
    if provider == "google-calendar-composio":
        return host == "www.googleapis.com" and under("/calendar/v3/calendars/primary/events")
    if provider == "google-docs-composio":
        return (drive_read or (method == "GET" and host == "docs.googleapis.com" and under("/v1/documents"))
                or (method == "POST" and host == "www.googleapis.com" and path == "/upload/drive/v3/files"))
    if provider == "google-sheets-composio":
        return drive_read or (host == "sheets.googleapis.com" and under("/v4/spreadsheets"))
    if provider == "google-slides-composio":
        return drive_read or (method == "GET" and host == "slides.googleapis.com" and under("/v1/presentations"))
    if provider == "google-analytics-composio":
        return ((method == "GET" and host == "analyticsadmin.googleapis.com" and path == "/v1beta/accountSummaries")
                or (method == "POST" and host == "analyticsdata.googleapis.com"
                    and re.fullmatch(r"/v1beta/properties/[0-9]+:runReport", path)))
    return False


async def proxy(ref, method, url, *, timeout=35, text=False, **kwargs):
    parsed = urlsplit(url)
    provider = ref.get("provider")
    if (parsed.scheme != "https" or (provider == WORKSPACE and parsed.netloc not in HOSTS)
            or method not in {"GET", "POST"} or parsed.fragment
            or (provider != WORKSPACE and not individual_endpoint_allowed(provider, method, parsed.netloc, parsed.path))):
        raise GoogleConnectionError("Unsupported Google operation.")
    params = kwargs.get("params")
    if params:
        url += ("&" if parsed.query else "?") + str(httpx.QueryParams(params))
    # Composio enforces the acting user for private connections on 2FA-enabled projects.
    if not isinstance(ref.get("user"), str) or not ref["user"]:
        raise GoogleConnectionError("Unverified Google connection.")
    payload = {"connected_account_id": account_id(ref.get("account")), "user_id": ref["user"],
               "method": method, "endpoint": url}
    if "json" in kwargs:
        payload["body"] = kwargs["json"]
    if "content" in kwargs:
        payload["binary_body"] = {"base64": base64.b64encode(kwargs["content"]).decode(),
                                  "content_type": kwargs["headers"]["Content-Type"]}
    result = await request(get_settings(), "POST", "/tools/execute/proxy", payload, timeout)
    status = result.get("status")
    if not isinstance(status, int) or not 200 <= status < 300:
        if isinstance(status, int) and (status in {408, 429} or status >= 500):
            raise GoogleUnavailable("Google is temporarily unavailable.")
        if status in (403, 404):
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
    if ref.get("provider") in EXTENDED:
        _, _, url, allowed, params, collection = EXTENDED[ref["provider"]]
        if ref["provider"] == "youtube-composio" and operation == "youtube.playlists.list":
            return await proxy(ref, "GET", "https://youtube.googleapis.com/youtube/v3/playlists",
                               params={"part": "snippet,contentDetails", "mine": "true", "maxResults": 50})
        if ref["provider"] == "google-search-console-composio" and operation == "search-console.performance.query":
            site = args["site_url"]
            if not isinstance(site, str) or not 1 <= len(site) <= 2048 or any(ch.isspace() for ch in site) or not (site.startswith(("https://", "http://", "sc-domain:"))):
                raise GoogleConnectionError("Invalid Search Console property.")
            today = datetime.now(UTC).date()
            return await proxy(ref, "POST", "https://www.googleapis.com/webmasters/v3/sites/" + quote(site, safe="") + "/searchAnalytics/query",
                               json={"startDate": str(today - timedelta(days=30)), "endDate": str(today - timedelta(days=1)),
                                     "dimensions": ["date"], "rowLimit": 100})
        if operation != allowed:
            raise GoogleConnectionError("Unsupported Google operation.")
        if ref["provider"] == "youtube-analytics-composio":
            today = datetime.now(UTC).date()
            params = {**params, "startDate": str(today - timedelta(days=30)),
                      "endDate": str(today - timedelta(days=1))}
        result = await proxy(ref, "GET", url, params=params)
        # Google omits empty repeated fields in successful JSON responses.
        # Preserve a concrete collection for the workflow result verifier.
        return result if result else {collection: []}
    if operation.startswith("google-ads-composio."):
        return await ads_tool(ref, operation, args)
    if operation == "slides.presentation.get":
        pid = args["presentation_id"]
        if not re.fullmatch(r"[a-zA-Z0-9_-]+", pid):
            raise GoogleConnectionError("Invalid presentation ID.")
        return await proxy(ref, "GET", "https://slides.googleapis.com/v1/presentations/" + pid)
    if operation == "analytics.properties.list":
        result = await proxy(ref, "GET", "https://analyticsadmin.googleapis.com/v1beta/accountSummaries",
                             params={"pageSize": 100})
        return result if result else {"accountSummaries": []}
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
    return hmac.new(settings.session_signing_key.encode(), ("google-ref:" + payload).encode(),
                    hashlib.sha256).hexdigest()


def trusted_ref(credentials):
    ref = credentials.get("composio_google")
    if not isinstance(ref, dict) or ref.get("provider") not in PROVIDERS:
        raise GoogleConnectionError("This Google connection needs authorization.")
    if not hmac.compare_digest(str(ref.get("signature") or ""), sign_reference(get_settings(), ref)):
        raise GoogleConnectionError("Unverified Google connection.")
    return ref


async def service_checks(ref):
    # Non-mutating probes only. Never return file IDs, subject lines, or events.
    async def probe(label, url, params, mime=None):
        try:
            result = await proxy(ref, "GET", url, params=params, timeout=10)
            if mime:
                files = result.get("files")
                if not isinstance(files, list) or (files and not isinstance(files[0], dict)):
                    return label, "unverified"
                if not files:
                    return label, "no_sample_file"
                key = files[0].get("id", "")
                if not isinstance(key, str) or not re.fullmatch(r"[a-zA-Z0-9_-]+", key):
                    return label, "unverified"
                sample = await proxy(ref, "GET", mime[0] + key, params={"fields": mime[1]}, timeout=10)
                if sample.get(mime[1]) != key:
                    return label, "unverified"
            elif label == "gmail":
                total = result.get("messagesTotal")
                if isinstance(total, bool) or not isinstance(total, int) or total < 0:
                    return label, "unverified"
            elif ((label == "drive" and not isinstance(result.get("files"), list))
                  or (label == "calendar" and result.get("kind") != "calendar#events")):
                return label, "unverified"
            elif label == "analytics":
                summaries = result.get("accountSummaries") or []
                if not isinstance(summaries, list):
                    return label, "unverified"
                if not any(isinstance(a, dict) and a.get("propertySummaries") for a in summaries):
                    return label, "no_visible_properties"
            return label, "verified"
        except GoogleUnavailable:
            raise
        except (ValueError, httpx.HTTPError):
            return label, "unverified"

    drive = "https://www.googleapis.com/drive/v3/files"
    wanted = None if ref["provider"] == WORKSPACE else PROVIDERS[ref["provider"]][2].removeprefix("composio_").removesuffix("_auth_config")
    jobs = []
    def add(label, url, params, mime=None):
        if wanted is None or wanted == label:
            jobs.append(probe(label, url, params, mime))
    add("gmail", "https://gmail.googleapis.com/gmail/v1/users/me/profile", {"fields": "messagesTotal"})
    add("calendar", "https://www.googleapis.com/calendar/v3/calendars/primary/events", {"maxResults": 1, "fields": "kind"})
    add("drive", drive, {"pageSize": 1, "fields": "files(id)"})
    add("analytics", "https://analyticsadmin.googleapis.com/v1beta/accountSummaries", {"pageSize": 100, "fields": "accountSummaries(propertySummaries(property))"})
    for label, kind, base, field in [
        ("docs", "document", "https://docs.googleapis.com/v1/documents/", "documentId"),
        ("sheets", "spreadsheet", "https://sheets.googleapis.com/v4/spreadsheets/", "spreadsheetId"),
        ("slides", "presentation", "https://slides.googleapis.com/v1/presentations/", "presentationId"),
    ]:
        add(label, drive, {"q": f"trashed=false and mimeType='application/vnd.google-apps.{kind}'",
                                         "fields": "files(id)", "pageSize": 1}, (base, field))
    return dict(await asyncio.gather(*jobs))


async def verify(settings, ref):
    data = await request(settings, "GET", "/connected_accounts/" + account_id(ref["account"]))
    validate_account(settings, ref, data)
    if ref["provider"] == ADS:
        accounts = await ads_tool(ref, "google-ads-composio.accounts.list", {})
        customers = accounts.get("resourceNames") or accounts.get("resource_names") or accounts.get("customers")
        return {"ok": True, "source": "composio", "customers_listed": isinstance(customers, list) and bool(customers)}
    identity = await proxy(ref, "GET", "https://openidconnect.googleapis.com/v1/userinfo")
    if not identity.get("sub") or not identity.get("email") or identity.get("email_verified") is not True:
        raise GoogleConnectionError("Google did not verify the account identity.")
    result = {"ok": True, "source": "composio", "identity": {"email": identity["email"], "sub": identity["sub"]}}
    if ref["provider"] in EXTENDED:
        _, _, _, operation, _, collection = EXTENDED[ref["provider"]]
        resources = await extra_operation(ref, operation, {})
        result["services"] = {canonical_provider(ref["provider"]): "verified" if resources.get(collection) else "no_visible_resources"}
    if ref["provider"] in INDIVIDUAL:
        result["services"] = await service_checks(ref)
        if not result["services"] or "unverified" in result["services"].values():
            raise GoogleConnectionError("Google did not authorize the requested app.")
    return result


async def finish(session, settings, state, account):
    if getattr(settings, "composio_callback_verification_enabled", False):
        raise GoogleConnectionError("Restart Google sign-in to verify your identity.")
    try:
        claims = decode_oauth_state(state)
    except jwt.InvalidTokenError:
        raise GoogleConnectionError("Google authorization expired. Please start again.") from None
    wid, provider, subject = claims.get("workspace_id"), claims.get("provider"), claims.get("sub")
    if not wid or not subject or provider not in PROVIDERS:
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
    return await persist_verified_connection(session, settings, grant, wid, subject, provider, account)


async def finish_verified(session, settings, context, session_uri):
    """Complete a deferred OAuth session using the authenticated tenant only."""
    if not getattr(settings, "composio_callback_verification_enabled", False):
        raise GoogleConnectionError("Google sign-in identity verification is not configured.")
    if (not isinstance(session_uri, str) or not 1 <= len(session_uri) <= 4096
            or any(ch.isspace() or ord(ch) < 32 or ord(ch) == 127 for ch in session_uri)):
        raise GoogleConnectionError("Invalid Google authorization session.")
    wid, subject = context.workspace_id, context.subject
    if not wid or not subject or not await session.scalar(select(TenantMembership).where(
        TenantMembership.workspace_id == wid, TenantMembership.subject == subject,
        TenantMembership.active.is_(True),
    )):
        raise GoogleConnectionError("Google authorization expired. Please start again.")
    from . import composio_generic
    # Lock this user's grants before consuming the vendor's single-use session.
    pending = (await session.scalars(select(NativeOAuthAuthorization).where(
        NativeOAuthAuthorization.workspace_id == wid, NativeOAuthAuthorization.subject == subject,
        or_(NativeOAuthAuthorization.provider.in_(tuple(PROVIDERS)),
            NativeOAuthAuthorization.provider.startswith(composio_generic.PREFIX)),
        NativeOAuthAuthorization.consumed.is_(False),
        NativeOAuthAuthorization.expires_at > datetime.now(UTC),
    ).order_by(NativeOAuthAuthorization.id).with_for_update())).all()
    if not pending:
        raise GoogleConnectionError("No pending Google authorization in this workspace.")
    callback_settings = (composio_generic.marketplace_settings(settings)
                         if all(item.provider.startswith(composio_generic.PREFIX) for item in pending)
                         else settings)
    result = await request(callback_settings, "POST", "/connected_accounts/complete_auth", {
        "user_id": user_id(settings, wid, subject), "session_uri": session_uri,
    })
    account = account_id(result.get("connected_account_id"))
    provider = next((slug for slug, config in PROVIDERS.items()
                     if config[0] == result.get("toolkit_slug")), None)
    if provider is None:
        if not any(item.provider.startswith(composio_generic.PREFIX) for item in pending):
            raise GoogleConnectionError("Google authorization did not match the pending connection.")
        return await composio_generic.finish_pending(
            session, settings, context, pending, account, result.get("toolkit_slug")
        )
    grant = next((item for item in pending if item.id == verified_binding(account)
                  and item.provider == provider), None)
    if not grant:
        raise GoogleConnectionError("Google authorization did not match the pending connection.")
    return await persist_verified_connection(session, settings, grant, wid, subject, provider, account)


async def persist_verified_connection(session, settings, grant, wid, subject, provider, account):
    ref = {"provider": provider, "account": account, "user": user_id(settings, wid, subject)}
    verification = await verify(settings, ref)
    ref["signature"] = sign_reference(settings, ref)
    tool = await session.scalar(select(ToolConnection).where(
        ToolConnection.workspace_id == wid, ToolConnection.slug == provider).with_for_update())
    if tool and ((tool.config or {}).get("managed_by") != "composio"
                 or (tool.enabled and (tool.config or {}).get("user") != ref["user"])):
        raise GoogleConnectionError("The existing connection belongs to another account.")
    if tool and tool.enabled and provider != ADS and tool.external_account_id != verification["identity"]["sub"]:
        raise GoogleConnectionError("Select the original account to reconnect.")
    if not tool:
        if not (getattr(settings, "composio_new_connections_enabled", False)
                and getattr(settings, "composio_callback_verification_enabled", False)):
            raise GoogleConnectionError("New Google connections are unavailable.")
        tool = ToolConnection(workspace_id=wid, slug=provider, display_name=PROVIDERS[provider][1],
                              kind=ToolKind.oauth)
        session.add(tool)
    from .native_connectors import native_manifest, native_operations
    grant.consumed = True
    tool.config = {"managed_by": "composio", "user": ref["user"], "canonical_provider": canonical_provider(provider)}
    tool.external_connection_id = "composio:" + account
    tool.external_account_id = verification.get("identity", {}).get("sub") or account
    tool.encrypted_credentials = CredentialVault().encrypt({"composio_google": ref})
    tool.enabled = True
    tool.updated_at = datetime.now(UTC)
    tool.allowed_operations = native_operations(provider)
    await session.flush()
    manifest = await session.scalar(select(CapabilityManifest).where(CapabilityManifest.tool_id == tool.id))
    if not manifest:
        manifest = CapabilityManifest(workspace_id=wid, tool_id=tool.id, provider_type="composio")
        session.add(manifest)
    manifest.manifest = native_manifest(provider)
    manifest.status = "verified"
    manifest.verification = verification
    manifest.verified_at = datetime.now(UTC)
    await session.flush()
    return tool, subject


def stored_ref(tool):
    ref = trusted_ref(CredentialVault().decrypt(tool.encrypted_credentials))
    if tool.slug != ref["provider"] or tool.external_connection_id != "composio:" + account_id(ref["account"]):
        raise GoogleConnectionError("Google reference mismatch.")
    return ref


async def verify_saved(settings, tool):
    ref = stored_ref(tool)
    result = await verify(settings, ref)
    if not result.get("ok") or ref["user"] != (tool.config or {}).get("user"):
        raise GoogleConnectionError("Google connection owner changed.")
    identity = ref["account"] if tool.slug == ADS else (result.get("identity") or {}).get("sub")
    if not identity or identity != tool.external_account_id:
        raise GoogleConnectionError("Google account changed.")
    return ref, result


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
