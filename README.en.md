# TradeLens

English · [简体中文](README.md)

A self-built K-line charting terminal. One engine, three shells: macOS desktop, browser, and mobile web.
The chart engine, coordinate system, indicators and drawing tools are all hand-written on Canvas 2D —
**no third-party charting library**; this is not a wrapper around charting_library, Lightweight Charts or ECharts.

> Quotes come from the public endpoints of Binance / OKX (crypto) and Eastmoney / Tencent
> (A-shares, Hong Kong, US, global indices). For technical research and personal chart reading only.
> Nothing here is investment advice.

---

## Five highlights

These five are the parts that were polished the hardest and are hardest to replace with something else.
They share one engine, one coordinate system and one bar cache — not five plugins bolted on, but five faces
of the same instrument.

### 1. VRVP: putting "who was the aggressor" on the price axis

A plain volume profile answers one question: **how much traded at this price**. It does not say whether that
volume was bought up or sold into — the same heavy node at 60k can be accumulation or distribution.

VRVP splits each price bin **into two segments**: sell in blue, buy in green, joined in one row.

| What you see | What it tells you |
| --- | --- |
| Buy segment much longer than sell | the level was built by **aggressive buying**; pullbacks tend to find support |
| Sell segment much longer than buy | the level was built by **aggressive selling**; rallies tend to stall |
| The two roughly equal | heavy two-way turnover, direction unresolved |

**How the split is computed** (`src/js/vprofile.js`, pure functions, unit-tested):

- visible bars are cut into `rows` price bins (default 120, range 50–250) spanning `[min(low), max(high)]`
- each bar's volume is **evenly distributed** across every bin its high–low range covers (TradingView's
  documented "evenly distributed" convention, not overlap-length weighted)
- buy/sell is split by `(close − low) / (high − low)`: a close near the high is almost all buy,
  a close near the low is almost all sell

> Stated plainly: this "aggressive" split is a **proxy** — it infers the aggressor's share from where the
> close sits inside the bar, not from exchange taker-by-taker data. Tick-level aggressor volume for crypto
> spot requires a paid feed; this keeps the metric keyless and stable.

**Two alignment modes** (`align`, affects only the split colouring):

- **flush left** (default): sell blue first, buy green second, forming two segments from the left edge;
  the outline is identical to the non-split rendering
- **centre-mirrored**: mirrored about the width midpoint — buy grows right, sell grows left, so the
  dominant side is obvious at a glance

Also included: **POC / value area** (densest price plus the 70% band), **quote-currency mode** (amount rather
than contract count), **log scale** (so high- and low-priced instruments share a frame without distortion),
and **HTF bucketing** (one profile per higher-timeframe segment, isolatable).

### 2. TWO dual-MA deduction price: computing *when* a moving average will turn

Moving averages lag, but their **turning points are computable**.

An SMA(n) is a sliding window: every bar a new value enters and the oldest leaves. That departing old value
is the *deduction price* — once price crosses it, the average's direction flips. So the number worth watching
is not where the average is now, but **where its deduction price sits**.

| Component | What it does |
| --- | --- |
| Dual MAs | SMA(20/60/120) solid + EMA(20/60/120) dashed, each toggleable |
| Three-colour candles | strong bull teal / strong bear dark / neutral silver — trend alignment dyed onto the candles |
| Deduction-price verticals | 20 dark / 60 red / 120 blue, bar-width, adjustable alpha (default 30%), never on the newest bar |
| Deduction shift | 0–40 bars, pushing the deduction price forward to see "how soon price will hit it" |
| Shift indicator | a vertical comparison dot between deduction price and current price |
| Gap detection | unfilled gaps within the last 200 bars, outlined with purple dashes |
| Projection shading | the deduction level plus its projected position N bars later (3–39, default 10), drawn beneath the candles |

So the workflow is not "look at the average and guess" but: **in three sessions the 60-period deduction price
will be at 61,200 — as long as price holds there, the 60-period direction will not turn.** All three periods
are plotted at once, so short, medium and long tripwires are visible together.

### 3. The long/short battlefield: trading is a sustained war

Third column on the right, following the active chart. **Blue = longs (buyers), red = shorts (sellers).**

It is not decorative animation — the frontline position is derived entirely from real quotes:

```
combat power = 0.25·p10 + 0.25·p60 + 0.15·i10 + 0.15·i60 + 0.20·ib
```

