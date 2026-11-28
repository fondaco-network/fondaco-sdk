"""A solver's pricing as a webhook: the SDK posts each request here and signs what comes back.

Standard library only. Run it with `python3 pricer.py` (port 8080, or PORT=...).

The SDK sends {requestId, pair: {give, want}, giveAmount, minWantAmount, feeDecl, notional,
settlements} (amounts are base-unit strings, 6 decimals) and expects {"wantAmount": "..."}
or {"decline": true} within 250 ms. Whatever this answers, the SDK signs no more than its
bound (the relay's mid plus 2 % in the quickstart), so a bug here cannot overpay.
"""

import json
import os
from http.server import BaseHTTPRequestHandler, HTTPServer

# USDM per NIGHT as a ratio (0.05), and our spread. Integers only: amounts are money.
MID_NUM, MID_DEN = 5, 100
SPREAD_BPS = 50


def price(req):
    give = int(req["giveAmount"])
    fee_bps = req["feeDecl"]["protocolBps"] + req["feeDecl"]["appBps"]
    if req["pair"]["give"]["type"] == "SHIELDED":
        # Buy: USDM in (fees come out of it), NIGHT out at the mid less our spread.
        net = give - give * fee_bps // 10_000
        return net * MID_DEN // MID_NUM * (10_000 - SPREAD_BPS) // 10_000
    # Sell: NIGHT in, USDM out; the fees are paid on top of what the user receives.
    gross = give * MID_NUM // MID_DEN * (10_000 - SPREAD_BPS) // 10_000
    return gross * 10_000 // (10_000 + fee_bps)


class Handler(BaseHTTPRequestHandler):
    def do_POST(self):
        req = json.loads(self.rfile.read(int(self.headers.get("content-length", 0))))
        want = price(req)
        body = json.dumps({"wantAmount": str(want)} if want > 0 else {"decline": True}).encode()
        self.send_response(200)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, fmt, *args):
        pass


if __name__ == "__main__":
    port = int(os.environ.get("PORT", "8080"))
    print(f"pricer on http://127.0.0.1:{port}/price", flush=True)
    HTTPServer(("127.0.0.1", port), Handler).serve_forever()
