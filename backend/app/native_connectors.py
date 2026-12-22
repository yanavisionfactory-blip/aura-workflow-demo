"""Declarative module catalogs for native AURA connectors.

A connector exposes composable modules. The orchestrator chooses modules; it does
not encode provider-specific workflows.
"""

import json
import re
from copy import deepcopy
from datetime import UTC, datetime
from typing import Any

from .campaign_report import CampaignReportFields
from .executive_review import PrepareRequest as ExecutivePrepareRequest
from .executive_review import SourceRequest as ExecutiveSourceRequest
from .file_delivery import ATTACHMENTS_SCHEMA
from .frameio_browser_contract import ReviewRequest as FrameioBrowserRequest
from .intelligence_backup import BACKUP_OPERATION, ClaudeTextRequest
from .kpi_pilot import KpiFields
from .policy import operation_scope
from .presentation_content import PRESENTATION_SCHEMA
from .presentation_review import PresentationReviewRequest
from .proofing import FeedbackImportRequest
from .reddit_ads import ReportRequest as RedditReportRequest
from .reports import ReportRequest
from .seo_crawl import CrawlReviewRequest
from .video_review import FrameioVideoRequest, VideoReviewRequest
from .website_content import ContentRequest
from .website_content import SourceRequest as WebsiteSourceRequest
from .weekly_review import ReviewRequest, SourceRequest


class NativeConnectorError(ValueError):
    pass


def _module(
    name: str,
    module_type: str,
    description: str,
    *,
    required: tuple[str, ...] = (),
    properties: dict[str, dict[str, Any]] | None = None,
    permission_scope: str | None = None,
    requires_approval: bool | None = None,
) -> dict[str, Any]:
    if module_type not in {"trigger", "search", "action"}:
        raise NativeConnectorError(f"Invalid module type: {module_type}")
    scope = permission_scope or operation_scope(name)
    schema: dict[str, Any] = {
        "type": "object",
        "properties": properties or {},
        "additionalProperties": False,
    }
    if required:
        schema["required"] = list(required)
    return {
        "name": name,
        "module_type": module_type,
        "description": description,
        "input_schema": schema,
        "output_schema": {"type": "object"},
        "permission_scope": scope,
        "requires_approval": scope != "read" if requires_approval is None else requires_approval,
        "transport": {"builtin": name},
    }


_TEXT = {"type": "string"}
_POSITIVE_INTEGER = {"type": "integer", "minimum": 1}


