"""Explicit connector choices change a draft, never an existing account grant."""

from .connection_families import capability_family


_BROKER_PRIORITY = {"composio": 0, "composio_generic": 0, "nango": 1, "pipedream": 2}


def _broker_family(item: dict) -> str:
    slug = str(item.get("slug") or "")
    canonical = str(item.get("canonical_provider") or slug)
    canonical = canonical.removeprefix("composio-app-").removesuffix("-composio")
    return capability_family(canonical)


def _prefer_verified_broker_routes(prompt, inventory, connected_inventory, manifests, effects, fixed_routes):
    """Choose only a verified, granted exact-app account for a NEW draft.

    The planner compiles against the chosen route's own schema and grants.
    This is not permission to rewrite a reviewed step or retry a write on
    another connector. Explicit operations remain pinned.
    """
    import re
    from .request_contracts import user_request_text

    requested = user_request_text(prompt)
    grants = {item["slug"]: item for item in connected_inventory}
    groups = {}
    for item in inventory:
        family = _broker_family(item)
        if family and family not in {"google", "aura", "meta-ads"}:
            groups.setdefault(family, []).append(item)
    choices = {}
    for family, items in groups.items():
        if len(items) < 2 or family in fixed_routes:
            continue
        required = [effect for effect in effects if effect["effect"].startswith(family + " ")]
        eligible = []
        for item in items:
            slug = item["slug"]
            account = grants.get(slug)
            if (not account or account.get("broker_verified") is not True
                    or account.get("connection_backend") not in _BROKER_PRIORITY):
                continue
            granted = set(account.get("allowed_operations") or []) & set(item.get("allowed_operations") or [])
            reads = {module.get("name") for module in manifests.get(slug, {}).get("capabilities", [])
                     if module.get("permission_scope") == "read"}
            if not granted.intersection(reads):
                continue
            if not all(any(target["tool_slug"] == slug and target["operation"] in granted
                           for target in effect["targets"]) for effect in required):
                continue
            # When a user names an exact connector operation, only a route
            # offering that granted operation can be selected automatically.
            exact = {op for other in items for op in other.get("allowed_operations", [])
                     if re.search(r"(?<![\w.-])" + re.escape(op) + r"(?![\w.-])", requested)}
            if not exact <= granted:
                continue
            eligible.append((_BROKER_PRIORITY[account["connection_backend"]], slug))
        eligible.sort()
        if eligible and (len(eligible) == 1 or eligible[0][0] != eligible[1][0]):
            choices[family] = eligible[0][1]
    if not choices:
        return inventory
    result = []
    for item in inventory:
        family = _broker_family(item)
        if family in choices and item["slug"] != choices[family]:
            continue
        # Shared Google Workspace is not an exact-app fallback. Keep the
        # unrelated operations and remove only the selected app's namespace.
        if family == "google":
            operations = [op for op in item.get("allowed_operations", [])
                          if capability_family(op.split(".", 1)[0]) not in choices]
            if not operations:
                continue
            item = {**item, "allowed_operations": operations}
            if "operation_contracts" in item:
                item["operation_contracts"] = [contract for contract in item["operation_contracts"]
                                               if contract.get("name") in operations]
        result.append(item)
    return result


