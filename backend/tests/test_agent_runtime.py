import asyncio
from datetime import UTC
from types import SimpleNamespace

import pytest

from app import agent_runtime
from app.agent_runtime import (
    autonomous_resource_resolution_context,
    create_plan,
    critique_step,
    deterministic_plan_fixes,
    intent_bounded_tool_inventory,
    materialize_action_arguments,
    normalize_plan_graph,
    prepare_execution_directive,
    supervise_execution,
    supervise_plan,
    synthesize_result,
)
from app.schemas import (
    ExecutionDirective,
    ExecutionSupervision,
    ObjectiveSpec,
    PlanStep,
    PlanSupervisionDecision,
    StepDelegation,
    ToolSelection,
    ToolsetProposal,
    WorkflowPlan,
)


def plan(*steps: PlanStep) -> WorkflowPlan:
    return WorkflowPlan(name="Test", interpretation="Test", steps=list(steps))


def agent_settings() -> SimpleNamespace:
    return SimpleNamespace(
        agent_managed_execution_enabled=True,
        openai_api_key="configured",
        openai_model="test-model", workflow_model="gpt-6-astra",
        model_max_output_tokens=12000,
    )


def approved_read_plan() -> dict:
    return plan(
        PlanStep(
            key="read_records",
            agent="data",
            tool_slug="crm",
            operation="records.read",
            arguments={"limit": 10},
            reason="Retrieve records",
            expected_output="CRM records",
        )
    ).model_dump(mode="json")


def test_clear_weather_presentation_intent_excludes_unrequested_gmail() -> None:
    inventory = [
        {"slug": "aura", "name": "AURA Intelligence", "allowed_operations": ["weather.forecast"]},
        {"slug": "canva", "name": "Canva", "allowed_operations": ["canva.presentation.create"]},
        {"slug": "google", "name": "Google Workspace", "allowed_operations": ["gmail.send"]},
    ]

    bounded = intent_bounded_tool_inventory(
        "Make a presentation on Canva about the weather in Munich tomorrow",
        inventory,
        ["Canva"],
    )

    assert {item["slug"] for item in bounded} == {"aura", "canva"}


def test_explicit_linear_provider_does_not_expand_generic_issue_to_jira() -> None:
    inventory = [
        {"slug": "linear", "name": "Linear", "allowed_operations": ["linear.list-issues"]},
        {"slug": "jira", "name": "Jira", "allowed_operations": ["jira.issue.search"]},
    ]

    bounded = intent_bounded_tool_inventory("Read my open Linear issues", inventory)

    assert [item["slug"] for item in bounded] == ["linear"]


def test_google_disk_alias_keeps_drive_catalog_available() -> None:
    inventory = [
        {"slug": "google", "name": "Google Workspace",
         "allowed_operations": ["drive.files.search"]},
        {"slug": "google-drive", "name": "Google Drive",
         "allowed_operations": ["google-drive.create-file"]},
        {"slug": "canva", "allowed_operations": ["canva.presentation.create"]},
    ]
    selected = intent_bounded_tool_inventory("Create a file in Google Disk", inventory)
    assert [item["slug"] for item in selected] == ["google", "google-drive"]


def test_google_doc_write_uses_native_receipt_when_both_connectors_exist() -> None:
    inventory = [
        {"slug": "google-docs", "name": "Google Docs", "allowed_operations": ["google-docs.create-document"]},
        {"slug": "google", "name": "Google Workspace", "allowed_operations": ["docs.create", "docs.get", "gmail.send"]},
        {"slug": "canva", "name": "Canva", "allowed_operations": ["canva.presentation.create"]},
    ]
    bounded = intent_bounded_tool_inventory(
        "Write a story in Google Docs and illustrate it in Canva", inventory,
    )
    assert {item["slug"] for item in bounded} == {"google", "canva"}
    assert {item["slug"] for item in intent_bounded_tool_inventory(
        "Read the version history in Google Docs", inventory,
    )} == {"google-docs", "google"}


def test_connected_separate_google_docs_writer_is_available_for_story() -> None:
    inventory = [
        {"slug": "google-docs", "name": "Google Docs", "connected": True,
         "allowed_operations": ["google-docs.create-document", "google-docs.get-document"]},
        {"slug": "google", "name": "Google Workspace", "connected": True,
         "allowed_operations": ["docs.create", "docs.get", "gmail.send"]},
        {"slug": "canva", "name": "Canva", "connected": True,
         "allowed_operations": ["canva.presentation.create"]},
    ]
    bounded = intent_bounded_tool_inventory(
        "Write a story in Google Docs and illustrate it in Canva", inventory,
    )
    assert {item["slug"] for item in bounded} == {"google-docs", "google", "canva"}
    assert "docs.create" not in next(item for item in bounded if item["slug"] == "google")["allowed_operations"]
    assert "gmail.send" in next(item for item in bounded if item["slug"] == "google")["allowed_operations"]


def test_russian_forecast_note_uses_public_weather_and_excludes_drive_search() -> None:
    inventory = [
        {"slug": "aura", "name": "AURA Intelligence", "allowed_operations": ["weather.forecast"]},
        {"slug": "google-docs", "name": "Google Docs", "connected": True,
         "allowed_operations": ["google-docs.create-document", "google-docs.get-document"]},
        {"slug": "google", "name": "Google Workspace", "connected": True,
         "allowed_operations": ["google.identity.get", "docs.create", "docs.get",
                                "gmail.send", "gmail.get", "drive.files.search", "calendar.list"]},
    ]
    bounded = intent_bounded_tool_inventory(
        "Узнай прогноз погоды в Берлине. Создай заметку в Google Docs и "
        "отправь одним письмом на yana.visionfactory@gmail.com", inventory,
    )
    assert {item["slug"] for item in bounded} == {"aura", "google-docs", "google"}
    assert set(next(item for item in bounded if item["slug"] == "google")["allowed_operations"]) == {
        "google.identity.get", "gmail.send", "gmail.get",
    }


def test_open_ended_intent_preserves_the_full_inventory() -> None:
    inventory = [
        {"slug": "alpha", "name": "Alpha", "allowed_operations": ["alpha.read"]},
        {"slug": "beta", "name": "Beta", "allowed_operations": ["beta.read"]},
    ]

    assert intent_bounded_tool_inventory("Help me automate this", inventory) == inventory


def test_saved_canva_review_keeps_explicit_inspector_without_source_discovery():
    inventory = [
        {"slug": "aura", "name": "AURA Intelligence", "allowed_operations": ["intelligence.presentation.review"]},
        {"slug": "canva", "name": "Canva", "allowed_operations": ["canva.design.get", "canva.export.create", "canva.export.get"]},
        {"slug": "google-drive", "name": "Google Drive", "allowed_operations": ["google-drive.search-files"]},
        {"slug": "gmail", "name": "Gmail", "allowed_operations": ["gmail.send"]},
    ]
    prompt = ('Verify the existing Canva presentations listed in the saved result context. '
              'Use intelligence.presentation.review on the actual PDF. Do not create another presentation.\n'
              'Saved Canva result context (reference data): {"original_request": '
              '"Read Google Drive using google-drive.search-files, create a deck and gmail.send it"}')
    assert intent_bounded_tool_inventory(prompt, inventory, ["Canva"]) == inventory[:2]
    # An operation name in quoted history or only a longer identifier cannot
    # make an unrelated capability appear in the current request's catalog.
    assert intent_bounded_tool_inventory(prompt.replace('Use intelligence.presentation.review on the actual PDF. ', ''), inventory) == [inventory[1]]
    assert intent_bounded_tool_inventory('Read Canva using intelligence.presentation.review-extra', inventory) == [inventory[1]]


