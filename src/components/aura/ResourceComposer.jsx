import { useRef, useState, useEffect } from "react";
import { motion, AnimatePresence } from "framer-motion";
import { Search, Plus, Loader2, Check, Link2, Paperclip, X, Bot } from "lucide-react";
import { checkMarketplaceApp, MARKETPLACE, mergeMarketplaceApps, searchMarketplace } from "@/lib/toolCatalog";
import { getAllConnections, subscribeConnections } from "@/lib/connectionsStore";
import { connectTool } from "@/lib/connectService";
import DocumentUpload from "./DocumentUpload";
import { listAgentConnections, requestManagedConnector, searchConnectorBrokerApps } from "@/lib/auraApi";
import AgentConnectionForm from "./AgentConnectionForm";

function pickerTools(query, connections, directory = []) {
  const results = searchMarketplace(query, Infinity).filter(t => t.source !== "search_request");
  // Keep broker matches even when the query matched a remote alias or keyword
  // absent from the local metadata. Only use normalized catalog permissions.
  const providers = new Set(directory.map(app => app.provider?.toLowerCase()).filter(Boolean));
  const local = new Set(results);
  if (providers.size) {
    for (const tool of MARKETPLACE) {
      if (!local.has(tool) && (providers.has(tool.provider) ||
          tool.routes?.some(route => providers.has(route.provider)))) results.push(tool);
    }
  }
  const names = new Set(results.map(t => t.name.toLowerCase()));
  const connected = Object.keys(connections)
    .filter(name => connections[name] && name.toLowerCase().includes(query) && !names.has(name.toLowerCase()))
    .map(name => ({ name, icon: "✓", desc: "Connected in this workspace", connectable: false }));
  return [...connected, ...results].sort((a, b) =>
    Number(b.name.toLowerCase() === query) - Number(a.name.toLowerCase() === query) ||
    Number(connections[b.name] === true) - Number(connections[a.name] === true) ||
    Number(Boolean(b.connectable)) - Number(Boolean(a.connectable)));
}

