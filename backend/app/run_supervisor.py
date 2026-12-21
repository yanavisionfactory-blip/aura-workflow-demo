"""Durable ownership and public-state policy for an entire workflow run.

The supervisor is deliberately deterministic.  Reasoning agents may rank recovery
options, but only this module may turn an internal failure into another delivery or
into a user-visible blocker.  Provider payloads and credentials never enter the
public projection.
"""

from __future__ import annotations

import hashlib
from copy import deepcopy
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from typing import Any, Literal

import httpx

from .model_failures import is_model_quota_error
from .models import AuditEvent, RunStatus, WorkflowRun

SUPERVISOR_KEY = "__aura_supervisor__"
SUPERVISOR_VERSION = 2
PLANNING_QUOTA_MESSAGE = (
    "AURA's AI planning service has reached an OpenAI API usage or billing limit. "
    "The AURA administrator must resolve the limit on its configured API account before retrying. "
    "Your connected apps do not need to be reconnected. No action has started."
)


class InvalidRunTransition(ValueError):
    """Raised when a component attempts an illegal run-state transition."""


@dataclass(frozen=True)
class _Unset:
    pass


UNSET = _Unset()
AUTO_DISPATCH = "auto"
MAX_RECOVERY_COUNTER = 1_000_000


def recovery_counter(value: object, default: int = 0) -> int:
    """Normalize untrusted persisted counters from older runtime versions.

    Recovery metadata is intentionally schema-flexible JSON so deployments can
    resume runs written by older releases. A legacy ``null`` or malformed value
    must consume the safe default instead of crashing the global scheduler.
    """
    try:
        parsed = int(value)  # type: ignore[arg-type]
    except (TypeError, ValueError, OverflowError):
        parsed = default
    return min(MAX_RECOVERY_COUNTER, max(0, parsed))


def recovery_mapping(value: object) -> dict[str, Any]:
    """Return a detached mapping for schema-flexible persisted recovery state."""
    return deepcopy(value) if isinstance(value, dict) else {}


def recovery_list(value: object) -> list[Any]:
    """Return a detached list without interpreting malformed legacy values."""
    return deepcopy(value) if isinstance(value, list) else []


# This is the complete persistence state machine.  Components can request a
# transition, but they cannot invent another edge or mutate ``WorkflowRun.status``
# directly.  Self transitions are allowed only when explicitly requested for a
# durable retry/checkpoint.
ALLOWED_TRANSITIONS: dict[RunStatus, frozenset[RunStatus]] = {
    RunStatus.queued: frozenset(
        {RunStatus.planning, RunStatus.waiting_for_action, RunStatus.blocked, RunStatus.cancelled}
    ),
    RunStatus.planning: frozenset(
        {
            RunStatus.queued,
            RunStatus.awaiting_approval,
            RunStatus.waiting_for_action,
            RunStatus.blocked,
            RunStatus.cancelled,
        }
    ),
    RunStatus.awaiting_approval: frozenset(
        {
            RunStatus.planning,
            RunStatus.running,
            RunStatus.waiting_for_action,
            RunStatus.cancelled,
        }
    ),
    RunStatus.running: frozenset(
        {
            RunStatus.awaiting_approval,
            RunStatus.waiting_for_action,
            RunStatus.recovering,
            RunStatus.failed,
            RunStatus.completed,
            RunStatus.cancelled,
            RunStatus.blocked,
        }
    ),
    RunStatus.recovering: frozenset(
        {
            RunStatus.queued,
            RunStatus.planning,
            RunStatus.running,
            RunStatus.awaiting_approval,
            RunStatus.waiting_for_action,
            RunStatus.failed,
            RunStatus.completed,
            RunStatus.cancelled,
            RunStatus.blocked,
        }
    ),
    RunStatus.waiting_for_action: frozenset(
        {
            RunStatus.queued,
            RunStatus.planning,
            RunStatus.running,
            RunStatus.recovering,
            RunStatus.awaiting_approval,
            RunStatus.cancelled,
            RunStatus.blocked,
        }
    ),
    RunStatus.failed: frozenset(
        {
            RunStatus.recovering,
            RunStatus.awaiting_approval,
            RunStatus.waiting_for_action,
            RunStatus.blocked,
            RunStatus.cancelled,
        }
    ),
    RunStatus.blocked: frozenset(
        {
            RunStatus.queued,
            RunStatus.planning,
            RunStatus.recovering,
            RunStatus.waiting_for_action,
            RunStatus.cancelled,
        }
    ),
    RunStatus.completed: frozenset(),
    RunStatus.cancelled: frozenset(),
}


