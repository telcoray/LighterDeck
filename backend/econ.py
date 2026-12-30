"""Economic calendar.

Sources, merged:
- Forex Factory weekly JSON: this week's releases for every country, with impact,
  forecast and previous (no "actual" value).
- Official US schedules (BEA release calendar, Fed FOMC calendar): verified dates
  months ahead, so event rules can be planned beyond the current week.
  BLS (CPI, jobs) blocks automated requests, so those come from the weekly feed only.
- Energy: EIA crude inventories (Wednesday 10:30 New York) and gas storage (Thursday 10:30),
  with the holiday exceptions from EIA's own schedule pages; the API bulletin the evening
  before the EIA crude report; the Baker Hughes rig count (Friday 13:00).

- Earnings: Nasdaq's public earnings calendar, one request per weekday, kept for the stocks
  listed on Lighter and for US companies worth $300B or more (they move the indices). Nasdaq
  only says "before the open" or "after the close", so those times are approximate.

- Dividends: the ex-dividend dates of the US stocks and ETFs on Lighter (dividends.py), when there is a key for them.
  US500 and US100 show those of SPY and QQQ.

- China: the National Bureau of Statistics' yearly release calendar (CPI and PPI, PMI, the monthly
  activity data with GDP every quarter; 09:30 / 10:00 Beijing). The weekly feed has only China's PMIs,
  rated low; these releases move Chinese stocks, copper and oil, so they carry those assets.
- South Korea: the statistics ministry's yearly schedule (CPI, jobs, industrial output; 08:00 Seoul), the
  Bank of Korea's statistical calendar (GDP advance estimate) and its rate-decision dates, plus the trade data
  on fixed days (1st of the month, and exports for the first 20 days on the 21st). The weekly feed has no
  Korean releases. They move Korea's stocks, the EWY ETF and USDKRW: medium at most, high only for a rate
  decision on those markets.
- Ratings: the weekly feed rates a release for its own currency. A small economy's top releases (Canada,
  Australia, New Zealand, Switzerland) stay high for its own currency pairs and are medium elsewhere.

- Crypto: Deribit's monthly and quarterly BTC/ETH option expiries (last Friday, 08:00 UTC).
  Token unlocks and network upgrades have no free, reliable feed: those go in as the user's own
  events (data/custom_events.json), which can name any market.

Events that move one kind of asset rather than a currency carry `assets` (e.g. ["oil"],
["stock:NVDA", "index"]) and, when the impact differs per asset, `impact_by`; the UI matches
them to markets (WTI, BRENTOIL -> oil, NATGAS -> natgas, a stock -> its own earnings,
ETF/index markets -> the largest companies' earnings).

Rules react to the event *time* and to price action around it, not to the released number.
"""
import asyncio
import hashlib
import json
import logging
import re
import time
from datetime import date, datetime, timedelta, timezone
from zoneinfo import ZoneInfo

import aiohttp

import config
from dividends import SOURCE as DIVIDENDS, Dividends

log = logging.getLogger("econ")

FF_FEEDS = [
    "https://nfs.faireconomy.media/ff_calendar_thisweek.json",
    "https://nfs.faireconomy.media/ff_calendar_nextweek.json",
]
BEA_ICS = "https://www.bea.gov/news/schedule/ics/online-calendar-subscription.ics"
FOMC_PAGE = "https://www.federalreserve.gov/monetarypolicy/fomccalendars.htm"
EIA_WPSR_SCHEDULE = "https://www.eia.gov/petroleum/supply/weekly/schedule.php"
EIA_NGS_SCHEDULE = "https://ir.eia.gov/ngs/schedule.html"
NASDAQ_EARNINGS = "https://api.nasdaq.com/api/calendar/earnings?date={}"
EARNINGS_AHEAD_DAYS = 45
INDEX_MOVER_CAP = 300e9   # market cap from which a company's earnings matter for the indices
INDEX_HIGH_CAP = 1e12
# Nasdaq gives only the session; these are the usual release times, marked as approximate
EARNINGS_TIMES = {"time-pre-market": ((8, 0), "before the open"), "time-after-hours": ((16, 5), "after the close")}
CACHE = config.DATA_DIR / "calendar.json"
CUSTOM_FILE = config.DATA_DIR / "custom_events.json"
IMPACTS = ("High", "Medium", "Low")
REFRESH_SECONDS = 30 * 60          # the weekly feed asks for gentle polling
OFFICIAL_REFRESH_SECONDS = 12 * 3600
OFFICIAL_HORIZON_DAYS = 120
EASTERN = ZoneInfo("America/New_York")

# BEA releases worth trading around: (prefix of the ICS summary, our title, impact). The national GDP is
# "GDP (Advance Estimate), …" (before 2026 "Gross Domestic Product, …"): by county or by state is another release
BEA_RELEASES = [
    ("GDP (", "GDP", "High"),
    ("Gross Domestic Product,", "GDP", "High"),
    ("Personal Income and Outlays", "PCE · income & spending", "High"),
    ("U.S. International Trade in Goods and Services", "Trade balance", "Medium"),
]
MONTHS = {m: i for i, m in enumerate(
    ["January", "February", "March", "April", "May", "June", "July", "August",
     "September", "October", "November", "December"], 1)}


