import json
from types import SimpleNamespace as NS

import pytest
from sqlalchemy import select

from app import agent_runtime, replanning
from app import workflow_controller as control
from app.config import get_settings
from app.models import (
    AuditEvent,
    CapabilityManifest,
    RunStatus,
    RunStep,
    StepAttempt,
    StepStatus,
    ToolConnection,
    WorkflowRun,
)
from app.presentation_content import PRESENTATION_SCHEMA
from app.reliability import CallBudget, model_budget
from app.run_supervisor import transition_run
from app.schemas import StepRepair


@pytest.fixture(autouse=True)
def active(monkeypatch):
    monkeypatch.setattr(get_settings(), "agent_managed_execution_enabled", True)
    monkeypatch.setattr(get_settings(), "planner_mode", "llm")
    monkeypatch.setattr(get_settings(), "openai_api_key", "test-key")
    token = control.checkpoint.set(None)
    yield
    control.checkpoint.reset(token)


def read(index):
    return RunStep(id=str(index), step_key=f"source_{index}", position=index, tool_slug="notion",
                   operation="notion.search", arguments={"query": str(index)}, depends_on=[],
                   status=StepStatus.pending, dependency_mode="all_succeeded")


async def test_decisions_observe_accepted_evidence_and_respect_approved_order(runtime, monkeypatch):
    steps = [read(i) for i in range(4)]
    steps[-1].consequential = True
    steps[-1].operation = "gmail.send"
    states = []

    async def decide(agent, payload, **kwargs):
        assert agent.model == get_settings().workflow_model
        states.append(json.loads(control.controller_input(payload)))
        return {"key": "source_2" if len(states) == 1 else "source_3"}

    monkeypatch.setattr(agent_runtime, "_run", decide)
    async with runtime() as session:
        run = await session.get(WorkflowRun, "run")
        run.plan = {"steps": [{} for _ in steps]}
        run.execution_context = {"__aura_tool_output_review__": {"review_between_tools": False}}
        order = []
        async for step in control.next_steps(session, run, steps, True):
            order.append(step.position)
            step.status = StepStatus.completed
            step.output = {"provider_result": {"items": ["private record"]},
                           "critic": {"action": "accept", "reasons": ["Found one source"]}}
        assert order == [2, 0, 1, 3]
        assert [s.position for s in steps] == [0, 1, 2, 3]
        assert states[1]["workflow_checkpoint"]["objective"] == run.prompt
        assert states[1]["workflow_checkpoint"]["progress"][2]["counts"] == {"items": 1}
        assert "private record" not in str(states)
        assert "source_3" not in states[0]["options"]
        assert [x.payload["source"] for x in session.new] == ["controller", "approved_order_fallback"]


@pytest.mark.parametrize("barrier", ["receipt", "approval", "dependency", "attempt", "gate", "condition"])
def test_ordering_stops_at_barriers(barrier):
    steps = [read(i) for i in range(3)]
    plan = [{}, {}, {}]
    if barrier == "receipt":
        steps[1].output = {"provider_result": {}}
    if barrier == "approval":
        steps[1].approval_id = "pending"
    if barrier == "dependency":
        steps[1].depends_on = ["source_0"]
    if barrier == "gate":
        plan[1]["review_checkpoint"] = "output"
    if barrier == "condition":
        steps[1].condition = {"path": "steps.source_0"}
    candidates = control.ready_reads(steps, plan, set(), {"1"} if barrier == "attempt" else set())
    assert list(candidates) == ["source_0"]


async def test_budget_reserves_verification_and_write_requires_decision(runtime, monkeypatch):
    async def unavailable(*args, **kwargs):
        raise TimeoutError

    monkeypatch.setattr(agent_runtime, "_run", unavailable)
    token = model_budget.set(CallBudget(0, 2))
    try:
        async with runtime() as session:
            run = await session.get(WorkflowRun, "run")
            assert await control.choose(session, run, "read_recovery", {"fallback": {}, "replan": {}}) == "fallback"
            assert next(iter(session.new)).payload["source"] == "budget_fallback"
            directive, source = await agent_runtime.prepare_execution_directive(
                run.prompt, run.plan["steps"][0], {"title": "Example"}, "writer")
            assert source == "controller_unavailable"
            assert directive.action == "escalate"
    finally:
        model_budget.reset(token)


def slides_manifest():
    return {"provider_type": "pipedream", "capabilities": [{
        "name": "google-slides.create-presentation", "permission_scope": "write",
        "requires_approval": True, "input_schema": {"type": "object",
        "properties": {"presentation": PRESENTATION_SCHEMA}}, "output_schema": {"type": "object"},
    }]}