NATIVE_CONNECTORS: dict[str, dict[str, Any]] = {
    "reddit-ads": {
        "schema_version": "1.1", "catalog_version": 3, "provider_type": "oauth",
        "name": "Reddit Ads", "description": "Read advertising accounts, campaigns and campaign performance reports.",
        "base_url": "https://ads-api.reddit.com/api/v3", "identity": {"provider": "reddit-ads"},
        "modules": [
            _module("reddit-ads.identity.get", "search", "Read the connected Reddit Ads identity.", permission_scope="read"),
            _module("reddit-ads.businesses.list", "search", "List businesses accessible to the connected advertiser.", permission_scope="read"),
            _module("reddit-ads.accounts.list", "search", "Automatically discover accounts across every accessible business using owned and business-query directories. Omit business_id for all businesses; pass it only to explicitly narrow scope. Returns account names, IDs and coverage warnings. Never request a manually typed ID before discovery.",
                    properties={"business_id": _TEXT}, permission_scope="read"),
            _module("reddit-ads.campaigns.list", "search", "Read campaigns from an explicitly selected advertising account.",
                    required=("ad_account_id",), properties={"ad_account_id": _TEXT}, permission_scope="read"),
            {**_module("reddit-ads.report.get", "search",
                "Read complete campaign performance for one explicitly selected Reddit Ads account: spend, impressions, clicks, CTR, CPC and purchase conversions/value/CPA/ROAS. Includes account identity, currency, timezone, attribution settings and active/ended campaign metadata. Omit since/until for the full available 24-month history, or use inclusive YYYY-MM-DD dates. Reports use UTC and completed hours. Never describe retained history as full lifetime. Missing metrics remain null; campaigns without report rows are unavailable, not zero. Use this operation for performance comparisons, not campaigns.list alone.",
                permission_scope="read"), "input_schema": RedditReportRequest.model_json_schema()},
        ],
    },
    "meta-ads-direct": {
        "schema_version": "1.1", "catalog_version": 4, "provider_type": "oauth",
        "name": "Meta Ads", "description": "Read Meta advertising accounts and performance directly through Meta.",
        "base_url": "https://graph.facebook.com", "identity": {"provider": "meta-ads-direct"},
        "modules": [
            _module("meta-ads.identity.get", "search", "Verify Meta user, ads_read consent and accessible ad accounts.", permission_scope="read"),
            _module("meta-ads.accounts.list", "search", "Automatically discover user-assigned accounts and business-owned/client accounts allowed by existing grants, with names, currency, timezone and coverage warnings. Use discovered IDs for reporting. Ask a named-choice question only when the intended account is ambiguous; all-account reports cover all returned accounts separately.", permission_scope="read"),
            *[_module(f"meta-ads.{edge}.list", "search", f"Read {edge} in an explicitly selected Meta ad account across all supported effective statuses, explicitly including paused, archived and deleted objects. No date filter is applied. Returns actual status coverage and complete available rows or fails on pagination limits; provider retention still applies. If Meta explicitly rejects deleted inventory, the read continues for the other statuses and records DELETED as unavailable, never zero.",
                      required=("account_id",), properties={"account_id": {"type": "string", "pattern": r"^(act_)?[0-9]{1,40}$"}}, permission_scope="read")
              for edge in ("campaigns", "adsets", "ads")],
            _module("meta-ads.insights.get", "search", "Read complete performance rows for one explicitly selected account and inclusive YYYY-MM-DD dates, including year. Run once per comparison period. Currency/timezone are the account's; action attribution uses ad-set settings. No totals are invented, reach is not additive, action types remain separate. Save and read back source rows before using the campaign report tool.",
                    required=("account_id", "since", "until"), permission_scope="read", properties={
                        "account_id": {"type": "string", "pattern": r"^(act_)?[0-9]{1,40}$"},
                        "since": {"type": "string", "pattern": r"^[0-9]{4}-[0-9]{2}-[0-9]{2}$"},
                        "until": {"type": "string", "pattern": r"^[0-9]{4}-[0-9]{2}-[0-9]{2}$"},
                        "level": {"type": "string", "enum": ["account", "campaign", "adset", "ad"],
                                  "x-preserve-on-recovery": True},
                    }),
        ],
    },
    "frameio": {
        "schema_version": "1.1", "catalog_version": 5, "provider_type": "oauth",
        "name": "Frame.io", "description": "Read exact Frame.io V4 file versions, reviewer comments and review video with AURA Intelligence.",
        "base_url": "https://api.frame.io", "identity": {"provider": "frameio"},
        "modules": [
            _module("frameio.identity.get", "search", "Verify the Adobe identity and accessible Frame.io V4 accounts."),
            _module("frameio.accounts.list", "search", "List accessible Frame.io accounts. Follow next_cursor until complete.",
                    properties={"after": _TEXT, "page_size": {**_POSITIVE_INTEGER, "maximum": 100}}),
            _module("frameio.file.get", "search", "Read the exact selected Frame.io file version. Use its file UUID, not a version stack or a guessed latest version.",
                    required=("account_id", "file_id"), properties={"account_id": _TEXT, "file_id": _TEXT}),
            {**_module("frameio.video.review", "search", "Download the exact connected Frame.io file rendition and use AURA Intelligence to inspect sampled video frames and actual audio from beginning to end. Returns chronological timestamped production feedback in AURA. Supports MP4/MOV up to 120 seconds / 50 MB. This is AURA analysis, not Frame.io AI Assistant or existing comments. No comments are posted."),
             "input_schema": FrameioVideoRequest.model_json_schema()},
            {**_module("frameio.assistant.browser_review", "search", "Submit the exact selected video to Frame.io's own AI Assistant through a currently connected, authenticated browser agent. Requires a fresh browser_session_id bound to this account, project and file. The agent must remain active; unattended execution is unavailable. Return the native response unchanged with its audio/visual limitations. Never fall back to AURA Intelligence.", permission_scope="read"),
             "input_schema": FrameioBrowserRequest.model_json_schema()},
            _module("frameio.comments.list", "search", "Read all comments and replies for one exact file UUID, verifying the file first. Fails if pagination is incomplete or exceeds 1000 comments. Comment completion never proves asset approval.",
                    required=("account_id", "file_id"), properties={"account_id": _TEXT, "file_id": _TEXT}),
        ],
    },
    "aura": {
        "schema_version": "1.1",
        "catalog_version": 2,
        "provider_type": "api_key",
        "name": "AURA Intelligence",
        "description": "Built-in reports from supplied evidence and safe public information.",
        "base_url": "provider-managed",
        "identity": {"provider": "aura"},
        "modules": [
            {**_module("intelligence.presentation.review", "search", "Inspect every page of an actual Canva PDF export with text and visual analysis. Bind file_url to canva.export.get job.urls[0], design_id to the saved design ID, and expected_presentation to the approved report.compose presentation. Returns page count, per-page evidence, PDF hash and verified/unverified status. No external writes. Required to verify rendered Canva pages; metadata and thumbnails alone are insufficient.", permission_scope="read"),
             "input_schema": PresentationReviewRequest.model_json_schema()},
            {**_module("intelligence.video.review", "search", "Inspect an uploaded MP4/MOV using AURA Intelligence: actual sampled video frames and full audio, with chronological timestamped issues and production corrections. Bind file_url to the attached video input. Supports clips up to 120 seconds / 50 MB. Returns a complete review in AURA; no external writes. For a connected Frame.io asset use frameio.video.review."),
             "input_schema": VideoReviewRequest.model_json_schema()},
            {
                **_module(BACKUP_OPERATION, "search", "AURA Intelligence text-only backup for "
                          "a failed anthropic.chat step. Preserve the original request and "
                          "returned text paths; disclose the actual provider. No external writes."),
                "input_schema": ClaudeTextRequest.model_json_schema(),
            },
            {**_module("proofing.feedback.import", "search", "Read an attached Frame.io or PageProof comments export (searchable PDF, text, CSV or JSON) for one exact asset/version. Retains pages and SHA-256; this is user-supplied evidence, not a vendor API call or current approval status."),
             "input_schema": FeedbackImportRequest.model_json_schema()},
            {**_module("executive.source.analyze", "search", "Execute one explicitly simulated biweekly channel or business-system CSV processor in AURA; retain rows, definitions, calculations and hashes. Vendor reporting API not called."),
             "input_schema": ExecutiveSourceRequest.model_json_schema()},
            {**_module("executive.review.prepare", "search", "Recalculate ten simulated exports and use the model to prepare an interactive executive review, agenda and proposed action register on AURA's results page. No Google Doc or account writes."),
             "input_schema": ExecutivePrepareRequest.model_json_schema()},
            {**_module("website.source.inspect", "search", "GET-only public website, CMS discovery, sitemap or brand source read with source hashes. Does not authenticate to or change a CMS."),
             "input_schema": WebsiteSourceRequest.model_json_schema()},
            {**_module("website.content.prepare", "search", "Generate a complete five-page website content package from actual signed source reads. Returns pages, changes, pending approvals, assets and developer handoff inside AURA; no CMS writes."),
             "input_schema": ContentRequest.model_json_schema()},
            {**_module("weekly.source.analyze", "search", "Process a labelled simulated or user-approved marketing CSV export inside AURA. Validate dates and definitions, calculate weekly metrics and retain source hashes. Does not call a vendor reporting API."),
             "input_schema": SourceRequest.model_json_schema()},
            {**_module("weekly.review.prepare", "search", "Use processed scoped exports and an approved client brief (or a clearly fictional sample) to execute AURA model drafting and produce an interactive weekly review, three experiments, creative pairs and backlog. No vendor account writes."),
             "input_schema": ReviewRequest.model_json_schema()},
            {
                **_module("seo.crawl.analyze", "search", "Parse user-uploaded Screaming Frog "
                          "CSV exports and return deduplicated URL evidence, dates, source hashes "
                          "and prioritized checks. Does not crawl or modify the website."),
                "input_schema": CrawlReviewRequest.model_json_schema(),
            },
            {
                **_module(
                    "report.compose", "search",
                    "Analyze supplied evidence and compose a complete sourced Markdown report "
                    "saved in AURA's workflow results. No external app, file or message is created. "
                    "Use synthetic=true for fictional demo inputs. For a new KPI spreadsheet, supply dashboard "
                    "with business_name, reporting_period, companies (business plus competitors), and the target workbook_metadata "
                    "from get-spreadsheet-by-id. This returns validated rows_json and deterministic locale-correct formulas; "
                    "write rows_json unchanged at A1, then read the evaluated cells back. "
                    "For a presentation from read project evidence, set presentation=true. Returns "
                    "validated presentation.title, presentation.subtitle and presentation.phases for "
                    "canva.presentation.create with layout=slides. Never bind Markdown body or raw "
                    "document text to Canva phases; phases must be structured slide objects.",
                ),
                "input_schema": ReportRequest.model_json_schema(),
            },
            _module(
                "web.search",
                "search",
                "Search the current public web and return source URLs and snippets.",
                required=("query",),
                properties={
                    "query": _TEXT,
                    "limit": {**_POSITIVE_INTEGER, "maximum": 20},
                },
            ),
            _module(
                "web.page.read",
                "search",
                "Render and read a public HTTPS page, including client-rendered content.",
                required=("url",),
                properties={"url": {"type": "string", "format": "uri"},
                            "max_text_chars": {"type": "integer", "minimum": 1, "maximum": 60000,
                                "description": "Optional maximum excerpt length in characters."}},
            ),
            _module(
                "creator.tiktok.screen",
                "search",
                (
                    "Discover public TikTok profiles and verify follower count, public access, "
                    "published-video count, per-video views with a 10% high/low trimmed mean, "
                    "original-audio ratio, posting recency, public profile email when present, "
                    "and management signals in the bio. "
                    "Returns evidence-complete candidates separately from qualified candidates. "
                    "Internal DNC, management, prior-approval, and outreach-window checks still "
                    "require the current workspace sheets."
                ),
                required=("query",),
                properties={
                    "query": _TEXT,
                    "max_candidates": {**_POSITIVE_INTEGER, "maximum": 10},
                    "videos_per_creator": {
                        "type": "integer",
                        "minimum": 10,
                        "maximum": 30,
                    },
                    "min_followers": _POSITIVE_INTEGER,
                    "min_videos": {"type": "integer", "minimum": 10},
                    "min_trimmed_mean_views": _POSITIVE_INTEGER,
                    "min_original_audio_ratio": {
                        "type": "number",
                        "minimum": 0,
                        "maximum": 1,
                    },
                    "recency_days": {
                        "type": "integer",
                        "minimum": 1,
                        "maximum": 30,
                    },
                },
            ),
            _module(
                "creator.candidates.exclude_existing",
                "search",
                (
                    "Compare an evidence-qualified creator array with two current sheet row "
                    "arrays. Exclude exact normalized TikTok handle, TikTok profile URL, or "
                    "public-email matches and preserve per-candidate exclusion evidence."
                ),
                required=("candidates", "creator_outreach_rows", "my_creator_rows"),
                properties={
                    "candidates": {"type": "array", "items": {"type": "object"}},
                    "creator_outreach_rows": {
                        "type": "array",
                        "items": {"type": "array"},
                    },
                    "my_creator_rows": {
                        "type": "array",
                        "items": {"type": "array"},
                    },
                },
            ),
            _module(
                "weather.forecast",
                "search",
                "Fetch a current public weather forecast for a named location.",
                required=("location",),
                properties={
                    "location": _TEXT,
                    "date": _TEXT,
                    "days": {"type": "integer", "minimum": 1, "maximum": 7},
                    "units": {"type": "string", "enum": ["metric", "imperial"]},
                },
            ),
        ],
    },
    "jira": {
        "schema_version": "1.1",
        "catalog_version": 1,
        "provider_type": "oauth",
        "name": "Jira",
        "description": "Search Jira projects and issues, then create or update approved work items.",
        "base_url": "provider-managed",
        "identity": {"provider": "atlassian"},
        "modules": [
            _module("jira.projects.list", "search", "Find Jira projects.", properties={
                "query": _TEXT, "limit": {**_POSITIVE_INTEGER, "maximum": 100},
                "start_at": {"type": "integer", "minimum": 0},
            }),
            _module("jira.issues.search", "search", "Find Jira issues with JQL.", properties={
                "jql": _TEXT,
                "next_page_token": _TEXT,
                "limit": {**_POSITIVE_INTEGER, "maximum": 100},
                "fields": {"type": "array", "items": _TEXT},
            }),
            _module("jira.issue.get", "search", "Read a Jira issue.", required=("issue_id_or_key",), properties={
                "issue_id_or_key": _TEXT,
                "fields": {"type": "array", "items": _TEXT},
            }),
            _module("jira.issue.create", "action", "Create an approved Jira issue.", required=("project_key", "summary"), properties={
                "project_key": _TEXT,
                "summary": _TEXT,
                "description": _TEXT,
                "issue_type": _TEXT,
                "assignee_id": _TEXT,
                "labels": {"type": "array", "items": _TEXT},
                "priority": {"type": "object"},
            }),
            _module(
                "jira.issues.create_from_blocks",
                "action",
                "Create an approved bounded Jira task batch from retrieved Notion blocks. If no project key or query is supplied, execution proceeds only when exactly one Jira project is available.",
                required=("source_blocks",),
                properties={
                    "source_blocks": {
                        "type": "array",
                        "minItems": 1,
                        "maxItems": 100,
                        "items": {"type": "object"},
                    },
                    "project_key": _TEXT,
                    "project_query": _TEXT,
                    "issue_type": _TEXT,
                    "max_issues": {**_POSITIVE_INTEGER, "maximum": 20},
                },
            ),
            _module("jira.issue.update", "action", "Update an approved Jira issue.", required=("issue_id_or_key", "fields"), properties={
                "issue_id_or_key": _TEXT,
                "fields": {"type": "object"},
            }),
        ],
    },
    "google": {
        "schema_version": "1.1",
        "catalog_version": 2,
        "provider_type": "oauth",
        "name": "Google Workspace",
        "description": "Composable Gmail, Docs, Calendar, Drive, and Sheets modules.",
        "base_url": "provider-managed",
        "identity": {"provider": "google"},
        "modules": [
            _module(
                "google.identity.get",
                "search",
                "Read the connected Google account identity, including its verified email.",
            ),
            _module("gmail.list", "search", "Find Gmail messages.", properties={
                "query": _TEXT, "limit": {**_POSITIVE_INTEGER, "maximum": 50}
            }),
            _module("gmail.threads.read", "search", "Search and read up to 20 complete Gmail conversations, including their sent-message history. Use for customer follow-ups and personalized drafts; a message-ID list or one gmail.get cannot establish which customers were followed up with.", properties={
                "query": _TEXT, "limit": {**_POSITIVE_INTEGER, "maximum": 20}
            }),
            _module("gmail.send", "action", "Send an approved email.", required=("to", "body"), properties={
                "to": {
                    "type": "string",
                    "pattern": r"^(?:me|[^\s@]+@[^\s@]+\.[^\s@]+)$",
                    "description": "An email address, or 'me' for the connected Gmail account.",
                }, "subject": _TEXT, "body": _TEXT,
                "attachments": ATTACHMENTS_SCHEMA,
            }),
            _module("gmail.get", "search", "Read a specific Gmail message for outcome verification.", required=("message_id",), properties={"message_id": _TEXT, "verify_attachments": {"type": "boolean"}}),
            _module("calendar.list", "search", "Find calendar events. Returns an items list, not a selected event. Use query to filter by title/content; date bounds use RFC3339 offsets. Unzoned query bounds default to explicitly labeled UTC. canonical_time_summary supplies deterministic UTC and named-zone displays.", properties={
                "query": _TEXT,
                "time_min": {"type": "string", "format": "date-time", "x-preserve-on-recovery": True},
                "time_max": {"type": "string", "format": "date-time", "x-preserve-on-recovery": True},
                "limit": {**_POSITIVE_INTEGER, "maximum": 100},
                "max_attendees": {"type": "integer", "minimum": 0, "maximum": 1000,
                                  "description": "Include only events with no more than this many listed attendees. Events whose attendee list is omitted cannot be counted."},
            }),
            _module("calendar.create", "action", "Create an approved calendar event.", required=("start", "end"), properties={
                "title": _TEXT, "description": _TEXT,
                "start": {"type": "object"}, "end": {"type": "object"},
            }),
            _module("calendar.get", "search", "Read a specific primary-calendar event.", required=("event_id",), properties={"event_id": _TEXT}),
            _module("docs.create", "action", "Create an approved Google Doc containing the complete supplied text in one upload.", required=("title", "body"), properties={
                "title": _TEXT, "body": _TEXT,
            }),
            _module("docs.get", "search", "Read the title and full text of a specific Google Doc created with this connection.", required=("document_id",), properties={"document_id": _TEXT}),
            _module(
                "drive.files.search",
                "search",
                "Resolve a named Google Drive file to its exact ID and metadata.",
                required=("query",),
                properties={
                    "query": _TEXT,
                    "page_size": {**_POSITIVE_INTEGER, "maximum": 100},
                    "name_match": {"type": "string", "enum": ["exact", "contains"]},
                },
            ),
            _module(
                "drive.spreadsheet.resolve",
                "search",
                (
                    "Resolve a spreadsheet by exact current Drive name only when there is one "
                    "unambiguous Google Sheets match. Returns status=resolved plus spreadsheet "
                    "metadata, otherwise not_found or ambiguous without guessing an ID."
                ),
                required=("name",),
                properties={"name": _TEXT},
            ),
            {**_module("sheets.kpi.create", "action", "Create one new KPI dashboard workbook with exact reviewed inputs, formulas, formatting, product context and feedback. Never modifies an existing workbook. Requires independent workbook read-back.", permission_scope="write"),
             "input_schema": KpiFields.model_json_schema()},
            {**_module("sheets.campaign_report.create", "action", "Create a new campaign report from approved Google Ads, Meta Ads and GA4 export rows, with editable formulas, revenue per session, campaign frequency, source notes, a summary draft and independent saved-calculation read-back. Does not query advertising accounts or modify existing files.", permission_scope="write"),
             "input_schema": CampaignReportFields.model_json_schema()},
            _module("sheets.campaign_report.get", "search", "Read all five campaign-report worksheets including saved inputs, formulas and calculated results.", required=("spreadsheet_id",), properties={"spreadsheet_id": _TEXT}),
            _module("sheets.workbook.get", "search", "Read the KPI Dashboard, Feedback and Product brief grids, including stored formulas and computed values, for verification.", required=("spreadsheet_id",), properties={"spreadsheet_id": _TEXT}),
            _module("sheets.read", "search", "Read a spreadsheet range.", required=("spreadsheet_id",), properties={
                "spreadsheet_id": _TEXT, "range": _TEXT,
                "value_render_option": {"type": "string", "enum": ["FORMATTED_VALUE", "UNFORMATTED_VALUE", "FORMULA"], "x-preserve-on-recovery": True},
            }),
            _module(
                "sheets.append",
                "action",
                "Append approved rows to a spreadsheet. For literal source exports (including advertising metrics), use value_input_option=RAW to preserve IDs, dates and formula-like names as supplied; JSON numbers remain numeric. Use USER_ENTERED only when intentional formulas or Sheets parsing are required. Read-back verifies the saved rows.",
                required=("spreadsheet_id", "values"),
                properties={
                    "spreadsheet_id": _TEXT,
                    "range": _TEXT,
                    "value_input_option": {"type": "string", "enum": ["RAW", "USER_ENTERED"], "x-preserve-on-recovery": True},
                    "values": {
                        "type": "array",
                        "minItems": 1,
                        "items": {"type": "array"},
                    },
                },
                permission_scope="write",
            ),
        ],
    },
    "airtable": {
        "schema_version": "1.1",
        "catalog_version": 1,
        "provider_type": "oauth",
        "name": "Airtable",
        "description": "Composable Airtable record modules.",
        "base_url": "provider-managed",
        "identity": {"provider": "airtable"},
        "modules": [
            _module("airtable.list", "search", "List records from a table.", required=("base_id", "table_id"), properties={
                "base_id": _TEXT, "table_id": _TEXT,
                "limit": {**_POSITIVE_INTEGER, "maximum": 100},
            }),
            _module("airtable.create", "action", "Create approved records in a table.", required=("base_id", "table_id", "records"), properties={
                "base_id": _TEXT, "table_id": _TEXT,
                "records": {"type": "array", "minItems": 1, "items": {"type": "object"}},
            }),
        ],
    },
    "notion": {
        "schema_version": "1.1",
        "catalog_version": 1,
        "provider_type": "oauth",
        "name": "Notion",
        "description": "Search, read, create, and update Notion pages and blocks.",
        "base_url": "provider-managed",
        "identity": {"provider": "notion"},
        "modules": [
            _module("notion.search", "search", "Search page/data-source metadata, not page body content. Results contain IDs, URLs and properties. Use filter {value: page, property: object} when a downstream step needs a page. Pass results[0].id to notion.page.get or notion.blocks.children.list.", properties={
                "query": {**_TEXT, "x-preserve-on-recovery": True},
                "page_size": {**_POSITIVE_INTEGER, "maximum": 100},
                "start_cursor": _TEXT,
                "filter": {"type": "object", "x-preserve-on-recovery": True},
                "sort": {"type": "string", "enum": ["last_edited_time"]},
                "direction": {"type": "string", "enum": ["ascending", "descending"]},
            }),
            _module("notion.page.get", "search", "Read page metadata: id, URL, parent and properties (including the title-typed property). This endpoint does NOT return page body or child blocks. To summarize page content, add notion.blocks.children.list using this page ID.", required=("page_id",), properties={"page_id": _TEXT}),
            _module("notion.blocks.children.list", "search", "Read actual page body blocks using a page ID as block_id, or child blocks using a block ID. Returns results, has_more and next_cursor; nested blocks require further reads. Summarize only returned content, not unread children or pages.", required=("block_id",), properties={
                "block_id": _TEXT, "page_size": {**_POSITIVE_INTEGER, "maximum": 100}, "start_cursor": _TEXT
            }),
            _module("notion.page.create", "action", "Create an approved page.", required=("parent", "properties"), properties={
                "parent": {"type": "object"}, "properties": {"type": "object"},
                "children": {"type": "array", "items": {"type": "object"}}
            }),
            _module("notion.page.update", "action", "Update an approved page.", required=("page_id", "properties"), properties={
                "page_id": _TEXT, "properties": {"type": "object"}, "archived": {"type": "boolean"}
            }),
            _module("notion.blocks.children.append", "action", "Append approved blocks to a page or block.", required=("block_id", "children"), properties={
                "block_id": _TEXT, "children": {"type": "array", "minItems": 1, "items": {"type": "object"}}
            }),
        ],
    },
    "mailchimp": {
        "schema_version": "1.1",
        "catalog_version": 1,
        "provider_type": "oauth",
        "name": "Mailchimp",
        "description": "Manage Mailchimp audiences, contacts, campaigns, and reports.",
        "base_url": "provider-managed",
        "identity": {"provider": "mailchimp"},
        "modules": [
            _module("mailchimp.audiences.list", "search", "List audiences.", properties={
                "count": {**_POSITIVE_INTEGER, "maximum": 1000}
            }),
            _module("mailchimp.members.list", "search", "List audience contacts.", required=("list_id",), properties={
                "list_id": _TEXT, "count": {**_POSITIVE_INTEGER, "maximum": 1000}
            }),
            _module(
                "mailchimp.member.upsert",
                "action",
                "Create or update an approved audience contact.",
                required=("list_id", "email_address"),
                properties={
                    "list_id": _TEXT,
                    "email_address": {"type": "string", "format": "email"},
                    "status_if_new": _TEXT,
                    "merge_fields": {"type": "object"},
                },
                permission_scope="write",
            ),
            _module("mailchimp.campaigns.list", "search", "List campaigns.", properties={
                "count": {**_POSITIVE_INTEGER, "maximum": 1000}
            }),
            _module(
                "mailchimp.campaign.create",
                "action",
                "Create an approved campaign.",
                required=("type", "recipients", "settings"),
                properties={"type": _TEXT, "recipients": {"type": "object"}, "settings": {"type": "object"}},
                permission_scope="write",
            ),
            _module(
                "mailchimp.campaign.send",
                "action",
                "Send an approved Mailchimp campaign.",
                required=("campaign_id",),
                properties={"campaign_id": _TEXT},
                permission_scope="write",
            ),
            _module("mailchimp.reports.list", "search", "List campaign reports.", properties={
                "count": {**_POSITIVE_INTEGER, "maximum": 1000}
            }),
        ],
    },
    "canva": {
        "schema_version": "1.1", "catalog_version": 1, "provider_type": "oauth",
        "name": "Canva", "description": "Find, create, organize, and export Canva designs.",
        "base_url": "provider-managed", "identity": {"provider": "canva"},
        "modules": [
            _module("canva.presentation.create", "action", "Create populated, editable Canva content by importing structured content. For a campaign asset use layout=creative, canvas=square or landscape, title=business name, subtitle=locations, and exactly one phase: period=disclosure, title=headline, items=[service line, call to action]. For decks use layout=slides; for roadmaps use timeline. Returns an import job; read canva.import.get until completed, then use job.result.designs[0].id for export. Never substitute blank design.create for populated content.", required=("title", "phases"), properties=PRESENTATION_SCHEMA['properties']),
            _module("canva.import.get", "search", "Read a saved Canva import job; completed results contain job.result.designs.", required=("import_id",), properties={"import_id": _TEXT}),
            _module("canva.designs.list", "search", "Find Canva designs.", properties={"query": _TEXT, "continuation": _TEXT, "ownership": {"type": "string", "enum": ["any", "owned", "shared"]}}),
            _module("canva.design.get", "search", "Read Canva design metadata.", required=("design_id",), properties={"design_id": _TEXT}),
            _module("canva.design.create", "action", "Create a blank or asset-backed Canva design. This does not compose campaign copy or layout. For populated campaign creative, slides or roadmaps use canva.presentation.create.", required=("design_type",), properties={"design_type": {"type": "object"}, "title": _TEXT, "asset_id": _TEXT}),
            _module("canva.folder.items.list", "search", "List items in a Canva folder.", required=("folder_id",), properties={"folder_id": _TEXT, "continuation": _TEXT, "limit": {**_POSITIVE_INTEGER, "maximum": 100}}),
            _module(
                "canva.export.create",
                "action",
                "Render an approved Canva design into the delivery format selected in the workflow.",
                required=("design_id", "format"),
                properties={"design_id": _TEXT, "format": {"type": "string", "enum": ["pdf", "jpg", "png", "gif", "pptx", "mp4", "csv", "html_bundle", "html_standalone"]},
                            "width": {"type": "integer", "minimum": 40, "maximum": 25000, "description": "Optional PNG/JPG/GIF export width in pixels; preserve aspect ratio."},
                            "height": {"type": "integer", "minimum": 40, "maximum": 25000, "description": "Optional PNG/JPG/GIF export height in pixels; preserve aspect ratio."}},
                permission_scope="write",
                # Export is a deterministic derivative of an already approved
                # design, not a second user-facing content decision.
                requires_approval=False,
            ),
            _module("canva.export.get", "search", "Check an export and retrieve its download links.", required=("export_id",), properties={"export_id": _TEXT}),
        ],
    },
    "x": {
        "schema_version": "1.1",
        "catalog_version": 1,
        "provider_type": "oauth",
        "name": "X (Twitter)",
        "description": "Read the connected X profile and posts, and publish approved text posts.",
        "base_url": "provider-managed",
        "identity": {"provider": "x"},
        "modules": [
            _module("x.profile.get", "search", "Read the connected X profile.", permission_scope="read"),
            _module("x.posts.get", "search", "Read a specific X post to verify its content.",
                    permission_scope="read", required=("post_id",),
                    properties={"post_id": {"type": "string", "pattern": "^[0-9]+$"}}),
            _module("x.posts.list", "search", "Read the connected account's posts. Follow pagination_token for more results.",
                    permission_scope="read", properties={
                        "max_results": {"type": "integer", "minimum": 5, "maximum": 100},
                        "pagination_token": _TEXT,
                    }),
            _module("x.posts.create", "action", "Publish an approved text post to the connected X account.",
                    permission_scope="write", requires_approval=True, required=("text",),
                    properties={"text": {"type": "string", "minLength": 1, "maxLength": 280}}),
        ],
    },
    "tiktok": {
        "schema_version": "1.1",
        "catalog_version": 1,
        "provider_type": "oauth",
        "name": "TikTok",
        "description": "Read TikTok profiles and videos, and initiate approved content posts.",
        "base_url": "provider-managed",
        "identity": {"provider": "tiktok"},
        "modules": [
            _module("tiktok.profile.get", "search", "Read the connected TikTok profile."),
            _module("tiktok.videos.list", "search", "List recent videos.", properties={
                "cursor": {"type": "integer", "minimum": 0},
                "max_count": {**_POSITIVE_INTEGER, "maximum": 20},
            }),
            _module("tiktok.post.creator_info", "search", "Read current creator posting settings.", permission_scope="read"),
            _module(
                "tiktok.video.upload.init",
                "action",
                "Initialize an approved draft upload for completion in TikTok.",
                required=("source_info",),
                properties={"source_info": {"type": "object"}},
                permission_scope="write",
            ),
            _module(
                "tiktok.video.publish.init",
                "action",
                "Initialize an approved direct video post.",
                required=("post_info", "source_info"),
                properties={"post_info": {"type": "object"}, "source_info": {"type": "object"}},
                permission_scope="write",
            ),
            _module(
                "tiktok.post.status.get",
                "search",
                "Check a TikTok content posting request.",
                required=("publish_id",),
                properties={"publish_id": _TEXT},
            ),
        ],
    },
    "slack": {
        "schema_version": "1.1",
        "catalog_version": 1,
        "provider_type": "oauth",
        "name": "Slack",
        "description": "Composable Slack channel and messaging modules.",
        "base_url": "provider-managed",
        "identity": {"provider": "slack"},
        "modules": [
            _module("slack.channels.list", "search", "List public Slack channels.", properties={
                "limit": {**_POSITIVE_INTEGER, "maximum": 200}, "cursor": _TEXT
            }),
            _module("slack.post", "action", "Send an approved Slack message.", required=("channel", "text"), properties={
                "channel": _TEXT, "text": _TEXT
            }),
        ],
    },
    "hubspot": {
        "schema_version": "1.1",
        "catalog_version": 1,
        "provider_type": "oauth",
        "name": "HubSpot",
        "description": "Read and update HubSpot contacts and companies.",
        "base_url": "provider-managed",
        "identity": {"provider": "hubspot"},
        "modules": [
            _module("hubspot.contacts.list", "search", "List CRM contacts.", properties={
                "limit": {**_POSITIVE_INTEGER, "maximum": 100},
                "after": _TEXT,
                "properties": {"type": "array", "items": _TEXT},
            }),
            _module("hubspot.companies.list", "search", "List CRM companies.", properties={
                "limit": {**_POSITIVE_INTEGER, "maximum": 100},
                "after": _TEXT,
                "properties": {"type": "array", "items": _TEXT},
            }),
            _module(
                "hubspot.contact.update",
                "action",
                "Update an approved CRM contact.",
                required=("contact_id", "properties"),
                properties={"contact_id": _TEXT, "properties": {"type": "object"}},
                permission_scope="write",
            ),
            _module(
                "hubspot.company.update",
                "action",
                "Update an approved CRM company.",
                required=("company_id", "properties"),
                properties={"company_id": _TEXT, "properties": {"type": "object"}},
                permission_scope="write",
            ),
        ],
    },
}