| Term | Meaning |
| --- | --- |
| `p10` / `p60` | 10-second / 1-minute price change, normalised |
| `i10` / `i60` | 10-second / 1-minute **aggressive traded value** (market orders) |
| `ib` | bid/ask depth thickness within ±0.5% of the book |

The three inputs stack into a frontline; each side's firing rate tracks its aggressive volume over the last
ten seconds. Every **real** large aggressive print turns into a shell / heavy shell / whale airstrike, sized
by traded value. "All-out offensive" and "decisive victory" only fire when combat power crosses a threshold
**and holds it for 20 seconds** — no flickering one-frame events.

The battle theme is data-driven too: synthesised live with Web Audio, no audio files. BPM follows recent
traded value and trade count, key follows the 10s/1m price direction, and it brightens as the frontline
advances. **Randomness is used only for positional jitter**; every combat decision comes from market data.

Sources are public exchange WebSockets with no API key — Binance → OKX → Coinbase with automatic failover
(manual override available). Non-crypto symbols (equities, FX, macro) pause the frontline and show a
placeholder instead of drawing someone else's data.

### 4. US equity fund flow: inferring where money is going from relative strength

A public TheMarketMemo relative-strength workbook (three sheets: 81 assets / 43 structure / 94 industry)
becomes four derived quantities:

| Quantity | Formula | Answers |
| --- | --- | --- |
| velocity | `REL5 / 5` | how fast money is arriving now |
| acceleration | `REL5/5 − REL20/20` | speeding up or fading |
| strength level | `0.5·20R + 0.3·60R + 0.2·120R` | where money has been sitting |
| flow score | `0.45·level + 0.30·velocity pct + 0.25·today pct` | current state |

Which yields **RRG quadrants** (leading / weakening / improving / lagging), a **5–20 day inflow/outflow
forecast** (acceleration weighted higher), a **risk-appetite index** (seven components — equity vs bonds,
credit, small cap, breadth, EM, commodities, crypto — each the 20-day relative excess of risk over safe
assets, mapped to 0–100), and **sector flows**.

The US side also carries two **actual subscription/redemption** feeds, not proxies:

- **BTC spot ETFs**: bitbo.io's NUXT payload, per-fund net creation/redemption over 1d / 7d / 30d / 90d, in BTC
- **ETH ETFs**: Eastmoney US fund flow (secondary-market net inflow — a different measure, labelled as such)

Hovering any ETF ticker floats a **30-day mini candle chart** for that fund (Sina daily primary, Eastmoney
fallback), so you can judge inflow versus outflow without leaving the page.

> The page's "fund flow" is a **proxy** inferred from relative strength and excess return, not real
> subscriptions or traded volume. That caveat is printed in the UI and repeated here.

### 5. Pine editor + AI strategy: scripts run, ideas compile

Two very different entry points, the same destination — both become first-class citizens in the indicator and
strategy registries, not side panels.

**Pine editor**: paste a TradingView `//@version=5` script and it runs — no edits, no network fetch, bars come
from the chart you already have. The runtime is PineTS (LuxAlgo, open source, native v5/v6 transpilation), so
community scripts generally need zero changes. Three engineering details matter:

- PineTS transpiles Pine to JS and executes it with the `Function` constructor, while the renderer's CSP is
  `script-src 'self'` (no `unsafe-eval`) — so the runtime lives in `worker_threads` and the renderer only
  sends "source + bars + inputs" over IPC
- `request.security` is not supported yet; the engine emits an explicit warning instead of a silent empty chart
- PineTS is AGPL-3.0-only, so binary distribution must ship source and licence
  (`electron/vendor/PINETS-LICENSE` is already in the repo)

**AI strategy**: write one sentence in Chinese, the model turns it into a **strict JSON spec**, and a
whitelisted engine compiles it.

| Stage | Practice |
| --- | --- |
| Model output | JSON only (`aiSpec.js::SPEC_SCHEMA`); model output is **never eval'd, under any circumstance** |
| Primitives | sma / ema / rma / rsi / atr / hh / ll / boll / macd / kdj / cci / wpr / obv / vwap / hlc3, operators `> < >= <= crossUp crossDown` |
| Two engines | `rules` (conditional entries/exits) / `ladder` (scale-in on drawdown) |
| Failure path | a failed validation is **retried once with the error attached**; still failing means refuse to load — never "close enough, ship it" |
| Prompt | `aiCatalog.js` injects all 27 built-in indicators and market conventions so the model cannot invent functions |