def _automatic_dispatch(previous: RunStatus, target: RunStatus) -> str | None:
    if target == RunStatus.queued:
        return "plan"
    if target == RunStatus.recovering:
        return "execute"
    if target == RunStatus.running and previous in {
        RunStatus.awaiting_approval,
        RunStatus.waiting_for_action,
    }:
        return "execute"
    if target == RunStatus.completed:
        return "memory"
    return None


def transition_run(
    run: WorkflowRun,
    target: RunStatus,
    *,
    reason: str,
    actor: str = "run-supervisor",
    phase: str | None = None,
    supervisor_status: str | None = None,
    error: str | None | _Unset = UNSET,
    result: dict | _Unset = UNSET,
    blocker: dict | None | _Unset = UNSET,
    dispatch: Literal["auto", "plan", "execute", "memory"] | None = AUTO_DISPATCH,
    available_at: datetime | None = None,
    metadata: dict[str, Any] | None = None,
    allow_same: bool = False,
) -> None:
    """Apply the only authorized mutation of a persisted run status.

    The SQLAlchemy flush guard consumes the private transition record and writes
    its audit event and dispatch intent in the same transaction.  If a component
    assigns ``run.status`` without coming through here, the flush is rejected.
    """
    previous = run.status or RunStatus.queued
    target = RunStatus(target)
    if target == previous and not allow_same:
        raise InvalidRunTransition(
            f"Run is already {target.value}; use allow_same for a retry checkpoint"
        )
    if target != previous and target not in ALLOWED_TRANSITIONS.get(previous, frozenset()):
        raise InvalidRunTransition(f"Illegal run transition {previous.value} -> {target.value}")

    now = datetime.now(UTC)
    context = deepcopy(run.execution_context or {})
    state = recovery_mapping(context.get(SUPERVISOR_KEY))
    sequence = recovery_counter(state.get("transition_sequence")) + 1
    resolved_phase = (
        phase or state.get("phase") or ("execution" if run.plan_approved else "planning")
    )
    resolved_status = supervisor_status or (
        "completed"
        if target == RunStatus.completed
        else "cancelled"
        if target == RunStatus.cancelled
        else "active"
    )
    transition = {
        "sequence": sequence,
        "from": previous.value,
        "to": target.value,
        "reason": reason,
        "actor": actor,
        "at": now.isoformat(),
    }
    state.update(
        version=SUPERVISOR_VERSION,
        owner="run_supervisor",
        phase=resolved_phase,
        status=resolved_status,
        transition_sequence=sequence,
        last_transition=transition,
        updated_at=now.isoformat(),
    )
    context[SUPERVISOR_KEY] = state
    if not isinstance(blocker, _Unset):
        if blocker is None:
            context.pop("__aura_blocker__", None)
        else:
            context["__aura_blocker__"] = deepcopy(blocker)

    resolved_dispatch = (
        _automatic_dispatch(previous, target) if dispatch == AUTO_DISPATCH else dispatch
    )
    run.execution_context = context
    run.status = target
    run.updated_at = now
    if not isinstance(error, _Unset):
        run.error = error
    if not isinstance(result, _Unset):
        run.result = deepcopy(result)
    # This record is deliberately ephemeral.  The model flush hook validates it,
    # persists the audit/outbox rows, then clears it after the flush.
    run._aura_supervised_transition = {  # type: ignore[attr-defined]
        "from": previous,
        "to": target,
        "reason": reason,
        "actor": actor,
        "phase": resolved_phase,
        "status": resolved_status,
        "dispatch": resolved_dispatch,
        "available_at": available_at or now,
        "metadata": deepcopy(metadata or {}),
        "emitted": False,
    }


