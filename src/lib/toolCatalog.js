// The selectable catalog is owned by the backend. Only built-in providers or
// signed Connector Engineer releases receive a Connect button. Discovered
// providers remain searchable in MARKETPLACE while AURA verifies them.

const ICONS = {
  google: "✨",
  planswift: "📐",
  "excel-desktop": "📊",
  "microsoft-excel": "📊",
  gmail: "📧",
  "google-drive": "🗂️",
  "google-docs": "📄",
  "google-calendar": "📅",
  "google-sheets": "📊",
  airtable: "🗃️",
  notion: "📝",
  slack: "💬",
  tiktok: "🎵",
  "tiktok-ads-manager": "📣",
  "reddit-ads": "🟠",
  "google-ads": "📈",
  x: "𝕏",
  mailchimp: "✉️",
  canva: "🎨",
  hubspot: "🔶",
  jira: "✅",
};

const socialAliases = { "tiktok-zernio": "tiktok", "x-zernio": "x", "tiktok-ads": "tiktok-ads-manager", twitter: "x", "twitter-v1": "x", "twitter-v2": "x", "twitter-oauth2": "x", "x-twitter": "x" };
const socialNames = { "tiktok-ads-manager": "TikTok Ads", x: "X (Twitter)" };
const socialSearchAliases = { "tiktok-ads-manager": ["TikTok Ads", "TikTok Ads Manager"], x: ["X", "Twitter", "X (Twitter)"] };
const featuredSocial = ["tiktok", "tiktok-ads-manager", "x", "google-ads", "reddit-ads"];

const providerSlug = (value) => String(value || "")
  .trim()
  .toLowerCase()
  .replace(/(?:[-_\s]+mcp|\s*\(mcp\))$/i, "")
  .replace(/[^a-z0-9]+/g, "-")
  .replace(/^-|-$/g, "");

const canonicalProvider = (value) => providerSlug(value) === "youtube-data" ? "youtube" : socialAliases[providerSlug(value)] || providerSlug(value);

const canonicalName = (value) => String(value || "")
  .trim()
  .replace(/\s*\(mcp\)\s*$/i, "")
  .trim();

const NATIVE_FALLBACK = [
  { name: "Gmail", provider: "google", icon: ICONS.gmail, desc: "Read and send email" },
  { name: "Google Drive", provider: "google", icon: ICONS["google-drive"], desc: "Access files and folders" },
  { name: "Google Docs", provider: "google", icon: ICONS["google-docs"], desc: "Create and read documents" },
  { name: "Google Calendar", provider: "google", icon: ICONS["google-calendar"], desc: "Read and create events" },
  { name: "Google Sheets", provider: "google", icon: ICONS["google-sheets"], desc: "Read and write spreadsheets" },
  { name: "Airtable", provider: "airtable", icon: ICONS.airtable, desc: "Read and write records" },
  { name: "Notion", provider: "notion", icon: ICONS.notion, desc: "Read and edit notes and docs" },
  { name: "Slack", provider: "slack", icon: ICONS.slack, desc: "Send messages to channels" },
  { name: "TikTok", provider: "tiktok", icon: ICONS.tiktok, desc: "Read profiles and publish content" },
  { name: "Mailchimp", provider: "mailchimp", icon: ICONS.mailchimp, desc: "Manage audiences and campaigns" },
  { name: "Canva", provider: "canva", icon: ICONS.canva, desc: "Create and export designs" },
  { name: "HubSpot", provider: "hubspot", icon: ICONS.hubspot, desc: "Manage contacts and deals" },
  { name: "Jira", provider: "jira", icon: ICONS.jira, desc: "Create and track issues" },
].map((tool) => ({
  ...tool,
  canonicalProvider: canonicalProvider(tool.provider),
  aliases: [tool.provider, tool.name],
  routes: [{
    provider: tool.provider,
    connectionBackend: "native",
    connectionStrategy: "oauth",
    executionBackend: null,
    connectable: true,
  }],
  connectable: true,
  availability: "available",
  connectionStrategy: "oauth",
  setupHint: "Provider consent",
  connectionBackend: "native",
}));

