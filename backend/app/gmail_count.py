"""Complete the existing Gmail search for explicitly count-only requests."""
import base64
import re
from urllib.parse import quote, urlencode

MAX_PAGES = 10


def count_query(prompt, operation, capability, arguments):
    if (operation != "gmail.find-email" or capability.get("name") != operation
            or capability.get("permission_scope") != "read"
            or capability.get("requires_approval")
            or (capability.get("metadata", {}).get("connector_broker", {}).get("provider")
                != "gmail")
            or set(arguments) - {"q", "maxResults", "withTextPayload", "format",
                                 "fields", "bodyChars", "includeLinks", "labelIds",
                                 "includeSpamTrash"}):
        return None
    # Only replace the normal action when the requested output is exclusively
    # a count, not when later steps might depend on message bodies or samples.
    if not (re.search(r"\b(?:count|how many)\b", prompt, re.IGNORECASE)
            and re.search(r"\b(?:emails?|messages?)\b", prompt, re.IGNORECASE)
            and re.search(r"\b(?:return|report|give|show)\s+only\s+(?:the\s+)?count\b", prompt, re.IGNORECASE)
            and not re.search(r"\b(?:first|top|up to|at most|limit to|sample)\b", prompt, re.IGNORECASE)):
        return None
    labels = arguments.get("labelIds") or []
    if not isinstance(labels, list) or any(
        not isinstance(label, str) or not re.fullmatch(
            r"(?:INBOX|UNREAD|STARRED|IMPORTANT|SENT|DRAFT|SPAM|TRASH|CATEGORY_[A-Z]+|Label_[0-9]+)", label
        ) for label in labels
    ):
        return None  # User-visible custom names must be resolved by the normal action.
    if type(arguments.get("includeSpamTrash", False)) is not bool:
        return None
    q = arguments.get("q")
    return q if isinstance(q, str) and q.strip() else None


async def execute(broker, external_user_id, account_id, query, *, label_ids=(), include_spam_trash=False):
    from .pipedream_connect import PipedreamConnectError

    def invalid():
        return PipedreamConnectError("Gmail count returned invalid collection evidence", retryable=False)

    if not (await broker.verify_account(external_user_id, "gmail", account_id)).get("ok"):
        raise PipedreamConnectError("Gmail authorization is required", retryable=False, status_code=403)
    ids, tokens, pages, estimates = set(), set(), [], []
    token = ""
    for _ in range(MAX_PAGES):
        params = {"q": query, "maxResults": 500,
                  "fields": "messages(id),nextPageToken,resultSizeEstimate",
                  "includeSpamTrash": str(include_spam_trash).lower()}
        if label_ids:
            params["labelIds"] = label_ids
        if token:
            params["pageToken"] = token
        url = "https://gmail.googleapis.com/gmail/v1/users/me/messages?" + urlencode(params, doseq=True)
        encoded = base64.urlsafe_b64encode(url.encode()).decode().rstrip("=")
        result = await broker._request(
            "GET", f"/v1/connect/{quote(broker.settings.pipedream_project_id, safe='')}/proxy/{encoded}",
            params={"external_user_id": external_user_id, "account_id": account_id},
        )
        if (not isinstance(result, dict) or not result
                or set(result) - {"messages", "nextPageToken", "resultSizeEstimate"}):
            raise invalid()
        rows = result.get("messages", [])
        estimate = result.get("resultSizeEstimate")
        if not isinstance(rows, list) or (estimate is not None and
                (type(estimate) is not int or estimate < 0)):
            raise invalid()
        if "messages" not in result and estimate != 0:
            raise invalid()
        for row in rows:
            if not isinstance(row, dict) or not isinstance(row.get("id"), str) or not row["id"]:
                raise invalid()
            if row["id"] in ids:
                raise invalid()
            ids.add(row["id"])
        if estimate is not None:
            estimates.append(estimate)
        token = result.get("nextPageToken", "")
        if not isinstance(token, str) or len(token) > 8192 or token in tokens:
            raise invalid()
        pages.append({"returned_count": len(rows), "next_page": bool(token),
                      "provider_result_size_estimate": estimate})
        if not token:
            break
        tokens.add(token)
    complete = not token
    count = len(ids) if complete else (estimates[0] if estimates and estimates[0] >= len(ids) else None)
    kind = "exact" if complete else ("estimate" if count is not None else "unavailable")
    return {
        "ret": [{"id": value} for value in sorted(ids)],
        "aura_transport": "gmail_messages_list_via_pipedream_proxy",
        "collection_evidence": {"query": query, "label_ids": list(label_ids),
                                "include_spam_trash": include_spam_trash,
                                "matched_count": count, "count_kind": kind,
                                "returned_count": len(ids), "pages": pages,
                                "pagination_complete": complete},
        "coverage_limited": not complete,
        "summary": (f"Exact count: {count}" if complete else
                    f"Provider estimate: {count}" if count is not None else "Count unavailable"),
    }