# These are decisions AURA cannot safely make on a person's behalf.  Every other
# blocker is an internal operations/recovery concern and stays backstage.
HUMAN_ACTION_CODES = frozenset(
    {
        "authorization_required",
        "connection_authorization_required",
        "connection_required",
        "connection_unusable",
        "connection_unverified",
        "oauth_required",
        "permission_required",
        "captcha_required",
        "account_selection_required",
        "account_changed",
        "resource_selection_required",
        "resource_ambiguous",
        "resource_not_found",
        "resource_access_denied",
        "plan_approval_required",
        "tool_output_review_required",
        "planning_retry_required",
        "operator_billing_required",
        "operator_credentials_required",
        "preflight_retries_exhausted",
        "operator_model_budget_required",
        "pilot_details_required",
        "external_submission_approval_required",
        "external_effect_uncertain",
        "final_result_unverified",
    }
)


TRANSIENT_PLANNING_FAILURES = {"rate_limited", "timeout", "provider_unavailable"}


def _exception_chain(exc: BaseException):
    seen = set()
    while exc is not None and id(exc) not in seen:
        seen.add(id(exc))
        yield exc
        exc = exc.__cause__ or exc.__context__


def direct_planning_needs_review(category: str) -> bool:
    return category not in TRANSIENT_PLANNING_FAILURES and not category.startswith("operator_")


def planning_failure_category(exc: BaseException) -> str:
    """Prefer typed provider failures to incidental words in wrapper messages."""
    from .model_limits import LIMIT_CODE

    chain = list(_exception_chain(exc))
    detail = " ".join(map(str, chain)).casefold()
    if LIMIT_CODE in detail:
        return "operator_model_budget"
    if is_model_quota_error(exc):
        return "operator_quota"
    for error in reversed(chain):
        code = getattr(error, "provider_code", None) or getattr(error, "code", None)
        if code == "session_budget_exceeded":
            return "operator_model_budget"
        if code == "authentication_error":
            return "operator_credential"
        if code == "rate_limit_exceeded":
            return "rate_limited"
        if code == "request_timeout":
            return "timeout"
        if code in ("server_overloaded", "connection_failed", "server_error", "flex_unavailable"):
            return "provider_unavailable"
        status = getattr(error, "status_code", None) or getattr(
            getattr(error, "response", None), "status_code", None
        )
        if status in (401, 403):
            return "operator_credential"
        if status == 429:
            return "rate_limited"
        if status in (408, 504) or isinstance(error, (TimeoutError, httpx.TimeoutException)):
            return "timeout"
        if isinstance(status, int) and 500 <= status < 600:
            return "provider_unavailable"
    if any(marker in detail for marker in (
        "invalid api key", "invalid_api_key", "incorrect api key", "unauthorized",
        "forbidden", "authentication failed", "ai planning is not configured",
    )):
        return "operator_credential"
    if "rate limit" in detail or "error code: 429" in detail:
        return "rate_limited"
    if any(marker in detail for marker in ("timeout", "timed out", "deadline")):
        return "timeout"
    if ("provider unavailable" in detail or "provider_temporarily_unavailable" in detail
            or any(isinstance(error, (ConnectionError, httpx.TransportError)) for error in chain)):
        return "provider_unavailable"
    if any(
        marker in detail
        for marker in (
            "invalid json",
            "schema",
            "validation",
            "could not parse",
            "must contain at most",
            "must contain at least",
            "supported text length",
        )
    ):
        return "malformed_plan"
    if any(marker in detail for marker in ("capability", "operation unavailable", "contract")):
        return "capability_drift"
    return "planner_runtime"


def _planning_action(category: str, attempt: int) -> str:
    if category == "capability_drift":
        return "rediscover_capabilities"
    if category == "malformed_plan":
        return "compact_replan" if attempt >= 2 else "repair_plan"
    if attempt >= 3:
        return "compact_replan"
    return "retry_planning"


def supervisor_state(run: WorkflowRun) -> dict:
    return recovery_mapping((run.execution_context or {}).get(SUPERVISOR_KEY))


def _failure_fingerprint(category: str, exc: BaseException) -> str:
    # A stable operational grouping without persisting private/raw provider text.
    value = f"planning:{category}:{type(exc).__module__}.{type(exc).__name__}"
    return hashlib.sha256(value.encode()).hexdigest()[:20]


