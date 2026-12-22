import copy
import json

import pytest

from app import agent_runtime
from app.model_inputs import ModelInputTooLarge, bounded_input, canonical_review_artifacts, encoded
from app.reliability import BudgetExceeded


@pytest.mark.parametrize("provider", ["notion", "calendar", "crm"])
async def test_large_final_review_reads_once_and_reuses_only_unchanged_evidence(monkeypatch, provider):
    calls = []
    artifacts = [{"step_id": "step", "critic": {"action": "accept"}, "operation": provider + ".read",
                  "provider_result": {"content": "source " * 16000, "last_fact": "Final milestone"}}]
    original = copy.deepcopy(artifacts)
    async def run(agent, payload, **kwargs):
        calls.append(agent.name)
        if agent.name == "Evidence Reader":
            return {"relevant_evidence": "Accepted step: step. Full roadmap including Final milestone."}
        if agent.name == "Unified Response Synthesizer Agent":
            return {"summary": "Roadmap", "deliverable": "Final milestone", "validation_passed": True}
        assert "evidence_summaries" in payload["accepted_artifacts"]
        return {"status": "unverified", "reasons": ["Semantic review remains independent"]}
    monkeypatch.setattr(agent_runtime, "_run", run)
    evidence, cache, hit = await agent_runtime.prepare_final_review("Summarize all milestones", {}, artifacts)
    readers = calls.count("Evidence Reader")
    assert readers > 1 and not hit
    synthesis = await agent_runtime.synthesize_result("Summarize all milestones", artifacts, evidence)
    verdict = await agent_runtime.verify_outcome("Summarize all milestones", {}, artifacts, synthesis.model_dump(), evidence)
    # An inconclusive verdict gets one more review, without another source read or synthesis.
    assert calls[readers:] == [
        "Unified Response Synthesizer Agent", "Workflow Outcome Verifier", "Workflow Outcome Verifier",
    ]
    assert calls.count("Evidence Reader") == readers
    calls_before_cache_hit = calls.copy()
    assert verdict.status == "unverified"  # Reuse never turns evidence into a cached approval.
    _, _, hit = await agent_runtime.prepare_final_review("Summarize all milestones", {}, artifacts, cache)
    assert hit and calls == calls_before_cache_hit
    artifacts[0]["provider_result"]["last_fact"] = "Changed milestone"
    _, _, hit = await agent_runtime.prepare_final_review("Summarize all milestones", {}, artifacts, cache)
    assert not hit and calls.count("Evidence Reader") > readers
    assert original[0]["provider_result"]["last_fact"] == "Final milestone"


async def test_small_final_review_needs_only_two_model_calls(monkeypatch):
    calls = []
    artifacts = [{"step_id": "step", "critic": {"action": "accept"}, "provider_result": {"id": "record"}}]
    async def run(agent, payload, **kwargs):
        calls.append(agent.name)
        if agent.name == "Unified Response Synthesizer Agent":
            return {"summary": "Done", "deliverable": "record", "validation_passed": True}
        return {"status": "verified", "evidence_step_ids": ["step"]}
    monkeypatch.setattr(agent_runtime, "_run", run)
    evidence, cache, _ = await agent_runtime.prepare_final_review("Read record", {}, artifacts)
    synthesis = await agent_runtime.synthesize_result("Read record", artifacts, evidence)
    verdict = await agent_runtime.verify_outcome("Read record", {}, artifacts, synthesis.model_dump(), evidence)
    assert len(calls) == 2 and not cache and verdict.status == "verified"


async def test_synthesis_includes_future_suggestions_without_an_extra_model_call(monkeypatch):
    calls = []

    async def run(agent, payload, **kwargs):
        calls.append(agent.name)
        return {
            "summary": "Briefing created",
            "deliverable": "The verified briefing is ready.",
            "next_steps": ["Summarize the briefing for the team", "Compare it with last week's briefing"],
        }

    monkeypatch.setattr(agent_runtime, "_run", run)
    result = await agent_runtime.synthesize_result("Create a briefing", [{
        "step_id": "doc", "operation": "docs.create", "provider_result": {"id": "doc-1"},
    }])

    assert result.model_dump(mode="json")["next_steps"] == [
        "Summarize the briefing for the team", "Compare it with last week's briefing",
    ]
    assert calls == ["Unified Response Synthesizer Agent"]


async def test_eight_docs_final_review_keeps_full_text_and_completed_write(monkeypatch):
    artifacts = []
    for index in range(8):
        content = (f"Document {index} source fact. " * 180)
        artifacts.append({
            "step_id": f"read-{index}", "operation": "google-docs.get-document",
            "critic": {"action": "accept"}, "outcome_check": {"status": "verified"},
            "provider_result": {"ret": {"documentId": f"doc-{index}",
                "title": f"Source {index}", "textContent": content,
                "tabs": [{"documentTab": {"body": {"content": content}}}]},
                "exports": {"$summary": "Get Document"}},
        })
    artifacts.append({
        "step_id": "created", "operation": "google-docs.create-document",
        "critic": {"action": "accept"}, "outcome_check": {"status": "verified"},
        "provider_result": {"ret": {"documentId": "briefing-id", "title": "Monday Briefing Draft"}},
    })
    original = copy.deepcopy(artifacts)

    async def unexpected(*args, **kwargs):
        raise AssertionError("Duplicated Docs bodies should not require chunk readers")

    monkeypatch.setattr(agent_runtime, "_run", unexpected)
    evidence, _, hit = await agent_runtime.prepare_final_review("Create briefing", {}, artifacts)
    assert not hit
    assert len(evidence) == 9
    assert evidence[7]["provider_result"]["ret"]["textContent"] == original[7]["provider_result"]["ret"]["textContent"]
    assert "tabs" not in evidence[7]["provider_result"]["ret"]
    assert evidence[-1]["provider_result"] == original[-1]["provider_result"]
    assert evidence[-1]["outcome_check"]["status"] == "verified"
    assert artifacts == original


