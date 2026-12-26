"""The site's link preview card (frontend/og.png, 1200x630): the logo and the name on the Ice theme's ground;
and the About page's (frontend/og-about.png), with a piece of docs/screenshots/trade.png.

Drawn by backend/og.py, the same code and colours as each market's card:
  python tools/make_og.py
"""
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "backend"))
import og  # noqa: E402

for name, png in (("og.png", og.site_card()), ("og-about.png", og.about_card(ROOT / "docs" / "screenshots" / "trade.png"))):
    out = ROOT / "frontend" / name
    out.write_bytes(png)
    print("ok ->", out)
