"""BEA's release schedule in the calendar (GDP, PCE, trade balance), and no doubles with the weekly feed. Nothing leaves this process."""
import os, sys, tempfile, time
from datetime import datetime
from pathlib import Path
os.environ.update(DATA_DIR=tempfile.mkdtemp(), ENGINE_GO="0")
sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "backend"))
import econ

def check(name, cond, extra=""):
    print(("PASS " if cond else "FAIL ") + name, "" if cond else extra)

def ics(*events, end="\r\n"):  # as BEA sends it: CRLF, commas escaped, long lines folded
    rows = ["BEGIN:VCALENDAR", "VERSION:2.0"]
    for name, start in events:
        line = "SUMMARY:" + name.replace(",", "\\,")
        rows += ["BEGIN:VEVENT", line[:66], *([" " + line[66:]] if line[66:] else []),
                 f"DTSTART;VALUE=DATE-TIME:{start}", "DURATION:PT30M", "END:VEVENT"]
    return end.join(rows + ["END:VCALENDAR", ""])

EVENTS = [
    ("GDP (Advance Estimate), 4th Quarter and Year 2026", "20270128T133000Z"),
    ("Personal Income and Outlays, December 2026", "20270128T133000Z"),
    ("U.S. International Trade in Goods and Services, December and Annual 2026", "20270204T133000Z"),
    ("GDP (Second Estimate) and Corporate Profits, 1st Quarter 2027", "20270527T123000Z"),
    ("GDP (Third Estimate), Industries, Corporate Profits, State GDP, and State Personal Income, 4th Quarter and Year 2026", "20270331T123000Z"),
    ("Gross Domestic Product, 4th Quarter and Year 2024 (Advance Estimate)", "20250130T133000Z"),
    ("GDP by County and Personal Income by County, 2026", "20271201T133000Z"),
    ("Gross Domestic Product by State and Personal Income by State, 1st Quarter 2025", "20250627T123000Z"),
    ("Gross Domestic Product for Puerto Rico, 2023", "20250710T140000Z"),
]
got = [(e["title"], datetime.fromtimestamp(e["ts"], econ.EASTERN).strftime("%Y-%m-%d %H:%M"), e["impact"]) for e in econ.parse_bea(ics(*EVENTS))]
want = [("GDP (Advance Estimate)", "2027-01-28 08:30", "High"), ("PCE · income & spending", "2027-01-28 08:30", "High"),
        ("Trade balance", "2027-02-04 08:30", "Medium"), ("GDP (Second Estimate)", "2027-05-27 08:30", "High"),
        ("GDP (Third Estimate)", "2027-03-31 08:30", "High"), ("GDP (Advance Estimate)", "2025-01-30 08:30", "High")]
check("GDP, PCE and trade at 8:30 New York, summer and winter; counties, states and Puerto Rico left out", got == want, got)
check("plain line ends read the same", econ.parse_bea(ics(*EVENTS, end="\n")) == econ.parse_bea(ics(*EVENTS)))

# the week it comes out the feed lists it too, with the forecast: once is enough
cal = econ.Calendar()
ts = (int(time.time()) // 60 + 1440) * 60
near, later = econ._make("GDP (Advance Estimate)", "USD", ts, "High", "BEA"), econ._make("GDP (Second Estimate)", "USD", ts + 28 * 86400, "High", "BEA")
feed = econ._make("Advance GDP q/q", "USD", ts, "High", "ff", "2.1%")
cal.events = {e["id"]: e for e in (near, later, feed)}
check("the weekly feed's copy wins", [e["title"] for e in cal.listing()] == ["Advance GDP q/q", "GDP (Second Estimate)"], cal.listing())
check("a trade planned on BEA's copy still finds its event", cal.get(near["id"]) is near)
