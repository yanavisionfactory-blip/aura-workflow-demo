import assert from "node:assert/strict";
import test from "node:test";
import { replaceToolCatalog, catalogEntryFor } from "../src/lib/toolCatalog.js";

test("verified Composio wins, Nango precedes Pipedream, and stale cards fail closed", () => {
  const common = { display_name: "Google Ads", canonical_provider: "google-ads",
    connectable: true, availability: "available", connection_strategy: "oauth" };
  const composio = { ...common, provider: "google-ads-composio",
    connection_backend: "composio", preferred_connection: true };
  const nango = { ...common, provider: "google-ads", connection_backend: "nango" };
  const pipedream = { ...common, provider: "google_ads", connection_backend: "pipedream",
    preferred_connection: true };
  replaceToolCatalog({ marketplace: [nango, pipedream, composio] });
  assert.equal(catalogEntryFor("Google Ads").connectionBackend, "composio");
  replaceToolCatalog({ marketplace: [pipedream, nango] });
  assert.equal(catalogEntryFor("Google Ads").connectionBackend, "nango");
  replaceToolCatalog({ marketplace: [pipedream] });
  assert.equal(catalogEntryFor("Google Ads").connectionBackend, "pipedream");
  replaceToolCatalog({ marketplace: [{ ...composio, canonical_provider: "google-ads-composio" }, nango] });
  assert.equal(catalogEntryFor("Google Ads").connectionBackend, "nango");
});

test("generic Composio routes win when available without replacing certified fallbacks", () => {
  const common = { display_name: "Slack", canonical_provider: "slack", connectable: true,
    availability: "available", connection_strategy: "oauth" };
  const composio = { ...common, provider: "composio-app-slack", connection_backend: "composio" };
  const nango = { ...common, provider: "slack", connection_backend: "nango" };
  const pipedream = { ...common, provider: "slack-pipedream", connection_backend: "pipedream" };
  replaceToolCatalog({ marketplace: [pipedream, nango, composio] });
  assert.equal(catalogEntryFor("Slack").provider, "composio-app-slack");
  replaceToolCatalog({ marketplace: [pipedream, nango, { ...composio, connectable: false }] });
  assert.equal(catalogEntryFor("Slack").connectionBackend, "nango");
});