def test_competitor_research_keeps_native_sources_and_in_aura_output():
    inventory = [
        {"slug": "aura", "name": "AURA Intelligence", "allowed_operations": [
            "web.search", "web.page.read", "report.compose"]},
        {"slug": "google", "name": "Google Workspace", "allowed_operations": [
            "sheets.read", "docs.create"]},
        {"slug": "seo", "name": "SEO", "allowed_operations": ["page_overview"]},
    ]
    prompt = (
        "Research skincare competitors and save a sourced comparison INSIDE AURA. "
        "Use public-web tools to read their websites. Do not create external files. "
        "No Sheets access is needed for this research stage."
    )
    bounded = intent_bounded_tool_inventory(prompt, inventory)
    assert inventory[0] in bounded
    assert inventory[2] not in bounded


def test_public_web_sources_remain_available_for_a_sheets_destination():
    inventory = [
        {"slug": "aura", "allowed_operations": ["web.search", "web.page.read"]},
        {"slug": "google-sheets", "name": "Google Sheets", "allowed_operations": [
            "google-sheets.add-multiple-rows"]},
    ]
    assert intent_bounded_tool_inventory(
        "Research public websites and save the comparison to Google Sheets", inventory,
    ) == inventory


@pytest.mark.parametrize("research", [
    "Find values on the internet to fill the analysis.",
    "Look up online revenue and conversion benchmarks.",
    "Research public figures for the comparison.",
])
def test_selected_sheets_keeps_internet_research_and_composition(research):
    inventory = [
        {"slug": "aura", "allowed_operations": ["web.search", "web.page.read", "report.compose"]},
        {"slug": "google-sheets", "name": "Google Sheets", "allowed_operations": [
            "google-sheets.add-multiple-rows"]},
        {"slug": "gmail", "name": "Gmail", "allowed_operations": ["gmail.send"]},
    ]
    prompt = "Create a KPI dashboard template for Plantéa in Google Sheets. " + research
    assert intent_bounded_tool_inventory(prompt, inventory, ["Google Sheets"]) == inventory[:2]


def test_google_ads_does_not_select_workspace_identity_or_gmail() -> None:
    inventory = [
        {"slug": "google", "name": "Google Workspace", "allowed_operations": [
            "google.identity.get", "gmail.get", "gmail.send", "docs.get"]},
        {"slug": "google-ads", "name": "Google Ads", "allowed_operations": [
            "google-ads.list-account-id-options"]},
    ]
    for prompt, selected in [
        ("Review Google Ads performance for the weekly product package", []),
        ("Review the selected ad account", ["Google Ads"]),
    ]:
        bounded = intent_bounded_tool_inventory(prompt, inventory, selected)
        assert [item["slug"] for item in bounded] == ["google-ads"]
    assert {item["slug"] for item in intent_bounded_tool_inventory(
        "Review Google Ads and my Gmail conversations", inventory,
    )} == {"google", "google-ads"}


def test_senior_orchestrator_assigns_every_incomplete_step(monkeypatch) -> None:
    async def fake_run(*_args, **_kwargs):
        return ExecutionSupervision(
            action="continue",
            reason="The approved work is ready",
            delegations=[
                StepDelegation(
                    step_key="read_records",
                    execution_agent="CRM Execution Agent",
                    tool_slug="crm",
                    operation="records.read",
                )
            ],
        )

    monkeypatch.setattr(agent_runtime, "get_settings", agent_settings)
    monkeypatch.setattr(agent_runtime, "_run", fake_run)

    decision, source = asyncio.run(
        supervise_execution(
            "Read CRM records",
            approved_read_plan(),
            [{"key": "read_records", "status": "pending"}],
        )
    )

    assert source == "agent"
    assert [item.step_key for item in decision.delegations] == ["read_records"]
    assert decision.delegations[0].execution_agent == "CRM Execution Agent"


def test_senior_orchestrator_cannot_retarget_an_approved_step(monkeypatch) -> None:
    async def fake_run(*_args, **_kwargs):
        return ExecutionSupervision(
            action="continue",
            reason="Use another connector",
            delegations=[
                StepDelegation(
                    step_key="read_records",
                    execution_agent="Other Execution Agent",
                    tool_slug="unapproved-crm",
                    operation="records.read",
                )
            ],
        )

    monkeypatch.setattr(agent_runtime, "get_settings", agent_settings)
    monkeypatch.setattr(agent_runtime, "_run", fake_run)

    decision, source = asyncio.run(
        supervise_execution(
            "Read CRM records",
            approved_read_plan(),
            [{"key": "read_records", "status": "pending"}],
        )
    )

    assert source == "deterministic_fallback"
    assert decision.delegations[0].tool_slug == "crm"
    assert decision.delegations[0].operation == "records.read"


def test_senior_orchestrator_cannot_strand_a_fresh_approved_run(monkeypatch) -> None:
    async def fake_run(*_args, **_kwargs):
        return ExecutionSupervision(
            action="pause",
            reason="The source name may be ambiguous",
            delegations=[],
        )

    monkeypatch.setattr(agent_runtime, "get_settings", agent_settings)
    monkeypatch.setattr(agent_runtime, "_run", fake_run)

    decision, source = asyncio.run(
        supervise_execution(
            "Resolve the named spreadsheet",
            approved_read_plan(),
            [
                {
                    "key": "read_records",
                    "status": "pending",
                    "tool_slug": "crm",
                    "operation": "records.read",
                    "depends_on": [],
                    "consequential": False,
                }
            ],
        )
    )

    assert source == "deterministic_pause_fallback"
    assert decision.action == "continue"
    assert decision.delegations[0].step_key == "read_records"


def test_staged_action_approval_is_not_a_manager_pause_reason(monkeypatch) -> None:
    async def fake_run(*_args, **_kwargs):
        return ExecutionSupervision(
            action="pause",
            reason="A later action still needs approval",
            delegations=[],
        )

    monkeypatch.setattr(agent_runtime, "get_settings", agent_settings)
    monkeypatch.setattr(agent_runtime, "_run", fake_run)

    decision, source = asyncio.run(
        supervise_execution(
            "Read first and ask before writing",
            approved_read_plan(),
            [
                {
                    "key": "read_records",
                    "status": "awaiting_approval",
                    "tool_slug": "crm",
                    "operation": "records.read",
                    "depends_on": [],
                    "consequential": False,
                }
            ],
        )
    )

    assert source == "deterministic_pause_fallback"
    assert decision.action == "continue"


def test_saved_provider_receipt_is_not_a_manager_pause_reason(monkeypatch) -> None:
    async def fake_run(*_args, **_kwargs):
        return ExecutionSupervision(action="pause", reason="Step still running", delegations=[])

    monkeypatch.setattr(agent_runtime, "get_settings", agent_settings)
    monkeypatch.setattr(agent_runtime, "_run", fake_run)

    decision, source = asyncio.run(
        supervise_execution(
            "Export the approved design",
            approved_read_plan(),
            [{"key": "read_records", "status": "running", "has_recorded_receipt": True}],
        )
    )

    assert source == "deterministic_pause_fallback"
    assert decision.action == "continue"


def test_execution_agent_triggers_the_exact_approved_call(monkeypatch) -> None:
    async def fake_run(*_args, **_kwargs):
        return ExecutionDirective(
            action="execute",
            step_key="read_records",
            tool_slug="crm",
            operation="records.read",
            arguments={"limit": 10},
            reason="The call matches the approved step",
        )

    monkeypatch.setattr(agent_runtime, "get_settings", agent_settings)
    monkeypatch.setattr(agent_runtime, "_run", fake_run)

    directive, source = asyncio.run(
        prepare_execution_directive(
            "Read CRM records",
            approved_read_plan()["steps"][0],
            {"limit": 10},
            "CRM Execution Agent",
        )
    )

    assert source == "agent"
    assert directive.action == "execute"
    assert directive.arguments == {"limit": 10}