Generated strategies register into `STRATEGIES` (id like `ai:<hash>`) and persist, getting the same backtest,
the same chart annotations and the same parameter panel as hand-written ones.

---

## 1. The chart engine

Four layers: coordinates, rendering, indicators, drawing. Each has to stand on its own — swap the data
source and indicators plus drawings keep working; swap the renderer and the coordinate system does not move.

A line-by-line comparison with the TradingView chart library is in Appendix A; the body below covers only
this project's own implementation.

### 1.1 Coordinates: index-based time axis, self-adapting price scale

The time axis stores only "which bar", never a timestamp-to-pixel map. The entire coordinate system is
this one expression (`src/js/scales.js`):

```
x(i) = W - (rightOffset + (count - 1 - i)) * barSpacing - barSpacing / 2
```

Everything else follows from it, with no extra state machine:

- **Right margin is counted in bars, not pixels.** `rightOffset` defaults to 10–15 bars and scales with
  zoom, so viewport density stays constant. A pixel margin turns into an abrupt blank strip once you zoom
  in far enough.
- **Zoom pins the bar under the cursor**: `zoomAt(x, factor)` reads `indexAt(x)` first, changes
  `barSpacing`, then solves `rightOffset` back out.
- **Degrade when dense**: below `barSpacing < 2.4` candles switch to a close-price line — when candles
  smear together, at least the trend survives.
- **Auto-fit yields to manual input**: while `PriceScale.auto` is true the scale refits the visible
  extremes with a 12% pad; dragging or wheel-zooming the axis sets it false, double-click restores it.
- **Drag semantics by hit test**: `x > plotW` lands on the price axis (scaling), `y > plotH` on the time
  axis (panning).

### 1.2 Rendering: static layer + cursor layer

Moving the mouse should never re-rasterize the whole screen. Two canvases split the work:

- **base**: grid, candles, indicators, drawings, axes, watermark — repainted only when data or viewport changes
- **overlay**: crosshair, price label, time label, legend — cleared and repainted on every `pointermove`

The legend has to live on the overlay: it shows the OHLC of the bar under the cursor, which changes with
the mouse. What a drag saves is the full-screen redraw of candles and indicators.

### 1.3 Indicators

All indicators are pure functions: given `bars`, they return an equally long array with `null` in the
leading slots, indexed directly by the renderer with no alignment step. Definitions follow conventional
industry formulas; these are the easy ones to get wrong:

- **EMA is seeded with an SMA** (mean of the first n bars), not the first close
- **RMA (Wilder smoothing)** for RSI / ATR, `α = 1/n`
- **RSI** starts at the mean of the first n bars, then Wilder recursion; returns 100 when `loss = 0`
- **Standard deviation uses the population form** (divide by n, not n-1), otherwise Bollinger bands come
  out too wide
- **KDJ** K/D smooth by `(m-1)/m` recursion, `J = 3K − 2D`

Implementation lives in `src/js/indicators.js`. SMC/ICT, VRVP, footprint and liquidation-map overlays are
separate files in the same directory, registered into `INDICATOR_ORDER` to show up in the indicator panel.

### 1.4 Drawing anchors: time + price, not index

If a drawing stored "bar #N", loading older history to the left would shift the whole chart. Anchors store
`{t, p}` instead:

- `t2i(t)` binary-searches the bar array and interpolates linearly between neighbours (crypto bars are
  evenly spaced, so interpolation is exact)
- Dragging converts the pixel offset to an index offset, back to time, then writes `{t, p}`

So incremental history loading, timeframe switches and restarts never cause drift.

---

## 2. Project layout

