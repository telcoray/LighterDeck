<p align="center"><img src="docs/logo.svg" alt="LighterDeck" width="420"></p>

<p align="center">
  <a href="https://lighterdeck.xyz"><img src="https://img.shields.io/badge/try_it-lighterdeck.xyz-2bd9a4?style=flat-square&labelColor=0f141b" alt="try it: lighterdeck.xyz"></a>
  <a href="https://github.com/telcoray/LighterDeck/releases/latest"><img src="https://img.shields.io/github/v/release/telcoray/LighterDeck?style=flat-square&labelColor=0f141b&color=3c6296&label=release" alt="Latest release"></a>
  <a href="LICENSE"><img src="https://img.shields.io/github/license/telcoray/LighterDeck?style=flat-square&labelColor=0f141b&color=3c6296" alt="MIT license"></a>
  <img src="https://img.shields.io/badge/engine-Go-00add8?style=flat-square&labelColor=0f141b" alt="Order engine in Go">
  <img src="https://img.shields.io/badge/languages-EN%20%C2%B7%20IT%20%C2%B7%20%E4%B8%AD%E6%96%87%20%C2%B7%20%ED%95%9C%EA%B5%AD%EC%96%B4-8eabd0?style=flat-square&labelColor=0f141b" alt="English, Italiano, 中文, 한국어">
</p>

# LighterDeck