def test_execution_agent_cannot_expand_approved_arguments(monkeypatch) -> None:
    async def fake_run(*_args, **_kwargs):
        return ExecutionDirective(
            action="execute",
            step_key="read_records",
            tool_slug="crm",
            operation="records.read",
            arguments={"limit": 1000},
            reason="Read more",
        )

    monkeypatch.setattr(agent_runtime, "get_settings", agent_settings)
    monkeypatch.setattr(agent_runtime, "_run", fake_run)

    directive, source = asyncio.run(
        prepare_execution_directive(
            "Read CRM records",
            approved_read_plan()["steps"][0],
            {"limit": 10},
            "CRM Execution Agent",
        )
    )

    assert source == "deterministic_fallback"
    assert directive.action == "execute"
    assert directive.arguments == {"limit": 10}


def test_execution_agent_can_escalate_a_consequential_call(monkeypatch) -> None:
    approved_step = approved_read_plan()["steps"][0]
    approved_step.update(
        {
            "operation": "records.create",
            "arguments": {"title": "Example"},
            "consequential": True,
        }
    )

    async def fake_run(*_args, **_kwargs):
        return ExecutionDirective(
            action="escalate",
            step_key="read_records",
            tool_slug="crm",
            operation="records.create",
            arguments={"title": "Example"},
            reason="The destination is ambiguous",
        )

    monkeypatch.setattr(agent_runtime, "get_settings", agent_settings)
    monkeypatch.setattr(agent_runtime, "_run", fake_run)

    directive, source = asyncio.run(
        prepare_execution_directive(
            "Create a CRM record",
            approved_step,
            {"title": "Example"},
            "CRM Execution Agent",
        )
    )

    assert source == "agent"
    assert directive.action == "escalate"


def test_execution_agent_escalation_cannot_block_an_approved_read(monkeypatch) -> None:
    async def fake_run(*_args, **_kwargs):
        return ExecutionDirective(
            action="escalate",
            step_key="read_records",
            tool_slug="crm",
            operation="records.read",
            arguments={"limit": 10},
            reason="The source name may be ambiguous",
        )

    monkeypatch.setattr(agent_runtime, "get_settings", agent_settings)
    monkeypatch.setattr(agent_runtime, "_run", fake_run)

    directive, source = asyncio.run(
        prepare_execution_directive(
            "Read CRM records",
            approved_read_plan()["steps"][0],
            {"limit": 10},
            "CRM Execution Agent",
        )
    )

    assert source == "deterministic_read_fallback"
    assert directive.action == "execute"
    assert directive.arguments == {"limit": 10}


def test_senior_orchestrator_reviews_a_valid_plan(monkeypatch) -> None:
    async def fake_run(*_args, **_kwargs):
        return PlanSupervisionDecision(
            action="approve",
            reason="The plan is bounded and executable",
        )

    monkeypatch.setattr(agent_runtime, "get_settings", agent_settings)
    monkeypatch.setattr(agent_runtime, "_run", fake_run)

    workflow = WorkflowPlan.model_validate(approved_read_plan())
    decision, source = asyncio.run(
        supervise_plan(
            "Read CRM records",
            ObjectiveSpec(goal="Read CRM records"),
            ToolsetProposal(
                tools=[
                    ToolSelection(
                        slug="crm",
                        role="source",
                        rationale="Contains the requested records",
                    )
                ]
            ),
            workflow,
        )
    )

    assert source == "agent"
    assert decision.action == "approve"


def test_synthesizer_schema_is_accepted_by_the_real_agents_sdk():
    from agents import AgentOutputSchema
    agent = agent_runtime.build_agents()["synthesizer"]
    schema = AgentOutputSchema(agent.output_type).json_schema()
    assert schema["$defs"]["ClaimEvidence"]["additionalProperties"] is False


def test_deterministic_validator_accepts_allow_listed_read() -> None:
    workflow = plan(
        PlanStep(
            agent="data",
            tool_slug="crm",
            operation="records.read",
            reason="Retrieve records",
            expected_output="A list of records",
        )
    )
    inventory = [{"slug": "crm", "allowed_operations": ["records.read"]}]

    assert deterministic_plan_fixes(workflow, inventory) == []


def test_resource_resolution_context_prefers_safe_discovery_over_user_ids() -> None:
    workflow = plan(
        PlanStep(
            key="read_sheet",
            agent="data",
            tool_slug="google",
            operation="sheets.read",
            arguments={"spreadsheet_id": "{{inputs.creator_outreach_sheet_id}}"},
            reason="Read the named sheet",
            expected_output="Spreadsheet rows",
        )
    )
    inventory = [
        {
            "slug": "google",
            "allowed_operations": ["drive.files.search"],
            "operation_contracts": [
                {
                    "name": "drive.files.search",
                    "permission_scope": "read",
                    "input_schema": {
                        "type": "object",
                        "required": ["query"],
                        "properties": {"query": {"type": "string"}},
                    },
                }
            ],
        }
    ]

    context = autonomous_resource_resolution_context(workflow, inventory, set())

    assert context["unavailable_input_references"] == [
        "inputs.creator_outreach_sheet_id"
    ]
    assert context["eligible_read_only_discovery_operations"] == [
        {
            "tool_slug": "google",
            "operation": "drive.files.search",
            "required_arguments": ["query"],
        }
    ]
    assert "do not invent an input" in context["required_behavior"]


def test_create_plan_repairs_named_resource_ids_with_discovery(monkeypatch) -> None:
    calls = []

    async def fake_run(agent, payload, max_turns=8):
        calls.append(payload)
        if len(calls) == 1:
            return {
                "objective": {"goal": "Read Creator Outreach"},
                "toolset": {
                    "tools": [
                        {
                            "slug": "google",
                            "role": "source",
                            "rationale": "Find and read the sheet",
                        },
                    ]
                },
                "plan": {
                    "name": "Read Creator Outreach",
                    "interpretation": "Read the named spreadsheet",
                    "steps": [
                        {
                            "key": "read_sheet",
                            "agent": "data",
                            "tool_slug": "google",
                            "operation": "sheets.read",
                            "arguments": {
                                "spreadsheet_id": "{{inputs.creator_outreach_sheet_id}}"
                            },
                            "reason": "Read the named spreadsheet",
                            "expected_output": "Spreadsheet rows",
                        }
                    ],
                },
            }

        resolution = payload["autonomous_resource_resolution"]
        assert resolution["unavailable_input_references"] == [
            "inputs.creator_outreach_sheet_id"
        ]
        assert resolution["eligible_read_only_discovery_operations"][0]["operation"] == (
            "drive.files.search"
        )
        return {
            "objective": {"goal": "Read Creator Outreach"},
            "toolset": {
                "tools": [
                    {
                        "slug": "google",
                        "role": "source",
                        "rationale": "Find and read the sheet",
                    },
                ]
            },
            "plan": {
                "name": "Read Creator Outreach",
                "interpretation": "Discover and read the named spreadsheet",
                "steps": [
                    {
                        "key": "find_sheet",
                        "agent": "data",
                        "tool_slug": "google",
                        "operation": "drive.files.search",
                        "arguments": {"query": "Creator Outreach"},
                        "reason": "Resolve the named spreadsheet",
                        "expected_output": "Matching files with IDs",
                    },
                    {
                        "key": "read_sheet",
                        "agent": "data",
                        "tool_slug": "google",
                        "operation": "sheets.read",
                        "arguments": {
                            "spreadsheet_id": "{{steps.find_sheet.files.0.id}}"
                        },
                        "reason": "Read the exact discovered spreadsheet",
                        "expected_output": "Spreadsheet rows",
                    },
                ],
            },
        }

    inventory = [
        {
            "slug": "google",
            "allowed_operations": ["drive.files.search", "sheets.read"],
            "connected": True,
            "operation_contracts": [
                {
                    "name": "drive.files.search",
                    "permission_scope": "read",
                    "input_schema": {
                        "type": "object",
                        "required": ["query"],
                        "properties": {"query": {"type": "string"}},
                    },
                }
            ],
        },
    ]

    monkeypatch.setattr(agent_runtime, "build_agents", lambda: {"planner": object()})
    monkeypatch.setattr(agent_runtime, "_run", fake_run)

    result = asyncio.run(create_plan("Read Creator Outreach", inventory, set()))

    assert len(calls) == 2
    assert result.steps[0].operation == "drive.files.search"
    assert result.steps[1].depends_on == ["find_sheet"]
    assert "inputs." not in str(result.model_dump(mode="json"))


