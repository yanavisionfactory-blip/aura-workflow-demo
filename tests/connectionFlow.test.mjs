import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "vite";
import { JSDOM } from "jsdom";

const repo = fileURLToPath(new URL("../", import.meta.url));
let temporary, flow;
const originalFetch = globalThis.fetch;
before(async () => {
  temporary = fs.mkdtempSync(path.join(repo, ".connection-flow-"));
  await build({
    configFile: path.join(repo, "vite.config.js"), logLevel: "silent", base: "/aura-workflow-demo/",
    define: { "import.meta.env.VITE_AURA_API_URL": JSON.stringify("https://api.example.invalid") },
    build: { ssr: path.join(repo, "tests/fixtures/connectionFlow.mjs"), outDir: temporary,
      emptyOutDir: true, rollupOptions: { output: { entryFileNames: "flow.mjs" } } },
  });
  flow = await import(pathToFileURL(path.join(temporary, "flow.mjs")));
  flow.mergeMarketplaceApps([{
    name: "Meta Ads", display_name: "Meta Ads", provider: "meta-ads-mcp",
    canonical_provider: "meta-ads", connectable: true, connection_backend: "managed_mcp",
    availability: "available", connection_strategy: "oauth",
  }]);
  flow.setAuraTokenProvider(async () => "test-user-token");
});
after(() => {
  globalThis.fetch = originalFetch;
  delete globalThis.window;
  delete globalThis.localStorage;
  if (temporary) fs.rmSync(temporary, { recursive: true, force: true });
});

const account = { id: "test-connection", slug: "agent-meta-ads-0123456789",
  display_name: "Meta Ads", canonical_provider: "meta-ads", connection_backend: "managed_mcp" };

test("a forced refresh after consent waits for fresh permissions instead of returning an older in-flight snapshot", async () => {
  setup();
  let finishOldVerification, markOldVerificationStarted;
  const oldVerification = new Promise((resolve) => { finishOldVerification = resolve; });
  const oldVerificationStarted = new Promise((resolve) => { markOldVerificationStarted = resolve; });
  let reads = 0;
  let granted = ["sheets.read"];
  globalThis.fetch = async (url) => {
    const target = new URL(url);
    if (target.pathname === "/v1/managed-connectors/status") return Response.json({});
    if (target.pathname === "/v1/tools") {
      reads += 1;
      return Response.json([{ id: "google-account", slug: "google", kind: "oauth",
        enabled: true, display_name: "Google Workspace", allowed_operations: granted }]);
    }
    if (target.pathname === "/v1/connections/google-account/test") {
      if (reads === 1) {
        markOldVerificationStarted();
        await oldVerification;
      }
      return Response.json({ status: "verified", verification: { ok: true } });
    }
    throw new Error(`Unexpected request: ${target.pathname}`);
  };

  const background = flow.hydrateConnections({ force: true });
  await oldVerificationStarted;
  granted = ["sheets.read", "sheets.append"];
  const afterConsent = flow.hydrateConnections({ force: true });
  const concurrentRefresh = flow.hydrateConnections({ force: true });
  finishOldVerification();
  const [oldTools, updatedTools, concurrentTools] = await Promise.all([background, afterConsent, concurrentRefresh]);
  assert.deepEqual(oldTools[0].allowed_operations, ["sheets.read"]);
  assert.deepEqual(updatedTools[0].allowed_operations, ["sheets.read", "sheets.append"]);
  assert.deepEqual(concurrentTools, updatedTools);
  assert.equal(reads, 2);
});

function setup({ existing = false, failure = false } = {}) {
  const requests = [], navigations = [];
  const saved = new Map([["aura_python_workspace_id", "test-workspace"], ["aura_active_python_run_id", "saved-run"]]);
  globalThis.localStorage = { getItem: (key) => saved.get(key), setItem: (key, value) => saved.set(key, value) };
  globalThis.window = {
    open() { throw new Error("Safari blocked the popup"); },
    sessionStorage: { setItem() {} }, location: { assign: (url) => navigations.push(url) },
  };
  globalThis.fetch = async (url, options) => {
    const target = new URL(url);
    requests.push({ path: target.pathname, search: target.search, options });
    assert.equal(options.headers["X-Workspace-Id"], "test-workspace");
    assert.equal(options.headers.Authorization, "Bearer test-user-token");
    if (target.pathname === "/v1/tools") return Response.json(existing ? [account] : []);
    if (target.pathname.startsWith("/v1/connector-broker/") && target.pathname.endsWith("/session")) {
      if (failure) return Response.json({ detail: "Consent is unavailable" }, { status: 409 });
      return Response.json({ backend: "native", provider: account.slug, connection_id: account.id,
        authorization_url: "https://pipeboard.co/oauth/authorize?platform=meta-ads&state=server-generated" });
    }
    throw new Error(`Unexpected request: ${target.pathname}`);
  };
  return { requests, navigations, saved };
}

