import { createFrontendClient } from "@pipedream/sdk/browser";
import { shopifyCredentialDialog } from "@/lib/shopifyCredentialDialog";
import { desktopPairingDialog } from "@/lib/desktopPairingDialog";
import { redirectConnectorAuthorization } from "@/lib/connectionNavigation.mjs";
import { connectionTask, connectionPollDelay, CONNECTION_REQUEST_TIMEOUT_MS, CONNECTION_CANCELLED } from "@/lib/connectionAttempt.mjs";

const API_URL = (import.meta.env.VITE_AURA_API_URL || "").replace(/\/$/, "");
const WORKSPACE_KEY = "aura_python_workspace_id";
const ACTIVE_RUN_KEY = "aura_active_python_run_id";
let tokenProvider = null;
let signedInEmail = "";
let workspaceBootstrapPromise = null;

export const pythonRuntimeEnabled = Boolean(API_URL);

export function setAuraTokenProvider(provider, email = "") {
  tokenProvider = provider;
  signedInEmail = provider ? email : "";
}

export function clearWorkspace() {
  localStorage.removeItem(WORKSPACE_KEY);
}

export function selectWorkspace(workspaceId) {
  localStorage.setItem(WORKSPACE_KEY, workspaceId);
}

export function rememberedWorkspaceId() {
  return localStorage.getItem(WORKSPACE_KEY);
}

function messageFrom(data, status) {
  const detail = data?.detail ?? data?.error;
  if (typeof detail === "string") return detail;
  if (detail?.message) return detail.message;
  return `AURA API failed (${status})`;
}

async function request(path, options = {}) {
  if (!API_URL) throw new Error("AURA Python API is not configured");
  const workspaceId = options.workspaceId || localStorage.getItem(WORKSPACE_KEY);
  const timeoutMs = options.timeoutMs || 0;
  const fetchOptions = { ...options };
  delete fetchOptions.timeoutMs;
  delete fetchOptions.workspaceId;
  return connectionTask(async (signal) => {
    const performRequest = async (token) => {
      if (signal.aborted) throw signal.reason;
      const response = await fetch(`${API_URL}${path}`, {
        ...fetchOptions,
        signal,
        headers: {
          "Content-Type": "application/json",
          ...(workspaceId ? { "X-Workspace-Id": workspaceId } : {}),
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
          ...(fetchOptions.headers || {}),
        },
      });
      const data = await response.json().catch(() => ({}));
      return { response, data };
    };

    let token = tokenProvider ? await tokenProvider() : null;
    let result = await performRequest(token);

    if (result.response.status === 401 && tokenProvider) {
      token = await tokenProvider({ skipCache: true });
      result = await performRequest(token);
    }

    // A transient/expired access token must not destroy the workspace identity.
    // Explicit sign-out remains responsible for calling clearWorkspace().
    if (!result.response.ok) {
      const error = new Error(messageFrom(result.data, result.response.status));
      error.status = result.response.status;
      error.details = result.data;
      throw error;
    }
    return result.data;
  }, { signal: options.signal, timeoutMs });
}

export const auraRequest = request;

export async function previewTakeoffImport(document, signal) {
  await ensureWorkspace();
  return request("/v1/document-imports/preview", {
    method: "POST", body: JSON.stringify(document), signal, timeoutMs: CONNECTION_REQUEST_TIMEOUT_MS,
  });
}

export async function downloadDesktopEstimate(reportId) {
  if (!/^[a-f0-9]{64}$/.test(reportId)) throw new Error("Invalid estimate identifier.");
  await ensureWorkspace();
  return connectionTask(async (signal) => {
    const get = async (refresh = false) => fetch(`${API_URL}/v1/desktop-estimating/reports/${reportId}/download`, {
      signal, headers: { "X-Workspace-Id": rememberedWorkspaceId(),
        Authorization: `Bearer ${tokenProvider ? await tokenProvider(refresh ? { skipCache: true } : undefined) : ""}` },
    });
    let response = await get();
    if (response.status === 401 && tokenProvider) response = await get(true);
    if (!response.ok) throw new Error(messageFrom(await response.json().catch(() => ({})), response.status));
    if (!response.headers.get("content-type")?.includes("spreadsheetml.sheet")) throw new Error("AURA did not receive an Excel workbook.");
    const url = URL.createObjectURL(await response.blob());
    const anchor = document.createElement("a");
    anchor.href = url; anchor.download = `Estimate-${reportId.slice(0, 12)}.xlsx`;
    document.body.append(anchor); anchor.click(); anchor.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }, { timeoutMs: 120000 });
}

export async function ensureWorkspace() {
  const existing = localStorage.getItem(WORKSPACE_KEY);
  if (existing) return existing;
  if (tokenProvider) {
    const workspace = await bootstrapWorkspace();
    return workspace.workspace_id;
  }
  const workspace = await request("/v1/workspaces?name=My%20AURA%20Workspace", { method: "POST" });
  selectWorkspace(workspace.id);
  return workspace.id;
}

