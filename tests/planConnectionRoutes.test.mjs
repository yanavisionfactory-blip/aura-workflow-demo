import test from "node:test";
import assert from "node:assert/strict";
import { alternativePlanConnection, planConnectionRevision, docsRecoveryChoice } from "../src/lib/planConnectionRoutes.mjs";

const tool = { name: "Google Sheets", provider: "google" };
const entry = { name: "Google Sheets", provider: "google-sheets", connectable: true,
  preferredConnection: true, connectionBackend: "pipedream",
  routes: [{ provider: "google-sheets", connectionBackend: "pipedream", connectable: true }] };

test("a blocked shared Google plan offers only the released dedicated app route", () => {
  assert.equal(alternativePlanConnection(tool, [entry]), "google-sheets");
  assert.equal(alternativePlanConnection({ ...tool, provider: "google-sheets" }, [entry]), null);
  for (const change of [{ connectable: false }, { routes: [] },
    { routes: [{ provider: "google-sheets", connectionBackend: "nango", connectable: true }] },
    { routes: [{ provider: "unreleased", connectionBackend: "pipedream", connectable: true }] },
    { routes: [{ provider: "google-sheets", connectionBackend: "pipedream", connectable: false }] }]) {
    assert.equal(alternativePlanConnection(tool, [{ ...entry, ...change }]), null);
  }
  assert.equal(alternativePlanConnection({ name: "Google Drive", provider: "google" }, [entry]), null);
});

test("a released alternative does not need to be the catalog's default connection", () => {
  assert.equal(alternativePlanConnection(tool, [{ ...entry, preferredConnection: false }]), "google-sheets");
  assert.equal(alternativePlanConnection(tool, [{ ...entry, provider: "google",
    preferredConnection: false, connectionBackend: "nango",
    routes: [{ provider: "google", connectionBackend: "nango", connectable: true }, ...entry.routes],
  }]), "google-sheets");
});

test("switching creates a review instruction and preserves other explicit route choices", () => {
  const current = { docs: "google-docs" };
  const revision = planConnectionRevision(tool, "google-sheets", current);
  assert.deepEqual(revision.connectionRoutes, { docs: "google-docs", sheets: "google-sheets" });
  assert.deepEqual(current, { docs: "google-docs" });
  assert.match(revision.instruction, /review before any external action/);
  assert.match(revision.instruction, /verification read/);
  assert.throws(() => planConnectionRevision(tool, "google"), /not available/);
});

test("Docs recovery creates a new dedicated draft and never substitutes a dispatched write", () => {
  const recovery = { toolSlug: "google-docs-composio", blockerAction: "reconnect_account" };
  const run = { id: "saved", prompt: "Summarize one document", steps: [
    { status: "pending", consequential: true }], inputs: { connection_routes: { sheets: "google-sheets" } } };
  const before = JSON.stringify(run);
  assert.deepEqual(docsRecoveryChoice(recovery, run).connectionRoutes, { docs: "google-docs", sheets: "google-sheets" });
  assert.equal(JSON.stringify(run), before);
  assert.equal(docsRecoveryChoice({ ...recovery, toolSlug: "google-drive-composio" }, run), null);
  assert.equal(docsRecoveryChoice({ ...recovery, blockerAction: "review_result" }, run), null);
  for (const status of ["completed", "running", "failed", "uncertain"]) {
    assert.equal(docsRecoveryChoice(recovery, { ...run, steps: [{ consequential: true, status }] }), null);
  }
  const docs = { name: "Google Docs", provider: recovery.toolSlug };
  assert.equal(alternativePlanConnection(docs, [entry]), null);
  assert.equal(alternativePlanConnection(docs, [{ ...entry, name: docs.name,
    routes: [{ provider: "google-docs", connectionBackend: "pipedream", connectable: true }] }]), "google-docs");
});
