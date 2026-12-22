import test from "node:test";
import assert from "node:assert/strict";
import { catalogEntryFor, checkMarketplaceApp, replaceToolCatalog } from "../src/lib/toolCatalog.js";

const tool = { name: "Accelo", provider: "accelo" };
const pending = { provider: "accelo", display_name: "Accelo", connectable: false, certification_status: "queued" };
const ready = { ...pending, certification_status: "released", connectable: true };
const active = () => true;
const wait = async () => {};

test("directory checks promote an app only after broker verification", async () => {
  replaceToolCatalog({ marketplace: [pending] });
  let calls = 0;
  const message = await checkMarketplaceApp(tool, async name => {
    assert.equal(name, tool.name);
    assert.equal(catalogEntryFor(name), null);
    return { apps: [++calls === 2 ? ready : pending] };
  }, active, wait);
  assert.match(message, /Select Connect/);
  assert.equal(catalogEntryFor(tool.name).provider, tool.provider);
});

test("setup failures and cancelled searches cannot grant a route", async () => {
  replaceToolCatalog({ marketplace: [pending] });
  const result = await checkMarketplaceApp(tool, async () => ({
    apps: [{ ...pending, certification_status: "setup_required" }]
  }), active, wait);
  assert.match(result, /administrator/);
  let live = true;
  await checkMarketplaceApp(tool, async () => {
    live = false;
    return { apps: [ready] };
  }, () => live, wait);
  assert.equal(catalogEntryFor(tool.name), null);
});