test("new Meta Ads consent uses the authenticated broker and navigates without opening a popup", async () => {
  const context = setup();
  const result = await flow.connectTool("Meta Ads");
  assert.equal(result.connected, false);
  assert.equal(result.authorizationStarted, true);
  assert.equal(context.navigations.length, 1);
  assert.equal(context.requests[1].path, "/v1/connector-broker/meta-ads-mcp/session");
  assert.equal(context.requests[1].options.method, "POST");
  assert.equal(flow.getAllConnections()["Meta Ads"], undefined);
  assert.equal(context.saved.get("aura_active_python_run_id"), "saved-run");
  assert.equal(context.saved.get("aura_python_workspace_id"), "test-workspace");
});

test("an existing pending Meta account also skips popup reservation", async () => {
  const context = setup({ existing: true });
  const result = await flow.connectTool("Meta Ads");
  assert.equal(result.authorizationStarted, true);
  assert.equal(result.connected, false);
  assert.equal(context.requests[1].path, `/v1/connector-broker/${account.slug}/session`);
  assert.equal(new URLSearchParams(context.requests[1].search).get("connection_id"), account.id);
  assert.equal(context.navigations.length, 1);
});

test("Meta reconnect returns a pending redirect without testing or refreshing access prematurely", async () => {
  const context = setup({ existing: true });
  const result = await flow.reconnectTool("Meta Ads", account.id);
  assert.deepEqual(result, { redirecting: true, connected: false });
  assert.equal(context.requests.length, 2);
  assert.equal(context.navigations.length, 1);
});

test("broker failure leaves the account unconnected and the saved run in place", async () => {
  const context = setup({ failure: true });
  await assert.rejects(flow.connectTool("Meta Ads"), /Consent is unavailable/);
  assert.equal(context.navigations.length, 0);
  assert.equal(flow.getAllConnections()["Meta Ads"], undefined);
  assert.equal(context.saved.get("aura_active_python_run_id"), "saved-run");
});

function popupBrowser({ forbidDocument = false } = {}) {
  const namedWindows = new Map();
  const popups = [];
  const openedUrls = [];
  const destinations = [];
  const listeners = new Map();
  return {
    popups, openedUrls, destinations, listeners,
    location: { origin: "https://aura.example.invalid" },
    addEventListener(name, listener) { listeners.set(name, listener); },
    removeEventListener(name) { listeners.delete(name); },
    setTimeout(callback) { callback(); },
    open(url, target) {
      openedUrls.push(url);
      // Navigating an existing named window does not synchronously replace its
      // cross-origin document with about:blank.
      const existing = namedWindows.get(target);
      if (existing && !existing.closed) return existing;
      const document = { title: "", body: { innerHTML: "" } };
      let crossOrigin = false;
      const popup = {
        closed: false,
        focusCount: 0,
        focus() { this.focusCount += 1; },
        get document() {
          if (crossOrigin || forbidDocument) throw new DOMException("Blocked access to a cross-origin document", "SecurityError");
          return document;
        },
        location: {
          get assign() {
            if (crossOrigin) throw new DOMException("Blocked access to cross-origin location.assign", "SecurityError");
            return (destination) => { crossOrigin = destination !== "about:blank"; destinations.push(destination); };
          },
          set href(destination) { crossOrigin = true; destinations.push(destination); },
        },
        close() { this.closed = true; },
      };
      if (target !== "_blank") namedWindows.set(target, popup);
      popups.push(popup);
      return popup;
    },
  };
}

function googleConnectionSelection(tools, { name = "Google Sheets", provider = "google-sheets" } = {}) {
  setup();
  globalThis.window = popupBrowser();
  flow.mergeMarketplaceApps([{
    display_name: name, provider, connectable: true,
    connection_backend: "pipedream", preferred_connection: true, connection_strategy: "oauth",
  }]);
  const requests = [];
  globalThis.fetch = async (url) => {
    const target = new URL(url);
    if (target.pathname === "/v1/tools") return Response.json(tools);
    if (target.pathname.startsWith("/v1/connector-broker/")) {
      requests.push(target);
      // Stop at the OAuth boundary: this test checks the route sent to the
      // real broker, without opening the provider's SDK or granting consent.
      return Response.json({ detail: "Stop before consent" }, { status: 409 });
    }
    throw new Error(`Unexpected request: ${target.pathname}`);
  };
  return requests;
}

test("Update Sheets access reserves native consent before asynchronous account discovery", async () => {
  const requests = googleConnectionSelection([{
    id: "workspace", slug: "google", display_name: "Google Workspace",
    connection_backend: "native", allowed_operations: ["sheets.read_range"],
  }]);
  const update = flow.connectTool("Google Sheets", { provider: "google" });
  assert.equal(window.popups.length, 1, "consent window opens in the original click gesture");
  assert.equal(requests.length, 0, "account discovery has not completed yet");
  await assert.rejects(update, /Stop before consent/);
  assert.equal(requests[0].pathname, "/v1/connector-broker/google/session");
  assert.equal(requests[0].searchParams.get("connection_id"), "workspace");
  assert.equal(window.popups[0].closed, true, "failed consent cleans up its preparation window");
});

