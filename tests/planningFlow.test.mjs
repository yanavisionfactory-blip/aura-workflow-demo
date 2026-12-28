import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import {
  approvalStartFailure,
  planningConnectionRequirements,
  planningConnectionsEnabled,
  planningDisposition,
  promptConnectionRequirements,
  shouldStartFreshPlanningRun,
  unavailablePlanningState,
} from "../src/lib/planningFlow.mjs";

test("a rejected Start request stays on the reviewable plan", () => {
  assert.deepEqual(
    approvalStartFailure(
      {
        status: "awaiting_approval",
        blocker: { code: "plan_approval_required" },
        plan: { steps: [{ operation: "weather.forecast" }] },
      },
      { status: 422, message: "Plan failed authorization" },
    ),
    { status: 422, message: "Plan failed authorization" },
  );
  assert.equal(
    approvalStartFailure(
      { status: "waiting_for_action", blocker: { code: "connection_required" } },
      { status: 409 },
    ),
    null,
  );
});

test("a completed backend plan proceeds to user review", () => {
  assert.equal(planningDisposition({
    status: "awaiting_approval",
    plan: { steps: [{ operation: "sheets.read" }] },
  }), "review");
});

test("pre-execution blockers cannot manufacture an executable fallback", () => {
  for (const status of ["blocked", "failed", "cancelled"]) {
    assert.equal(planningDisposition({ status }), "unavailable");
  }
  assert.equal(planningDisposition({ status: "waiting_for_action" }), "unavailable");
});

test("a terminal planning failure replaces the language draft with the backend blocker", () => {
  const state = unavailablePlanningState({
    status: "blocked",
    blocker: { message: "AURA couldn't verify a safe plan with the available connector contracts." },
  });
  assert.deepEqual(state.steps, []);
  assert.equal(state.compileState, "blocked");
  assert.equal(state.error, "AURA couldn't verify a safe plan with the available connector contracts.");
});

test("a missing provider becomes an actionable connection state", () => {
  const run = {
    status: "waiting_for_action",
    result: {
      status: "waiting_for_connection",
      missing_capabilities: ["meta-ads", "meta-ads"],
    },
    blocker: { code: "connection_required", tool_slug: "meta-ads" },
  };
  assert.equal(planningDisposition(run), "connection");
  assert.deepEqual(planningConnectionRequirements(run), ["meta-ads"]);
});

test("the connection checklist preserves every unsatisfied provider", () => {
  const run = {
    status: "waiting_for_action",
    connection_requirements: [
      { canonical_provider: "linear", status: "required" },
      { canonical_provider: "slack", status: "required" },
      { canonical_provider: "notion", status: "satisfied" },
    ],
    result: {
      status: "waiting_for_connection",
      missing_capabilities: ["linear", "slack"],
    },
  };

  assert.equal(planningDisposition(run), "connection");
  assert.deepEqual(planningConnectionRequirements(run), ["linear", "slack"]);
});

test("unfinished durable planning remains in background wait state", () => {
  for (const status of ["queued", "planning", "recovering", undefined]) {
    assert.equal(planningDisposition({ status }), "wait");
  }
});

test("a direct LLM planning failure returns a retryable state", () => {
  assert.equal(planningDisposition({
    status: "waiting_for_action",
    blocker: { code: "planning_retry_required", retryable: true },
    result: { status: "planning_unavailable" },
  }), "unavailable");
});

