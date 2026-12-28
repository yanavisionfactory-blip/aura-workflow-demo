import test from "node:test";
import assert from "node:assert/strict";
import { completedAnswer, missingRequestedApps } from "../src/lib/workflowCoverage.mjs";

const request = "Use my connected Gmail and Google Calendar in a single read-only workflow. Compare both.";
const apps = { Gmail: true, "Google Calendar": true, Slack: true, Jira: true };
const profile = { toolSlug: "gmail", operation: "gmail.get-current-user" };
test("flag a missing required app even when the remaining step has access", () => {
  assert.deepEqual(missingRequestedApps(request, [profile], apps), ["Google Calendar"]);
  assert.deepEqual(missingRequestedApps(request, [profile, { tool_slug: "google-calendar-composio" }], apps), []);
  assert.deepEqual(missingRequestedApps(request, [profile, { tool: "Workspace", operation: "calendar.events.list" }], apps), []);
});
test("respect omissions, alternatives and non-directive mentions", () => {
  assert.deepEqual(missingRequestedApps(request, [profile], apps, ["calendar"]), []);
  for (const text of ["Use Gmail or Google Calendar.", "Search for Gmail and Google Calendar.", "Use Gmail and summarize the results."]) {
    assert.deepEqual(missingRequestedApps(text, [profile], apps), []);
  }
  assert.deepEqual(missingRequestedApps("Use Gmail, Slack, and Jira.", [profile], apps), ["Slack", "Jira"]);
});
test("surface the distinct final answer on both live and reopened results", () => {
  const detail = "Domain: gmail.com. No Drive match.";
  assert.equal(completedAnswer({status:"completed", outcomes:[{detail}]}, "Both checks completed."), detail);
  assert.equal(completedAnswer({status:"completed", outcomes:[{detail:" 77 "}]}, "77"), "");
  for (const status of ["failed","needs_attention","running",undefined]) {
    assert.equal(completedAnswer({status, outcomes:[{detail}]}, "Pending"), "");
  }
});