# Resource-specific read-back operations require explicit current and approved permissions.
for _slug, _name, _required, _properties in [
    ("airtable", "airtable.record.get", ("base_id", "table_id", "record_id"), {"base_id": _TEXT, "table_id": _TEXT, "record_id": _TEXT}),
    ("slack", "slack.message.get", ("channel", "ts"), {"channel": _TEXT, "ts": _TEXT}),
    ("hubspot", "hubspot.contact.get", ("contact_id",), {"contact_id": _TEXT, "properties": {"type": "array", "items": _TEXT}}),
    ("hubspot", "hubspot.company.get", ("company_id",), {"company_id": _TEXT, "properties": {"type": "array", "items": _TEXT}}),
    ("mailchimp", "mailchimp.member.get", ("list_id", "subscriber_hash"), {"list_id": _TEXT, "subscriber_hash": _TEXT}),
    ("mailchimp", "mailchimp.campaign.get", ("campaign_id",), {"campaign_id": _TEXT}),
]:
    NATIVE_CONNECTORS[_slug]["modules"].append(_module(_name, "search", "Read the exact recorded resource for outcome verification.",
        required=_required, properties=_properties, permission_scope="read"))

# Providers that use the operator-managed universal connector lifecycle. Their
# detailed manifest is eligible for planning only after it has been provisioned
# and verified backstage; normal users are never asked for transport details.
UNIVERSAL_PLANNING_CONNECTORS: dict[str, str] = {
    "salesforce": "Salesforce",
    "clickup": "ClickUp",
    "confluence": "Confluence",
    "meta-ads": "Meta Ads",
    "instagram": "Instagram",
    "linkedin": "LinkedIn",
    "figma": "Figma",
    "shopify": "Shopify",
    "stripe": "Stripe",
    "quickbooks": "QuickBooks",
    "pinterest": "Pinterest",
}