```
electron/
  main.cjs        Main process: app:// protocol, native menu, window state, HTTP proxy allowlist
  preload.cjs     Security bridge: exposes only apiGet / openExternal / onMenu, no Node in the renderer
src/
  index.html      Shell + CSP
  css/app.css     Light / dark themes, entirely driven by CSS variables
  css/flow.css    Fund-flow page styles
  data/market-memo.json  TheMarketMemo snapshot (raw CSV of three sheets)
  js/
    chart.js      Chart engine: layout, rendering, axes, crosshair, interaction, replay
    scales.js     Price scale (linear / log), time scale
    indicators.js Nine indicator pure functions + registry
    drawings.js   Six drawing tools: hit testing, rendering, serialisation
    feed.js       Adapters for 17 quote sources, WS reconnect and polling, watchlist quotes, symbol search
    memo.js       Fund-flow data layer: CSV parsing, three-tier hierarchy, derived metrics (pure)
    flow.js       Fund-flow page: RRG scatter, inflow/outflow ranking, sector bars, table, refresh
    app.js        Application shell: layout, panels, popovers, search, replay, menu wiring
    util.js       Theme, formatting, tick algorithm
web/
  server.mjs      Static server for the browser build (plus the /api/llm proxy)
  sync.mjs        src/ → web/public sync script; must run after editing src/
  public/         Browser build (mirrors src/, plus the browser-native.js shim)
mobile/
  server.mjs      Single-port server + allowlisted proxy for iOS / Android browsers
  sw.js           Service worker: offline shell and asset cache
  index.html      Mobile shell
build/
  pack.sh         Hand-rolled .app + .dmg assembly, no electron-builder
  make-icon.cjs   Icon generation (iconset → icns)
test/
  run-all.sh      Full regression entry (in-page suites + pure Node unit tests)
  suite*.js       In-page suites: injected via TL_EVAL, return structured JSON reports
  unit-*.mjs      Pure Node units: indicator parity, cache, SMC, session timezones
  pack-check.sh   Packaged-artifact check
docs/
  *.md            Topic notes (AI strategy, Pine editor, split-window shared state…)
  *.png           Screenshots
```

---

## 3. Run and build

```bash
npm install        # electron is the only dependency
npm start          # run in development
npm run pack       # assemble .app + .dmg into release/
```

`build/pack.sh` assembles by hand, without electron-builder:

1. copy the Electron runtime as `TradeLens.app` and rename the main executable
2. place `electron/` + `src/` + `package.json` into `Contents/Resources/app/`
3. rewrite `Info.plist` (bundle id, icon, version, category)
4. `codesign --force --deep --sign -` for an ad-hoc signature
5. package with `hdiutil` into a UDZO-compressed DMG

The Electron runtime defaults to `$ELECTRON_DIST`; override it with an environment variable:

```bash
ELECTRON_DIST=/path/to/Electron.app npm run pack
```

Artifacts:

- `release/TradeLens.app` (~231 MB)
- `release/TradeLens-1.0.0.dmg` (~104 MB)

If Gatekeeper blocks the first launch (the build is not notarised):

```bash
xattr -dr com.apple.quarantine "/Applications/TradeLens.app"
```

### Screenshots

Light theme, single chart:

![](docs/screenshot-light.png)

Dark theme, four charts (VOL / RSI / MACD each in its own pane):

![](docs/screenshot-dark-4up.png)

US equities, Nasdaq (market tabs in the sidebar; the top bar and legend label the exact exchange):

![](docs/screenshot-us-nasdaq.png)

### Regression suite

Every test is **headless and repeatable**. The main process exposes three hooks: `TL_EVAL` (inject and run
JS after page load), `TL_SHOT` (screenshot after a delay, then exit), `TL_MENU` (simulate native menu IPC).
Suites run inside the page and return a structured JSON report; the runner parses `total / pass / fail / failed[]`.

```bash
bash test/run-all.sh          # all suites plus pure Node units
bash test/run-all.sh suite7   # a single suite
node test/unit-util.mjs       # a single pure Node unit
bash test/pack-check.sh release/TradeLens-1.0.0.dmg   # packaged-artifact check
```

The suite set covers: data validity and hand-computed indicator parity, VRVP banding and parameter
clamping, CHN-RMA, the TWO dual-MA system, duplicate-add and delete flows, parameter changes without chart
collapse, pane height persistence, drawing-tool creation and drag, anchor snapping, cross-chart isolation,
replay not leaking future bars, log scale and tick back-fill, time-label collision avoidance, 6000-bar
trimming, WS reconnect, split layout resource recovery, market switching and exchange labels, environment indicators, and the
fund-flow page (CSV parsing through RRG rendering).

Two standalone scripts also exist: `test/live.js` (Binance/OKX same-bar consistency plus WS pushes) and
`test/menu.js` (native menu → renderer wiring, with `TL_MENU=layout:4`).

> Building the DMG needs `hdiutil` to delete temp files inside a self-mounted volume; that step is blocked
> in a restricted sandbox and must run outside it.

---

## 4. Features

### Charts and data

