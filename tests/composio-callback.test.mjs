import { test } from "node:test";
import assert from "node:assert/strict";
import { takeComposioSession } from "../src/lib/composioCallback.mjs";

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
