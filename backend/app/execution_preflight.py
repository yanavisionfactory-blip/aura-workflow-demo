"""Durable, read-only readiness checks before an approved run starts.

Preflight proves two different things without performing the workflow's writes:

* every selected connection still yields usable credentials; and
* literal resources that AURA can resolve safely are accessible to that account.

Temporary failures create a delayed outbox delivery.  Human attention is requested
only for authorization/account selection or an ambiguous/missing named resource.
"""

from __future__ import annotations

from copy import deepcopy
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from typing import Any

import httpx
from sqlalchemy import select

from .config import get_settings
from .managed_connectors import managed_connection_reference, managed_connector_client
from .models import (
    AuditEvent,
    BrokerCapabilityPack,
    CapabilityManifest,
    DispatchIntent,
    ManagedConnectorRelease,
    RunStatus,
    ToolConnection,
    ToolKind,
)
from .native_connectors import native_manifest
from .pipedream_connect import (
    PipedreamConnectError,
    pipedream_client_for_tool,
)
from .pipedream_connect import (
    pack_signature_valid as pipedream_pack_signature_valid,
)
from .policy import canonical_plan_hash
from .providers import (
    PROVIDERS,
    ProviderExecutor,
    refresh_oauth_credentials,
    verify_oauth_credentials,
)
from .reliability import classify_failure
from .run_supervisor import recovery_counter, recovery_mapping, transition_run
from .security import CredentialVault
from .universal_connectors import (
    allowed_operations,
    discover_provider,
    validate_public_endpoint,
    verify_provider,
)

PREFLIGHT_VERSION = 2
RESOURCE_PROBE_OPERATIONS = {"drive.spreadsheet.resolve"}


@dataclass(frozen=True)
class PreflightOutcome:
    status: str
    blocker: dict[str, Any] | None = None


def _now() -> datetime:
    return datetime.now(UTC)


def _blocker(
    code: str,
    message: str,
    *,
    action: str,
    tool_slug: str | None = None,
    connection_id: str | None = None,
    resource_name: str | None = None,
    connected_account: str | None = None,
) -> dict[str, Any]:
    return {
        "code": code,
        "kind": "human_action",
        "message": message,
        "action": action,
        "tool_slug": tool_slug,
        "connection_id": connection_id,
        "resource_name": resource_name,
        "connected_account": connected_account,
        "retryable": False,
    }


def _account_label(verification: dict | None) -> str | None:
    identity = (verification or {}).get("identity") or {}
    for key in ("email", "display_name", "user", "user_id", "sub", "id"):
        value = identity.get(key)
        if value is not None and str(value).strip():
            return str(value).strip()
    return None


def _literal_resource_probes(steps: list[Any]) -> list[Any]:
    probes = []
    for step in steps:
        if step.operation not in RESOURCE_PROBE_OPERATIONS:
            continue
        arguments = step.arguments or {}
        # Workflow references are resolved only after dependencies execute.  A
        # preflight probe is limited to literal, side-effect-free inputs.
        if any("{{" in str(value) for value in arguments.values()):
            continue
        probes.append(step)
    return probes


async def _refresh_custom_oauth_credentials(
    tool: ToolConnection, credentials: dict[str, Any]
) -> tuple[dict[str, Any], bool]:
    """Refresh standards-based custom OAuth without exposing client secrets."""
    if not tool.config.get("oauth_custom") or not credentials.get("refresh_token"):
        return credentials, False
    expires_at = int(credentials.get("expires_at") or 0)
    if expires_at and expires_at > int(_now().timestamp()) + 60:
        return credentials, False
    token_url = str(tool.config.get("token_url") or "")
    if not token_url:
        return credentials, False
    validate_public_endpoint(token_url)
    payload = {
        "grant_type": "refresh_token",
        "refresh_token": credentials["refresh_token"],
        **tool.config.get("token_params", {}),
    }
    auth = None
    method = tool.config.get("token_auth_method", "client_secret_post")
    if method == "client_secret_basic":
        auth = (
            credentials.get("client_id", ""),
            credentials.get("client_secret", ""),
        )
    elif method == "client_secret_post":
        payload.update(
            {
                "client_id": credentials.get("client_id", ""),
                "client_secret": credentials.get("client_secret", ""),
            }
        )
    else:
        payload["client_id"] = credentials.get("client_id", "")
    async with httpx.AsyncClient(timeout=30, follow_redirects=False) as client:
        response = await client.post(
            token_url,
            data=payload,
            auth=auth,
            headers={"Accept": "application/json"},
        )
        response.raise_for_status()
        token_data = response.json()
    if not token_data.get("access_token"):
        raise ValueError("OAuth refresh did not return an access token")
    refreshed = {**credentials, **token_data}
    if token_data.get("expires_in"):
        refreshed["expires_at"] = int(_now().timestamp()) + int(token_data["expires_in"])
    return refreshed, True


