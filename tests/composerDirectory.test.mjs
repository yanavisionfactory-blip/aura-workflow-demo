import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { JSDOM } from "jsdom";
import React from "react";
import { createServer } from "vite";

test("composer searches remote aliases, verifies consent and keeps local tools on outages", async (t) => {
  const dom = new JSDOM("<div id='root'></div>", { url: "https://example.test/" });
  const needsNavigator = typeof globalThis.navigator === "undefined";
  if (needsNavigator) globalThis.navigator = dom.window.navigator;
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.SVGElement = dom.window.SVGElement;
  globalThis.HTMLElement = dom.window.HTMLElement;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const { createRoot } = await import("react-dom/client");
  const { Simulate, act } = await import("react-dom/test-utils");
  const { resolve } = await import("node:path");
  const mocks = {
    "@/lib/connectionsStore": `
      export const getAllConnections = () => ({Canva: true});
      export const subscribeConnections = () => () => {};
    `,
    "@/lib/auraApi": `
      export const listAgentConnections = async () => [];
      export const requestManagedConnector = async () => ({status: "requested"});
      export const searchConnectorBrokerApps = async (q, limit) => {
        if (q === "canva") throw new Error("offline");
        if (q !== "issue tracking") return {apps: []};
        return {apps: [{display_name: "Orbit", provider: "orbit-cloud", connectable: true}]};
      };
    `,
    "@/lib/connectService": `
      let attempts = 0;
      export async function connectTool(name, {provider}) {
        if (provider !== "orbit-cloud") throw new Error("wrong provider");
        if (!attempts++) throw new Error("Consent cancelled");
        return {connected: true};
      }
    `,
    "./DocumentUpload": "export default () => null",
    "./AgentConnectionForm": "export default () => null",
    "virtual:mock-motion": `
      export const AnimatePresence = ({children}) => children;
      export const motion = {div: ({children}) => children};
    `,
  };
  const server = await createServer({
    configFile: false, logLevel: "error", server: { middlewareMode: true, hmr: false },
    optimizeDeps: { noDiscovery: true }, esbuild: { jsx: "automatic" },
    plugins: [{
      name: "composer-test",
      enforce: "pre",
      transform(code, id) {
        if (id.endsWith("/ResourceComposer.jsx")) {
          return code.replace('from "framer-motion"', 'from "virtual:mock-motion"');
        }
      },
      resolveId(id) {
        if (id === "@/lib/toolCatalog") return resolve("src/lib/toolCatalog.js");
        if (Object.hasOwn(mocks, id)) return "\0stub:" + id;
      },
      load(id) { if (id.startsWith("\0stub:")) return mocks[id.slice(6)]; },
    }],
  });
  const root = createRoot(document.querySelector("#root"));
  t.after(async () => {
    await act(async () => root.unmount());
    await server.close();
    dom.window.close();
    if (needsNavigator) delete globalThis.navigator;
    delete globalThis.window;
    delete globalThis.document;
    delete globalThis.SVGElement;
    delete globalThis.HTMLElement;
    delete globalThis.IS_REACT_ACT_ENVIRONMENT;
  });
  const { default: Composer } = await server.ssrLoadModule("/src/components/aura/ResourceComposer.jsx");
  const catalog = await server.ssrLoadModule("/src/lib/toolCatalog.js");
  catalog.replaceToolCatalog({ marketplace: [{provider: "other", display_name: "Other", connectable: true}] });
  const added = [];
  await act(async () => root.render(React.createElement(Composer, {
    open: true, onAddTool: name => added.push(name),
  })));
  async function search(query) {
    await act(async () => Simulate.change(document.querySelector("input"), {target: {value: query}}));
    await act(async () => delay(360));
  }
  async function click(label) {
    const button = [...document.querySelectorAll("button")].find(b => b.textContent.trim() === label);
    assert.ok(button && !button.disabled, document.body.textContent);
    await act(async () => button.click());
  }
  await search("canva");
  assert.match(document.body.textContent, /Directory unavailable/);
  await click("Select");
  assert.deepEqual(added, ["Canva"]);
  await search("issue tracking");
  assert.match(document.body.textContent, /Orbit/);
  await click("Connect");
  assert.match(document.body.textContent, /Consent cancelled/);
  assert.deepEqual(added, ["Canva"]);
  await click("Connect");
  assert.deepEqual(added, ["Canva", "Orbit"]);
  await search("Mystery Service");
  await click("Request setup for Mystery Service");
  assert.match(document.body.textContent, /Setup requested/);
  assert.deepEqual(added, ["Canva", "Orbit"]);
});
