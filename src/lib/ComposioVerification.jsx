import { useState, useRef } from "react";
import { useAuth } from "@/lib/AuthContext";
import { auraRequest } from "@/lib/auraApi";

import { isComposioCallbackProvider, notifyComposioFailure } from "@/lib/composioCallback.mjs";

export default function ComposioVerification({ sessionUri }) {
  const { workspace, workspaces, chooseWorkspace, isLoadingWorkspace } = useAuth();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const submitted = useRef(false);

  function returnToAura(provider, status) {
    const url = new URL(import.meta.env.BASE_URL, window.location.origin);
    url.searchParams.set("oauth_provider", provider);
    url.searchParams.set("oauth_status", status);
    if (status === "success") url.searchParams.set("tool_connected", provider);
    else url.searchParams.set("oauth_message", "Google access could not be verified. Start again in the original workspace.");
    window.location.replace(url.href);
  }

  async function complete() {
    if (submitted.current || !workspace?.workspace_id) return;
    submitted.current = true;
    setBusy(true);
    try {
      const result = await auraRequest("/v1/composio/google/complete", {
        method: "POST", workspaceId: workspace.workspace_id, timeoutMs: 90000,
        body: JSON.stringify({ session_uri: sessionUri }),
      });
      if (result.status !== "success" || !isComposioCallbackProvider(result.provider)) throw new Error();
      returnToAura(result.provider, "success");
    } catch {
      // Completion can consume the one-time session even if AURA fails afterward.
      // Never retry it automatically or expose credential/provider error payloads.
      setFailed(true);
      setBusy(false);
      notifyComposioFailure(window);
    }
  }

  return (
    <main className="min-h-screen bg-[#080d1b] text-white grid place-items-center p-6">
      <section className="w-full max-w-md space-y-5 rounded-2xl border border-white/15 bg-[#111827] p-7">
        <h1 className="text-2xl font-semibold">Confirm your Google connection</h1>
        <p className="text-sm text-slate-300">Complete the sign-in only in the AURA workspace where you started it. Your previous connection will be kept if verification fails.</p>
        {workspaces.length > 1 && !failed && (
          <label className="block text-sm">AURA workspace
            <select className="mt-2 w-full rounded-lg bg-slate-800 p-2" value={workspace?.workspace_id || ""} disabled={busy || isLoadingWorkspace} onChange={(e) => {
              const next = workspaces.find((item) => item.workspace_id === e.target.value);
              if (next) chooseWorkspace(next);
            }}>
              <option value="" disabled>Choose workspace</option>
              {workspaces.map((item) => <option key={item.workspace_id} value={item.workspace_id}>{item.name || "AURA workspace"}</option>)}
            </select>
          </label>
        )}
        {workspaces.length <= 1 && <p className="text-sm text-slate-300">Workspace: {workspace?.name || "Loading…"}</p>}
        {failed && <p role="alert" className="text-sm text-amber-300">Verification did not complete. Return to AURA and start the connection again.</p>}
        <div className="flex flex-wrap gap-2">
          {!failed && <button type="button" disabled={busy || isLoadingWorkspace || !workspace?.workspace_id} onClick={complete} className="rounded-lg bg-violet-600 px-4 py-2 font-medium disabled:opacity-50">{busy ? "Verifying…" : "Confirm connection"}</button>}
          <button type="button" disabled={busy} onClick={() => returnToAura("installation", "error")} className="rounded-lg bg-white/10 px-4 py-2 text-sm disabled:opacity-50">{failed ? "Return to AURA" : "Cancel"}</button>
        </div>
      </section>
    </main>
  );
}
