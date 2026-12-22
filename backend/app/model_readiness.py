"""A cheap, tool-free probe of the direct planner's real structured contract."""
import asyncio
import json
import logging
from traceback import extract_tb

from openai import AsyncOpenAI

from .config import get_settings
from .model_failures import is_model_quota_error


async def probe_direct_model() -> dict:
    from .llm_planner import _catalog_plan_format
    from .material_relevance import assess_materials

    settings = get_settings()
    catalog = [{"slug": slug, "allowed_operations": [operation]} for slug, operation in (
        ("google-drive", "google-drive.search-files"),
        ("canva", "canva.presentation.create"), ("gmail", "gmail.draft.create"),
    )]
    expected = {"name": "Synthetic readiness", "interpretation": "No external work",
        "steps": [{"key": "canva", "agent": "Planner", "tool_slug": "canva",
        "operation": "canva.presentation.create", "arguments_json": "{}",
        "reason": "Synthetic probe only", "expected_output": "No execution",
        "consequential": True, "depends_on": [], "required_evidence": []}]}
    stage = "planner_contract"
    try:
        async with asyncio.timeout(settings.model_call_timeout_seconds):
            async with AsyncOpenAI(api_key=settings.openai_api_key, max_retries=0) as client:
                response = await client.responses.parse(model=settings.workflow_model,
                    instructions="Return exactly this synthetic plan. Do not execute anything.",
                    input=json.dumps(expected), text_format=_catalog_plan_format(catalog),
                    reasoning={"effort": "low"}, max_output_tokens=2048, store=False)
                plan_ready = response.output_parsed is not None and response.output_parsed.model_dump() == expected
                if not plan_ready:
                    return {"ready": False, "model": settings.workflow_model}
        if settings.agent_managed_execution_enabled:
            from .agent_runtime import prepare_execution_directive

            # Request a decision only. No gateway or provider is invoked.
            stage = "execution_contract"
            directive, source = await prepare_execution_directive(
                "Read the weather forecast for Berlin.",
                {"key": "forecast", "tool_slug": "aura", "operation": "weather.forecast"},
                {"location": "Berlin"}, "AURA Forecast Reader",
            )
            if source != "agent" or directive.action != "execute":
                return {"ready": False, "model": settings.workflow_model, "probe_stage": stage}
        async with asyncio.timeout(settings.model_call_timeout_seconds):
            # Exercise the real source-selection path, not just schema copying.
            # Synthetic local strings only: no connected account or provider read.
            notes = "Música ambiente original para pequenos cafés.\r\nUso\u00a0comercial ainda não confirmado; rever a licença."
            stage = "source_selection"
            reviewed = await assess_materials(
                "Find project materials for selling AI background music to small cafés. Preserve licensing uncertainty.",
                [{"id": "notes", "title": "Notes 07", "text": notes},
                 {"id": "keywords", "title": "AI music restaurants", "text":
                  "An unrelated search keyword glossary: AI music restaurants. No project facts or proposal."}])
            sources_ready = (reviewed["notes"].relevant and reviewed["notes"].excerpts == [notes]
                             and not reviewed["keywords"].relevant and not reviewed["keywords"].excerpts)
        result = {"ready": sources_ready, "model": settings.workflow_model, "source_review": sources_ready}
        if sources_ready and settings.canary_mode:
            from .presentation_draft import PresentationDraft, compose_presentation, review_copy
            from .presentation_research import assess_research_brief
            from .reports import ReportRequest
            from .workflow_controller import select_key

            stage = "selected_app_recovery"
            await probe_selected_app_recovery()
            result["selected_app_recovery"] = True
            logging.getLogger("uvicorn.error").info("Selected-app recovery canary passed model=%s apps=3", settings.workflow_model)

            stage = "controller_routing"
            key = await select_key({
                "phase": "next_read", "objective": "Find the missing competitor pricing.",
                "progress": [{"key": "brief", "receipt": "accepted",
                              "review": ["All internal brand guidelines are already available."]}],
                "options": {"brand": {"purpose": "Read the identical brand guidelines again"},
                            "prices": {"purpose": "Read the competitor pricing page"}},
            })
            result["controller_routing"] = key == "prices"
            if not result["controller_routing"]:
                return {**result, "ready": False}
            market_question = ("I have a project in a Drive folder making background music for restaurants. "
                "Create a presentation for those places so I can understand the viability of the project.")
            stage = "market_research_scope"
            market = await assess_research_brief(market_question)
            stage = "private_research_scope"
            private = await assess_research_brief(market_question + " Use only the materials in my folder.")
            result["presentation_research"] = market.scope == "discover" and private.scope == "project_only"
            if not result["presentation_research"]:
                return {**result, "ready": False}

            brief = ReportRequest(title="Brisa", instructions="Pitch a listening trial to a café owner in European Portuguese.",
                sources=[{"id": "brief", "title": "Synthetic project brief",
                    "content": "Brisa creates original instrumental background music for cafés. "
                    "Propose a listening trial during one lunch service and ask the owner for feedback. "
                    "Price and public performance rights are unconfirmed."}], presentation=True)
            broken = PresentationDraft(title="Música para restaurantr", subtitle="", phases=[{
                "period": "Oferta", "title": "Ambiente para o seu “m", "items": ["Resumo da documentação."],
                "source_ids": ["brief"]}], limitations=["Termos por confirmar."])
            stage = "editor_rejection"
            review = await review_copy(brief, broken)
            if not review.issues:
                return {**result, "ready": False, "presentation_editor": False}
            stage = "sample_composition"
            sample = await compose_presentation(brief)
            result["presentation_editor"] = bool(sample["presentation"]["phases"])
            result["ready"] = result["presentation_editor"]
        return result
    except Exception as exc:  # noqa: BLE001 - readiness must fail closed without provider payloads
        from .presentation_draft import PresentationEditorialError

        # Only this isolated, hardcoded fixture may report its editorial feedback.
        fixture_feedback = {}
        if settings.canary_mode and stage == "sample_composition" and isinstance(exc, PresentationEditorialError):
            fixture_feedback["synthetic_editor_feedback"] = exc.issues[:3]
        trace = [f"{frame.name}:{frame.lineno}" for frame in extract_tb(exc.__traceback__)]
        return {"ready": False, "model": settings.workflow_model, "probe_stage": stage, "trace": trace[-5:], **fixture_feedback,
                "error_type": type(exc).__name__, "status_code": getattr(exc, "status_code", None),
                "quota_exhausted": is_model_quota_error(exc)}


