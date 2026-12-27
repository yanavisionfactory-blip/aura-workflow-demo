// One active marketplace consent per panel. A new app supersedes the previous
// one without allowing an older async result to overwrite the current UI.
export function beginMarketplaceAttempt(ref, key) {
  const previous = ref.current;
  if (previous?.key === key) return null;
  const attempt = { key, controller: new AbortController() };
  ref.current = attempt;
  previous?.controller.abort(new Error("Switched to another app. Existing connections were kept."));
  return attempt;
}
export function finishMarketplaceAttempt(ref, attempt) {
  if (ref.current !== attempt) return false;
  ref.current = null;
  return true;
}