# China's official calendar (NBS): the list of yearly calendars, and the releases taken from them:
# (start of the row's name, our title, our title in a GDP month, impact)
NBS_LIST = "https://www.stats.gov.cn/english/PressRelease/ReleaseCalendar/"
NBS_RELEASES = [
    ("National Economic Performance", "Industrial production & retail sales", "GDP, industrial production & retail sales", "High"),
    ("Monthly Report on Consumer Price Index", "CPI & PPI", "CPI & PPI", "High"),
    ("Monthly Report on Purchasing Managers", "Manufacturing PMI", "Manufacturing PMI", "High"),
]
BEIJING = ZoneInfo("Asia/Shanghai")
CHINA_ASSETS = {"china": None, "oil": "Medium"}  # None: the release's own impact
SMALL_ECONOMIES = ("CAD", "AUD", "NZD", "CHF")

# South Korea's official calendars, and the releases taken from them: (start of the title, ours, impact in
# the list, impact on Korean markets)
MODS_SCHEDULE = "https://mods.go.kr/schdl.es?mid=a20301000000"
BOK_STATS = "https://www.bok.or.kr/eng/stats/statsPublictSchdul/listCldr.do?menuNo=400359"
BOK_MEETINGS = "https://www.bok.or.kr/eng/main/contents.do?menuNo=400020"
SEOUL = ZoneInfo("Asia/Seoul")
KOREA_RELEASES = [
    ("The Consumer Price Index", "CPI", "Low", "Medium"),
    ("The Economically Active Population Survey", "Unemployment rate", "Low", "Low"),
    ("Monthly Industrial Statistics", "Industrial production", "Low", "Low"),
    ("Real Gross Domestic Product", "GDP (advance estimate)", "Low", "Medium"),
]
MONTH_ABBR = {m: i for i, m in enumerate(["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"], 1)}


def korea_event(title, ts, impact, korea_impact, source, approx=False):
    e = _make(title, "KRW", ts, impact, source)
    e["assets"], e["impact_by"] = ["korea"], {"korea": korea_impact}
    if approx:
        e["approx"] = True
    return e


def _korea_release(name):
    return next((r for r in KOREA_RELEASES if name.startswith(r[0])), None)


def parse_mods(html):
    """The statistics ministry's yearly schedule: "<h3>2026 Schedule", then a row per release
    (month, title, "Nov. 03 (Tue.)", division). Released at 08:00 Seoul."""
    year = re.search(r"<h3>\s*(\d{4}) Schedule", html)
    out = []
    for tr in re.findall(r"<tr[^>]*>([\s\S]*?)</tr>", html) if year else []:
        cells = [re.sub(r"\s+", " ", re.sub(r"<[^>]+>", " ", c)).strip() for c in re.findall(r"<td[^>]*>([\s\S]*?)</td>", tr)]
        rel = len(cells) >= 3 and _korea_release(cells[1])
        day = rel and re.match(r"([A-Z][a-z]{2})\. (\d{1,2})", cells[2])
        if day:
            ts = datetime(int(year.group(1)), MONTH_ABBR[day.group(1)], int(day.group(2)), 8, 0, tzinfo=SEOUL).timestamp()
            out.append(korea_event(rel[1], ts, rel[2], rel[3], "Statistics Korea"))
    return out


def parse_bok_stats(html):
    """The Bank of Korea's statistical calendar: a row per release (date, Seoul time, title); GDP only."""
    out = []
    for day, hh, mm, title in re.findall(r"<td>(\d{4}-\d\d-\d\d)</td>\s*<td>(\d{1,2}):(\d\d)</td>[\s\S]*?<a[^>]*>([^<]+)</a>", html):
        rel = _korea_release(title.strip())
        if rel and "advance" in title:
            y, m, d = map(int, day.split("-"))
            out.append(korea_event(rel[1], datetime(y, m, d, int(hh), int(mm), tzinfo=SEOUL).timestamp(), rel[2], rel[3], "BoK"))
    return out


def parse_bok_meetings(html):
    """The Bank of Korea's rate decisions: a block per year ("2026 Jan. Feb. ... Jan.15 (Thu) Feb.26 (Thu) ...").
    The decision comes out around 10:00 Seoul."""
    text = re.sub(r"\s+", " ", re.sub(r"&nbsp;", " ", re.sub(r"<[^>]+>", " ", html)))
    out = []
    for year, block in re.findall(r"\b(20\d\d) ((?:(?!\b20\d\d\b).)*)", text):
        for mon, day in re.findall(r"\b([A-Z][a-z]{2})\.(\d{1,2}) \((?:Mon|Tue|Wed|Thu|Fri)\)", block):
            ts = datetime(int(year), MONTH_ABBR[mon], int(day), 10, 0, tzinfo=SEOUL).timestamp()
            out.append(korea_event("BoK rate decision", ts, "Medium", "High", "BoK", approx=True))
    return out


