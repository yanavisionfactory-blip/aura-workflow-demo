"""Golden contracts for browser-independent, backstage run recovery."""

from datetime import UTC, datetime

import pytest
from sqlalchemy import select
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

from app.db import Base
from app.models import DispatchIntent, RunStatus, WorkflowRun, Workspace
from app.run_supervisor import (
    HUMAN_ACTION_CODES,
    pause_direct_planning_failure,
    planning_failure_category,
    public_run_projection,
    recover_planning_failure,
    recovery_counter,
)


@pytest.fixture
async def database():
    engine = create_async_engine("sqlite+aiosqlite:///:memory:")
    async with engine.begin() as connection:
        await connection.run_sync(Base.metadata.create_all)
    factory = async_sessionmaker(engine, expire_on_commit=False)
    async with factory() as session:
        session.add(Workspace(id="workspace", name="Supervisor fixture"))
        await session.commit()
    yield factory
    await engine.dispose()


@pytest.mark.parametrize(
    "error,category",
    [
        (RuntimeError("error code: 429 rate limit"), "rate_limited"),
        (RuntimeError("Invalid JSON from planner"), "malformed_plan"),
        (
            RuntimeError(
                "canva.presentation.create.title must contain at most 50 characters"
            ),
            "malformed_plan",
        ),
        (TimeoutError("model timed out"), "timeout"),
        (RuntimeError("credit_balance_exhausted"), "operator_quota"),
        (RuntimeError("connector contract drift"), "capability_drift"),
        (RuntimeError("secret internal detail"), "planner_runtime"),
    ],
)
def test_planning_failure_taxonomy_is_stable(error, category):
    assert planning_failure_category(error) == category


@pytest.mark.parametrize(
    "value,expected",
    [
        (None, 0),
        ("invalid", 0),
        ([], 0),
        (-4, 0),
        ("3", 3),
        (10_000_000, 1_000_000),
    ],
)
def test_legacy_recovery_counters_are_safely_normalized(value, expected):
    assert recovery_counter(value) == expected


async def test_planning_failure_is_retried_without_becoming_user_failure(database):
    async with database() as session:
        run = WorkflowRun(
            id="run",
            workspace_id="workspace",
            prompt="Build a plan",
            status=RunStatus.planning,
        )
        session.add(run)
        await session.commit()

        outcome = await recover_planning_failure(
            session,
            run,
            RuntimeError("private provider trace"),
            max_attempts=3,
            base_delay_seconds=1,
            max_delay_seconds=30,
        )
        await session.commit()

        assert outcome == "scheduled"
        assert run.status == RunStatus.planning
        assert run.error is None
        assert run.result["status"] == "recovering"
        state = run.execution_context["__aura_supervisor__"]
        assert state["owner"] == "run_supervisor"
        assert state["attempts"]["planning"] == 1
        assert "private provider trace" not in str(state)
        intent = await session.scalar(select(DispatchIntent).where(DispatchIntent.run_id == run.id))
        assert intent is not None
        assert intent.kind == "plan"
        assert intent.available_at > datetime.now(UTC).replace(tzinfo=None)

        public = public_run_projection(run, None)
        assert public["public_status"] == "recovering"
        assert public["public_error"] is None
        assert public["public_blocker"] is None
        assert public["supervisor"]["browser_independent"] is True


async def test_exhausted_api_credits_stop_retries_and_show_operator_action(database):
    async with database() as session:
        run = WorkflowRun(
            id="quota-run", workspace_id="workspace", prompt="Pilot plan", status=RunStatus.planning,
        )
        session.add(run)
        await session.commit()

        outcome = await recover_planning_failure(
            session, run, RuntimeError("credit_balance_exhausted: private payload"),
            max_attempts=3, base_delay_seconds=1, max_delay_seconds=30,
        )
        await session.commit()

        assert outcome == "operator_action_required"
        assert run.status == RunStatus.waiting_for_action
        assert "OpenAI API" in run.error
        assert "private payload" not in str(run.execution_context)
        public = public_run_projection(run, run.execution_context["__aura_blocker__"])
        assert public["public_status"] == "waiting_for_action"
        assert public["public_blocker"]["code"] == "operator_billing_required"
        intent = await session.scalar(select(DispatchIntent).where(DispatchIntent.run_id == run.id))
        assert intent is None