for _slug, _name in (("tiktok-zernio", "TikTok"), ("x-zernio", "X (Twitter)")):
    NATIVE_CONNECTORS[_slug] = {
        "schema_version": "1.1", "catalog_version": 1, "provider_type": "zernio",
        "name": _name, "description": "Read the connected social account and its published posts.",
        "base_url": "https://zernio.com/api/v1", "identity": {"provider": _slug},
        "modules": [
            _module("zernio.account.get", "search", "Read the verified social account connected to this AURA workspace.", permission_scope="read"),
            _module("zernio.posts.list", "search", "Read the connected account's published posts returned by the platform. Results may be bounded or cached; this does not promise complete history.", permission_scope="read"),
        ],
    }


def _composio_manifest(slug: str) -> dict[str, Any]:
    from .composio_google import ADS, EXTENDED, INDIVIDUAL, PROVIDERS
    customer = {"type": "string", "pattern": "^[0-9]{10}$"}
    if slug == ADS:
        modules = [
            _module("google-ads-composio.accounts.list", "search", "List accessible Google Ads accounts.", permission_scope="read"),
            _module("google-ads-composio.campaigns.list", "search",
                    "Read Google Ads campaign performance for the last 30 days, up to 100 campaigns.",
                    required=("customer_id",), properties={"customer_id": customer, "login_customer_id": customer},
                    permission_scope="read"),
        ]
    else:
        modules = deepcopy(NATIVE_CONNECTORS["google"]["modules"]) + [
            _module("slides.presentation.get", "search", "Read a Google Slides presentation.",
                    required=("presentation_id",), properties={"presentation_id": _TEXT}, permission_scope="read"),
            _module("analytics.properties.list", "search", "List Google Analytics accounts and GA4 properties.",
                    permission_scope="read"),
            _module("analytics.traffic.report", "search", "Read GA4 daily sessions and active users for the last 30 days.",
                    required=("property_id",), properties={"property_id": _TEXT}, permission_scope="read"),
        ]
    if slug in EXTENDED:
        modules = [module for module in modules if module["name"] == "google.identity.get"] + [
            _module(EXTENDED[slug][3], "search", "List accessible " + EXTENDED[slug][1] + " resources.", permission_scope="read"),
        ]
    if slug == "youtube-composio":
        modules.append(_module("youtube.playlists.list", "search", "List your YouTube playlists.", permission_scope="read"))
    if slug == "google-search-console-composio":
        modules.append(_module("search-console.performance.query", "search", "Read daily search performance for an authorized property over the last 30 days.",
                               required=("site_url",), properties={"site_url": _TEXT}, permission_scope="read"))
    if slug in INDIVIDUAL:
        prefix = PROVIDERS[slug][2].removeprefix("composio_").removesuffix("_auth_config") + "."
        modules = [module for module in modules if module["name"].startswith(prefix)
                   or module["name"] == "google.identity.get"
                   or (slug == "google-sheets-composio" and module["name"] == "drive.spreadsheet.resolve")]
    return {"schema_version": "1.1", "catalog_version": 1, "provider_type": "composio",
            "identity": {"provider": slug}, "name": PROVIDERS[slug][1],
            "description": PROVIDERS[slug][3], "base_url": "provider-managed", "modules": modules}


