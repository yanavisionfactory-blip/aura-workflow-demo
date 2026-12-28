# AURA · Astra Execution Studio

Standalone Railway pilot derived from the original Base44 AURA prototype.

## Run
Node 22+, no npm dependencies. `npm start` starts the app on PORT (3000 by default). `npm test` covers anonymous/demo isolation, Google OIDC state/PKCE and signed identity tokens, logout and account isolation, and separately approved Pipedream/Nango test writes with mocked providers.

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

## Workflow and live verification
Sign in with Google, connect Gmail via Pipedream and Nango separately, refresh marketplace connections, then use **Test Pipedream** and **Test Nango** to create two provider-specific Astra workflows. Each plan must be approved; the real model then produces an editable draft. The verification email can be sent only to the signed-in verified address and only after exact action approval. Gmail message ID is required before the action is recorded as confirmed. On completion, generate the optional 24-hour read-only verification evidence link. It includes provider, status, approval milestones and an anonymized receipt; no identity, addresses, email bodies, access tokens or account IDs.

The marketplace has a curated directory plus authenticated Pipedream discovery. Action adapters currently support Gmail read/send, Slack post, Google Calendar read/create and Google Sheets append. Other entries are connection/discovery only.

This is a single-instance public pilot, not an enterprise-scale tenant platform. Further work includes a durable job queue, rate limiting at edge, retention/encryption, provider disconnect UI, operational monitoring and expanded actions.
