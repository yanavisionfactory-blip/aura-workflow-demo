import PlatformUsage from "@/pages/PlatformUsage";
import RunSupport from "@/pages/RunSupport";
import FrameioBrowserBridge from "@/lib/FrameioBrowserBridge";
import { useEffect, useState } from "react";
import { useAuth as useClerkAuth, SignIn, SignUp } from "@clerk/react";
import { QueryClientProvider } from "@tanstack/react-query";
import { BrowserRouter as Router, Navigate, Route, Routes } from "react-router-dom";

import { Toaster } from "@/components/ui/toaster";
import { AuthProvider, useAuth } from "@/lib/AuthContext";
import ComposioVerification from "@/lib/ComposioVerification";
import { takeComposioSession } from "@/lib/composioCallback.mjs";
import PageNotFound from "@/lib/PageNotFound";
import { queryClientInstance } from "@/lib/query-client";
import Demo from "@/pages/Demo";
import DeliveryResults from "@/pages/DeliveryResults";
import CollectResults from "@/pages/CollectResults";
import SavedRunResults from "@/pages/SavedRunResults";
import SavedWorkflow from "@/pages/SavedWorkflow";
import SeoAuditDemo from "@/pages/SeoAuditDemo";
import SimulatedCMSTool from "@/pages/SimulatedCMSTool";
import MarketingToolsWorkflow from "@/pages/MarketingToolsWorkflow";

const composioSession = typeof window !== "undefined" ? takeComposioSession(window) : null;