test("the UI displays the validated backend LLM plan without a second browser planner", () => {
  const source = readFileSync(
    new URL("../src/pages/Demo.jsx", import.meta.url),
    "utf8",
  );
  const planViewSource = readFileSync(
    new URL("../src/components/aura/PlanView.jsx", import.meta.url),
    "utf8",
  );

  assert.equal(source.includes("instantLanguagePlan(draftIntent"), false);
  assert.equal(source.includes("const draft = await aura.integrations.Core.InvokeLLM({"), false);
  assert.equal(source.includes("prompt: languageDraftPrompt("), false);
  assert.equal(source.includes("aura_visible_plan:"), false);
  assert.equal(source.includes("run.inputs?.aura_visible_plan"), false);
  assert.equal(source.includes("...uiPlanFromRun(run), provisional: false, compileState: \"ready\""), true);
  assert.equal(source.includes("setPlan(completedPlan)"), true);
  assert.equal(source.includes("unmatchedWriteTools("), false);
  assert.equal(source.includes("AURA is repairing an invalid plan before execution."), false);
  assert.equal(source.includes("LLM planning unavailable"), true);
  assert.equal(planViewSource.includes("validating exact actions backstage"), false);
  assert.equal(planViewSource.includes("validatingExecution || missingTools.length"), false);
  assert.equal(source.includes("queuedPlanStartRef.current"), false);
  assert.equal(source.includes("hasImmediateActionPreview(compiledPlan.steps, queuedStart.autoApprove)"), false);
  assert.equal(source.includes("PLANNING_WAIT_TIMEOUT_MS"), false);
  assert.equal(source.includes('.replace(/^i\\s+will\\s+/i, "")'), true);
  assert.equal(source.includes("firstPersonStepCopy(step.reason)"), true);
  assert.equal(planViewSource.includes('plan.compileState !== "ready"'), false);
  assert.equal(planViewSource.includes('["starting", "waiting_for_connection"].includes(plan.compileState)'), false);
  assert.equal(planViewSource.includes('!plan.provisional && missingTools.length > 0'), true);
  assert.equal(source.includes('Poem + illustrations pilot'), false);
  assert.equal(source.includes('Set up a four-app pilot'), false);
  assert.equal(source.includes('if (plan?.compileState === "blocked") {'), true);
  assert.equal(source.includes("handleRetryPlanning();"), true);
  const approveSource = source.slice(
    source.indexOf("const handleApprove = useCallback"),
    source.indexOf("const handlePreviewApprove = useCallback"),
  );
  assert.equal(approveSource.includes('setPhase("executing")'), false);
  assert.equal(approveSource.includes('startPythonExecution()'), true);
  assert.equal(planViewSource.includes("AURA is checking the exact steps"), false);
  assert.equal(planViewSource.includes('!readinessPassed'), true);
});

test("Start selects output review from the actual plan and review preference", () => {
  const source = readFileSync(
    new URL("../src/pages/Demo.jsx", import.meta.url),
    "utf8",
  );
  const api = readFileSync(
    new URL("../src/lib/auraApi.js", import.meta.url),
    "utf8",
  );

  assert.equal(source.includes("VITE_STAGED_ACTION_REVIEW_ENABLED"), false);
  assert.equal(source.includes("startPythonPreparation"), false);
  assert.equal(source.includes("hasImmediateActionPreview(steps, autoApprove)"), false);
  assert.ok(source.includes("const options = planReviewOptions(editedSteps ?? pythonPlanRef.current?.steps, reviewBetweenTools)"));
  assert.ok(source.includes("approvePythonPlan(runId, editedSteps, false, options)"));
  assert.equal(source.includes("const editedSteps = editedUiSteps?.length"), true);
  assert.equal(source.includes('setPhase("preview")'), true);
  assert.equal(source.includes("startPythonExecution(editedSteps, prepared)"), true);
  assert.match(api, /approvePythonPlan\(runId, editedSteps = null, approveConsequential = false, \{ reviewToolOutputs = false, executeReviewedPlan = false, reviewBetweenTools = true \} = \{\}\)/);
});

test("the combined preview has a renderer for every supported action family", () => {
  const preview = readFileSync(
    new URL("../src/components/aura/PreviewView.jsx", import.meta.url),
    "utf8",
  );

  for (const renderer of ["richEmail", "richTicket", "richPresentation", "richDocument"]) {
    assert.equal(preview.includes(renderer), true);
  }
  assert.equal(preview.includes("SchemaArgumentsEditor"), true);
  assert.equal(preview.includes("reviewSteps.map"), true);
});