- **Candles**: crypto 1m / 5m / 15m / 30m / 1H / 4H / 1D / 1W; equities 1m / 5m / 15m / 30m / 1H / 1D / 1W / 1M
- **Sources**: Binance and OKX (REST + WebSocket), Eastmoney (A-shares / HK / US / global indices, polled)
  with automatic fallback to Tencent quotes when Eastmoney's hosts get reset on some networks, and Infoway
  as an optional aggregated source that needs an API key (rate-limited serially per plan; see `docs/infoway.md`)
- **Market tabs**: **six** tabs — Crypto / A-shares / HK / US / Indices / FX — each keeping its own watchlist
  and split layout. Precious metals and international crude live inside the Indices group rather than taking
  a tab of their own. Equities label the exact venue (Nasdaq, NYSE, AMEX, SSE, SZSE, HKEX) in the top bar and legend
- **Indicators**: MA, EMA, BOLL, VWAP, VOL, MACD, RSI, KDJ, ATR — parameterised, stackable
- **VRVP** (visible-range volume profile): grid 120 (50–250), width 70 (30–100), buy/sell split colours,
  alignment either flush-left or centre-mirrored, quote-currency mode, log scale, HTF bucket profiles
- **CHN-RMA**: nine RMAs keyed to a hexagonal centre (7 / 19 / 37 / 61 / 91 / 127 / 217 / 331 / 397)
- **TWO dual-MA system**: SMA(20/60/120) solid plus EMA(20/60/120) dashed, three-colour candles,
  deduction-price verticals at 20/60/120, un-filled gap detection over the last 200 bars, projection shading
- **SMC / ICT (8 order-flow studies)**: `SMC_FVG` fair value gap, `SMC_SWING` swing highs/lows,
  `SMC_BOSCHOCH` break of structure / change of character, `SMC_OB` order block, `SMC_LIQUIDITY` liquidity pools,
  `SMC_PREVHL` previous high/low, `SMC_SESSIONS` sessions, `SMC_RETRACEMENT` retracement levels. Pure-JS port of
  `joshyattridge/smart-money-concepts` v0.0.27 with no third-party runtime; boxes and structure lines anchor to
  bar indices, so timeframe switches and history backfill never drift; direction colours are chosen at render
  time and never stored in the data
- **Legend**: every indicator is a solid chip with visible / params / delete buttons drawn on canvas,
  shared by main and sub panes, hit-tested in `chart._legendHit`
- **Drawings**: trend line, ray, horizontal, rectangle, Fibonacci, measure ruler; anchors snap to bar centres,
  measurement annotations follow the drawing direction, persisted per symbol and timeframe
- **Axes**: `A | L` toggles (A refits only the vertical axis, L switches to log), time-label collision
  avoidance by measured text width, log-scale tick back-fill
- **Watchlist**: six-second quote polling, drag to reorder, per-market storage, search panel with inline add
- **Multi-chart**: 1 / 2 / 4 split, independent symbol and timeframe per pane, draggable pane separators
- **Bar Replay**: from any point, 1x / 2x / 4x / 8x plus single step
- **Strategy backtest (three panes: backtest / create / live)**: `strategies.js` computes signals as pure
  functions, `strategyLive.js` runs the state machine, `strategyPanel.js` is the right column. Backtest only
  annotates history; create spends simulated cash on a live order; live lists the orders
  - **Limit-order semantics**: entries trigger on the close, fill at the limit price, and a bar that sweeps
    several levels fills them in order; stop-loss wins over take-profit inside the same bar
  - **Fixed ladder anchors**: level N is always `anchor × (1 − drop)^(N−1)` — the remaining levels are **never**
    re-derived from the last fill, otherwise one drawdown drags the whole ladder forward
  - **Layer sizing**: layer 1 = `baseOrder`, layer 2 = `addOrder`, then `addOrder × multiplier^(N−2)`;
    `maxLayers` 1–200 (default 6), at most 24 levels pre-placed on the chart, one more added per fill
  - **Partial take-profit**: closes only the triggered layer, without ending the cycle or reopening one, then
    re-places the ladder; only profitable layers render a "sell" action; quotes come from the live chart price
  - **Delete = cancel**: a removed level leaves a gap without re-numbering the rest and without touching
    invested cash; only manually recorded fills can be undone
  - **No triangles on the chart**: buy/sell points are horizontal dashed lines only (`_strategyMarkDraws` is
    always empty, guarded by `suite17`)
  - **Single writer across windows**: the main window owns matching; a secondary window pushes its edits and
    the owner adopts them; closing the main window hands ownership over so matching never stalls