async def probe_selected_app_recovery() -> None:
    """Exercise a rejected proposal through real model repair and preflight, without dispatch."""
    from .llm_planner import create_llm_plan, reference_repair_context
    from .native_connectors import native_manifest
    from .plan_preflight import preflight_plan
    from .schemas import PlanStep, WorkflowPlan
    from .selected_tools import (
        missing_selected_tools,
        selected_tool_targets,
        validate_selected_tools,
    )

    routes = {
        "google": ("Google Sheets", "sheets.read"),
        "canva": ("Canva", "canva.designs.list"),
        "slack": ("Slack", "slack.channels.list"),
    }
    manifests = {slug: native_manifest(slug) for slug in routes}
    inventory = [
        {"slug": slug, "name": name, "connected": False, "allowed_operations": [operation],
         "operation_contracts": [module for module in manifests[slug]["capabilities"]
                                 if module["name"] == operation]}
        for slug, (name, operation) in routes.items()
    ]
    names = [name for name, _ in routes.values()]
    targets = selected_tool_targets(names, inventory)
    prompt = ("Read Google Sheets spreadsheet ID synthetic_sheet_123 range A1:B3, "
              "list Canva designs and list public Slack channels. One read per app, no writes.")
    rejected = WorkflowPlan(name="Inventory", interpretation=prompt, steps=[PlanStep(
        key="channels", agent="Slack", tool_slug="slack", operation="slack.channels.list",
        arguments={}, reason="List public Slack channels", expected_output="Channel list",
    )])
    repair = reference_repair_context(rejected, set(), validation_error="Missing required app actions")
    repair["missing_selected_apps"] = missing_selected_tools(rejected, targets)
    plan = await create_llm_plan(prompt, inventory, set(), names, reference_repair=repair)
    validate_selected_tools(plan, targets)
    checked = preflight_plan(plan, inventory, manifests, set())
    if checked.fixes or len(plan.steps) != 3 or not checked.contracts:
        raise ValueError("Selected app recovery failed synthetic preflight")