test("the first prompt submission opens the language plan without a confirmation gate", () => {
  const source = readFileSync(
    new URL("../src/pages/Demo.jsx", import.meta.url),
    "utf8",
  );
  const submitStart = source.indexOf("const handleSubmit = useCallback");
  const submitEnd = source.indexOf("const startAlternativePlan", submitStart);
  const submitSource = source.slice(submitStart, submitEnd);

  assert.ok(submitStart >= 0 && submitEnd > submitStart);
  assert.equal(submitSource.includes("handleConfirmRef.current?.(prompt)"), true);
  assert.equal(submitSource.includes('setPhase("confirm")'), false);
  assert.equal(submitSource.includes('setPhase("plan")'), true);
});

test("an internal terminal state stays behind the run supervisor", () => {
  for (const status of ["failed", "blocked"]) {
    assert.equal(planningDisposition({
      status,
      public_status: "recovering",
      supervisor_state: { owner: "run_supervisor", status: "background_attention" },
    }), "wait");
  }
});

test("an explicitly named disconnected provider becomes a connection requirement", () => {
  assert.deepEqual(
    promptConnectionRequirements(
      "Build a report from Facebook Ads and send it with Gmail",
      [
        { name: "Meta Ads", slug: "meta-ads" },
        { name: "Gmail", slug: "gmail" },
      ],
      { Gmail: true, "Meta Ads": false }
    ),
    ["meta-ads"]
  );
});

test("generic intent does not guess a provider", () => {
  assert.deepEqual(
    promptConnectionRequirements(
      "Email a weekly advertising report",
      [{ name: "Meta Ads", slug: "meta-ads" }, { name: "Gmail", slug: "gmail" }],
      {}
    ),
    []
  );
});

test("a stopped validation never leaves the connection action spinning", () => {
  assert.equal(planningConnectionsEnabled("validating"), false);
  assert.equal(planningConnectionsEnabled("waiting_for_connection"), true);
  assert.equal(planningConnectionsEnabled("blocked"), true);
});

test("connection mode preserves the compiled plan instead of replacing it with an empty screen", () => {
  const source = readFileSync(
    new URL("../src/pages/Demo.jsx", import.meta.url),
    "utf8",
  );

  assert.equal(source.includes("...uiPlanFromRun(run)"), true);
  assert.equal(source.includes("pythonPlanRef.current = run.plan || null"), true);
});

test("an edited confirmed intent cannot reuse the previous durable planning request", () => {
  assert.equal(shouldStartFreshPlanningRun({
    nextIntent: "Read Notion notes and create Jira tasks",
    activeIntent: "Make a Canva deck about Munich weather",
    hasActiveRequest: true,
  }), true);
  assert.equal(shouldStartFreshPlanningRun({
    nextIntent: "  Read Notion notes and create Jira tasks  ",
    activeIntent: "Read Notion notes and create Jira tasks",
    hasActiveRequest: true,
  }), false);
  assert.equal(shouldStartFreshPlanningRun({
    nextIntent: "Read Notion notes",
    activeIntent: "Read Notion notes",
    hasActiveRequest: true,
    revisionInstruction: "Use Jira for the output",
  }), true);
});

test("folder path corrections preserve Unicode, emoji, punctuation and case", () => {
  for (const [before, after] of [
    ["Projects 💖 / Music", "Projects 💜 / Music"],
    ["Проект / Музыка", "Проект / Ресторан"],
    ["Guerne / Music", "Güerne / Music"],
    ["Music-A", "Music A"], ["Music", "music"],
  ]) {
    assert.equal(shouldStartFreshPlanningRun({ hasActiveRequest: true,
      activeIntent: `Read my Drive folder ${before}`, nextIntent: `Read my Drive folder ${after}` }), true);
  }
  assert.equal(shouldStartFreshPlanningRun({ hasActiveRequest: true,
    activeIntent: "Güerne", nextIntent: "Gu\u0308erne" }), false);
});

test("operator stops override stale connection requests and disable retry", () => {
  for (const code of ["operator_credentials_required", "operator_model_budget_required",
    "operator_billing_required", "automatic_repair_stopped"]) {
    const run = { status: "waiting_for_action", blocker: { code, retryable: false, message: "Contact support" },
      connection_requirements: [{ capability: "gmail" }] };
    assert.equal(planningDisposition(run), "unavailable");
    assert.equal(unavailablePlanningState(run).retryable, false);
    assert.equal(unavailablePlanningState(run).error, "Contact support");
  }
});