async def recover_planning_failure(
    session,
    run: WorkflowRun,
    exc: BaseException,
    *,
    max_attempts: int,
    base_delay_seconds: int,
    max_delay_seconds: int,
) -> str:
    """Checkpoint and schedule the next safe planning repair.

    Returns ``scheduled``, ``internal_incident`` or ``operator_action_required``.
    The incident path is intentionally bounded: a systemic quota/configuration/code
    defect must not burn money forever, and is handed to the internal repair queue.
    """
    context = deepcopy(run.execution_context or {})
    state = recovery_mapping(context.get(SUPERVISOR_KEY))
    attempts = state.get("attempts") if isinstance(state.get("attempts"), dict) else {}
    attempt = recovery_counter(attempts.get("planning")) + 1
    category = planning_failure_category(exc)
    # Each malformed-plan attempt has already tried combined and staged model
    # routes plus local repairs. Repeating that full sequence eight times burns
    # credits without changing the schema or connector catalog.
    if category == "malformed_plan":
        # The local compilation path already performs a model repair before
        # surfacing this error. A deterministic contract mismatch cannot be
        # fixed by repeatedly replaying the same full planning sequence.
        contract_mismatch = "plan contract validation failed:" in str(exc).casefold()
        max_attempts = min(max_attempts, 1 if contract_mismatch else 3)
    fingerprint = _failure_fingerprint(category, exc)
    action = _planning_action(category, attempt)
    history = recovery_list(state.get("failure_history"))[-19:]
    history.append(
        {
            "phase": "planning",
            "category": category,
            "fingerprint": fingerprint,
            "attempt": attempt,
            "at": datetime.now(UTC).isoformat(),
        }
    )
    attempts = {**attempts, "planning": attempt}
    state = {
        **state,
        "version": SUPERVISOR_VERSION,
        "owner": "run_supervisor",
        "phase": "planning",
        "attempts": attempts,
        "failure_history": history,
        "last_failure_category": category,
        "last_action": action,
    }

    recovering_result = {
        "status": "recovering",
        "phase": "planning",
        "completed_work_preserved": True,
    }

    now = datetime.now(UTC)
    if category in {"operator_quota", "operator_model_budget", "operator_credential"}:
        from .model_limits import LIMIT_MESSAGE
        budget_limit = category == "operator_model_budget"
        message = LIMIT_MESSAGE if budget_limit else PLANNING_QUOTA_MESSAGE
        code = "operator_model_budget_required" if budget_limit else "operator_billing_required"
        action = "review_run_budget" if budget_limit else "restore_api_credits"
        reason = "planning_model_budget_exhausted" if budget_limit else "planning_api_credits_exhausted"
        if category == "operator_credential":
            code, action, reason = "operator_credentials_required", "contact_support", "planning_access_denied"
            message = "An administrator must restore AURA's planning service access. No steps ran."
        state.update(status="operator_action_required", next_attempt_at=None, last_action=action)
        context[SUPERVISOR_KEY] = state
        run.execution_context = context
        transition_run(
            run,
            RunStatus.waiting_for_action,
            reason=reason,
            actor="run-supervisor",
            phase="planning",
            supervisor_status="human_action_required",
            error=message,
            result={"status": "planning_unavailable", "completed_work_preserved": True},
            blocker={
                "kind": "human_action",
                "code": code,
                "message": message,
                "action": action,
                "retryable": False,
            },
            dispatch=None,
        )
        session.add(AuditEvent(
            workspace_id=run.workspace_id,
            run_id=run.id,
            actor="run-supervisor",
            event_type="run.planning_operator_action_required",
            payload={"phase": "planning", "category": category, "fingerprint": fingerprint},
        ))
        return "operator_action_required"
    if attempt <= max_attempts:
        delay = min(
            max_delay_seconds,
            max(base_delay_seconds, base_delay_seconds * (2 ** max(0, attempt - 1))),
        )
        from .provider_rate_limits import preserve_retry_dispatch, retry_seconds

        if category in TRANSIENT_PLANNING_FAILURES:
            for error in _exception_chain(exc):
                headers = getattr(getattr(error, "response", None), "headers", {}) or {}
                delay = max(delay, retry_seconds(getattr(error, "retry_after", None)),
                            retry_seconds(headers.get("retry-after")))
        available_at = now + timedelta(seconds=delay)
        await preserve_retry_dispatch(session, run, available_at, kind="plan")
        state.update(
            status="recovering",
            next_attempt_at=available_at.isoformat(),
            repair_incident=None,
        )
        context[SUPERVISOR_KEY] = state
        run.execution_context = context
        # Keep the persistence state planning: plan deliveries are allowed and
        # no execution dispatch can be manufactured by a generic recovery value.
        transition_run(
            run,
            RunStatus.planning,
            reason="planning_failure_recovery",
            phase="planning",
            supervisor_status="recovering",
            error=None,
            result=recovering_result,
            dispatch=None,
            blocker=None,
            available_at=available_at,
            metadata={"category": category, "attempt": attempt, "action": action},
            allow_same=True,
        )
        event_type = "run.planning_recovery_scheduled"
        outcome = "scheduled"
    else:
        state.update(
            status="operator_attention",
            next_attempt_at=None,
            repair_incident={
                "kind": "planning_recovery_exhausted",
                "status": "handoff_pending",
                "fingerprint": fingerprint,
                "required_environment": "isolated_repair_sandbox",
                "production_write_allowed": False,
            },
        )
        context[SUPERVISOR_KEY] = state
        run.execution_context = context
        transition_run(
            run,
            RunStatus.blocked,
            reason="planning_recovery_exhausted",
            phase="planning",
            supervisor_status="operator_attention",
            error=None,
            result={
                **recovering_result,
                "status": "blocked",
                "incident_queued": True,
            },
            dispatch=None,
            metadata={"category": category, "attempt": attempt, "action": action},
        )
        event_type = "run.planning_repair_incident_opened"
        outcome = "internal_incident"

    session.add(
        AuditEvent(
            workspace_id=run.workspace_id,
            run_id=run.id,
            actor="run-supervisor",
            event_type=event_type,
            payload={
                "phase": "planning",
                "category": category,
                "fingerprint": fingerprint,
                "attempt": attempt,
                "action": action,
                "outcome": outcome,
            },
        )
    )
    return outcome