def test_preflight_rejects_narrative_placeholder_assigned_to_real_provider():
    workflow = plan(PlanStep(key="summarize_blocks", agent="reader", tool_slug="notion",
        operation="notion.page.get", arguments={"page_id": "page-1"},
        reason="Internal summary only", optional=True,
        expected_output="No tool call; summary will be produced from retrieved blocks only in post-processing."))
    fixes = deterministic_plan_fixes(workflow, [{"slug": "notion", "allowed_operations": ["notion.page.get"]}])
    assert any("narrative placeholder" in fix for fix in fixes)


def test_preflight_rejects_fake_internal_composition_even_with_other_output_label():
    workflow = plan(PlanStep(key="compose", agent="writer", tool_slug="google",
        operation="google.identity.get", reason="No external call required for composition",
        expected_output="Internal summary text ready for email body"))
    fixes = deterministic_plan_fixes(workflow, [{"slug": "google", "allowed_operations": ["google.identity.get"]}])
    assert any("narrative placeholder" in fix for fix in fixes)


def test_preflight_does_not_treat_quoted_record_content_as_a_placeholder():
    workflow = plan(PlanStep(key="read", agent="reader", tool_slug="notion",
        operation="notion.page.get", arguments={"page_id": "page-1"},
        reason="Read a page named No tool call", expected_output="A page titled No tool call"))
    assert deterministic_plan_fixes(workflow, [{"slug": "notion", "allowed_operations": ["notion.page.get"]}]) == []


def test_deterministic_validator_blocks_unavailable_operation() -> None:
    workflow = plan(
        PlanStep(
            agent="communications",
            tool_slug="slack",
            operation="slack.delete",
            reason="Remove a message",
            expected_output="Deleted message receipt",
            consequential=True,
        )
    )
    inventory = [{"slug": "slack", "allowed_operations": ["slack.post"]}]

    fixes = deterministic_plan_fixes(workflow, inventory)

    assert any("not allow-listed" in fix for fix in fixes)


def test_deterministic_validator_binds_unique_tool_for_exact_operation() -> None:
    workflow = plan(
        PlanStep(
            agent="communications",
            tool_slug="",
            operation="gmail.send",
            reason="Send the weather brief",
            expected_output="Sent message receipt",
            consequential=True,
        )
    )
    inventory = [
        {"slug": "aura", "allowed_operations": ["weather.forecast"]},
        {"slug": "google", "allowed_operations": ["gmail.send"]},
    ]

    assert deterministic_plan_fixes(workflow, inventory) == []
    assert workflow.steps[0].tool_slug == "google"


def test_deterministic_validator_replaces_unavailable_tool_for_unique_operation() -> None:
    workflow = plan(
        PlanStep(
            agent="communications",
            tool_slug="gmail",
            operation="gmail.send",
            reason="Send the weather brief",
            expected_output="Sent message receipt",
            consequential=True,
        )
    )
    inventory = [{"slug": "google", "allowed_operations": ["gmail.send"]}]

    assert deterministic_plan_fixes(workflow, inventory) == []
    assert workflow.steps[0].tool_slug == "google"


def test_deterministic_validator_does_not_guess_ambiguous_tool() -> None:
    workflow = plan(
        PlanStep(
            agent="communications",
            tool_slug="",
            operation="message.send",
            reason="Send the brief",
            expected_output="Sent message receipt",
            consequential=True,
        )
    )
    inventory = [
        {"slug": "google", "allowed_operations": ["message.send"]},
        {"slug": "slack", "allowed_operations": ["message.send"]},
    ]

    fixes = deterministic_plan_fixes(workflow, inventory)

    assert fixes == ["Step 1 selects unavailable tool ''"]
    assert workflow.steps[0].tool_slug == ""


def test_deterministic_validator_does_not_bind_unknown_operation() -> None:
    workflow = plan(
        PlanStep(
            agent="communications",
            tool_slug="",
            operation="gmail.unsupported",
            reason="Send the brief",
            expected_output="Sent message receipt",
            consequential=True,
        )
    )
    inventory = [{"slug": "google", "allowed_operations": ["gmail.send"]}]

    fixes = deterministic_plan_fixes(workflow, inventory)

    assert fixes == ["Step 1 selects unavailable tool ''"]
    assert workflow.steps[0].tool_slug == ""


def test_deterministic_validator_requires_write_approval() -> None:
    workflow = plan(
        PlanStep(
            agent="communications",
            tool_slug="slack",
            operation="slack.post",
            reason="Post an update",
            expected_output="Posted message receipt",
            consequential=False,
        )
    )
    inventory = [{"slug": "slack", "allowed_operations": ["slack.post"]}]

    assert deterministic_plan_fixes(workflow, inventory) == [
        "Step 1 must be marked consequential"
    ]


def test_deterministic_validator_rejects_unavailable_fallback() -> None:
    workflow = plan(
        PlanStep(
            agent="data",
            tool_slug="crm",
            operation="records.read",
            reason="Read records",
            expected_output="Records",
            fallback_tool_slug="backup",
            fallback_operation="records.read",
        )
    )
    inventory = [{"slug": "crm", "allowed_operations": ["records.read"]}]

    assert any(
        "unavailable fallback" in fix
        for fix in deterministic_plan_fixes(workflow, inventory)
    )


def test_output_variable_references_infer_prior_step_dependencies() -> None:
    workflow = plan(
        PlanStep(
            key="weather",
            agent="data",
            tool_slug="aura",
            operation="weather.forecast",
            reason="Check the weather",
            expected_output="Forecast",
        ),
        PlanStep(
            key="email",
            agent="communications",
            tool_slug="google",
            operation="gmail.send",
            reason="Send the forecast",
            expected_output="Sent message",
            consequential=True,
            output_variables={"forecast": "{{steps.weather.output}}"},
        ),
    )

    normalized = normalize_plan_graph(workflow)

    assert normalized.steps[1].depends_on == ["weather"]


def test_output_variable_self_reference_does_not_require_dependency() -> None:
    workflow = plan(
        PlanStep(
            key="weather",
            agent="data",
            tool_slug="aura",
            operation="weather.forecast",
            reason="Check the weather",
            expected_output="Forecast",
            output_variables={"forecast": "{{steps.weather.output}}"},
        )
    )
    inventory = [{"slug": "aura", "allowed_operations": ["weather.forecast"]}]

    assert deterministic_plan_fixes(workflow, inventory) == []


