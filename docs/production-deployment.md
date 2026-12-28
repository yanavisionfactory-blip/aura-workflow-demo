# Production deployment

For Render, follow [the Render migration runbook](render-migration.md). GitHub
Pages reads the repository variable `AURA_API_URL` at build time, with the current
Railway URL as its fallback. Set that variable only after the replacement API,
worker, restored database and connected accounts have passed verification.

## Railway API and worker

The **Deploy AURA backend release** workflow requires a tested main-branch
`release_sha` and deploys the canary, worker, then API. If a previous attempt
timed out while its canary was still building, pass that deployment's UUID as
`resume_canary_deployment_id`. The runner checks that the ID belongs to the
canary service and requires its live readiness response to match both the
requested SHA and canary mode before proceeding.

Explicit Railway deployment pauses are retried every 60 seconds within a
two-hour recovery window. Other upload failures stop immediately to avoid
creating duplicate deployments after an ambiguous response. Build waits share
the same recovery deadline, and failed deployments or incorrect readiness stop
the release. The runner is preserved before checking out the requested release,
so a previously tested commit can be deployed with the current recovery logic.

Configure the same environment on the API and Celery worker services:

```env
ENVIRONMENT=production
PUBLIC_URL=https://<api-domain>
OAUTH_CALLBACK_OVERRIDES={}
FRONTEND_URL=https://yanavisionfactory-blip.github.io
DATABASE_URL=<Railway PostgreSQL URL using postgresql+psycopg://>
REDIS_URL=<Railway Redis URL>
OPENAI_API_KEY=<secret>
OPENAI_MODEL=gpt-5.4-mini
CREDENTIAL_ENCRYPTION_KEY=<current Fernet key>
CREDENTIAL_ENCRYPTION_PREVIOUS_KEYS=<retired Fernet keys, comma-separated>
SESSION_SIGNING_KEY=<at least 32 random characters>
CLERK_JWT_KEY=<Clerk PEM public key>
CLERK_ISSUER=<Clerk issuer URL>
CLERK_AUTHORIZED_PARTIES=https://yanavisionfactory-blip.github.io
ALLOW_LEGACY_WORKSPACE_TOKENS=false
NANGO_API_KEY=<Nango environment API key>
PIPEDREAM_CLIENT_ID=<Pipedream OAuth client ID>
PIPEDREAM_CLIENT_SECRET=<Pipedream OAuth client secret>
PIPEDREAM_PROJECT_ID=<Pipedream Connect project ID>
PIPEDREAM_ENVIRONMENT=production
CONNECTOR_ENGINEER_SIGNING_KEY=<at least 32 random characters>
```

With `NANGO_API_KEY` present, AURA discovers existing Nango integrations and provisions a
neutral provider-named integration the first time an app is needed. A static integration map is
not required. `NANGO_INTEGRATION_MAP` remains an optional JSON override only for migrations or
non-standard integration IDs. The key needs integration list/create, provider list, connect-session,
connection read/list/delete, and credential-read access; Nango's default full-access environment key
is the simplest initial configuration.

Set `NANGO_AUTO_PROVISION_INTEGRATIONS=false` only when an operator intentionally wants discovery
without provisioning. When Nango is not configured, AURA's existing native OAuth adapters remain
available.

The managed connector preference is Composio, then Nango, then Pipedream. Existing
accounts stay pinned to their authorization backend; specialist native and MCP routes
remain available. The initial Composio rollout covers only the existing Google Workspace
and Google Ads operation contracts. Set `COMPOSIO_NEW_CONNECTIONS_ENABLED=true` only after
verifying the intended project key, auth configurations and fresh OAuth consent in an
isolated environment. The catalog validates the auth configuration using a read-only
project API request before offering a new connection. Other toolkits require a certified
execution contract and must not be exposed solely because they exist in a vendor catalog.

Pipedream Connect supplies the long tail using a managed account flow and a certified action,
MCP tool, or allowlisted Proxy operation.
The browser receives only an origin-bound, short-lived Connect token and an opaque AURA user
reference. Pipedream client credentials, provider credentials, raw endpoints, and action transport
metadata remain server-side. Do not put any `PIPEDREAM_*` secret in GitHub Pages, build arguments,
or a variable prefixed with `VITE_`.

At first use, AURA imports Pipedream's data-only action contracts, validates their JSON schemas and
permission annotations in isolation, signs the resulting versioned capability pack, and caches it.
Subsequent connections reuse the signed pack. Account connection performs only an ownership,
health, identity, and scope probe; it does not execute a customer action canary. OAuth providers
show their consent screen; API-key and service-account providers show Pipedream's managed secure
credential form. AURA receives only the opaque account reference. Apps without a complete managed
auth and certified execution route remain **Coming soon** or **Request app**.

