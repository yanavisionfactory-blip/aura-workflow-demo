export function hasDurablePlan(runId, backendPlan) {
  return Boolean(runId && backendPlan?.steps?.length);
}

// Late reads of a previous selection must not replace a fresh user intent.
export function shouldRestoreRememberedRun({ rememberedRunId, currentRememberedRunId,
  startedAtGeneration, currentGeneration, hasCurrentIntent = false } = {}) {
  return Boolean(rememberedRunId) && rememberedRunId === currentRememberedRunId
    && startedAtGeneration === currentGeneration && !hasCurrentIntent;
}

// These values prefill the normal input only. They carry no run, account,
// approval or execution state and must never dispatch a provider operation.
export function workflowInputPrompt({ state, search = "" } = {}) {
  const candidate = typeof state?.workflowPrompt === "string"
    ? state.workflowPrompt : new URLSearchParams(search).get("prompt") || "";
  return candidate.trim() && candidate.length <= 20000 ? candidate : "";
}

export function savedRunActionLocation(prompt) {
  return { pathname: "/", state: { newWorkflow: true,
    workflowPrompt: typeof prompt === "string" && prompt.length <= 20000 ? prompt : "" } };
}

// Rebuild only the bounded campaign recipe from its reviewed source inputs.
// Upload handles are transient; saved arguments retain the source fingerprint
// and literal export rows. This is a new proposal, never an execution receipt
// or a transfer of the previous run's approval.
export function campaignRepeatPrompt(prompt, steps = []) {
  const prefix = "AURA_CAMPAIGN_REPORT_V1\n";
  if (!String(prompt || "").startsWith(prefix) || !Array.isArray(steps)
      || steps.length !== 1 || steps[0]?.operation !== "sheets.campaign_report.create") return null;
  const fields = steps[0].arguments;
  if (!fields || !/^[a-f0-9]{64}$/.test(fields.source_sha256 || "")
      || !["google_ads", "meta_ads", "ga4"].every((key) =>
        Array.isArray(fields[key]) && fields[key].length >= 2 && fields[key].length <= 100)) return null;
  const required = ["client_name", "data_status", "currency", "prior_start", "prior_end",
    "current_start", "current_end", "meta_attribution", "ga4_attribution", "source_filename"];
  if (!required.every((key) => typeof fields[key] === "string" && fields[key].trim())) return null;
  const keys = [...required, "google_attribution", "source_timezone", "source_sha256",
    "google_ads", "meta_ads", "ga4"];
  const next = prefix + JSON.stringify(Object.fromEntries(keys
    .filter((key) => fields[key] !== undefined).map((key) => [key, fields[key]])));
  return next.length <= 20000 ? next : null;
}

export function restorablePlanningRun(run = {}) {
  if (run.plan_approved) return false;
  if (run.status === "awaiting_approval") return Boolean(run.plan?.steps?.length);
  if (run.status !== "waiting_for_action") return false;
  return run.result?.status === "waiting_for_connection"
    || run.blocker?.code === "connection_required"
    || (run.connection_requirements || []).some((item) => item.status !== "satisfied");
}

export function savedRunResumeView(run = {}) {
  if (!run?.id) return null;
  if (!run.plan_approved) {
    if (restorablePlanningRun(run)) return "plan";
    if (["queued", "planning", "recovering"].includes(run.status)
      || (["waiting_for_action", "blocked", "failed"].includes(run.status) && run.blocker)
      || run.blocker?.code === "planning_retry_required"
      || run.public_status === "recovering") return "plan";
    return null;
  }
  if (!run.plan?.steps?.length) return null;
  if (run.status === "awaiting_approval" && run.tool_output_review?.step_id) return "execution";
  if (run.automation_state?.status === "blocked"
      || ["waiting_for_action", "blocked", "failed"].includes(run.status)) return "recovery";
  if (["queued", "running", "recovering", "awaiting_approval", "completed"].includes(run.status)) return "execution";
  return null;
}