export const CATALOG = [...NATIVE_FALLBACK];
export const MARKETPLACE = [...NATIVE_FALLBACK];

function description(item) {
  if (item.provider === "microsoft-excel" && item.connectable) return "Sign in with Microsoft in your browser · No installation";
  if (item.provider === "planswift" && item.connectable) return "Connect the installed app or upload an Excel / CSV export";
  if (item.provider === "excel-desktop" && item.connectable) return "Advanced · Local Windows workbooks via AURA Desktop";
  if (canonicalProvider(item.provider) === "openai") {
    return "Connect with an OpenAI API key. ChatGPT sign-in and conversation history are not connected.";
  }
  const categories = Array.isArray(item.categories) ? item.categories.filter(Boolean) : [];
  const setupHint = String(item.setup_hint || item.setupHint || "").trim();
  if (item.connection_backend === "composio" && setupHint) return setupHint;
  if (item.connectable && setupHint && item.capability_count) {
    return `${setupHint} · ${item.capability_count} verified ${item.capability_count === 1 ? "capability" : "capabilities"}`;
  }
  if (item.connectable && setupHint) return setupHint;
  if (categories.length) return categories.slice(0, 2).join(" · ");
  return item.connectable ? "Secure connection available" : "Check connection options";
}

function normalize(item) {
  const provider = String(item.provider || "").trim().toLowerCase();
  if (!provider) return null;
  // Only canonical, server-verified Composio routes are accepted, not stale standalone cards.
  if (provider.endsWith("-composio")
      && (item.connection_backend !== "composio" || !item.connectable
        || item.canonical_provider !== (provider === "google-composio" ? "google" : provider.replace(/-composio$/, "")))) return null;
  const canonical = canonicalProvider(item.canonical_provider || item.canonicalProvider || provider);
  const rawRoutes = Array.isArray(item.routes) && item.routes.length
    ? item.routes
    : [{
      provider,
      connection_backend: item.connection_backend || item.connectionBackend || null,
      connection_strategy: item.connection_strategy || item.connectionStrategy || null,
      execution_backend: item.execution_backend || item.executionBackend || null,
      connectable: item.connectable ?? item.availability === "available",
    }];
  return {
    name: canonical === "openai" ? "OpenAI API" : socialNames[canonical] || canonicalName(item.display_name || provider),
    provider,
    canonicalProvider: canonical,
    aliases: [...new Set([
      provider,
      canonical,
      String(item.display_name || "").trim(),
      ...(socialSearchAliases[canonical] || []),
      ...(canonical === "openai" ? ["OpenAI", "OpenAI API", "ChatGPT", "OpenAI (ChatGPT)"] : []),
      ...(provider === "microsoft-excel" ? ["Excel", "Excel Online", "Excel Cloud", "Microsoft 365 Excel"] : []),
      ...(Array.isArray(item.aliases) ? item.aliases.map(String).filter((alias) => provider !== "excel-desktop" || alias.toLowerCase() !== "excel") : []),
    ].filter(Boolean))],
    routes: rawRoutes.map((route) => ({
      provider: String(route.provider || provider).trim().toLowerCase(),
      connectionBackend: route.connection_backend || route.connectionBackend || null,
      connectionStrategy: route.connection_strategy || route.connectionStrategy || null,
      executionBackend: route.execution_backend || route.executionBackend || null,
      connectable: Boolean(route.connectable),
    })),
    icon: ICONS[canonical] || ICONS[provider] || "🔗",
    logoUrl: String(item.logo_url || "").startsWith("https://") ? item.logo_url : null,
    desc: description(item),
    categories: Array.isArray(item.categories) ? item.categories : [],
    connectable: Boolean(item.connectable ?? item.availability === "available"),
    requestable: Boolean(item.requestable || item.availability === "requestable"),
    availability: item.availability || (item.connectable ? "available" : "verifying"),
    source: item.source || "connector_engineer",
    connectionBackend: item.connection_backend || item.connectionBackend || null,
    preferredConnection: Boolean(item.preferred_connection),
    connectionStrategy: item.connection_strategy || item.connectionStrategy || null,
    executionBackend: item.execution_backend || item.executionBackend || null,
    setupHint: item.setup_hint || item.setupHint || null,
    certificationStatus: item.certification_status || item.certificationStatus || null,
  };
}

