"""One provider-precision snapshot per rolling count, including review retries."""
import re
from datetime import UTC, datetime, timedelta


def count_window(prompt: str, now: datetime) -> dict:
    if not re.search(r"\b(count|how many)\b", prompt, re.IGNORECASE):
        return {}
    hours = re.findall(r"\b(?:last|past|previous)\s+([1-9]\d{0,3})\s+hours?\b", prompt, re.IGNORECASE)
    if len(hours) != 1 or re.search(r"\b(?:at execution|at delivery|as of completion)\b", prompt, re.IGNORECASE):
        return {}
    if now.tzinfo is None:
        raise ValueError("Count reference must be timezone-aware")
    end = now.astimezone(UTC).replace(microsecond=0)
    start = end - timedelta(hours=int(hours[0]))
    return {
        "start_utc": start.isoformat(), "end_utc": end.isoformat(),
        "start_epoch_seconds": int(start.timestamp()), "end_epoch_seconds": int(end.timestamp()),
    }


def review_window(prompt: str, plan: dict) -> dict:
    window = (plan.get("planning_artifacts") or {}).get("count_window")
    if not isinstance(window, dict):
        return {}
    try:
        expected = count_window(prompt, datetime.fromisoformat(window["end_utc"]))
        return expected if expected == window else {}
    except (ValueError, TypeError, KeyError, OverflowError):
        return {}