for (const app of [
  { name: "Google Sheets", provider: "google-sheets", operation: "sheets.read_range" },
  { name: "Google Docs", provider: "google-docs", operation: "docs.create" },
]) {
  test(`new customer ${app.name} Connect starts on the managed route with no existing accounts`, async () => {
    const requests = googleConnectionSelection([], app);
    await assert.rejects(flow.connectTool(app.name), /Stop before consent/);
    assert.equal(requests.length, 1);
    assert.equal(requests[0].pathname, `/v1/connector-broker/${app.provider}/session`);
    assert.equal(requests[0].searchParams.has("connection_id"), false);
    assert.equal(window.popups.length, 0);
  });

  test(`fresh ${app.name} Connect does not inherit a broad Workspace account`, async () => {
    for (const enabled of [false, true]) {
      const requests = googleConnectionSelection([{
        id: "legacy-workspace", slug: "google", display_name: "Google Workspace",
        connection_backend: "native", enabled, allowed_operations: [app.operation],
      }], app);
      await assert.rejects(flow.connectTool(app.name), /Stop before consent/);
      assert.equal(requests[0].pathname, `/v1/connector-broker/${app.provider}/session`);
      assert.equal(requests[0].searchParams.has("connection_id"), false);
      assert.equal(window.popups.length, 0);
    }
  });

  test(`${app.name} reconnects keep an explicitly selected Workspace account`, async () => {
    for (const connect of [flow.connectTool, (name, opts) => flow.reconnectTool(name, opts.connectionId)]) {
      const requests = googleConnectionSelection([{
        id: "legacy-workspace", slug: "google", display_name: "Google Workspace",
        connection_backend: "native", enabled: false, allowed_operations: [app.operation],
      }], app);
      await assert.rejects(connect(app.name, { connectionId: "legacy-workspace" }), /Stop before consent/);
      assert.equal(requests[0].pathname, "/v1/connector-broker/google/session");
      assert.equal(requests[0].searchParams.get("connection_id"), "legacy-workspace");
    }
  });

  test(`fresh ${app.name} Connect retains an existing account on its exact route`, async () => {
    for (const backend of ["native", "nango", "pipedream"]) {
      const requests = googleConnectionSelection([{
        id: "existing-google-app", slug: app.provider, display_name: app.name,
        connection_backend: backend, enabled: false,
      }], app);
      await assert.rejects(flow.connectTool(app.name), /Stop before consent/);
      assert.equal(requests[0].pathname, `/v1/connector-broker/${app.provider}/session`);
      assert.equal(requests[0].searchParams.get("connection_id"), "existing-google-app");
    }
  });
}

test("the selected Sheets route survives conflicting marketplace aliases and stale Meta state", async () => {
  const requests = googleConnectionSelection([]);
  flow.mergeMarketplaceApps([{
    provider: "unrelated-ads", display_name: "A shared ads connector", connectable: true,
    aliases: ["Google Sheets"], connection_backend: "managed_mcp",
  }]);
  const state = new Map([["aura_same_tab_authorization", JSON.stringify({ provider: account.slug, startedAt: Date.now() })]]);
  window.sessionStorage = { removeItem: (key) => state.delete(key) };
  await assert.rejects(flow.connectTool("Google Sheets", { provider: "google-sheets" }), /Stop before consent/);
  assert.equal(requests[0].pathname, "/v1/connector-broker/google-sheets/session");
  assert.equal(state.size, 0);
  assert.equal(window.popups.length, 0);
});

test("Google broker sessions reject another provider before consent or account reuse", async () => {
  for (const session of [
    { backend: "native", provider: account.slug, authorization_url: "https://pipeboard.co/oauth/authorize" },
    { backend: "pipedream", provider: "google-sheets", app: "facebook_ads" },
    { backend: "pipedream", provider: "google-sheets", app: "google_ads", already_connected: true, connection_id: "wrong-account" },
  ]) {
    setup();
    globalThis.fetch = async () => Response.json(session);
    await assert.rejects(flow.authorizeConnectorBroker("google-sheets"), /different app/);
  }
});

test("Google Ads starts with managed Google sign-in and no customer-number input", async () => {
  const requests = googleConnectionSelection([], { name: "Google Ads", provider: "google-ads" });
  await assert.rejects(flow.connectTool("Google Ads", { provider: "google-ads" }), /Stop before consent/);
  assert.equal(requests[0].pathname, "/v1/connector-broker/google-ads/session");
  assert.equal(requests[0].search, "");
  assert.equal(window.popups.length, 0);
});

test("matching Google broker identities remain valid for managed and legacy accounts", async () => {
  for (const provider of ["google-sheets", "google-docs", "google-ads", "google-analytics"]) {
    for (const backend of ["native", "nango", "pipedream"]) {
      setup();
      const session = { backend, provider, app: provider.replaceAll("-", "_") };
      globalThis.fetch = async () => Response.json(session);
      assert.deepEqual(await flow.createConnectorBrokerSession(provider), session);
    }
  }
});

