import { useState } from "react";
import { KeyRound, Loader2 } from "lucide-react";

function progressLabel(tool, phase) {
  switch (phase) {
    case "importing": return "Uploading PlanSwift file…";
    case "replanning": return "Updating your plan for review…";
    case "waiting": return `Waiting for ${tool} sign-in…`;
    case "retrying": return "Checking access again…";
    case "verifying": return `Verifying ${tool} access…`;
    case "preparing": return `Preparing ${tool} sign-in…`;
    default: return "Checking access…";
  }
}

const secondary = "rounded-md border border-white/15 px-2.5 py-1.5 text-xs hover:bg-white/5 disabled:opacity-50";

export default function PlanConnectionAlert({
  tools,
  connections,
  connectingTool,
  progress,
  onCancel,
  errors = {},
  onConnectAll,
  onUploadFile,
  onRecheck,
  onSkipTool,
  onReplaceTool,
  onSwitchConnection,
  replacements = [],
  userSelectedTools = [],
  connectionEnabled = true,
}) {
  const [replacing, setReplacing] = useState("");
  const [replacement, setReplacement] = useState("");
  const needed = tools.filter((tool) => !userSelectedTools.includes(tool.name) && !connections[tool.key]);
  if (!needed.length) return null;

  const single = needed.length === 1;
  const first = needed[0];
  const reusable = needed.find((tool) => tool.alternativeConnected);
  if (!connectionEnabled && !connectingTool) return null;
  const busy = Boolean(connectingTool);
  const title = !single ? `${needed.length} apps need access`
    : reusable ? `Update your plan to use ${first.name}`
    : first.accessNeeded ? `${first.name} requires additional access`
    : `Connect ${first.name} to continue`;
  const action = reusable ? `Use connected ${reusable.name}` : single && !first.accessNeeded ? "Connect" : "Allow access";

  return (
    <section aria-label="App access" className="mb-4 rounded-xl border border-white/10 bg-card/60 px-4 py-3">
      <div className="flex flex-wrap items-center gap-3">
        {busy ? <Loader2 aria-hidden="true" className="h-4 w-4 animate-spin text-muted-foreground" />
          : <KeyRound aria-hidden="true" className="h-4 w-4 text-primary" />}
        <div role="status" className="min-w-0 flex-1 basis-48 break-words">
          <p className="text-sm font-medium">
            {busy ? progressLabel(connectingTool, progress?.phase) : title}
          </p>
          {connectingTool && progress?.phase === "waiting" && (
            <p className="text-xs text-muted-foreground">
              {progress.focus ? "Approve access in the sign-in window." : "Complete the connection form to continue."}
            </p>
          )}
          {!busy && reusable && <p className="text-xs text-muted-foreground">
            You’ll review the updated plan before it runs.
          </p>}
        </div>
        {!busy && <button type="button" onClick={onConnectAll}
          className="max-w-full break-words rounded-lg bg-primary px-3 py-2 text-sm font-medium text-primary-foreground hover:bg-primary/90">
          {action}
        </button>}
        {connectingTool && progress?.focus && (
          <button type="button" onClick={progress.focus} className={secondary}>Open sign-in window</button>
        )}
        {connectingTool && progress && onCancel && progress.phase !== "replanning" && (
          <button type="button" onClick={onCancel} className={secondary}>Cancel connection</button>
        )}
      </div>
      {!busy && needed.map((tool) => errors[tool.key] && (
        <p key={tool.key} role="alert" className="mt-2 break-words text-xs text-red-300">
          {!single && `${tool.name} — `}{errors[tool.key]}
        </p>
      ))}
      {!busy && (
        <details className="mt-1 text-xs">
          <summary className="w-fit cursor-pointer text-muted-foreground hover:text-foreground">
            {single ? "More options" : "View apps and options"}
          </summary>
          {needed.map((t) => (
            <div key={t.key} className="mt-2 border-t border-white/10 pt-2">
              {!single && <p className="font-medium">{t.name}</p>}
              {t.reason && <p className="break-words text-muted-foreground">{t.reason}</p>}
              <div className="mt-2 flex flex-wrap items-center gap-2">
                {t.provider === "planswift" && onUploadFile && (
                  <button type="button" className={secondary} onClick={() => onUploadFile(t)}>Upload file</button>
                )}
                {t.alternativeProvider && onSwitchConnection && (
                  <button type="button" className={secondary} onClick={() => onSwitchConnection(t)}>
                    {t.alternativeConnected ? `Update plan to use connected ${t.name}` : `Use dedicated ${t.name} connection`}
                  </button>
                )}
                {onRecheck && (
                  <button type="button" className={secondary} onClick={() => onRecheck(t.key)}>Check again</button>
                )}
                {onSkipTool && (
                  <button type="button" className={secondary} onClick={() => onSkipTool(t.name)}>Remove {t.name} from plan</button>
                )}
                {onReplaceTool && replacements.length > 0 && (
                  <button type="button" className={secondary} aria-expanded={replacing === t.key}
                    onClick={() => { setReplacing(replacing === t.key ? "" : t.key); setReplacement(""); }}>
                    Replace tool
                  </button>
                )}
                {replacing === t.key && onReplaceTool && (
                  <>
                    <select aria-label={`Replacement for ${t.name}`} value={replacement}
                      onChange={(event) => setReplacement(event.target.value)}
                      className="max-w-full rounded-md border border-white/15 bg-card px-2 py-1">
                      <option value="">Choose a connected app</option>
                      {replacements.filter((name) => name !== t.name).map((name) => (
                        <option key={name} value={name}>{name}</option>
                      ))}
                    </select>
                    <button type="button" className={secondary} disabled={!replacement}
                      onClick={() => onReplaceTool(t.name, replacement)}>Revise plan</button>
                  </>
                )}
              </div>
            </div>
          ))}
          {(onSkipTool || onReplaceTool || onSwitchConnection) && (
            <p className="mt-2 text-muted-foreground">You’ll review any changes before the plan runs.</p>
          )}
        </details>
      )}
    </section>
  );
}
