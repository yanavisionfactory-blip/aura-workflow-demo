"""Standalone Canva briefs must agree on research scope before the first write."""
from unittest import TestCase

from app.presentation_sources import (
    CanvaResearchPlanError,
    source_presentation_operation_pairs,
    source_presentation_requirements,
    standalone_canva_research,
    validate_source_presentation_plan,
)
from app.schemas import PlanStep, WorkflowPlan


BRIEF = "Create one Canva slide about how to build a design collection."
RESEARCH = BRIEF + " Search the internet for guidance."


def step(key, operation, arguments, *parents):
    return PlanStep(key=key, agent="Planner", operation=operation,
                    tool_slug="canva" if operation.startswith("canva.") else "aura",
                    reason="Prepare slide", expected_output="Evidence",
                    arguments=arguments, depends_on=list(parents))


def plan():
    return WorkflowPlan(name="Collection", interpretation="Source-backed slide", steps=[
        step("search", "web.search", {"query": "design collections"}),
        step("page", "web.page.read", {"url": "{{steps.search.results[0].url}}"}, "search"),
        step("compose", "report.compose", {"presentation": True, "sources": [
            {"id": "guide", "title": "Guide", "content": "{{steps.page.url}} {{steps.page.text}}"}
        ]}, "page"),
        step("design", "canva.presentation.create",
             {"phases": "{{steps.compose.presentation.phases}}"}, "compose"),
    ])


class CanvaResearchScopeTests(TestCase):
    def test_plain_slide_needs_no_web_access(self):
        plain = plan()
        plain.steps = [step("design", "canva.presentation.create", {"phases": ["Tips"]})]
        for request in (BRIEF, BRIEF + " No internet research.", BRIEF + " Use online templates.", BRIEF + " Do not search the web.",
                        "Create a Canva slide about internet research."):
            with self.subTest(request=request):
                validate_source_presentation_plan(request, plain)
                self.assertFalse(standalone_canva_research(request))
                self.assertFalse(source_presentation_requirements(request))

    def test_reject_general_guidance_substitution(self):
        draft = plan()
        draft.steps = [step("design", "canva.presentation.create", {"phases": ["Tips"]}),
                       step("read", "canva.import.get", {}, "design")]
        draft.planning_artifacts["presentation_research_scope"] = "project_only"
        for request in (RESEARCH, BRIEF + " Use online sources.", BRIEF + " Research this online."):
            with self.subTest(request=request), self.assertRaises(CanvaResearchPlanError):
                validate_source_presentation_plan(request, draft)

    def test_scope_is_local_to_standalone_canva(self):
        self.assertFalse(standalone_canva_research("Search the internet for an article."))
        self.assertFalse(standalone_canva_research(
            "Read files from Google Drive and make Canva slides. Search the web."))
        self.assertFalse(standalone_canva_research(RESEARCH + " Instead, skip internet research."))

    def test_catalog_keeps_only_available_support(self):
        inventory = [{"slug": "aura", "allowed_operations": ["web.search", "report.compose", "other"]}]
        self.assertEqual(source_presentation_operation_pairs(RESEARCH, inventory),
                         {("aura", "web.search"), ("aura", "report.compose")})
        self.assertIn("web.page.read", source_presentation_requirements(RESEARCH)[0])

    def test_research_must_feed_slide(self):
        draft = plan()
        validate_source_presentation_plan(RESEARCH, draft)
        draft.steps[1].optional = True
        with self.assertRaises(CanvaResearchPlanError):
            validate_source_presentation_plan(RESEARCH, draft)
        draft = plan()
        draft.steps[2].arguments["sources"][0]["content"] = "{{steps.page.url}}"
        with self.assertRaises(CanvaResearchPlanError):
            validate_source_presentation_plan(RESEARCH, draft)
        draft = plan()
        draft.steps[-1].arguments = {"title": "{{steps.compose.title}}", "phases": ["Generic"]}
        with self.assertRaises(CanvaResearchPlanError):
            validate_source_presentation_plan(RESEARCH, draft)
