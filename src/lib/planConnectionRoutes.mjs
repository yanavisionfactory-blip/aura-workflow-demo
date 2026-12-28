const APP_ROUTES = { "Google Sheets": "google-sheets", "Google Docs": "google-docs" };

export function alternativePlanConnection(tool, catalog = []) {
  const provider = APP_ROUTES[tool.name];
  const docsReconnect = tool.name === "Google Docs" && tool.provider === "google-docs-composio";
  if (!provider || (!docsReconnect && !["google", "google-workspace"].includes(tool.provider))) return null;
  const entry = catalog.find((item) => item.name === tool.name);
  // A verified alternative remains usable even when the catalog's default is
  // the shared Google account. Search ranking is not a connection permission.
  if (!entry?.connectable || !entry.routes?.some((route) => route.provider === provider
    && route.connectionBackend === "pipedream" && route.connectable)) return null;
  return provider;
}

export function planConnectionRevision(tool, provider, currentRoutes = {}) {
  if (APP_ROUTES[tool.name] !== provider) throw new Error("This connection is not available for this app.");
  return {
    instruction: `Use the dedicated ${tool.name} connection for every ${tool.name} action and verification read. ` +
      "Preserve the reviewed result, contents and scope. Rebuild the executable steps using that connection's supported operations. " +
      "Show the complete revised plan for review before any external action.",
    connectionRoutes: { ...currentRoutes, [provider.replace("google-", "")]: provider },
  };
}

// A connector change creates a new, unapproved draft. Do not propose
// switching providers for an in-flight or already dispatched write.
export function docsRecoveryChoice(recovery, run) {
  if (recovery?.toolSlug !== "google-docs-composio"
    || !["connect_account", "reconnect_account"].includes(recovery.blockerAction)
    || !run?.id || !run.prompt || !Array.isArray(run.steps)
    || run.steps.some((step) => step.consequential && (step.output?.provider_result
      || !["pending", "waiting", "queued", "not_started"].includes(step.status)))) return null;
  return planConnectionRevision({ name: "Google Docs" }, "google-docs", run.inputs?.connection_routes);
}
