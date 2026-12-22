import assert from "node:assert/strict";
import test from "node:test";
import { replaceToolCatalog, catalogEntryFor, marketplaceConnectionRoute, ensureMarketplaceConnectionRoute, ensurePlanConnectionRoute } from "../src/lib/toolCatalog.js";

const broad = { provider: "google", display_name: "Google Workspace", connection_backend: "native", connectable: true };
const gmail = { provider: "gmail", display_name: "Gmail", connection_backend: "pipedream", connectable: true };
const nango = { ...gmail, connection_backend: "nango" };

test("a stale marketplace Gmail card resolves to the freshly certified exact route", async () => {
  replaceToolCatalog({ marketplace: [broad] });
  const staleCard = catalogEntryFor("Gmail");
  assert.equal(staleCard.provider, "google");
  assert.equal(marketplaceConnectionRoute("Gmail"), null);
  const chosen = await ensureMarketplaceConnectionRoute("Gmail", async () => ({ apps: [gmail] }));
  assert.equal(chosen.route.provider, "gmail");
  assert.equal(chosen.route.connectionBackend, "pipedream");
  assert.equal(staleCard.provider, "google"); // click can have captured an older render
  assert.equal(marketplaceConnectionRoute("Gmail").route.provider, "gmail");
});

test("the same-app primary wins, and a plan's exact route remains pinned", async () => {
  replaceToolCatalog({ marketplace: [broad, gmail, nango] });
  assert.equal(marketplaceConnectionRoute("Gmail").route.connectionBackend, "nango");
  replaceToolCatalog({ marketplace: [nango, gmail, broad] });
  assert.equal(marketplaceConnectionRoute("Gmail").route.connectionBackend, "nango");
  const exact = await ensurePlanConnectionRoute("Gmail", "not-gmail", async () => ({apps: [gmail]}));
  assert.equal(exact.routes.some(r => r.provider === "not-gmail" && r.connectable), false);
});

test("a narrow Google app never substitutes a broader Workspace grant", async () => {
  replaceToolCatalog({ marketplace: [broad] });
  assert.equal(await ensureMarketplaceConnectionRoute("Gmail", async () => ({apps: [broad]})), null);
  assert.equal(marketplaceConnectionRoute("Google Workspace").route.provider, "google");
  const workspace = { ...broad, provider: "google-composio", canonical_provider: "google", connection_backend: "composio" };
  replaceToolCatalog({ marketplace: [workspace] });
  assert.equal(marketplaceConnectionRoute("Google Workspace").route.provider, "google-composio");
  assert.equal(marketplaceConnectionRoute("Gmail"), null);
});


test("all dedicated Google routes prefer Composio over same-app fallbacks", () => {
  for (const [canonical, name] of [
    ["gmail", "Gmail"], ["google-drive", "Google Drive"],
    ["google-calendar", "Google Calendar"], ["google-docs", "Google Docs"],
    ["google-sheets", "Google Sheets"], ["google-slides", "Google Slides"],
    ["google-analytics", "Google Analytics"], ["google-ads", "Google Ads"],
    ["youtube", "YouTube"], ["google-search-console", "Google Search Console"], ["google-tasks", "Google Tasks"],
  ]) {
    const direct = { provider: canonical + "-composio", display_name: name,
      canonical_provider: canonical, connection_backend: "composio", connectable: true };
    replaceToolCatalog({ marketplace: [broad,
      { provider: canonical, display_name: name, connection_backend: "pipedream", connectable: true },
      { provider: canonical, display_name: name, connection_backend: "nango", connectable: true }, direct] });
    assert.equal(marketplaceConnectionRoute(name).route.provider, direct.provider);
    assert.equal(marketplaceConnectionRoute(name).entry.canonicalProvider, canonical);
    assert.equal(marketplaceConnectionRoute(name).route.connectionBackend, "composio");
  }
});


test("a saved fallback Gmail account does not hide the new Composio Connect action", async () => {
  const { metaConnectionRows } = await import("../src/lib/metaConnectionRoutes.mjs");
  const direct = { provider: "gmail-composio", canonical_provider: "gmail", display_name: "Gmail",
    connection_backend: "composio", connectable: true };
  replaceToolCatalog({ marketplace: [gmail, direct] });
  const rows = metaConnectionRows([catalogEntryFor("Gmail")], [
    { id: "old", slug: "gmail", enabled: true, status: "verified", verification: {ok: true},
      connection_backend: "pipedream" },
  ]);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].provider, "gmail-composio");
  assert.equal(rows[0].isConnected, false);
  assert.equal(rows[1].connectionId, "old");
  assert.equal(rows[1].provider, "gmail");
  assert.equal(rows[1].isConnected, true);
});


test("YouTube Data alias resolves to Composio, not the old Pipedream card", () => {
  const legacy = {provider: "youtube_data", display_name: "YouTube Data", connection_backend: "pipedream", connectable: true};
  const direct = {provider: "youtube-composio", display_name: "YouTube", canonical_provider: "youtube", connection_backend: "composio", connectable: true};
  replaceToolCatalog({marketplace: [legacy, direct]});
  assert.equal(marketplaceConnectionRoute("YouTube Data").route.provider, "youtube-composio");
  assert.equal(marketplaceConnectionRoute("YouTube").route.provider, "youtube-composio");
  assert.equal(marketplaceConnectionRoute("YouTube").entry.routes.some(r => r.provider === "youtube_data"), true);
});
