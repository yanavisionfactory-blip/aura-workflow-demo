// The vendor's one-time session URI is kept only in this page's memory.
export function takeComposioSession(browser) {
  const url = new URL(browser.location.href);
  const values = url.searchParams.getAll("session_uri");
  if (!values.length) return null;
  url.searchParams.delete("session_uri");
  browser.history.replaceState(browser.history.state, "", url.pathname + url.search + url.hash);
  if (values.length !== 1 || !values[0] || values[0].length > 4096 || /\s|[\x00-\x1f\x7f]/.test(values[0])) return null;
  return values[0];
}
