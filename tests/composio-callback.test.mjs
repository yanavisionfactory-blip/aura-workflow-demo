import { test } from "node:test";
import assert from "node:assert/strict";
import { takeComposioSession, isComposioCallbackProvider, notifyComposioFailure } from "../src/lib/composioCallback.mjs";

function browser(url) {
  const changes = [];
  return { location: { href: url }, history: { state: { saved: true },
    replaceState: (...args) => changes.push(args) }, changes };
}
test("removes single-use session from location, preserves unrelated navigation", () => {
  const b = browser("https://aura.example/app/?session_uri=opaque%3A123&x=1#tab");
  assert.equal(takeComposioSession(b), "opaque:123");
  assert.deepEqual(b.changes, [[{ saved: true }, "", "/app/?x=1#tab"]]);
});
test("rejects duplicate or malformed session values while removing them", () => {
  for (const value of ["session_uri=one&session_uri=two", "session_uri=", "session_uri=a%0Ab"]) {
    const b = browser("https://aura.example/app/?" + value);
    assert.equal(takeComposioSession(b), null);
    assert.equal(b.changes[0][2], "/app/");
  }
});
test("normal AURA navigation is untouched", () => {
  const b = browser("https://aura.example/app/?connect=meta-ads");
  assert.equal(takeComposioSession(b), null);
  assert.equal(b.changes.length, 0);
});

import { readFileSync } from "node:fs";
test("callback accepts every exact Google provider registered by the backend", () => {
  const python = readFileSync(new URL("../backend/app/composio_google.py", import.meta.url), "utf8").split("def auth_config_id")[0];
  const providers = [...python.matchAll(/"([a-z0-9-]+-composio)"/g)].map((match) => match[1]);
  assert.ok(providers.includes("gmail-composio"));
  assert.ok(providers.includes("youtube-analytics-composio"));
  for (const provider of providers) assert.equal(isComposioCallbackProvider(provider), true, provider);
  for (const provider of ["gmail", "google", "unknown-composio", "google-composio/other", null, {}]) assert.equal(isComposioCallbackProvider(provider), false);
});

test("failed Google callback immediately releases the same-origin marketplace waiter", () => {
  const messages = [];
  const b = { location: { origin: "https://aura.example" }, opener: { closed: false, postMessage: (...args) => messages.push(args) } };
  assert.equal(notifyComposioFailure(b), true);
  assert.equal(messages.length, 1);
  assert.equal(messages[0][1], "https://aura.example");
  assert.deepEqual(Object.keys(messages[0][0]).sort(), ["message", "provider", "source", "status"]);
  assert.equal(messages[0][0].source, "aura-oauth");
  assert.equal(messages[0][0].provider, "installation");
  assert.equal(messages[0][0].status, "error");
});
test("failed callback is safe without a usable opener", () => {
  const location = { origin: "https://aura.example" };
  assert.equal(notifyComposioFailure({ location }), false);
  assert.equal(notifyComposioFailure({ location, opener: { closed: true } }), false);
  assert.equal(notifyComposioFailure({ location, opener: { closed: false, postMessage() { throw new Error("isolated"); } } }), false);
});
test("marketplace can cancel a pending authorization and re-enable connector buttons", () => {
  const panel = readFileSync(new URL("../src/components/aura/ConnectionsPill.jsx", import.meta.url), "utf8");
  const callback = readFileSync(new URL("../src/lib/ComposioVerification.jsx", import.meta.url), "utf8");
  assert.match(panel, /signal: controller.signal/);
  assert.match(panel, /connectAbortRef.current\?\.controller.abort\(/);
  assert.match(panel, /finishMarketplaceAttempt\(connectAbortRef, attempt\)/);
  assert.doesNotMatch(panel, /disabled=\{Boolean\(connecting\)/);
  assert.match(panel, /Continue sign-in/);
  assert.match(callback, /notifyComposioFailure\(window\)/);
});

import { beginMarketplaceAttempt, finishMarketplaceAttempt } from "../src/lib/marketplaceConnectionAttempt.mjs";
test("switching from Sheets to Docs cancels the former attempt without disabling the new one", () => {
  const ref = { current: null };
  const sheets = beginMarketplaceAttempt(ref, "google-sheets-composio");
  assert.equal(beginMarketplaceAttempt(ref, sheets.key), null);
  assert.equal(sheets.controller.signal.aborted, false);
  const docs = beginMarketplaceAttempt(ref, "google-docs-composio");
  assert.equal(sheets.controller.signal.aborted, true);
  assert.equal(docs.controller.signal.aborted, false);
  assert.equal(finishMarketplaceAttempt(ref, sheets), false);
  assert.equal(ref.current, docs);
  assert.equal(finishMarketplaceAttempt(ref, docs), true);
  assert.equal(ref.current, null);
});
test("switching authentication does not accept an old popup's messages", () => {
  const api = readFileSync(new URL("../src/lib/auraApi.js", import.meta.url), "utf8");
  assert.match(api, /event.source !== popup \|\| event.origin !== window.location.origin/);
});

 test("generic app callback accepts only the bounded server route namespace", () => {
  assert.equal(isComposioCallbackProvider("composio-app-slack"), true);
  for (const provider of ["composio-app-", "composio-app-slack/other", "composio-app-../gmail", "composio-app-" + "a".repeat(101)]) assert.equal(isComposioCallbackProvider(provider), false);
});
