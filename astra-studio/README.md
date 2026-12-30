# AURA · Astra Execution Studio

Standalone Railway pilot derived from the original Base44 AURA prototype.

## Run
Node 22+, no npm dependencies. `npm start` starts the app on PORT (3000 by default). `npm test` covers anonymous/demo isolation, Google OIDC state/PKCE and signed identity tokens, logout and account isolation, and a multi-tool workflow with Nango-first routing, Pipedream fallback, and an approval-gated mock external write.

## Deployment
- `ASTRA_DATA_DIR=/data`: persistent Railway volume, single replica.
- `ASTRA_SESSION_SECRET`: server-only signing secret; do not rotate during normal operation.
- `ASTRA_PUBLIC_ORIGIN`: exact public HTTPS origin.
- `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`: web OAuth client. Register the exact authorized redirect URI `<ASTRA_PUBLIC_ORIGIN>/api/auth/google/callback` in Google Cloud Console. Sign-in uses only openid, email and profile; external tool authorization is separate.
- `ASTRA_ALLOW_PUBLIC_SIGNIN=true` allows verified Google identities. Alternatively set `ASTRA_ALLOWED_EMAILS`. Legacy access-code sessions are invalidated; the old code endpoint returns 410.
- `OPENAI_API_KEY`, `OPENAI_MODEL`.
- `ASTRA_MODEL_CALLS_PER_USER_DAY` (50), `ASTRA_MODEL_CALLS_GLOBAL_DAY` (300), five live workflow plans/hour per identity.
- `NANGO_API_KEY`: Nango environment key with sessions, integration and connection listing, and proxy scopes. Each integration must be configured in Nango.
- `PIPEDREAM_CLIENT_ID`, `PIPEDREAM_CLIENT_SECRET`, `PIPEDREAM_PROJECT_ID`, `PIPEDREAM_ENVIRONMENT`: Pipedream Connect credentials.

## Workflow and connectivity
Google identity authenticates the user. Nango and Pipedream authorizations are separate and do not depend on OpenAI availability. Marketplace defaults to Pipedream authorization for dynamically registered apps; Nango is offered when configured. The user can authorize both and choose a particular account. New Nango integrations must be configured by the provider administrator (for example Gmail uses `google-mail`).

Astra builds a plan from supported operations and the user's connected tool availability. Plan approval opens Monitor, reads and analysis execute sequentially, and earlier results are passed into later steps. Only external writes produce an editable action preview, requiring exact payload approval before execution. Default account selection prefers Nango when a unique Nango connection exists, otherwise a unique Pipedream connection; explicit provider/account selections are respected. Uncertain writes are not retried automatically.

The read-only workspace readiness example verifies Gmail and GitHub profiles and produces a combined Astra summary; it does not read Gmail messages or send mail. The old single-email QA endpoint is retired. Existing historical QA reports remain accessible.

Action adapters support Gmail profile/read/send, GitHub profile/repository metadata, HubSpot deals, Google Drive file metadata, Slack channels/post, Google Calendar read/create, and Google Sheets append. The dynamic Pipedream registry exposes compatible actions beyond these built-in Nango/proxy adapters. A connection alone does not guarantee every component can run.

This is a single-instance public pilot, not an enterprise-scale tenant platform. Further work includes a durable job queue, edge rate limiting, retention/encryption, provider disconnect UI, operational monitoring and expanded actions.

## Dynamic Pipedream marketplace and Astra actions

Visitors can search and paginate the complete Pipedream Connect app registry directly, without an actions-only filter; anonymous uncached searches have a bounded shared rate limit. Sign-in is required for account authorization and action inspection. Category filters are server-side, and common search aliases are normalized. The catalog is cached briefly; it does not depend on OpenAI credits. The action inspector fetches public registry actions and shows whether review is needed. The plan builder discovers relevant apps and compatible actions for the prompt, including explicitly requested unconnected apps; it uses only verified, run-scoped operation definitions. New dynamic actions use Pipedream, while built-in Nango adapters remain available. No custom OAuth setup is necessary for apps with Pipedream managed authorization; key-based apps may require their own API key.

For each dynamic step, Astra generates typed parameters using the prompt and bounded earlier provider results. Missing read parameters pause in Monitor. Where available, remote resource options are obtained for the user's pinned account. Unclassified or mutating actions are always prepared as an editable Preview, never executed during planning. The server validates exact fields, inserts the selected owned account ID, pins the registry action version, invokes Pipedream actions/run, and checks for provider errors. A successful response and bounded result are retained for downstream steps. Credentials and reserved fields are not accepted from the model or user payload. No automatic retry of uncertain writes.

The compatible public registry subset covers single-account actions with supported typed inputs; generic code/HTTP actions, multi-account components, and components needing live schema reloads are intentionally excluded until dedicated handling exists. Read-only classification requires an affirmative registry hint and a read-like action name; uncertain classification requires approval. Discovery is bounded to five relevant apps and a shortlist of actions per app; this is a prompt-to-workflow pilot, not an unrestricted autonomous agent. Production Pipedream environment/account migrations and external-user plan eligibility must be verified before scaling.

