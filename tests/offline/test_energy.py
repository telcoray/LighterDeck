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

rig = when(econ.energy_events(date(2025, 12, 1), date(2027, 1, 31)), "Baker Hughes", "Baker Hughes Rig Count")
check("rig count: two days before Christmas and New Year", all(d in rig for d in ("12-23 13:00", "12-30 13:00")) and not any(d in rig for d in ("12-24 13:00", "12-25 13:00", "12-31 13:00")), rig)
check("rig count: the day before another Friday holiday", "06-18 13:00" in rig and "06-19 13:00" not in rig and "04-02 13:00" in rig and "11-25 13:00" in rig, rig)

answer = None
async def nothing(s, url, as_json=False): return None
cal._fetch = nothing
now = econ.time.time()
old = econ._make(API[1], "USD", now + 3 * 86400 + 61, "Low", "API")
mine = econ._make("Deribit thing", "USD", now + 3 * 86400, "Low", "ff")
cal.events = {e["id"]: e for e in (old, mine)}
asyncio.run(cal.refresh())
check("an old copy of a moved report goes, the rest stays", old["id"] not in cal.events and mine["id"] in cal.events)

# ---- the weekly feed: a release that moved or was called off leaves no old copy
item = lambda title, ts: {"title": title, "country": "USD", "date": datetime.fromtimestamp(ts, econ.timezone.utc).isoformat(), "impact": "High"}
base = int(now) + 86400
week = [item("A", base), item("CPI m/m", base + 7200), item("Z", base + 3 * 86400)]
async def feed(s, url, as_json=False): return week if url == econ.FF_FEEDS[0] else None
cal._fetch = feed
asyncio.run(cal.refresh())
cpi = next(e for e in cal.events.values() if e["title"] == "CPI m/m")
week[1] = item("CPI m/m", base + 86400)
asyncio.run(cal.refresh())
moved = [e for e in cal.events.values() if e["title"] == "CPI m/m"]
check("weekly feed: only the new date stays", len(moved) == 1 and moved[0]["ts"] == base + 86400, moved)

# ---- waiting event trades follow the calendar
class Eng:
    def __init__(self, *rules): self.rules, self.notes = {r["id"]: r for r in rules}, []
    def describe(self, r): return r["id"]
    def update_rule(self, i, p): self.rules[i].update(p)
    def note(self, msg, level="info", rule=None): self.notes.append(msg)
def rule(i, e, **k): return {"id": i, "type": "event_trade", "status": "waiting", "enabled": True, "event_id": e["id"], "event_ts": e["ts"], "event_title": f"{e['country']} {e['title']}", **k}
gone = econ._make("Called off", "USD", now + 86400, "High", "ff")
eng = Eng(rule("moved", cpi), rule("same", moved[0]), rule("gone", gone), rule("live", cpi, status="window"))
econ.follow_events(eng, cal)
R = eng.rules
check("a moved event: the trade goes with it, and says so", R["moved"]["event_ts"] == base + 86400 and R["moved"]["event_id"] == moved[0]["id"] and len(eng.notes) == 1, (R["moved"], eng.notes))
check("one already running is left alone", R["live"]["event_ts"] == cpi["ts"])
check("sources not all read yet: nothing is paused", R["gone"]["enabled"])
cal.complete = True
econ.follow_events(eng, cal)
check("an event that is gone: paused, not fired", not R["gone"]["enabled"] and R["same"]["enabled"] and R["moved"]["enabled"], R)
econ.follow_events(eng, cal)
check("said once", len(eng.notes) == 2, eng.notes)
far = econ._make("CPI m/m", "USD", base + 9 * 86400, "High", "ff")
eng = Eng(rule("far", far))
econ.follow_events(eng, cal)
check("more than half a week away is another release", eng.rules["far"]["event_ts"] == far["ts"] and not eng.rules["far"]["enabled"])
check("the reports are there", len([e for e in cal.events.values() if e["source"] == "API"]) >= 15)