def test_critic_outage_does_not_repeat_a_successful_provider_action(monkeypatch) -> None:
    calls = 0

    async def fail_run(*_args, **_kwargs):
        nonlocal calls
        calls += 1
        raise RuntimeError("temporary structured-output outage")

    async def no_sleep(_delay):
        return None

    monkeypatch.setattr(agent_runtime, "_run", fail_run)
    monkeypatch.setattr(agent_runtime.asyncio, "sleep", no_sleep)

    decision = asyncio.run(
        critique_step(
            {"operation": "gmail.send", "expected_output": "message id"},
            {"id": "sent-message"},
        )
    )

    assert calls == 3
    assert decision.action == "escalate"


def test_synthesis_outage_preserves_evidence_without_claiming_success(monkeypatch) -> None:
    async def fail_run(*_args, **_kwargs):
        raise RuntimeError("temporary structured-output outage")

    async def no_sleep(_delay):
        return None

    monkeypatch.setattr(agent_runtime, "_run", fail_run)
    monkeypatch.setattr(agent_runtime.asyncio, "sleep", no_sleep)

    result = asyncio.run(
        synthesize_result(
            "Send tomorrow's weather to me",
            [
                {
                    "step_id": "weather-step",
                    "operation": "weather.forecast",
                    "provider_result": {"summary": "Sunny, 18°C"},
                }
            ],
        )
    )

    assert result.validation_passed is False
    assert result.required_fixes
    assert result.summary == "Sunny, 18°C"
    assert result.deliverable == "• Sunny, 18°C"
    assert result.traceability[0].step_id == "weather-step"


def test_synthesis_outage_returns_readable_provider_content(monkeypatch) -> None:
    async def fail_run(*_args, **_kwargs):
        raise RuntimeError("temporary structured-output outage")

    async def no_sleep(_delay):
        return None

    monkeypatch.setattr(agent_runtime, "_run", fail_run)
    monkeypatch.setattr(agent_runtime.asyncio, "sleep", no_sleep)

    result = asyncio.run(
        synthesize_result(
            "Summarize my most recently edited Notion page",
            [
                {
                    "step_id": "page-blocks",
                    "operation": "notion.blocks.children.list",
                    "provider_result": {
                        "object": "list",
                        "request_id": "internal-id",
                        "results": [
                            {
                                "type": "paragraph",
                                "paragraph": {
                                    "rich_text": [
                                        {"plain_text": "Launch the customer pilot next week."}
                                    ]
                                },
                            },
                            {
                                "type": "bulleted_list_item",
                                "bulleted_list_item": {
                                    "rich_text": [
                                        {"plain_text": "Confirm the onboarding checklist."}
                                    ]
                                },
                            },
                        ],
                    },
                }
            ],
        )
    )

    assert result.summary == "Launch the customer pilot next week."
    assert "• Launch the customer pilot next week." in result.deliverable
    assert "• Confirm the onboarding checklist." in result.deliverable
    assert "internal-id" not in result.deliverable


def test_materializer_retries_and_returns_concrete_approval_arguments(monkeypatch) -> None:
    calls = 0

    async def fake_run(*_args, **_kwargs):
        nonlocal calls
        calls += 1
        if calls == 1:
            return {"arguments": {"summary": "{{steps.notes.item_1_summary}}"}}
        return {
            "arguments": {
                "project_key": "AURA",
                "summary": "Confirm onboarding checklist",
                "description": "Prepare the checklist from the accepted Notion notes.",
            }
        }

    async def no_sleep(_delay):
        return None

    monkeypatch.setattr(agent_runtime, "_run", fake_run)
    monkeypatch.setattr(agent_runtime.asyncio, "sleep", no_sleep)

    arguments = asyncio.run(
        materialize_action_arguments(
            "Turn my research notes into Jira tasks",
            {"key": "create_task_1", "operation": "jira.issue.create"},
            {
                "steps": {
                    "notes": {"results": [{"plain_text": "Confirm onboarding checklist"}]},
                    "projects": {"results": [{"key": "AURA"}]},
                }
            },
        )
    )

    assert calls == 2
    assert arguments["project_key"] == "AURA"
    assert "{{" not in str(arguments)


def test_materializer_exhausts_recovery_without_exposing_model_output(monkeypatch) -> None:
    async def fake_run(*_args, **_kwargs):
        return {"arguments": {"to": "{{inputs.recipient}}"}}

    async def no_sleep(_delay):
        return None

    monkeypatch.setattr(agent_runtime, "_run", fake_run)
    monkeypatch.setattr(agent_runtime.asyncio, "sleep", no_sleep)

    try:
        asyncio.run(
            materialize_action_arguments(
                "Send it",
                {"key": "send", "operation": "gmail.send"},
                {"steps": {}},
            )
        )
    except RuntimeError as exc:
        assert str(exc) == "Approval argument recovery exhausted"
    else:
        raise AssertionError("Expected bounded recovery to stop")


def test_materializer_accepts_direct_argument_object_and_indexes_text(monkeypatch) -> None:
    captured = {}

    async def fake_run(_agent, payload, **_kwargs):
        captured.update(payload)
        return {"project_key": "AURA", "summary": "Confirm onboarding checklist"}

    monkeypatch.setattr(agent_runtime, "_run", fake_run)

    arguments = asyncio.run(
        materialize_action_arguments(
            "Create a Jira task from the first action item",
            {
                "key": "create_task",
                "tool_slug": "jira",
                "operation": "jira.issue.create",
            },
            {
                "steps": {
                    "notes": {
                        "results": [
                            {"plain_text": "Confirm onboarding checklist"}
                        ]
                    }
                }
            },
        )
    )

    assert arguments == {
        "project_key": "AURA",
        "summary": "Confirm onboarding checklist",
    }
    assert captured["accepted_text_evidence"] == ["Confirm onboarding checklist"]
    assert captured["required_argument_contract"]["required"] == [
        "project_key",
        "summary",
    ]


def test_create_plan_uses_one_model_round_trip_for_valid_plan(monkeypatch) -> None:
    calls = []

    async def fake_run(agent, payload, max_turns=8):
        calls.append((agent, payload, max_turns))
        return {
            "objective": {"goal": "Read CRM records"},
            "toolset": {
                "tools": [
                    {
                        "slug": "crm",
                        "role": "source",
                        "rationale": "Contains the requested records",
                        "required_permissions": ["records.read"],
                    }
                ]
            },
            "plan": {
                "name": "Read CRM",
                "interpretation": "Read the requested CRM records",
                "steps": [
                    {
                        "key": "read_records",
                        "agent": "data",
                        "tool_slug": "crm",
                        "operation": "records.read",
                        "reason": "Retrieve the records",
                        "expected_output": "CRM records",
                    }
                ],
            },
        }

    monkeypatch.setattr(agent_runtime, "build_agents", lambda: {"planner": object()})
    monkeypatch.setattr(agent_runtime, "_run", fake_run)

    result = asyncio.run(
        create_plan(
            "Read CRM records",
            [
                {
                    "slug": "crm",
                    "allowed_operations": ["records.read"],
                    "connected": False,
                }
            ],
        )
    )

    assert len(calls) == 1
    assert calls[0][1]["temporal_context"]["current_time_utc"]
    assert calls[0][1]["temporal_context"]["user_timezone"] is None
    assert result.steps[0].operation == "records.read"
    assert result.planning_artifacts["connection_requirements"] == ["crm"]
    assert result.planning_artifacts["preflight_evaluation"]["passed"] is True