export async function bootstrapWorkspace(name = "My AURA Workspace") {
  if (!workspaceBootstrapPromise) {
    workspaceBootstrapPromise = request(`/v1/auth/bootstrap?name=${encodeURIComponent(name)}`, {
      method: "POST",
      workspaceId: null,
    }).then((workspace) => {
      selectWorkspace(workspace.workspace_id);
      return workspace;
    }).finally(() => {
      workspaceBootstrapPromise = null;
    });
  }
  return workspaceBootstrapPromise;
}

export async function listPythonWorkspaces() {
  return request("/v1/workspaces", { workspaceId: null });
}

export async function createPythonWorkspace(name) {
  return request(`/v1/workspaces?name=${encodeURIComponent(name)}`, {
    method: "POST",
    workspaceId: null,
  });
}

export async function listPythonTools(options = {}) {
  await ensureWorkspace();
  return request("/v1/tools", {
    method: "GET", signal: options.signal, timeoutMs: CONNECTION_REQUEST_TIMEOUT_MS,
  });
}

export async function listAgentConnections() {
  await ensureWorkspace();
  return request("/v1/agents");
}

export async function validateAgentConnection(payload) {
  await ensureWorkspace();
  return request("/v1/agents/validate", {
    method: "POST",
    body: JSON.stringify(payload),
  });
}

export async function connectAgentConnection(payload) {
  await ensureWorkspace();
  return request("/v1/agents", {
    method: "POST",
    body: JSON.stringify(payload),
  });
}

export async function autoconnectAgent(payload) {
  await ensureWorkspace();
  return request("/v1/agents/autoconnect", {
    method: "POST",
    body: JSON.stringify(payload),
  });
}

let managedConnectorStatus = null;

export async function getManagedConnectorStatus(refresh = false) {
  await ensureWorkspace();
  if (refresh || !managedConnectorStatus) {
    managedConnectorStatus = await request("/v1/managed-connectors/status", { timeoutMs: CONNECTION_REQUEST_TIMEOUT_MS });
  }
  return managedConnectorStatus;
}

export async function requestManagedConnector(name) {
  await ensureWorkspace();
  return request("/v1/managed-connectors/requests", {
    method: "POST",
    body: JSON.stringify({ name }),
  });
}

export async function searchConnectorBrokerApps(query, limit = 30) {
  const normalized = String(query || "").trim().replace(/\s+/g, " ");
  if (normalized.length < 2 && normalized.toLowerCase() !== "x") return { apps: [], count: 0, backends: {} };
  await ensureWorkspace();
  const params = new URLSearchParams({ q: normalized, limit: String(limit) });
  return request(`/v1/connector-broker/apps?${params.toString()}`, { timeoutMs: CONNECTION_REQUEST_TIMEOUT_MS });
}

export async function createConnectorBrokerSession(provider, connectionId = null, options = {}) {
  await ensureWorkspace();
  const params = new URLSearchParams();
  if (connectionId) params.set("connection_id", connectionId);
  if (options.salesforceSandbox) params.set("salesforce_sandbox", "true");
  if (options.marketplaceSelection) params.set("marketplace_selection", "true");
  if (options.marketplaceBackend) params.set("marketplace_backend", options.marketplaceBackend);
  if (options.salesforceHost) params.set("salesforce_host", options.salesforceHost);
  const query = params.size ? `?${params.toString()}` : "";
  const session = await request(`/v1/connector-broker/${encodeURIComponent(provider)}/session${query}`, {
    method: "POST",
    ...(provider === "salesforce" && signedInEmail && !connectionId
      ? { body: JSON.stringify({ login_hint: signedInEmail }) } : {}),
    signal: options.signal,
    timeoutMs: provider.startsWith("composio-app-") ? 90000 : CONNECTION_REQUEST_TIMEOUT_MS,
  });
  const googleApps = {
    "google-sheets": "google_sheets", "google-docs": "google_docs", "google-slides": "google_slides",
    "google-ads": "google_ads", "google-analytics": "google_analytics",
  };
  // These are distinct OAuth apps, even when they share a Google login.
  // Check refreshed sessions too, before the SDK can open another provider.
  if (googleApps[provider] && (session.provider !== provider
    || (["google-slides", "google-docs"].includes(provider) && options.marketplaceBackend === "pipedream" && session.backend !== "pipedream")
    || (session.backend === "pipedream" && session.app !== googleApps[provider]))) {
    throw new Error("AURA received a connection for a different app. Please retry the app you selected.");
  }
  if (options.salesforceSandbox && (session.backend !== "pipedream" || session.salesforce_instance !== "sandbox"
    || (!session.already_connected && !session.app_override_id))) {
    throw new Error("Salesforce test account sign-in is unavailable.");
  }
  return session;
}

