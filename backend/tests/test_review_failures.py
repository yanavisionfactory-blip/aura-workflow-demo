from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from app import agent_runtime
from app.models import RunStatus, WorkflowRun
from app.orchestrator import _partial_result
from app.review_failures import MESSAGES, review_failure
from app.run_supervisor import public_run_projection, transition_run


@pytest.mark.parametrize("code,category", [("insufficient_quota", "quota"),
    ("billing_hard_limit_reached", "quota"), ("rate_limit_exceeded", "rate_limit"),
    ("untrusted-private-payload", "rate_limit")])
async def test_critic_failure_preserves_safe_cause_for_saved_result(monkeypatch, code, category):
    class Failure(Exception):
        status_code = 429

    error = Failure(code)
    error.body = {"error": {"code": code, "message": "private provider payload"}}
    assert review_failure(error) == category
    monkeypatch.setattr(agent_runtime, "_run", AsyncMock(side_effect=error))
    monkeypatch.setattr(agent_runtime.asyncio, "sleep", AsyncMock())
    decision = await agent_runtime.critique_step({"operation": "test.create"}, {"id": "saved"})
    assert decision.action == "escalate" and decision.reasons == [MESSAGES[category]]
    step = SimpleNamespace(id="step", position=0, tool_slug="test", operation="test.create",
        output={"provider_result": {"id": "saved"}, "critic": decision.model_dump()})
    run = WorkflowRun(id="run", status=RunStatus.running, execution_context={})
    transition_run(run, RunStatus.waiting_for_action, reason="recorded_result_review_incomplete",
        result=_partial_result([], step, "Saved result needs review"), dispatch=None)
    blocker = public_run_projection(run, None)["public_blocker"]
    assert blocker["action"] == "recheck_saved_result" and blocker["retryable"]
    assert blocker["message"] == MESSAGES[category]
    assert "private" not in str(blocker)


def test_unknown_failure_code_does_not_surface_untrusted_provider_text():
    run = WorkflowRun(id="run", status=RunStatus.running, execution_context={})
    transition_run(run, RunStatus.waiting_for_action, reason="recorded_result_review_incomplete",
        result={"failed_step": {"id": "step", "review_failure_code": "private provider payload"}}, dispatch=None)
    assert "private" not in str(public_run_projection(run, None))


@pytest.mark.parametrize("case", ["quota", "rate_limit", "unavailable", "missing", "write", "policy", "connection"])
def test_saved_read_review_after_automatic_handoff(case):
    from app.main import _run_blocker
    from app.models import StepStatus

    context = {"__aura_autonomy__": {"handoff_reason_code": "no_safe_recovery"}}
    if case == "connection":
        context["__aura_blocker__"] = {"action": "connect_tool", "kind": "human_action"}
    run = WorkflowRun(id="run", status=RunStatus.waiting_for_action, plan_approved=True,
        execution_context=context, result={"failed_step": {"id": "step"}})
    reason = "Missing evidence" if case == "policy" else MESSAGES.get(case, MESSAGES["quota"])
    step = SimpleNamespace(id="step", position=0, tool_slug="google-drive", operation="drive.files.search",
        consequential=case == "write", arguments={}, status=StepStatus.failed, error=reason,
        output={"provider_result": None if case == "missing" else {"files": []},
                "critic": {"action": "escalate", "reasons": [reason]}})
    blocker = _run_blocker(run, [step], {}, [])
    if case in MESSAGES:
        public = public_run_projection(run, blocker)["public_blocker"]
        assert public["action"] == "recheck_saved_result" and public["step_id"] == step.id
        assert public["retryable"]
    else:
        assert (blocker or {}).get("action") != "recheck_saved_result"


@pytest.mark.parametrize("extra,complete", [({}, True), ({"nextPageToken": "more"}, False),
    ({"incompleteSearch": True}, False)])
def test_native_drive_review_preserves_scope_and_pagination(extra, complete):
    from app.providers import drive_review_artifact

    output = {"tool": "google-drive-composio", "operation": "drive.files.search",
              "resolved_arguments": {"query": "example"}, "provider_result": {"files": [], **extra}}
    scope = drive_review_artifact(output)["drive_search_scope"]
    assert scope == {"file_name": "example", "name_match": "exact", "trashed": False,
                     "metadata_only": True, "pagination_complete": complete, "returned_file_count": 0}
    assert "drive_search_scope" not in output
    assert "drive_search_scope" not in drive_review_artifact({**output, "provider_result": {}})
    assert "drive_search_scope" not in drive_review_artifact({**output, "tool": "unrelated"})
    output["resolved_arguments"]["name_match"] = "contains"
    assert drive_review_artifact(output)["drive_search_scope"]["name_match"] == "contains"