def korea_trade_events(start, end):
    """Trade data on fixed days, 09:00 Seoul: the month's trade balance on the 1st (even on a holiday), and
    the customs service's exports for the first 20 days on the 21st (the next weekday when it is a weekend)."""
    out = []
    y, m = start.year, start.month
    while date(y, m, 1) <= end:
        first = datetime(y, m, 1, 9, 0, tzinfo=SEOUL)
        out.append(korea_event("Trade balance", first.timestamp(), "Low", "Medium", "MOTIE", approx=True))
        d21 = date(y, m, 21)
        d21 += timedelta(days=(7 - d21.weekday()) % 7 if d21.weekday() >= 5 else 0)
        out.append(korea_event("Exports, first 20 days", datetime(d21.year, d21.month, d21.day, 9, 0, tzinfo=SEOUL).timestamp(),
                               "Low", "Low", "Korea Customs", approx=True))
        y, m = y + (m == 12), m % 12 + 1
    return out


def rate(e):
    """Our impact for a weekly-feed release (see the module notes)."""
    if e["country"] in SMALL_ECONOMIES and e["impact"] == "High":
        e["impact"], e["impact_ccy"] = "Medium", "High"
    elif e["country"] == "CNY":  # the private PMIs (RatingDog, ex-Caixin): Chinese markets, medium
        e["impact"] = "Medium" if e["impact"] == "Low" else e["impact"]
        e["assets"], e["impact_by"] = ["china"], {"china": e["impact"]}
    return e


def nbs_calendar_url(html, year):
    m = re.search(rf'href="([^"]+)"[^>]*>[^<]*Calendar of NBS in {year}', html) or re.search(
        rf'title="[^"]*Calendar of NBS in {year}"[^>]*href="([^"]+)"', html)
    return NBS_LIST + m.group(1).lstrip("./") if m else None


def parse_nbs(html, year):
    """China's releases from the NBS yearly calendar table: one row per release with a cell per month
    (empty ones span two rows), the times in the row under it."""
    rows = []
    for tr in re.findall(r"<tr[^>]*>([\s\S]*?)</tr>", html):
        cells = [(bool(re.search(r'rowspan="2"', attrs)), re.sub(r"\s+", " ", re.sub(r"<[^>]+>", " ", body)).strip())
                 for attrs, body in re.findall(r"<td([^>]*)>([\s\S]*?)</td>", tr)]
        rows.append(cells)
    out = []
    for i, cells in enumerate(rows):
        if len(cells) < 14 or i + 1 >= len(rows):
            continue
        name = cells[1][1]
        rel = next((r for r in NBS_RELEASES if name.startswith(r[0])), None)
        if not rel:
            continue
        times = [c[1] for c in rows[i + 1]]
        for month, (spans, text) in enumerate(cells[2:14], 1):
            days = re.findall(r"(\d{1,2})/[A-Za-z]", text)  # a month can have two ("4/Wed … 31/Tue")
            if spans or not days:
                continue  # no release that month
            clocks = re.findall(r"(\d{1,2}):(\d{2})", times.pop(0) if times else "")
            for n, day in enumerate(days):
                hh, mm = clocks[min(n, len(clocks) - 1)] if clocks else ("10", "00")
                ts = datetime(year, month, int(day), int(hh), int(mm), tzinfo=BEIJING).timestamp()
                title = rel[2] if month in (1, 4, 7, 10) else rel[1]
                e = _make(title, "CNY", ts, rel[3], "NBS")
                e["assets"] = list(CHINA_ASSETS)
                e["impact_by"] = {a: imp or rel[3] for a, imp in CHINA_ASSETS.items()}
                out.append(e)
    return out


# events that move a kind of asset, by title (the weekly feed lists them as low-impact USD)
ASSET_TITLES = [
    (("crude oil inventories", "api weekly statistical bulletin", "rig count", "opec"), "oil"),
    (("natural gas storage",), "natgas"),
]


def _assets(title):
    t = title.lower()
    return [asset for words, asset in ASSET_TITLES if any(w in t for w in words)]


def _event_id(e):
    return hashlib.sha1(f"{e['country']}|{e['title']}|{e['date']}".encode()).hexdigest()[:12]


def _make(title, country, ts, impact, source, forecast="", previous=""):
    e = {"title": title, "country": country, "date": datetime.fromtimestamp(ts, timezone.utc).isoformat(),
         "ts": int(ts), "impact": impact, "forecast": forecast, "previous": previous, "source": source}
    assets = _assets(title)
    if assets:
        e["assets"] = assets
    e["id"] = _event_id(e)
    return e


def parse_bea(ics):
    """Major BEA releases from the ICS subscription (folded lines unfolded first)."""
    text = re.sub(r"\n[ \t]", "", ics.replace("\r\n", "\n"))
    out = []
    for block in text.split("BEGIN:VEVENT")[1:]:
        summary = re.search(r"^SUMMARY:(.*)$", block, re.M)
        start = re.search(r"^DTSTART[^:]*:(\d{8}T\d{6})(Z?)$", block, re.M)
        if not summary or not start:
            continue
        name = summary.group(1).replace("\\,", ",").strip()
        for prefix, title, impact in BEA_RELEASES:
            if name.startswith(prefix):
                dt = datetime.strptime(start.group(1), "%Y%m%dT%H%M%S")
                dt = dt.replace(tzinfo=timezone.utc if start.group(2) else EASTERN)
                estimate = re.search(r"\((\w+ Estimate)\)", name)
                full = f"{title} ({estimate.group(1)})" if estimate and title == "GDP" else title
                out.append(_make(full, "USD", dt.timestamp(), impact, "BEA"))
                break
    return out