- **AI strategy**: one sentence in Chinese → a strict JSON spec → compiled by a whitelisted engine, with
  **model output never eval'd**. Two engines, `rules` (conditional entries/exits) and `ladder` (scale-in on
  drawdown); 15 primitives and 6 operators; a failed validation is retried once with the error attached, and
  still failing means refuse to load. Generated strategies register as `ai:<hash>` and share the same backtest,
  chart annotations and parameter panel as hand-written ones. Endpoint setup: see the section below
- **Pine editor**: a bottom drawer that runs a pasted `//@version=5` script as-is, feeding it the bars already
  on the chart. PineTS executes inside `worker_threads` (the renderer CSP has no `unsafe-eval`) and only
  receives "source + bars + inputs" over IPC; scripts register as dynamic indicators `PINE:<id>` alongside the
  built-ins. `request.security` is unsupported and reports an explicit warning instead of an empty chart.
  PineTS is **AGPL-3.0-only**, so binary distribution must ship source and licence
- **Battlefield (trading is a sustained war)**: a third right-hand column, blue longs versus red shorts. The
  frontline is derived live from aggressive traded value, book depth and price change; every real large
  aggressive print becomes a shell, heavy shell or whale airstrike, and "all-out offensive" requires combat
  power to hold above threshold for 20 seconds. The battle theme is synthesised with Web Audio, its BPM driven
  by traded value and its key by price direction. Non-crypto symbols pause the simulation. Expanded in
  highlight 3 above
- **Fund-flow page**: parses the three TheMarketMemo sheets (assets 81 / structure 43 / industry 94) into
  relative-strength level, velocity, acceleration, flow and forecast scores, RRG quadrants, risk-appetite
  index, sector flows and a sortable table
- **Colour convention**: red-up / green-down by default, switchable to the inverse
- **Themes**: light / dark, persisted with window state

### AI strategy model endpoint

The **Interface** button at the top right of the "AI generate strategy" card in the strategy panel takes two
fields: **endpoint** and **model**, stored in `localStorage['tl.ai.cfg']`. The pipeline is
"Chinese description → model emits a JSON spec → a whitelisted engine compiles it". The model never emits
executable code, only a spec (`src/js/aiSpec.js`, no eval anywhere).

**Local addresses only.** This is a hard limit of the main-process `llm:chat` channel
(`electron/main.cjs::localLlmBase`): the host must be `127.0.0.1` / `localhost` / `::1`, the scheme must be
http or https, and the path is always suffixed with `/models` and `/chat/completions`. Any OpenAI-compatible
server running locally works:

| Server | Endpoint | Note |
| --- | --- | --- |
| Ollama | `http://127.0.0.1:11434/v1` | raise `num_ctx` first; the default 2048 may truncate the prompt |
| LM Studio | `http://127.0.0.1:1234/v1` | enable Local Server, then use the port it reports |
| vLLM | `http://127.0.0.1:8000/v1` | the model name must match `--served-model-name` |
| llama.cpp server | `http://127.0.0.1:8080/v1` | use the actual port if `--port` was changed |

Two things that bite:

- **The endpoint must include `/v1`** (or whatever mount prefix the server uses). The client appends
  `/chat/completions` verbatim and will not add it for you.
- **Both endpoint and model start empty**, so you must fill them in before the first run: no gateway address
  is preconfigured and nothing silently falls back to a hard-coded port. Pressing "AI parse" without them
  reports "endpoint must not be empty".
- **The model name must be a real id returned by `/models`.** A rejected endpoint reports "unsupported
  endpoint" explicitly; a wrong model name surfaces the server's own error text at generation time instead of
  being swallowed.

**Why cloud APIs are not enabled**: cloud services need `Authorization: Bearer`, and the renderer can read
`localStorage`, so storing a key there is plain-text exposure. The main process also deliberately forwards no
custom request headers. Doing it properly means "key lives only in the main process under userData (0600),
hosts gated by allowlist" — not implemented yet.

**Browser build**: `/api/llm` in `web/server.mjs` is a same-origin proxy whose target comes from the
**server-side environment variable `TL_LLM_BASE`** (e.g. `TL_LLM_BASE=http://127.0.0.1:11434/v1 node web/server.mjs`).
Without it the endpoint reports "not configured". The endpoint field in the panel only affects the desktop
build, otherwise that server would become an open proxy.