const backendPriority = { composio: -3, zernio: -2, nango: 0, native: 2, managed_mcp: 2, pipedream: 3 };
const executionPriority = { pipedream_action: 0, pipedream_proxy: 1, pipedream_mcp: 2 };

function entryPriority(item) {
  // A broad Workspace grant is not interchangeable with an exact app grant.
  const broadGoogle = item.provider === "google" && item.name !== "Google Workspace";
  const specialist = ["native", "managed_mcp"].includes(item.connectionBackend) && item.preferredConnection;
  const priority = broadGoogle ? 5 : specialist ? -1 : backendPriority[item.connectionBackend] ?? 8;
  return [
    item.connectable ? 0 : 1,
    priority,
    item.preferredConnection ? 0 : 1,
    executionPriority[item.executionBackend] ?? 3,
  ];
}

function preferEntry(left, right) {
  const a = entryPriority(left);
  const b = entryPriority(right);
  for (let index = 0; index < a.length; index += 1) {
    if (a[index] !== b[index]) return a[index] < b[index] ? left : right;
  }
  return left;
}

function mergeCatalogEntry(left, right) {
  if (!left) return right;
  const primary = preferEntry(left, right);
  const routes = new Map();
  [...(left.routes || []), ...(right.routes || [])].forEach((route) => {
    const routeKey = `${route.provider}:${route.connectionBackend}`;
    const current = routes.get(routeKey);
    const primaryMatch = route.provider === primary.provider && route.connectionBackend === primary.connectionBackend;
    const currentPrimary = current?.provider === primary.provider && current?.connectionBackend === primary.connectionBackend;
    if (!current || (route.connectable && (!current.connectable || primaryMatch ||
      (!currentPrimary && (backendPriority[route.connectionBackend] ?? 8) < (backendPriority[current.connectionBackend] ?? 8))))) {
      routes.set(routeKey, route);
    }
  });
  const connectable = left.connectable || right.connectable;
  const requestable = !connectable && left.requestable && right.requestable;
  return {
    ...primary,
    name: canonicalName(primary.name),
    canonicalProvider: primary.canonicalProvider || left.canonicalProvider || right.canonicalProvider,
    aliases: [...new Set([...(left.aliases || []), ...(right.aliases || [])])],
    routes: [...routes.values()],
    categories: [...new Set([...(left.categories || []), ...(right.categories || [])])],
    connectable,
    requestable,
    availability: connectable ? "available" : requestable ? "requestable" : "coming_soon",
    certificationStatus: right.certificationStatus || left.certificationStatus || null,
  };
}

function catalogGroupKey(item) {
  return canonicalProvider(item.name || item.canonicalProvider || item.provider);
}

export function searchMarketplace(query, limit = 120) {
  const displayName = String(query || "").trim().replace(/\s+/g, " ");
  const needle = displayName.toLowerCase();
  const matches = MARKETPLACE.filter((tool) => {
    if (!needle) return true;
    if (needle === "x") return tool.canonicalProvider === "x";
    return tool.name.toLowerCase().includes(needle) ||
      tool.provider.includes(needle) ||
      tool.canonicalProvider?.includes(needle) ||
      tool.aliases?.some((alias) => alias.toLowerCase().includes(needle)) ||
      tool.routes?.some((route) => route.provider.includes(needle)) ||
      tool.categories?.some((category) => category.toLowerCase().includes(needle));
  });
  if (!needle) {
    // Keep requested social connectors visible even in a directory with
    // thousands of apps. Readiness still comes exclusively from the backend.
    const rank = (tool) => {
      const index = featuredSocial.indexOf(tool.canonicalProvider);
      return index < 0 ? featuredSocial.length : index;
    };
    matches.sort((a, b) => rank(a) - rank(b));
  }
  if (matches.length || displayName.length < 2) return matches.slice(0, limit);

  const requestedSlug = needle.replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "app";
  return [{
    name: displayName,
    provider: `requested:${requestedSlug}`,
    icon: "＋",
    logoUrl: null,
    desc: "Not in the current directory — ask AURA to add it",
    categories: ["Requested apps"],
    connectable: false,
    requestable: true,
    availability: "requestable",
    source: "search_request",
  }];
}

