import { replaceConnections } from "@/lib/connectionsStore";
import { isVerifiedConnection, matchingConnections, selectConnection } from "@/lib/connectionSelection.mjs";
import { clearAuthorizationNavigation, usesSameTabAuthorization } from "@/lib/connectionNavigation.mjs";
import { googleAdsAccountDialog } from "@/lib/googleAdsAccountDialog";
import { connectionTask, CONNECTION_REQUEST_TIMEOUT_MS } from "@/lib/connectionAttempt.mjs";
import { takeoffImportDialog } from "@/lib/takeoffImportDialog";
import { attachDocument } from "@/lib/documentStore";
import {
  authorizeConnectorBroker,
  disconnectPythonConnection,
  getManagedConnectorStatus,
  listPythonTools,
  listGoogleAdsAccounts,
  listRedditAdsAccounts,
  pythonRuntimeEnabled,
  previewTakeoffImport,
  reserveAuthorizationWindow,
  searchConnectorBrokerApps,
  selectGoogleAdsAccount,
  selectRedditAdsAccount,
  testPythonConnection,
} from "@/lib/auraApi";
import {
  CATALOG,
  catalogEntryFor,
  ensurePlanConnectionRoute,
  ensureMarketplaceConnectionRoute,
  marketplaceConnectionRoute,
  marketplaceFallbackRoutes,
  providerForTool,
  replaceToolCatalog,
} from "@/lib/toolCatalog";

const HYDRATION_TTL_MS = 30_000;
let hydrationPromise = null;
let hydratedTools = null;
let hydratedAt = 0;

export async function chooseGoogleAdsAccount(tool, { force = false } = {}) {
  if (tool?.slug === "reddit-ads" && tool.connection_backend === "native") {
    const adapt = (row) => row && ({ ...row, login_customer_id: row.business_id, customer_id: row.ad_account_id });
    const selected = await googleAdsAccountDialog({
      platform: "Reddit",
      selected: adapt(tool.reddit_ads_account),
      load: async (business, search) => {
        const result = await listRedditAdsAccounts(tool.id, business, search);
        return { access_accounts: result.businesses, login_customer_id: result.business_id,
          accounts: result.accounts.map(adapt), coverage: result.coverage };
      },
      save: (row) => selectRedditAdsAccount(tool.id, {
        business_id: row.login_customer_id, ad_account_id: row.customer_id,
      }),
    });
    return selected ? { ...tool, reddit_ads_account: selected } : tool;
  }
  if (tool?.slug !== "google-ads" || tool.connection_backend !== "pipedream"
    || (!force && tool.google_ads_account)) return tool;
  const selected = await googleAdsAccountDialog({
    selected: tool.google_ads_account,
    load: (login, search) => listGoogleAdsAccounts(tool.id, login, search),
    save: (selection) => selectGoogleAdsAccount(tool.id, selection),
  });
  return selected ? { ...tool, google_ads_account: selected } : tool;
}

export function connectTool(toolName, opts = {}) {
  return connectionTask((signal) => connectToolAttempt(toolName, { ...opts, signal }), {
    signal: opts.signal, timeoutMs: opts.timeoutMs ?? 600000,
    timeoutMessage: "Sign-in timed out. Click Connect to try again. Your plan is unchanged.",
  });
}