Tests simulate catalog search/pagination, action discovery, a Notion read and Linear write, structured result propagation, edit-and-approve, invalid action/account/credential rejection, and single execution. They do not prove live third-party execution.

### Authorization reliability

The marketplace distinguishes OAuth, API keys, no-auth integrations and unavailable fallback entries. It uses the provider's exact registered slug and app-scoped, fifteen-minute Connect tokens with Pipedream-managed OAuth (no AURA Google sign-in client substitution). The hosted Pipedream flow returns to AURA via fixed-origin success/error redirects, and the UI checks the authenticated user's provider-scoped account list before showing success. Nango remains a separate authorization path when configured, with polling and a manual check. Browser session state preserves outstanding connection intent and plan drafts across redirects. No OpenAI call is made to authorize an app.

A catalog listing is not a promise of authorization or executable actions. Third-party account/admin policies, app-specific credentials, OAuth scope requirements, provider outages, and Pipedream production plan entitlement can block a connection. Google sign-in audience/publishing status is separate from provider-managed OAuth. Before public launch, verify both with a brand-new non-admin external account. Never bypass an unverified-app warning.

### Full catalog coverage audit

On the deployed service, a read-only background scan walks all Pipedream app pages, plus separate action and trigger registry filters. It compares unique slugs with the provider's reported totals, classifies authorization metadata, records only the presence (not the value) of OAuth client metadata, counts setup fields without retaining any credential definitions, and checks every valid slug against the same indexed search used by Marketplace. The complete directory snapshot is cached on the persistent volume and refreshed after 24 hours. Failed/incomplete scans are marked honestly; server-side provider search remains available before an index exists. The signed-in report at /catalog-audit includes an authenticated CSV export and per-app filtering. It does not create accounts or authorize or execute anything and cannot certify OAuth approval, external account permissions, or Astra action compatibility. 

## Execution Engine V2 — pilot reliability

- All registered dynamic read-only actions use a common recovery engine, including
  Composio, Nango and Pipedream. Explicit schema hints are required for reads;
  unclassified actions still require human approval.
- Bounded retries reuse the exact validated request for transient failures.
  Invalid or missing resources get one reformulation, with same-app read-only
  resource lookup where suitable. Identical rejected parameters are not replayed.
  A 401 may recheck the original account once; AURA never grants new permissions
  or silently switches accounts. A user may explicitly rebind a blocked step.
- Each read dispatch and successful result is checkpointed on the persistent
  volume. Restart recovery scans previously running workflows without a browser.
  Read data and approval intent hashes remain server-side.
- Writes use a persisted approval intent tied to the operation, account,
  exact payload and step. The dispatch checkpoint is persisted before sending.
  An interrupted/dispatched write is **uncertain**, never automatically replayed.
  Stale queued approvals require fresh approval after 15 minutes.
- Fair, bounded in-process worker queue: default four concurrent workflows,
  at most one active workflow per workspace. Set `ASTRA_WORKER_CONCURRENCY`
  between 1 and 12. Current volume ownership requires one Railway replica.
- Logs report only sanitized failure categories and connector route; never
  include raw provider errors, tokens, account IDs or documents.

Run `npm test` for the integration regression and V2 fault matrix. The matrix
executes the actual application server with isolated connector and model fixtures:
invalid input, 429, 503, exact account binding, corrected read, private output,
approval gate, lost write response, and restart at the dispatch checkpoint.

**Launch gate**: a passing fault matrix is not evidence that every third-party
app accepts every action. Verify real OAuth and read-only actions for the pilot
accounts, record unverified app capabilities, run a controlled load test, and
monitor recovery/blocked/uncertain rates. For multi-replica scale, migrate the
volume-backed checkpoint queue to transactional shared PostgreSQL storage,
use durable job leases and idempotency receipts, and validate restart/scale-out
before increasing replica count. Never claim a successful external mutation
based solely on the model's text.


### Artifact-first review
- Direct actions open a normal editable review screen; structured connector schemas render nested form fields instead of raw JSON. Transport-only metadata is supplied on the server. Save Draft validates and persists edits without dispatching an action; approval validates the exact edited values again. Completed steps display their safe summaries.
- For the existing Canva REST-backed connection, create-design only creates a blank canvas. Presentation requests use a registered binary-design-import workflow. The review edits the actual slide text and the server encodes the approved draft as a PPTX with editable text elements, then calls the exact connected Canva import operation once and polls the returned job until Canva confirms a design. Import scopes and design availability still apply. A pending old blank-design preview can be repaired without rerunning completed steps; excerpts from the completed analysis are used, not the invalid JSON. Layout is a close local preview, not a screenshot of Canva's final import.
- Do not replay an uncertain import. The artifact is displayed only after confirmation, with a safe Canva edit link if returned. Tests use a provider fixture and inspect exact generated slide content; production OAuth import must be authorized separately by the user.