function UpdateNotice() {
  const [available, setAvailable] = useState(false);

  useEffect(() => {
    const build = import.meta.env.VITE_AURA_BUILD_SHA;
    if (!build) return undefined;
    let mounted = true;
    const check = async () => {
      try {
        const response = await fetch(`${import.meta.env.BASE_URL}version.txt?at=${Date.now()}`, {
          cache: "no-store",
        });
        if (!response.ok) return;
        const published = (await response.text()).trim();
        if (mounted && published && published !== build) setAvailable(true);
      } catch {
        // A temporary network failure must not interrupt the active workflow.
      }
    };
    const onVisible = () => { if (document.visibilityState === "visible") void check(); };
    void check();
    const timer = window.setInterval(check, 30_000);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      mounted = false;
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, []);

  if (!available) return null;
  return (
    <div role="status" className="fixed left-1/2 top-4 z-[110] flex w-[min(92vw,34rem)] -translate-x-1/2 items-center justify-between gap-4 rounded-xl border border-violet-300/30 bg-[#111827] px-4 py-3 text-sm text-white shadow-2xl">
      <span>AURA has an update. Refresh to use the latest workflow fixes.</span>
      <button type="button" onClick={() => window.location.reload()} className="shrink-0 rounded-lg bg-violet-500 px-3 py-1.5 font-medium">Refresh</button>
    </div>
  );
}

function AuthLanding() {
  const [mode, setMode] = useState("sign-in");
  const productUrl = `${window.location.origin}${window.location.pathname}${window.location.search}`;

  return (
    <main className="min-h-screen bg-[#080d1b] text-white grid place-items-center p-6">
      <section className="w-full max-w-md">
        <div className="mb-6 text-center">
          <p className="text-xs uppercase tracking-[0.35em] text-violet-300">AURA</p>
          <h1 className="mt-3 text-3xl font-semibold">Automate work across every tool</h1>
          <p className="mt-2 text-sm text-slate-400">Sign in to your secure workspace.</p>
          {window.location.origin === "https://yanavisionfactory-blip.github.io" && (
            <a href={import.meta.env.BASE_URL + "chatgpt-demo.html"} className="mx-auto mt-4 block w-fit rounded-full border border-violet-400/30 bg-violet-500/10 px-4 py-2 text-center text-sm font-medium text-violet-200 hover:bg-violet-500/20">
              Test ChatGPT · Sandbox →
            </a>
          )}
        </div>
        <div className="mb-4 flex justify-center gap-2">
          <button type="button" onClick={() => setMode("sign-in")} className="rounded-lg bg-white/10 px-3 py-2 text-sm">Sign in</button>
          <button type="button" onClick={() => setMode("sign-up")} className="rounded-lg bg-violet-500 px-3 py-2 text-sm">Create account</button>
        </div>
        {mode === "sign-in" ? (
          <SignIn routing="hash" fallbackRedirectUrl={productUrl} />
        ) : (
          <SignUp routing="hash" fallbackRedirectUrl={productUrl} />
        )}
        <nav aria-label="About and legal" className="mt-6 flex flex-wrap justify-center gap-x-5 gap-y-2 text-xs text-slate-400">
          <a className="underline underline-offset-4 hover:text-white" href={`${import.meta.env.BASE_URL}about.html`}>About AURA</a>
          <a className="underline underline-offset-4 hover:text-white" href={`${import.meta.env.BASE_URL}privacy.html`}>Privacy Policy</a>
          <a className="underline underline-offset-4 hover:text-white" href={`${import.meta.env.BASE_URL}terms.html`}>Terms of Service</a>
        </nav>
      </section>
    </main>
  );
}

function ProductRoutes() {
  const { workspaceError, reconnectWorkspace } = useAuth();

  return (
    <>
      <FrameioBrowserBridge />
      <Routes>
        <Route path="/" element={<Demo />} />
        <Route path="/admin/usage" element={<PlatformUsage />} />
        <Route path="/workflows/:workflowId" element={<SavedWorkflow />} />
        <Route path="/frameio/assistant" element={<Navigate to="/" replace />} />
        <Route path="/results" element={<DeliveryResults />} />
        <Route path="/marketing-tools" element={<MarketingToolsWorkflow />} />
        <Route path="/results/collect" element={<CollectResults />} />
        <Route path="/results/:deliveryId" element={<DeliveryResults />} />
        <Route path="/runs/:runId" element={<SavedRunResults />} />
        <Route path="/runs/:runId/recover" element={<SavedRunResults recovery />} />
        <Route path="/runs/:runId/tools/:toolSlug" element={<SimulatedCMSTool />} />
        <Route path="/runs/:runId/demo/seo-audit" element={<SeoAuditDemo />} />
        <Route path="*" element={<PageNotFound />} />
      </Routes>
      {workspaceError && (
        <div role="alert" className="fixed bottom-4 left-1/2 z-[100] flex -translate-x-1/2 items-center gap-3 rounded-xl border border-amber-300/20 bg-[#111827]/95 px-4 py-3 text-sm text-slate-200 shadow-2xl backdrop-blur">
          <span>AURA is reconnecting your workspace. The demo remains available.</span>
          <button type="button" onClick={reconnectWorkspace} className="rounded-lg bg-violet-500 px-3 py-1.5 text-xs font-medium text-white">Retry now</button>
        </div>
      )}
    </>
  );
}

function AccountRoutes() {
  const { isLoaded, isSignedIn } = useClerkAuth();
  if (!isLoaded) return (
    <main className="min-h-screen bg-[#080d1b] text-white grid place-items-center p-6">
      <section className="max-w-md space-y-3 text-center" role="status">
        <h1 className="text-xl font-semibold">{composioSession ? "Finishing Google sign-in" : "Opening AURA"}</h1>
        <p className="text-sm text-slate-300">Waiting for your secure workspace session.</p>
        <a className="text-sm text-violet-300 underline" href={import.meta.env.BASE_URL}>Return to AURA and start again</a>
      </section>
    </main>
  );
  if (!isSignedIn) return <AuthLanding />;
  return <AuthProvider>{composioSession ? <ComposioVerification sessionUri={composioSession} /> : <ProductRoutes />}</AuthProvider>;
}

export default function App() {
  return (
    <QueryClientProvider client={queryClientInstance}>
      <Router basename={import.meta.env.BASE_URL}>
        <Routes>
          <Route path="/support/runs/:grantId" element={<RunSupport />} />
          <Route path="*" element={<AccountRoutes />} />
        </Routes>
      </Router>
      <UpdateNotice />
      <Toaster />
    </QueryClientProvider>
  );
}