def parse_fomc(html):
    """FOMC rate decisions: 14:00 New York on the last day of each scheduled meeting."""
    out = []
    for section in re.split(r"<h4><a id=\"\d+\">", html)[1:]:
        year = re.match(r"(\d{4}) FOMC Meetings", section)
        if not year:
            continue
        year = int(year.group(1))
        rows = re.findall(
            r"fomc-meeting__month[^>]*><strong>([A-Za-z/]+)</strong></div>\s*"
            r"<div class=\"fomc-meeting__date[^>]*>([^<]+)</div>", section)
        for month, days in rows:
            m = re.match(r"\s*(\d+)(?:-(\d+))?(\*)?\s*$", days)
            if not m:  # e.g. "22 (notation vote)", unscheduled meetings
                continue
            last_month = month.split("/")[-1]
            if last_month not in MONTHS:
                continue
            day = int(m.group(2) or m.group(1))
            dt = datetime(year, MONTHS[last_month], day, 14, 0, tzinfo=EASTERN)
            title = "FOMC rate decision" + (" + projections" if m.group(3) else "")
            out.append(_make(title, "USD", dt.timestamp(), "High", "Fed"))
    return out


def _schedule_rows(html):
    """Table cells of an EIA schedule page, row by row, as plain text."""
    rows = []
    for tr in re.findall(r"<tr[^>]*>(.*?)</tr>", html, re.S | re.I):
        cells = [re.sub(r"\s+", " ", re.sub(r"<[^>]+>", " ", c)).strip()
                 for c in re.findall(r"<t[dh][^>]*>(.*?)</t[dh]>", tr, re.S | re.I)]
        if cells:
            rows.append(cells)
    return rows


def _day(text):
    m = re.search(r"([A-Z][a-z]+) (\d{1,2}), (\d{4})", text)
    return datetime(int(m.group(3)), MONTHS[m.group(1)], int(m.group(2))).date() if m and m.group(1) in MONTHS else None


def _clock(text):
    m = re.search(r"(\d{1,2}):(\d{2}) ?([ap])\.?m", text, re.I)
    if not m:
        return None
    h = int(m.group(1)) % 12 + (12 if m.group(3).lower() == "p" else 0)
    return h, int(m.group(2))


def _at(day, hm):
    return datetime(day.year, day.month, day.day, hm[0], hm[1], tzinfo=EASTERN).timestamp()


def _weekdays(start, end, weekday):
    """Dates between start and end (dates) that fall on `weekday` (Monday = 0)."""
    d = start + timedelta(days=(weekday - start.weekday()) % 7)
    while d <= end:
        yield d
        d += timedelta(days=7)


def _easter(year):
    """Gregorian Easter Sunday (anonymous algorithm)."""
    a, b, c = year % 19, year // 100, year % 100
    d, e = divmod(b, 4)
    g = (8 * b + 13) // 25
    h = (19 * a + b - d - g + 15) % 30
    i, k = divmod(c, 4)
    l = (32 + 2 * e + 2 * i - h - k) % 7
    m = (a + 11 * h + 22 * l) // 451
    month, day = divmod(h + l - 7 * m + 114, 31)
    return datetime(year, month, day + 1).date()


def _federal_holidays(year):
    """US federal holidays as observed: a Saturday's on Friday, a Sunday's on Monday."""
    def nth(month, weekday, n):
        first = date(year, month, 1)
        return first + timedelta(days=(weekday - first.weekday()) % 7 + 7 * (n - 1))
    out = {nth(1, 0, 3), nth(2, 0, 3), nth(9, 0, 1), nth(10, 0, 2), nth(11, 3, 4)}  # MLK, Presidents, Labor, Columbus, Thanksgiving
    out.add(date(year, 5, 31) - timedelta(days=date(year, 5, 31).weekday()))  # Memorial Day
    for d in (date(year, 1, 1), date(year, 6, 19), date(year, 7, 4), date(year, 11, 11), date(year, 12, 25)):
        out.add(d + timedelta(days={5: -1, 6: 1}.get(d.weekday(), 0)))
    return out


def _year_end_holidays(day):
    """Christmas and New Year's Day as observed, around `day`."""
    return {d + timedelta(days={5: -1, 6: 1}.get(d.weekday(), 0))
            for d in (date(day.year, 1, 1), date(day.year, 12, 25), date(day.year + 1, 1, 1))}


ENERGY_SOURCES = ("EIA", "API", "Baker Hughes")