def native_manifest(slug: str) -> dict[str, Any]:
    definition = NATIVE_CONNECTORS.get(slug)
    if slug.endswith("-composio"):
        from .composio_google import PROVIDERS
        if slug in PROVIDERS:
            definition = _composio_manifest(slug)
    if not definition:
        raise NativeConnectorError(f"Unknown native connector: {slug}")
    manifest = deepcopy(definition)
    modules = manifest.pop("modules")
    from .operation_contracts import enrich_operation
    manifest["capabilities"] = [enrich_operation(module) for module in modules]
    return manifest


def current_capability_manifest(slug: str, stored: dict[str, Any] | None) -> dict[str, Any]:
    """Use the contract for the backend that owns this verified connection."""
    from . import desktop_estimating

    if slug in desktop_estimating.PROVIDERS:
        # Catalog descriptions contain no workstation identity. Preserve the
        # verified connection's binding; only preflight can grant execution.
        return stored or desktop_estimating.manifest(slug)
    if stored:
        capabilities = stored.get("capabilities") or []
        is_signed_network_contract = stored.get("provider_type") in {
            "connector_sdk",
            "pipedream",
        } or any(
            (item.get("metadata") or {}).get("connector_broker")
            or (item.get("metadata") or {}).get("connector_engineer")
            for item in capabilities
            if isinstance(item, dict)
        )
        if is_signed_network_contract:
            return stored
    try:
        return native_manifest(slug)
    except NativeConnectorError:
        return stored or {}