async function connectToolAttempt(toolName, opts) {
  if (!pythonRuntimeEnabled) {
    throw new Error("AURA's secure connection service is not available right now.");
  }
  clearAuthorizationNavigation();
  const requestedProvider = String(opts.provider || "").trim().toLowerCase();
  // Reserve a native consent window in the click's user gesture, before any
  // catalog/account request. Otherwise Safari can silently block Update access.
  let authorizationWindow = null;
  const closeWindow = () => { if (authorizationWindow && !authorizationWindow.closed) authorizationWindow.close(); };
  opts.signal.addEventListener("abort", closeWindow, { once: true });
  try {
    const marketplace = Boolean(opts.marketplaceSelection && !opts.connectionId);
    const current = marketplace ? marketplaceConnectionRoute(toolName) : null;
    const knownEntry = current?.entry || catalogEntryFor(toolName);
    const knownRoute = opts.marketplaceBackend ? marketplaceFallbackRoutes(knownEntry).find(route => route.provider === requestedProvider && route.connectionBackend === opts.marketplaceBackend) : current?.route || knownEntry?.routes?.find((route) => route.provider === requestedProvider);
    const knownAccount = opts.connectionId
      ? hydratedTools?.find((tool) => tool.id === opts.connectionId) : null;
    const knownProvider = knownAccount?.slug || knownRoute?.provider || requestedProvider || knownEntry?.provider;
    const knownBackend = knownAccount?.connection_backend || knownRoute?.connectionBackend || knownEntry?.connectionBackend;
    if (knownProvider === "planswift" && opts.inputMode === "upload" && !opts.connectionId) {
      const choice = await takeoffImportDialog(previewTakeoffImport, opts.signal);
      if (choice.document) {
        attachDocument(choice.document);
        return { connected: false, inputAttached: true, document: choice.document, provider: "planswift" };
      }
    }
    if (knownEntry?.connectable && knownProvider && !usesSameTabAuthorization(knownProvider, knownAccount)
      && !["pipedream", "wordpress_plugin", "shopify_client_credentials", "desktop_estimating"].includes(knownBackend)) {
      authorizationWindow = reserveAuthorizationWindow(knownProvider);
    }
    const bounded = (operation) => connectionTask(operation, { signal: opts.signal, timeoutMs: CONNECTION_REQUEST_TIMEOUT_MS });
    const selected = marketplace ? await bounded(() => ensureMarketplaceConnectionRoute(toolName, searchConnectorBrokerApps)) : null;
    const entry = marketplace ? selected?.entry : await bounded(() => ensurePlanConnectionRoute(toolName, requestedProvider, searchConnectorBrokerApps));
    if (!entry?.connectable || !entry.provider) {
      throw new Error(`${toolName} is not available as a verified one-click connector yet. ` +
        "Your work remains saved and no API key or MCP setup is required from you.");
    }
    const requestedRoute = opts.marketplaceBackend ? marketplaceFallbackRoutes(entry).find(route => route.provider === requestedProvider && route.connectionBackend === opts.marketplaceBackend) : selected?.route || entry.routes?.find(
      (route) => route.provider === requestedProvider && route.connectable
    );
    if ((opts.marketplaceBackend || !marketplace) && requestedProvider && !requestedRoute) {
      throw new Error(`${toolName} needs its exact plan connection. This connector route is not available for one-click access yet.`);
    }
    const provider = requestedRoute?.provider || entry.provider;
    const existing = await bounded((signal) => getToolConnection(toolName, opts.connectionId, provider, {
      // A fresh Connect action must keep the preferred provider shown on the
      // card. A broad Google Workspace entry is not a Google Sheets account
      // on that route. Explicit reconnects still retain their chosen account.
      exactProvider: Boolean(marketplace || requestedProvider || (!opts.connectionId && entry.preferredConnection)),
      signal,
    }));
    if (opts.signal.aborted) throw opts.signal.reason;
    if (opts.marketplaceBackend && existing && existing.connection_backend !== opts.marketplaceBackend) {
      throw new Error("This saved account uses a different sign-in method. Existing access was kept.");
    }
    const authorizationProvider = existing?.slug || provider;
    const backend = existing?.connection_backend || requestedRoute?.connectionBackend || entry.connectionBackend;
    const sameTab = usesSameTabAuthorization(authorizationProvider, existing);
    if (!authorizationWindow && !sameTab && !["pipedream", "wordpress_plugin", "shopify_client_credentials", "desktop_estimating"].includes(backend)) authorizationWindow = reserveAuthorizationWindow(authorizationProvider);
    // The default Google alias opens read-only Composio consent. A plan
    // importing a populated deck requires the exact released Slides app.
    // Ask the broker to validate that route before starting new consent.
    const newSlidesWrite = !existing && !marketplace && requestedProvider === "google-slides"
      && opts.requiredPermissions?.includes("google-slides.create-presentation");
    // Only a draft explicitly compiled for the dedicated Docs provider can
    // request this route. Reconnects with an ID retain their saved identity.
    const newDocsPlan = !existing && !marketplace && !opts.connectionId
      && requestedProvider === "google-docs" && requestedRoute?.connectionBackend === "pipedream"
      && opts.requiredPermissions?.some((op) => op.startsWith("google-docs."));
    const useDedicated = newSlidesWrite || newDocsPlan;
    const result = await authorizeConnectorBroker(authorizationProvider, {
      connection: existing,
      timeoutMs: 600000,
      reservedWindow: authorizationWindow,
      sameTab,
      signal: opts.signal,
      onProgress: opts.onProgress,
      salesforceSandbox: opts.salesforceSandbox,
      salesforceHost: opts.salesforceHost,
      marketplaceSelection: marketplace || Boolean(useDedicated),
      marketplaceBackend: useDedicated ? "pipedream" : opts.marketplaceBackend,
    });

    if (result.redirecting) {
      return { method: "oauth", connected: false, authorizationStarted: true, provider: authorizationProvider };
    }
    if (!result.tool?.id) throw new Error(`${toolName} access could not be verified.`);
    opts.onProgress?.({ phase: "verifying" });
    const verification = await testPythonConnection(result.tool.id, { signal: opts.signal });
    if (!isVerifiedConnection(verification)) {
      throw new Error(`AURA is still restoring ${toolName} access. Your work is preserved.`);
    }
    const refreshedTools = await bounded(() => hydrateConnections({ force: true }));
    if (opts.signal.aborted) throw opts.signal.reason;
    const connection = await chooseGoogleAdsAccount(
      refreshedTools.find((tool) => tool.id === result.tool.id) || result.tool,
    );
    return {
      method: result.managed ? "managed" : "oauth",
      connected: true,
      provider: authorizationProvider,
      connection,
    };
  } catch (error) {
    closeWindow();
    throw error;
  } finally {
    opts.signal.removeEventListener("abort", closeWindow);
  }
}
export async function hydrateConnections({ force = false } = {}) {
  if (!pythonRuntimeEnabled) {
    throw new Error("AURA's secure connection service is not configured.");
  }
  if (!force && hydratedTools && Date.now() - hydratedAt < HYDRATION_TTL_MS) {
    return hydratedTools;
  }
  if (hydrationPromise) {
    if (!force) return hydrationPromise;
    // Consent can finish while a background check still holds the old tool
    // snapshot. Wait for it, then read again before checking the new grant.
    await hydrationPromise.catch(() => null);
    // Concurrent forced callers can share a refresh begun after that check.
    if (hydrationPromise) return hydrationPromise;
  }

  hydrationPromise = (async () => {
    const status = await getManagedConnectorStatus(force).catch(() => null);
    if (status) replaceToolCatalog(status);

    const tools = await listPythonTools();
    const health = await Promise.all(tools.map(async (tool) => {
      if (!tool.enabled) return { tool, connected: false };
      if (tool.kind !== "oauth" && !["wordpress_plugin", "shopify_client_credentials", "desktop_estimating"].includes(tool.connection_backend)) {
        return { tool, connected: isVerifiedConnection(tool) };
      }
      try {
        const result = await testPythonConnection(tool.id);
        return { tool: { ...tool, status: result.status, verification: result.verification }, connected: isVerifiedConnection(result) };
      } catch {
        return { tool: { ...tool, status: "unverified", verification: { ok: false, reason: "connection_check_unavailable" } }, connected: false };
      }
    }));

    const map = {};
    for (const { tool, connected } of health) {
      if (!connected) continue;
      if (tool.display_name) map[tool.display_name] = true;
      CATALOG.filter((entry) => matchingConnections([tool], entry.name, entry.provider).length).forEach((entry) => {
        map[entry.name] = true;
      });
    }
    hydratedTools = health.map(({ tool }) => tool);
    hydratedAt = Date.now();
    replaceConnections(map);
    return hydratedTools;
  })().finally(() => {
    hydrationPromise = null;
  });
  return hydrationPromise;
}

