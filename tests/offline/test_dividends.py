"""Dividends in the calendar: made-up answers in Alpha Vantage's format, nothing leaves this process."""
import asyncio, json, logging, os, sys, tempfile, time
from datetime import date, timedelta
from pathlib import Path
from types import SimpleNamespace
os.environ.update(DATA_DIR=tempfile.mkdtemp(), ENGINE_GO="0", ALPHAVANTAGE_API_KEY="SECRETKEY", ALPHAVANTAGE_PER_DAY="3")
sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "backend"))
import dividends
import econ

dividends.PAUSE = dividends.RETRY = 0
logged = []
h = logging.Handler(); h.emit = lambda r: logged.append(r.getMessage())
logging.getLogger("dividends").addHandler(h)

def check(name, cond, extra=""):
    print(("PASS " if cond else "FAIL ") + name, "" if cond else extra)

def M(s, *c):
    return SimpleNamespace(symbol=s, categories=list(c))

D = lambda n: (date.today() + timedelta(days=n)).isoformat()
row = lambda ex, amount, pay="None": {"ex_dividend_date": ex, "declaration_date": "None", "record_date": "None", "payment_date": pay, "amount": amount}
markets = [M("AAPL", "STOCK"), M("SPY", "ETF"), M("US500", "ETF", "MAJOR"), M("TENCENT", "STOCK"), M("SKHYNIXUSD", "STOCK", "KRW"),
           M("ANT", "STOCK", "PRE_IPO"), M("QCOM"), M("BTC"), M("TSLA", "STOCK")]
check("US stocks and ETFs only, SPY first", dividends.symbols(markets) == ["SPY", "AAPL", "QCOM", "TSLA"], dividends.symbols(markets))

usual = [row(D(-90 * k), "0.25") for k in range(1, 6)]
answers = {"SPY": {"symbol": "SPY", "data": [row(D(5), "1.99", D(40))] + usual}, "AAPL": {"symbol": "AAPL", "data": [row(D(9), "3", "None")] + usual},
           "QCOM": {"symbol": "QCOM", "data": []}, "TSLA": {"Information": "API key as SECRETKEY: 25 requests per day"}}
asked = []

class Get:
    def __init__(self, sym): self.sym, self.status = sym, 200
    async def __aenter__(self): return self
    async def __aexit__(self, *a): pass
    async def json(self, content_type=None): return answers[self.sym]

class Session:
    def get(self, url, params, timeout): asked.append(params["symbol"]); return Get(params["symbol"])

d = dividends.Dividends(); d.markets = lambda: markets
asyncio.run(d.refresh(Session()))
check("no more than the day's requests", asked == ["SPY", "AAPL", "QCOM"], asked)
asyncio.run(d.refresh(Session()))
check("none left today", len(asked) == 3, asked)
d.store["used"] = 1
asyncio.run(d.refresh(Session()))
check("the next one read is the one never read; a refusal is tried once more, then ends the round", asked[3:] == ["TSLA", "TSLA"] and d.store["used"] == 3 and "TSLA" not in d.store["symbols"], (asked, d.store["used"]))
check("the key is never logged nor saved", logged and not any("SECRETKEY" in x for x in logged) and "SECRETKEY" not in dividends.STORE.read_text(), logged)
later = time.time() + 5 * 86400
check("payers again after a few days, the others later", d.due(later) == ["TSLA", "SPY", "AAPL"], d.due(later))
again = dividends.Dividends()
check("kept across restarts", set(again.store["symbols"]) == {"SPY", "AAPL", "QCOM"})

ev = {e["title"]: e for e in econ.dividend_events(d, date.today())}
spy, aapl = ev["SPY ex-dividend"], ev["AAPL ex-dividend"]
check("SPY's date moves US500 too, medium", spy["assets"] == ["sym:SPY", "sym:US500"] and set(spy["impact_by"].values()) == {"Medium"}, spy)
check("amount and payment day", spy["amount"] == 1.99 and spy["pays"] == D(40), spy)
check("a stock's unusual payout is high; no payment day yet", aapl["unusual"] and aapl["impact_by"] == {"sym:AAPL": "High"} and "pays" not in aapl, aapl)
check("an answer that is no list", dividends.parse({"Note": "x"}) is None and dividends.parse([]) is None and dividends.parse({"data": [{"amount": "None"}]}) == [])
json.dumps(list(ev.values()))

# the calendar itself: dividends don't wait for the other sources, and a silent Nasdaq is left alone after three days
import config
config.ALPHAVANTAGE_API_KEY = None  # nothing to ask: only what is kept
cal = econ.Calendar(); cal.dividends = d; cal.stock_symbols = lambda: {"AAPL"}
asyncio.run(cal.refresh_dividends())
asyncio.run(cal.refresh_dividends())
check("in the calendar, once each", sorted(e["title"] for e in cal.listing() if e["source"] == econ.DIVIDENDS and e["ts"] > time.time()) == ["AAPL ex-dividend", "SPY ex-dividend"])
tried = []
async def fetch(s, url, as_json=False):
    if "nasdaq" in url: tried.append(url)
cal._fetch = fetch
asyncio.run(cal.refresh())
check("three tries, then no more", len(tried) == 3, len(tried))
check("the other sources' round keeps the dividends", any(e["source"] == econ.DIVIDENDS for e in cal.listing()))