def energy_events(start, end, wpsr_html=None, ngs_html=None):
    """EIA crude (Wednesday 10:30) and gas storage (Thursday 10:30) with EIA's holiday exceptions,
    the API bulletin on Tuesday 16:30 (Wednesday after a Monday or Tuesday holiday), Baker Hughes on Friday 13:00."""
    out = []
    # crude: exceptions keyed by the standard Wednesday (data week ending Friday + 5 days). EIA's page has the last
    # word; without it (it refuses some requests) its usual rule: a holiday by Wednesday moves it to Thursday noon
    crude_moves, api_late = {}, set()
    for wed in _weekdays(start, end, 2):
        holidays = _federal_holidays(wed.year)
        early = {wed - timedelta(days=1), wed - timedelta(days=2)} & holidays
        if early:
            api_late.add(wed)
        if early or wed in holidays:
            crude_moves[wed] = (wed + timedelta(days=1), (12, 0))
    for cells in _schedule_rows(wpsr_html or ""):
        if len(cells) >= 4 and _day(cells[0]) and _day(cells[1]) and _clock(cells[3]):
            crude_moves[_day(cells[0]) + timedelta(days=5)] = (_day(cells[1]), _clock(cells[3]))
    for wed in _weekdays(start, end, 2):
        day, hm = crude_moves.get(wed, (wed, (10, 30)))
        out.append(_make("Crude Oil Inventories", "USD", _at(day, hm), "Low", "EIA"))
        out.append(_make("API Weekly Statistical Bulletin", "USD", _at(wed if wed in api_late else wed - timedelta(days=1), (16, 30)), "Low", "API"))
    # gas: an alternate date replaces the standard Thursday of its own week (the earlier of two
    # alternates in the same week, e.g. after Christmas and before New Year, takes the week before)
    gas_moves = {}
    for cells in _schedule_rows(ngs_html or ""):
        if len(cells) >= 3 and _day(cells[0]) and _clock(cells[-2] if len(cells) > 3 else cells[2]):
            alt = _day(cells[0])
            thu = alt + timedelta(days=3 - alt.weekday())
            if thu in gas_moves:
                gas_moves[thu - timedelta(days=7)] = gas_moves[thu]
            gas_moves[thu] = (alt, _clock(cells[-2] if len(cells) > 3 else cells[2]))
    for thu in _weekdays(start, end, 3):
        day, hm = gas_moves.get(thu, (thu, (10, 30)))
        out.append(_make("Natural Gas Storage", "USD", _at(day, hm), "Low", "EIA"))
    # rig count: Friday 13:00, a day earlier when Friday is a holiday, Wednesday in Thanksgiving week. Around Christmas
    # and New Year it comes two days before the holiday (Dec 23, 2026 for Friday 25; Dec 30, 2025 for Thursday 1)
    for fri in _weekdays(start, end, 4):
        day = fri
        thanksgiving = datetime(fri.year, 11, 22).date()
        thanksgiving += timedelta(days=(3 - thanksgiving.weekday()) % 7)
        if fri == thanksgiving + timedelta(days=1):
            day = fri - timedelta(days=2)
        elif fri in _year_end_holidays(fri):
            day = fri - timedelta(days=2)
        elif fri - timedelta(days=1) in _year_end_holidays(fri):
            day = fri - timedelta(days=3)
        elif fri in _federal_holidays(fri.year) or fri == _easter(fri.year) - timedelta(days=2):
            day = fri - timedelta(days=1)
        out.append(_make("Baker Hughes Rig Count", "USD", _at(day, (13, 0)), "Low", "Baker Hughes"))
    return out


def _money(text):
    try:
        return float(re.sub(r"[^\d.]", "", text or "") or 0)
    except ValueError:
        return 0.0


def parse_earnings(day, data, stocks):
    """Earnings rows of one day: the stocks on Lighter, plus the largest companies for the indices."""
    out = []
    for r in ((data or {}).get("data") or {}).get("rows") or []:
        sym, cap = r.get("symbol", ""), _money(r.get("marketCap"))
        if sym not in stocks and cap < INDEX_MOVER_CAP:
            continue
        hm, when = EARNINGS_TIMES.get(r.get("time"), ((12, 0), "time not given"))
        e = _make(f"{sym} earnings", "USD", _at(day, hm), "Low", "Nasdaq",
                  r.get("epsForecast", ""), r.get("lastYearEPS", ""))
        e["assets"], e["impact_by"] = [], {}
        if sym in stocks:
            e["assets"].append(f"stock:{sym}")
            e["impact_by"][f"stock:{sym}"] = "High"
        if cap >= INDEX_MOVER_CAP:
            e["assets"].append("index")
            e["impact_by"]["index"] = "High" if cap >= INDEX_HIGH_CAP else "Medium"
        e["when"], e["name"], e["approx"] = when, r.get("name", ""), True
        out.append(e)
    return out


def dividend_events(dividends, since):
    """One event per ex-dividend date, at the open of that day: medium, high for a stock's unusually large one."""
    out = []
    for sym, r, big, moves in dividends.upcoming(since.isoformat()):
        e = _make(f"{sym} ex-dividend", "USD", _at(date.fromisoformat(r["ex"]), (9, 30)), "Low", DIVIDENDS)
        e["assets"] = [f"sym:{m}" for m in moves]
        e["impact_by"] = {a: "High" if big else "Medium" for a in e["assets"]}
        e["when"], e["approx"], e["amount"], e["unusual"] = "before the open", True, r["amount"], big
        if r["pay"]:
            e["pays"] = r["pay"]
        out.append(e)
    return out


def option_expiries(start, end):
    """Deribit BTC/ETH options: monthly on the last Friday at 08:00 UTC, quarterly in Mar/Jun/Sep/Dec."""
    out = []
    y, m = start.year, start.month
    while (y, m) <= (end.year, end.month):
        last = datetime(y + (m == 12), m % 12 + 1, 1).date() - timedelta(days=1)
        fri = last - timedelta(days=(last.weekday() - 4) % 7)
        if start <= fri <= end:
            quarterly = m in (3, 6, 9, 12)
            ts = datetime(fri.year, fri.month, fri.day, 8, 0, tzinfo=timezone.utc).timestamp()
            e = _make(f"Deribit BTC & ETH options expiry ({'quarterly' if quarterly else 'monthly'})", "", ts,
                      "Low", "Deribit")
            e["assets"] = ["sym:BTC", "sym:ETH"]
            e["impact_by"] = {a: "High" if quarterly else "Medium" for a in e["assets"]}
            out.append(e)
        y, m = y + (m == 12), m % 12 + 1
    return out