export async function completeConnectorBrokerConnection(provider, accountId, connectionId = null, authorizationState = null, options = {}) {
  await ensureWorkspace();
  return request(`/v1/connector-broker/${encodeURIComponent(provider)}/complete`, {
    method: "POST",
    body: JSON.stringify({ account_id: accountId, connection_id: connectionId, authorization_state: authorizationState }),
    timeoutMs: CONNECTION_REQUEST_TIMEOUT_MS, ...options,
  });
}

export async function syncManagedConnector(provider, connection = {}, options = {}) {
  await ensureWorkspace();
  const params = new URLSearchParams();
  if (connection.connectionId) params.set("connection_id", connection.connectionId);
  if (connection.externalConnectionId) params.set("external_connection_id", connection.externalConnectionId);
  if (connection.previousProviderUpdatedAt) params.set("previous_provider_updated_at", connection.previousProviderUpdatedAt);
  const query = params.size ? `?${params.toString()}` : "";
  return request(`/v1/managed-connectors/${provider}/sync${query}`, {
    method: "POST", timeoutMs: CONNECTION_REQUEST_TIMEOUT_MS, ...options,
  });
}

export function reserveAuthorizationWindow(provider, reconnecting = false) {
  // Render preparation inside its own page. The opener must never read or
  // write the popup's document, even before provider navigation completes.
  const preparationUrl = `${import.meta.env.BASE_URL}connect-pending.html${reconnecting ? "?reconnect=1" : ""}`;
  const popup = window.open(preparationUrl, "_blank", "popup,width=620,height=760");
  if (!popup) {
    throw new Error("Your browser blocked the authorization window. Allow pop-ups for AURA and try again.");
  }
  return popup;
}

function authorizationWindow(provider, reconnecting, reservedWindow) {
  if (reservedWindow && !reservedWindow.closed) return reservedWindow;
  return reserveAuthorizationWindow(provider, reconnecting);
}

export function authorizeManagedConnector(provider, timeoutMs = 600000, reservedWindow = null, preparedSession = null, controls = {}) {
  const popup = authorizationWindow(provider, false, reservedWindow);
  return connectionTask((signal) => waitForManagedConnector(provider, timeoutMs, popup, preparedSession, { ...controls, signal }), {
    signal: controls.signal, timeoutMs,
    timeoutMessage: "Sign-in timed out. Click Connect to open a fresh sign-in window. Your plan is unchanged.",
  }).finally(() => { if (!popup.closed) popup.close(); });
}

function reportConsentWindow(controls, popup, phase = "waiting") {
  if (controls.signal?.aborted) return;
  controls.onProgress?.({ phase, focus: () => { if (!popup.closed) popup.focus(); } });
}

async function waitForManagedConnector(provider, timeoutMs, popup, preparedSession, controls) {
  const { signal } = controls;
  let session;
  try {
    await ensureWorkspace();
    session = preparedSession || await request(`/v1/managed-connectors/${provider}/session`, {
      method: "POST", signal, timeoutMs: CONNECTION_REQUEST_TIMEOUT_MS,
    });
    if (signal.aborted) throw signal.reason;
    if (session.connect_link) popup.location.href = session.connect_link;
    else if (!session.already_connected) throw new Error("AURA could not prepare this connection.");
  } catch (error) {
    popup.close();
    throw error;
  }
  const startedAt = Date.now();
  let closedAt = null;
  let failures = 0;
  let verificationPending = false;
  reportConsentWindow(controls, popup);
  while (Date.now() - startedAt < timeoutMs) {
    await connectionPollDelay(signal, Date.now() - startedAt < 30_000 ? 2000 : 5000);
    let result;
    try {
      result = await syncManagedConnector(provider, {
        connectionId: session.tool_connection_id,
        externalConnectionId: session.external_connection_id,
        previousProviderUpdatedAt: session.previous_provider_updated_at,
      }, { signal });
      if (failures) reportConsentWindow(controls, popup);
      failures = 0;
    } catch (error) {
      if (signal.aborted) throw signal.reason;
      if (++failures >= 3 || (error.status && error.status < 500 && error.status !== 429)) throw error;
      reportConsentWindow(controls, popup, "retrying");
    }
    if (result?.connected) {
      controls.onProgress?.({ phase: "verifying" });
      const verification = await testPythonConnection(result.tool_id || result.connection_id, { signal });
      if (verification?.status === "verified" && verification.verification?.ok === true) {
        if (!popup.closed) popup.close();
        const tools = await listPythonTools({ signal });
        return {
          connected: true,
          managed: true,
          tool: tools.find((tool) => tool.id === (result.tool_id || result.connection_id)),
        };
      }
      throw new Error("The app has not granted the access this plan needs. Please reconnect and approve the requested access.");
    }
    if (result?.status === "verification_pending" && !verificationPending) {
      verificationPending = true;
      controls.onProgress?.({ phase: "verifying" });
    }
    if (result?.status === "degraded" && result.retryable === false && !session.connection_id
        && session.mode !== "reconnect") {
      throw new Error("The app did not confirm access. Check the selected account and permissions before reconnecting.");
    }
    if (popup.closed && !verificationPending) {
      closedAt ||= Date.now();
      if (Date.now() - closedAt > 10000) {
        throw new Error("The app did not finish connecting. AURA kept your plan unchanged.");
      }
    }
  }
  if (!popup.closed) popup.close();
  throw new Error("The app did not finish connecting. AURA kept your plan unchanged.");
}

