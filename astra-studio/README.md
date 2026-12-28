# AURA · Astra Execution Studio

Standalone Railway pilot derived from the original Base44 AURA workflow prototype. The existing Base44 app and main branch are unchanged.

## Run
Node 22+, no npm dependencies. `npm start` starts the app on PORT (3000 by default), and `npm test` tests the workflow gate.

## Deployment configuration
- `ASTRA_DATA_DIR=/data`: persistent Railway volume, single replica.
- `ASTRA_SESSION_SECRET`: random server-only signing secret.
- `ASTRA_ACCESS_CODE`: owner-controlled private live-mode access code. Public demo does not use paid APIs or external writes.
- `OPENAI_API_KEY`, `OPENAI_MODEL` (default gpt-4.1-mini): Astra uses OpenAI structured JSON planning and step generation.
- `NANGO_API_KEY`: Nango environment key with connect sessions, integration and connection listing, and proxy scopes. Configure each integration in Nango.
- `PIPEDREAM_CLIENT_ID`, `PIPEDREAM_CLIENT_SECRET`, `PIPEDREAM_PROJECT_ID`, `PIPEDREAM_ENVIRONMENT`: Pipedream Connect client credentials, app catalog, hosted OAuth, account lookup and proxy.

## Workflow
Goal -> editable plan -> approval -> execution monitor. The server prepares each step sequentially. Mutating steps generate an editable exact payload and halt. Only a fresh approval for the current step authorizes the provider call. The next step begins after a result or explicit skip. Uncertain provider outcomes are never retried automatically.

The marketplace has a curated directory plus authenticated Pipedream discovery. Actual action adapters currently support Gmail read/send, Slack post, Google Calendar read/create and Google Sheets append. Additional entries are discovery/connection only (capability is marked). Provider OAuth must still be completed by the user; required scopes/configuration can differ for each integration.

The demo is a simulation. Live mode is an access-code-protected, single-instance pilot, not an enterprise identity or tenancy system. Production rollout should add individual identity/SSO, account selection and revocation, scoped credentials, quotas, durable job processing, more action adapters, encrypted data/retention, and security tests. The shared model/provider credentials are stored only in Railway environment variables. New OAuth connections use workspace-derived identifiers distinct from the existing application.