def mark_supervisor_phase(run: WorkflowRun, phase: str, status: str) -> None:
    context = deepcopy(run.execution_context or {})
    state = deepcopy(context.get(SUPERVISOR_KEY) or {})
    state.update(
        version=SUPERVISOR_VERSION,
        owner="run_supervisor",
        phase=phase,
        status=status,
        updated_at=datetime.now(UTC).isoformat(),
    )
    context[SUPERVISOR_KEY] = state
    run.execution_context = context


def is_unavoidable_human_blocker(blocker: dict | None) -> bool:
    return bool(
        isinstance(blocker, dict)
        and blocker.get("kind") == "human_action"
        and blocker.get("code") in HUMAN_ACTION_CODES
    )


def pause_direct_planning_failure(
    run: WorkflowRun, scope_error: str | None = None, *, public_message: str | None = None,
) -> None:
    """End a failed direct LLM attempt without an agent repair loop."""
    message = public_message or (f"AURA's orchestrator blocked this plan: {scope_error} No action started."
               if scope_error else
        "AURA couldn't prepare the actions for this plan. "
        "Nothing has started. Please try again."
    )
    transition_run(
        run,
        RunStatus.waiting_for_action,
        reason="orchestrator_blocked_unrequested_write" if scope_error else "direct_llm_plan_needs_retry",
        actor="orchestrator" if scope_error else "plan-builder",
        phase="planning",
        supervisor_status="human_action_required",
        error=message,
        result={"status": "planning_unavailable"},
        blocker={
            "kind": "human_action",
            "code": "planning_retry_required",
            "message": message,
            "action": "retry_planning",
            "retryable": True,
        },
        dispatch=None,
    )


