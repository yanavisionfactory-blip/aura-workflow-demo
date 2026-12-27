import json
from datetime import date
from functools import lru_cache
from typing import Annotated, Literal

from pydantic import BaseModel, Field, SecretStr, field_validator
from pydantic_settings import BaseSettings, SettingsConfigDict

SalesforceLoginHost = Annotated[str, Field(pattern=r"^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.sandbox)?\.my\.salesforce\.com$")]


class DirectoryAccount(BaseModel):
    name: str
    email: str
    joined: date
    last_sign_in: date | None = None
    internal: bool = False


class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_file=".env", env_file_encoding="utf-8", extra="ignore")

    environment: str = "development"
    canary_mode: bool = False
    public_url: str = "http://localhost:8000"
    frontend_url: str = "http://localhost:5173"
    database_url: str = "postgresql+psycopg://aura:aura@postgres:5432/aura"
    redis_url: str = "redis://redis:6379/0"

    @field_validator("database_url", mode="before")
    @classmethod
    def use_psycopg_for_postgres_urls(cls, value):
        # Render's managed database reference supplies postgresql://. Select
        # the installed, async-capable driver without changing URL credentials
        # or connection options. Explicit driver URLs and SQLite stay intact.
        if isinstance(value, str):
            for prefix in ("postgresql://", "postgres://"):
                if value.startswith(prefix):
                    return "postgresql+psycopg://" + value[len(prefix):]
        return value

    openai_api_key: str = ""
    openai_model: str = "gpt-5.4-mini"
    # Direct workflow reasoning is independent of specialist model settings.
    workflow_model: str = Field(default="gpt-6-astra", min_length=1)
    # Deployment switch for the shared managed runtime across all workflow types.
    managed_agents_enabled: bool = False
    managed_agents_model: str = "gpt-6-astra"
    managed_agents_timeout_seconds: int = Field(default=90, ge=10, le=180)
    video_audio_model: str = "gpt-audio-1.5"
    video_review_timeout_seconds: int = Field(default=150, ge=30, le=300)
    # One structured model response followed by the existing deterministic
    # contract checks. The former planner remains an explicit rollback route.
    planner_mode: Literal["llm", "agent"] = "llm"
    memory_embedding_model: str = "text-embedding-3-small"
    memory_candidate_limit: int = Field(default=200, ge=1, le=1000)
    performance_targets_json: str = "{}"
    performance_minimum_samples: int = Field(default=30, ge=10, le=1000)
    certification_signing_key: str = ""
    recovery_probe_enabled: bool = False
    recovery_probe_delay_seconds: int = Field(default=30, ge=15, le=120)
    # Recovery is part of the runtime, not an optional demo feature.  It may be
    # disabled explicitly for isolated maintenance, but production defaults to on.
    recovery_scheduler_enabled: bool = True
    scheduler_interval_seconds: int = Field(default=15, ge=5, le=300)
    scheduler_tick_timeout_seconds: int = Field(default=300, ge=30, le=900)
    stale_run_seconds: int = Field(default=600, ge=120, le=3600)
    max_restart_recoveries: int = Field(default=3, ge=1, le=10)
    max_provider_attempts: int = Field(default=3, ge=1, le=5)
    max_model_calls_per_delivery: int = Field(default=16, ge=1, le=40)
    # Shared across planning, execution and later recovery attempts for one run.
    max_model_calls_per_run: int = Field(default=40, ge=1, le=200)
    model_max_output_tokens: int = Field(default=12000, ge=1024, le=32000)
    direct_model_probe_enabled: bool = False
    delivery_budget_seconds: int = Field(default=180, ge=30, le=600)
    model_call_timeout_seconds: int = Field(default=30, ge=5, le=90)
    agent_managed_execution_enabled: bool = True
    autonomous_delivery_enabled: bool = True
    max_autonomous_recovery_rounds: int = Field(default=8, ge=1, le=20)
    max_planning_recovery_rounds: int = Field(default=8, ge=1, le=20)
    recovery_engineer_enabled: bool = True
    max_recovery_engineer_attempts: int = Field(default=3, ge=1, le=10)
    connection_probe_ttl_seconds: int = Field(default=60, ge=0, le=900)
    # The production process only sends opaque incident metadata to this
    # repository. Source repair and tests execute in an isolated CI runner.
    recovery_github_repository: str = ""
    recovery_github_token: str = Field(default="", repr=False)
    recovery_github_auth: Literal["repository_token", "managed"] = "repository_token"
    # Explicit operator opt-in: use this workspace's existing GitHub OAuth
    # connection for the fixed recovery repository. Never use an incident's
    # tenant connection or retrieve/export the provider's token.
    recovery_github_connection_workspace_id: str = ""
    recovery_pipeline_callback_secret: str = ""
    max_autonomous_step_recoveries: int = Field(default=3, ge=1, le=8)
    max_autonomous_review_recoveries: int = Field(default=3, ge=1, le=8)
    max_autonomous_read_repairs: int = Field(default=3, ge=0, le=8)
    autonomous_recovery_base_delay_seconds: int = Field(default=5, ge=1, le=60)
    autonomous_recovery_max_delay_seconds: int = Field(default=120, ge=5, le=600)
    parallel_read_limit: int = Field(default=3, ge=1, le=5)
    parallel_reads_enabled: bool = False
    agent_input_cost_per_million_usd: float | None = Field(default=None, ge=0)
    agent_output_cost_per_million_usd: float | None = Field(default=None, ge=0)
    credential_encryption_key: str = Field(
        description="URL-safe Fernet key; generate with Fernet.generate_key().decode()"
    )
    credential_encryption_previous_keys: str = ""
    session_signing_key: str = Field(min_length=32)
    google_client_id: str = ""
    google_client_secret: str = ""
    airtable_client_id: str = ""
    airtable_client_secret: str = ""
    slack_client_id: str = ""
    slack_client_secret: str = ""
    notion_client_id: str = ""
    notion_client_secret: str = ""
    tiktok_client_id: str = ""
    tiktok_client_secret: str = ""
    x_client_id: str = ""
    x_client_secret: SecretStr = SecretStr("")
    reddit_ads_client_id: str = ""
    reddit_ads_client_secret: SecretStr = SecretStr("")
    reddit_ads_user_agent: str = "web:aura-workflow:v1.0"
    # AURA's server account; customers never sign in to Zernio.
    zernio_api_key: SecretStr = SecretStr("")
    # Enable new Composio onboarding only after project and callback verification.
    composio_new_connections_enabled: bool = False
    composio_callback_verification_enabled: bool = False
    composio_api_key: SecretStr = SecretStr("")
    # Separate optional project key with the marketplace-only permissions.
    composio_marketplace_api_key: SecretStr = SecretStr("")
    composio_google_auth_config: str = ""
    composio_ads_auth_config: str = ""
    composio_gmail_auth_config: str = ""
    composio_drive_auth_config: str = ""
    composio_calendar_auth_config: str = ""
    composio_docs_auth_config: str = ""
    composio_sheets_auth_config: str = ""
    composio_slides_auth_config: str = ""
    composio_analytics_auth_config: str = ""
    composio_google_extra_auth_configs: dict[str, str] = Field(default_factory=dict)
    mailchimp_client_id: str = ""
    mailchimp_client_secret: str = ""
    canva_client_id: str = ""
    canva_client_secret: str = ""
    hubspot_connection_mode: Literal["native", "mcp"] = "native"
    hubspot_client_id: str = ""
    hubspot_client_secret: str = ""
    atlassian_client_id: str = ""
    atlassian_client_secret: str = ""
    meta_client_id: str = ""
    meta_client_secret: SecretStr = SecretStr("")
    meta_graph_api_version: str = "v26.0"
    meta_login_config_id: str = ""
    frameio_client_id: str = ""
    frameio_client_secret: SecretStr = SecretStr("")
    oauth_callback_overrides: str = ""
    # Provider-issued MCP client registrations. Server-only; never VITE/public config.
    mcp_oauth_clients_json: SecretStr = SecretStr("{}")
    browser_connector_url: str = ""
    browser_connector_token: str = ""
    resource_aliases_json: str = "{}"
    # Clerk is the production identity provider. The PEM key avoids a network
    # request on every API call; JWKS is supported for key rotation.
    clerk_jwt_key: str = ""
    clerk_jwks_url: str = ""
    clerk_issuer: str = ""
    platform_usage_admin_ids: str = ""
    platform_usage_retention_seed: dict[str, DirectoryAccount] = Field(default_factory=dict, exclude=True, repr=False)
    clerk_authorized_parties: str = ""
    # Enable only after configuring Clerk OAuth scopes, resource audience and PKCE.
    chatgpt_mcp_enabled: bool = False
    chatgpt_mcp_allowed_client_ids: str = "https://chatgpt.com/oauth/client.json"
    allow_legacy_workspace_tokens: bool = False
    run_rate_limit_per_minute: int = 60
    # Optional managed connector control plane. When configured, AURA delegates
    # OAuth storage and refresh to Nango and keeps only connection references.
    # Integrations are discovered and provisioned on demand; the map is only an
    # escape hatch for environments that use non-standard integration IDs.
    nango_api_key: str = ""
    nango_base_url: str = "https://api.nango.dev"
    nango_integration_map: str = "{}"
    nango_auto_provision_integrations: bool = True
    # Pipedream Connect supplies the managed-auth/action long tail. Credentials
    # authorize AURA's server only; browsers receive short-lived, user-scoped
    # Connect tokens and never receive these values.
    salesforce_workspace_domains: dict[str, SalesforceLoginHost] = Field(default_factory=dict, repr=False)
    pipedream_client_id: str = ""
    pipedream_client_secret: str = ""
    pipedream_project_id: str = ""
    pipedream_environment: Literal["development", "production"] = "production"
    # Set to the former environment before changing the default for new accounts.
    pipedream_legacy_environment: Literal["", "development", "production"] = ""
    pipedream_base_url: str = "https://api.pipedream.com"
    pipedream_max_actions_per_app: int = Field(default=200, ge=1, le=500)
    pipedream_connect_token_ttl_seconds: int = Field(default=900, ge=60, le=14_400)
    # Connector Engineer discovers data-only capability packs from the Nango
    # environment. A pack is never user-visible until its signature, isolated
    # validation, and dedicated-account canary all pass.
    connector_engineer_enabled: bool = True
    connector_engineer_scan_interval_seconds: int = Field(default=300, ge=60, le=86_400)
    connector_engineer_canary_ttl_seconds: int = Field(default=86_400, ge=300, le=604_800)
    connector_engineer_max_integrations_per_scan: int = Field(default=25, ge=1, le=100)
    connector_engineer_max_capabilities_per_pack: int = Field(default=50, ge=1, le=200)
    connector_engineer_canary_failure_threshold: int = Field(default=2, ge=1, le=5)
    connector_engineer_signing_key: str = ""
    connector_engineer_canary_connections_json: str = "{}"
    connector_engineer_allowed_providers_json: str = "[]"
    connector_engineer_allow_writes: bool = False

    @property
    def clerk_enabled(self) -> bool:
        return bool(self.clerk_jwt_key or self.clerk_jwks_url)

    @property
    def clerk_parties(self) -> set[str]:
        return {
            item.strip().rstrip("/")
            for item in self.clerk_authorized_parties.split(",")
            if item.strip()
        }

    @property
    def credential_keyring(self) -> list[str]:
        return [
            self.credential_encryption_key,
            *[
                key.strip()
                for key in self.credential_encryption_previous_keys.split(",")
                if key.strip()
            ],
        ]

    @property
    def managed_integrations(self) -> dict[str, str]:
        try:
            value = json.loads(self.nango_integration_map or "{}")
        except json.JSONDecodeError:
            return {}
        if not isinstance(value, dict):
            return {}
        return {
            str(provider).strip().lower(): str(integration).strip()
            for provider, integration in value.items()
            if str(provider).strip() and str(integration).strip()
        }

    @property
    def connector_engineer_canary_connections(self) -> dict[str, str]:
        """Dedicated Nango connection IDs keyed by provider or integration ID."""
        try:
            value = json.loads(self.connector_engineer_canary_connections_json or "{}")
        except json.JSONDecodeError:
            return {}
        if not isinstance(value, dict):
            return {}
        return {
            str(provider).strip().lower(): str(connection).strip()
            for provider, connection in value.items()
            if str(provider).strip() and str(connection).strip()
        }

    @property
    def connector_engineer_allowed_providers(self) -> set[str]:
        """Optional operator allow-list. Empty means every configured OAuth integration."""
        try:
            value = json.loads(self.connector_engineer_allowed_providers_json or "[]")
        except json.JSONDecodeError:
            return set()
        if not isinstance(value, list):
            return set()
        return {str(provider).strip().lower() for provider in value if str(provider).strip()}

    @property
    def connector_release_signing_key(self) -> str:
        """Permit an explicit key while retaining the existing release trust root."""
        return self.connector_engineer_signing_key or self.certification_signing_key

    @property
    def resource_aliases(self) -> dict[str, str]:
        """Return operator-provisioned exact resource IDs keyed by display name."""
        try:
            value = json.loads(self.resource_aliases_json or "{}")
        except json.JSONDecodeError:
            return {}
        if not isinstance(value, dict):
            return {}
        return {
            str(name).strip().casefold(): str(resource_id).strip()
            for name, resource_id in value.items()
            if str(name).strip() and str(resource_id).strip()
        }


@lru_cache
def get_settings() -> Settings:
    return Settings()  # type: ignore[call-arg]