function expandGoogle(item) {
  if (item.provider !== "google" || !item.connectable) return [item];
  return NATIVE_FALLBACK.filter((tool) => tool.provider === "google").map((tool) => ({
    ...item,
    name: tool.name,
    icon: tool.icon,
    desc: tool.desc,
    aliases: [...new Set([...(item.aliases || []), tool.name])],
  }));
}

function replace(target, items) {
  target.splice(0, target.length, ...items);
}

export function mergeMarketplaceApps(items = []) {
  const byProvider = new Map(MARKETPLACE.map((item) => [catalogGroupKey(item), item]));
  items.forEach((raw) => {
    const item = normalize(raw);
    if (!item) return;
    const key = catalogGroupKey(item);
    const existing = byProvider.get(key);
    if (item.certificationStatus === "setup_required" && existing?.connectionBackend === "pipedream"
        && existing.provider === item.provider) {
      byProvider.set(key, item);
    } else {
      byProvider.set(key, mergeCatalogEntry(existing, item));
    }
  });
  const marketplace = [...byProvider.values()].sort(
    (a, b) => Number(b.connectable) - Number(a.connectable) || a.name.localeCompare(b.name),
  );
  replace(MARKETPLACE, marketplace);
  replace(CATALOG, marketplace.filter((item) => item.connectable));
}

export function replaceToolCatalog(status = {}) {
  const hasMarketplace = Array.isArray(status.marketplace) && status.marketplace.length;
  const rawMarketplace = hasMarketplace ? status.marketplace : status.catalog;
  if (!Array.isArray(rawMarketplace) || !rawMarketplace.length) return;

  const byProvider = new Map();
  rawMarketplace.forEach((raw) => {
    const normalized = normalize(hasMarketplace ? raw : { ...raw, connectable: true });
    if (!normalized) return;
    expandGoogle(normalized).forEach((item) => {
      const key = catalogGroupKey(item);
      byProvider.set(key, mergeCatalogEntry(byProvider.get(key), item));
    });
  });
  const marketplace = [...byProvider.values()];
  marketplace.sort((a, b) => Number(b.connectable) - Number(a.connectable) || a.name.localeCompare(b.name));
  replace(MARKETPLACE, marketplace);
  replace(CATALOG, marketplace.filter((item) => item.connectable));
}

export function catalogEntryFor(toolName, { allowAliases = true, includeUnavailable = false } = {}) {
  const key = String(toolName || "").trim().toLowerCase();
  if (!key) return null;
  const canonicalKey = canonicalProvider(key);
  // Resolve identities before search aliases. A broad connector can mention
  // Google Sheets without being the Google Sheets card the customer selected.
  const catalog = includeUnavailable ? MARKETPLACE : CATALOG;
  for (const matches of [
    (item) => item.name.toLowerCase() === key,
    (item) => item.provider === key || item.routes?.some((route) => route.provider === key),
    (item) => item.canonicalProvider === canonicalKey,
    ...(allowAliases ? [(item) => item.aliases?.some((alias) => alias.toLowerCase() === key)] : []),
  ]) {
    const candidates = catalog.filter(matches);
    if (candidates.length) return candidates.length === 1 ? candidates[0] : null;
  }
  return null;
}

export function providerForTool(toolName) {
  return catalogEntryFor(toolName)?.provider || null;
}

