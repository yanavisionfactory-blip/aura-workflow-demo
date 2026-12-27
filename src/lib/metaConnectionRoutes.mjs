import { isVerifiedConnection } from "./connectionSelection.mjs";

const DIRECT = "meta-ads-direct";
const PIPEBOARD = "meta-ads-mcp";

export function isMetaConnection(tool) {
  return tool?.canonical_provider === "meta-ads" || tool?.canonicalProvider === "meta-ads"
    || [DIRECT, PIPEBOARD].includes(tool?.slug || tool?.provider)
    || (tool?.name || tool?.display_name) === "Meta Ads";
}

function savedRoute(tool) {
  if (tool.slug === DIRECT) return DIRECT;
  if (tool.slug === PIPEBOARD
    || String(tool.base_url || "").replace(/\/$/, "") === "https://meta-ads.mcp.pipeboard.co") return PIPEBOARD;
  return tool.slug;
}

export function connectionIsReady(tool) {
  return Boolean(tool?.enabled && isVerifiedConnection(tool));
}

// The planner keeps its canonical Meta Ads entry. Only the connection UI expands
// it: one provider's saved grant must never hide another provider's Connect action.
export function metaConnectionRows(entries, savedTools, { includeSaved = false } = {}) {
  const saved = savedTools.filter(isMetaConnection);
  const source = includeSaved && saved.length && !entries.some(isMetaConnection)
    ? [...entries, { name: "Meta Ads", canonicalProvider: "meta-ads", icon: "🔗", routes: [] }]
    : entries;
  return source.flatMap((entry) => {
    if (!isMetaConnection(entry)) {
      const brokerPriority = { composio: 0, nango: 1, pipedream: 2 };
      const preferredGoogle = entry.connectionBackend === "composio" && entry.provider.endsWith("-composio");
      const brokerRoutes = (entry.routes || []).filter(route =>
        route.connectable && Object.hasOwn(brokerPriority, route.connectionBackend)
        && !["google", "google-composio", "google-workspace"].includes(route.provider)
      );
      if (!preferredGoogle && (!Object.hasOwn(brokerPriority, entry.connectionBackend)
          || new Set(brokerRoutes.map(route => route.connectionBackend)).size < 2)) return [entry];
      const matchesRoute = (connection, route) => connection.slug === route.provider
        && connection.connection_backend === route.connectionBackend;
      const primaryRoute = { provider: entry.provider, connectionBackend: entry.connectionBackend };
      const matches = savedTools.filter(connection => brokerRoutes.some(route => matchesRoute(connection, route))
        || (preferredGoogle && (connection.slug === entry.provider
          || connection.slug === entry.canonicalProvider || connection.canonical_provider === entry.canonicalProvider)
          && !["google", "google-composio", "google-workspace"].includes(connection.slug)));
      const primary = matches.filter(connection => matchesRoute(connection, primaryRoute));
      const ready = matches.filter(connection => connectionIsReady(connection)
        && brokerRoutes.some(route => matchesRoute(connection, route)));
      ready.sort((a, b) => brokerPriority[a.connection_backend] - brokerPriority[b.connection_backend]);
      // An ambiguous same-priority account is never silently selected.
      const best = ready[0] && (ready.length === 1
        || ready[0].connection_backend !== ready[1].connection_backend) ? ready[0] : null;
      const active = best || (primary.length === 1 ? primary[0] : null);
      const label = backend => ({composio: "Composio", nango: "Nango", pipedream: "Pipedream"}[backend] || "Existing authorization");
      const row = (connection, preferred = false) => ({
        ...entry,
        provider: connection?.slug || entry.provider,
        connectionBackend: connection?.connection_backend || entry.connectionBackend,
        displayName: preferred ? entry.name : `${entry.name} — ${label(connection?.connection_backend || entry.connectionBackend)}`,
        rowKey: connection ? `connection:${connection.id}` : `route:${entry.provider}`,
        connectionId: connection?.id,
        connection,
        isConnected: connectionIsReady(connection),
        connectable: Boolean(entry.connectable && (preferred || !connection)),
        requestable: false,
        desc: connection
          ? (preferred && connectionIsReady(connection)
              ? `${entry.desc} · Connected via ${label(connection.connection_backend)}`
              : `${label(connection.connection_backend)} · Manage separately`)
          : entry.desc,
      });
      const rows = [row(active, true)];
      for (const connection of matches) {
        if (connection.id !== active?.id) rows.push(row(connection));
      }
      // Preserve the explicit upgrade path even while a fallback is healthy.
      if (active && !matchesRoute(active, primaryRoute) && !primary.length) rows.push(row(null));
      return rows;
    }
    const routes = new Map((entry.routes || [entry]).map((route) => [route.provider, route]));
    for (const tool of saved) {
      const provider = savedRoute(tool);
      if (!routes.has(provider)) routes.set(provider, { provider, connectable: false });
    }
    return [...routes.values()].flatMap((route) => {
      const matches = saved.filter((tool) => savedRoute(tool) === route.provider);
      const label = route.provider === DIRECT ? "Direct"
        : route.provider === PIPEBOARD ? "Pipeboard" : "Other connection";
      return (matches.length ? matches : [null]).map((connection) => {
        const isConnected = connectionIsReady(connection);
        const status = isConnected ? "Connected" : connection?.enabled === false ? "Disabled" : "Check connection";
        const account = connection?.external_account_id || (matches.length > 1 ? connection?.id : "");
        return {
          ...entry, ...route,
          name: entry.name,
          displayName: `Meta Ads — ${label}`,
          rowKey: connection ? `connection:${connection.id}` : `route:${route.provider}`,
          provider: connection?.slug || route.provider,
          connectionId: connection?.id,
          connection,
          isConnected,
          requestable: false,
          desc: connection ? `${status}${account ? ` · ${account}` : ""}`
            : route.provider === DIRECT ? "Sign in directly with Meta · Read-only reporting"
              : route.provider === PIPEBOARD ? "Sign in through Pipeboard · Read-only reporting" : "Separate authorization",
        };
      });
    });
  });
}
