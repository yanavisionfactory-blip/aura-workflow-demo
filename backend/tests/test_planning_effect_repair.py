"""Regression coverage for missing writes and draft-only requests."""

import unittest

from pydantic import ValidationError

from app.agent_runtime import intent_bounded_tool_inventory
from app.llm_planner import _selected_repair_format
from app.request_contracts import (
    draft_only_email_request,
    draft_planning_inventory,
    is_gmail_delivery_step,
    requested_effects,
)


def step(key, slug, operation, depends_on=()):
    return {"key": key, "tool_slug": slug, "operation": operation, "agent": "planner",
                "arguments_json": "{}", "reason": "test", "expected_output": "result",
                "consequential": True, "depends_on": list(depends_on), "required_evidence": []}


class TestPlanningEffects(unittest.TestCase):
    def setUp(self):
        self.inventory = []
        self.manifests = {}
        for slug, operations in {
            "google": ["sheets.read", "gmail.send"],
            "gmail": ["gmail.create-draft", "gmail.send-email"],
            "canva": ["canva.design.create", "canva.designs.list"],
            "canva-enterprise": ["canva-enterprise.create-design-from-brand-template",
                                 "canva-enterprise.export-design", "canva-enterprise.upload-asset"],
        }.items():
            modules = [
                {"name": op, "description": "Create draft without send" if op == "gmail.create-draft" else "",
                     "permission_scope": "read" if op.endswith((".read", ".list")) else "write"}
                for op in operations
            ]
            self.inventory.append({"slug": slug, "allowed_operations": operations, "operation_contracts": modules})
            self.manifests[slug] = {"capabilities": modules}

    def test_invitation_repair_requires_real_creation_and_keeps_order(self):
        prompt = ("Read guest names and email addresses from Google Sheets, create personalized "
                  "event invitations using a Canva template, and draft an email in Gmail for "
                  "each guest with their invitation attached. Ask for approval before sending.")
        self.assertTrue(draft_only_email_request(prompt))
        effects = requested_effects(prompt, self.inventory, self.manifests)
        self.assertEqual([e["effect"] for e in effects], ["canva create", "gmail create"])
        inventory = draft_planning_inventory(self.inventory, self.manifests)
        schema = _selected_repair_format(inventory, [], effects)
        response = {"name": "Invites", "interpretation": prompt,
                        "selected_app_2": step("invite", "canva-enterprise",
                                            "canva-enterprise.create-design-from-brand-template", ["guests"]),
                        "selected_app_1": step("draft", "gmail", "gmail.create-draft", ["invite"]),
                        "other_steps": [step("guests", "google", "sheets.read")],
                        "step_order": ["guests", "invite", "draft"]}
        plan = schema.model_validate(response).ordered_plan()
        self.assertEqual([s.key for s in plan.steps], response["step_order"])
        for slug, op in (("canva", "canva.designs.list"), ("canva-enterprise", "canva-enterprise.export-design"),
                         ("canva-enterprise", "canva-enterprise.upload-asset")):
            with self.assertRaises(ValidationError):
                schema.model_validate({**response, "selected_app_2": step("invite", slug, op)})
        del response["selected_app_2"]
        with self.assertRaises(ValidationError):
            schema.model_validate(response)

    def test_draft_is_neither_a_send_nor_permission_to_send(self):
        prompt = ("Read the event title from Google Sheets, create one invitation in Canva, "
                  "and draft one Gmail email with the Canva link. Do not send.")
        self.assertTrue(draft_only_email_request(prompt))
        self.assertFalse(is_gmail_delivery_step(step("draft", "gmail", "gmail.create-draft"), self.manifests))
        inventory = draft_planning_inventory(self.inventory, self.manifests)
        for item in inventory:
            self.assertEqual(item["allowed_operations"], [m["name"] for m in item["operation_contracts"]])
            self.assertFalse({"gmail.send", "gmail.send-email"}.intersection(item["allowed_operations"]))
        self.assertIn("gmail.send", self.inventory[0]["allowed_operations"])
        self.assertIn("gmail.create-draft", inventory[1]["allowed_operations"])
        self.assertTrue(is_gmail_delivery_step({"operation": "sheets.read", "tool_slug": "google",
                                                   "fallback_operation": "gmail.send-email",
                                                   "fallback_tool_slug": "gmail"}, self.manifests))

    def test_report_requires_delivery_even_with_an_explicit_source(self):
        prompt = "Read Canva designs and email me the weekly report."
        inventory = intent_bounded_tool_inventory(prompt, self.inventory)
        self.assertTrue(any("gmail.send" in item["allowed_operations"] for item in inventory))
        effects = requested_effects(prompt, self.inventory, self.manifests)
        self.assertEqual([e["effect"] for e in effects], ["gmail send"])
        schema = _selected_repair_format(inventory, ["Gmail"], effects)
        response = {"name": "Report", "interpretation": prompt, "other_steps": [], "step_order": ["mail"]}
        for op in ("gmail.create-draft", "gmail.send-email"):
            candidate = dict(response, selected_app_1=step("mail", "gmail", op))
            if op == "gmail.create-draft":
                with self.assertRaises(ValidationError):
                    schema.model_validate(candidate)
            else:
                self.assertEqual(schema.model_validate(candidate).ordered_plan().steps[0].operation, op)
