from datetime import UTC, datetime

from app.count_window import count_window, review_window

PROMPT = "Count unread emails in the last 24 hours"
NOW = datetime(2026, 12, 28, 2, 56, 32, 490232, tzinfo=UTC)


def test_rolling_snapshot_survives_approval_and_review():
    window = count_window(PROMPT, NOW)
    assert window["end_utc"] == "2026-12-28T02:56:32+00:00"
    assert window["start_utc"] == "2026-12-27T02:56:32+00:00"
    assert window["end_epoch_seconds"] - window["start_epoch_seconds"] == 86400
    plan = {"planning_artifacts": {"count_window": window}}
    assert review_window(PROMPT, plan) == window
    assert not review_window("Count the last 48 hours", plan)
    assert not review_window(PROMPT, {})
    window["start_epoch_seconds"] += 1
    assert not review_window(PROMPT, plan)


def test_unrelated_and_multi_window_requests_are_unchanged():
    for prompt in ["Read recent messages", "Count tickets today", "Count the last 24 hours at delivery",
                   "Compare count over the past 24 hours with the previous 48 hours"]:
        assert not count_window(prompt, NOW)


def test_review_reuses_planning_context_even_after_midnight():
    from app.agent_runtime import count_temporal_context

    prompt = "How many tickets were opened in the past 48 hours?"
    plan = {"planning_artifacts": {"count_window": count_window(prompt, NOW)}}
    review = count_temporal_context(prompt, plan)
    assert review["current_time_utc"] == plan["planning_artifacts"]["count_window"]["end_utc"]
    assert review["count_window"] == plan["planning_artifacts"]["count_window"]
    assert "count_window" not in count_temporal_context(prompt, {})