async def test_direct_llm_failure_stops_without_scheduling_an_agent_repair(database):
    async with database() as session:
        run = WorkflowRun(id="direct-run", workspace_id="workspace",
                          prompt="Create a Canva slide", status=RunStatus.planning)
        session.add(run)
        await session.commit()

        pause_direct_planning_failure(run)
        await session.commit()

        assert run.status == RunStatus.waiting_for_action
        blocker = run.execution_context["__aura_blocker__"]
        assert blocker["code"] == "planning_retry_required"
        assert public_run_projection(run, blocker)["public_status"] == "waiting_for_action"
        assert await session.scalar(select(DispatchIntent).where(DispatchIntent.run_id == run.id)) is None


async def test_unrequested_write_is_attributed_to_orchestrator(database):
    async with database() as session:
        run = WorkflowRun(id="calendar-scope", workspace_id="workspace",
                          prompt="Read my meeting", status=RunStatus.planning)
        session.add(run)
        await session.commit()

        pause_direct_planning_failure(
            run, scope_error="Unrequested calendar write in the revised plan: calendar.create."
        )
        await session.commit()

        assert run.status == RunStatus.waiting_for_action
        assert "orchestrator blocked" in run.error
        assert "calendar.create" in run.error
        assert run.execution_context["__aura_supervisor__"]["last_transition"]["actor"] == "orchestrator"
        assert await session.scalar(select(DispatchIntent).where(DispatchIntent.run_id == run.id)) is None


def test_completed_steps_with_unverified_result_show_a_human_handoff():
    from app.main import _run_blocker
    from app.models import RunStep, StepStatus

    run = WorkflowRun(
        status=RunStatus.waiting_for_action, prompt="Draft grounded check-ins",
        plan_approved=True,
        result={"verification": {"status": "unverified"}},
        execution_context={
            "__aura_autonomy__": {"handoff_reason_code": "no_safe_recovery"},
            "__aura_supervisor__": {"status": "operator_attention"},
        },
    )
    steps = [RunStep(step_key="read", status=StepStatus.completed)]
    blocker = _run_blocker(run, steps, {}, [])
    public = public_run_projection(run, blocker)

    assert blocker["code"] == "final_result_unverified"
    assert public["public_status"] == "waiting_for_action"
    assert public["public_blocker"] == blocker


@pytest.mark.parametrize("status", [RunStatus.completed, RunStatus.cancelled])
@pytest.mark.parametrize("stale_blocker", [None, {"code": "no_safe_recovery"}])
def test_terminal_run_cannot_be_hidden_by_old_recovery_state(status, stale_blocker):
    from app.main import _run_blocker
    from app.models import RunStep, StepStatus

    run = WorkflowRun(
        status=status, plan_approved=True,
        result={"verification": {"status": "verified"}},
        execution_context={
            "__aura_autonomy__": {"handoff_reason_code": "no_safe_recovery"},
            "__aura_supervisor__": {"status": "operator_attention"},
            "__aura_blocker__": stale_blocker,
        },
    )
    steps = [RunStep(step_key="create", status=StepStatus.completed)]
    assert _run_blocker(run, steps, {}, []) is None
    # Projection also protects callers that have already derived a stale blocker.
    public = public_run_projection(run, stale_blocker)
    assert public["public_status"] == status.value
    assert public["public_blocker"] is None
    assert public["public_error"] is None
    assert public["supervisor"]["status"] == status.value


@pytest.mark.parametrize("reason", [
    "Final evidence preparation unavailable", "Outcome verification is temporarily unavailable",
])
def test_completed_actions_with_temporary_final_review_failure_offer_review_only_retry(reason):
    from app.main import _run_blocker
    from app.models import RunStep, StepStatus

    run = WorkflowRun(
        status=RunStatus.waiting_for_action, prompt="Create a Google Doc briefing",
        plan_approved=True,
        result={"verification": {
            "status": "unverified", "reasons": [reason],
        }},
        execution_context={"__aura_autonomy__": {"handoff_reason_code": "final_result_unverified"}},
    )
    steps = [RunStep(step_key="create", status=StepStatus.completed)]
    blocker = _run_blocker(run, steps, {}, [])

    assert blocker["code"] == "final_result_unverified"
    assert blocker["action"] == "retry_final_review"
    assert blocker["retryable"] is True
    assert "without repeating any action" in blocker["message"]