async def _connection_credentials(
    session,
    tool: ToolConnection,
    manifest: CapabilityManifest,
) -> tuple[dict[str, Any] | None, dict[str, Any] | None, dict[str, Any] | None]:
    """Return credentials, verification and a human blocker when one is required."""
    if tool.config.get("managed_by") == "composio_generic":
        from . import composio_generic, composio_google
        try:
            ref, pack, verification = await composio_generic.verify_saved(session, get_settings(), tool)
        except composio_google.GoogleUnavailable as exc:
            raise RuntimeError("provider_temporarily_unavailable") from exc
        except (ValueError, httpx.HTTPError):
            return None, None, _blocker(
                "oauth_required", f"Check the account connected to {tool.display_name}.",
                action="reconnect_account", tool_slug=tool.slug, connection_id=tool.id,
            )
        manifest.manifest = pack.definition
        manifest.verification, manifest.status, manifest.verified_at = verification, "verified", _now()
        return {"composio_generic": ref}, verification, None
    if tool.config.get("managed_by") == "composio":
        from . import composio_google
        try:
            ref, verification = await composio_google.verify_saved(get_settings(), tool)
        except composio_google.GoogleUnavailable as exc:
            raise RuntimeError("provider_temporarily_unavailable") from exc
        except (ValueError, httpx.HTTPError):
            return None, None, _blocker(
                "oauth_required", f"Check the Google account connected to {tool.display_name}.",
                action="reconnect_account", tool_slug=tool.slug, connection_id=tool.id,
            )
        manifest.verification, manifest.status, manifest.verified_at = verification, "verified", _now()
        return {"composio_google": ref}, verification, None
    if tool.config.get("managed_by") == "desktop_estimating":
        from . import desktop_estimating as desktop
        credentials = CredentialVault().decrypt(tool.encrypted_credentials)
        try:
            verification = await desktop.verify(credentials, tool.slug)
        except desktop.DesktopConnectionError as exc:
            if exc.retryable:
                raise RuntimeError("provider_temporarily_unavailable") from exc
            return None, None, _blocker("connection_unusable", str(exc), action="reconnect_account",
                tool_slug=tool.slug, connection_id=tool.id)
        manifest.manifest = desktop.manifest(tool.slug, credentials["instance_id"])
        manifest.verification, manifest.status, manifest.verified_at = verification, "verified", _now()
        tool.allowed_operations = allowed_operations(manifest.manifest)
        return credentials, verification, None
    if tool.config.get("managed_by") == "zernio":
        from .zernio_connect import ZernioError, verify_tool
        try:
            verification = await verify_tool(tool)
        except ZernioError as exc:
            if exc.retryable:
                raise RuntimeError("provider_temporarily_unavailable") from exc
            return None, None, _blocker(
                "connection_unusable", str(exc), action="reconnect_account",
                tool_slug=tool.slug, connection_id=tool.id,
            )
        manifest.verification = verification
        manifest.verified_at = _now()
        manifest.status = "verified"
        return CredentialVault().decrypt(tool.encrypted_credentials), verification, None
    if tool.config.get("managed_by") == "wordpress_plugin":
        from .wordpress_plugins import WordPressHostLimitError, WordPressPluginError, verify
        from .wordpress_plugins import manifest as plugin_manifest

        try:
            verification = await verify(session, tool)
        except WordPressHostLimitError:
            raise  # A host quota is temporary; the existing account stays valid.
        except (WordPressPluginError, PipedreamConnectError):
            return None, None, _blocker(
                "connection_unusable", f"{tool.display_name} is unavailable on the connected WordPress site.",
                action="reconnect_account", tool_slug=tool.slug, connection_id=tool.id,
            )
        manifest.manifest = plugin_manifest(tool.slug)
        manifest.verification = verification
        manifest.verified_at = _now()
        manifest.status = "verified"
        tool.allowed_operations = allowed_operations(manifest.manifest)
        tool.enabled = True
        return {}, verification, None
    if tool.config.get("managed_by") == "aura":
        # AURA Intelligence is an in-process, connection-free catalog. Its live
        # probe is the currently imported runtime manifest rather than an HTTP
        # request to a fabricated provider URL.
        refreshed_manifest = native_manifest("aura")
        manifest.manifest = refreshed_manifest
        manifest.verification = {
            "ok": True,
            "source": "execution_preflight_internal_runtime",
            "capability_count": len(refreshed_manifest.get("capabilities", [])),
        }
        manifest.verified_at = _now()
        manifest.status = "verified"
        tool.allowed_operations = allowed_operations(refreshed_manifest)
        tool.enabled = True
        return {}, manifest.verification, None

    if tool.config.get("managed_by") == "pipedream":
        pack_id = (tool.config or {}).get("capability_pack_id")
        pack = await session.get(BrokerCapabilityPack, pack_id) if pack_id else None
        trusted = bool(
            pack
            and pack.backend == "pipedream"
            and pack.provider_slug == tool.slug
            and pack.status in {"released", "superseded"}
            and pack.definition_hash == (tool.config or {}).get("capability_pack_hash")
            and pipedream_pack_signature_valid(pack)
        )
        if not trusted:
            return (
                None,
                None,
                _blocker(
                    "connection_unavailable",
                    f"{tool.display_name} no longer has a trusted action pack.",
                    action="wait_for_connector_repair",
                    tool_slug=tool.slug,
                    connection_id=tool.id,
                ),
            )
        external_user_id = str((tool.config or {}).get("external_user_id") or "")
        account_id = str((tool.config or {}).get("account_id") or tool.external_connection_id or "")
        vendor_app = str(
            (tool.config or {}).get("vendor_app")
            or (tool.config or {}).get("canonical_provider")
            or tool.slug
        )
        if not external_user_id or not account_id:
            verification = {
                "ok": False,
                "reason": "authorization_required",
                "retryable": False,
            }
        else:
            try:
                verification = await pipedream_client_for_tool(tool).verify_account(
                    external_user_id, vendor_app, account_id
                )
            except PipedreamConnectError as exc:
                if exc.retryable:
                    raise RuntimeError("provider_temporarily_unavailable") from exc
                verification = {
                    "ok": False,
                    "reason": "authorization_required",
                    "retryable": False,
                }
        manifest.verification = {
            **verification,
            "source": "execution_preflight_connector_broker",
            "backend": "pipedream",
        }
        manifest.verified_at = _now()
        if not verification.get("ok"):
            manifest.status = "degraded"
            tool.enabled = False
            return (
                None,
                verification,
                _blocker(
                    "oauth_required",
                    f"{tool.display_name} authorization is no longer usable.",
                    action="reconnect_account",
                    tool_slug=tool.slug,
                    connection_id=tool.id,
                    connected_account=_account_label(verification),
                ),
            )
        manifest.status = "verified"
        manifest.manifest = pack.definition
        tool.allowed_operations = [
            item["name"] for item in pack.definition.get("capabilities", []) if item.get("name")
        ]
        tool.enabled = True
        return {}, verification, None

    if tool.config.get("managed_by") == "nango":
        reference = managed_connection_reference(tool)
        if not reference:
            return (
                None,
                None,
                _blocker(
                    "oauth_required",
                    f"{tool.display_name} is connected without a usable account reference.",
                    action="reconnect_account",
                    tool_slug=tool.slug,
                    connection_id=tool.id,
                ),
            )
        release_id = (tool.config or {}).get("connector_release_id")
        release = await session.get(ManagedConnectorRelease, release_id) if release_id else None
        if release_id:
            from .connector_engineer import (
                certify_verified_reads,
                release_signature_valid,
                released_connector,
                verify_released_connection,
            )

            if (
                not release
                or release.status not in {"released", "superseded"}
                or not release_signature_valid(release)
            ):
                release = await released_connector(session, tool.slug)
            if not release:
                return (
                    None,
                    None,
                    _blocker(
                        "connection_unavailable",
                        f"{tool.display_name} no longer has a verified connector release.",
                        action="wait_for_connector_repair",
                        tool_slug=tool.slug,
                        connection_id=tool.id,
                    ),
                )
            integration_id = release.integration_id
            verification = await verify_released_connection(
                managed_connector_client(),
                release,
                {"connection_id": reference},
            )
        else:
            integration_id, verification = (
                await managed_connector_client().verify_connection(
                    tool.slug, {"connection_id": reference}
                )
            )
        manifest.verification = verification
        manifest.verified_at = _now()
        if not verification.get("ok"):
            if verification.get("retryable"):
                raise RuntimeError("provider_temporarily_unavailable")
            manifest.status = "degraded"
            tool.enabled = False
            return (
                None,
                verification,
                _blocker(
                    "oauth_required",
                    f"{tool.display_name} authorization is no longer usable.",
                    action="reconnect_account",
                    tool_slug=tool.slug,
                    connection_id=tool.id,
                    connected_account=_account_label(verification),
                ),
            )
        manifest.status = "verified"
        tool.enabled = True
        tool.config = {**(tool.config or {}), "integration_id": integration_id}
        if release_id and release:
            tool.config = {
                **tool.config,
                "connector_release_id": release.id,
                "connector_release_version": release.version,
                "connector_release_hash": release.definition_hash,
            }
            tool.allowed_operations = list(
                verification.get("allowed_operations") or []
            )
            manifest.manifest = release.definition.get("manifest") or {}
            await certify_verified_reads(
                session,
                tool.workspace_id,
                tool,
                release,
                list(verification.get("certified_read_operations") or []),
            )
            return {}, verification, None
        credentials = await managed_connector_client().get_credentials(reference, integration_id)
        return credentials, verification, None

    credentials = CredentialVault().decrypt(tool.encrypted_credentials)
    verification = manifest.verification or {}
    if tool.kind.value == "oauth" and tool.slug in PROVIDERS:
        credentials, changed = await refresh_oauth_credentials(
            get_settings(),
            tool.slug,
            credentials,
            tool.config,
        )
        if changed:
            tool.encrypted_credentials = CredentialVault().encrypt(credentials)
        verification = await verify_oauth_credentials(tool.slug, credentials)
        manifest.verification = verification
        manifest.verified_at = _now()
        if not verification.get("ok"):
            status_code = int(verification.get("status_code") or 0)
            if status_code == 429 or status_code >= 500:
                raise RuntimeError("provider_temporarily_unavailable")
            manifest.status = "degraded"
            tool.enabled = False
            return (
                None,
                verification,
                _blocker(
                    "oauth_required",
                    f"{tool.display_name} authorization is no longer usable.",
                    action="reconnect_account",
                    tool_slug=tool.slug,
                    connection_id=tool.id,
                    connected_account=_account_label(verification),
                ),
            )
        manifest.status = "verified"
        tool.enabled = True
        return credentials, verification, None

    if tool.config.get("oauth_custom"):
        credentials, changed = await _refresh_custom_oauth_credentials(tool, credentials)
        if changed:
            tool.encrypted_credentials = CredentialVault().encrypt(credentials)

    refreshed_manifest = manifest.manifest
    if tool.kind != ToolKind.oauth and tool.base_url:
        refreshed_manifest = await discover_provider(
            tool.kind.value,
            str(tool.base_url),
            credentials,
            tool.config or {},
        )
        manifest.manifest = refreshed_manifest
        tool.allowed_operations = allowed_operations(refreshed_manifest)
    verification = await verify_provider(refreshed_manifest, credentials)
    verification = {**verification, "source": "execution_preflight_live_probe"}
    manifest.verification = verification
    manifest.verified_at = _now()
    if not verification.get("ok"):
        status_code = int(verification.get("status_code") or 0)
        if verification.get("retryable") or status_code == 429 or status_code >= 500:
            raise RuntimeError("provider_temporarily_unavailable")
        manifest.status = "degraded"
        tool.enabled = False
        return (
            None,
            verification,
            _blocker(
                "oauth_required" if tool.kind == ToolKind.oauth else "connection_unusable",
                f"{tool.display_name} authorization is no longer usable.",
                action="reconnect_account",
                tool_slug=tool.slug,
                connection_id=tool.id,
                connected_account=_account_label(verification),
            ),
        )
    manifest.status = "verified"
    tool.enabled = True
    return credentials, verification, None


