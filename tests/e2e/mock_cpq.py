"""Mock Oracle CPQ site for end-to-end tests: static admin/commerce pages plus a small
subset of the CPQ REST API (shapes follow the Oracle CPQ REST guide samples).
REST calls need the session cookie set by the pages, like a real CPQ session."""
import functools
import http.server
import json
import threading
import urllib.parse
from pathlib import Path

SITE = Path(__file__).resolve().parent / "site"
CALC = '''// calcDiscount
discount = 0;
for line in line_process {
  limits = bmql("select pct from Discount_Limits where region = $region");
  if (line.qty > 100 and region == "EMEA") {
    discount = 35;
  }
}
return discount;'''
SCRIPTS = [
    {"scriptText": CALC, "path": "Util Library : util : calcDiscount", "dateAdded": "2026-11-01T08:00:00.000Z", "dateModified": "2026-11-20T10:00:00.000Z"},
    {"scriptText": 'ret = "";\nfor each in sLAPrice_array{\n\tret = ret + "WR11513~1~SLA~" + string(each) + "|^|";\n}\nreturn ret;',
     "path": "Configuration Recommended Item : allEquipment:vision:servers : Recommended Items Rule (SLA Parts)", "dateAdded": "2025-07-31T08:04:53.000Z", "dateModified": "2025-07-31T08:16:06.000Z"},
    {"scriptText": 'rows = bmql("select region from Region_Map");\nreturn "ok";', "path": "Commerce Library : oraclecpqo : setRegion", "dateAdded": "2026-01-01T00:00:00.000Z", "dateModified": "2026-02-01T00:00:00.000Z"},
]
FUNCTION = {"name": "Calc Discount", "variableName": "calcDiscount", "description": "Returns the discount for a region and quantity", "folderName": "util",
            "scriptText": CALC, "useTestScript": False, "returnType": {"value": 1, "displayValue": "String"},
            "parameters": [{"name": "qty", "dataType": {"value": 3, "displayValue": "Integer"}}, {"name": "region", "dataType": {"value": 2, "displayValue": "String"}}],
            "isReferred": True, "isOverridden": False, "links": [{"rel": "self", "href": "/rest/v19/bml/library/functions/calcDiscount"}]}
TABLES = [{"name": "Discount_Limits", "folder": {"name": "Pricing"}, "hasUndeployedChanges": False, "deployedDate": "11/20/2026 10:00 AM"},
          {"name": "Region_Map", "folder": {"name": "Data Tables"}, "hasUndeployedChanges": True}]
FIELDS = {"Discount_Limits": [{"name": "region"}, {"name": "pct"}, {"name": "approver_level"}], "Region_Map": [{"name": "country"}, {"name": "region"}]}
ROWS = {"Discount_Limits": [{"id": 1, "region": "EMEA", "pct": 30, "approver_level": "Director"}, {"id": 2, "region": "APAC", "pct": 25, "approver_level": "Manager"}],
        "Region_Map": [{"id": 1, "country": "DE", "region": "EMEA"}, {"id": 2, "country": "IN", "region": "APAC"}]}
TXN = {"_id": 12345, "transactionID_t": "Q-1001", "transactionName_t": "Acme renewal", "status_t": {"value": "created", "displayValue": "Created"},
       "totalOneTimeNetAmount_t": {"value": 12400, "currency": "USD"}, "approvalStatus_t": "Not submitted", "links": []}
LINES = [{"_document_number": 2, "_part_number": "SRV-100", "_price_quantity": 3, "links": []}, {"_document_number": 3, "_part_number": "SLA-GOLD", "_price_quantity": 1, "links": []}]
INTEGRATIONS = [{"id": 1, "name": "Salesforce", "variableName": "salesforce", "type": {"displayValue": "CRM"}}, {"id": 2, "name": "ERP Pricing REST", "variableName": "erpPricing", "type": {"displayValue": "REST"}}]
DOCS = [{"name": "Transaction", "variableName": "transaction"}, {"name": "Transaction Line", "variableName": "transactionLine"}]

calls = []  # (method, path) of every REST call seen
# Switches for the "real site" scenario: SSO (REST refuses the browser session and needs a
# CPQ user), a custom commerce process, and a library function kept in a folder.
MODE = {"require_basic": False, "basic": "Basic ZGV2LmludDpwdzEyMw==", "process": "Oraclecpqo", "maindoc": "Transaction"}
FOLDER_FN = dict(FUNCTION, name="Get Volume Pricing", variableName="getVolumePricing", folderName="pricing",
                 scriptText='tiers = bmql("select qty, price from Volume_Tiers");\nreturn "ok";',
                 links=[{"rel": "self", "href": "/rest/v19/bml/library/functions/pricing.getVolumePricing"}])
UNKNOWN = {"type": "about:blank", "title": "An unknown error has occurred. Please contact system administrator.", "status": 500}