export function authorizeOAuth(provider, timeoutMs = 120000, reservedWindow = null, preparedSession = null, controls = {}) {
  const popup = authorizationWindow(provider, false, reservedWindow);
  return connectionTask((signal) => waitForOAuth(provider, timeoutMs, popup, preparedSession, { ...controls, signal }), {
    signal: controls.signal, timeoutMs,
    timeoutMessage: "Sign-in timed out. Click Connect to try again. Your plan is unchanged.",
  }).finally(() => { if (!popup.closed) popup.close(); });
}

async function waitForOAuth(provider, timeoutMs, popup, preparedSession, controls) {
  const { signal } = controls;
  let authorization_url;
  let previousUpdatedAt = null;
  const oauthSignal = { current: null };
  const receiveOAuthResult = (event) => {
    if (event.source !== popup || event.origin !== window.location.origin || event.data?.source !== "aura-oauth") return;
    // An installation callback is shared by several apps. If it rejects an
    // invalid state, it cannot safely identify which app started the attempt.
    // Pass only that error to the waiting window; never accept it as success.
    if (event.data.provider !== provider &&
      !(event.data.provider === "installation" && event.data.status === "error")) return;
    oauthSignal.current = event.data;
  };
  window.addEventListener("message", receiveOAuthResult);
  const cleanup = () => {
    window.removeEventListener("message", receiveOAuthResult);
    signal.removeEventListener("abort", cleanup);
  };
  signal.addEventListener("abort", cleanup, { once: true });
  try {
    await ensureWorkspace();
    const before = await listPythonTools({ signal });
    const existing = before.find((tool) => tool.slug === provider);
    if (existing?.enabled && !preparedSession) {
      popup.close();
      cleanup();
      return { connected: true, reused: true, tool: existing };
    }
    previousUpdatedAt = preparedSession?.previous_updated_at || existing?.updated_at || null;
    ({ authorization_url } = preparedSession || await request(`/v1/oauth/${provider}/start`, { signal, timeoutMs: CONNECTION_REQUEST_TIMEOUT_MS }));
    if (signal.aborted) throw signal.reason;
  } catch (error) {
    popup.close();
    cleanup();
    throw error;
  }
  popup.location.href = authorization_url;
  reportConsentWindow(controls, popup);
  const started = Date.now();
  try {
    while (Date.now() - started < timeoutMs) {
      await connectionPollDelay(signal, 1000);
      if (oauthSignal.current?.status === "error") {
        throw new Error(oauthSignal.current.message || "The app did not grant AURA access.");
      }
      // A connection test can update its timestamp while the OAuth popup is
      // open. Only the provider callback proves a fresh authorization.
      if (preparedSession && oauthSignal.current?.status !== "success") {
        if (popup.closed) throw new Error("The app did not grant access. AURA kept your plan unchanged.");
        continue;
      }
      controls.onProgress?.({ phase: "verifying" });
      const tools = await listPythonTools({ signal });
      const connected = tools.find((tool) =>
        tool.enabled &&
        (tool.slug === provider || (tool.kind === "oauth" && tool.slug.includes(provider))) &&
        (!previousUpdatedAt || tool.updated_at !== previousUpdatedAt)
      );
      if (connected) {
        if (!popup.closed) popup.close();
        return { authorization_url, connected: true, tool: connected };
      }
      if (popup.closed) {
        throw new Error(
          provider === "jira"
            ? "Jira did not grant access to an available workspace. AURA kept your plan unchanged."
            : "The app did not grant access. AURA kept your plan unchanged."
        );
      }
    }
    if (!popup.closed) popup.close();
    throw new Error(
      provider === "jira"
        ? "Jira did not return an accessible workspace. AURA kept your plan unchanged."
        : "The app did not finish connecting. AURA kept your plan unchanged."
    );
  } finally {
    cleanup();
  }
}