async def _schedule_retry(session, run, report: dict, message: str, *, minimum_delay=0) -> PreflightOutcome:
    attempt = report["attempt"] + 1
    if attempt > get_settings().max_autonomous_recovery_rounds:
        return await _stop_for_human(session, run, report, _blocker(
            "preflight_retries_exhausted",
            "AURA stopped retrying the connection check. Contact support with this run ID.",
            action="contact_support",
        ))
    delay = max(minimum_delay, min(120, 5 * 2 ** min(attempt - 1, 5)))
    available_at = _now() + timedelta(seconds=delay)
    report.update(
        status="retrying",
        attempt=attempt,
        retryable=True,
        message=message,
        next_attempt_at=available_at.isoformat(),
    )
    context = deepcopy(run.execution_context or {})
    context["__aura_preflight__"] = report
    context.pop("__aura_blocker__", None)
    run.execution_context = context
    run.error = None
    run.updated_at = _now()
    pending = await session.scalar(
        select(DispatchIntent)
        .where(
            DispatchIntent.workspace_id == run.workspace_id,
            DispatchIntent.run_id == run.id,
            DispatchIntent.kind == "execute",
            DispatchIntent.status == "pending",
        )
        .order_by(DispatchIntent.available_at.desc())
        .limit(1)
    )
    if pending:
        pending.available_at = available_at
    else:
        session.add(
            DispatchIntent(
                workspace_id=run.workspace_id,
                run_id=run.id,
                kind="execute",
                available_at=available_at,
            )
        )
    session.add(
        AuditEvent(
            workspace_id=run.workspace_id,
            run_id=run.id,
            actor="preflight-controller",
            event_type="run.preflight_retry_scheduled",
            payload={"attempt": attempt, "available_at": available_at.isoformat()},
        )
    )
    await session.commit()
    return PreflightOutcome("retrying")