Native OAuth providers declare their callback route in the provider registry. The public AURA API
does not accept arbitrary provider API keys, custom OAuth client secrets, or raw connector
credentials. Those legacy submission routes are intentionally absent.
If an existing provider application has a different registered callback, set one deployment
override instead of changing code:

```env
OAUTH_CALLBACK_OVERRIDES={"jira":"https://<api-domain>/v1/oauth/jira/callback"}
```

Each override must be an absolute callback URL with no query string or fragment. Production
readiness fails when the registry contains an invalid or non-HTTPS callback. Keys are native
provider slugs only.

Add each provider's client ID and secret to both services. Never add provider secrets to GitHub Pages, source control, build arguments, or variables prefixed with `VITE_`.

Set the API start command to the Dockerfile default. Set the worker command to:

```bash
celery -A app.worker.celery worker --loglevel=INFO
```

Use a modest worker concurrency for the Railway service size, for example `--concurrency=4`, rather than Celery's CPU-derived default.

The API's elected recovery loop dispatches persisted workflow schedules, due process stages, and
interrupted-run recovery by default, so schedules and autonomous processes do not depend on an open
browser or a separate service. If
`RECOVERY_SCHEDULER_ENABLED=false` on every API replica, run one separate scheduler service:

```bash
celery -A app.worker.celery beat --loglevel=INFO
```

Only one beat service should run. Multiple workers remain safe: due schedules, process cases, and
stale runs are claimed with database row locks, and generated steps retain stable idempotency keys.

## GitHub Pages

Create the repository Actions secret `CLERK_PUBLISHABLE_KEY`. The public Clerk publishable key is the only authentication value compiled into the browser. The API address is configured by `VITE_AURA_API_URL`.

## Encryption-key rotation

1. Generate a new Fernet key and move the old `CREDENTIAL_ENCRYPTION_KEY` into `CREDENTIAL_ENCRYPTION_PREVIOUS_KEYS`.
2. Deploy the API and worker with the new keyring.
3. As a workspace administrator, call `POST /v1/security/rotate-credentials` once for every workspace.
4. Confirm the audit event `credentials.encryption_rotated` and successful connector tests.
5. Remove retired keys only after every workspace reports zero rotated connections on a second pass.

## Automated release evidence

`GET /health` confirms the process is alive. `GET /ready` additionally checks PostgreSQL, Redis, a responding Celery execution worker, the recovery scheduler, Clerk, OpenAI, credential encryption, authorized browser origins, and that legacy workspace tokens are disabled.

Run the smoke test after each deployment:

```bash
bash scripts/smoke-production.sh https://<api-domain>
```

Use the Python control plane CI report for tenant isolation and PostgreSQL row-level security results. The test suite runs in an isolated environment. Record any gaps in live organization coverage separately. A passing readiness probe only establishes service health.

## Shopify client credentials

In AURA's app marketplace, choose **Shopify (Client Credentials)** for a Shopify
Dev Dashboard app installed on a store in the same Shopify organization. Enter
the store's `myshopify.com` subdomain, client ID and client secret in the protected
connection form. AURA exchanges the credentials with Shopify, verifies the exact
store identity and reads the app's granted scopes before saving the connection.
Credentials are encrypted with the existing CredentialVault; neither credentials
nor temporary tokens appear in workflow arguments, receipts or audit payloads.

This route exposes store identity and, when `read_content` or
`read_online_store_pages` (or their write equivalents) is granted, paginated page
reads. Its executable operations are read-only. It does not stage or publish CMS
drafts. Tokens are minted server-side for each invocation so their 24-hour expiry
does not require users to copy a new token. Existing OAuth and broker connections
retain their own routes.

## Platform usage

Set `PLATFORM_USAGE_ADMIN_IDS` on the API service to the comma-separated Clerk
user IDs of the operators authorized to read cross-workspace usage. An empty
setting disables access. After the deployment, an authorized operator can open
**Account → Platform usage** in AURA. Workspace roles do not grant this access.

The period filter applies to distinct Clerk sessions observed in visible,
signed-in workspaces and runs created during the period. Session coverage begins
with deployment. Refreshes, token refreshes and workspace switches reuse the
same session. Display names come from the signed-in profile, while the Clerk
user ID identifies each account. Run statuses and enabled, verified connections
reflect their current state. Historical attribution uses recorded creation and
connection events. Runs and connections without a recorded user remain in the
platform totals.
