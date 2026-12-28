// Only enforce unambiguous, explicit app lists. Never infer a required
// provider from a mention inside a document, an example or an alternative.
const providers = ["Gmail", "Google Calendar", "Google Drive", "Google Sheets",
  "Google Docs", "Google Slides", "Google Tasks", "Google Analytics", "Slack",
  "Notion", "Jira", "Canva", "HubSpot", "Salesforce", "Mailchimp", "Trello"];
const key = value => String(value || "").toLowerCase().replace(/[-_ ]+/g, " ")
  .replace(/ (composio|mcp|direct|v2)$/, "").replace(/^google /, "").trim();

export function missingRequestedApps(request, steps, omitted = []) {
  if (!Array.isArray(steps) || !steps.length) return [];
  const clause = String(request || "").trim().match(/^(?:please\s+)?use\s+(?:(?:my|the|connected|both)\s+)*([^.!?\n:]+)(?:[.!?:\n]|$)/i);
  if (!clause) return [];
  const list = clause[1].replace(/\s+(?:in|for) (?:a |one |the )?(?:single )?(?:read-only )?workflow$/i, "")
    .split(/\s*(?:,\s*(?:and\s+)?|\s+and\s+|\s*&\s*)\s*/i);
  if (list.length < 2) return [];
  const requested = list.map(name => providers.find(p => p.toLowerCase() === name.trim().toLowerCase()));
  if (requested.some(name => !name)) return [];
  const covered = new Set([...omitted, ...steps.flatMap(s => [
    s.tool, s.toolSlug, s.tool_slug, String(s.operation || "").split(".")[0],
  ])].map(key));
  return [...new Set(requested.filter(name => !covered.has(key(name))))];
}

// Show the final answer itself, never a raw provider response or failed draft.
export function completedAnswer(results, summary) {
  if (!results || results.status !== "completed") return "";
  const detail = results.outcomes?.[0]?.detail;
  if (typeof detail !== "string") return "";
  const normalize = value => String(value || "").trim().replace(/\s+/g, " ");
  return normalize(detail) === normalize(summary) ? "" : detail.trim();
}