def public_run_projection(run: WorkflowRun, blocker: dict | None) -> dict:
    """Return the only run state technical users should need to understand."""
    state = supervisor_state(run)
    # Terminal persistence state is authoritative. Retained recovery history
    # must not turn a completed run back into an endless recovering screen.
    if run.status in {RunStatus.completed, RunStatus.cancelled}:
        return {
            "public_status": run.status.value,
            "public_error": None,
            "public_blocker": None,
            "supervisor": {
                "owner": "run_supervisor",
                "phase": "delivery" if run.status == RunStatus.completed else state.get("phase"),
                "status": run.status.value,
                "completed_work_preserved": True,
                "browser_independent": True,
            },
        }
    autonomy = (run.execution_context or {}).get("__aura_autonomy__") or {}
    transition = state.get("last_transition") or {}
    failed_step = (run.result or {}).get("failed_step") or {}
    if (
        run.status == RunStatus.waiting_for_action
        and transition.get("reason") in {
            "provider_result_review_rejected", "recorded_result_review_incomplete"
        }
        and failed_step.get("id")
    ):
        # The write receipt is saved, but no retry is queued. Give the user a
        # way to recheck that receipt without submitting the write a second time.
        from .review_failures import MESSAGES

        message = MESSAGES.get(failed_step.get("review_failure_code"),
            "The provider action was recorded, but AURA could not verify its result.")
        return {
            "public_status": "blocked",
            "public_error": None,
            "public_blocker": {
                "kind": "operator_action",
                "code": "recorded_result_needs_review",
                "message": message,
                "action": "recheck_saved_result",
                "step_id": failed_step["id"],
                "retryable": True,
            },
            "supervisor": {
                "owner": "run_supervisor",
                "phase": "verification",
                "status": "operator_attention",
                "completed_work_preserved": True,
                "browser_independent": True,
            },
        }
    if (
        run.status in {RunStatus.waiting_for_action, RunStatus.failed, RunStatus.blocked}
        and autonomy.get("handoff_reason_code")
        and not autonomy.get("next_attempt_at")
        and not is_unavoidable_human_blocker(blocker)
    ):
        # Bounded delivery has ended. An operator-attention supervisor flag
        # must not hide this terminal handoff behind an endless "recovering" UI.
        return {
            "public_status": "blocked",
            "public_error": None,
            "public_blocker": blocker or {
                "kind": "operator_action",
                "code": "recovery_budget_exhausted",
                "message": "AURA stopped automatic recovery. Completed work is saved.",
                "action": "inspect_run",
                "retryable": False,
            },
            "supervisor": {
                "owner": "run_supervisor",
                "phase": state.get("phase") or "execution",
                "status": "operator_attention",
                "completed_work_preserved": True,
                "browser_independent": True,
            },
        }
    incident = state.get("repair_incident")
    incident_status = incident.get("status") if isinstance(incident, dict) else None
    unavoidable = is_unavoidable_human_blocker(blocker)
    stopped = run.status in {RunStatus.failed, RunStatus.blocked, RunStatus.waiting_for_action}
    active_repair = stopped and incident_status in {"diagnosing", "repairing", "testing", "canary"}
    if stopped and not unavoidable and not active_repair:
        planning = state.get("phase") == "planning" or (not state.get("phase") and not run.plan_approved)
        return {
            "public_status": "blocked",
            "public_error": None,
            "public_blocker": {
                "kind": "operator_action",
                "code": "automatic_repair_stopped",
                "message": (
                    "Planning stopped. No steps ran. Contact support to review this run."
                    if planning else "This run stopped. Review the saved results before continuing."
                ),
                "action": "contact_support" if planning else "inspect_run",
                "retryable": False,
            },
            "supervisor": {
                "owner": "run_supervisor",
                "phase": state.get("phase") or ("planning" if planning else "execution"),
                "status": "operator_attention",
                "completed_work_preserved": True,
                "browser_independent": True,
            },
        }
    if not unavoidable and (active_repair or (
        run.status in {RunStatus.queued, RunStatus.planning, RunStatus.running, RunStatus.recovering}
        and state.get("status") == "recovering"
    )):
        return {
            "public_status": "recovering",
            "public_error": None,
            "public_blocker": None,
            "supervisor": {
                "owner": "run_supervisor",
                "phase": state.get("phase") or ("execution" if run.plan_approved else "planning"),
                "status": "recovering",
                "attempt": recovery_counter(
                    (state.get("attempts") or {}).get(state.get("phase"))
                    if isinstance(state.get("attempts"), dict)
                    else None
                ),
                "completed_work_preserved": True,
                "browser_independent": True,
            },
        }
    return {
        "public_status": run.status.value,
        "public_error": run.error,
        "public_blocker": blocker,
        "supervisor": {
            "owner": "run_supervisor",
            "phase": state.get("phase"),
            "status": state.get("status") or "active",
            "completed_work_preserved": True,
            "browser_independent": True,
        },
    }