export function sameExecutablePlan(before = [], after = []) {
  const identity = (steps) => {
    const positions = new Map(steps.filter((step) => step.key).map((step) => [step.key, steps.indexOf(step)]));
    const normalize = (value) => {
      if (typeof value === "string") return value.replace(/\{\{steps\.([a-z][a-z0-9_]*)\./g,
        (match, key) => positions.has(key) ? `{{steps.${positions.get(key)}.` : match);
      if (Array.isArray(value)) return value.map(normalize);
      if (value && typeof value === "object") return Object.fromEntries(Object.keys(value).sort()
        .map((key) => [key, normalize(value[key])]));
      return value;
    };
    return steps.map((step) => normalize({
      tool_slug: step.tool_slug || step.toolSlug || step.tool,
      operation: step.operation,
      arguments: step.arguments || {},
      depends_on: (step.depends_on || []).map((key) => positions.get(key) ?? key).sort(),
      dependency_mode: step.dependency_mode || "all_succeeded",
      condition: step.condition || null,
      optional: Boolean(step.optional),
      consequential: step.consequential ?? step.riskLevel === "modify",
      fallback_tool_slug: step.fallback_tool_slug || null,
      fallback_operation: step.fallback_operation || null,
      reduced_scope_arguments: step.reduced_scope_arguments || null,
    }));
  };
  // Changed explanatory prose alone must not pass as an executable edit.
  return JSON.stringify(identity(before)) === JSON.stringify(identity(after));
}

// A compiled revision is still a revision when execution needs account access.
// Persist its intent now so the next edit/retry starts from the reviewed scope.
export function planningRevisionOutcome(intent, revision = {}, nextSteps = []) {
  const instruction = String(revision.instruction || "").trim();
  if (!instruction) return { status: "none", interpretation: intent };
  if (!nextSteps.length) return { status: "pending", interpretation: intent };
  if (revision.reviewedSteps?.length && sameExecutablePlan(revision.reviewedSteps, nextSteps)) {
    return { status: "unchanged", error: "AURA returned the original plan without applying your change. Try a more specific edit." };
  }
  return { status: "applied", interpretation: `${intent}\n\n${instruction}`, instruction };
}

export function unmatchedWriteTools(visibleSteps = [], executableSteps = [], toolName = (step) => step.tool) {
  const visibleWrites = visibleSteps
    .filter((step) => step.riskLevel === "modify"
      && String(step.tool || "").trim().toLowerCase() !== "aura intelligence")
    .map((step) => String(step.tool || "").trim());
  const executableWrites = executableSteps
    .filter((step) => step.consequential)
    .map((step) => String(toolName(step) || "").trim())
    .filter(Boolean);
  const visibleNames = new Set(visibleWrites.map((tool) => tool.toLowerCase()));
  const executableNames = new Set(executableWrites.map((tool) => tool.toLowerCase()));
  return [...new Set([
    ...executableWrites.filter((tool) => !visibleNames.has(tool.toLowerCase())),
    ...visibleWrites.filter((tool) => !executableNames.has(tool.toLowerCase())),
  ])];
}

// Make the output contract explicit for simple single-total requests. Keep
// the original filters and safety constraints verbatim. Never narrow a
// multi-part request, a grouped count, or a revision to a scalar result.
function singleTotalPrompt(intent) {
  const request = intent
    .replace(/\s*Read[- ]only(?:, do not (?:modify|send|change|delete)(?: or (?:modify|send|change|delete))?(?: any)? (?:emails|messages|records|items|files))?\.?$/i, "")
    .replace(/\s*(?:Return|Report|Show) (?:the )?(?:exact )?number of matching (?:messages|records|items)\.?$/i, "")
    .trim();
  const simpleCount = /^(?:please )?(?:count (?:the )?|how many )(?:unread |open |new )?(?:emails?|messages?|tickets?|issues?|tasks?|events?|records?|files?)(?: are there)?(?: in (?:my |the )?(?:[a-z0-9]+ )?(?:inbox|calendar|folder|queue))?(?: received| created| opened)?(?: (?:in|from|over|during) the (?:last|past) \d+ (?:hours?|days?|weeks?)| today| yesterday)?[.?]?$/i;
  return simpleCount.test(request) ? `${intent}\n\nReturn only the count. Check all pages before reporting an exact total.` : intent;
}

export function planningRequestPrompt(confirmedIntent, revisionInstruction = "", reviewedSteps = []) {
  const intent = String(confirmedIntent || "").trim();
  const revision = String(revisionInstruction || "").trim();
  if (!revision) return singleTotalPrompt(intent);
  const steps = Array.isArray(reviewedSteps) ? reviewedSteps.map((step, index) => ({
    position: index + 1,
    key: step.key,
    tool: step.tool_slug || step.toolSlug || step.tool,
    operation: step.operation,
    title: step.title,
    action: step.action || step.reason,
    expected_output: step.output || step.expected_output,
    arguments: step.arguments,
    depends_on: step.depends_on,
  })) : [];
  const current = steps.length ? `\nCurrent reviewed steps (preserve unchanged steps and dependencies): ${JSON.stringify(steps)}` : "";
  return `${intent}\n\nThe user reviewed the proposed workflow and requested this change: ${revision}${current}\nReturn the complete revised executable plan. Apply the change exactly; do not repeat the previous plan unchanged.`;
}