# Which events move a market: the same rules as marketFocus / eventFor / impactFor in frontend/app.js
CURRENCIES = ("USD", "EUR", "GBP", "JPY", "CHF", "CAD", "AUD", "NZD", "CNY", "HKD", "KRW")
MARKET_ASSETS = {"WTI": ["oil"], "BRENTOIL": ["oil"], "NATGAS": ["natgas"],
                 # China's data: its companies and copper (keep in step with MARKET_ASSETS in frontend/app.js)
                 **{s: ["china"] for s in ("BABA", "TENCENT", "XIAOMI", "BYD", "SMIC", "ZHIPU", "MINIMAX", "UNITREE",
                                           "CXMT", "POPMART", "XCU")},
                 # South Korea's data: its stocks, the EWY ETF and the won
                 **{s: ["korea"] for s in ("SAMSUNGUSD", "SKHYNIXUSD", "HYUNDAIUSD", "SKHY", "EWY", "USDKRW")}}
IMPACT_RANK = {"Low": 0, "Medium": 1, "High": 2}


# One-off events with no feed (a listing, a big IPO), added by hand to the shared calendar: (title, day,
# New York time, when, the markets they move with their impact). A listing's first trade comes some time
# after the open, with no fixed time: the event sits at the open, marked approximate.
NOTABLE = [
    ("Anthropic IPO: first day of trading on Nasdaq (ANT)", "2026-11-19", (9, 30), "",
     {"sym:ANTHROPIC": "High", "sym:ANT": "High"}),  # the pre-IPO market and the stock's own (listed on the day)
]


def merge_notable(events):
    """Put the hand-added events in, replacing any older copy of one (an edited time or source)."""
    fresh = {e["id"]: e for e in notable_events()}
    titles = {e["title"] for e in fresh.values()}
    for k in [k for k, e in events.items() if e["title"] in titles and k not in fresh]:
        del events[k]
    events.update(fresh)


def notable_events():
    out = []
    for title, day, hm, when, moves in NOTABLE:
        e = _make(title, "USD", _at(datetime.fromisoformat(day).date(), hm), "Medium", "Nasdaq IPO")  # high on the markets it moves
        e["assets"], e["impact_by"] = list(moves), dict(moves)
        e["approx"] = True
        if when:
            e["when"] = when
        out.append(e)
    return out


def market_focus(symbol, categories):
    fx = len(symbol) == 6 and symbol[:3] in CURRENCIES and symbol[3:] in CURRENCIES
    assets = [f"sym:{symbol}", *MARKET_ASSETS.get(symbol, []),
              *([f"stock:{symbol}"] if "STOCK" in categories else []), *(["index"] if "ETF" in categories else [])]
    return assets, ([symbol[:3], symbol[3:]] if fx else ["USD"])


def impact_for(e, assets, ccy):
    """The event's impact on a market, or None when it doesn't move it."""
    if e.get("assets"):
        mine = [a for a in e["assets"] if a in assets]
        return max(((e.get("impact_by") or {}).get(a, "High") for a in mine), key=IMPACT_RANK.get, default=None)
    return e.get("impact_ccy", e["impact"]) if e["country"] in ccy else None


FOLLOW_SECONDS = 3.5 * 86400  # a weekly report is never taken for the next week's


def follow_events(engine, calendar):
    """Waiting event trades keep to the calendar: one whose event moved goes with it, one whose event is gone is
    paused, so neither fires at an hour that no longer means anything. An event's id holds its date: a moved one
    has a new id, and is found by its title."""
    now = time.time()
    for r in list(engine.rules.values()):
        if (r.get("type") != "event_trade" or r.get("status") != "waiting" or not r.get("enabled", True)
                or r["event_ts"] <= now or calendar.get(r["event_id"])):
            continue
        same = [e for e in [*calendar.events.values(), *calendar.custom.values()]
                if f"{e['country']} {e['title']}" == r["event_title"] and abs(e["ts"] - r["event_ts"]) < FOLLOW_SECONDS]
        what = engine.describe(r)
        if same:
            e = min(same, key=lambda e: abs(e["ts"] - r["event_ts"]))
            old = r["event_ts"]
            engine.update_rule(r["id"], {"event_id": e["id"], "event_ts": e["ts"]})
            if e["ts"] != old:
                engine.note(f"{what}: the event moved, now {datetime.fromtimestamp(e['ts'], timezone.utc):%a %d %b %H:%M} UTC", "warning", r)
        elif calendar.complete:
            engine.update_rule(r["id"], {"enabled": False})
            engine.note(f"{what}: the event is no longer in the calendar, paused", "warning", r)