async function authorizePipedreamConnector(provider, session, timeoutMs, controls = {}) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let renewed = false;
    const controller = new AbortController();
    const expiredMessage = "The connection session expired again. Click Connect to try again. Your work is saved.";
    const finish = (callback, value) => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      controls.signal?.removeEventListener("abort", cancel);
      controller.abort();
      document.querySelectorAll('iframe[id^="pipedream-connect-iframe-"]').forEach((frame) => frame.remove());
      callback(value);
    };
    const timer = window.setTimeout(() => {
      finish(reject, new Error("The app did not finish connecting. AURA kept your plan unchanged."));
    }, timeoutMs);
    const cancel = () => finish(reject, controls.signal?.reason || new Error(CONNECTION_CANCELLED));
    if (controls.signal?.aborted) { cancel(); return; }
    controls.signal?.addEventListener("abort", cancel, { once: true });
    controls.onProgress?.({ phase: "waiting" });

    const renewSession = async () => {
      if (settled) return;
      if (renewed) throw new Error(expiredMessage);
      renewed = true;
      const refreshed = await createConnectorBrokerSession(provider, session.connection_id, {
        signal: controller.signal, salesforceSandbox: controls.salesforceSandbox,
        marketplaceSelection: controls.marketplaceSelection, marketplaceBackend: controls.marketplaceBackend,
      });
      if (settled) return;
      // A new grant and its completion state travel together. Never switch the
      // app, tenant, environment or selected account while recovering consent.
      const identity = ["backend", "provider", "app", "external_user_id", "project_environment", "connection_id", "account_id", "app_override_id", "salesforce_instance"];
      if (!refreshed.token || identity.some((key) => (refreshed[key] ?? null) !== (session[key] ?? null))) {
        throw new Error("AURA could not renew this connection. Click Connect to try again. Your work is saved.");
      }
      return openSession(refreshed);
    };

    const openSession = async (current) => {
      if (settled) return;
      const expiresAt = Date.parse(current.expires_at);
      if (Number.isFinite(expiresAt) && expiresAt <= Date.now() + 5000) return renewSession();
      // The SDK's tokenCallback does not replace a token already passed to
      // connectAccount. Reopen with a complete fresh session after expiry.
      const client = createFrontendClient({
        externalUserId: current.external_user_id,
        projectEnvironment: current.project_environment,
        token: current.token,
      });
      let attemptFinished = false;
      const onError = (error) => {
        if (settled || attemptFinished) return;
        attemptFinished = true;
        const message = error?.message || "AURA could not verify this connection.";
        if (/\b(?:session|token)\s+(?:(?:has|is)\s+)?expired\b/i.test(message)) {
          renewSession().catch((cause) => finish(reject, cause));
        } else {
          finish(reject, new Error(message));
        }
      };
      await client.connectAccount({
        app: current.app || provider,
        token: current.token,
        accountId: current.account_id || undefined,
        appOverrideId: current.app_override_id || undefined,
        customOauthClient: false,
        onSuccess: ({ id }) => {
          if (settled || attemptFinished) return;
          attemptFinished = true;
          controls.onProgress?.({ phase: "verifying" });
          completeConnectorBrokerConnection(
            provider, id, current.connection_id, current.authorization_state, { signal: controller.signal },
          ).then(async (result) => {
            if (settled) return;
            const tools = await listPythonTools({ signal: controller.signal });
            const tool = tools.find((item) => item.id === result.connection_id);
            if (!tool) throw new Error(`${provider} access could not be verified.`);
            return { connected: true, managed: true, backend: "pipedream", tool };
          }).then(
            (result) => finish(resolve, result),
            (error) => finish(reject, error),
          );
        },
        onError,
        onClose: () => {
          if (settled || attemptFinished) return;
          attemptFinished = true;
          finish(reject, new Error("Connection was cancelled. AURA kept your plan unchanged."));
        },
      }).catch(onError);
      if (!settled) {
        document.querySelectorAll('iframe[id^="pipedream-connect-iframe-"]').forEach((frame) => {
          frame.title = `Connect ${provider}`;
        });
      }
    };
    openSession(session).catch((error) => finish(reject, error));
  });
}