@pytest.mark.parametrize("fixes,retryable", [
    ([""], True), ([" \t "], True), (["", "Missing source evidence"], False),
    (["Missing source evidence"], False), ([], False),
])
def test_legacy_blank_verifier_corrections_offer_saved_review_only(fixes, retryable):
    from app.main import _run_blocker
    from app.models import RunStep, StepStatus

    run = WorkflowRun(
        status=RunStatus.waiting_for_action, prompt="Read keyword metrics",
        plan_approved=True,
        result={"verification": {
            "status": "unverified",
            "reasons": ["Accepted receipt matches the request", "Verifier identified unresolved corrections"],
            "required_fixes": fixes,
        }},
        execution_context={"__aura_autonomy__": {"handoff_reason_code": "final_result_unverified"}},
    )
    steps = [RunStep(step_key="read", status=StepStatus.completed)]
    blocker = _run_blocker(run, steps, {}, [])

    assert blocker["retryable"] is retryable
    assert blocker["action"] == ("retry_final_review" if retryable else "inspect_run")
    assert blocker.get("step_id") is None


@pytest.mark.parametrize("fix,retryable", [
    ("Final response synthesis is unavailable; review the preserved receipts and retry synthesis.", True),
    ("Missing article body", False),
])
def test_synthesis_outage_retries_saved_review_without_overriding_content_failure(fix, retryable):
    from app.main import _run_blocker
    from app.models import RunStep, StepStatus

    run = WorkflowRun(
        status=RunStatus.waiting_for_action, prompt="Review existing drafts",
        plan_approved=True,
        result={"verification": {
            "status": "unverified", "reasons": ["Final response did not pass validation"],
            "required_fixes": [fix],
        }},
        execution_context={"__aura_autonomy__": {"handoff_reason_code": "final_result_unverified"}},
    )
    blocker = _run_blocker(run, [RunStep(step_key="read", status=StepStatus.completed)], {}, [])
    assert blocker["retryable"] is retryable
    assert blocker["action"] == ("retry_final_review" if retryable else "inspect_run")


def test_exhausted_run_is_visible_as_stopped_when_no_retry_is_scheduled():
    run = WorkflowRun(
        status=RunStatus.waiting_for_action, prompt="Read Monday events",
        plan_approved=True,
        execution_context={
            "__aura_autonomy__": {"handoff_reason_code": "no_safe_recovery", "next_attempt_at": None},
            "__aura_supervisor__": {"status": "operator_attention", "phase": "execution"},
        },
    )
    blocker = {"kind": "human_action", "code": "no_safe_recovery", "action": "inspect_run"}
    projection = public_run_projection(run, blocker)

    assert projection["public_status"] == "blocked"
    assert projection["public_blocker"] == blocker
    assert projection["supervisor"]["status"] == "operator_attention"


@pytest.mark.parametrize(
    "reason", ["provider_result_review_rejected", "recorded_result_review_incomplete"]
)
def test_saved_provider_result_without_queued_retry_offers_read_only_recheck(reason):
    run = WorkflowRun(
        status=RunStatus.waiting_for_action,
        prompt="Create a Google Doc",
        plan_approved=True,
        result={"failed_step": {"id": "saved-write"}},
        execution_context={
            "__aura_supervisor__": {
                "status": "recovering",
                "phase": "verification",
                "last_transition": {"reason": reason},
            }
        },
    )

    projection = public_run_projection(run, None)

    assert projection["public_status"] == "blocked"
    assert projection["public_error"] is None
    assert projection["public_blocker"]["action"] == "recheck_saved_result"
    assert projection["public_blocker"]["step_id"] == "saved-write"
    assert projection["supervisor"]["status"] == "operator_attention"


