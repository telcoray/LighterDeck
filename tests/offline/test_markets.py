"""The market list read again while the server runs: new perps appear, known ones stay. Made-up Lighter answers."""
import asyncio, os, sys, tempfile
from pathlib import Path
os.environ.update(DATA_DIR=tempfile.mkdtemp(), ENGINE_GO="0")
sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "backend"))
import lighter_api

ok = []
def check(name, cond, extra=""):
    ok.append(bool(cond)); print(("PASS " if cond else "FAIL ") + name, "" if cond else extra)

class M:
    def __init__(self, d): self.id, self.symbol, self.name = d["market_id"], d["symbol"], None
    def apply_token(self, t): self.name = t["name"]
lighter_api.Market = M
D = lambda i, s, status="active", kind="perp": dict(market_id=i, symbol=s, status=status, market_type=kind)
api = lighter_api.LighterAPI.__new__(lighter_api.LighterAPI)
api.markets, listed, tokens_up = {}, [], True
async def get(path, params=None, headers=None):
    if "tokenlist" in path:
        if not tokens_up: raise RuntimeError("down")
        return {"tokens": [dict(market="PERPS", symbol=d["symbol"], name=d["symbol"].title()) for d in listed]}
    return {"order_book_details": listed}
api._get = get

listed = [D(1, "BTC"), D(2, "OLD"), D(3, "ETH/USDC", kind="spot")]
asyncio.run(api.load_markets())
check("start: the active perps", set(api.markets) == {1, 2}, api.markets)
listed = [D(1, "BTC"), D(2, "OLD", "inactive"), D(9, "NIGHT")]
asyncio.run(api.load_markets())
check("again: the new one is there, the stopped one still known", set(api.markets) == {1, 2, 9} and api.markets[9].name == "Night", api.markets)
listed, tokens_up = listed + [D(10, "TQQQ")], False
asyncio.run(api.load_markets())
check("names down: the new one comes anyway, the others keep theirs", set(api.markets) == {1, 2, 9, 10} and api.markets[1].name == "Btc", {k: m.name for k, m in api.markets.items()})
print("ALL PASS" if all(ok) else "FAILED")
sys.exit(0 if all(ok) else 1)
