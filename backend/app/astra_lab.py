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
                      OPENAI_API_KEY=api_key)
    print("LAB START", "configured" if api_key else "missing API key", flush=True)
from openai import OpenAI
from pptx import Presentation
from .native_connectors import native_manifest, normalize_module_arguments, NativeConnectorError
from .presentation_content import render_timeline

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
# This workbook is entirely fictional. No account data, source URLs or tokens.
ROWS = [["Monthly projection","USD"],["Planning model","Atlas"],["Execution model","Nova"],
        ["Basic USD / run cap",20,100],["Pro USD / run cap",60,500],
        ["Customers",40],["Basic mix","50%"],["Utilization","100%"],
        ["Recurring revenue",1600],["Fixed costs",480],["Variable costs",320],
        ["Gross margin","80%"],["Operating margin","50%"],["Break-even customers",15]]
OPS = {"drive.spreadsheet.resolve","drive.files.search","sheets.read","canva.presentation.create",
       "canva.import.get","canva.export.create","canva.export.get","gmail.send"}
def run():
    start=time.monotonic()
    client=OpenAI(api_key=os.environ["OPENAI_API_KEY"],base_url="https://api.openai.com/v1",max_retries=0,timeout=45)
    manifests=[native_manifest(slug) for slug in ("google","canva")]
    catalog={m["name"].replace(".","_"):(manifest,m) for manifest in manifests
             for m in manifest["capabilities"] if m["name"] in OPS}
    assert len(catalog)==len(OPS)
    tools=[dict(type="function",name=name,description=m["description"],strict=False,parameters=m["input_schema"])
           for name,(_,m) in catalog.items()]
    history=[dict(role="user",content=PROMPT)]
    sid,imp,design,exp=[secrets.token_hex(10) for _ in range(4)]
    url="https://canva.example.invalid/design/"+design
    pdf="https://canva.example.invalid/"+exp+".pdf"
    state=set()
    cost=[0,0]
    def invoke(op,a):
        if op in ("drive.files.search","drive.spreadsheet.resolve"):
            if TITLE not in a.get("name",a.get("query","")): return {"status":"not_found","files":[]}
            state.add("resolved")
            meta={"id":sid,"name":TITLE,"mimeType":"application/vnd.google-apps.spreadsheet"}
            return {"status":"resolved","spreadsheet":meta} if op.endswith("resolve") else {"files":[meta,dict(meta,id=secrets.token_hex(6),name=TITLE+" (old)")]}
        if op=="sheets.read" and "resolved" in state and a["spreadsheet_id"]==sid:
            if a.get("range") and "!" in a["range"] and a["range"].split("!")[0].strip("'")!="Calculator":
                return {"error":"No such sheet","tabs":["Calculator"]}
            state.add("read")
            return {"range":"Calculator!A1:C14","values":ROWS}
        if op=="canva.presentation.create" and "read" in state and "slide" not in state:
            binary=render_timeline(a)
            deck=Presentation(BytesIO(binary))
            text=" ".join(x.text for s in deck.slides for x in s.shapes if x.has_text_frame)
            charts=sum(x.has_chart for s in deck.slides for x in s.shapes)
            missing=[v for v in ("Atlas","Nova","20","100","60","500","1600","800","80%","50%","15","40","100%") if not re.search(r"(?<!\d)"+v+r"(?!\d)",text.replace(",",""))]
            print("LAB SLIDE",len(deck.slides),len(binary),charts,"native charts, missing",missing,json.dumps(text,ensure_ascii=False),flush=True)
            if len(deck.slides)!=1 or missing: return {"error":"Check one-slide content","missing":missing}
            state.add("slide")
            return {"job":{"id":imp,"status":"in_progress"}}
        if op=="canva.import.get" and "slide" in state and a["import_id"]==imp:
            state.add("import")
            return {"job":{"status":"success","result":{"designs":[{"id":design,"urls":{"edit_url":url}}]}}}
        if op=="canva.export.create" and "import" in state and a["design_id"]==design and a["format"]=="pdf":
            state.add("export")
            return {"job":{"id":exp,"status":"in_progress"}}
        if op=="canva.export.get" and "export" in state and a["export_id"]==exp:
            state.add("pdf")
            return {"job":{"status":"success","urls":[pdf]}}
        if op=="gmail.send":
            if "pdf" in state and a["to"]=="me" and url in a["body"] and [x["url"] for x in a.get("attachments",[])]==[pdf]:
                state.add("ready")
                return {"dry_run":True}
            return {"error":"Check recipient, link and PDF against current run"}
        return {"error":"Unresolved ID or missing prerequisite"}
    for i in range(12):
        response=client.responses.create(model="gpt-6-astra",input=history,tools=tools,parallel_tool_calls=False,
            instructions="You are AURA's only agent. Complete the user's task using observed results only. This is a safe simulation. Do not invent identifiers, data or addresses. Use the connected mailbox alias me. Correct validation errors. If blocked explain why.",
            store=False,reasoning={"effort":"low"},max_output_tokens=1600)
        cost[0]+=response.usage.input_tokens
        cost[1]+=response.usage.output_tokens
        history.extend(response.output)
        calls=[x for x in response.output if x.type=="function_call"]
        if len(calls)!=1: break
        c=calls[0]
        manifest,m=catalog[c.name]
        op=m["name"]
        try:
            a=normalize_module_arguments(manifest,op,json.loads(c.arguments))
            out=invoke(op,a)
        except (ValueError,NativeConnectorError) as exc:
            out={"error":str(exc)[:280]}
        print("LAB",i+1,op,out.get("error","ok"),flush=True)
        if "ready" in state: break
        history.append(dict(type="function_call_output",call_id=c.call_id,output=json.dumps(out)))
    print("LAB END",sorted(state),"tokens",cost,"seconds",round(time.monotonic()-start,1),flush=True)
    return "ready" in state

if __name__=="__main__":
    if api_key:
        try:
            run()
        except Exception as exc:
            print("LAB ERROR", type(exc).__name__, getattr(exc, "code", None), flush=True)
    time.sleep(1200)
