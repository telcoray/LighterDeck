"""The GitHub repository's social preview (docs/social-preview.png, 1280x640): the logo, the name and what it
does on the left, the Trade screen (docs/screenshots/trade.png) on the right, in the site card's Ice colours.

Upload it by hand in the repository's Settings -> Social preview (GitHub has no API for it):
  python tools/make_repo_card.py
"""
import sys
from pathlib import Path

from PIL import Image, ImageDraw

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "backend"))
import og  # noqa: E402

og.W, og.H = 1280, 640
S, p, font = og.S, og._p, og._font

img = og._ground((900, 330), 520, 0.5)
d = ImageDraw.Draw(img)

# the Trade screen: the right-hand chart and the ticket, with rounded corners and a thin edge
shot = Image.open(ROOT / "docs" / "screenshots" / "trade.png").convert("RGB").crop((650, 128, 1600, 880))
w, h = 640, round(640 * shot.height / shot.width)
shot = shot.resize((w * S, h * S), Image.LANCZOS)
x, y = 592, (640 - h) // 2
mask = Image.new("L", shot.size, 0)
ImageDraw.Draw(mask).rounded_rectangle([0, 0, shot.width - 1, shot.height - 1], radius=16 * S, fill=255)
img.paste(shot, p(x, y), mask)
d.rounded_rectangle([p(x, y), p(x + w, y + h)], radius=16 * S, outline=(46, 60, 80), width=2 * S)

# the name and what it does
og._logo(d, 60, 150, 1.5)
d.text(p(66, 262), "LighterDeck", font=font("inter-700.ttf", 64), fill=og.TEXT)
for i, line in enumerate(["A trading terminal for", "Lighter perpetuals"]):
    d.text(p(68, 350 + i * 38), line, font=font("inter-600.ttf", 30), fill=og.TEXT2)
for i, line in enumerate(["Advanced orders · native SL / TP", "Pair trading · event calendar", "Paper trading · signed in your browser"]):
    d.text(p(68, 448 + i * 30), line, font=font("inter-600.ttf", 20), fill=og.MUTED)
d.text(p(68, 556), "lighterdeck.xyz", font=font("jetbrains-mono-500.ttf", 22), fill=og.GREEN)

out = ROOT / "docs" / "social-preview.png"
img.resize((og.W, og.H), Image.LANCZOS).save(out, "PNG", optimize=True)
print("ok ->", out)