async def test_researched_report_review_interns_json_sources_without_losing_evidence(monkeypatch):
    pages = [{"url": f"https://example.com/product-{index}",
              "text": f"Product {index} full factual evidence. " * 600,
              "last_fact": f"Unique final fact {index}"} for index in range(3)]
    artifacts = [{"step_id": f"read-{index}", "operation": "web.page.read",
                  "critic": {"action": "accept"}, "outcome_check": {"status": "verified"},
                  "provider_result": page} for index, page in enumerate(pages)]
    sources = [{"id": f"source_{index}", "title": f"Product {index}", "content": encoded(page)}
               for index, page in enumerate(pages)]
    artifacts.append({"step_id": "report", "operation": "report.compose",
                      "critic": {"action": "accept"}, "outcome_check": {"status": "verified"},
                      "resolved_arguments": {"sources": sources},
                      "provider_result": {"body": "Full report with all citations and limitations.",
                                          "status": "draft", "sources": sources}})
    original = copy.deepcopy(artifacts)
    with pytest.raises(ModelInputTooLarge):
        bounded_input({"accepted_artifacts": artifacts})

    async def unexpected(*args, **kwargs):
        raise AssertionError("Duplicate JSON encodings should not require evidence readers")

    monkeypatch.setattr(agent_runtime, "_run", unexpected)
    evidence, _, _ = await agent_runtime.prepare_final_review("Compare the products", {}, artifacts)
    for index, source in enumerate(evidence[-1]["provider_result"]["sources"]):
        assert encoded(source["content"]) == original[-1]["provider_result"]["sources"][index]["content"]
        assert source["content"] == pages[index]
        assert source["content_encoding"] == "canonical_json"
    assert evidence[:-1] == original[:-1]
    assert evidence[-1]["provider_result"]["body"] == original[-1]["provider_result"]["body"]
    assert evidence[-1]["outcome_check"] == {"status": "verified"}
    assert artifacts == original


def test_final_report_projection_preserves_noncanonical_and_unrelated_sources():
    for content in ["Plain source text", '{"fact":1,"fact":2}', '{ "fact": 1 }', '"text"']:
        artifact = {"operation": "report.compose", "provider_result": {"sources": [{"content": content}]}}
        assert canonical_review_artifacts([artifact]) == [artifact]
    artifact = {"operation": "sheets.append", "resolved_arguments": {
        "sources": [{"content": json.dumps({"fact": "exact write value"})}]}}
    assert canonical_review_artifacts([artifact]) == [artifact]


@pytest.mark.parametrize("status", [400, 401, 403, 404])
async def test_permanent_model_failures_do_not_retry_or_sleep(monkeypatch, status):
    calls = []
    class Error(Exception):
        status_code = status
    async def run(*args, **kwargs):
        calls.append(1)
        raise Error("Model configuration unavailable")
    async def sleep(*args):
        raise AssertionError("Permanent failure should not sleep and retry")
    monkeypatch.setattr(agent_runtime, "_run", run)
    monkeypatch.setattr(agent_runtime.asyncio, "sleep", sleep)
    result = await agent_runtime.synthesize_result("Summarize", [])
    assert not result.validation_passed and len(calls) == 1


def test_budget_is_not_retryable_but_transient_failures_remain_retryable():
    assert agent_runtime._stop_model_retry(BudgetExceeded())
    for status in [408, 429, 500, 503]:
        exc = Exception()
        exc.status_code = status
        assert not agent_runtime._stop_model_retry(exc)


async def test_verifier_output_is_bound_to_actual_receipts(monkeypatch):
    from jsonschema import Draft202012Validator
    async def run(agent, payload, **kwargs):
        schema = agent.output_type.json_schema()
        valid = {"status": "verified", "evidence_step_ids": ["receipt-1"], "reasons": [], "required_fixes": []}
        validator = Draft202012Validator(schema)
        assert validator.is_valid(valid)
        assert not validator.is_valid({**valid, "evidence_step_ids": ["plan-step-name"]})
        assert not validator.is_valid({**valid, "evidence_step_ids": []})
        assert payload["accepted_evidence_index"][0]["step_id"] == "receipt-1"
        return valid
    monkeypatch.setattr(agent_runtime, "_run", run)
    result = await agent_runtime.verify_outcome("Summarize", {}, [
        {"step_id": "receipt-1", "operation": "notion.read", "critic": {"action": "accept"}}])
    assert result.status == "verified"