test("connect and reconnect retries do not access an earlier provider window's document", () => {
  for (const reconnecting of [false, true]) {
    globalThis.window = popupBrowser();
    const earlier = flow.reserveAuthorizationWindow("google", reconnecting);
    earlier.location.assign("https://connect.example.invalid/google");
    assert.throws(() => earlier.document, { name: "SecurityError" });

    const retry = flow.reserveAuthorizationWindow("google", reconnecting);
    assert.notEqual(retry, earlier);
    const preparation = new URL(window.openedUrls.at(-1), window.location.origin);
    assert.equal(preparation.origin, window.location.origin);
    assert.ok(preparation.pathname.startsWith("/aura-workflow-demo/"));
    assert.equal(earlier.closed, false);
  }
});

test("preparing authorization never needs access to the popup's document", () => {
  globalThis.window = popupBrowser({ forbidDocument: true });
  for (const reconnecting of [false, true]) {
    const popup = flow.reserveAuthorizationWindow("google", reconnecting);
    assert.equal(popup.closed, false);
    assert.throws(() => popup.document, { name: "SecurityError" });
  }
});

test("a blocked authorization popup still gives actionable guidance", () => {
  globalThis.window = { open: () => null };
  assert.throws(() => flow.reserveAuthorizationWindow("google"), /Allow pop-ups for AURA/);
});

test("a managed retry verifies Google access without reading the cross-origin popup", async () => {
  const { saved } = setup();
  globalThis.window = popupBrowser();
  const earlier = flow.reserveAuthorizationWindow("google");
  earlier.location.assign("https://connect.example.invalid/previous");
  const retry = flow.reserveAuthorizationWindow("google");
  retry.location.href = "https://connect.example.invalid/previous";
  const requests = [];
  const google = { id: "google-connection", slug: "google", enabled: true };
  globalThis.fetch = async (url, options) => {
    const { pathname } = new URL(url);
    requests.push(pathname);
    assert.equal(options.headers["X-Workspace-Id"], "test-workspace");
    assert.equal(options.headers.Authorization, "Bearer test-user-token");
    if (pathname === "/v1/managed-connectors/google/sync") {
      return Response.json({ connected: true, tool_id: google.id });
    }
    if (pathname === `/v1/connections/${google.id}/test`) {
      return Response.json({ status: "verified", verification: { ok: true } });
    }
    if (pathname === "/v1/tools") return Response.json([google]);
    throw new Error(`Unexpected request: ${pathname}`);
  };

  const result = await flow.authorizeManagedConnector("google", 1000, retry, {
    connect_link: "https://connect.example.invalid/current",
  });
  assert.equal(result.connected, true);
  assert.equal(result.tool.id, google.id);
  assert.deepEqual(requests, ["/v1/managed-connectors/google/sync", `/v1/connections/${google.id}/test`, "/v1/tools"]);
  assert.equal(retry.closed, true);
  assert.equal(earlier.closed, false);
  assert.equal(saved.get("aura_active_python_run_id"), "saved-run");
});

test("returning to an approved Salesforce grant finishes without reopening sign-in", async () => {
  setup();
  globalThis.window = popupBrowser();
  const tool = { id: "saved-crm", slug: "salesforce", enabled: true };
  const seen = [];
  globalThis.fetch = async (url) => {
    const { pathname, searchParams } = new URL(url);
    seen.push(pathname);
    if (pathname.endsWith("/salesforce/session")) return Response.json({
      backend: "nango", mode: "reuse", already_connected: true, external_connection_id: "my-grant",
    });
    if (pathname.endsWith("/salesforce/sync")) {
      assert.equal(searchParams.get("external_connection_id"), "my-grant");
      return Response.json({ connected: true, tool_id: tool.id });
    }
    if (pathname === "/v1/tools") return Response.json([tool]);
    throw new Error(`Unexpected request: ${pathname}`);
  };
  const result = await flow.authorizeConnectorBroker("salesforce");
  assert.equal(result.tool.id, tool.id);
  assert.equal(result.connected, true);
  assert.equal(window.popups.length, 0);
  assert.deepEqual(seen, ["/v1/connector-broker/salesforce/session", "/v1/managed-connectors/salesforce/sync", "/v1/tools"]);
});

test("closing Salesforce after approval keeps verification running", async (t) => {
  setup();
  globalThis.window = popupBrowser();
  const popup = flow.reserveAuthorizationWindow("salesforce");
  let time = Date.now();
  t.mock.method(Date, "now", () => time);
  let polls = 0;
  const tool = { id: "saved-crm", slug: "salesforce" };
  globalThis.fetch = async (url) => {
    const { pathname } = new URL(url);
    if (pathname.endsWith("/salesforce/sync")) {
      popup.close();
      time += 6500;
      if (++polls <= 3) return Response.json({ connected: false, status: "verification_pending" });
      return Response.json({ connected: true, tool_id: tool.id });
    }
    if (pathname.endsWith("/test")) return Response.json({ status: "verified", verification: { ok: true } });
    if (pathname === "/v1/tools") return Response.json([tool]);
    throw new Error(`Unexpected request: ${pathname}`);
  };
  const result = await flow.authorizeManagedConnector("salesforce", 60000, popup, {
    connect_link: "https://connect.example.invalid/salesforce",
  });
  assert.equal(result.connected, true);
  assert.equal(polls, 4);
});