def native_operations(slug: str) -> list[str]:
    return [item["name"] for item in native_manifest(slug)["capabilities"]]


def _direct_meta_configured() -> bool:
    from .config import get_settings
    settings = get_settings()
    return bool(settings.meta_client_id and settings.meta_client_secret.get_secret_value())


def planning_catalog(connected_slugs: set[str] | None = None) -> list[dict[str, Any]]:
    """Expose catalog capabilities for proposals without granting execution access."""
    from . import desktop_estimating

    connected = connected_slugs or set()
    native = [
        {
            "slug": slug,
            "name": definition["name"],
            **({"canonical_provider": "meta-ads"} if slug == "meta-ads-direct" else {}),
            "kind": definition["provider_type"],
            "allowed_operations": native_operations(slug),
            "connected": slug in connected,
        }
        for slug, definition in NATIVE_CONNECTORS.items()
        if slug != "meta-ads-direct" or slug in connected or _direct_meta_configured()
    ]
    universal = [
        {
            "slug": slug,
            "name": name,
            "kind": "universal",
            "allowed_operations": ["api.request"],
            "connected": slug in connected,
        }
        for slug, name in UNIVERSAL_PLANNING_CONNECTORS.items()
        if slug in connected
    ]
    return native + universal + desktop_estimating.planning_catalog(connected)


def public_catalog(slug: str) -> dict[str, Any]:
    manifest = native_manifest(slug)
    return {
        "slug": slug,
        "display_name": manifest["name"],
        "catalog_version": manifest["catalog_version"],
        "modules": [
            {
                "name": item["name"],
                "type": item["module_type"],
                "description": item["description"],
                "permission_scope": item["permission_scope"],
                "requires_approval": item["requires_approval"],
                "input_schema": item["input_schema"],
            }
            for item in manifest["capabilities"]
        ],
    }