class Handler(http.server.SimpleHTTPRequestHandler):
    extensions_map = dict(http.server.SimpleHTTPRequestHandler.extensions_map, **{".jsp": "text/html"})

    def __init__(self, *a, **k):
        super().__init__(*a, directory=str(SITE), **k)

    def log_message(self, *a):
        pass

    def end_headers(self):
        if not self.path.startswith("/rest/"):
            self.send_header("Set-Cookie", "JSESSIONID=mock-session; Path=/")
        super().end_headers()

    def _json(self, code, obj):
        body = json.dumps(obj).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _coll(self, items, q):
        off, lim = int(q.get("offset", 0)), int(q.get("limit", 1000))
        page = items[off:off + lim]
        return {"items": page, "offset": off, "limit": lim, "count": len(page), "hasMore": off + lim < len(items)}

    def _rest(self, method):
        u = urllib.parse.urlparse(self.path)
        q = dict(urllib.parse.parse_qsl(u.query))
        calls.append((method, u.path))
        if MODE["require_basic"]:
            if self.headers.get("Authorization") != MODE["basic"]:
                return self._json(401, {"title": "Unauthorized", "detail": "Authentication required"})
        elif "JSESSIONID=mock-session" not in (self.headers.get("Cookie") or ""):
            return self._json(401, {"title": "Unauthorized"})
        p = u.path
        tx = "/rest/v19/commerceDocuments%s%s" % (MODE["process"], MODE["maindoc"])
        if p.startswith("/rest/v19/commerceDocuments") and not p.startswith(tx):
            return self._json(500, UNKNOWN)
        if p == "/rest/v19/commerceProcesses/%s/documents" % (MODE["process"][0].lower() + MODE["process"][1:]):
            return self._json(200, self._coll(DOCS, q))
        if p.startswith("/rest/v19/commerceProcesses/"):
            return self._json(500, UNKNOWN)
        p = p.replace(tx, "/rest/v19/commerceDocumentsOraclecpqoTransaction")
        if p == "/rest/v19/bml/library/functions/getVolumePricing":
            return self._json(404, {"title": "Not Found", "detail": "Function getVolumePricing not found"})
        if p == "/rest/v19/bml/library/functions/pricing.getVolumePricing":
            return self._json(200, FOLDER_FN)
        if p == "/rest/v19/bml/library/functions" and "getVolumePricing" in q.get("q", ""):
            return self._json(200, self._coll([FOLDER_FN], q))
        if method == "POST" and p == "/rest/v19/bml/library/functions/actions/debug":
            b = json.loads(self.rfile.read(int(self.headers.get("Content-Length") or 0)) or b"{}")
            vals = {x["name"]: x.get("value") for x in b.get("parameters", [])}
            ret = "35" if int(vals.get("qty") or 0) > 100 and vals.get("region") == "EMEA" else "0"
            return self._json(200, {"returnData": ret, "scriptSize": "*** Compiled script size: %d bytes ***" % len(b.get("scriptText", ""))})
        if method != "GET":
            return self._json(405, {"title": "Method not allowed in mock"})
        if p == "/rest/v19/bml/scripts":
            term = json.loads(q.get("q", "{}")).get("scriptText", {}).get("$contains", "").lower()
            return self._json(200, self._coll([s for s in SCRIPTS if term in s["scriptText"].lower()], q))
        if p == "/rest/v19/bml/library/functions":
            return self._json(200, self._coll([FUNCTION], q))
        if p == "/rest/v19/bml/library/functions/calcDiscount":
            return self._json(200, FUNCTION)
        if p == "/rest/v19/datatables":
            return self._json(200, self._coll(TABLES, q))
        for t in FIELDS:
            if p == "/rest/v19/datatables/%s/fields" % t:
                return self._json(200, self._coll(FIELDS[t], q))
            if p == "/rest/v19/adminCustom%s" % t:
                return self._json(200, self._coll(ROWS[t], q))
        if p == "/rest/v19/integrationVendors":
            return self._json(200, self._coll(INTEGRATIONS, q))
        if p == "/rest/v19/commerceProcessSetups/oraclecpqo/integrations":
            return self._json(200, self._coll([], q))
        if p == "/rest/v19/commerceDocumentsOraclecpqoTransaction/12345":
            return self._json(200, TXN)
        if p == "/rest/v19/commerceDocumentsOraclecpqoTransaction":
            want = json.loads(q.get("q", "{}")).get("transactionID_t")
            return self._json(200, self._coll([TXN] if want == TXN["transactionID_t"] else [], q))
        if p == "/rest/v19/commerceDocumentsOraclecpqoTransaction/12345/transactionLine":
            return self._json(200, self._coll(LINES, q))
        return self._json(404, {"title": "Not found", "detail": p})

    def do_GET(self):
        if self.path.startswith("/rest/"):
            return self._rest("GET")
        return super().do_GET()

    def do_POST(self):
        return self._rest("POST") if self.path.startswith("/rest/") else self._json(405, {})

    def do_PATCH(self):
        return self._rest("PATCH")

    def do_PUT(self):
        return self._rest("PUT")

    def do_DELETE(self):
        return self._rest("DELETE")


def start(port):
    httpd = http.server.ThreadingHTTPServer(("127.0.0.1", port), Handler)
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    return httpd
