"""Energy reports in the calendar: holidays, EIA's page or none, and no old copies left. Nothing leaves this process."""
import asyncio, os, sys, tempfile
from datetime import date, datetime
from pathlib import Path
os.environ.update(DATA_DIR=tempfile.mkdtemp(), ENGINE_GO="0")
sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "backend"))
import econ

def check(name, cond, extra=""):
    print(("PASS " if cond else "FAIL ") + name, "" if cond else extra)

def when(events, source, title):
    return [datetime.fromtimestamp(e["ts"], econ.EASTERN).strftime("%m-%d %H:%M") for e in events if e["source"] == source and e["title"] == title]

API, CRUDE = ("API", "API Weekly Statistical Bulletin"), ("EIA", "Crude Oil Inventories")
year = econ.energy_events(date(2027, 1, 1), date(2027, 12, 31))
api = when(year, *API)
# API's published 2027 schedule: every Tuesday but these Wednesdays
wed = [d for d in api if datetime.strptime("2027-" + d, "%Y-%m-%d %H:%M").weekday() == 2]
check("API's 2027 Wednesdays", wed == [f"{d} 16:30" for d in ("01-20", "02-17", "06-02", "07-07", "09-08", "10-13")], wed)
check("one API bulletin a week", len(api) == len(set(api)) == 52, len(api))
check("crude without EIA's page: Thursday noon after a Monday holiday", "01-21 12:00" in when(year, *CRUDE) and "01-20 10:30" not in when(year, *CRUDE))

nov = econ.energy_events(date(2026, 11, 9), date(2026, 11, 13))
check("a Wednesday holiday moves EIA, not API", when(nov, *CRUDE) == ["11-12 12:00"] and when(nov, *API) == ["11-10 16:30"], nov)

page = "<table><tr><td>January 15, 2027</td><td>January 22, 2027</td><td>Friday</td><td>11:00 a.m.</td><td>x</td></tr></table>"
jan = econ.energy_events(date(2027, 1, 18), date(2027, 1, 22), page)
check("EIA's page has the last word", when(jan, *CRUDE) == ["01-22 11:00"] and when(jan, *API) == ["01-20 16:30"], jan)

cal, answer = econ.Calendar(), page
async def fetch(s, url, as_json=False): return answer
cal._fetch = fetch
get = lambda: asyncio.run(cal._schedule(None, "u", "eia_crude.html"))
check("a good page is kept", get() == page)
answer = None
check("refused: the last good copy", get() == page)
answer = "<html>Access Denied</html>"
check("something else sent: the last good copy", get() == page)

answer = None
async def nothing(s, url, as_json=False): return None
cal._fetch = nothing
now = econ.time.time()
old = econ._make(API[1], "USD", now + 3 * 86400 + 61, "Low", "API")
mine = econ._make("Deribit thing", "USD", now + 3 * 86400, "Low", "ff")
cal.events = {e["id"]: e for e in (old, mine)}
asyncio.run(cal.refresh())
check("an old copy of a moved report goes, the rest stays", old["id"] not in cal.events and mine["id"] in cal.events)
check("the reports are there", len([e for e in cal.events.values() if e["source"] == "API"]) >= 15)