def _workflow_reference(value: Any) -> bool:
    return isinstance(value, str) and bool(
        re.fullmatch(
            r"\{\{\s*(?:inputs|vars|steps)\.[a-zA-Z0-9_.\-\[\]'\" ]+\s*\}\}",
            value,
        )
    )


def _validate_value(schema: dict[str, Any], value: Any, path: str) -> None:
    # A full workflow reference is a typed value that will be resolved before
    # provider dispatch. Permit it during plan compilation even when the target
    # contract expects an array/object; runtime validation rejects unresolved or
    # wrongly typed results again before any capability call.
    if _workflow_reference(value):
        return
    schema_type = schema.get("type")
    if isinstance(schema_type, list):
        # JSON Schema permits unions such as ["string", "null"]. Check
        # each branch with the same constraints, including nested fields.
        for candidate in schema_type:
            try:
                _validate_value({**schema, "type": candidate}, value, path)
                return
            except NativeConnectorError:
                continue
        raise NativeConnectorError(f"{path} does not match any permitted type")
    type_checks = {
        "object": dict,
        "array": list,
        "string": str,
        "integer": int,
        "number": (int, float),
        "boolean": bool,
        "null": type(None),
    }
    expected = type_checks.get(schema_type)
    if expected and (not isinstance(value, expected) or schema_type in {"integer", "number"} and isinstance(value, bool)):
        raise NativeConnectorError(f"{path} must be {schema_type}")
    if schema.get("format") == "date-time" and isinstance(value, str) and "{{" not in value:
        try:
            parsed = datetime.fromisoformat(value)
            if parsed.tzinfo is None or not re.fullmatch(r"\d{4}-\d{2}-\d{2}[Tt]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:[Zz]|[+-]\d{2}:\d{2})", value):
                raise ValueError("offset required")
        except ValueError as exc:
            raise NativeConnectorError(f"{path} must be RFC3339 date-time with explicit Z or timezone offset; never assume the user's timezone") from exc
    if "enum" in schema and value not in schema["enum"]:
        raise NativeConnectorError(
            f"{path} must be one of: {', '.join(map(str, schema['enum']))}"
        )
    if schema_type == "object" and isinstance(value, dict):
        missing = [
            name
            for name in schema.get("required", [])
            if name not in value or value[name] in (None, "")
        ]
        if missing:
            raise NativeConnectorError(
                f"{path} is missing required inputs: {', '.join(missing)}"
            )
        properties = schema.get("properties", {})
        unknown = set(value) - set(properties)
        if schema.get("additionalProperties") is False and unknown:
            raise NativeConnectorError(
                f"{path} received unknown inputs: {', '.join(sorted(unknown))}"
            )
        for name, item in value.items():
            if name in properties:
                _validate_value(properties[name], item, f"{path}.{name}")
    if schema_type == "array" and isinstance(value, list):
        maximum = schema.get('maxItems')
        if maximum is not None and len(value) > maximum:
            raise NativeConnectorError(f'{path} must contain at most {maximum} items')
        minimum = schema.get("minItems")
        if minimum is not None and len(value) < int(minimum):
            raise NativeConnectorError(f"{path} must contain at least {minimum} items")
        item_schema = schema.get("items")
        if item_schema:
            for index, item in enumerate(value):
                _validate_value(item_schema, item, f"{path}[{index}]")
    if schema_type == 'string' and isinstance(value, str) and '{{' not in value:
        minimum = int(schema.get('minLength', 0))
        maximum = int(schema.get('maxLength', len(value)))
        if len(value) < minimum:
            raise NativeConnectorError(
                f'{path} must contain at least {minimum} characters (received {len(value)})'
            )
        if len(value) > maximum:
            raise NativeConnectorError(
                f'{path} must contain at most {maximum} characters (received {len(value)})'
            )
        if schema.get('pattern') and not re.search(schema['pattern'], value):
            raise NativeConnectorError(f'{path} has an invalid format')


def validate_module_arguments(manifest: dict[str, Any], operation: str, arguments: dict[str, Any]) -> None:
    module = next(
        (item for item in manifest.get("capabilities", []) if item.get("name") == operation),
        None,
    )
    if not module:
        raise NativeConnectorError(f"Module {operation!r} is not declared")
    _validate_value(module.get("input_schema", {"type": "object"}), arguments, operation)
    if operation in {"google-sheets.add-multiple-rows", "google-sheets.update-multiple-rows"}:
        from .sheet_quality import validate_row_payload

        try:
            validate_row_payload(operation, arguments)
        except ValueError as exc:
            raise NativeConnectorError(str(exc)) from exc
    if operation == "canva.presentation.create":
        from .presentation_content import validate_presentation_layout

        try:
            validate_presentation_layout(arguments)
        except ValueError as exc:
            raise NativeConnectorError(str(exc)) from exc


def _coerce_value(schema: dict[str, Any], value: Any) -> Any:
    """Coerce resolved workflow values to a connector's declared schema."""
    schema_type = schema.get("type")
    if schema_type == "string" and not isinstance(value, str):
        if isinstance(value, dict) and isinstance(value.get("summary"), str):
            return value["summary"]
        if isinstance(value, (dict, list)):
            return json.dumps(value, ensure_ascii=False, separators=(",", ":"))
        if value is not None:
            return str(value)
    if schema_type == "object" and isinstance(value, dict):
        properties = schema.get("properties", {})
        return {
            key: _coerce_value(properties.get(key, {}), item)
            for key, item in value.items()
        }
    if schema_type == "array" and isinstance(value, list):
        item_schema = schema.get("items", {})
        return [_coerce_value(item_schema, item) for item in value]
    return value


_SAFE_GENERATED_TEXT_FIELDS = {
    "body",
    "caption",
    "comment",
    "content",
    "description",
    "goal",
    "items",
    "message",
    "note",
    "period",
    "subject",
    "subtitle",
    "summary",
    "text",
    "title",
}


def _text_field_name(path: str) -> str:
    leaf = path.rsplit(".", 1)[-1]
    return re.sub(r"\[\d+\]$", "", leaf).casefold()


def _generated_text_can_be_truncated(schema: dict[str, Any], path: str) -> bool:
    policy = schema.get("x-aura-overflow")
    if policy == "truncate":
        return True
    if policy == "reject":
        return False
    if any(key in schema for key in ("const", "enum", "format", "pattern")):
        return False
    return _text_field_name(path) in _SAFE_GENERATED_TEXT_FIELDS