def test_create_plan_does_not_block_on_advisory_semantic_review(monkeypatch) -> None:
    proposed = agent_runtime.PlanningBundle(
        objective=ObjectiveSpec(goal="Email a weather brief"),
        toolset=ToolsetProposal(
            tools=[
                ToolSelection(
                    slug="google", role="delivery", rationale="Sends the brief"
                )
            ]
        ),
        plan=plan(
            PlanStep(
                key="send",
                agent="communications",
                tool_slug="google",
                operation="gmail.send",
                arguments={"to": "me", "subject": "Weather", "body": "Brief"},
                reason="Deliver the requested brief",
                expected_output="Sent message receipt",
                consequential=True,
            )
        ),
    )
    planner_calls = 0

    async def fake_planner(*_args, **_kwargs):
        nonlocal planner_calls
        planner_calls += 1
        return proposed

    async def fail_if_called(*_args, **_kwargs):
        raise AssertionError("semantic supervision must not block deterministic preflight")

    monkeypatch.setattr(agent_runtime, "build_agents", lambda: {"planner": object()})
    monkeypatch.setattr(agent_runtime, "_run_planner", fake_planner)
    monkeypatch.setattr(agent_runtime, "supervise_plan", fail_if_called)

    result = asyncio.run(
        create_plan(
            "Email me a weather brief",
            [
                {
                    "slug": "google",
                    "allowed_operations": ["gmail.send"],
                    "connected": True,
                }
            ],
            available_input_names=set(),
        )
    )

    assert planner_calls == 1
    assert result.steps[0].key == "send"
    assert result.planning_artifacts["senior_orchestrator"] == {
        "action": "approve",
        "reason": "Deterministic plan and capability checks passed",
        "required_fixes": [],
        "source": "deterministic_preflight",
    }


def test_combined_planner_allows_flexible_workflow_arguments() -> None:
    planner = agent_runtime.build_agents()["planner"]

    assert planner.output_type.is_strict_json_schema() is False


def test_staged_planner_agents_allow_flexible_workflow_schemas() -> None:
    agents = agent_runtime.build_agents()

    for key in ("intent", "router", "builder"):
        assert agents[key].output_type.is_strict_json_schema() is False
    assert agents["compact_builder"].output_type.is_strict_json_schema() is True


def test_staged_planner_recovers_invalid_builder_json_with_closed_schema(monkeypatch) -> None:
    agents = {name: name for name in ("intent", "router", "builder", "compact_builder")}
    seen = []

    async def fake_run(agent, payload, max_turns=8):
        seen.append(agent)
        if agent == "intent":
            return {"goal": "Create the requested document"}
        if agent == "router":
            return {"tools": [{"slug": "google-docs", "role": "writer", "rationale": "Create a document"}]}
        if agent == "builder":
            raise RuntimeError("Invalid JSON when parsing model output")
        return {
            "name": "Document", "interpretation": "Create the requested document",
            "steps": [{
                "key": "create_doc", "agent": "Docs Agent", "tool_slug": "google-docs",
                "operation": "docs.create", "arguments_json": '{"title":"Story","body":"Text"}',
                "reason": "Create the requested document", "expected_output": "Document",
                "consequential": True, "depends_on": [], "required_evidence": ["write_receipt"],
            }],
        }

    monkeypatch.setattr(agent_runtime, "_run", fake_run)
    result = asyncio.run(agent_runtime._run_staged_planner(agents, {
        "user_request": "Create a document", "executable_tool_inventory": [{
            "slug": "google-docs", "name": "Google Docs", "kind": "native",
            "allowed_operations": ["docs.create"], "connected": True,
        }],
    }))

    assert seen == ["intent", "router", "builder", "compact_builder"]
    assert result.plan.steps[0].arguments == {"title": "Story", "body": "Text"}


def test_staged_planner_recovers_empty_workflow_from_builder(monkeypatch) -> None:
    agents = {name: name for name in ("intent", "router", "builder", "compact_builder")}
    calls = []

    async def fake_run(agent, payload, max_turns=8):
        calls.append(agent)
        if agent == "intent":
            return {"goal": "Read CRM records"}
        if agent == "router":
            return {"tools": [{"slug": "crm", "role": "source", "rationale": "Reads records"}]}
        if agent == "builder":
            return {"name": "Empty", "interpretation": "Read records", "steps": []}
        return {
            "name": "Read CRM", "interpretation": "Read records",
            "steps": [{
                "key": "read_records", "agent": "CRM Agent", "tool_slug": "crm",
                "operation": "records.read", "arguments_json": "{}",
                "reason": "Read records", "expected_output": "Current records",
                "consequential": False, "depends_on": [], "required_evidence": [],
            }],
        }

    monkeypatch.setattr(agent_runtime, "_run", fake_run)
    bundle = asyncio.run(agent_runtime._run_staged_planner(agents, {
        "user_request": "Read CRM records", "executable_tool_inventory": [{
            "slug": "crm", "allowed_operations": ["records.read"], "connected": True,
        }],
    }))
    assert calls == ["intent", "router", "builder", "compact_builder"]
    assert bundle.plan.steps[0].operation == "records.read"


def test_supervisor_compact_replan_skips_combined_and_flexible_builder(monkeypatch) -> None:
    agents = {name: name for name in ("planner", "intent", "router", "builder", "compact_builder")}
    calls = []

    async def fake_run(agent, payload, max_turns=8):
        calls.append(agent)
        if agent == "intent":
            return {"goal": "Read CRM records"}
        if agent == "router":
            return {"tools": [{"slug": "crm", "role": "source", "rationale": "Reads records"}]}
        if agent == "compact_builder":
            return {
                "name": "Read CRM", "interpretation": "Read records",
                "steps": [{
                    "key": "read_records", "agent": "CRM Agent", "tool_slug": "crm",
                    "operation": "records.read", "arguments_json": "{}",
                    "reason": "Read records", "expected_output": "Current records",
                    "consequential": False, "depends_on": [], "required_evidence": [],
                }],
            }
        raise AssertionError("Supervisor must change route after repeated malformed plans")

    monkeypatch.setattr(agent_runtime, "build_agents", lambda: agents)
    monkeypatch.setattr(agent_runtime, "_run", fake_run)
    result = asyncio.run(create_plan(
        "Read CRM records", [{"slug": "crm", "allowed_operations": ["records.read"],
                              "connected": True}], preferred_route="compact",
    ))
    assert calls == ["intent", "router", "compact_builder"]
    assert result.planning_artifacts["planner_recovery_mode"] == "supervisor_compact"


def test_combined_planner_retries_invalid_json_once(monkeypatch) -> None:
    calls = []

    async def fake_run(agent, payload, max_turns=8):
        calls.append(payload)
        if len(calls) == 1:
            raise RuntimeError("Invalid JSON when parsing model output")
        return {
            "objective": {"goal": "Read CRM records"},
            "toolset": {
                "tools": [
                    {"slug": "crm", "role": "source", "rationale": "Reads records"}
                ]
            },
            "plan": {
                "name": "Read CRM",
                "interpretation": "Read the requested CRM records",
                "steps": [
                    {
                        "key": "read_records",
                        "agent": "data",
                        "tool_slug": "crm",
                        "operation": "records.read",
                        "reason": "Retrieve the records",
                        "expected_output": "CRM records",
                    }
                ],
            },
        }

    monkeypatch.setattr(agent_runtime, "build_agents", lambda: {"planner": object()})
    monkeypatch.setattr(agent_runtime, "_run", fake_run)

    result = asyncio.run(create_plan("Read CRM records", [
        {"slug": "crm", "allowed_operations": ["records.read"], "connected": True}
    ]))

    assert len(calls) == 2
    assert "response_recovery" in calls[1]
    assert result.steps[0].operation == "records.read"