test("native authorization navigates a cross-origin popup and waits for the provider callback", async () => {
  setup();
  globalThis.window = popupBrowser();
  const popup = window.open("about:blank", "_blank");
  popup.location.href = "https://accounts.example.invalid/previous";
  let callbackSent = false;
  window.setTimeout = (callback) => {
    window.listeners.get("message")({ source: popup, origin: window.location.origin,
      data: { source: "aura-oauth", provider: "google", status: "success" } });
    window.listeners.get("message")({ source: {}, origin: window.location.origin,
      data: { source: "aura-oauth", provider: "installation", status: "error" } });
    callbackSent = true;
    callback();
  };
  const google = { id: "google-native", slug: "google", enabled: true, updated_at: "new" };
  globalThis.fetch = async (url) => {
    assert.equal(new URL(url).pathname, "/v1/tools");
    return Response.json(callbackSent ? [google] : []);
  };
  const authorization_url = "https://accounts.example.invalid/current";
  const result = await flow.authorizeOAuth("google", 1000, popup, { authorization_url });
  assert.equal(result.connected, true);
  assert.equal(callbackSent, true);
  assert.equal(window.destinations.at(-1), authorization_url);
  assert.equal(popup.closed, true);
  assert.equal(window.listeners.size, 0);
});

test("the connection reconnect endpoint can navigate a cross-origin popup", async () => {
  setup();
  globalThis.window = popupBrowser();
  const popup = window.open("about:blank", "_blank");
  popup.location.href = "https://accounts.example.invalid/previous";
  const google = { id: "google-native", slug: "google", enabled: true, updated_at: "old" };
  const authorization_url = "https://accounts.example.invalid/current";
  globalThis.fetch = async (url) => {
    const { pathname } = new URL(url);
    if (pathname === `/v1/connections/${google.id}/reconnect`) {
      return Response.json({ authorization_url, previous_updated_at: "old" });
    }
    if (pathname === "/v1/tools") return Response.json([{ ...google, updated_at: "new" }]);
    throw new Error(`Unexpected request: ${pathname}`);
  };
  const result = await flow.reconnectPythonConnection(google, 1000, popup);
  assert.equal(result.connected, true);
  assert.equal(window.destinations.at(-1), authorization_url);
  assert.equal(popup.closed, true);
});

test("cancelling managed consent releases a hung sync and ignores its late success", async () => {
  const { saved } = setup();
  globalThis.window = popupBrowser();
  const controller = new AbortController();
  const progress = [], requests = [];
  let finishSync, syncSignal, markStarted;
  const started = new Promise((resolve) => { markStarted = resolve; });
  globalThis.fetch = (url, options) => {
    requests.push(new URL(url).pathname);
    syncSignal = options.signal;
    markStarted();
    // Deliberately ignore abort, like a response already queued by the browser.
    return new Promise((resolve) => { finishSync = resolve; });
  };
  const pending = flow.authorizeManagedConnector("google", 1000, null,
    { connect_link: "https://connect.example.invalid/google", tool_connection_id: "google-account" },
    { signal: controller.signal, onProgress: (value) => progress.push(value) });
  await started;
  assert.equal(progress.at(-1).phase, "waiting");
  progress.at(-1).focus();
  assert.equal(window.popups[0].focusCount, 1);
  controller.abort(new Error("Connection cancelled. Your plan is unchanged."));
  await assert.rejects(pending, /Connection cancelled/);
  assert.equal(window.popups[0].closed, true);
  assert.equal(syncSignal.aborted, true);
  finishSync(Response.json({ connected: true, tool_id: "google-account" }));
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(requests, ["/v1/managed-connectors/google/sync"]);
  assert.equal(progress.length, 1, "no verification or success after cancellation");
  assert.equal(saved.get("aura_active_python_run_id"), "saved-run");
});

test("the managed consent deadline closes the popup even when sync never returns", async () => {
  setup();
  globalThis.window = popupBrowser();
  let syncSignal;
  globalThis.fetch = (_url, options) => { syncSignal = options.signal; return new Promise(() => {}); };
  await assert.rejects(flow.authorizeManagedConnector("google", 30, null,
    { connect_link: "https://connect.example.invalid/google" }), /Sign-in timed out/);
  assert.equal(syncSignal.aborted, true);
  assert.equal(window.popups[0].closed, true);
});

test("managed consent stops after repeated service failures instead of hiding them for ten minutes", async () => {
  setup();
  globalThis.window = popupBrowser();
  const progress = [];
  let attempts = 0;
  globalThis.fetch = async () => {
    attempts += 1;
    return Response.json({ detail: "Connection check is unavailable" }, { status: 503 });
  };
  await assert.rejects(flow.authorizeManagedConnector("google", 1000, null,
    { connect_link: "https://connect.example.invalid/google" },
    { onProgress: (value) => progress.push(value.phase) }), /Connection check is unavailable/);
  assert.equal(attempts, 3);
  assert.deepEqual(progress, ["waiting", "retrying", "retrying"]);
  assert.equal(window.popups[0].closed, true);
});