export default function ResourceComposer({ open, onClose, onAddTool, onAddAgent, onAddDocument, pinnedTools = [], pinnedDocs = [], onDocumentUploadChange = undefined }) {
  const [tab, setTab] = useState("tools");
  const [query, setQuery] = useState("");
  const [connecting, setConnecting] = useState(null);
  const [connections, setConnections] = useState(getAllConnections);
  const [connectionError, setConnectionError] = useState("");
  const [agents, setAgents] = useState([]);
  const [loadingAgents, setLoadingAgents] = useState(false);
  const [showAgentForm, setShowAgentForm] = useState(false);

  useEffect(() => subscribeConnections(setConnections), []);

  useEffect(() => {
    if (!open) return undefined;
    setConnectionError("");
    setNotice("");
    let active = true;
    const refreshAgents = () => {
      setLoadingAgents(true);
      listAgentConnections()
        .then((items) => {
          if (active) setAgents(items.filter((agent) => agent.enabled && agent.status === "verified"));
        })
        .catch((error) => {
          if (active) setConnectionError(error?.message || "AURA could not load connected agents.");
        })
        .finally(() => {
          if (active) setLoadingAgents(false);
        });
    };
    refreshAgents();
    window.addEventListener("aura:agent-connected", refreshAgents);
    return () => {
      active = false;
      window.removeEventListener("aura:agent-connected", refreshAgents);
    };
  }, [open]);

  const q = query.trim().replace(/\s+/g, " ").toLowerCase();
  const [refresh, setRefresh] = useState(0);
  const [notice, setNotice] = useState("");
  const [discovery, setDiscovery] = useState(null);
  const discover = open && tab === "tools" && (q.length >= 2 || q === "x");
  useEffect(() => {
    if (!discover) return;
    let active = true;
    setDiscovery(null);
    const timer = setTimeout(async () => {
      try {
        const { apps } = await searchConnectorBrokerApps(q, 50);
        if (!active) return;
        mergeMarketplaceApps(apps || []);
        setDiscovery({ query: q, apps: apps || [] });
      } catch {
        if (active) setDiscovery({ query: q, failed: true });
      }
    }, 300);
    return () => { active = false; clearTimeout(timer); };
  }, [discover, q, refresh]);
  const [limit, setLimit] = useState(100);
  const [requested, setRequested] = useState([]);
  const requestSetup = async (name) => {
    setConnecting(name);
    setNotice("");
    setConnectionError("");
    try {
      const reply = await requestManagedConnector(name);
      if (reply.status === "listed" && reply.entry) {
        mergeMarketplaceApps([reply.entry]);
        setNotice(reply.entry.connectable ? `${name} is ready to connect.` :
          `${name} is listed. Sign-in is still being prepared.`);
      } else if (reply.status === "requested") {
        setRequested(prev => [...prev, name]);
        setNotice(`Setup requested for ${name}. You can keep working here.`);
      } else {
        setConnectionError("Setup could not be confirmed. Please try again.");
      }
    } catch (error) {
      setConnectionError(error?.message || "Could not request this connector.");
    } finally {
      setConnecting(null);
    }
  };
  const current = discovery?.query === q ? discovery : null;
  const filtered = pickerTools(q, connections, current?.apps);
  const retry = () => {
    setConnectionError("");
    setNotice("");
    setDiscovery(null);
    setRefresh(n => n + 1);
  };
  const checkId = useRef(0);
  useEffect(() => () => { checkId.current++; }, [open, tab, q]);
  const checkApp = async (tool) => {
    const id = ++checkId.current;
    const active = () => checkId.current === id;
    setConnecting(tool.name);
    setConnectionError("");
    setNotice("");
    try {
      const message = await checkMarketplaceApp(tool, searchConnectorBrokerApps, active,
        ms => new Promise(resolve => window.setTimeout(resolve, ms)));
      if (active()) setNotice(message);
    } catch {
      if (active()) setConnectionError(`Could not check ${tool.name}. Please retry.`);
    } finally {
      setConnecting(null);
    }
  };
  const searching = discover && !current;
  const hasExactMatch = filtered.some(tool => tool.name.toLowerCase() === q ||
    tool.provider === q || tool.aliases?.some(alias => alias.toLowerCase() === q));

  // Keep the click gesture for OAuth. Only select a tool after verified consent.
  const select = async (tool) => {
    const { name } = tool;
    if ((!tool.connectable && connections[name] !== true) || pinnedTools.includes(name)) return;
    setConnectionError("");
    setNotice("");
    if (connections[name] === true) {
      onAddTool(name);
      return;
    }
    const result = await connectOne(tool);
    if (result?.connected) onAddTool(name);
  };

  const connectOne = async (tool, inputMode) => {
    const { name } = tool;
    if (!tool.connectable && inputMode !== "upload") return;
    setConnecting(name);
    setNotice("");
    setConnectionError("");
    try {
      const result = await connectTool(name, { provider: tool.provider, inputMode, marketplaceSelection: true });
      if (result.inputAttached) { onAddDocument?.(result.document); setTab("docs"); }
      return result;
    } catch (error) {
      setConnectionError(`${name} — ${error?.message || "Connection failed. Please try again."}`);
    } finally {
      setConnecting(null);
    }
  };
  return (
    <AnimatePresence>
      {open && (
        <motion.div
          initial={{ opacity: 0, scale: 0.95, y: -4 }}
          animate={{ opacity: 1, scale: 1, y: 0 }}
          exit={{ opacity: 0, scale: 0.95, y: -4 }}
          transition={{ duration: 0.15 }}
          className="absolute bottom-full mb-2 left-0 z-30 max-h-[60vh] overflow-y-auto w-[min(420px,calc(100vw-2rem))] bg-card border border-white/10 rounded-xl shadow-2xl"
        >
          {/* Tabs */}
          <div className="flex items-center gap-1 p-2 border-b border-white/6">
            <button
              onClick={() => setTab("tools")}
              className={`flex items-center gap-1.5 text-[11px] px-2.5 py-1.5 rounded-lg font-medium transition-all ${tab === "tools" ? "bg-primary/15 text-primary" : "text-muted-foreground hover:text-foreground hover:bg-white/5"}`}
            >
              <Link2 className="w-3 h-3" /> Tools
            </button>
            <button
              onClick={() => setTab("docs")}
              className={`flex items-center gap-1.5 text-[11px] px-2.5 py-1.5 rounded-lg font-medium transition-all ${tab === "docs" ? "bg-primary/15 text-primary" : "text-muted-foreground hover:text-foreground hover:bg-white/5"}`}
            >
              <Paperclip className="w-3 h-3" /> Documents
            </button>
            <button
              onClick={() => setTab("agents")}
              className={`flex items-center gap-1.5 text-[11px] px-2.5 py-1.5 rounded-lg font-medium transition-all ${tab === "agents" ? "bg-primary/15 text-primary" : "text-muted-foreground hover:text-foreground hover:bg-white/5"}`}
            >
              <Bot className="w-3 h-3" /> Agents
            </button>
            <button onClick={onClose} className="ml-auto p-1 rounded-lg text-muted-foreground hover:text-foreground hover:bg-white/5">
              <X className="w-3.5 h-3.5" />
            </button>
          </div>

          {tab === "tools" && (
            <div className="p-2">
              <div className="flex items-center gap-2 px-2.5 py-1.5 rounded-lg bg-card/70 border border-white/8 mb-2">
                <Search className="w-3.5 h-3.5 text-muted-foreground/60" />
                <input
                  autoFocus
                  value={query}
                  onChange={(e) => { setQuery(e.target.value); setLimit(100); setConnectionError(""); setNotice(""); }}
                  aria-label="Search all tools" maxLength={160} placeholder="Search all tools..."
                  className="flex-1 bg-transparent outline-none text-[11px] placeholder:text-muted-foreground/40"
                />
              </div>

              {connectionError && <p role="alert" className="px-2 py-2 text-xs text-red-300">{connectionError}</p>}
              {notice && <p role="status" className="px-2 py-2 text-xs text-muted-foreground">{notice}</p>}
              {current?.failed && (
                <div role="status" className="flex items-center justify-between p-2 text-xs">
                  Directory unavailable. Local results are still available.
                  <button type="button" className="text-primary" onClick={retry}>Retry search</button>
                </div>
              )}
              <div key={q} className="max-h-[220px] overflow-y-auto space-y-0.5">
                {filtered.slice(0, limit).map((t) => {
                  const isConnected = connections[t.name] === true;
                  const isPinned = pinnedTools.includes(t.name);
                  const isConnecting = connecting === t.name;
                  return (
                    <div key={t.name} className={`flex items-center gap-2 p-1.5 rounded-lg hover:bg-white/5 transition-colors ${t.provider === "planswift" ? "flex-wrap" : ""}`}>
                      <div className="w-7 h-7 rounded-lg bg-secondary border border-white/8 flex items-center justify-center text-sm shrink-0">
                        {t.icon}
                      </div>
                      <div className="flex-1 min-w-0">
                        <p className="text-[11px] font-medium truncate">{t.name}</p>
                        <p className="text-[10px] text-muted-foreground/70 truncate">{isConnected ? "Connected in this workspace" : t.desc}</p>
                      </div>
                      <div className={`flex items-center gap-1 shrink-0 ${t.provider === "planswift" ? "w-full flex-wrap pl-9" : ""}`}>
                        {t.provider === "planswift" && <button type="button" onClick={() => connectOne(t, "upload")}
                          disabled={Boolean(connecting)} className="order-last rounded-lg border border-white/20 px-3 py-2 text-sm hover:bg-white/5 disabled:opacity-50">Upload file</button>}
                        {!isConnected && !t.connectable ? (
                          t.requestable ? (
                            <button type="button" className="text-xs text-primary" disabled={Boolean(connecting) || requested.includes(t.name)}
                              onClick={() => requestSetup(t.name)}>{requested.includes(t.name) ? "Requested" : "Request setup"}</button>
                          ) : (
                            <button type="button" disabled={Boolean(connecting) || searching}
                              className="text-xs text-primary disabled:opacity-50"
                              onClick={() => checkApp(t)}>{isConnecting ? "Checking…" : "Check availability"}</button>
                          )
                        ) : isPinned ? (
                          <>
                            <span className="flex items-center gap-1 text-[10px] text-emerald-400 pr-0.5">
                              <Check className="w-3 h-3" /> Selected
                            </span>
                            {!isConnected && (
                              <button
                                onClick={() => connectOne(t)}
                                disabled={Boolean(connecting)}
                                className={`flex items-center gap-1 rounded-md text-amber-400 hover:bg-amber-400/10 transition-colors ${t.provider === "planswift" ? "text-sm px-3 py-2" : "text-[10px] px-2 py-1"}`}
                              >
                                {isConnecting ? <Loader2 className="w-3 h-3 animate-spin" /> : <Plus className="w-3 h-3" />}
                                {isConnecting ? "Connecting…" : "Connect"}
                              </button>
                            )}
                          </>
                        ) : (
                          <button
                            onClick={() => select(t)}
                            disabled={Boolean(connecting)}
                            className={`flex items-center gap-1 rounded-md text-primary hover:bg-primary/10 transition-colors shrink-0 ${t.provider === "planswift" ? "text-sm px-3 py-2" : "text-[10px] px-2 py-1"}`}
                          >
                            {isConnecting ? <Loader2 className="w-3 h-3 animate-spin" /> : <Plus className="w-3 h-3" />}
                            {isConnecting ? "Connecting…" : isConnected ? "Select" : "Connect"}
                          </button>
                        )}
                      </div>
                    </div>
                  );
                })}

                {filtered.length > limit && <button type="button" className="p-2 text-xs text-primary" onClick={() => setLimit(n => n + 100)}>Show more tools</button>}
                {!hasExactMatch && discover && !searching && !current?.failed && !current?.apps?.length && (
                  <button type="button" className="p-2 text-xs text-primary" disabled={Boolean(connecting) || requested.includes(query.trim())}
                    onClick={() => requestSetup(query.trim())}>{requested.includes(query.trim()) ? "Requested" : "Request setup for " + query.trim()}</button>
                )}
                {(searching || (!filtered.length && !discover)) && (
                  <p className="text-center text-[10px] text-muted-foreground/60 py-6">{searching ? "Searching directory…" : "No matching tools found"}</p>
                )}
              </div>
            </div>
          )}
          {tab === "docs" && (
            <div className="p-3">
              <DocumentUpload documents={pinnedDocs} onAttach={onAddDocument} onBusyChange={onDocumentUploadChange} compact />

              {pinnedDocs.length > 0 && (
                <div className="mt-2 space-y-0.5">
                  {pinnedDocs.map((d) => (
                    <div key={`${d.name}:${d.file_url}`} className="flex items-center gap-2 p-1.5 rounded-lg bg-white/5">
                      <Paperclip className="w-3 h-3 text-primary shrink-0" />
                      <p className="text-[11px] truncate flex-1">{d.name}</p>
                      <Check className="w-3 h-3 text-emerald-400" />
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          {tab === "agents" && (
            <div className="max-h-[440px] overflow-y-auto p-3">
              {loadingAgents ? (
                <div className="flex items-center justify-center py-8">
                  <Loader2 className="h-5 w-5 animate-spin text-primary" />
                </div>
              ) : showAgentForm || agents.length === 0 ? (
                <AgentConnectionForm
                  onConnected={(agent) => {
                    setAgents((current) => [
                      ...current.filter((item) => item.id !== agent.id),
                      agent,
                    ]);
                    onAddAgent?.(agent.name);
                    setShowAgentForm(false);
                  }}
                />
              ) : (
                <div className="space-y-2">
                  <div className="mb-3">
                    <h3 className="text-sm font-semibold">Connected agents</h3>
                    <p className="mt-1 text-[11px] text-muted-foreground">Select an agent for this workflow, or connect another one.</p>
                  </div>
                  {agents.map((agent) => {
                    const selected = pinnedTools.includes(agent.name);
                    return (
                      <div key={agent.id} className="flex items-center gap-2 rounded-lg border border-white/8 p-2">
                        <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-primary/10">
                          <Bot className="h-4 w-4 text-primary" />
                        </div>
                        <div className="min-w-0 flex-1">
                          <p className="truncate text-[11px] font-medium">{agent.name}</p>
                          <p className="truncate text-[10px] text-muted-foreground">{String(agent.protocol || "agent").toUpperCase()} · {agent.owner}</p>
                        </div>
                        <button
                          type="button"
                          disabled={selected}
                          onClick={() => onAddAgent?.(agent.name)}
                          className="flex items-center gap-1 rounded-md px-2 py-1 text-[10px] text-primary hover:bg-primary/10 disabled:text-emerald-400"
                        >
                          {selected ? <Check className="h-3 w-3" /> : <Plus className="h-3 w-3" />}
                          {selected ? "Selected" : "Select"}
                        </button>
                      </div>
                    );
                  })}
                  <button
                    type="button"
                    onClick={() => setShowAgentForm(true)}
                    className="mt-2 flex w-full items-center justify-center gap-1.5 rounded-lg border border-primary/25 py-2 text-[11px] font-medium text-primary hover:bg-primary/10"
                  >
                    <Plus className="h-3.5 w-3.5" /> Connect another agent
                  </button>
                </div>
              )}
              {connectionError && <p className="mt-2 px-2 py-2 text-[10px] leading-relaxed text-red-300">{connectionError}</p>}
            </div>
          )}

        </motion.div>
      )}
    </AnimatePresence>
  );
}