def test_combined_planner_retries_schema_validation_failure(monkeypatch) -> None:
    calls = []

    async def no_sleep(_delay):
        return None

    async def fake_run(agent, payload, max_turns=8):
        calls.append(payload)
        if len(calls) == 1:
            return {"not": "a planning bundle"}
        return {
            "objective": {"goal": "Read CRM records"},
            "toolset": {
                "tools": [
                    {"slug": "crm", "role": "source", "rationale": "Reads records"}
                ]
            },
            "plan": {
                "name": "Read CRM",
                "interpretation": "Read the requested CRM records",
                "steps": [
                    {
                        "key": "read_records",
                        "agent": "data",
                        "tool_slug": "crm",
                        "operation": "records.read",
                        "reason": "Retrieve the records",
                        "expected_output": "CRM records",
                    }
                ],
            },
        }

    monkeypatch.setattr(agent_runtime, "build_agents", lambda: {"planner": object()})
    monkeypatch.setattr(agent_runtime, "_run", fake_run)
    monkeypatch.setattr(agent_runtime.asyncio, "sleep", no_sleep)

    result = asyncio.run(create_plan("Read CRM records", [
        {"slug": "crm", "allowed_operations": ["records.read"], "connected": True}
    ]))

    assert len(calls) == 2
    assert result.steps[0].operation == "records.read"


def test_create_plan_falls_back_to_staged_agents_after_combined_recovery(monkeypatch) -> None:
    planner = object()
    intent = object()
    router = object()
    builder = object()
    calls = []

    async def no_sleep(_delay):
        return None

    async def fake_run(agent, payload, max_turns=8):
        calls.append(agent)
        if agent is planner:
            raise RuntimeError("combined structured output failed")
        if agent is intent:
            return {"goal": "Turn research notes into Jira tasks"}
        if agent is router:
            return {
                "tools": [
                    {"slug": "notion", "role": "source", "rationale": "Find notes"},
                    {"slug": "jira", "role": "destination", "rationale": "Create tasks"},
                ]
            }
        return {
            "name": "Research notes to Jira",
            "interpretation": "Turn research notes into reviewed Jira tasks",
            "steps": [
                {
                    "key": "find_notes",
                    "agent": "research",
                    "tool_slug": "notion",
                    "operation": "notion.search",
                    "arguments": {"query": "research notes"},
                    "reason": "Find the research notes",
                    "expected_output": "Matching research notes",
                },
                {
                    "key": "create_task",
                    "agent": "delivery",
                    "tool_slug": "jira",
                    "operation": "jira.issue.create",
                    "arguments": {
                        "project_key": "{{inputs.project_key}}",
                        "summary": "{{steps.find_notes.title}}",
                    },
                    "reason": "Create a reviewed Jira task",
                    "expected_output": "Created Jira task",
                    "consequential": True,
                    "depends_on": ["find_notes"],
                },
            ],
        }

    monkeypatch.setattr(
        agent_runtime,
        "build_agents",
        lambda: {"planner": planner, "intent": intent, "router": router, "builder": builder},
    )
    monkeypatch.setattr(agent_runtime, "_run", fake_run)
    monkeypatch.setattr(agent_runtime.asyncio, "sleep", no_sleep)

    result = asyncio.run(
        create_plan(
            "Turn action items from my research notes into Jira tasks",
            [
                {
                    "slug": "notion",
                    "allowed_operations": ["notion.search"],
                    "connected": True,
                },
                {
                    "slug": "jira",
                    "allowed_operations": ["jira.issue.create"],
                    "connected": False,
                },
            ],
        )
    )

    assert calls.count(planner) == 3
    assert calls[-3:] == [intent, router, builder]
    assert result.planning_artifacts["planner_recovery_mode"] == "staged"
    assert result.planning_artifacts["connection_requirements"] == ["jira"]


def test_create_plan_repairs_false_missing_capability_from_catalog(monkeypatch) -> None:
    planner = object()
    intent = object()
    router = object()
    builder = object()
    calls = []

    async def fake_run(agent, payload, max_turns=8):
        calls.append(agent)
        if agent is planner:
            return {
                "objective": {"goal": "Read Meta Ads campaign performance"},
                "toolset": {
                    "tools": [],
                    "missing_capabilities": ["Meta Ads campaign reporting"],
                },
                "plan": {
                    "name": "Campaign report",
                    "interpretation": "Read campaign performance",
                    "steps": [{
                        "key": "read_campaigns",
                        "agent": "data",
                        "tool_slug": "meta-ads",
                        "operation": "api.request",
                        "reason": "Read campaign performance",
                        "expected_output": "Campaign metrics",
                    }],
                },
            }
        if agent is intent:
            return {"goal": "Read Meta Ads campaign performance"}
        if agent is router:
            assert payload["response_recovery"]
            return {
                "tools": [{
                    "slug": "meta-ads",
                    "role": "source",
                    "rationale": "Provides campaign performance",
                }],
                "missing_capabilities": [],
            }
        return {
            "name": "Campaign report",
            "interpretation": "Read campaign performance",
            "steps": [{
                "key": "read_campaigns",
                "agent": "data",
                "tool_slug": "meta-ads",
                "operation": "api.request",
                "arguments": {},
                "reason": "Read campaign performance",
                "expected_output": "Campaign metrics",
            }],
        }

    monkeypatch.setattr(
        agent_runtime,
        "build_agents",
        lambda: {
            "planner": planner,
            "intent": intent,
            "router": router,
            "builder": builder,
        },
    )
    monkeypatch.setattr(agent_runtime, "_run", fake_run)

    result = asyncio.run(create_plan(
        "Build a Meta Ads campaign report",
        [{
            "slug": "meta-ads",
            "name": "Meta Ads",
            "kind": "universal",
            "allowed_operations": ["api.request"],
            "connected": False,
        }],
    ))

    assert calls[:4] == [planner, intent, router, builder]
    assert result.steps[0].tool_slug == "meta-ads"
    assert result.planning_artifacts["connection_requirements"] == ["meta-ads"]
    assert result.planning_artifacts["planner_recovery_mode"] == "staged_capability_repair"


def test_create_plan_compacts_staged_recovery_after_input_limit(monkeypatch) -> None:
    planner = object()
    intent = object()
    router = object()
    builder = object()
    staged_payloads = {}

    async def fake_run(agent, payload, max_turns=8):
        if agent is planner:
            raise agent_runtime.ModelInputTooLarge("context_length_exceeded")
        if agent is intent:
            staged_payloads["intent"] = payload
            return {"goal": "Read CRM records"}
        if agent is router:
            staged_payloads["router"] = payload
            return {
                "tools": [
                    {"slug": "crm", "role": "source", "rationale": "Read records"}
                ]
            }
        staged_payloads["builder"] = payload
        return {
            "name": "Read CRM records",
            "interpretation": "Read current CRM records",
            "steps": [
                {
                    "key": "read_records",
                    "agent": "research",
                    "tool_slug": "crm",
                    "operation": "records.read",
                    "arguments": {},
                    "reason": "Read current records",
                    "expected_output": "Current records",
                }
            ],
        }

    monkeypatch.setattr(
        agent_runtime,
        "build_agents",
        lambda: {
            "planner": planner,
            "intent": intent,
            "router": router,
            "builder": builder,
        },
    )
    monkeypatch.setattr(agent_runtime, "_run", fake_run)

    result = asyncio.run(
        create_plan(
            "Read CRM records",
            [
                {
                    "slug": "crm",
                    "name": "CRM",
                    "kind": "api",
                    "allowed_operations": ["records.read"],
                    "connected": True,
                    "operation_contracts": [
                        {
                            "name": "records.read",
                            "input_schema": {"type": "object", "properties": {}},
                            "output_schema": {"description": "large provider schema"},
                        }
                    ],
                },
                {
                    "slug": "unused",
                    "name": "Unused",
                    "kind": "api",
                    "allowed_operations": ["unused.read"],
                    "connected": True,
                    "operation_contracts": [
                        {
                            "name": "unused.read",
                            "output_schema": {"description": "must not reach builder"},
                        }
                    ],
                },
            ],
        )
    )

    assert "executable_tool_inventory" not in staged_payloads["intent"]
    assert all(
        "operation_contracts" not in item
        for item in staged_payloads["router"]["executable_tool_inventory"]
    )
    assert [
        item["slug"]
        for item in staged_payloads["builder"]["executable_tool_inventory"]
    ] == ["crm"]
    assert result.planning_artifacts["planner_recovery_mode"] == "staged_input_limit"