test("cancelling native consent removes its callback listener while a read is stalled", async () => {
  setup();
  globalThis.window = popupBrowser();
  const controller = new AbortController();
  globalThis.fetch = () => new Promise(() => {});
  const pending = flow.authorizeOAuth("google", 1000, null,
    { authorization_url: "https://accounts.example.invalid/google" }, { signal: controller.signal });
  assert.equal(window.listeners.has("message"), true);
  controller.abort(new Error("Connection cancelled"));
  await assert.rejects(pending, /Connection cancelled/);
  assert.equal(window.listeners.size, 0);
  assert.equal(window.popups[0].closed, true);
});

test("Connect can time out during account discovery and closes its synchronously reserved window", async () => {
  googleConnectionSelection([]);
  globalThis.fetch = () => new Promise(() => {});
  const pending = flow.connectTool("Google Sheets", { provider: "google", timeoutMs: 30 });
  assert.equal(window.popups.length, 1);
  await assert.rejects(pending, /Sign-in timed out/);
  assert.equal(window.popups[0].closed, true);
});

test("a request deadline still applies with an external abort signal and aborts the fetch", async () => {
  setup();
  const controller = new AbortController();
  let requestSignal;
  globalThis.fetch = (_url, options) => { requestSignal = options.signal; return new Promise(() => {}); };
  await assert.rejects(flow.auraRequest("/v1/tools", { signal: controller.signal, timeoutMs: 30 }), /took too long/);
  assert.equal(requestSignal.aborted, true);
  assert.equal(controller.signal.aborted, false);
});

test("request deadlines include a stalled token lookup and prevent a late network request", async () => {
  setup();
  let finishToken, requests = 0;
  flow.setAuraTokenProvider(() => new Promise((resolve) => { finishToken = resolve; }));
  globalThis.fetch = async () => { requests += 1; return Response.json([]); };
  try {
    await assert.rejects(flow.auraRequest("/v1/tools", { timeoutMs: 30 }), /took too long/);
    finishToken("late-token");
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(requests, 0);
  } finally { flow.setAuraTokenProvider(async () => "test-user-token"); }
});

test("desktop tools use the shared computer authorization without key fields or OAuth popups", async () => {
  setup();
  const dom = new JSDOM("<!doctype html><body></body>");
  Object.defineProperty(dom.window.navigator, "platform", { value: "Win32" });
  const original = { document: globalThis.document, FormData: globalThis.FormData };
  globalThis.document = dom.window.document;
  globalThis.FormData = dom.window.FormData;
  dom.window.HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  const app = { name: "PlanSwift", display_name: "PlanSwift", provider: "planswift", canonical_provider: "planswift",
    connectable: true, connection_backend: "desktop_estimating", availability: "available" };
  const tool = { id: "desktop-connection", slug: "planswift", display_name: "PlanSwift",
    connection_backend: "desktop_estimating", kind: "api_key", enabled: true,
    status: "verified", verification: { ok: true }, allowed_operations: ["planswift.job.read"] };
  flow.mergeMarketplaceApps([app]);
  let connected = false, submissions = 0, finishStatus;
  globalThis.fetch = async (url, options) => {
    const route = new URL(url).pathname;
    if (route === "/v1/managed-connectors/status") return Response.json({ marketplace: [app] });
    if (route === "/v1/tools") return Response.json(connected ? [tool] : []);
    if (route === "/v1/connector-broker/apps") return Response.json({ apps: [app] });
    if (route === "/v1/connector-broker/planswift/session") return Response.json({ backend: "desktop_estimating", provider: "planswift", pairing_supported: true, independent_pairing_supported: true, connection_id: connected ? tool.id : null });
    if (route === "/v1/desktop-estimating/pairings") {
      assert.equal(options.headers.Authorization, "Bearer test-user-token");
      assert.deepEqual(JSON.parse(options.body), { provider: "planswift" });
      submissions += 1;
      return Response.json({ pairing_id: "pair", code: "temporary-code", provider: "planswift" });
    }
    if (route === "/v1/desktop-estimating/pairings/pair") return new Promise((resolve) => {
      finishStatus = () => {
        connected = true;
        resolve(Response.json({ status: "verified", connections: [
          { id: tool.id, provider: "planswift" },
        ] }));
      };
    });
    if (route === "/v1/connections/desktop-connection/test") return Response.json({ status: "verified", verification: { ok: true } });
    throw new Error(`Unexpected desktop request: ${route}`);
  };
  async function authorizeComputer(pending) {
    for (let i = 0; i < 100 && !document.querySelector("[data-start]"); i++) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.ok(document.querySelector("[data-start]"));
    assert.equal(document.querySelector("input[type=file]"), null, "Connect opens installed-app setup directly");
    document.querySelector("[data-start]").click();
    for (let i = 0; i < 100 && !finishStatus; i++) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.ok(document.querySelector("dialog"));
    assert.equal(document.querySelector("input"), null);
    assert.match(document.querySelector("a[download]").href, /\/aura-workflow-demo\/downloads\/AURA-Desktop.exe$/);
    finishStatus(); finishStatus = null;
    assert.equal((await pending).connected, true);
  }
  try {
    await authorizeComputer(flow.connectTool("PlanSwift", { provider: "planswift" }));
    await authorizeComputer(flow.reconnectTool("PlanSwift", tool.id));
    assert.equal(submissions, 2);
    assert.equal(flow.getAllConnections().PlanSwift, true);
  } finally {
    globalThis.document = original.document;
    globalThis.FormData = original.FormData;
    dom.window.close();
  }
});