def _truncate_generated_text(value: str, maximum: int, minimum: int) -> str:
    """Fit model-authored prose without silently changing identifiers or user edits."""
    if maximum <= 0:
        return ""
    if len(value) <= maximum:
        return value
    if maximum == 1:
        return value[:1]
    prefix = value[: maximum - 1].rstrip()
    boundary = prefix.rsplit(None, 1)[0] if any(char.isspace() for char in prefix) else prefix
    if len(boundary) >= minimum and len(boundary) >= max(1, maximum // 2):
        prefix = boundary.rstrip(" ,.;:-")
    return f"{prefix[: maximum - 1].rstrip()}…"


def _normalize_planned_value(schema: dict[str, Any], value: Any, path: str) -> Any:
    """Normalize safe model-generated prose before the reviewable plan is frozen."""
    if _workflow_reference(value):
        return value
    schema_type = schema.get("type")
    if schema_type == "object" and isinstance(value, dict):
        properties = schema.get("properties", {})
        required = set(schema.get("required") or [])
        return {
            key: _normalize_planned_value(
                properties.get(key, {}), item, f"{path}.{key}"
            )
            for key, item in value.items()
            if not (item is None and key not in required
                    and _non_nullable_schema(properties.get(key, {})))
        }
    if schema_type == "array" and isinstance(value, list):
        item_schema = schema.get("items", {})
        return [
            _normalize_planned_value(item_schema, item, f"{path}[{index}]")
            for index, item in enumerate(value)
        ]
    if schema_type == "string" and isinstance(value, str) and "{{" not in value:
        maximum = schema.get("maxLength")
        if (
            isinstance(maximum, int)
            and len(value) > maximum
            and _generated_text_can_be_truncated(schema, path)
        ):
            return _truncate_generated_text(
                value, maximum, int(schema.get("minLength", 0))
            )
    return value


def _non_nullable_schema(schema: dict[str, Any]) -> bool:
    schema_type = schema.get("type")
    return (
        isinstance(schema_type, str) and schema_type != "null"
        and "anyOf" not in schema and "oneOf" not in schema
        and not schema.get("nullable", False)
    )


_ARGUMENT_ALIASES = {
    "city": "location",
    "place": "location",
    "forecast_date": "date",
    "project": "project_key",
    "project_id": "project_key",
    "issue": "issue_key",
}

_SCHEMA_ALIAS_GROUPS = (
    {"limit", "page_size", "max_results", "count"},
    {"cursor", "start_cursor", "after", "continuation"},
    {"query", "search", "search_query", "q"},
)


def _schema_argument_target(key: str, properties: dict[str, Any], operation: str = "") -> str:
    if key in properties:
        return key

    explicit = _ARGUMENT_ALIASES.get(key)
    if explicit in properties:
        return explicit

    compact_key = re.sub(r"[^a-z0-9]", "", key.lower())
    compact_matches = [
        property_name
        for property_name in properties
        if re.sub(r"[^a-z0-9]", "", property_name.lower()) == compact_key
    ]
    if len(compact_matches) == 1:
        return compact_matches[0]

    if operation.startswith("google-sheets.") and compact_key in {"sheetid", "spreadsheetid"}:
        # Broker operations use both names for the workbook. Only alias to a
        # single string field; worksheetId and numeric tab IDs never qualify.
        candidates = [name for name, schema in properties.items()
                      if re.sub(r"[^a-z]", "", name.lower()) in {"sheetid", "spreadsheetid"}
                      and schema.get("type") == "string"]
        if len(candidates) == 1:
            return candidates[0]

    if (operation in {"google-sheets.add-multiple-rows", "google-sheets.update-multiple-rows"}
            and compact_key in {"rows", "values"} and "rows" in properties):
        # Both names describe the same complete cell matrix. Never map record
        # objects, single-row actions or arbitrary provider inputs this way.
        return "rows"

    for aliases in _SCHEMA_ALIAS_GROUPS:
        if key not in aliases:
            continue
        candidates = [property_name for property_name in properties if property_name in aliases]
        if len(candidates) == 1:
            return candidates[0]

    return key


def _normalize_module_arguments(
    manifest: dict[str, Any],
    operation: str,
    arguments: dict[str, Any],
    *,
    normalize_generated_text: bool,
) -> dict[str, Any]:
    module = next(
        (item for item in manifest.get("capabilities", []) if item.get("name") == operation),
        None,
    )
    if not module:
        raise NativeConnectorError(f"Module {operation!r} is not declared")
    properties = module.get("input_schema", {}).get("properties", {})
    required = set(module.get("input_schema", {}).get("required") or [])
    normalized: dict[str, Any] = {}
    for key, value in arguments.items():
        snake_key = re.sub(r"(?<!^)(?=[A-Z])", "_", key).lower()
        target = _schema_argument_target(snake_key, properties, operation)
        if (normalize_generated_text and target == "rows"
                and operation in {"google-sheets.add-multiple-rows", "google-sheets.update-multiple-rows"}
                and properties.get(target, {}).get("type") == "string" and isinstance(value, list)):
            value = json.dumps(value, ensure_ascii=False, allow_nan=False)
        property_schema = properties.get(target, {})
        if (normalize_generated_text and value is None and target not in required
                and _non_nullable_schema(property_schema)):
            # Models often spell an omitted optional connector input as null.
            # Preserve required values and nullable fields, but do not block a
            # plan because an optional opaque ID such as folderId is absent.
            continue
        if target in normalized:
            raise NativeConnectorError(f"Duplicate values supplied for {target!r}")
        if properties.get(target, {}).get("format") == "date-time" and isinstance(value, str) and "{{" not in value:
            try:
                parsed = datetime.fromisoformat(value)
                if parsed.tzinfo is None:
                    # A labeled UTC query window is preferable to a blocked plan.
                    # Explicit offsets are preserved; this is not the user's timezone.
                    value = parsed.replace(tzinfo=UTC).isoformat()
            except ValueError:
                pass  # Normal validation explains genuinely invalid dates.
        if normalize_generated_text:
            value = _normalize_planned_value(
                properties.get(target, {}), value, f"{operation}.{target}"
            )
        normalized[target] = value
    from .google_ads_reporting import normalize_report_arguments

    try:
        normalized = normalize_report_arguments(operation, normalized, allow_references=True,
                                                normalize_full_history=normalize_generated_text)
    except ValueError as exc:
        raise NativeConnectorError(str(exc)) from exc
    validate_module_arguments(manifest, operation, normalized)
    return normalized


def normalize_module_arguments(
    manifest: dict[str, Any], operation: str, arguments: dict[str, Any]
) -> dict[str, Any]:
    """Normalize naming variants while preserving exact user/execution values."""
    return _normalize_module_arguments(
        manifest,
        operation,
        arguments,
        normalize_generated_text=False,
    )


def normalize_planned_module_arguments(
    manifest: dict[str, Any], operation: str, arguments: dict[str, Any]
) -> dict[str, Any]:
    """Fit safe generated prose to connector limits before review and approval."""
    if operation == "gmail.list":
        # Models sometimes attach Gmail GET response selectors to the list
        # request. List returns message IDs; it cannot accept these selectors.
        # The objective contract separately requires gmail.get when full
        # message content is needed, so discarding these hints cannot fabricate
        # a successful read or hide a requested action.
        arguments = {
            key: value for key, value in arguments.items()
            if key not in {"body_chars", "fields", "format"}
        }
    if operation == "calendar.list":
        # A model may copy Google's response projection into a Calendar read.
        # We return the complete event evidence needed for attendee filtering.
        arguments = {key: value for key, value in arguments.items()
                     if key != "fields"}
    return _normalize_module_arguments(
        manifest,
        operation,
        arguments,
        normalize_generated_text=True,
    )


def coerce_module_arguments(
    manifest: dict[str, Any], operation: str, arguments: dict[str, Any]
) -> dict[str, Any]:
    """Normalize resolved arguments and safely adapt values to declared types."""
    module = next(
        (item for item in manifest.get("capabilities", []) if item.get("name") == operation),
        None,
    )
    if not module:
        raise NativeConnectorError(f"Module {operation!r} is not declared")
    if operation == "report.compose":
        # ReportSource uses a local schema $ref. Validate resolved evidence
        # with its model so structured receipts become complete JSON strings
        # before the released string schema is checked. Do not summarize or
        # truncate provider evidence to fit the source bound.
        arguments = ReportRequest.model_validate(arguments).model_dump(mode="json", exclude_unset=True)
    properties = module.get("input_schema", {}).get("properties", {})
    coerced = {
        key: _coerce_value(properties.get(key, {}), value)
        for key, value in arguments.items()
    }
    validate_module_arguments(manifest, operation, coerced)
    return coerced