export async function authorizeConnectorBroker(
  provider,
  { connection = null, timeoutMs = null, reservedWindow = null, sameTab = false, signal, onProgress, salesforceSandbox = false, salesforceHost, marketplaceSelection = false, marketplaceBackend } = {},
) {
  if (signal?.aborted) throw signal.reason;
  onProgress?.({ phase: "preparing" });
  let session;
  try {
    const workspace = await ensureWorkspace();
    // Only the explicit pre-consent response is safe to repeat. A timeout,
    // refusal or already-issued grant never starts a second authorization.
    for (let attempt = 0; ; attempt += 1) {
      if (rememberedWorkspaceId() !== workspace) throw new Error("Workspace changed. Start the connection again.");
      try {
        session = await createConnectorBrokerSession(provider, connection?.id || null, { signal, salesforceSandbox, salesforceHost, marketplaceSelection, marketplaceBackend });
        break;
      } catch (error) {
        if (connection?.id || error.status !== 409 || error.details?.detail?.code !== "connector_certification_in_progress") throw error;
        if (attempt >= 5) throw new Error("AURA is still checking this app. No sign-in has started. Try again shortly.");
        onProgress?.({ phase: "preparing" });
        await connectionPollDelay(signal || new AbortController().signal, 2000);
      }
    }
    if (rememberedWorkspaceId() !== workspace) throw new Error("Workspace changed. Start the connection again.");
    if (signal?.aborted) throw signal.reason;
  } catch (error) {
    if (reservedWindow && !reservedWindow.closed) reservedWindow.close();
    throw error;
  }
  const resolvedProvider = session.provider || provider;
  if (session.backend === "nango" && session.mode === "reuse"
      && session.already_connected && session.external_connection_id && !session.connection_id) {
    if (reservedWindow && !reservedWindow.closed) reservedWindow.close();
    onProgress?.({ phase: "verifying" });
    const saved = await syncManagedConnector(resolvedProvider, { externalConnectionId: session.external_connection_id }, { signal });
    if (!saved.connected || !saved.tool_id) throw new Error("AURA could not yet verify the selected account.");
    session = { ...session, connection_id: saved.tool_id };
  }
  if (session.already_connected && session.connection_id) {
    if (reservedWindow && !reservedWindow.closed) reservedWindow.close();
    onProgress?.({ phase: "verifying" });
    const tools = await listPythonTools({ signal });
    const tool = tools.find((item) => item.id === session.connection_id);
    if (!tool) throw new Error(`${provider} access could not be verified.`);
    return { connected: true, reused: true, managed: true, backend: session.backend, tool };
  }
  if (session.backend === "pipedream") {
    if (reservedWindow && !reservedWindow.closed) reservedWindow.close();
    // Match the broker grant's default lifetime: account sign-in and multiple
    // verification factors routinely take longer than the old two-minute wait.
    return authorizePipedreamConnector(resolvedProvider, session, timeoutMs ?? 15 * 60 * 1000, { signal, onProgress, salesforceSandbox, marketplaceSelection, marketplaceBackend });
  }
  if (session.backend === "shopify_client_credentials") {
    if (reservedWindow && !reservedWindow.closed) reservedWindow.close();
    const result = await shopifyCredentialDialog((payload) => request(
      "/v1/shopify/client-credentials/connect", { method: "POST", body: JSON.stringify(payload), timeoutMs: 70000 },
    ), session);
    const tools = await listPythonTools();
    const tool = tools.find((item) => item.id === result.id);
    if (!tool || result.status !== "verified") throw new Error("Shopify access could not be verified.");
    return { connected: true, managed: true, backend: session.backend, tool };
  }
  if (session.backend === "desktop_estimating") {
    if (reservedWindow && !reservedWindow.closed) reservedWindow.close();
    if (!session.independent_pairing_supported) throw new Error("Individual app connections are being updated on this server. Retry shortly; your workflow remains saved.");
    const root = "/v1/desktop-estimating/pairings";
    const result = await desktopPairingDialog({
      start: (pairSignal) => request(root, { method: "POST", body: JSON.stringify({ provider: session.provider }), timeoutMs: 20000, signal: pairSignal }),
      status: (id, pairSignal) => request(`${root}/${encodeURIComponent(id)}`, { timeoutMs: 20000, signal: pairSignal }),
      cancel: (id) => request(`${root}/${encodeURIComponent(id)}`, { method: "DELETE", timeoutMs: 10000 }),
    }, session, signal);
    const tools = await listPythonTools({ signal });
    const tool = tools.find((item) => item.id === result.id);
    if (!tool || result.status !== "verified") throw new Error("The desktop application could not be verified.");
    return { connected: true, managed: true, backend: session.backend, tool };
  }
  if (session.backend === "nango") {
    return authorizeManagedConnector(resolvedProvider, timeoutMs ?? 120000, reservedWindow, session, { signal, onProgress });
  }
  if (session.backend === "native" || session.backend === "zernio" || session.backend === "composio") {
    if (sameTab) {
      if (reservedWindow && !reservedWindow.closed) reservedWindow.close();
      return redirectConnectorAuthorization(session);
    }
    return authorizeOAuth(session.provider || provider, timeoutMs ?? (session.backend === "composio" ? 10 * 60 * 1000 : 120000), reservedWindow, session, { signal, onProgress });
  }
  if (reservedWindow && !reservedWindow.closed) reservedWindow.close();
  throw new Error("AURA could not select a secure connection route for this app.");
}

export async function testPythonConnection(connectionId, options = {}) {
  await ensureWorkspace();
  const { checkServices, ...controls } = options;
  return request(`/v1/connections/${connectionId}/test${checkServices ? "?check_services=true" : ""}`, {
    method: "POST", timeoutMs: checkServices ? 45000 : CONNECTION_REQUEST_TIMEOUT_MS, ...controls,
  });
}

export async function listGoogleAdsAccounts(connectionId, loginCustomerId = "", search = "") {
  await ensureWorkspace();
  const query = new URLSearchParams();
  if (loginCustomerId) query.set("login_customer_id", loginCustomerId);
  if (search) query.set("search", search);
  return request(`/v1/connections/${encodeURIComponent(connectionId)}/google-ads/accounts?${query}`, { timeoutMs: 80000 });
}