async def _stop_for_human(session, run, report: dict, blocker: dict) -> PreflightOutcome:
    report.update(
        status="blocked", blocker=blocker, retryable=False, completed_at=_now().isoformat()
    )
    context = deepcopy(run.execution_context or {})
    context["__aura_preflight__"] = report
    context["__aura_blocker__"] = blocker
    run.execution_context = context
    transition_run(
        run,
        RunStatus.waiting_for_action,
        reason="preflight_human_action_required",
        actor="preflight-controller",
        phase="connection",
        supervisor_status="human_action_required",
        error=blocker["message"],
        result={**(run.result or {}), "blocker": blocker},
        blocker=blocker,
        dispatch=None,
        metadata={"blocker_code": blocker["code"]},
    )
    session.add(
        AuditEvent(
            workspace_id=run.workspace_id,
            run_id=run.id,
            actor="preflight-controller",
            event_type="run.preflight_human_action_required",
            payload={key: value for key, value in blocker.items() if value is not None},
        )
    )
    await session.commit()
    return PreflightOutcome("blocked", blocker)


async def preflight_approved_run(session, run, steps: list[Any]) -> PreflightOutcome:
    """Prove readiness once per immutable plan before any workflow step executes."""
    plan_hash = canonical_plan_hash(run.plan)
    previous = recovery_mapping((run.execution_context or {}).get("__aura_preflight__"))
    from .provider_rate_limits import preserve_retry_dispatch, retry_deadline

    same_plan = previous.get("version") == PREFLIGHT_VERSION and previous.get("plan_hash") == plan_hash
    deadline = retry_deadline(previous.get("next_attempt_at"))
    if same_plan and previous.get("status") == "retrying" and deadline and deadline > _now():
        await preserve_retry_dispatch(session, run, deadline)
        await session.commit()
        return PreflightOutcome("retrying")
    completed = retry_deadline(previous.get("completed_at"))
    fresh = (
        same_plan and previous.get("status") == "passed" and completed is not None
        and 0 <= (_now() - completed).total_seconds() <= get_settings().connection_probe_ttl_seconds
    )
    # A checkpoint only needs its remaining work validated. Never resolve a
    # completed resource again or require a retired connection for that step.
    steps = [step for step in steps if step.status.value not in {"completed", "skipped"}]
    report: dict[str, Any] = {
        "version": PREFLIGHT_VERSION,
        "plan_hash": plan_hash,
        "status": "running",
        "started_at": _now().isoformat(),
        "checks": [],
        "attempt": recovery_counter(previous.get("attempt"))
        if same_plan and previous.get("status") == "retrying" else 0,
    }
    tool_slugs = sorted({step.tool_slug for step in steps})
    tools = (
        await session.scalars(
            select(ToolConnection).where(
                ToolConnection.workspace_id == run.workspace_id,
                ToolConnection.slug.in_(tool_slugs),
            )
        )
    ).all()
    tools_by_slug = {tool.slug: tool for tool in tools}
    manifests = (
        await session.scalars(
            select(CapabilityManifest).where(
                CapabilityManifest.workspace_id == run.workspace_id,
                CapabilityManifest.tool_id.in_([tool.id for tool in tools]),
            )
        )
    ).all()
    manifests_by_tool = {manifest.tool_id: manifest for manifest in manifests}
    from .run_readiness import account_fingerprint

    bindings = (run.execution_context or {}).get("__aura_review_readiness__", {}).get("bindings", {})
    for tool in tools:
        reviewed = bindings.get(tool.slug)
        manifest = manifests_by_tool.get(tool.id)
        if reviewed and manifest and (
            reviewed.get("connection_id") != tool.id
            or reviewed.get("account_fingerprint") != account_fingerprint(tool, manifest.verification)
        ):
            fresh = False
    credentials_by_slug: dict[str, dict[str, Any]] = {}
    accounts_by_slug: dict[str, str | None] = {}
    active_probe = None

    try:
        for slug in tool_slugs:
            tool = tools_by_slug.get(slug)
            if not tool or not tool.enabled:
                return await _stop_for_human(
                    session,
                    run,
                    report,
                    _blocker(
                        "connection_required",
                        f"Connect {slug} before AURA starts this workflow.",
                        action="connect_account",
                        tool_slug=slug,
                        connection_id=tool.id if tool else None,
                    ),
                )
            manifest = manifests_by_tool.get(tool.id)
            if not manifest or manifest.status != "verified":
                return await _stop_for_human(
                    session,
                    run,
                    report,
                    _blocker(
                        "connection_unverified",
                        f"{tool.display_name} has not passed credential and capability verification.",
                        action="reconnect_account",
                        tool_slug=slug,
                        connection_id=tool.id,
                    ),
                )
            # Only cache remote probes. Always validate current grants,
            # including any changes made by live connector rediscovery.
            if not fresh:
                credentials, verification, blocker = await _connection_credentials(
                    session, tool, manifest
                )
                if blocker:
                    return await _stop_for_human(session, run, report, blocker)
            missing_operations = sorted(
                {
                    step.operation
                    for step in steps
                    if step.tool_slug == slug and step.operation not in (tool.allowed_operations or [])
                }
            )
            if missing_operations:
                return await _stop_for_human(
                    session,
                    run,
                    report,
                    _blocker(
                        "permission_required",
                        f"{tool.display_name} is missing the approved capability: "
                        f"{', '.join(missing_operations)}.",
                        action="reconnect_account",
                        tool_slug=slug,
                        connection_id=tool.id,
                    ),
                )
            if fresh:
                continue
            credentials_by_slug[slug] = credentials or {}
            from .connection_permissions import kpi_scope_missing
            if slug == "google" and kpi_scope_missing(
                {step.operation for step in steps if step.tool_slug == slug}, credentials or {},
            ):
                return await _stop_for_human(session, run, report, _blocker(
                    "permission_required", "Reconnect Google with spreadsheet access before creating this workbook.",
                    action="reconnect_account", tool_slug=slug, connection_id=tool.id,
                ))
            reviewed = bindings.get(slug)
            if reviewed and (reviewed.get("connection_id") != tool.id or reviewed.get("account_fingerprint") != account_fingerprint(tool, verification)):
                return await _stop_for_human(session, run, report, _blocker(
                    "account_changed", "The connected account changed after plan review. Review the account before executing this saved plan.",
                    action="choose_resource", tool_slug=slug, connection_id=tool.id,
                ))
            accounts_by_slug[slug] = _account_label(verification or manifest.verification)
            report["checks"].append(
                {
                    "type": "connection",
                    "tool_slug": slug,
                    "status": "passed",
                    "connected_account": accounts_by_slug[slug],
                }
            )

        if fresh:
            return PreflightOutcome("passed")
        for step in _literal_resource_probes(steps):
            active_probe = step
            tool = tools_by_slug[step.tool_slug]
            manifest = manifests_by_tool[tool.id]
            executor = ProviderExecutor(
                credentials_by_slug.get(step.tool_slug, {}),
                tool.base_url,
                provider_kind=tool.kind.value,
                capability_manifest=manifest.manifest,
            )
            result = await executor.execute(step.operation, step.arguments)
            resource_name = str((step.arguments or {}).get("name") or "").strip() or None
            if result.get("status") == "ambiguous":
                return await _stop_for_human(
                    session,
                    run,
                    report,
                    _blocker(
                        "resource_ambiguous",
                        f"More than one {resource_name!r} resource is accessible. Choose the exact one AURA should use.",
                        action="choose_resource",
                        tool_slug=step.tool_slug,
                        connection_id=tool.id,
                        resource_name=resource_name,
                        connected_account=accounts_by_slug.get(step.tool_slug),
                    ),
                )
            if result.get("status") != "resolved" or not result.get("spreadsheet"):
                return await _stop_for_human(
                    session,
                    run,
                    report,
                    _blocker(
                        "resource_not_found",
                        f"AURA could not find the exact {resource_name!r} resource in the connected account.",
                        action="choose_resource",
                        tool_slug=step.tool_slug,
                        connection_id=tool.id,
                        resource_name=resource_name,
                        connected_account=accounts_by_slug.get(step.tool_slug),
                    ),
                )
            resource = result["spreadsheet"]
            report["checks"].append(
                {
                    "type": "resource",
                    "tool_slug": step.tool_slug,
                    "operation": step.operation,
                    "status": "passed",
                    "resource_name": resource_name,
                    "resource_id": resource.get("id"),
                    "connected_account": accounts_by_slug.get(step.tool_slug),
                }
            )
    except Exception as exc:  # noqa: BLE001 - classification decides durable retry vs handoff
        from .wordpress_plugins import WordPressHostLimitError

        if isinstance(exc, WordPressHostLimitError):
            return await _schedule_retry(session, run, report, str(exc), minimum_delay=300)
        failure = classify_failure(exc, read=True)
        if failure.retryable or str(exc) == "provider_temporarily_unavailable":
            return await _schedule_retry(
                session,
                run,
                report,
                "A provider is temporarily unavailable. AURA will retry automatically.",
                minimum_delay=failure.retry_after,
            )
        probe = active_probe
        resource_name = str((probe.arguments or {}).get("name") or "").strip() if probe else None
        account = accounts_by_slug.get(probe.tool_slug) if probe else None
        if failure.category == "authorization_required" and probe:
            label = f" The connected account is {account}." if account else ""
            return await _stop_for_human(
                session,
                run,
                report,
                _blocker(
                    "resource_access_denied",
                    f"The connected account cannot access the exact {resource_name!r} resource.{label}",
                    action="reconnect_account",
                    tool_slug=probe.tool_slug,
                    connection_id=tools_by_slug[probe.tool_slug].id,
                    resource_name=resource_name,
                    connected_account=account,
                ),
            )
        return await _stop_for_human(
            session,
            run,
            report,
            _blocker(
                "connection_unusable",
                "The selected app connection failed its readiness check.",
                action="reconnect_account",
                tool_slug=probe.tool_slug if probe else None,
                connection_id=tools_by_slug[probe.tool_slug].id if probe else None,
                resource_name=resource_name,
                connected_account=account,
            ),
        )

    report.update(status="passed", retryable=False, completed_at=_now().isoformat())
    context = deepcopy(run.execution_context or {})
    context["__aura_preflight__"] = report
    context.pop("__aura_blocker__", None)
    run.execution_context = context
    run.result = {key: value for key, value in (run.result or {}).items() if key != "blocker"}
    session.add(
        AuditEvent(
            workspace_id=run.workspace_id,
            run_id=run.id,
            actor="preflight-controller",
            event_type="run.preflight_passed",
            payload={"check_count": len(report["checks"]), "plan_hash": plan_hash},
        )
    )
    await session.commit()
    return PreflightOutcome("passed")