def test_unrelated_waiting_run_is_not_offered_a_saved_result_recheck():
    run = WorkflowRun(
        status=RunStatus.waiting_for_action,
        prompt="Create a Google Doc",
        plan_approved=True,
        result={"failed_step": {"id": "saved-write"}},
        execution_context={"__aura_supervisor__": {"status": "recovering"}},
    )
    assert public_run_projection(run, None)["public_status"] == "blocked"


async def test_repeated_malformed_plans_stop_before_eight_expensive_rounds(database):
    async with database() as session:
        run = WorkflowRun(
            id="malformed-run", workspace_id="workspace", prompt="Create a document",
            status=RunStatus.planning,
            execution_context={"__aura_supervisor__": {"attempts": {"planning": 3}}},
        )
        session.add(run)
        await session.commit()

        outcome = await recover_planning_failure(
            session, run, RuntimeError("Invalid JSON when parsing model output"),
            max_attempts=8, base_delay_seconds=1, max_delay_seconds=30,
        )
        await session.commit()

        assert outcome == "internal_incident"
        assert run.status == RunStatus.blocked
        assert run.execution_context["__aura_supervisor__"]["attempts"]["planning"] == 4
        intent = await session.scalar(select(DispatchIntent).where(DispatchIntent.run_id == run.id))
        assert intent is None


async def test_repeated_contract_mismatch_stops_after_one_supervised_repair(database):
    async with database() as session:
        run = WorkflowRun(
            id="contract-run", workspace_id="workspace", prompt="Summarize my calendar",
            status=RunStatus.planning,
        )
        session.add(run)
        await session.commit()

        failure = ValueError("Plan contract validation failed: calendar.list cannot supply ['events']")
        assert await recover_planning_failure(
            session, run, failure, max_attempts=8,
            base_delay_seconds=1, max_delay_seconds=30,
        ) == "scheduled"
        await session.commit()
        assert await recover_planning_failure(
            session, run, failure, max_attempts=8,
            base_delay_seconds=1, max_delay_seconds=30,
        ) == "internal_incident"
        await session.commit()

        assert run.status == RunStatus.blocked
        assert public_run_projection(run, None)["public_status"] == "blocked"
        assert public_run_projection(run, None)["public_blocker"]["retryable"] is False
        assert run.execution_context["__aura_supervisor__"]["repair_incident"]["status"] == "handoff_pending"


async def test_planning_supervisor_changes_strategy_after_malformed_result(database):
    async with database() as session:
        run = WorkflowRun(
            id="strategy-run", workspace_id="workspace", prompt="Read inventory",
            status=RunStatus.planning,
        )
        session.add(run)
        await session.commit()
        for expected in ("repair_plan", "compact_replan"):
            assert await recover_planning_failure(
                session, run, ValueError("Plan contract validation failed"),
                max_attempts=8, base_delay_seconds=1, max_delay_seconds=30,
            ) == "scheduled"
            await session.commit()
            assert run.execution_context["__aura_supervisor__"]["last_action"] == expected
            assert run.status == RunStatus.planning


async def test_exhausted_recovery_opens_internal_incident_not_retry_ui(database):
    async with database() as session:
        run = WorkflowRun(
            id="run",
            workspace_id="workspace",
            prompt="Build a plan",
            status=RunStatus.planning,
            execution_context={
                "__aura_supervisor__": {
                    "attempts": {"planning": 2},
                    "failure_history": [],
                }
            },
        )
        session.add(run)
        await session.commit()

        outcome = await recover_planning_failure(
            session,
            run,
            RuntimeError("systemic defect"),
            max_attempts=2,
            base_delay_seconds=1,
            max_delay_seconds=30,
        )
        await session.commit()

        assert outcome == "internal_incident"
        assert run.status == RunStatus.blocked
        state = run.execution_context["__aura_supervisor__"]
        assert state["status"] == "operator_attention"
        assert state["repair_incident"]["required_environment"] == "isolated_repair_sandbox"
        assert state["repair_incident"]["production_write_allowed"] is False
        assert public_run_projection(run, None)["public_status"] == "blocked"