A trading terminal for the perpetual futures on [Lighter](https://lighter.xyz), Lighter Core and Lighter Robinhood, with server-side automations.

**Try it at [lighterdeck.xyz](https://lighterdeck.xyz)**: charts, the calendar per market, funding and paper trading on Lighter's live prices, no account needed. To trade for real, connect a Lighter API key there (it stays in your browser, which signs the orders) or run your own copy (below).

<p align="center"><a href="https://lighterdeck.xyz"><img src="docs/screenshots/trade.png" alt="The Trade screen: four charts and the order ticket with its SL and TP" width="100%"></a></p>
<p align="center">
  <img src="docs/screenshots/calendar.png" alt="The calendar of the events that move each market" width="49%">
  <img src="docs/screenshots/markets.png" alt="Every market with price, volume, open interest and funding" width="49%">
</p>

[Leggi in italiano](README.it.md) · The interface is available in English, Italian, Chinese (Simplified) and Korean (language menu in the top bar).

## Features

- **Advanced orders**: TWAP, scale, Chase Limit, Iceberg, basket and conditional orders, worked by an order engine in Go next to Lighter
- **Native SL / TP**: sent with the entry, as a price or a distance in % or $, with trailing stops and scaled exits
- **Up to four charts**: orders and alerts you drag on the chart, your fills, entry and liquidation; indicators, drawing tools and big trades in Advanced
- **An event calendar for each market**: macro data, energy reports, earnings, dividends, option expiries and exchange hours, and trades on the releases
- **Pair trading**: spread charts with z-score bands, both legs in one click
- **Paper trading**: the same screen with simulated money on live prices, no account needed
- **Your key stays with you**: orders are signed in your browser and go straight to Lighter

<details>
<summary><b>All features</b></summary>

| Area | What's there |
| --- | --- |
| Charts | 1, 2 or 4 charts (side by side or stacked) in your own time zone, 14 timeframes, OHLC legend, volume, entry, liquidation, open orders (SL/TP/limit, draggable to move them) and the managed stop moving on the chart, mark price, macro events, your fills (buy and sell arrows, details on hover), price alerts; each one can be turned on or off from **Elements**. Right-click a price for a limit, the ticket's SL/TP, the position's SL/TP or an alert; right-click a line to cancel that order, remove the alert, stop the trailing or close the position. **Advanced**, chart by chart, adds indicators (SMA, EMA, Bollinger, VWAP, RSI, MACD, ATR and Funding, with your own funding payments), drawing tools (trend line, horizontal and vertical line, rectangle, Fibonacci, ruler), big trades and liquidations as circles on the candles, the open position's tag on its entry line with its PnL and TP / SL handles to drag, a crosshair (off, normal or magnet) in step across the charts, and Binance Futures' price with its spread from Lighter in basis points, read by your browser directly |
| Markets | Live prices for every perpetual, mark/index, funding (click it for the hourly rate over a week, month and year, the next funding countdown, what your position pays and the 24H/1W/1M/3M history, with Binance Futures' funding beside it if you want), open interest, the funding of the last 6 hours (how many hours past 0.01%, and what the side that collects gets a day on $1,000) on the Markets page (with the market picker's tabs and categories), order book with spread (both sides, bids or asks; size in coin or USD; price grouping per market), Lighter's latest trades in their own panel (buys/sells, minimum size, liquidations only), market picker with search and categories (drag its edge or its market column to widen them); context badges in the market bar and on each chart: a high-impact event in the next hour, unusual funding (and whether your position pays it), the underlying exchange closed or about to close, your position close to liquidation |
| Orders | Market and limit, and under **Advanced**: conditional orders (a trigger price, then market or limit), TWAP (Lighter's own, or passive / mid / aggressive with limit orders worked by the engine), scale, Chase Limit and Iceberg (worked by the engine), Basket (market orders on several markets in one send) and RFQ. Post-only, reduce-only, size in USD / quantity / % of equity / $ risk to the stop with a slider, the leverage on a wheel between Long and Short, Cross or Isolated. A summary with margin, fees, estimated liquidation, the max slippage (click it to change it) and the result in $ at the TP and at the SL; limit price, SL, TP and trailing previewed on the chart while you fill in the ticket; orders and full closes confirmed with a second click, no pop-ups |
| Protection | Native SL/TP sent together with the entry (OTO/OTOCO), each set as a price or as a distance in % of margin (leverage included) or in $, and executed at market or as a stop-limit; a typed distance holds while the price moves; scaled exits (2 to 5 take-profit levels, each closing its share of the position, stop to breakeven once TP1 fills); TP and SL shown in the positions table and set or changed from there; partial close 25/50/75/100%, reverse, leverage and cross/isolated |
| Positions | Size with its unit, value, margin with the leverage, entry, mark, liquidation, PnL in $ and % of margin, funding since it opened, TP / SL (a small window with presets, a slider and the result in $) and trailing SL; the market name opens its chart. A PnL card to share for positions, pairs and closed trades, as a PNG or an animated GIF |
| Pair trading | Spread charts of one market over another (search "ETH/BTC", the **Spread** tab or **÷ Spread**), with z-score bands; the Spread tab ranks classic pairs by how stretched they are. On a spread chart the ticket buys one market and sells the other for the same dollar value, checking both legs first and offering to close the first if the second fails. The pair shows as one row (its own quantities, entry and current ratio, combined PnL, funding, nearer liquidation), closes in one click, and has an SL/TP on the ratio. The legend shows the hedge ratio β, the correlation and the half-life; Advanced adds a z-score pane, and the legs can be weighted by β instead of 50/50 |
| Alerts | Price alerts from a chart's right-click or the A key, as lines you can drag; a toast, a sound and a browser notification when the price reaches them, while LighterDeck is open |
| Paper trading | The same screen with simulated money on live prices: market and limit fills, SL/TP, scaled exits, trailing stop, hourly funding and liquidation run in the browser, and the time you were away is replayed from candles. Always on at lighterdeck.xyz, one switch on your own deck |
| Keyboard | B / S side, M / L order type, Enter to send, F close, H close half, R reverse, C cancel limits (the last four need a second press), A alert at the pointer, U funding details, 1–9 and 0 load your favourites into the selected chart, Shift+1–4 select the chart, [ ] or Ctrl with the arrows the timeframe (among those in the toolbar), / search, ? the full list; each key also shows in its button's tooltip |
| Risk (optional) | Off by default, each one switched on by itself: limits per order, per market and total exposure as a % of equity, daily loss as a % of the equity at 00:00 UTC (open positions included), leverage, number of positions, mandatory stop-loss, no reversals |
| Automations | Managed stop (initial, breakeven, trailing, in PnL % with the position's leverage) and trades on macro events (at the release time or on a range breakout, drawn on the chart), with a kill switch. They run in an order engine written in Go that follows the order book; on the public site one wallet signature turns them on |
| AI agents (MCP) | A read-only MCP server at `/mcp` (https://lighterdeck.xyz/mcp, https://rh.lighterdeck.xyz/mcp): Claude, ChatGPT or any MCP client reads markets, tickers, funding, order books, candles, funding history and the calendar, and previews an order with the ticket's numbers. No key, no account data, no orders |
| Calendar | Its own page with filters by market (a box that opens a panel like the market picker, with favourites of its own), type (macro, energy, earnings, dividends, crypto, yours), impact, period and text, plus a short list for the selected market next to the ticket. This week's economic events (Forex Factory), official BEA releases and Fed meetings, energy reports (EIA crude and gas storage with EIA's holiday schedule, API bulletin, Baker Hughes rig count), quarterly earnings of the stocks on Lighter and of the largest US companies (Nasdaq calendar, with EPS estimate), Deribit's monthly and quarterly BTC/ETH option expiries, your own events for any market (a token unlock, an upgrade), opening hours of the main exchanges with their holidays, half-days and lunch breaks; the calendar, the chart dots and event trades follow the selected market (oil reports for WTI and Brent, a stock's own earnings, the largest companies' earnings for the indices, both currencies for a forex pair) |
| Account | A page for everyone, paper included: equity, today's PnL, available margin, leverage and margin used; a PnL curve that leaves out deposits and withdrawals (or the equity curve with them marked), period stats (return, max drawdown, best and worst day, green and red days, volume), a PnL calendar where a click shows that day's trades, realized PnL and funding per market |
| History | Trades grouped by order or as single fills, realized PnL worked out from each fill |
| Links | Every page has its own address (`/trade/WTI`, `/calendar`, `/markets`, `/account`…): share a market (its link preview shows that market's chart, price and 24h change), bookmark a page, use the browser's back button |
| Look | Seven themes, English, Italian, Chinese and Korean, layout that works in narrow windows and on phones. Favourites in one row or wrapped, in your order or sorted by 24h change; a bell keeps the last 50 notifications; an eye hides your positions and balance from the screen |
| Your devices | With a Lighter API key, preferences (favourites, indicators, drawings, alerts, theme, language, ticket defaults) follow you across your devices on the same account — even when each device uses its own API key (authenticated via Lighter auth token and encrypted at rest on the server, or client-side AES-GCM when self-hosted without a vault key). **Manage keys** also lists your active Lighter API keys with editable device labels and warns if the same key is used on multiple devices |

</details>

```
frontend/   web page (HTML/CSS/JS, TradingView Lightweight Charts)
backend/    FastAPI: Lighter data, calendar, risk checks, order signing (official SDK)
engine/     the order engine in Go: every automation, next to Lighter
deploy/     systemd services, nginx site for the public instance, example configuration
tools/      link preview card (og.png), the repository's social preview (docs/social-preview.png), exchange sessions for the market hours (exchange_hours.json)
```

## Run it locally

```
python -m venv .venv
.venv\Scripts\pip install -r backend\requirements.txt
.venv\Scripts\python backend\main.py
```
Then open http://127.0.0.1:8200 (on macOS/Linux use `.venv/bin/` instead of `.venv\Scripts\`).

Without an API key the deck is read-only: charts, prices, order book and calendar all work.
To trade, click **Read-only** in the top bar and connect an API key: the server checks it with
Lighter and saves it in `data/credentials.json` (it is never sent back to the browser). A key set
in the server's env file takes precedence and can't be changed from the UI.

## On a server

The backend listens only on 127.0.0.1:8200. It is not exposed to the internet; reach it through an SSH tunnel:

```
ssh -N -L 8200:127.0.0.1:8200 user@your-server
```
Then open http://127.0.0.1:8200 on your computer.

One-time install:

```
adduser --system --group --home /opt/lighterdeck lighterdeck
mkdir -p /var/lib/lighterdeck /etc/lighterdeck && chown lighterdeck: /var/lib/lighterdeck
# copy backend/, frontend/, deploy/ to /opt/lighterdeck
python3 -m venv /opt/lighterdeck/.venv && /opt/lighterdeck/.venv/bin/pip install -r /opt/lighterdeck/backend/requirements.txt
cp /opt/lighterdeck/deploy/lighterdeck.env.example /etc/lighterdeck/lighterdeck.env   # then fill it in
chown root:lighterdeck /etc/lighterdeck/lighterdeck.env && chmod 640 /etc/lighterdeck/lighterdeck.env
cp /opt/lighterdeck/deploy/lighterdeck.service /etc/systemd/system/
systemctl daemon-reload && systemctl enable --now lighterdeck
```

Dividends in the calendar need a free [Alpha Vantage](https://www.alphavantage.co/support/#api-key) key in the env file
(`ALPHAVANTAGE_API_KEY`). The free plan reads 25 symbols a day, so the list fills in over a few days. Without a key they
are left out.

## Changelog

What is new goes on the site's Changelog page from `frontend/changelog.json`. A change people notice adds a line to the
first entry (`"v": null`, live since the latest release) in the same commit, in plain words: what it does for who trades,
not how it is made. A release gives that entry its version, `date`, `intro` and `tags`; the next change starts a new one.

## Tests

```
python tests/run_offline.py     # fakes instead of Lighter: nothing leaves your computer
python tests/testnet.py         # real orders on Lighter's testnet, no real money
cd engine && go test ./...      # the Go engine, with fakes
```

`tests/offline/test_go.py` runs the Go engine as the server does (build it first, see below) against a
fake Lighter on localhost, REST and websocket, and prints how long a new best price takes to become a
modified stop.

`tests/testnet.py` sends the smallest orders each market accepts through the same code the deck trades
with, and cleans up after itself: leverage with decimals, cross/isolated, limit orders moved and
cancelled, a market entry with SL and TP, conditional orders, TWAP, a basket, Chase and Iceberg on the
engine, RFQ, trades and funding history. It refuses to start on anything that isn't a testnet. Put a
testnet account's API key in `data/testnet.env` (git-ignored):

```
TESTNET_ACCOUNT_INDEX=...
TESTNET_API_KEY_INDEX=...
TESTNET_API_PRIVATE_KEY=...
```

Name one or more scenarios to run only those (`python tests/testnet.py limit twap`, `--list` for the names).

The browser-key path (orders signed in the page) has its own run, `tests/browser_testnet.js`. Start an
instance on the testnet with `LIGHTER_URL=https://testnet.zklighter.elliot.ai`, `PUBLIC_MODE=1` and
`BROWSER_TRADING=1`, connect the testnet key in the page, then in the browser console:

```
await (await import("/tests/browser_testnet.js")).run()
```

## Public site

With `PUBLIC_MODE=1` in the env file the deck runs as a public site (lighterdeck.xyz): it never loads
an API key, refuses every write request, and runs the trade screen in paper trading (simulated money,
kept in each visitor's browser). It greets first-time
visitors with a thin bar (link to this repository and to open a Lighter account, `REFERRAL_URL`)
and a residence check. Visitors from the United States, the United Kingdom and Canada, where Lighter
isn't available, see a page that says so (country from Cloudflare's `CF-IPCountry` header). Your own
calendar events stay in each visitor's browser. Run it as a separate instance from your personal deck.

Add `BROWSER_TRADING=1` and live trading comes first: each visitor connects their own Lighter API key,
which stays in their browser (orders are signed there with Lighter's official signer and go straight to
Lighter; the server never receives the key). Paper trading becomes a choice, one click under the ticket,
and is remembered per browser. `LD_VAULT_KEY` (a secret of your own, kept off the repository) also lets
visitors hand a second API key to the server, encrypted, for the automations that must run with the page
closed.

`INTEGRATOR_ACCOUNT_INDEX` (optional) attributes the orders sent through the deck to a Lighter partner account of yours.
Standard accounts are attributed at zero fee. Plus and Advanced accounts pay an integrator fee
(`INTEGRATOR_TAKER_FEE_BPS` and `INTEGRATOR_MAKER_FEE_BPS`, 1 bp each by default, at most 10) only after approving it
once with a wallet signature, which they can revoke on Lighter at any time.
Set both fees to 0 to only count volume: no account pays and no wallet signature is asked.
An account without an approval gets a zero-fee one, signed with its API key, so its orders are counted: from the browser,
the automations and a deck with its own key alike. On Plus and Advanced it counts what goes out before the fee is approved.

The automations run in LighterDeck's order engine, written in Go (`engine/`). It reacts to the order book of the
markets with an active rule (Lighter's `order_book` channel, an update every few milliseconds), moves a stop at most
once a second, and signs its orders with Lighter's official Go signer. The server starts it, sends it the keys over a
local connection (127.0.0.1, a token made up at each start) and starts it again if it stops. Build it once, with
Go 1.26 or later:

```
cd engine && go build -o bin/ldengine ./cmd/ldengine      # bin/ldengine.exe on Windows
```

For a Linux server built on another computer: `GOOS=linux GOARCH=amd64 go build -o bin/ldengine ./cmd/ldengine`
(`GOARCH=arm64` on an ARM server). `engine/bin/` is git-ignored, so copy the binary next to the code when you deploy,
and again whenever `engine/` changes. `ENGINE_GO_BIN` points to it elsewhere.

GitHub also builds it for Linux (amd64) whenever `engine/` changes, on the `engine-bin` branch. `deploy/update.sh`, run as
root on the public site's server, takes the latest code with the engine that matches it and restarts the sites.

The older Python engine (`backend/engine.py`) stays as a spare, with the same rules and the same `rules.json`: it runs
when `ldengine` isn't built, or with `ENGINE_GO=0`. With `ENGINE_FAST=1` it follows the order book too, instead of
looking every 3 seconds. `SERVER_LOCATION` (e.g. `Tokyo`) names where the server runs on the Automations page, next to
its measured latency to Lighter.

## MCP for AI agents

Every instance serves a read-only [MCP](https://modelcontextprotocol.io) server at `/mcp` (Streamable HTTP, JSON
replies, protocol versions 2025-03-26 to 2025-11-25), inside the same process: no extra service to run. Add
`https://lighterdeck.xyz/mcp` (or `https://rh.lighterdeck.xyz/mcp` for Lighter Robinhood) as a remote MCP connector in
Claude, ChatGPT or any MCP client; no key needed. For Claude Code:

```
claude mcp add --transport http lighterdeck https://lighterdeck.xyz/mcp
```

| Tool | What it returns |
| --- | --- |
| `list_markets` | Markets with mark, 24h change, funding, volume, open interest and leverage; by volume, gainers, losers or open interest; filter by text, asset type or minimum volume; `detail: full` for every field |
| `get_ticker` | One market: mark, 24h change, high and low, index, bid/ask, spread, hourly and annual funding, 24h volume, open interest in USD, precision |
| `get_funding_rates` | Current funding across markets, by size, highest or lowest |
| `get_economic_calendar` | Macro events, energy reports, earnings and dividends from the deck's calendar, by days and impact |
| `get_network_status` | Network, the server's round trip to Lighter, Lighter's API latency, feed freshness |
| `preview_order` | An order worked out as the ticket does, nothing sent: market, limit or scale; size in USD, quantity or $ risk at the stop; precision and minimums, margin, fee, estimated liquidation (isolated), worst price, SL/TP result in $ and % of margin, R:R, each scale level; a warning for a stop beyond liquidation; `ticket_url`, a link that opens the deck with the ticket filled in |
| `get_orderbook` | Top of the book, up to 25 levels (cached 2 s) |
| `get_candles` | OHLCV in any of the deck's 14 timeframes, up to 200 bars, with the change, high and low over them |
| `get_funding_history` | Hourly funding over up to 7 days, with average and sum (cached 5 min) |

Markets go by symbol or by a common name (`gold`, `bitcoin`, `S&P 500`); a name that fits none or several gets the likely
symbols back, never a guess. Replies come as text and as structured data (`outputSchema`); candles and funding history are
rows under one list of columns, to stay short.

A `ticket_url` only fills the ticket: the order goes out when you check it and confirm it in the deck, with your own leverage
and max slippage. The order sits after the `#` of the address, which browsers don't send to the server. An instance on
another network than mainnet needs `SITE_URL` to give these links.

It never sees an API key or an account and has no tool that writes. The first six answer from the data the server
already holds (no request to Lighter); the last three go through small caches, and what isn't cached counts:
20 requests to Lighter a minute per address, 40 for everybody. On top, 120 MCP messages a minute per address. Behind Cloudflare, install
`deploy/nginx-cloudflare-realip.conf` so nginx and the app see the visitor's address, not Cloudflare's, and pass it
as `X-Real-IP` (see `deploy/nginx-lighterdeck-public.conf`).

## Security

- Both kinds of Lighter API key work, the original ones and the ECDSA ones, in the browser, the server and the Go engine.
- A Lighter API key can open and close positions and withdraw to **your own** wallet, but it
  can't transfer funds to anyone else (that needs the wallet's signature). Use a dedicated API key
  index (e.g. 5), not the one the web app uses.
- Optional hard caps in the env file: `MAX_NOTIONAL_USD`, `MAX_ORDERS_PER_DAY` (empty = no cap).
  The risk limits on the Automations page are optional too: each applies only when ticked (saved in `data/limits.json`).
- The **Auto ON/OFF** button is the kill switch: when OFF the engine sends no orders.
  Stops already placed stay on Lighter.

## Automations

- **Managed stop** (per market): initial stop at -X% from entry, breakeven once the PnL reaches
  +Y%, trailing from the best price (active from a PnL of +W%). PnL % is measured on margin, so it
  includes the position's leverage, as in the positions table. The stop is never loosened.
  On Lighter it is a real reduce-only stop-loss order, so it stays in place even if the server goes down.
  The trailing distance is a PnL % by default, or a price %, a fixed $ amount or a multiple of ATR(14) on 15-minute candles.
  Turn it on straight from the order ticket (**Trailing stop**) or from the **Trailing** button on an open position.
- **Scaled exits**: **+ TP** in the ticket splits the take-profit into 2 to 5 levels, each a reduce-only
  order for its share of the position. A market entry places them at once; for a limit entry they go
  out once it fills. With **Stop to breakeven after TP1** the stop moves to the entry price when the first level fills.
  Those last two need Auto ON.
- **Pair SL/TP**: a stop-loss and a take-profit on a pair's ratio (long leg over short leg). Lighter can't
  trigger on a ratio, so LighterDeck checks it every 2 seconds while Auto is ON and closes both legs' pair
  quantities when one is reached.
- **Event trade**: long/short N seconds after the event, or a breakout of the range of the
  preceding minutes. The entry goes out with native SL/TP; trailing and breakeven then tighten the stop.
  With an optional widest spread, the entry waits up to 10 seconds for the spread to narrow, then gives up.
  Every automatic entry goes through the same checks as manual orders, including any risk limits you switched on.

The free calendar (Forex Factory) has times, impact, forecast and previous values, but **not the actual figure**.
Rules therefore react to the release time and to price movement, not to the published number.

## Design notes

[Order ticket design notes (Italian)](docs/order-ticket.it.md): inventory and open decisions for the final ticket.

## Credits

The link preview cards use the Inter and JetBrains Mono fonts (SIL Open Font License, licences in `backend/fonts/`).

Margin, liquidation price and SL/TP formulas (`frontend/formulas.js`), `multiplier` conversions
and SL/TP trigger validation are adapted from
[elliottech/lighter-ts](https://github.com/elliottech/lighter-ts), MIT License, Copyright (c) 2026 Elliot Technologies, Inc.

The language button's translate icon is from Google's [Material Symbols](https://github.com/google/material-design-icons) (Apache-2.0).

Charts by [TradingView Lightweight Charts](https://github.com/tradingview/lightweight-charts) (Apache-2.0).

Orders signed in the browser use Lighter's official signer, built unchanged from
[elliottech/lighter-go](https://github.com/elliottech/lighter-go) (Apache-2.0) to WebAssembly, with Go's `wasm_exec.js`
(BSD-style licence): see `frontend/signer/README.md`. The Go engine (`engine/`) links the same signer.

The Go engine's design took cues from Hyperway's Go backend, shared by its author.

## License

LighterDeck is released under the [MIT License](LICENSE).