test("PlanSwift export validates before attachment and never contacts desktop pairing", async () => {
  setup();
  const dom = new JSDOM("<!doctype html><body></body>", { url: "https://aura.test" });
  const originalDocument = globalThis.document;
  globalThis.document = dom.window.document;
  dom.window.HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  flow.mergeMarketplaceApps([{ provider: "planswift", display_name: "PlanSwift", connectable: true,
    connection_backend: "desktop_estimating", availability: "available" }]);
  const requests = [];
  globalThis.fetch = async (url, options) => {
    const route = new URL(url).pathname; requests.push(route);
    assert.equal(route, "/v1/document-imports/preview");
    const uploaded = JSON.parse(options.body);
    assert.equal(uploaded.name, "test-takeoff.csv");
    assert.match(Buffer.from(uploaded.file_url.split(",")[1], "base64").toString(), /Wall,12.750,m2/);
    return Response.json({ row_count: 2, sheets: [{ name: "Takeoff", row_count: 2 }], warnings: [] });
  };
  const controller = new AbortController();
  const before = flow.getAllConnections();
  const wait = async (predicate) => {
    for (let i = 0; i < 100 && !predicate(); i++) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.ok(predicate());
  };
  const pending = flow.connectTool("PlanSwift", { provider: "planswift", inputMode: "upload", signal: controller.signal });
  try {
    await wait(() => document.querySelector("[data-import]"));
    assert.equal(document.querySelector("[data-import]").disabled, true);
    assert.equal(requests.length, 0, "opening the import screen needs no helper session");
    const input = document.querySelector("input[type=file]");
    Object.defineProperty(input, "files", { value: [new dom.window.File(["Item,Quantity,Unit\nWall,12.750,m2\n"], "test-takeoff.csv", { type: "text/csv" })] });
    input.dispatchEvent(new dom.window.Event("change"));
    await wait(() => !document.querySelector("[data-import]").disabled);
    assert.match(document.querySelector("[data-status]").textContent, /2 rows/);
    assert.equal(flow.getAttachedDocuments().some(doc => doc.name === "test-takeoff.csv"), false);
    document.querySelector("[data-import]").click();
    const result = await pending;
    assert.equal(result.connected, false);
    assert.equal(result.inputAttached, true);
    assert.equal(result.document.source_app, "planswift");
    assert.equal(flow.getAttachedDocuments().find(doc => doc.name === "test-takeoff.csv").source_kind, "export");
    assert.deepEqual(flow.getAllConnections(), before, "import never grants native access");
    assert.deepEqual(requests, ["/v1/document-imports/preview"]);
  } finally {
    controller.abort(); await pending.catch(() => {});
    flow.getAttachedDocuments().filter(doc => doc.name === "test-takeoff.csv").forEach(doc => flow.removeDocument(doc.file_url, doc.name));
    globalThis.document = originalDocument; dom.window.close();
  }
});

test("failed takeoff validation keeps import disabled and cancellation prevents late attachment", async () => {
  const dom = new JSDOM("<!doctype html><body></body>");
  const originalDocument = globalThis.document;
  globalThis.document = dom.window.document;
  dom.window.HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  let finish;
  const controller = new AbortController();
  const pending = flow.takeoffImportDialog(() => new Promise((resolve) => { finish = resolve; }), controller.signal);
  const rejected = assert.rejects(pending, /cancelled/);
  try {
    const input = document.querySelector("input[type=file]");
    Object.defineProperty(input, "files", { value: [new dom.window.File(["Item,Qty\nWall,2"], "cancelled.csv")] });
    input.dispatchEvent(new dom.window.Event("change"));
    for (let i = 0; i < 100 && !finish; i++) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.ok(finish);
    controller.abort(); await rejected;
    finish({ row_count: 2, sheets: [{}], warnings: [] });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(document.querySelector("dialog"), null);
    assert.equal(flow.getAttachedDocuments().some(doc => doc.name === "cancelled.csv"), false);
  } finally { controller.abort(); globalThis.document = originalDocument; dom.window.close(); }
});

test("ordinary Excel uses the cloud broker without preparing a Windows helper", async () => {
  setup();
  flow.mergeMarketplaceApps([
    { provider: "microsoft-excel", display_name: "Microsoft Excel", connectable: true, connection_backend: "pipedream", connection_strategy: "oauth" },
    { provider: "excel-desktop", display_name: "Microsoft Excel (Desktop)", aliases: ["Excel"], connectable: true, connection_backend: "desktop_estimating" },
  ]);
  const requests = [];
  globalThis.fetch = async (url) => {
    const route = new URL(url).pathname; requests.push(route);
    if (route === "/v1/tools") return Response.json([]);
    if (route === "/v1/connector-broker/microsoft-excel/session") return Response.json({ detail: "Test stops at Microsoft consent" }, { status: 409 });
    throw new Error(`Unexpected route ${route}`);
  };
  await assert.rejects(flow.connectTool("Excel"), /Microsoft consent/);
  assert.ok(requests.includes("/v1/connector-broker/microsoft-excel/session"));
  assert.ok(!requests.some(route => /desktop|planswift/.test(route)));
});