### Quote cache: memory plus disk

Each "source + symbol + interval" combination is fetched for real only once.

| Layer | Stores | Eviction |
| --- | --- | --- |
| In-memory LRU | recently used symbols, 1.2M bars total | least recently used when over budget |
| Disk | `<userData>/kline-cache/<source>_<symbol>_<interval>.json.gz` | per-interval bar cap; directory over 400 MB drops the oldest by mtime |

**Incremental backfill**, never a full refetch:

- cache already covers the requested range → return immediately, zero requests
- requested end is newer than cache → fetch the tail only (re-fetch the last two bars, since the last one is still forming)
- requested start is older than cache → fetch the head only
- explicit historical range → no tail refresh, no pointless requests

**Measured** (BTCUSDT, one year):

| Case | Cold cache | Warm cache |
| --- | --- | --- |
| Open 1H chart (1000 bars) | 0.7 s | 0.6 s |
| One year of 1m (527k bars) | 46 s | **2.7 s** |

Disk usage: one year of 1m ≈ 12 MB gzipped; 1000 bars of 1H ≈ 21 KB. The settings panel shows the footprint
and offers a one-click clear. Covered paths: initial chart load, left-drag history, footprint page.

---

### Fund-flow page

Open with the toolbar button or `⌘⇧F`; it is a full-screen page, `Esc` returns to the chart.

Data comes from a public Google Sheet (the TheMarketMemo relative-strength table). A snapshot ships with the
app; the page's Refresh button hits the gviz CSV endpoint directly.

> Fetch by **gid**, not by sheet name: gviz silently falls back to the first sheet when the sheet name is
> non-ASCII, which makes all three sheets return the same data. The gids are `1224425390` / `1071980810` / `878537610`.

| Sheet | Content | Instruments |
| --- | --- | --- |
| `Assets资产` | cross-asset: equity (global / US / developed / EM / China), fixed income, commodities, BTC | 81 |
| `Structure结构` | market internals: large/small cap, equal vs cap weight, style, sector-equal | 43 |
| `Industry行业` | 11 GICS sectors plus themes | 94 |

The sheet provides `20R / 60R / 120R` percentile ranks and `REL5 / REL20 / REL60 / REL120` excess returns.
Three quantities are derived on top:

- **velocity** = `REL5 / 5` — the five-day average relative excess, i.e. how fast money is arriving now
- **acceleration** = `REL5/5 − REL20/20` — short window minus long window, i.e. speeding up or fading
- **strength level** = `0.5·20R + 0.3·60R + 0.2·120R` — where money has been sitting

From those:

- **flow score** = `0.45·level + 0.30·velocity pct + 0.25·today pct`
- **forecast score** = `0.40·level + 0.30·velocity pct + 0.30·acceleration pct` — 5–20 day direction, weighting acceleration higher
- **RRG quadrants**: x = `60R − 50` (medium-term strength), y = `20R − 60R` (momentum direction) → leading / weakening / improving / lagging
- **risk-appetite index**: seven components (equity vs bonds, credit, small cap, breadth, EM, commodities, crypto), each the 20-day relative excess of risk over safe assets, mapped to 0–100 and weighted
- **sector flows**: average flow score per category, with average 20-day excess in brackets

The "system read" header is computed from these quantities, not hard-coded copy.

> The sheet itself is third-party educational material without raw flow data. The "fund flow" here is
> **inferred** from relative strength and excess return — a proxy, not actual subscriptions or traded volume.

Overview: risk appetite + system read + RRG quadrants + 5–20 day inflow/outflow ranking

![](docs/screenshot-flow.png)

Detail: sector flows + the full sortable table

![](docs/screenshot-flow-table.png)

### Shortcuts

| Shortcut | Action |
| --- | --- |
| `⌘K` | Symbol search |
| `⌘1`–`⌘7` | Switch timeframe |
| `⌘I` | Indicator panel |
| `⌘R` | Bar Replay |
| `⌘⇧F` | Fund-flow page |
| `⌘⇧L` | Toggle theme |
| `⌘⌥1/2/3` | Single / dual / quad layout |
| `←` `→` | Pan |
| `+` `-` | Zoom |
| `Esc` | Cancel current tool |
| `⌫` | Delete selected drawing |

---

## 5. Security design