### Universal workflow review
- The shared review contract derives the visible action type and typed input schema from the registered operation, independently of connector provider or model wording. It covers communications, events, tables, documents, records, files, campaign/transaction settings, and destructive changes; generic actions use named typed fields. Nested lists, objects, alternatives, enumerations, nullable values, and scoped option suggestions are rendered as editable controls. API descriptions and known server-managed metadata never become customer-facing form instructions.
- The same input editor also handles blocked read steps, with server-side validation before continuing. For direct actions, both Save Draft and Approve reject opaque binary/encoded or unsupported structured inputs, invalid types and unknown fields. Actual provider execution still requires the exact account, current schema and an explicit approval. Unsupported formats need a dedicated artifact adapter; the app does not fabricate a visual preview.
- Monitor includes expandable completed-step results. Confirmed writes expose a safe, clearly labeled record of the exact approved draft, not raw provider logs or unconfirmed results. Privacy-requested workflows omit that approved-content record. Artifact imports retain their specific verified result cards.
- Regression coverage includes 30 representative action types across three connector schemas (90 fixtures), exact nested edits, typed inputs, guardrails, and the existing real-server mocked-provider integration cases. Provider OAuth availability and every external action are not implied by those tests.


### Workflow credit pilot

Signed-in customers receive 50 free workflow credits per UTC day (configurable with `ASTRA_PILOT_DAILY_CREDITS`). A plan is quoted at 2 credits plus 2 per step plus 1 per approval-gated write. The quoted charge is recorded once at plan approval, and automatic recovery is included. No payment or subscription is processed. Workflows approved before migration are not charged retroactively.

The server reserves conservative model-request capacity for the selected plan before entering execution. Active leases protect that capacity from other workflows and planning calls; unused capacity is released at completion. Capacity beyond the estimate is acquired from unreserved capacity when possible, otherwise the workflow uses persisted recovery. Dormant reservations expire after 48 hours, but previously approved workflows never pay a second credit charge.

The founder testing pool uses only the exact verified email configured by `ASTRA_FOUNDER_EMAIL`, a separate daily credit grant (`ASTRA_FOUNDER_DAILY_CREDITS`) and a separate bounded request allowance (`ASTRA_FOUNDER_MODEL_CALLS_DAY`). The existing global daily model-call allowance remains the public pool. These are not equivalent to monetary API credits or a guaranteed provider budget. The single-replica atomic ledger lives on the existing persistent volume; use a transactional shared store before scaling to multiple replicas.

## Studio AI Assistants pilot

In Connections, choose ChatGPT or Claude and copy the Studio MCP address.
Add the URL as a custom connector using OAuth with automatic registration
(DCR). Approve the Studio account shown on the consent screen. In a new
assistant chat, ask it to use studio_status to check the connection. Confirm
the matching card in Connections and test Disconnect. Disconnecting invalidates
both tokens for that assistant only. Remove the connector in the assistant
as well if you want to remove its listing.

The endpoint is ASTRA_PUBLIC_ORIGIN followed by /mcp. Keep that value at
the canonical HTTPS origin. ASTRA_ASSISTANTS_DISABLED=true disables access.
OAuth uses S256 PKCE, provider-specific redirect URLs, a one-use code,
one-hour access tokens and rotating refresh tokens with a 30-day maximum.
One active grant is kept per Studio user and assistant. The single Railway
replica persists only token digests and grant metadata in ASTRA_DATA_DIR.
Pending consent expires in ten minutes and is lost on restart. Use a shared
transactional grant store before scaling to multiple replicas.

The tools expose a workflow count, up to 20 workflow summaries, and private
Composio toolkit names filtered by the server-derived Studio workspace.
No workflow execution, provider credentials, model calls, proxy or write
tools are exposed. This does not transfer subscription usage into the
workflow engine. Test with two distinct Studio accounts before wider rollout.

### Approval-based workflows

Refresh the AURA Studio tools in the assistant after updating the server.
studio_workflows returns a Studio review link for saved plans. Opening a link
never starts a run. The existing plan screen, credit reservation, and individual
action approvals still apply.

studio_prepare_kpi accepts business, product, period (YYYY-MM) and two distinct
competitor domains. It returns a 30-minute review URL. No model or spreadsheet
API is called by the preparation tool. Sign in to the same Studio workspace,
check the proposed fields and connected Sheets account, and approve in Studio.
This fixed template bypasses model planning and Studio AI credits. Only one
new file is created. The server rechecks each entered value against Sheets
and stores the receipt separately. Revisit the same link after a lost response.
Never retry an uncertain creation without checking Sheets first. Pending links
expire on process restart. ASTRA_DISABLE_KPI=true disables new KPI reviews.