def prefer_connected_app_routes(prompt: str, inventory: list[dict], connected_inventory: list[dict],
                                manifests: dict, *, fixed_routes=None) -> list[dict]:
    """Choose an already granted app route before constructing a new draft.

    Display names and catalog availability never grant permission. Keep all
    routes when none can satisfy the requested writes, or multiple can do so.
    This only bounds planning; execution still checks every exact operation.
    """
    import re

    from .request_contracts import requested_effects, user_request_text

    grants = {item["slug"]: set(item.get("allowed_operations") or []) for item in connected_inventory}
    effects = requested_effects(prompt, inventory, manifests)
    fixed_routes = fixed_routes or {}
    inventory = _prefer_verified_broker_routes(prompt, inventory, connected_inventory, manifests, effects, fixed_routes)
    routes = {}
    for family in ("sheets", "docs"):
        if family in fixed_routes:
            continue
        required = [effect for effect in effects if effect["effect"].startswith(family + " ")]
        ready = []
        for item in inventory:
            slug = item["slug"]
            app_operations = {
                operation for operation in item.get("allowed_operations") or []
                if capability_family(operation.split(".", 1)[0]) == family
            }
            granted = app_operations.intersection(grants.get(slug, set()))
            if not granted:
                continue
            reads = {module.get("name") for module in manifests.get(slug, {}).get("capabilities", [])
                     if module.get("permission_scope") == "read"}
            if required and not granted.intersection(reads):
                continue
            if all(any(target["tool_slug"] == slug and target["operation"] in granted
                       for target in effect["targets"]) for effect in required):
                ready.append(slug)
        if len(ready) != 1:
            continue
        chosen = ready[0]
        # An exact operation named by the user takes precedence over a default.
        other_exact_operation = any(
            item["slug"] != chosen
            and capability_family(operation.split(".", 1)[0]) == family
            and re.search(r"(?<![\w.-])" + re.escape(operation) + r"(?![\w.-])", user_request_text(prompt))
            for item in inventory for operation in item.get("allowed_operations") or []
        )
        if not other_exact_operation:
            routes[family] = chosen
    return route_bounded_inventory(inventory, routes)


def selected_connection_routes(value, inventory: list[dict], *, plan=None) -> dict[str, str]:
    if value is None:
        return {}
    if not isinstance(value, dict):
        raise TypeError("Connection choices must name an app and a verified connector")
    known = {item["slug"] for item in inventory if item.get("allowed_operations")}
    used = None if plan is None else {
        capability_family(identity.split(".", 1)[0])
        for step in plan.steps
        for identity in (step.tool_slug, step.operation, step.fallback_tool_slug, step.fallback_operation)
        if identity
    }
    routes = {}
    for app, provider in value.items():
        family = capability_family(app)
        # Only the independently released app routes can replace a shared
        # Google operation. A client cannot invent a route or grant operations.
        if (family not in {"sheets", "docs"} or not isinstance(provider, str)
                or provider != f"google-{family}"):
            raise ValueError("The selected app connection is not available for this plan")
        # A later "run without Sheets" revision keeps its history but no
        # longer needs that account (or its catalog route) to pass Start.
        if used is not None and family not in used:
            continue
        if provider not in known:
            raise ValueError("The selected app connection is not available for this plan")
        routes[family] = provider
    return routes


def route_bounded_inventory(inventory: list[dict], routes: dict[str, str]) -> list[dict]:
    if not routes:
        return inventory
    result = []
    for item in inventory:
        slug = item["slug"]
        family = capability_family(slug)
        if family in routes and slug != routes[family]:
            continue
        operations = [
            operation for operation in item.get("allowed_operations", [])
            if (capability_family(operation.split(".", 1)[0]) not in routes
                or slug == routes[capability_family(operation.split(".", 1)[0])])
        ]
        if not operations:
            continue
        bounded = {**item, "allowed_operations": operations}
        if "operation_contracts" in item:
            bounded["operation_contracts"] = [contract for contract in item["operation_contracts"]
                                              if contract.get("name") in operations]
        result.append(bounded)
    return result


def validate_plan_connection_routes(plan, routes: dict[str, str]) -> None:
    if not routes:
        return
    for step in plan.steps:
        for slug, operation in ((step.tool_slug, step.operation),
                                (step.fallback_tool_slug, step.fallback_operation)):
            if not slug or not operation:
                continue
            for family in {capability_family(slug), capability_family(operation.split(".", 1)[0])}:
                if family in routes and slug != routes[family]:
                    raise ValueError(f"Use the selected {family} connection for every action and read-back")
