import base64
from types import SimpleNamespace
from unittest.mock import AsyncMock
from urllib.parse import parse_qs, urlsplit

import pytest

from app import agent_runtime, gmail_count
from app.pipedream_connect import PipedreamConnectError
from app.schemas import OutcomeVerification, UnifiedDeliverable

OP = "gmail.find-email"
CAP = {"name": OP, "permission_scope": "read", "requires_approval": False,
       "metadata": {"connector_broker": {"provider": "gmail"}}}
PROMPT = "Using my connected Gmail account, count unread inbox messages received in the last 24 hours. Return only the count, or clearly label an estimate if the API cannot provide an exact count. Read-only, without modifying any messages."


def broker(*pages):
    return SimpleNamespace(settings=SimpleNamespace(pipedream_project_id="test"),
                           verify_account=AsyncMock(return_value={"ok": True}),
                           _request=AsyncMock(side_effect=pages))


def test_count_selector_preserves_scope():
    args = {"q": "is:unread in:inbox newer_than:1d", "maxResults": 100}
    assert gmail_count.count_query(PROMPT, OP, CAP, args) == args["q"]
    current_args = {**args, "format": "metadata", "fields": ["subject", "sender", "date"],
                    "includeSpamTrash": False, "labelIds": ["INBOX", "UNREAD"],
                    "bodyChars": 5000, "includeLinks": True}
    assert gmail_count.count_query(PROMPT, OP, CAP, current_args) == args["q"]
    assert gmail_count.count_query(PROMPT, OP, CAP, {**current_args, "labelIds": ["Client/Name"]}) is None
    assert gmail_count.count_query("Find emails and summarize them", OP, CAP, args) is None
    assert gmail_count.count_query(PROMPT, OP, {**CAP, "permission_scope": "write"}, args) is None
    assert gmail_count.count_query(PROMPT, OP, CAP, {**args, "extra": True}) is None


async def test_complete_count_uses_paginated_ids_and_exact_query():
    query = "is:unread in:inbox newer_than:1d"
    client = broker({"messages": [{"id": "first"}], "nextPageToken": "next",
                     "resultSizeEstimate": 20},
                    {"messages": [{"id": "second"}], "resultSizeEstimate": 20})
    result = await gmail_count.execute(
        client, "owner", "acct", query, label_ids=["INBOX", "UNREAD"],
        include_spam_trash=False,
    )
    assert result["collection_evidence"]["matched_count"] == 2
    assert result["collection_evidence"]["count_kind"] == "exact"
    assert result["collection_evidence"]["pagination_complete"] is True
    call = client._request.await_args
    assert call.args[0] == "GET"
    encoded = call.args[1].split("/proxy/")[1]
    target = base64.urlsafe_b64decode(encoded + "=" * (-len(encoded) % 4)).decode()
    assert urlsplit(target).netloc == "gmail.googleapis.com"
    assert parse_qs(urlsplit(target).query)["q"] == [query]
    assert parse_qs(urlsplit(target).query)["pageToken"] == ["next"]
    assert parse_qs(urlsplit(target).query)["labelIds"] == ["INBOX", "UNREAD"]
    assert parse_qs(urlsplit(target).query)["includeSpamTrash"] == ["false"]
    client.verify_account.assert_awaited_once_with("owner", "gmail", "acct")


async def test_bound_preserves_estimate_and_never_claims_exact(monkeypatch):
    monkeypatch.setattr(gmail_count, "MAX_PAGES", 1)
    result = await gmail_count.execute(
        broker({"messages": [{"id": "first"}], "nextPageToken": "next",
                "resultSizeEstimate": 120}), "owner", "acct", "is:unread")
    assert result["collection_evidence"]["count_kind"] == "estimate"
    assert result["collection_evidence"]["matched_count"] == 120
    assert result["coverage_limited"] is True


async def test_empty_and_invalid_and_unauthorized():
    result = await gmail_count.execute(broker({"resultSizeEstimate": 0}), "owner", "acct", "is:unread")
    assert result["collection_evidence"]["matched_count"] == 0
    with pytest.raises(PipedreamConnectError):
        await gmail_count.execute(broker({}), "owner", "acct", "is:unread")
    client = broker()
    client.verify_account.return_value = {"ok": False}
    with pytest.raises(PipedreamConnectError):
        await gmail_count.execute(client, "owner", "acct", "is:unread")
    client._request.assert_not_awaited()


@pytest.mark.parametrize("operation", ["gmail.find-email", "google-sheets.get-spreadsheet-info",
                                      "google-calendar.create-event"])
async def test_final_review_can_repair_any_accepted_deliverable(monkeypatch, operation):
    artifacts = [{"step_id": "s1", "operation": operation, "critic": {"action": "accept"}}]
    original = UnifiedDeliverable(summary="Old", deliverable="Old", traceability=[])
    revised = UnifiedDeliverable(summary="New", deliverable="New", traceability=[])
    rejected = OutcomeVerification(status="unverified", evidence_step_ids=["s1"],
                                   required_fixes=["Include the supported result"])
    accepted = OutcomeVerification(status="verified", evidence_step_ids=["s1"])
    synth = AsyncMock(return_value=revised)
    check = AsyncMock(return_value=accepted)
    monkeypatch.setattr(agent_runtime, "synthesize_result", synth)
    monkeypatch.setattr(agent_runtime, "verify_outcome", check)
    result = await agent_runtime.recover_final_review("request", {}, artifacts, {}, original, rejected)
    assert result == (revised, accepted, True)
    assert synth.await_args.args[1] is artifacts
    assert check.await_args.args[2] is artifacts
    assert synth.await_count == check.await_count == 1


async def test_missing_receipts_and_failed_verification_are_not_overridden(monkeypatch):
    artifact = {"step_id": "s1", "critic": {"action": "accept"}}
    original = UnifiedDeliverable(summary="Original", deliverable="Original", traceability=[])
    synth = AsyncMock()
    monkeypatch.setattr(agent_runtime, "synthesize_result", synth)
    for verification in (
        OutcomeVerification(status="unverified", reasons=["Missing action"], required_fixes=["Verify action"]),
        OutcomeVerification(status="failed", evidence_step_ids=["s1"], required_fixes=["Wrong account"]),
    ):
        assert await agent_runtime.recover_final_review(
            "request", {}, [artifact], {}, original, verification) == (original, verification, False)
    synth.assert_not_awaited()