@pytest.mark.parametrize("block", ["uncertain", "receipt", "prior_unknown", "excluded", "cancel", None])
async def test_direct_repair_never_silently_switches_a_write(runtime, monkeypatch, block):
    monkeypatch.setattr(replanning, "SessionLocal", runtime)
    async with runtime() as session:
        run = await session.get(WorkflowRun, "run")
        run.prompt = "Build an editable slide deck"
        run.inputs = {"excluded_tool_families": ["google-slides"]} if block == "excluded" else {}
        args = {"title": "Growth", "layout": "slides",
                "phases": [{"title": "Launch", "period": "Q1", "items": ["Research"]}]}
        step = await session.get(RunStep, "step")
        step.tool_slug, step.operation, step.arguments = "canva", "canva.presentation.create", args
        step.status = StepStatus.failed
        if block == "receipt":
            step.output = {"provider_result": {"job": {"id": "existing"}}}
        spec = {**run.plan["steps"][0], "tool_slug": step.tool_slug, "arguments": args,
                "operation": step.operation, "expected_output": "A populated deck"}
        run.plan = {**run.plan, "steps": [spec]}
        transition_run(run, RunStatus.waiting_for_action, reason="step_recovery_exhausted",
                       actor="test", dispatch=None)
        tool = await session.get(ToolConnection, "tool")
        tool.slug, tool.allowed_operations = "google-slides", ["google-slides.create-presentation"]
        (await session.get(CapabilityManifest, "manifest")).manifest = slides_manifest()
        error = "[uncertain_write] timeout" if block == "uncertain" else "[invalid_request] rejected"
        errors = ["[uncertain_write] timeout", error] if block == "prior_unknown" else [error]
        for index, detail in enumerate(errors):
            session.add(StepAttempt(workspace_id="w", run_id=run.id, step_id=step.id, status="failed",
                                    tool_slug=step.tool_slug, operation=step.operation, error=detail,
                                    attempt_number=index + 1))
        session.add(AuditEvent(workspace_id="w", run_id=run.id, actor="executor",
                               event_type="step.recovery_exhausted",
                               payload={"step_id": step.id, "internal_error": error}))
        await session.commit()

    async def propose(agent, payload):
        assert block in {None, "cancel", "excluded"}
        if block == "excluded":
            assert payload["reviewable_alternative"] is None
        if block == "cancel":
            async with runtime() as session:
                (await session.get(WorkflowRun, "run")).cancellation_requested = True
                await session.commit()
        return StepRepair(tool_slug="google-slides", operation="google-slides.create-presentation",
                          arguments={"presentation": args}, reason="Keep the approved content")

    monkeypatch.setattr(replanning, "_run", propose)
    assert await replanning.maybe_replan_run("run", "w") is (block is None)
    async with runtime() as session:
        run = await session.get(WorkflowRun, "run")
        assert run.plan_approved is (block is not None)
        assert run.plan["steps"][0]["tool_slug"] == ("canva" if block else "google-slides")
        if not block:
            assert run.status == RunStatus.awaiting_approval
            assert run.execution_context["__aura_write_repairs__"]["step"]["status"] == "proposed"
        assert len((await session.scalars(select(StepAttempt))).all()) == len(errors)


def test_no_switch_when_canva_required_or_downstream_needs_job():
    spec = {"tool_slug": "canva", "operation": "canva.presentation.create", "consequential": True,
            "arguments": {"layout": "slides"}}
    run = NS(plan={"steps": [spec]}, prompt="Use Canva")
    params = (run, NS(position=0, step_key="deck"), {"google-slides": slides_manifest()},
              [{"slug": "google-slides", "allowed_operations": ["google-slides.create-presentation"]}])
    assert replanning.presentation_alternative(*params) is None
    run.prompt = "Make slides"
    run.plan["steps"].append({"arguments": {"job": "{{steps.deck.job.id}}"}})
    assert replanning.presentation_alternative(*params) is None


@pytest.mark.parametrize("category,action", [
    ("timeout", None), ("provider_unavailable", None), ("rate_limited", "retry_step"),
])
async def test_selected_replan_honors_quota_deadline(runtime, category, action):
    from app.autonomous_delivery import _autonomy, _safe_options

    async with runtime() as session:
        run = await session.get(WorkflowRun, "run")
        step = await session.get(RunStep, "step")
        step.status, step.consequential, step.operation = StepStatus.failed, False, "notion.search"
        options = await _safe_options(session, run, [step], _autonomy({}), {
            "category": category, "fingerprint": "failure", "requested_replan": True,
        })
        assert (options[0].action if options else None) == action