class Calendar:
    def __init__(self):
        self.events = {}  # id -> event
        self._official_at = 0
        self.complete = False  # every kind of source read since the start: an event not here is really gone
        self.dividends = Dividends()
        self.stock_symbols = lambda: set()  # set by main once the markets are loaded
        self.custom = {}  # the user's own events, kept apart from the feeds and never pruned
        if CACHE.exists():
            try:
                self.events = {e["id"]: e for e in json.loads(CACHE.read_text())}
            except Exception:
                log.warning("calendar cache unreadable, starting empty")
        merge_notable(self.events)  # at once, not only after the first refresh (which takes a while)
        if CUSTOM_FILE.exists() and not config.PUBLIC_MODE:  # the public site keeps visitors' events in their browser
            try:
                self.custom = {e["id"]: e for e in json.loads(CUSTOM_FILE.read_text())}
            except Exception:
                log.warning("custom events unreadable, starting empty")

    def get(self, event_id):
        return self.events.get(event_id) or self.custom.get(event_id)

    def add_custom(self, title, ts, markets, impact):
        """An event of the user's own: a token unlock, an upgrade, anything no feed covers."""
        title = (title or "").strip()
        if not 1 <= len(title) <= 80:
            raise ValueError("title")
        if impact not in IMPACTS:
            raise ValueError("impact")
        markets = sorted({m.strip().upper() for m in markets if m.strip()})
        e = _make(title, "", ts, impact, "custom")
        e["assets"] = [f"sym:{m}" for m in markets]
        e["impact_by"] = {a: impact for a in e["assets"]}
        e["markets"] = markets
        self.custom[e["id"]] = e
        CUSTOM_FILE.write_text(json.dumps(list(self.custom.values()), indent=1))
        return e

    def delete_custom(self, event_id):
        if self.custom.pop(event_id, None) is None:
            raise KeyError(event_id)
        CUSTOM_FILE.write_text(json.dumps(list(self.custom.values()), indent=1))

    def listing(self, days_back=1):
        now = time.time()
        rows = [e for e in [*self.events.values(), *self.custom.values()] if e["ts"] >= now - days_back * 86400]
        # an official release already listed by the weekly feed (same minute) is a duplicate
        ff = [e for e in rows if e.get("source", "ff") == "ff" and e["country"] == "USD"]
        weekly, weekly_titles = {e["ts"] // 60 for e in ff}, {(e["ts"] // 60, e["title"]) for e in ff}

        def duplicate(e):
            if _assets(e["title"]) and e.get("source") != "ff":  # an energy report: the same one in the weekly feed
                return (e["ts"] // 60, e["title"]) in weekly_titles
            return e.get("source") in ("BEA", "Fed") and e["ts"] // 60 in weekly  # official US releases
        rows = [e for e in rows if not duplicate(e)]
        for e in rows:  # also tags events cached before tags existed
            if _assets(e["title"]):
                e["assets"] = _assets(e["title"])
        return sorted(rows, key=lambda e: e["ts"])

    def next_for(self, symbol, categories, now=None):
        """The next event for a market: its own (an oil report, its earnings…) within 30 days first,
        then the next high-impact release, then a medium one in the coming week."""
        now = now or time.time()
        assets, ccy = market_focus(symbol, categories)
        upcoming = [(e, impact_for(e, assets, ccy)) for e in self.listing(days_back=0) if e["ts"] > now]
        own = [e for e, imp in upcoming if imp == "High" and e.get("assets") and e["ts"] < now + 30 * 86400]
        high = [e for e, imp in upcoming if imp == "High"]
        medium = [e for e, imp in upcoming if imp == "Medium" and e["ts"] < now + 7 * 86400]
        return (own or high or medium or [None])[0]

    async def _fetch(self, s, url, as_json=False):
        try:
            async with s.get(url, timeout=aiohttp.ClientTimeout(total=20)) as r:
                if r.status != 200:
                    log.info("calendar %s -> %s", url.rsplit("/", 1)[-1], r.status)
                    return None
                return await r.json(content_type=None) if as_json else await r.text()
        except Exception as e:
            log.warning("calendar fetch %s failed: %s", url, e)
            return None

    def _drop_old(self, mine, fresh):
        """Remove the events still to come that `mine` picks and their source no longer lists (ids in `fresh`)."""
        now = time.time()
        for k in [k for k, e in self.events.items() if e["ts"] > now and k not in fresh and mine(e)]:
            del self.events[k]

    async def _schedule(self, s, url, name):
        """An EIA schedule page, or the last good copy of it when EIA refuses or sends something else."""
        kept = config.DATA_DIR / name
        html = await self._fetch(s, url)
        if html and any(_day(cells[0]) for cells in _schedule_rows(html)):
            kept.write_text(html, encoding="utf-8")
            return html
        return kept.read_text(encoding="utf-8") if kept.exists() else None

    async def refresh(self):
        async with aiohttp.ClientSession(headers={"User-Agent": "LighterDeck/1.0 (personal calendar)"}) as s:
            weekly = 0
            for url in FF_FEEDS:
                week = {}
                for it in await self._fetch(s, url, as_json=True) or []:
                    ts = datetime.fromisoformat(it["date"]).timestamp()
                    if it["country"] == "CNY" and it["title"] in ("Manufacturing PMI", "Non-Manufacturing PMI"):
                        continue  # the official PMI comes from the NBS calendar
                    e = rate(_make(it["title"], it["country"], ts, it.get("impact", ""), "ff",
                                   it.get("forecast", ""), it.get("previous", "")))
                    e["date"] = it["date"]
                    e["id"] = _event_id(e)
                    week[e["id"]] = e
                if week:  # the week as it is now: a release that moved or was called off leaves no old copy
                    weekly += 1
                    first, last = min(e["ts"] for e in week.values()), max(e["ts"] for e in week.values())
                    self._drop_old(lambda e: e.get("source", "ff") == "ff" and first <= e["ts"] <= last, week)
                    self.events.update(week)

            if time.time() - self._official_at > OFFICIAL_REFRESH_SECONDS:
                horizon = time.time() + OFFICIAL_HORIZON_DAYS * 86400
                found = []
                bea = await self._fetch(s, BEA_ICS)
                if bea:
                    releases = parse_bea(bea)
                    if not releases:  # their format changed again: say so, nothing else would
                        log.warning("calendar: no GDP, PCE or trade balance found in BEA's schedule")
                    found += releases
                fomc = await self._fetch(s, FOMC_PAGE)
                if fomc:
                    found += parse_fomc(fomc)
                today = datetime.now(EASTERN).date()
                found += energy_events(today - timedelta(days=35), today + timedelta(days=OFFICIAL_HORIZON_DAYS),
                                       await self._schedule(s, EIA_WPSR_SCHEDULE, "eia_crude.html"),
                                       await self._schedule(s, EIA_NGS_SCHEDULE, "eia_gas.html"))
                found += option_expiries(today - timedelta(days=35), today + timedelta(days=OFFICIAL_HORIZON_DAYS))
                nbs_list = await self._fetch(s, NBS_LIST)
                for year in sorted({today.year, (today + timedelta(days=OFFICIAL_HORIZON_DAYS)).year}):
                    url = nbs_list and nbs_calendar_url(nbs_list, year)
                    page = url and await self._fetch(s, url)
                    if page:
                        found += parse_nbs(page, year)
                for url, parse in ((MODS_SCHEDULE, parse_mods), (BOK_STATS, parse_bok_stats), (BOK_MEETINGS, parse_bok_meetings)):
                    page = await self._fetch(s, url)
                    if page:
                        found += parse(page)
                found += korea_trade_events(today - timedelta(days=35), today + timedelta(days=OFFICIAL_HORIZON_DAYS))
                stocks = self.stock_symbols()
                if stocks:
                    silent = 0  # days in a row without an answer: Nasdaq refuses or hangs, and each try can take 20 seconds
                    for n in range(-35, EARNINGS_AHEAD_DAYS + 1):
                        day = today + timedelta(days=n)
                        if day.weekday() < 5:
                            data = await self._fetch(s, NASDAQ_EARNINGS.format(day), as_json=True)
                            silent = 0 if data else silent + 1
                            if silent == 3:
                                log.warning("earnings: Nasdaq doesn't answer, the ones already known stay")
                                break
                            found += parse_earnings(day, data, stocks)
                            await asyncio.sleep(0.3)  # one gentle request at a time
                if bea and fomc:
                    self._official_at = time.time()
                    self.complete = weekly > 0
                # earnings whose time or day changed (Nasdaq first says "time not given", later "after the close"):
                # the new copy has another id, so drop the old ones of the same company
                fresh = {e["id"] for e in found}
                reported = {e["title"] for e in found if e["source"] == "Nasdaq"}
                for k in [k for k, e in self.events.items()
                          if e.get("source") == "Nasdaq" and e["title"] in reported and k not in fresh]:
                    del self.events[k]
                # the energy reports are worked out whole every time: one that moved for a holiday leaves no old copy
                for k in [k for k, e in self.events.items() if e.get("source") in ENERGY_SOURCES and k not in fresh]:
                    del self.events[k]
                # BEA and the Fed give their whole schedule too
                for source in ("BEA", "Fed"):
                    if any(e["source"] == source for e in found):
                        self._drop_old(lambda e: e.get("source") == source, fresh)
                for e in found:
                    if time.time() - 35 * 86400 <= e["ts"] <= horizon:
                        self.events[e["id"]] = e
                log.info("official calendar: %d events", len(found))

        merge_notable(self.events)
        cutoff = time.time() - 35 * 86400  # keep ~5 weeks of history
        self.events = {k: v for k, v in self.events.items() if v["ts"] >= cutoff}
        CACHE.write_text(json.dumps(list(self.events.values())))

    async def refresh_dividends(self):
        """On its own, not after the other sources: a slow one doesn't hold the dividends back."""
        async with aiohttp.ClientSession(headers={"User-Agent": "LighterDeck/1.0 (personal calendar)"}) as s:
            await self.dividends.refresh(s)
        # made again every time from what is kept: a date that moved leaves no old copy
        self.events = {k: v for k, v in self.events.items() if v.get("source") != DIVIDENDS}
        self.events.update({e["id"]: e for e in dividend_events(self.dividends, datetime.now(EASTERN).date() - timedelta(days=35))})
        CACHE.write_text(json.dumps(list(self.events.values())))

    async def run_dividends(self):
        while True:
            try:
                await self.refresh_dividends()
            except Exception as e:
                log.warning("dividends not refreshed: %s", type(e).__name__)
            await asyncio.sleep(REFRESH_SECONDS)

    async def run(self):
        while True:
            await self.refresh()
            await asyncio.sleep(REFRESH_SECONDS)