export async function selectGoogleAdsAccount(connectionId, selection) {
  await ensureWorkspace();
  return request(`/v1/connections/${encodeURIComponent(connectionId)}/google-ads/account`, {
    method: "POST", body: JSON.stringify(selection), timeoutMs: 80000,
  });
}

export async function disconnectPythonConnection(connectionId) {
  await ensureWorkspace();
  return request(`/v1/connections/${connectionId}`, { method: "DELETE" });
}

export async function listRedditAdsAccounts(connectionId, businessId = "", search = "") {
  await ensureWorkspace();
  const query = new URLSearchParams();
  if (businessId) query.set("business_id", businessId);
  if (search) query.set("search", search);
  return request(`/v1/connections/${encodeURIComponent(connectionId)}/reddit-ads/accounts?${query}`, { timeoutMs: 80000 });
}

export async function selectRedditAdsAccount(connectionId, selection) {
  await ensureWorkspace();
  return request(`/v1/connections/${encodeURIComponent(connectionId)}/reddit-ads/account`, {
    method: "POST", body: JSON.stringify(selection), timeoutMs: 80000,
  });
}

export async function reconnectPythonConnection(connection, timeoutMs = 120000, reservedWindow = null) {
  const popup = authorizationWindow(connection.slug || connection.id, true, reservedWindow);
  let started;
  try {
    await ensureWorkspace();
    started = await request(`/v1/connections/${connection.id}/reconnect`, { method: "POST" });
    popup.location.href = started.authorization_url;
  } catch (error) {
    popup.close();
    throw error;
  }
  const baseline = started.previous_updated_at || connection.updated_at || null;
  const startedAt = Date.now();
  let closedAt = null;
  while (Date.now() - startedAt < timeoutMs) {
    await new Promise((resolve) => window.setTimeout(resolve, 1000));
    if (started.managed) {
      const synced = await syncManagedConnector(connection.slug, {
        connectionId: connection.id,
        externalConnectionId: connection.external_connection_id,
      }).catch(() => null);
      if (synced?.connected) {
        const verification = await testPythonConnection(connection.id).catch(() => null);
        if (verification?.status === "verified" && verification.verification?.ok === true) {
          if (!popup.closed) popup.close();
          const tools = await listPythonTools();
          return { connected: true, managed: true, tool: tools.find((tool) => tool.id === connection.id) };
        }
      }
    }
    const tools = await listPythonTools().catch(() => []);
    const updated = tools.find((tool) =>
      tool.id === connection.id && tool.enabled && (!baseline || tool.updated_at !== baseline)
    );
    if (updated) {
      if (!popup.closed) popup.close();
      return { connected: true, tool: updated };
    }
    if (popup.closed && !started.managed) {
      closedAt ||= Date.now();
      if (Date.now() - closedAt > 15000) {
        throw new Error("AURA could not verify the restored access. Your work is preserved.");
      }
    }
  }
  if (!popup.closed) popup.close();
  throw new Error("Reauthorization timed out. Please try again.");
}

export function rememberActivePythonRun(runId) {
  if (runId) localStorage.setItem(ACTIVE_RUN_KEY, runId);
}

export function forgetActivePythonRun(runId = null) {
  if (!runId || localStorage.getItem(ACTIVE_RUN_KEY) === runId) {
    localStorage.removeItem(ACTIVE_RUN_KEY);
  }
}

export function rememberedActivePythonRun() {
  return localStorage.getItem(ACTIVE_RUN_KEY);
}

export async function createPythonRun(prompt, workflowId = null, requestKey = null, inputs = {}) {
  await ensureWorkspace();
  const run = await request("/v1/runs", {
    method: "POST",
    timeoutMs: 10_000,
    headers: requestKey ? { "Idempotency-Key": requestKey } : {},
    body: JSON.stringify({ prompt, workflow_id: workflowId, inputs }),
  });
  rememberActivePythonRun(run.id);
  return run;
}

export async function getPythonRun(runId) {
  await ensureWorkspace();
  return request(`/v1/runs/${runId}`, { timeoutMs: 10_000 });
}

export async function getPythonWorkflow(workflowId) {
  await ensureWorkspace();
  return request(`/v1/workflows/${encodeURIComponent(workflowId)}`, { timeoutMs: 10_000 });
}

export async function listPythonRuns({ active = false, limit = 20 } = {}) {
  await ensureWorkspace();
  return request(`/v1/runs?active=${active ? "true" : "false"}&limit=${limit}`);
}

export async function createWorkflowSchedule(payload) {
  await ensureWorkspace();
  return request("/v1/workflow-schedules", {
    method: "POST",
    body: JSON.stringify(payload),
  });
}

export async function listWorkflowSchedules() {
  await ensureWorkspace();
  return request("/v1/workflow-schedules");
}

