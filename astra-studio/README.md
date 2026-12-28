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
Google identity authenticates the user. Nango and Pipedream authorizations are separate and do not depend on OpenAI availability. Marketplace entries show configured Nango integrations; Nango is the default when configured, and Pipedream is available for additional coverage. The user can authorize both and choose a particular account. New Nango integrations must be configured by the provider administrator (for example Gmail uses `google-mail`).

Astra builds a plan from supported operations and the user's connected tool availability. Plan approval opens Monitor, reads and analysis execute sequentially, and earlier results are passed into later steps. Only external writes produce an editable action preview, requiring exact payload approval before execution. Default account selection prefers Nango when a unique Nango connection exists, otherwise a unique Pipedream connection; explicit provider/account selections are respected. Uncertain writes are not retried automatically.

The read-only workspace readiness example verifies Gmail and GitHub profiles and produces a combined Astra summary; it does not read Gmail messages or send mail. The old single-email QA endpoint is retired. Existing historical QA reports remain accessible.

Action adapters support Gmail profile/read/send, GitHub profile/repository metadata, HubSpot deals, Google Drive file metadata, Slack channels/post, Google Calendar read/create, and Google Sheets append. The wider marketplace is authorizable/discoverable; connection-only entries do not imply execution adapters exist.

This is a single-instance public pilot, not an enterprise-scale tenant platform. Further work includes a durable job queue, edge rate limiting, retention/encryption, provider disconnect UI, operational monitoring and expanded actions.
