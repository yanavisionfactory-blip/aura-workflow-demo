from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from pydantic import ValidationError

from app import presentation_draft as slides
from app.main import _read_retry_blocker, _run_blocker
from app.models import RunStatus, StepStatus
from app.run_supervisor import (
    SUPERVISED_DIRECT_FAILURES,
    planning_failure_category,
    public_run_projection,
)


@pytest.mark.parametrize("error, expected", [
    (TimeoutError(), "timeout"),
    (RuntimeError("rate limit"), "rate_limited"),
    (RuntimeError("aura_run_model_budget_exceeded"), "operator_model_budget"),
    (RuntimeError("insufficient_quota"), "operator_quota"),
])
def test_direct_supervision(error, expected):
    assert planning_failure_category(error) == expected
    assert expected in SUPERVISED_DIRECT_FAILURES
    assert planning_failure_category(ValueError("Unrequested write")) not in SUPERVISED_DIRECT_FAILURES


def test_direct_unavailable():
    error = RuntimeError("temporary outage")
    error.status_code = 503
    assert planning_failure_category(error) in SUPERVISED_DIRECT_FAILURES


def failed_read():
    run = SimpleNamespace(status=RunStatus.waiting_for_action, plan_approved=True,
                          prompt="Prepare a draft", result={}, error=None,
                          execution_context={"__aura_autonomy__": {"handoff_reason_code": "no_safe_recovery"}})
    step = SimpleNamespace(id="draft", tool_slug="aura", operation="report.compose",
                           status=StepStatus.failed, consequential=False, output={}, error=None, arguments={})
    return run, step


@pytest.mark.parametrize("handoff", [True, False])
def test_dispatched_composition_is_not_an_uncertain_write(handoff):
    run, step = failed_read()
    if not handoff:
        run.execution_context = {}
    blocker = _run_blocker(run, [step], {}, [], {step.id})
    assert blocker["action"] == "retry_step" and blocker["step_id"] == step.id
    assert public_run_projection(run, blocker)["public_blocker"] == blocker


def test_no_retry_for_receipt_auth_or_write():
    run, step = failed_read()
    step.tool_slug, step.operation = "google-drive", "google-drive.search-files"
    assert _read_retry_blocker(run, step, "no_safe_recovery")["retryable"]
    assert _read_retry_blocker(run, step, "connection_authorization_required") is None
    step.output = {"provider_result": {}}
    assert _read_retry_blocker(run, step, None) is None
    step.output = {}
    del step.consequential
    assert _read_retry_blocker(run, step, None) is None
    step.consequential = True
    assert _read_retry_blocker(run, step, None) is None
    step.tool_slug, step.operation = "gmail", "gmail.send"
    run.execution_context = {}
    assert _run_blocker(run, [step], {}, [], {step.id})["code"] == "external_effect_uncertain"


async def test_invalid_slide_repaired_then_proofread(monkeypatch):
    draft = slides.PresentationDraft(
        title="Música", subtitle="Proposta", limitations=["Pilot only"],
        phases=[{"period": "Hoje", "title": "Café", "items": ["Quer ouvir uma amostra?"], "source_ids": ["s"]}],
    )
    with pytest.raises(ValidationError) as invalid:
        slides.PresentationDraft.model_validate({**draft.model_dump(), "title": "private" * 20})
    generate = AsyncMock(side_effect=[invalid.value, (draft, None), (slides.EditorialReview(issues=[]), None)])
    monkeypatch.setattr(slides, "_generate", generate)
    source = SimpleNamespace(id="s", model_dump=lambda: {"id": "s"})
    request = SimpleNamespace(public_sources=[], sources=[source], model_dump=lambda **kw: {},
                              synthetic=False, title="Café", user_request="Pitch", instructions="In Portuguese")
    result = await slides.compose_presentation(request)
    assert result["presentation"]["title"] == "Música"
    feedback = generate.await_args_list[1].args[2]["editor_feedback"][0]
    assert "title: string_too_long" in feedback and "private" not in feedback
    assert generate.await_args_list[2].args[0] == "Presentation Editor"