- `contextIsolation: true`, `nodeIntegration: false`, `sandbox: true`
- The renderer can only reach the network through the main-process `net:get`, and only 11 quote hosts are
  allowed (everything else is a 403): Binance `api` / `stream` / `data-api`, OKX `www` / `ws`, Eastmoney
  `push2his` / `push2` / `searchapi`, Tencent `web.ifzq.gtimg.cn` / `ifzq.gtimg.cn` / `qt.gtimg.cn`
- The page loads through a custom `app://` protocol with a CSP that forbids external scripts
- External links go through `shell.openExternal`; `will-navigate` is always blocked
- The local model runs on a **separate** IPC channel rather than being added to the host allowlist, so the
  renderer cannot use the "local model" excuse to reach arbitrary localhost ports, and long inference is not
  cut short by the 8-second `net:get` timeout

---

## 6. Known limitations / roadmap

- History caps at 1000 bars per request on Binance (dragging left keeps loading earlier data); OKX returns
  only 300 per request
- At most 6000 bars stay in memory per session, trimmed to the latest 5000 (`updateBar` does it and resyncs
  the time scale)
- Equity sources have no keyless WebSocket, so they poll: 20 s for daily and above, 5 s for intraday, two
  bars each time
- Equity candles are forward-adjusted (Eastmoney `fqt=1` / Tencent `qfq`); intraday depth is whatever the
  upstream offers, usually only a few days
- Not implemented: volume profile as a standalone study, multi-timeframe overlay, alerts, live order routing
- Ad-hoc signature only, not notarised; first launch needs right-click → Open, or a Gatekeeper exception

---

## Appendix A: comparison with the TradingView chart library

`charting_library` is a commercially licensed TradingView product. This project **uses none of its code,
private interfaces or build artifacts**. The table below only records "externally observable behaviour →
this project's implementation" as a technical reference and as a regression criterion. Every behaviour listed
was observed and measured in the public UI.

The acceptance test is "can a user switch over without noticing the difference", so many details are derived
from the same set of constraints rather than copied item by item.

### A.1 Coordinates and interaction

| Observable behaviour | Implementation |
| --- | --- |
| A blank margin always remains on the right, roughly 10–15 bars wide | `rightOffset` counted in bars, not pixels |
| Wheel zoom keeps the bar under the cursor pinned | `zoomAt(x, factor)` reads `indexAt(x)`, changes `barSpacing`, solves `rightOffset` back |
| At extreme density candles degrade to a close-price line | switch to line rendering below `barSpacing < 2.4` |
| Touching the price axis detaches auto-scaling permanently | `PriceScale.auto` flag cleared on interaction, double-click restores |
| Dragging the price axis scales, dragging the time axis pans | hit test splits on `x > plotW` / `y > plotH` |

### A.2 Rendering

| Observable behaviour | Implementation |
| --- | --- |
| Moving the mouse does not repaint candles, only the crosshair and labels | two-layer canvas; `pointermove` repaints only the overlay |

### A.3 Indicator defaults

| Observable behaviour | Implementation |
| --- | --- |
| EMA is not seeded from the first close but from the first n-bar mean | SMA seeding |
| RSI / ATR do not use a `2/(n+1)` smoothing factor | `RMA` (Wilder), `α = 1/n` |
| RSI reads 100 when there are no down moves | returns 100 when `loss = 0` |
| Bollinger width is slightly narrower than the sample-stddev variant | population standard deviation (divide by n) |
| KDJ K/D recurse rather than average, and J can go negative | `(m-1)/m` recursion, `J = 3K − 2D` |

### A.4 Drawings

| Observable behaviour | Implementation |
| --- | --- |
| Drawings do not shift when older history loads to the left | anchors store `{t, p}`; `t2i(t)` binary search plus linear interpolation |
| Pixel offsets during a drag map back to time coordinates | offset → index → time, written back as `{t, p}` |

These comparisons double as regression criteria: the hand-computed indicator parity cases in `test/` use this
set of defaults as their baseline.

---

## Appendix B: boundaries of third-party data and sites

- Quotes come from the **public** endpoints of exchanges and portals; no paid or private API is used.
  Infoway is optional and requires the user's own key.
- The fund-flow page uses a third-party public Google Sheet of educational content; the "fund flow" it shows
  is a **proxy** derived from relative strength and excess return, not real subscriptions or traded volume.
- TradingView is a trademark of TradingView Inc. This project is not affiliated with it.