export async function getToolConnection(toolName, connectionId = null, providerOverride = null, options = {}) {
  const tools = await listPythonTools({ signal: options.signal });
  return selectConnection(tools, {
    toolName,
    provider: providerOverride || providerForTool(toolName),
    connectionId,
    exactProvider: Boolean(options.exactProvider),
  });
}

export async function testToolConnection(toolName, connectionId = null) {
  if (!pythonRuntimeEnabled) throw new Error("Connection testing requires the secure control plane.");
  const tool = await getToolConnection(toolName, connectionId);
  if (!tool) throw new Error(`${toolName} is not connected.`);
  return testPythonConnection(tool.id, { checkServices: tool.slug === "google-composio" || tool.slug.startsWith("composio-app-") });
}

export async function disconnectTool(toolName, connectionId = null) {
  if (!pythonRuntimeEnabled) throw new Error("Revoking connections requires the secure control plane.");
  const tool = await getToolConnection(toolName, connectionId);
  if (!tool) throw new Error(`${toolName} is not connected.`);
  await disconnectPythonConnection(tool.id);
  await hydrateConnections({ force: true });
  return { disconnected: true };
}

export async function reconnectTool(toolName, connectionId = null) {
  if (!pythonRuntimeEnabled) throw new Error("Reauthorization requires the secure control plane.");
  clearAuthorizationNavigation();
  let authorizationWindow = null;
  try {
    const tool = await getToolConnection(toolName, connectionId);
    if (!tool) throw new Error(`${toolName} is not connected.`);
    // Existing connections remain reconnectable even when their provider is
    // absent from the current one-click marketplace catalog.
    const provider = tool.slug || providerForTool(toolName);
    if (!provider) throw new Error(`${toolName} has no reconnectable provider.`);
    const sameTab = usesSameTabAuthorization(provider, tool);
    if (!sameTab && !["pipedream", "shopify_client_credentials", "desktop_estimating"].includes(tool.connection_backend)) {
      authorizationWindow = reserveAuthorizationWindow(provider, true);
    }
    const result = await authorizeConnectorBroker(provider, {
      connection: tool,
      // Google account selection and consent can take longer than two minutes.
      timeoutMs: 600000,
      reservedWindow: authorizationWindow,
      sameTab,
    });
    if (result.redirecting) return result;
    await hydrateConnections({ force: true });
    result.tool = await chooseGoogleAdsAccount(result.tool);
    return result;
  } catch (error) {
    if (authorizationWindow && !authorizationWindow.closed) authorizationWindow.close();
    throw error;
  }
}
