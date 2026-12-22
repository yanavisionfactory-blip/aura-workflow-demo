"""Isolated AURA experiment. Only OpenAI receives a network call. No production dispatch."""
import json, os, time, secrets, re
from io import BytesIO
if __name__ == "__main__":
    # No account, store, queue or service settings are needed for the test.
    from cryptography.fernet import Fernet
    api_key = os.environ.get("OPENAI_API_KEY", "")
    os.environ.clear()
    os.environ.update(SESSION_SIGNING_KEY=secrets.token_urlsafe(48),
                      CREDENTIAL_ENCRYPTION_KEY=Fernet.generate_key().decode(),
                      OPENAI_API_KEY=api_key, PLANNER_MODE="llm", WORKFLOW_MODEL="gpt-6-astra",
                      MANAGED_AGENTS_ENABLED="false", AGENT_MANAGED_EXECUTION_ENABLED="false",
                      OPENAI_AGENTS_DISABLE_TRACING="1")
    print("LAB START", "configured" if api_key else "missing API key", flush=True)
import asyncio
from .config import get_settings
from .native_connectors import native_manifest, planning_catalog
from .orchestrator import _create_compiled_plan, _connected_catalog_entry

TITLE = "AURA — Final Financial Projections Calculator"
PROMPT = f"""Find my Google Sheets document titled "{TITLE}" and analyze its financial projections.

Create a professional one-slide Canva presentation summarizing:

- AI model strategy
- Subscription prices and workflow limits
- Monthly revenue and operating costs
- Expected monthly profit and profit margins
- Break-even point
- Key financial assumptions

Use the actual figures from the spreadsheet and include a clear financial visualization.

Once the Canva presentation is ready, send an email to my Gmail address containing the Canva presentation link and the slide as a PDF attachment."""

async def test_planner():
    cfg=get_settings()
    assert cfg.workflow_model=="gpt-6-astra" and cfg.planner_mode=="llm"
    assert not cfg.managed_agents_enabled and not cfg.agent_managed_execution_enabled
    manifests={k:native_manifest(k) for k in ("google","canva")}
    by_slug={item["slug"]:item for item in planning_catalog(set(manifests))}
    connected=[]
    for slug,m in manifests.items():
        ops=[x["name"] for x in m["capabilities"]]
        account=dict(slug=slug,name="Google Workspace" if slug=="google" else "Canva",
                     canonical_provider=slug,kind="oauth",allowed_operations=ops,
                     granted_operations=ops,connected=True)
        connected.append(account)
        by_slug[slug]=_connected_catalog_entry(by_slug.get(slug,{}),account,m)
    print("LAB DIRECT",cfg.workflow_model,cfg.planner_mode,"managed=false execution_agent=false",len(by_slug))
    plan=await _create_compiled_plan(PROMPT,list(by_slug.values()),set(),manifests,
        request_prompt=PROMPT,connected_inventory=connected,input_values={})
    meta=plan.planning_artifacts
    print("LAB PLANNER",meta.get("planner_model"),meta.get("planner_recovery_mode"),meta.get("contract_repair_attempts"))
    for step in plan.steps:
        args=step.arguments or {}
        print("LAB STEP",step.step_key,step.tool_slug,step.operation,sorted(args),
              str(args.get("spreadsheet_id") or args.get("spreadsheetId") or "")[:120])
    print("LAB END preflight passed. No dispatch.")

if __name__=="__main__":
    try:
        if api_key:
            asyncio.run(test_planner())
    except Exception as exc:
        print("LAB ERROR",type(exc).__name__,getattr(exc,"code",None))
        if type(exc).__name__ in ("NativeConnectorError","ValueError","PlanPreflightError","SelectedToolError","PlanGraphValidationError"):
            print("LAB VALIDATION",str(exc)[:350])
    time.sleep(1200)