// Marketplace clicks identify an app, not a workflow's pinned execution route.
// Re-read the current catalog at click time: hydration/search can replace the
// provider shown on a previously rendered card (especially on mobile).
export function marketplaceConnectionRoute(toolName) {
  const entry = catalogEntryFor(toolName, { allowAliases: false });
  if (!entry?.connectable) return null;
  const exactName = entry.name.toLowerCase() === String(toolName || "").trim().toLowerCase();
  const youtubeAlias = canonicalProvider(entry.name) === "youtube" && canonicalProvider(toolName) === "youtube";
  if (!exactName && !youtubeAlias) return null;
  const canonical = canonicalProvider(toolName);
  const narrowGoogle = canonical === "gmail" || canonical === "youtube" || canonical.startsWith("google-") && canonical !== "google-workspace";
  const routes = (entry.routes || []).filter(route => route.connectable &&
    !(narrowGoogle && ["google", "google-composio"].includes(route.provider)));
  const route = routes.find(candidate => candidate.provider === entry.provider && candidate.connectionBackend === entry.connectionBackend)
    || routes.sort((a, b) => (backendPriority[a.connectionBackend] ?? 8) - (backendPriority[b.connectionBackend] ?? 8))[0];
  return route ? { entry, route } : null;
}

export async function ensureMarketplaceConnectionRoute(toolName, discover) {
  const current = marketplaceConnectionRoute(toolName);
  if (current) return current;
  const result = await discover(toolName);
  mergeMarketplaceApps(result?.apps || []);
  return marketplaceConnectionRoute(toolName);
}

export async function ensurePlanConnectionRoute(toolName, provider, discover) {
  let entry = catalogEntryFor(toolName);
  if (!provider || entry?.routes?.some((route) => route.provider === provider && route.connectable)) {
    return entry;
  }
  // A connector can become certified after the catalogue was hydrated. Use
  // the same verified discovery path as marketplace search before rejecting
  // an exact plan route; never substitute the broader app-family connection.
  const result = await discover(toolName);
  mergeMarketplaceApps(result?.apps || []);
  entry = catalogEntryFor(toolName);
  return entry;
}


export async function checkMarketplaceApp(tool, discover, active, wait) {
  // Search triggers certification on the broker. Never start consent from a
  // timer or grant access based on a similar name in the search results.
  for (let attempt = 0; attempt <= 10; attempt++) {
    if (!active()) return;
    const { apps = [] } = await discover(tool.name, 50);
    if (!active()) return;
    mergeMarketplaceApps(apps);
    const match = apps.find(item => item.provider === tool.provider ||
      item.routes?.some(route => route.provider === tool.provider));
    if (catalogEntryFor(tool.name, { allowAliases: false })?.connectable) {
      return `${tool.name} is ready. Select Connect to continue.`;
    }
    if (match?.certification_status === "setup_required" ||
        (!match && tool.certificationStatus === "setup_required")) {
      return `AURA needs its administrator to restore the provider connection for ${tool.name}.`;
    }
    if (!["queued", "in_progress"].includes(match?.certification_status)) {
      return `AURA couldn't verify a connection for ${tool.name}. Try again later.`;
    }
    if (attempt < 10) await wait(2000);
  }
  return `AURA is still checking ${tool.name}. You can retry in a moment.`;
}

 // An alternate sign-in is always a separate user choice; never replay consent
 // or fall back silently after a provider's authorization response.
export function marketplaceFallbackRoutes(entry) {
  if (!entry || !["composio", "nango"].includes(entry.connectionBackend)) return [];
  const priority = entry.connectionBackend === "composio" ? ["nango", "pipedream"] : ["pipedream"];
  const narrowGoogle = entry.canonicalProvider === "gmail" || entry.canonicalProvider === "youtube"
    || entry.canonicalProvider?.startsWith("google-") && entry.canonicalProvider !== "google-workspace";
  return priority.flatMap(backend => (entry.routes || []).filter(route =>
    route.connectable && route.connectionBackend === backend
    && (route.connectionStrategy === "oauth" || backend === "nango" && !route.connectionStrategy)
    && !(narrowGoogle && ["google", "google-composio", "google-workspace"].includes(route.provider))
  ).slice(0, 1));
}