export async function updateWorkflowSchedule(scheduleId, changes) {
  await ensureWorkspace();
  return request(`/v1/workflow-schedules/${scheduleId}`, {
    method: "PATCH",
    body: JSON.stringify(changes),
  });
}

export async function deleteWorkflowSchedule(scheduleId) {
  await ensureWorkspace();
  return request(`/v1/workflow-schedules/${scheduleId}`, { method: "DELETE" });
}

export async function createProcessDefinition(payload) {
  await ensureWorkspace();
  return request("/v1/processes", {
    method: "POST",
    body: JSON.stringify(payload),
  });
}

export async function listProcessDefinitions() {
  await ensureWorkspace();
  return request("/v1/processes");
}

export async function updateProcessDefinition(processId, changes) {
  await ensureWorkspace();
  return request(`/v1/processes/${processId}`, {
    method: "PATCH",
    body: JSON.stringify(changes),
  });
}

export async function createProcessInstance(processId, payload = {}) {
  await ensureWorkspace();
  return request(`/v1/processes/${processId}/instances`, {
    method: "POST",
    body: JSON.stringify(payload),
  });
}

export async function listProcessInstances(processId) {
  await ensureWorkspace();
  return request(`/v1/processes/${processId}/instances`);
}

export async function updateProcessInstance(instanceId, action) {
  await ensureWorkspace();
  return request(`/v1/process-instances/${instanceId}/actions`, {
    method: "POST",
    body: JSON.stringify({ action }),
  });
}

export async function sendProcessEvent(payload) {
  await ensureWorkspace();
  return request("/v1/process-events", {
    method: "POST",
    body: JSON.stringify(payload),
  });
}

export async function getResumablePythonRun() {
  const remembered = rememberedActivePythonRun();
  if (remembered) {
    try {
      const run = await getPythonRun(remembered);
      if (!["completed", "cancelled"].includes(run.status)) return run;
      forgetActivePythonRun(remembered);
    } catch (error) {
      if (![403, 404].includes(error.status)) throw error;
      forgetActivePythonRun(remembered);
    }
  }
  const [latest] = await listPythonRuns({ active: true, limit: 1 });
  if (latest) rememberActivePythonRun(latest.id);
  return latest || null;
}

export async function approvePythonPlan(runId, editedSteps = null, approveConsequential = false, { reviewToolOutputs = false, executeReviewedPlan = false, reviewBetweenTools = true } = {}) {
  await ensureWorkspace();
  return request(`/v1/runs/${runId}/approve-plan`, { method: "POST", body: JSON.stringify({ approved: true, edited_steps: editedSteps, approve_consequential: approveConsequential, review_tool_outputs: reviewToolOutputs, execute_reviewed_plan: executeReviewedPlan, review_between_tools: reviewBetweenTools }) });
}

export async function reviewPythonToolOutput(runId, stepId, editedOutputs = null) {
  await ensureWorkspace();
  return request(`/v1/runs/${runId}/review-tool-output`, {
    method: "POST", body: JSON.stringify({ step_id: stepId, edited_outputs: editedOutputs }),
  });
}

export async function resumePythonReviewedPlan(runId) {
  await ensureWorkspace();
  return request(`/v1/runs/${runId}/resume-reviewed-plan`, { method: "POST" });
}

export async function decidePythonApproval(approvalId, approved, editedArguments = null) {
  await ensureWorkspace();
  return request(`/v1/approvals/${approvalId}`, {
    method: "POST",
    body: JSON.stringify({ approved, edited_arguments: editedArguments }),
  });
}

export async function resumePythonRun(runId, stepId = null, action = "retry") {
  await ensureWorkspace();
  return request(`/v1/runs/${runId}/resume`, {
    method: "POST",
    body: JSON.stringify({ action, step_id: stepId }),
  });
}

export async function resumePythonRunAfterConnection(runId, connectionId) {
  await ensureWorkspace();
  return request(`/v1/runs/${runId}/resume-after-connection`, {
    method: "POST",
    body: JSON.stringify({ connection_id: connectionId }),
  });
}

export async function cancelPythonRun(runId) {
  await ensureWorkspace();
  return request(`/v1/runs/${runId}/cancel`, { method: "POST" });
}

export async function dispatchDuePythonRun(runId) {
  await ensureWorkspace();
  return request(`/v1/runs/${runId}/dispatch-due`, { method: "POST" });
}

export async function readSupportDiagnostics(token) {
  if (!token) throw new Error("The support link is missing, expired or revoked. Ask the run owner for a new link.");
  const response = await fetch(`${API_URL}/v1/support/diagnostics`, {
    method: "POST", headers: { Authorization: `Bearer ${token}` }, cache: "no-store", referrerPolicy: "no-referrer",
  });
  if (!response.ok) throw new Error("Support access is invalid, expired or revoked.");
  return response.json();
}