test("first sign-in waits for certification without opening another login or changing workspace", async () => {
  setup();
  globalThis.window = popupBrowser();
  let requests = 0;
  globalThis.fetch = async (url) => {
    assert.equal(new URL(url).pathname, "/v1/connector-broker/linear/session");
    if (++requests === 1) return Response.json({ detail: {
      code: "connector_certification_in_progress", message: "Preparing",
    } }, { status: 409 });
    return Response.json({ detail: { code: "connector_setup_required", message: "Service unavailable" } }, { status: 503 });
  };
  await assert.rejects(flow.authorizeConnectorBroker("linear"), /Service unavailable/);
  assert.equal(requests, 2);
  assert.equal(window.popups.length, 0);
});

test("a workspace change during preparation stops the first connection", async () => {
  const { saved } = setup();
  globalThis.window = popupBrowser();
  globalThis.fetch = async () => {
    saved.set("aura_python_workspace_id", "another-workspace");
    return Response.json({ backend: "nango", connect_link: "https://connect.example.invalid" });
  };
  await assert.rejects(flow.authorizeConnectorBroker("jira"), /Workspace changed/);
  assert.equal(window.popups.length, 0);
});

test("pending verification after a new managed login survives a closed window for any app", async (t) => {
  setup();
  globalThis.window = popupBrowser();
  const popup = flow.reserveAuthorizationWindow("slack");
  let time = Date.now();
  t.mock.method(Date, "now", () => time);
  let polls = 0;
  const tool = { id: "saved-chat", slug: "slack" };
  globalThis.fetch = async (url) => {
    const { pathname } = new URL(url);
    if (pathname.endsWith("/slack/sync")) {
      popup.close();
      time += 6500;
      if (++polls <= 3) return Response.json({ connected: false, status: "verification_pending" });
      return Response.json({ connected: true, tool_id: tool.id });
    }
    if (pathname.endsWith("/test")) return Response.json({ status: "verified", verification: { ok: true } });
    if (pathname === "/v1/tools") return Response.json([tool]);
    throw new Error("Unexpected request");
  };
  const result = await flow.authorizeManagedConnector("slack", 60000, popup, {
    connect_link: "https://connect.example.invalid/slack",
  });
  assert.equal(result.connected, true);
  assert.equal(polls, 4);
});

test("Slides creation requests the exact write connector even with a read-only account", async () => {
  const requests = googleConnectionSelection([
    { id: "reader", slug: "google-slides-composio", display_name: "Google Slides",
      enabled: true, allowed_operations: ["slides.presentation.get"] },
  ], { name: "Google Slides", provider: "google-slides" });
  await assert.rejects(flow.connectTool("Google Slides", {
    provider: "google-slides", requiredPermissions: ["google-slides.create-presentation", "google-slides.get-presentation"],
  }), /Stop before consent/);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].pathname, "/v1/connector-broker/google-slides/session");
  assert.equal(requests[0].searchParams.get("marketplace_backend"), "pipedream");
  assert.equal(requests[0].searchParams.get("marketplace_selection"), "true");
  assert.equal(requests[0].searchParams.has("connection_id"), false);
});

test("Slides creation rejects read-only redirects and mismatched OAuth apps before consent", async () => {
  for (const session of [
    { backend: "composio", provider: "google-slides-composio" },
    { backend: "pipedream", provider: "google-slides", app: "google_drive" },
    { backend: "nango", provider: "google-slides" },
  ]) {
    setup();
    globalThis.fetch = async () => Response.json(session);
    await assert.rejects(flow.createConnectorBrokerSession("google-slides", null, {
      marketplaceSelection: true, marketplaceBackend: "pipedream",
    }), /different app/);
  }
});

test("a dedicated Docs draft cannot reopen read-only or unrelated Google consent", async () => {
  const requests = googleConnectionSelection([
    { id: "existing", slug: "google-docs-composio", display_name: "Google Docs", enabled: true },
  ], { name: "Google Docs", provider: "google-docs" });
  await assert.rejects(flow.connectTool("Google Docs", {
    provider: "google-docs", requiredPermissions: ["google-docs.get-document"],
  }), /Stop before consent/);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].pathname, "/v1/connector-broker/google-docs/session");
  assert.equal(requests[0].searchParams.get("marketplace_backend"), "pipedream");
  assert.equal(requests[0].searchParams.get("marketplace_selection"), "true");
  assert.equal(requests[0].searchParams.has("connection_id"), false);
  globalThis.fetch = async () => Response.json({ backend: "composio", provider: "google-docs-composio" });
  await assert.rejects(flow.createConnectorBrokerSession("google-docs", null,
    { marketplaceSelection: true, marketplaceBackend: "pipedream" }), /different app/);
});