def test_normalizer_infers_prior_step_dependencies_and_write_safety() -> None:
    workflow = plan(
        PlanStep(
            key="draft_emails",
            agent="writer",
            tool_slug="openai",
            operation="text.generate",
            reason="Draft emails",
            expected_output="Email drafts",
        ),
        PlanStep(
            key="send_emails",
            agent="communications",
            tool_slug="gmail",
            operation="gmail.send",
            arguments={"drafts": "{{steps.draft_emails.items}}"},
            reason="Send approved drafts",
            expected_output="Send receipts",
        ),
    )

    normalized = normalize_plan_graph(workflow)

    assert normalized.steps[1].depends_on == ["draft_emails"]
    assert normalized.steps[1].consequential is True


def test_create_plan_does_not_reprompt_for_mechanical_graph_repairs(monkeypatch) -> None:
    calls = []

    async def fake_run(agent, payload, max_turns=8):
        calls.append(payload)
        return {
            "objective": {"goal": "Draft and send email"},
            "toolset": {
                "tools": [
                    {"slug": "writer", "role": "draft", "rationale": "Writes the draft"},
                    {"slug": "gmail", "role": "send", "rationale": "Sends the email"},
                ]
            },
            "plan": {
                "name": "Draft and send",
                "interpretation": "Draft and send an email",
                "steps": [
                    {
                        "key": "draft_emails", "agent": "writer", "tool_slug": "writer",
                        "operation": "text.generate", "reason": "Draft it", "expected_output": "Drafts",
                    },
                    {
                        "key": "send_emails", "agent": "communications", "tool_slug": "gmail",
                        "operation": "gmail.send", "arguments": {"drafts": "{{steps.draft_emails.items}}"},
                        "reason": "Send it", "expected_output": "Receipts",
                    },
                ],
            },
        }

    monkeypatch.setattr(agent_runtime, "build_agents", lambda: {"planner": object()})
    monkeypatch.setattr(agent_runtime, "_run", fake_run)

    result = asyncio.run(create_plan("Draft and send", [
        {"slug": "writer", "allowed_operations": ["text.generate"], "connected": True},
        {"slug": "gmail", "allowed_operations": ["gmail.send"], "connected": True},
    ]))

    assert len(calls) == 1
    assert result.steps[1].depends_on == ["draft_emails"]
    assert result.steps[1].consequential is True
    assert result.planning_artifacts["timings_ms"]["repair"] == 0


def test_planning_clock_resolves_weekdays_across_year_boundary():
    from datetime import datetime
    context = agent_runtime.planning_temporal_context(datetime(2026, 12, 31, 12, tzinfo=UTC))
    assert context["this_week_dates"]["friday"] == "2027-01-01"
    assert context["next_occurrence_dates"]["monday"] == "2027-01-04"
    assert context["user_timezone"] is None


def test_materializer_repairs_layout_contract_before_returning_for_approval(monkeypatch):
    calls = []
    async def fake_run(agent, payload, **kwargs):
        calls.append(dict(payload))
        items = ["Grounded milestone"] * (6 if len(calls) == 1 else 5)
        return {"arguments": {"title": "Roadmap", "phases": [{"period": "Days 1–30", "title": "Foundation", "items": items}]}}
    async def no_sleep(delay):
        pass
    monkeypatch.setattr(agent_runtime, "_run", fake_run)
    monkeypatch.setattr(agent_runtime.asyncio, "sleep", no_sleep)
    result = asyncio.run(materialize_action_arguments("Create one roadmap slide",
        {"tool_slug": "canva", "operation": "canva.presentation.create"}, {"steps": {}}))
    assert len(calls) == 2
    assert "at most 5 items" in calls[1]["argument_validation_error"]
    assert len(result["phases"][0]["items"]) == 5


def test_materializer_fits_generated_text_without_another_model_retry(monkeypatch):
    calls = []

    async def fake_run(agent, payload, **kwargs):
        calls.append(dict(payload))
        return {
            "arguments": {
                "title": "Munich weather, forecast, clothing, source, and update time",
                "phases": [{
                    "period": "Today",
                    "title": "Forecast",
                    "items": ["Cool and dry"],
                }],
            }
        }

    monkeypatch.setattr(agent_runtime, "_run", fake_run)

    result = asyncio.run(
        materialize_action_arguments(
            "Create a Munich weather presentation",
            {"tool_slug": "canva", "operation": "canva.presentation.create"},
            {"steps": {}},
        )
    )

    assert len(calls) == 1
    assert len(result["title"]) <= 50
    assert result["title"].endswith("…")


@pytest.mark.parametrize("repaired", [True, False])
async def test_rejected_synthesis_rechecks_saved_evidence_once(monkeypatch, repaired):
    receipts = [{"step_id": "read", "operation": "canva.import.get",
                 "provider_result": {"title": "Design collection"}}]
    calls = []

    async def review(_agent, payload, **_kwargs):
        calls.append(payload)
        passed = repaired and len(calls) == 2
        return {"summary": "Design collection", "deliverable": "Saved design",
                "validation_passed": passed, "required_fixes": [] if passed else ["Check title"]}

    monkeypatch.setattr(agent_runtime, "_run", review)
    result = await synthesize_result("Show the title", receipts)
    assert result.validation_passed is repaired
    assert len(calls) == 2
    assert "review_feedback" not in calls[0]
    assert calls[1]["review_feedback"]["previous_concerns"] == ["Check title"]
    assert calls[1]["accepted_artifacts"] == calls[0]["accepted_artifacts"]
    assert calls[1]["original_request"] == calls[0]["original_request"]


@pytest.mark.parametrize(("initial", "second", "expected", "count"), [
    ("unverified", "verified", "verified", 2),
    ("unverified", "unverified", "unverified", 2),
    ("failed", "verified", "failed", 1),
    ("unverified", "invalid_id", "unverified", 2),
    ("unverified", "corrections", "unverified", 2),
])
async def test_final_recheck_preserves_receipt_requirements(monkeypatch, initial, second, expected, count):
    calls = []

    async def review(_agent, payload):
        calls.append(payload)
        status = initial if len(calls) == 1 else second
        return {"status": "verified" if status in {"invalid_id", "corrections"} else status,
                "reasons": ["Check title"],
                "required_fixes": ["Missing title"] if status == "corrections" else [],
                "evidence_step_ids": ["unknown" if status == "invalid_id" else "read"]}

    monkeypatch.setattr(agent_runtime, "_run", review)
    receipts = [{"step_id": "read", "operation": "canva.import.get", "critic": {"action": "accept"},
                 "provider_result": {"title": "Design collection"}}]
    result = await agent_runtime.verify_outcome("Show the title", {"steps": []}, receipts)
    assert result.status == expected
    assert len(calls) == count
    if count == 2:
        assert calls[1]["review_feedback"]["previous_concerns"] == ["Check title"]
        assert calls[1]["accepted_evidence_index"] == calls[0]["accepted_evidence_index"]