@pytest.mark.parametrize("code", sorted(HUMAN_ACTION_CODES))
def test_only_explicit_unavoidable_actions_reach_the_user(code):
    run = WorkflowRun(status=RunStatus.waiting_for_action, prompt="fixture")
    blocker = {"kind": "human_action", "code": code, "message": "Act", "action": "act"}

    public = public_run_projection(run, blocker)

    assert public["public_status"] == "waiting_for_action"
    assert public["public_blocker"] == blocker


@pytest.mark.parametrize(
    "blocker",
    [
        {"kind": "operator_action", "code": "operator_attention_required"},
        {"kind": "human_action", "code": "recovery_budget_exhausted"},
        {"kind": "human_action", "code": "no_safe_recovery"},
        {"kind": "human_action", "code": "governed_derivative_retry_required"},
    ],
)
def test_unscheduled_stops_are_visible_without_provider_details(blocker):
    run = WorkflowRun(status=RunStatus.failed, prompt="fixture", error="private trace")

    public = public_run_projection(run, blocker)

    assert public["public_status"] == "blocked"
    assert public["public_error"] is None
    assert public["public_blocker"]["retryable"] is False
    assert "private trace" not in str(public)


@pytest.mark.parametrize(
    "incident_status",
    ["awaiting_sandbox", "quarantined", "failed", "canary_failed", "rolled_back"],
)
def test_terminal_repair_incident_is_never_reported_as_active(incident_status):
    run = WorkflowRun(
        status=RunStatus.blocked,
        prompt="fixture",
        error="private provider error",
        execution_context={
            "__aura_supervisor__": {
                "status": "operator_attention",
                "phase": "execution",
                "repair_incident": {"status": incident_status},
            }
        },
    )

    public = public_run_projection(run, None)

    assert public["public_status"] == "blocked"
    assert public["public_error"] is None
    assert public["public_blocker"]["code"] == "automatic_repair_stopped"
    assert public["supervisor"]["status"] == "operator_attention"


@pytest.mark.parametrize("status,category", [
    (429, "rate_limited"), (503, "provider_unavailable"), (408, "timeout"),
    (403, "operator_credential"), (401, "operator_credential"),
])
def test_wrapped_http_status_overrides_generic_validation_text(status, category):
    import httpx

    outer = RuntimeError("Planner schema validation failed")
    outer.__cause__ = httpx.HTTPStatusError(
        "private", request=httpx.Request("GET", "https://example.org"), response=httpx.Response(status)
    )
    assert planning_failure_category(outer) == category


async def test_duplicate_planning_delivery_preserves_provider_deadline(database, monkeypatch):
    import httpx

    from app import orchestrator

    monkeypatch.setattr(orchestrator, "SessionLocal", database)
    async with database() as session:
        run = WorkflowRun(id="early", workspace_id="workspace", status=RunStatus.planning, prompt="test")
        session.add(run)
        await session.commit()
        exc = httpx.HTTPStatusError("private", request=httpx.Request("GET", "https://example.org"),
                                    response=httpx.Response(429, headers={"Retry-After": "90"}))
        await recover_planning_failure(session, run, exc, max_attempts=2,
                                       base_delay_seconds=1, max_delay_seconds=10)
        await session.commit()
    await orchestrator._plan_run("early", "workspace")
    async with database() as session:
        intent = (await session.scalars(select(DispatchIntent))).one()
        assert intent.kind == "plan"
        assert (intent.available_at - datetime.now(UTC).replace(tzinfo=None)).total_seconds() > 80
        run = await session.get(WorkflowRun, "early")
        assert run.execution_context["__aura_supervisor__"]["attempts"]["planning"] == 1


@pytest.mark.parametrize("exc,code", [
    (RuntimeError("AI planning is not configured"), "operator_credentials_required"),
    (RuntimeError("aura_run_model_budget_exceeded"), "operator_model_budget_required"),
])
async def test_operator_stop_never_dispatches(database, exc, code):
    async with database() as session:
        run = WorkflowRun(id="stop", workspace_id="workspace", status=RunStatus.planning, prompt="test")
        session.add(run)
        await session.commit()
        await recover_planning_failure(session, run, exc, max_attempts=2,
                                       base_delay_seconds=1, max_delay_seconds=10)
        await session.commit()
        assert run.execution_context["__aura_blocker__"]["code"] == code
        assert await session.scalar(select(DispatchIntent)) is None
