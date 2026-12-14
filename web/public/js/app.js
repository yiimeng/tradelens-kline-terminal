/* TradeLens 应用层：布局、面板、指标弹层、搜索、回放、原生菜单联动 */

import { Chart } from './chart.js';
import {
  Feed, TickerService, INTERVALS, INTERVAL_SEC, searchSymbols, PROVIDERS, providerIntervals,
  STOCK_MARKETS, exchangeLabel, loadOlder, quoteOfSymbol,
  isStaleQuote, providerIdOf, isFuturesSymbol, toFutSymbol, futSymbolOf,
  perpVenueOf, cryptoCoinOf,
  FOREX_DEFAULT_WATCH, FOREX_DIGITS, isForexSymbol, fxCodeOf, fxDisplayCode, fxNameOf,
  searchForexPairs,
} from './feed.js';
import { INDICATORS, INDICATOR_ORDER } from './indicators.js';
import { loadBreadth, liveBreadth } from './breadth.js';
import { loadSeries, liveSeries } from './sentiment.js';
import { cacheInfo, clearCache, getBars, readCachedBars } from './klcache.js';
import { setCompareSeries, liveCompare } from './compares.js';
import {
  isMetalSymbol, metalOf, metalDisplayOf, metalSupportsInterval, metalVenueLabel, METAL_DEFAULT_WATCH,
} from './metal.js';
import {
  NODES, nodeById, probeNode, friendlyReason,
  PERP_NODES, perpNodeById,
  stockNodesOf, stockNodeById, probeStockNode,
  fxNodesOf, fxNodeById,
} from './nodes.js';
import { isUsSymbol, loadUsExtended } from './uspre.js';
import { TOOLS } from './drawings.js';
import { createFlowPage } from './flow.js';
import { loadIndicator, macroCandles, fmtMacroValue } from './macro.js';
import {
  DEFAULT_MACRO_WATCH, isMacroSymbol, macroKeyOf, macroSymbolOf,
  macroIndicatorOf, macroShortName, macroIntervalOf, searchMacroSymbols,
  macroQuote, macroDeltaText,
} from './macroSymbol.js';
import { createStrategyPanel } from './strategyPanel.js';
import { installSpec as installAiSpec } from './aiStrategy.js';
import { createWarPanel } from './warPanel.js';
// Pine 脚本：编辑器是底部抽屉，引擎把脚本注册成动态指标（PINE:<id>）
import { createPineEditor } from './pineEditor.js';
import { start as startPineEngine, trackChart as trackPineChart } from './pineEngine.js';
import {
  infowayKey, setInfowayKey, infowayPlan, setInfowayPlan,
  IFW_PLANS, IFW_APPLY_URL, clearEconCache,
} from './infoway.js';
import { renderEconPanel } from './infowayEcon.js';
import {
  loadLS, saveLS, fmtPrice, fmtPct, fmtVol, uid, clamp, $, el, throttle,
  isStablePair, STABLE_DIGITS,
} from './util.js';

/* ------------------------------------------------------------------ 状态 */

// 市场是一级维度：加密 / A股 / 港股 / 美股 / 指数。
// 每个市场各存一份自选与分屏，切来切去不会互相覆盖；加密还额外记住用 Binance 还是 Gate。
const MARKETS = ['crypto', 'cn', 'hk', 'us', 'idx', 'fx'];
const MARKET_LABEL = {
  crypto: '加密', cn: 'A股', hk: '港股', us: '美股', idx: '指数', fx: '外汇',
};
const PROVIDER_LABEL = {
  binance: 'Binance', binancevision: 'Binance Vision', binanceus: 'Binance US',
  binancefut: '币安合约', metal: '贵金属',
  okx: 'OKX', gate: 'Gate', lbank: 'LBank',
  eastmoney: '东方财富',
  ths: '同花顺', sinaus: '新浪美股',
  infoway: 'Infoway', infowaystock: 'Infoway',
  yahoo: '雅虎财经', yahoofx: '雅虎外汇',
  forex: '东方财富外汇', forexsina: '新浪外汇',
};

/** 提示文案里的「当前数据源」：永续按归属交易所标，不受节点切换影响 */
const providerLabelOf = (symbol) => {
  const venue = perpVenueOf(symbol);
  if (venue) return PROVIDER_LABEL[venue] || venue;
  if (isMetalSymbol(symbol)) {
    const m = metalOf(symbol);
    return metalVenueLabel(m);
  }
  return PROVIDER_LABEL[state.provider] || state.provider;
};

/* 加密各源的降级顺序：网络一变就整片不可达，按链往下走比单选一个稳 */
const CRYPTO_FALLBACK = {
  binance: ['binancevision', 'okx', 'gate', 'lbank'],
  binancevision: ['binance', 'okx', 'gate', 'lbank'],
  binanceus: ['binance', 'okx', 'gate', 'lbank'],
  okx: ['binance', 'gate', 'lbank'],
  gate: ['binance', 'okx', 'lbank'],
  lbank: ['binance', 'okx', 'gate'],
  // Infoway 同样是聚合源：异常时按普通加密链退回直连交易所
  infoway: ['binance', 'binancevision', 'okx', 'gate', 'lbank'],
};

const stockWatch = (m) => STOCK_MARKETS[m].watch.map(([s]) => s);

const DEFAULT_WATCH = {
  crypto: ['BTCUSDT', 'ETHUSDT', 'SOLUSDT', 'BNBUSDT', 'XRPUSDT', 'DOGEUSDT', 'ADAUSDT', 'LINKUSDT'],
  cn: stockWatch('cn'),
  hk: stockWatch('hk'),
  us: stockWatch('us'),
  idx: stockWatch('idx'),
  fx: FOREX_DEFAULT_WATCH.slice(),
};
const DEFAULT_SLOT = {
  crypto: { symbol: 'BTCUSDT', interval: '1h', indicators: [] },
  cn: { symbol: '600519.SH', interval: '1d', indicators: [] },
  hk: { symbol: '00700.HK', interval: '1d', indicators: [] },
  us: { symbol: 'AAPL.US', interval: '1d', indicators: [] },
  idx: { symbol: '000001.SH', interval: '1d', indicators: [] },
  fx: { symbol: 'EURUSD.FX', interval: '1d', indicators: [] },
};

/* 窗口角色：主窗口一套状态，分屏（副）窗口一套。
 * 主进程用 app://tradelens/index.html?win=secondary 打开副窗口，这里只看 query。
 * 副窗口第一次打开时先继承主窗口当前视图（标的 / 布局 / 自选），之后各记各的。 */
const WIN_ROLE = (() => {
  try { return new URLSearchParams(location.search).get('win') === 'secondary' ? 'secondary' : 'primary'; }
  catch { return 'primary'; }
})();
const STATE_KEY = WIN_ROLE === 'secondary' ? 'tl.state.v4.w2' : 'tl.state.v4';

const saved = (() => {
  const own = loadLS(STATE_KEY, null);
  if (own) return own;
  // 副窗口还没有自己的存档：照抄主窗口这一份，别让新窗口从默认 BTC 重新开始
  return WIN_ROLE === 'secondary' ? loadLS('tl.state.v4', {}) : {};
})();
const legacy = loadLS('tl.state.v3', {});

/* 已下线数据源的旧存档迁移：
 *   · 已下线的 USD 计价永续后缀（.HL）→ 换成币安同名永续 BTCUSDT.P
 *   · 已删除的指标从布局里剔掉，避免恢复时拿到 undefined 定义直接崩
 * 只动旧存档，不改变量运行时语义。 */
const migrateSymbol = (sym) => {
  const v = String(sym || '');
  if (!/\.HL$/i.test(v)) return v;
  const coin = v.slice(0, -3).toUpperCase();
  return coin ? `${coin}USDT.P` : '';
};
const migrateSymbols = (arr) => (Array.isArray(arr) ? [...new Set(arr.map(migrateSymbol).filter(Boolean))] : []);
const migrateSlot = (slot) => {
  if (!slot || typeof slot !== 'object') return slot;
  const indicators = Array.isArray(slot.indicators)
    ? slot.indicators.filter((x) => x && INDICATORS[x.type])
    : slot.indicators;
  return { ...slot, symbol: migrateSymbol(slot.symbol), indicators };
};
const migrateSlots = (arr) => (Array.isArray(arr) ? arr.map(migrateSlot) : arr);

// v3 只有 crypto / stock 两份自选，v4 拆成四个股票市场。
// 加密那份原样保留（用户可能改过），股票部分重新按市场生成。
const savedWatch = (() => {
  const base = {};
  for (const m of MARKETS) base[m] = DEFAULT_WATCH[m].slice();
  const old = saved.watch || legacy.watch || {};
  if (Array.isArray(old.crypto) && old.crypto.length) base.crypto = migrateSymbols(old.crypto);
  for (const m of MARKETS) {
    if (Array.isArray(saved.watch && saved.watch[m]) && saved.watch[m].length) {
      base[m] = migrateSymbols(saved.watch[m]);
    }
  }
  return base;
})();

const savedSlots = (() => {
  const out = {};
  for (const m of MARKETS) out[m] = [0, 1, 2, 3].map(() => ({ ...DEFAULT_SLOT[m] }));
  const prev = saved.slotsByMarket || {};
  const legacyCrypto = prev.crypto || legacy.slots;
  if (Array.isArray(legacyCrypto) && legacyCrypto.length === 4) out.crypto = migrateSlots(legacyCrypto);
  for (const m of MARKETS) {
    const v = prev[m];
    if (Array.isArray(v) && v.length === 4) out[m] = migrateSlots(v);
  }
  return out;
})();

const initMarket = MARKETS.includes(saved.market)
  ? saved.market
  : (saved.provider === 'eastmoney' || legacy.provider === 'eastmoney' ? 'cn' : 'crypto');

const state = {
  market: initMarket,
  provider: 'binance',
  layout: saved.layout || legacy.layout || 1,
  theme: saved.theme || legacy.theme || 'light',
  updown: saved.updown || legacy.updown || 'cn',
  active: 0,
  watch: savedWatch,
  slotsByMarket: savedSlots,
  // 每个股票市场各记一份数据源选择，切来切去不丢（加密那份仍是 state.cryptoProvider）
  stockProviders: (() => {
    const v = Object.assign({
      cn: 'eastmoney', hk: 'eastmoney', us: 'eastmoney', idx: 'eastmoney', fx: 'forex',
    }, saved.stockProviders || {});
    for (const m of ['cn', 'hk', 'us', 'idx']) {
      if (!['eastmoney', 'ths', 'sinaus', 'infowaystock', 'yahoo'].includes(v[m])) v[m] = 'eastmoney';
    }
    // 外汇是两个独立 provider，别让它落到东财股票的解析上
    if (!['forex', 'forexsina', 'yahoofx'].includes(v.fx)) v.fx = 'forex';
    delete v.crypto;   // 加密那份单独存在 state.cryptoProvider 里，别混进来
    return v;
  })(),
};
// 加密用哪个所（Binance / OKX / Gate / LBank）单独记，切到股票再切回来不会丢
// 默认回到币安（深度最好，有 WebSocket，能推逐笔）；网络到不了时按
// CRYPTO_FALLBACK 自动往下降，不会卡死在某一个源上。
const savedCrypto = saved.provider || legacy.provider;
// gate / lbank 是上一版「断网自动降级」写进去的，不是用户主动选的，一并迁回币安；
// binance / okx 视为用户选择，原样保留。
const migrated = ['gate', 'lbank'].includes(savedCrypto) ? 'binance' : savedCrypto;
state.cryptoProvider = ['binance', 'okx', 'gate', 'lbank', 'infoway'].includes(migrated)
  ? migrated : 'binance';
state.provider = state.market === 'crypto' ? state.cryptoProvider : state.stockProviders[state.market];

// 下面两个是「当前市场」的活引用，其余代码不用关心市场维度
state.watchlist = state.watch[state.market];

/* ------------------------------------------------ 跨窗口共享状态（单一数据源）
 * 自选（各市场）/ 贵金属 / 宏观 / 策略单由主进程持有唯一副本（electron/sharedState.cjs），
 * 两个窗口都只是它的视图：启动读一次快照，改动推上去（带 baseRev 的 CAS），
 * 主进程落盘后广播，另一侧就地应用。冲突时先采纳远端再重发自己那一片（按片最后写赢）。
 *
 * 视图状态（标的 / 周期 / 布局 / 主题 / 画线）仍各窗口独立，**不进共享库** ——
 * 分屏的意义就是左右看不同的图。
 */
const SHARE = {
  rev: 0,          // 已知的最新 rev（自己的写与收到的广播都推进）
  ready: false,    // 是否已完成握手（未握手前不推，避免把默认值覆盖真实数据）
  applying: false, // 正在应用远端快照 → 期间不反推，防回声
  myId: 0,
  ownerId: 0,
};

const sharedApi = () => (window.native && typeof window.native.stateGet === 'function' ? window.native : null);
const eqArr = (a, b) => Array.isArray(a) && Array.isArray(b)
  && a.length === b.length && a.every((x, i) => x === b[i]);

/** 原地替换数组：state.watchlist 是 state.watch[market] 的引用别名，不能整体换对象 */
function putArr(target, next) {
  if (!Array.isArray(target) || !Array.isArray(next)) return false;
  if (eqArr(target, next)) return false;
  target.splice(0, target.length, ...next);
  return true;
}

function applySharedSnapshot(snap) {
  if (!snap || !snap.watch) return false;
  let changed = false;
  for (const m of MARKETS) {
    if (!Array.isArray(state.watch[m])) state.watch[m] = [];
    if (putArr(state.watch[m], snap.watch[m] || [])) changed = true;
  }
  if (putArr(state.metalWatch, snap.metal || [])) changed = true;
  if (Array.isArray(state.macroWatch) && putArr(state.macroWatch, snap.macro || [])) changed = true;
  if (Number.isFinite(snap.rev)) SHARE.rev = Math.max(SHARE.rev, snap.rev);
  return changed;
}

/** 目录类 UI 统一重画（自选行、市场 tab 计数、报价订阅） */
function repaintWatchlist() {
  state.watchlist = state.watch[state.market] || [];
  try { renderWatchlist(); } catch { /* 首帧之前 DOM 还没齐 */ }
  try { buildMarketTabs(); } catch { /* 同上 */ }
  if (ticker) {
    try { ticker.setSymbols(state.watchlist); ticker.refresh(); } catch { /* 该源不支持增量报价 */ }
  }
}

function adoptShared(snap, opts = {}) {
  SHARE.applying = true;
  let changed = false;
  try { changed = applySharedSnapshot(snap); } finally { SHARE.applying = false; }
  if (changed) repaintWatchlist();
  if (opts.strategy && snap && snap.strategy && strategyPanel
    && typeof strategyPanel.applyRemoteOrders === 'function') {
    try { strategyPanel.applyRemoteOrders(snap.strategy.orders || []); } catch { /* 面板还没建好 */ }
  }
  return changed;
}

function sharedSlice(market) {
  if (market === 'metal') return { metal: state.metalWatch.slice() };
  if (market === 'macro') return { macro: (state.macroWatch || []).slice() };
  const m = market || state.market;
  return { watch: { [m]: (state.watch[m] || []).slice() } };
}

/** 推一片上去；conflict 时采纳远端（拿到新 rev）后重发本片，最多 2 轮 */
async function pushShared(patch, tries = 2) {
  const api = sharedApi();
  if (!api || !SHARE.ready || SHARE.applying) return null;
  for (let i = 0; i < tries; i += 1) {
    let r = null;
    try { r = await api.statePatch({ patch, baseRev: SHARE.rev }); } catch { return null; }
    if (!r) return null;
    if (r.ok) {
      if (Number.isFinite(r.rev)) SHARE.rev = Math.max(SHARE.rev, r.rev);
      return r;
    }
    if (r.conflict && r.snapshot) { adoptShared(r.snapshot); continue; }
    return null;
  }
  return null;
}

const publishWatch = (market) => pushShared(sharedSlice(market));
const publishStrategy = (orders) => pushShared({ strategy: { orders: Array.isArray(orders) ? orders : [] } });

/** 启动握手：读快照；空库时把本窗口现有自选播种进去（老用户不丢列表） */
async function hydrateShared() {
  const api = sharedApi();
  if (!api) { SHARE.ready = true; return; }
  let snap = null;
  try { snap = await api.stateGet(); } catch { snap = null; }
  if (!snap) { SHARE.ready = true; return; }
  SHARE.rev = Number.isFinite(snap.rev) ? snap.rev : 0;
  SHARE.ready = true;
  if (SHARE.rev > 0) { adoptShared(snap, { strategy: true }); return; }

  // 空库 = 第一次启用共享数据源：以主窗口这份为准，并把副窗口旧存档里的标的并进来
  const patch = { watch: {}, metal: state.metalWatch.slice(), macro: (state.macroWatch || []).slice() };
  for (const m of MARKETS) patch.watch[m] = (state.watch[m] || []).slice();
  if (WIN_ROLE === 'primary') {
    let w2 = null;
    try { w2 = JSON.parse(localStorage.getItem('tl.state.v4.w2') || 'null'); } catch { w2 = null; }
    if (w2 && w2.watch && typeof w2.watch === 'object') {
      for (const m of MARKETS) {
        const extra = Array.isArray(w2.watch[m]) ? w2.watch[m] : [];
        for (const sym of extra) if (typeof sym === 'string' && !patch.watch[m].includes(sym)) patch.watch[m].push(sym);
      }
    }
  }
  await pushShared(patch, 3);
}

/** 订阅广播 + 写者归属（策略撮合只由 owner 推进，避免两窗重复成交） */
function initSharedRuntime() {
  const api = sharedApi();
  if (!api) { SHARE.ready = true; return; }
  if (typeof api.onStateChanged === 'function') {
    api.onStateChanged((ev) => {
      const snap = ev && ev.snapshot;
      if (!snap) return;
      if (Number.isFinite(ev.rev)) {
        if (ev.rev <= SHARE.rev) return;
        SHARE.rev = ev.rev;
      }
      /* 自己那次写的回声只推进 rev，**绝不回灌本地状态**：
       * 连续的本地编辑（改档位/删挂单/标成交）会先后发出多个补丁，
       * 早期补丁的快照晚于最新编辑到达时，回灌会把刚做的编辑抹掉。
       * 远端窗口的改动（origin 不是本窗口）才真正应用。 */
      if (Number.isFinite(ev.origin) && SHARE.myId && ev.origin === SHARE.myId) return;
      adoptShared(snap, { strategy: true });
    });
  }
  const syncOwner = () => {
    if (strategyPanel && typeof strategyPanel.setOwner === 'function') {
      strategyPanel.setOwner(SHARE.myId === SHARE.ownerId);
    }
  };
  if (typeof api.winInfo === 'function') {
    api.winInfo().then((info) => {
      if (!info) return;
      SHARE.myId = info.id || 0;
      SHARE.ownerId = info.ownerId || 0;
      syncOwner();
    }).catch(() => { /* 老 preload：保持默认（副窗口默认不当写者） */ });
  }
  if (typeof api.onOwnerChanged === 'function') {
    api.onOwnerChanged((ev) => {
      if (!ev || !Number.isFinite(ev.ownerId)) return;
      SHARE.ownerId = ev.ownerId;
      syncOwner();
    });
  }
}
state.slots = state.slotsByMarket[state.market];

/* 宏观自选是「跨市场」的一份：不管当前在加密还是 A 股，都能从侧栏点开。
 * 独立存放，不塞进 state.watch[m] —— 否则切市场就看不见了，也不会被 TickerService
 * 当成正经交易标的去交易所批量拉报价。 */
/* 贵金属自选：跨市场独立一份，当前只在「指数」市场渲染为分组。
 * 不塞进 state.watch[m] —— 那样切市场就丢，还会被当成该市场的普通股/指数去拉报价。 */
const METAL_WATCH_KEY = 'tl.metal.watch';
state.metalWatch = (() => {
  const v = loadLS(METAL_WATCH_KEY, null);
  return Array.isArray(v) ? v.filter(isMetalSymbol) : METAL_DEFAULT_WATCH.slice();
})();

const MACRO_WATCH_KEY = 'tl.macro.watch';
state.macroWatch = (() => {
  const v = loadLS(MACRO_WATCH_KEY, null);
  if (!Array.isArray(v)) return DEFAULT_MACRO_WATCH.slice();
  const out = v.filter(isMacroSymbol);
  // 老存档没有新增的利率默认项，补进来让功能可见（保留用户原有顺序在前）
  for (const sym of DEFAULT_MACRO_WATCH) if (!out.includes(sym)) out.push(sym);
  return out;
})();
// 兼容旧存档：没存过 metalWatch 时用默认贵金属清单
try {
  const savedState = JSON.parse(localStorage.getItem(STATE_KEY) || '{}');
  if (Array.isArray(savedState.metalWatch)) {
    state.metalWatch = savedState.metalWatch.filter(isMetalSymbol);
  }
} catch { /* 没有存档就用默认 */ }
/** 自选行显示的最新值/较上期变化（后台预热 + 打开图表时写入） */
const macroQuoteMap = new Map();

const persist = throttle(() => {
  const payload = {
    market: state.market,
    provider: state.provider,
    layout: state.layout,
    theme: state.theme,
    updown: state.updown,
    slotsByMarket: state.slotsByMarket,
    stockProviders: state.stockProviders,
  };
  /* 自选 / 贵金属的权威在共享库（主进程那一份）。这里只给主窗口留一份**只读镜像**
   * 当离线兜底；副窗口一个字都不写 —— 否则「两个屏幕各存一份自选」的老问题又回来了。 */
  if (WIN_ROLE === 'primary') {
    payload.watch = state.watch;
    payload.metalWatch = state.metalWatch;
  }
  saveLS(STATE_KEY, payload);
}, 400);

const charts = [];
const tickerMap = new Map();
let ticker = null;

/* 自选名称：东财/腾讯的批量报价本来就带名称，顺手存一份到本地。
 * 冷启动第一帧还没拿到报价时，先用预设自选里的中文名兜底，不至于只显示代码。 */
const NAME_LS_KEY = 'tl.nm';
const nameMap = new Map();

/* 名称里出现替换字符（U+FFFD）＝ 解码错了（腾讯行情是 GBK，曾按 UTF-8 读过）。
 * 这种名字既不能显示也不能落盘：读的时候丢掉、写的时候拒绝，下一轮报价会用
 * 正确编码重新写一份。不清理的话它会一直躺在 localStorage 里，换网络也好不了。 */
const BAD_NAME = /\uFFFD/;

function loadNames() {
  try {
    const saved = JSON.parse(loadLS(NAME_LS_KEY, '{}'));
    for (const [k, v] of Object.entries(saved || {})) {
      if (!v) continue;
      if (BAD_NAME.test(v)) { namesDirty = true; continue; }   // 旧版本存下的乱码名，丢弃并重写
      nameMap.set(k, v);
    }
  } catch { /* 坏数据忽略，下一轮报价会补上 */ }
  for (const m of Object.keys(STOCK_MARKETS)) {
    for (const [sym, nm] of STOCK_MARKETS[m].watch) if (nm && !nameMap.has(sym)) nameMap.set(sym, nm);
  }
  if (namesDirty) rememberNames([]);   // 把清洗后的表落盘
}

let namesDirty = false;
let namesTimer = 0;
/** 收集报价里的名称；有变化才落盘，且节流写（报价 6 秒一轮，不能每次都写 localStorage） */
function rememberNames(rows) {
  for (const r of rows) {
    if (!r.name || BAD_NAME.test(r.name)) continue;   // 乱码名不许进表（见 BAD_NAME 注释）
    if (nameMap.get(r.symbol) !== r.name) { nameMap.set(r.symbol, r.name); namesDirty = true; }
  }
  if (!namesDirty) return;
  clearTimeout(namesTimer);
  namesTimer = setTimeout(() => {
    namesDirty = false;
    try { saveLS(NAME_LS_KEY, JSON.stringify(Object.fromEntries(nameMap))); } catch { /* 配额满就算了 */ }
  }, 4000);
}

const nameOf = (symbol) => nameMap.get(symbol) || '';

/* 首屏取多少根：按「这个周期实际能拿到多少历史」给，别一律 1000。
 * 1h 的 2500 根≈3 个月（加密）/2.5 年（A股），5m 的 6000 根≈20 天（加密）/6 个月（A股）；
 * 一律 1000 的话 1h 只剩东财的 126 根，用户看到的就是「只有最近一个月」。
 * 日线给 2000 根：加密约 5.5 年、A股约 8 年，长期趋势才看得完整。 */
const INIT_BARS = {
  '1m': 1000, '5m': 6000, '15m': 4000, '30m': 3000, '1h': 2500,
  '1d': 2000, '1w': 1200, '1M': 600,
};
const initBarsOf = (iv) => INIT_BARS[iv] || 1000;

/** 首屏根数还要受数据源限制：Infoway 免费档 1 次/秒，一次要 2500 根要翻 5 页，
 *  必然撞上 klcache 的 10 秒冷启动上限（表现为「一换源就自动降级」）。
 *  这类源只取 500 根，往左拉时再按 500 一页补。 */
const loadBarsFor = (interval, providerId) => Math.min(
  initBarsOf(interval),
  (PROVIDERS[providerId] && PROVIDERS[providerId].firstBars) || Infinity,
);

/** 搜索结果 / 加入自选时立刻记下名称，不必等下一轮报价（最长要 6 秒） */
function rememberName(symbol, name) {
  if (!symbol || !name || BAD_NAME.test(name)) return;
  if (nameMap.get(symbol) === name) return;
  nameMap.set(symbol, name);
  namesDirty = true;
  rememberNames([]);   // 复用同一套节流落盘
}

loadNames();

/* ------------------------------------------------------------------ 图标 */

const ICONS = {
  cursor: '<svg viewBox="0 0 18 18" fill="none"><path d="M4.4 2.6l9.4 6.1-4.3.9-2.1 4.5z" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round"/></svg>',
  trend: '<svg viewBox="0 0 18 18" fill="none"><path d="M3.2 13.8L14.8 4.2" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/><circle cx="3.2" cy="13.8" r="1.8" fill="currentColor"/><circle cx="14.8" cy="4.2" r="1.8" fill="currentColor"/></svg>',
  ray: '<svg viewBox="0 0 18 18" fill="none"><path d="M3.2 13.8L14.8 4.2" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/><path d="M11.6 3.5l3.4-.3-.3 3.4" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/><circle cx="3.2" cy="13.8" r="1.8" fill="currentColor"/></svg>',
  hline: '<svg viewBox="0 0 18 18" fill="none"><path d="M2 9h14" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/><circle cx="9" cy="9" r="1.8" fill="currentColor"/></svg>',
  rect: '<svg viewBox="0 0 18 18" fill="none"><rect x="3" y="4.6" width="12" height="8.8" rx="1.2" stroke="currentColor" stroke-width="1.4"/></svg>',
  fib: '<svg viewBox="0 0 18 18" fill="none"><path d="M2 4h14M2 7.3h14M2 10.6h14M2 13.9h14" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-dasharray="2.4 2"/></svg>',
  measure: '<svg viewBox="0 0 18 18" fill="none"><path d="M3 12.6L12.6 3l2.4 2.4L5.4 15z" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round"/><path d="M7.2 8.4l1.5 1.5M9.5 6.1l1.5 1.5" stroke="currentColor" stroke-width="1.1"/></svg>',
  eraser: '<svg viewBox="0 0 18 18" fill="none"><path d="M3.6 10.6l5-5a1.6 1.6 0 012.3 0l2.5 2.5a1.6 1.6 0 010 2.3l-3.4 3.4H6.3z" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round"/><path d="M6 15.4h9" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/></svg>',
  eye: '<svg viewBox="0 0 14 14" fill="none"><path d="M1.4 7S3.4 3.4 7 3.4 12.6 7 12.6 7 10.6 10.6 7 10.6 1.4 7 1.4 7z" stroke="currentColor" stroke-width="1.2"/><circle cx="7" cy="7" r="1.5" stroke="currentColor" stroke-width="1.2"/></svg>',
  eyeOff: '<svg viewBox="0 0 14 14" fill="none"><path d="M2.4 2.4l9.2 9.2" stroke="currentColor" stroke-width="1.2" stroke-linecap="round"/><path d="M5.2 4.1A6.6 6.6 0 017 3.8c3.6 0 5.6 3.2 5.6 3.2a10 10 0 01-2 2.4M3.4 5.2A9.7 9.7 0 001.4 7S3.4 10.2 7 10.2c.6 0 1.2-.1 1.7-.3" stroke="currentColor" stroke-width="1.2" stroke-linecap="round"/></svg>',
  gear: '<svg viewBox="0 0 14 14" fill="none"><circle cx="7" cy="7" r="1.9" stroke="currentColor" stroke-width="1.2"/><path d="M7 1.4v1.5M7 11.1v1.5M1.4 7h1.5M11.1 7h1.5M3 3l1.1 1.1M9.9 9.9L11 11M11 3L9.9 4.1M4.1 9.9L3 11" stroke="currentColor" stroke-width="1.2" stroke-linecap="round"/></svg>',
  trash: '<svg viewBox="0 0 14 14" fill="none"><path d="M2.6 3.8h8.8M5.4 3.8V2.6h3.2v1.2M4 3.8l.5 7.4h5l.5-7.4" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  grid1: '<svg viewBox="0 0 14 14" fill="none"><rect x="1.6" y="1.6" width="10.8" height="10.8" rx="1.4" stroke="currentColor" stroke-width="1.3"/></svg>',
  grid2: '<svg viewBox="0 0 14 14" fill="none"><rect x="1.4" y="1.6" width="5.2" height="10.8" rx="1.2" stroke="currentColor" stroke-width="1.2"/><rect x="7.4" y="1.6" width="5.2" height="10.8" rx="1.2" stroke="currentColor" stroke-width="1.2"/></svg>',
  grid4: '<svg viewBox="0 0 14 14" fill="none"><rect x="1.4" y="1.4" width="4.9" height="4.9" rx="1.1" stroke="currentColor" stroke-width="1.2"/><rect x="7.7" y="1.4" width="4.9" height="4.9" rx="1.1" stroke="currentColor" stroke-width="1.1"/><rect x="1.4" y="7.7" width="4.9" height="4.9" rx="1.1" stroke="currentColor" stroke-width="1.1"/><rect x="7.7" y="7.7" width="4.9" height="4.9" rx="1.1" stroke="currentColor" stroke-width="1.1"/></svg>',
};

/* ------------------------------------------------------------------ 工具 */

const grid = $('#grid');
const tfBar = $('#tfBar');
const layoutSeg = $('#layoutSeg');
const toolrail = $('#toolrail');
const watchlistEl = $('#watchlist');
const toastEl = $('#toast');

let toastTimer = null;
function toast(msg, ms = 2200) {
  toastEl.textContent = msg;
  toastEl.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toastEl.classList.remove('show'), ms);
}

// 战场侧栏在 boot 阶段才创建，但 updateTopbar 更早就会调用它
let warPanel = null;
const activeEntry = () => charts[state.active] || null;

/** 自选里怎么显示代码：加密把 USDT 拆成 /USDT，股票原样保留后缀（后缀即交易所线索） */
const displaySymbol = (s) => {
  if (isForexSymbol(s)) return fxDisplayCode(fxCodeOf(s));
  if (isMacroSymbol(s)) {
    const ind = macroIndicatorOf(s);
    return ind ? macroShortName(ind) : String(s);
  }
  const sym = String(s);
  // 贵金属在自选里显示中文名（GC00Y.MT → COMEX黄金）
  if (isMetalSymbol(sym)) return metalDisplayOf(sym);
  // 永续：BTCUSDT.P → BTC/USDT 永续（交易所侧与现货同名，标出来才分得清）
  if (isFuturesSymbol(sym)) {
    const raw = futSymbolOf(sym);
    const q = quoteOfSymbol(raw);
    return q ? `${raw.slice(0, -q.length)}/${q} 永续` : raw;
  }
  // 加密一律显示成 BASE/QUOTE（BTC/USDT、ETH/BTC…）；股票后缀 .US/.SH 原样保留
  const q = quoteOfSymbol(sym);
  return q && !sym.includes('.') ? `${sym.slice(0, -q.length)}/${q}` : sym;
};

function slotOf(i) {
  if (!state.slots[i]) state.slots[i] = { ...DEFAULT_SLOT[state.market], indicators: [] };
  return state.slots[i];
}

/* -------------------------------------------------------------- 顶部栏 */

function buildTfBar() {
  tfBar.innerHTML = '';
  const allowed = providerIntervals(state.provider);
  // 宏观标的只有一种频率（月 / 季），顶栏别露出 1m/4h 这些点不动的按钮
  const entry = activeEntry();
  const mInd = entry && isMacroSymbol(entry.chart.symbol) ? macroIndicatorOf(entry.chart.symbol) : null;
  const macroIv = mInd ? [macroIntervalOf(mInd)] : null;
  for (const tf of INTERVALS) {
    if (macroIv ? !macroIv.includes(tf.id) : !allowed.includes(tf.id)) continue;
    const btn = el('button', { text: tf.label, 'data-tf': tf.id });
    btn.addEventListener('click', () => applyInterval(tf.id));
    tfBar.appendChild(btn);
  }
}

function buildLayoutSeg() {
  layoutSeg.innerHTML = '';
  [[1, ICONS.grid1], [2, ICONS.grid2], [4, ICONS.grid4]].forEach(([n, icon]) => {
    const btn = el('button', { html: icon, title: `${n} 图` });
    btn.addEventListener('click', () => setLayout(n));
    layoutSeg.appendChild(btn);
  });
}

/** 侧栏市场标签：加密 / A股 / 港股 / 美股 / 指数 */
function buildMarketTabs() {
  const box = $('#mkTabs');
  if (!box) return;
  box.innerHTML = '';
  for (const m of MARKETS) {
    const btn = el('button', {
      text: MARKET_LABEL[m],
      title: m === 'crypto' ? '加密货币（Binance / Gate）'
        : m === 'fx' ? '外汇（东方财富 / 新浪）' : `${MARKET_LABEL[m]}行情`,
    });
    btn.dataset.market = m;
    if (m === state.market) btn.classList.add('on');
    btn.addEventListener('click', () => switchMarket(m));
    box.appendChild(btn);
  }
}

function updateTopbar() {
  if (warPanel) warPanel.sync();
  const entry = activeEntry();
  if (!entry) return;
  const { chart } = entry;
  // 顶栏和自选用同一套写法：加密显示成 BASE/QUOTE（BTC/USDT、ETH/BTC），股票保持原样
  $('#symName').textContent = displaySymbol(chart.symbol);
  const ex = $('#symEx');
  const mInd = isMacroSymbol(chart.symbol) ? macroIndicatorOf(chart.symbol) : null;
  if (ex) ex.textContent = mInd ? '宏观' : (state.market === 'crypto' ? '' : (exchangeLabel(chart.symbol) || ''));

  const t = mInd ? null : tickerMap.get(chart.symbol);
  const lastBar = chart.bars[chart.bars.length - 1];
  let priceText = '--';
  let chgText = '--';
  let chgDir = null;
  if (mInd && lastBar) {
    // 宏观蜡烛的 open 就是上一期的值，所以 c-o 即「较上期变化」；
    // 同比类显示百分点，不是 (c-o)/o 的相对涨跌幅。
    const diff = Math.round((lastBar.c - lastBar.o) * 1e6) / 1e6;
    priceText = fmtMacroValue(mInd, lastBar.c);
    chgText = macroDeltaText(mInd, diff);
    chgDir = diff >= 0;
  } else {
    const price = t ? t.price : (lastBar ? lastBar.c : null);
    let pct = t ? t.changePct : null;
    if (pct === null && lastBar && chart.bars.length > 1) {
      const prev = chart.bars[chart.bars.length - 2].c;
      pct = ((lastBar.c - prev) / prev) * 100;
    }
    priceText = price === null ? '--'
      : fmtPrice(price, isForexSymbol(chart.symbol) ? FOREX_DIGITS : chart.digits);
    if (pct !== null) { chgText = fmtPct(pct); chgDir = pct >= 0; }
  }
  $('#lastPrice').textContent = priceText;
  const chg = $('#chgPct');
  chg.textContent = chgText;
  chg.className = `chg${chgDir === null ? '' : (chgDir ? ' up' : ' down')}`;

  [...tfBar.children].forEach((b) => {
    b.classList.toggle('active', b.dataset.tf === chart.interval);
  });
  [...layoutSeg.children].forEach((b, i) => {
    b.classList.toggle('active', [1, 2, 4][i] === state.layout);
  });
}

/* -------------------------------------------------------------- 自选列表 */

let dragSym = null;

/* 自选行键盘可达：Tab 能进入，Enter/Space 切图，↑↓ 换行，Delete 移出。
 * 行里嵌着 .rm 按钮，不适合套 role=button（交互元素不能嵌套），
 * 所以用 tabindex + aria-label 标明语义，键位在 keydown 里处理。 */
function bindWatchRow(row, sym, onRemove) {
  row.tabIndex = 0;
  row.setAttribute('aria-label', `${displaySymbol(sym)}，回车切换图表，Delete 移出自选`);
  row.addEventListener('keydown', (e) => {
    const k = e.key;
    if (k === 'Enter' || k === ' ' || k === 'Spacebar') {
      e.preventDefault();
      applySymbol(sym);
      return;
    }
    if (k === 'Delete' || k === 'Backspace') {
      e.preventDefault();
      const i = [...watchlistEl.querySelectorAll('.wl-row')].indexOf(row);
      onRemove();
      focusWatchRow(i);
      return;
    }
    if (k === 'ArrowDown' || k === 'ArrowUp' || k === 'Home' || k === 'End') {
      e.preventDefault();
      const rows = [...watchlistEl.querySelectorAll('.wl-row')];
      if (!rows.length) return;
      let i = rows.indexOf(row);
      if (k === 'ArrowDown') i = Math.min(rows.length - 1, i + 1);
      else if (k === 'ArrowUp') i = Math.max(0, i - 1);
      else if (k === 'Home') i = 0;
      else i = rows.length - 1;
      rows[i].focus();
    }
  });
}

/* 删除后把焦点落回同位置；删的是最后一行就落到新的最后一行 */
function focusWatchRow(i) {
  const rows = [...watchlistEl.querySelectorAll('.wl-row')];
  if (!rows.length) return;
  rows[Math.max(0, Math.min(i, rows.length - 1))].focus();
}

function renderWatchlist() {
  watchlistEl.innerHTML = '';
  const showMetals = state.market === 'idx' && state.metalWatch.length > 0;
  if (!state.watchlist.length && !showMetals) {
    watchlistEl.appendChild(el('div', { class: 'wl-empty', text: '列表为空，点右上角 + 添加品种' }));
    return;
  }
  const activeSym = activeEntry() ? activeEntry().chart.symbol : null;

  for (const sym of state.watchlist) {
    const t = tickerMap.get(sym);
    const row = el('div', { class: `wl-row${sym === activeSym ? ' active' : ''}` });
    row.appendChild(el('div', { class: 's', text: displaySymbol(sym) }));
    // 稳定币对（USDC/USDT）报价约 1.0000x，默认 3 位会糊成 1.001；外汇仍固定 4 位
    const digits = isForexSymbol(sym) ? FOREX_DIGITS
      : (isStablePair(sym) ? STABLE_DIGITS : undefined);
    row.appendChild(el('div', {
      class: 'p',
      text: t ? fmtPrice(t.price, digits) : '--',
    }));
    const pct = t ? t.changePct : null;
    // 第二行：名称在左、涨跌幅靠右（与上面的价格列右边缘对齐）。
    // 加密没有中文名，只剩涨跌幅，space-between 下单元素自然贴左，和原来一致。
    const sub = el('div', { class: 'wl-sub' });
    const nm = nameOf(sym);
    if (nm) sub.appendChild(el('span', { class: 'n', text: nm, title: nm }));
    sub.appendChild(el('span', {
      class: `c ${pct === null ? '' : pct >= 0 ? 'up' : 'down'}`,
      text: pct === null ? '' : fmtPct(pct),
    }));
    row.appendChild(sub);

    const removeRow = () => {
      const i = state.watchlist.indexOf(sym);
      if (i >= 0) state.watchlist.splice(i, 1);
      syncWatchlist();
    };
    const rm = el('button', {
      class: 'rm',
      html: '<svg viewBox="0 0 12 12" fill="none"><path d="M3 3l6 6M9 3l-6 6" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></svg>',
      title: '移出自选',
      'aria-label': `移出自选 ${displaySymbol(sym)}`,
    });
    rm.addEventListener('click', (e) => {
      e.stopPropagation();
      removeRow();
    });
    row.appendChild(rm);

    row.addEventListener('click', () => applySymbol(sym));
    bindWatchRow(row, sym, removeRow);

    // 拖拽排序：把一行拖到另一行上即可换位置
    row.draggable = true;
    row.addEventListener('dragstart', (e) => {
      dragSym = sym;
      row.classList.add('dragging');
      try {
        e.dataTransfer.effectAllowed = 'move';
        e.dataTransfer.setData('text/plain', sym);
      } catch { /* 某些环境 dataTransfer 只读 */ }
    });
    row.addEventListener('dragend', () => {
      dragSym = null;
      row.classList.remove('dragging');
    });
    row.addEventListener('dragover', (e) => {
      if (!dragSym) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = 'move';
      row.classList.add('drag-over');
    });
    row.addEventListener('dragleave', () => row.classList.remove('drag-over'));
    row.addEventListener('drop', (e) => {
      e.preventDefault();
      row.classList.remove('drag-over');
      if (!dragSym || dragSym === sym) return;
      moveInWatchlist(state.watchlist.indexOf(dragSym), state.watchlist.indexOf(sym));
    });

    watchlistEl.appendChild(row);
  }

  // 贵金属放在「指数」下面独立成组：报价走 Metal provider，不参与普通指数自选的拖拽排序
  if (showMetals) {
    watchlistEl.appendChild(el('div', { class: 'wl-group', text: '贵金属' }));
    for (const sym of state.metalWatch) {
      watchlistEl.appendChild(metalWatchRow(sym, activeSym));
    }
  }

  // 宏观数据：跟普通品种同一份列表，单独一组（不参与交易所报价轮询、不参与拖拽排序）
  if (state.macroWatch.length && state.market === 'idx') {
    watchlistEl.appendChild(el('div', { class: 'wl-group', text: '宏观数据' }));
    for (const sym of state.macroWatch) {
      if (macroIndicatorOf(sym)) watchlistEl.appendChild(macroWatchRow(sym, activeSym));
    }
  }
}

/** 贵金属自选行：结构与普通品种一致，右侧移出自选只动 metalWatch */
function metalWatchRow(sym, activeSym) {
  const t = tickerMap.get(sym);
  const m = metalOf(sym);
  const row = el('div', { class: `wl-row${sym === activeSym ? ' active' : ''}` });
  row.appendChild(el('div', { class: 's', text: metalDisplayOf(sym) }));
  row.appendChild(el('div', { class: 'p', text: t ? fmtPrice(t.price, m ? m.digits : undefined) : '--' }));
  const pct = t ? t.changePct : null;
  const sub = el('div', { class: 'wl-sub' });
  sub.appendChild(el('span', {
    class: 'n',
    text: m ? metalVenueLabel(m) : '',
  }));
  sub.appendChild(el('span', {
    class: `c ${pct === null ? '' : pct >= 0 ? 'up' : 'down'}`,
    text: pct === null ? '' : fmtPct(pct),
  }));
  row.appendChild(sub);
  const removeRow = () => {
    const i = state.metalWatch.indexOf(sym);
    if (i >= 0) state.metalWatch.splice(i, 1);
    saveLS(METAL_WATCH_KEY, state.metalWatch);
    renderWatchlist();
    publishWatch('metal');
  };
  const rm = el('button', {
    class: 'rm',
    html: '<svg viewBox="0 0 12 12" fill="none"><path d="M3 3l6 6M9 3l-6 6" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></svg>',
    title: '移出贵金属自选',
    'aria-label': `移出贵金属自选 ${metalDisplayOf(sym)}`,
  });
  rm.addEventListener('click', (e) => {
    e.stopPropagation();
    removeRow();
  });
  row.appendChild(rm);
  row.addEventListener('click', () => applySymbol(sym));
  bindWatchRow(row, sym, removeRow);
  return row;
}

/** 宏观自选行：数值按期次格式化，右侧写「较上期」的变化而不是 24h 涨跌 */
function macroWatchRow(sym, activeSym) {
  const ind = macroIndicatorOf(sym);
  const q = macroQuoteMap.get(macroKeyOf(sym));
  const row = el('div', { class: `wl-row wl-macro${sym === activeSym ? ' active' : ''}` });
  row.appendChild(el('div', { class: 's', text: macroShortName(ind), title: macroShortName(ind) }));
  row.appendChild(el('div', {
    class: 'p',
    text: q && q.value !== null ? fmtMacroValue(ind, q.value) : '--',
  }));
  const sub = el('div', { class: 'wl-sub' });
  sub.appendChild(el('span', { class: 'n', text: q ? q.period : '东财宏观', title: q ? q.period : '' }));
  const d = q ? q.diff : null;
  sub.appendChild(el('span', {
    class: `c ${d === null || d === undefined ? '' : d >= 0 ? 'up' : 'down'}`,
    text: d === null || d === undefined ? '' : macroDeltaText(ind, d),
    title: d === null || d === undefined ? '' : `较上期 ${macroDeltaText(ind, d)}`,
  }));
  row.appendChild(sub);
  const removeRow = () => {
    const i = state.macroWatch.indexOf(sym);
    if (i >= 0) state.macroWatch.splice(i, 1);
    saveLS(MACRO_WATCH_KEY, state.macroWatch);
    renderWatchlist();
    publishWatch('macro');
  };
  const rm = el('button', {
    class: 'rm',
    html: '<svg viewBox="0 0 12 12" fill="none"><path d="M3 3l6 6M9 3l-6 6" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></svg>',
    title: '移出宏观自选',
    'aria-label': `移出宏观自选 ${macroShortName(ind)}`,
  });
  rm.addEventListener('click', (e) => {
    e.stopPropagation();
    removeRow();
  });
  row.appendChild(rm);
  row.addEventListener('click', () => applySymbol(sym));
  bindWatchRow(row, sym, removeRow);
  return row;
}

/** 后台预热宏观自选项的数值（走 6 小时缓存），让侧栏一进来就有价可看 */
async function hydrateMacroQuotes() {
  const keys = state.macroWatch.map(macroKeyOf).filter(Boolean);
  if (!keys.length) return;
  await Promise.all(keys.map(async (key) => {
    const ind = macroIndicatorOf(macroSymbolOf(key));
    if (!ind) return;
    try {
      macroQuoteMap.set(key, macroQuote(await loadIndicator(ind)));
    } catch { /* 单个指标失败不影响其它 */ }
  }));
  renderWatchlist();
}

/** 调整自选顺序（拖拽用） */
function moveInWatchlist(from, to) {
  const arr = state.watchlist;
  if (from === to || from < 0 || from >= arr.length || to < 0 || to >= arr.length) return false;
  const [item] = arr.splice(from, 1);
  arr.splice(to, 0, item);
  syncWatchlist();
  return true;
}

/** 把品种加入当前市场自选（去重），刷新报价与列表 */
function addToWatchlist(symbol) {
  if (!symbol) return false;
  if (isMacroSymbol(symbol)) {
    if (state.macroWatch.includes(symbol)) {
      toast(`${displaySymbol(symbol)} 已在宏观自选`);
      return false;
    }
    state.macroWatch.push(symbol);
    saveLS(MACRO_WATCH_KEY, state.macroWatch);
    renderWatchlist();
    publishWatch('macro');
    toast(`已加入宏观自选：${displaySymbol(symbol)}`);
    return true;
  }
  if (isMetalSymbol(symbol)) {
    if (state.metalWatch.includes(symbol)) {
      toast(`${metalDisplayOf(symbol)} 已在贵金属自选`);
      return false;
    }
    state.metalWatch.push(symbol);
    saveLS(METAL_WATCH_KEY, state.metalWatch);
    renderWatchlist();
    publishWatch('metal');
    toast(`已加入贵金属自选：${metalDisplayOf(symbol)}`);
    return true;
  }
  if (state.watchlist.includes(symbol)) {
    toast(`${displaySymbol(symbol)} 已在自选`);
    return false;
  }
  state.watchlist.push(symbol);
  syncWatchlist();
  toast(`已加入自选：${displaySymbol(symbol)}`);
  return true;
}

/** 从自选里移出一个标的（普通 / 贵金属 / 宏观三处都找一遍），并同步到另一侧 */
function removeFromWatchlist(symbol) {
  if (!symbol) return false;
  const tryList = (arr, tag) => {
    if (!Array.isArray(arr)) return false;
    const i = arr.indexOf(symbol);
    if (i < 0) return false;
    arr.splice(i, 1);
    if (tag === 'metal') saveLS(METAL_WATCH_KEY, state.metalWatch);
    else if (tag === 'macro') saveLS(MACRO_WATCH_KEY, state.macroWatch);
    persist();
    renderWatchlist();
    if (tag === 'metal' || tag === 'macro') {
      publishWatch(tag);
    } else {
      if (ticker) { try { ticker.setSymbols(state.watchlist); ticker.refresh(); } catch { /* 源不支持 */ } }
      publishWatch(state.market);
    }
    return true;
  };
  return tryList(state.watchlist, state.market)
    || tryList(state.metalWatch, 'metal')
    || tryList(state.macroWatch, 'macro');
}

/** 持久化 + 刷新自选报价与列表（增删自选后统一走这里） */
function syncWatchlist() {
  persist();
  if (ticker) { ticker.setSymbols(state.watchlist); ticker.refresh(); }
  renderWatchlist();
  // 共享库是唯一权威：另一侧要立刻看到这次的增删/排序
  publishWatch(state.market);
}

/** 搜索里选中：加入自选并切换到该图 */
function openSymbol(symbol) {
  addToWatchlist(symbol);
  applySymbol(symbol);
}

/* ---------------------------------------------------------------- 图表 */

function drawingKey(symbol, interval) {
  return `tl.dw.${symbol}.${interval}`;
}

function saveDrawings(entry) {
  const { chart } = entry;
  saveLS(drawingKey(chart.symbol, chart.interval), chart.drawings.serialize());
}

function saveSlot(i, entry) {
  const slot = slotOf(i);
  slot.symbol = entry.chart.symbol;
  slot.interval = entry.chart.interval;
  // 只有用户真的拖过副图分隔条才记比例，否则沿用「按副图数量自动分配」
  slot.mainRatio = entry.chart.mainRatioCustom
    ? +clamp(entry.chart.mainRatio, 0.3, 0.88).toFixed(4)
    : null;
  slot.indicators = entry.chart.indicators.map((x) => ({
    type: x.type, params: x.params, colors: x.colors, visible: x.visible !== false,
  }));
  persist();
}

function setStatus(kind, msg) {
  const dot = $('#connDot');
  const text = $('#connText');
  const map = {
    loading: ['connecting', '加载中'],
    connecting: ['connecting', '连接中'],
    ready: ['live', '已就绪'],
    live: ['live', '实时'],
    // 有数据但补不到最新（上游连不上，显示的是本地缓存）—— 别拿绿点冒充实时
    stale: ['stale', '缓存'],
    reconnect: ['connecting', '重连中'],
    error: ['error', msg || '连接异常'],
  };
  const [cls, label] = map[kind] || ['', kind];
  dot.className = `dot ${cls}`;
  text.textContent = label;
  text.title = msg || '';
}

/**
 * 宏观标的：不走交易所 Feed，直接把东财的期次序列变成蜡烛，交给同一个 Chart 引擎。
 * 也就是说它和股票一样是「一个标的 = 一张 K 线」，能用缩放/十字光标/画线/回放。
 */
async function loadMacroEntry(entry, i, opts = {}) {
  const { chart } = entry;
  const ind = macroIndicatorOf(chart.symbol);
  const token = (entry.token || 0) + 1;
  entry.token = token;
  if (entry.feed) {
    try { entry.feed.close(); } catch { /* 已经关过 */ }
    entry.feed = null;              // refreshActive 见到空 feed 会重新走 loadEntry → 回到这里
  }
  chart.providerName = 'macro';
  chart.sourceLabel = ind && ind.source && ind.source.kind === 'bond'
    ? '东财 · 债券收益率' : '东财 · 宏观';
  chart.displayName = ind ? macroShortName(ind) : chart.symbol;
  chart.valueUnit = ind ? ind.unit : null;
  chart.valueDigits = ind ? ind.digits : null;
  chart.fixedDigits = null;
  chart.livePrice = null;
  chart.extPrice = null;
  const iv = ind ? macroIntervalOf(ind) : '1M';
  if (chart.interval !== iv) {
    chart.interval = iv;
    chart.drawings.load(loadLS(drawingKey(chart.symbol, iv), []));
  }
  setStatus('loading', '正在取东方财富宏观数据');
  try {
    if (!ind) throw new Error('未知的宏观指标');
    const parsed = await loadIndicator(ind, { force: Boolean(opts.refresh) });
    if (entry.token !== token) return;
    const bars = macroCandles(parsed.points);
    if (!bars.length) throw new Error('该指标暂无已公布数据');
    chart.setData(bars);
    strategyPanel.refresh();
    // 期次只有 24~36 根：默认 8px 会挤成一小坨，而 scrollToRealtime 又固定
    // 留 4 根右侧空白（宏观没有「未来」可留）。按画布宽铺开 + 右侧只留半根。
    // 画布尺寸可能要等首帧 resize 才稳定，所以再贴合一次；用户手动缩放过就不再自动改。
    const fitMacroBars = () => {
      // 日频利率有 900 根，别套用月频「按整屏铺开」的逻辑（会强行拉成 3px 一根）
      if (bars.length > 200) return;
      if (chart._macroFitSpacing != null
        && Math.abs(chart.timeScale.barSpacing - chart._macroFitSpacing) > 0.2) return;
      const w = Math.max(40, chart.timeScale.width || chart.plotW);
      const spacing = Math.max(3, Math.min(46, (w - 24) / Math.max(1, bars.length)));
      chart._macroFitSpacing = spacing;
      chart.timeScale.barSpacing = spacing;
      chart.timeScale.rightOffset = 0.6;
      chart.timeScale.clampOffset();
      chart.render();
      chart.renderOverlay();
    };
    fitMacroBars();
    requestAnimationFrame(fitMacroBars);
    macroQuoteMap.set(ind.key, macroQuote(parsed));
    saveSlot(i, entry);
    buildTfBar();
    const last = bars[bars.length - 1];
    setStatus('live', `${chart.displayName} · 最新期次 ${last.period} · 东方财富数据中心（${ind.freq === 'q' ? '季度' : '月度'}）`);
    startExtQuote();      // 顺手清掉上一张美股图残留的盘前/盘后价签
    updateTopbar();
    renderWatchlist();
    updateReplayBar();
    if (opts.refresh) toast(`已刷新 ${chart.displayName}（${bars.length} 期，截至 ${last.period}）`, 3200);
  } catch (err) {
    if (entry.token !== token) return;
    chart.setData([]);
    setStatus('error', err.message);
    toast(`宏观数据加载失败：${err.message}`, 4400);
    updateTopbar();
  }
}

async function loadEntry(entry, i, opts = {}) {
  const { chart } = entry;
  const slot = slotOf(i);
  // 宏观标的走独立的取数分支（它不属于任何交易所，也没有 WebSocket）
  if (isMacroSymbol(slot.symbol)) return loadMacroEntry(entry, i, opts);
  // 布局恢复时 slot 可能还停在宏观标的留下的 1M/1Q，周期栏要按当前激活图重建
  buildTfBar();
  chart.valueUnit = null;
  chart.valueDigits = null;
  chart.fixedDigits = isForexSymbol(slot.symbol) ? FOREX_DIGITS : null;
  const live = tickerMap.get(slot.symbol);
  chart.livePrice = live && Number.isFinite(live.price) ? live.price : null;
  // 主图水印 / 图例标题要跟顶栏一致显示 EUR/USD，别露内部符号 EURUSD.FX
  // 永续同理：BTCUSDT.P → BTC/USDT 永续
  chart.displayName = isForexSymbol(slot.symbol)
    ? fxDisplayCode(fxCodeOf(slot.symbol))
    : ((perpVenueOf(slot.symbol) || isMetalSymbol(slot.symbol)) ? displaySymbol(slot.symbol) : null);
  chart._macroFitSpacing = null;

  const token = (entry.token || 0) + 1;
  entry.token = token;
  // 永续按后缀固定走币安 fapi，节点切换只决定**现货**用哪家
  const feedProviderId = perpVenueOf(slot.symbol)
    || (isMetalSymbol(slot.symbol) ? 'metal' : state.provider);
  // 数据源可能刚被切换（含 Binance→Gate 自动降级），图例要跟着变
  chart.providerName = feedProviderId;
  chart.sourceLabel = sourceLabelFor(slot.symbol);
  // 左下角数据源标签只取决于标的（现货 ↔ 合约），不必等 K 线回来才更新
  updateSourceLabel();

  // 换标的/周期后最大痛点要重算（它按标的的持仓量算，和当前图表品种绑定）
  // 环境指标（VIX / 恐惧贪婪 / ahr999）同理：布局里恢复出来的指标也要补数据，
  // 否则重启后图上只剩一条空线（以前只在「添加」时才拉）
  if (chart.indicators.some((x) => ENV_TYPES.includes(x.type))) ensureSentimentSeries();

  if (entry.feed) entry.feed.close();
  // 「缓存已上屏」标记：这一轮的状态条/错误处理都要让着它（详见下面的 catch）
  let paintedFromCache = false;
  entry.feed = new Feed({
    symbol: slot.symbol,
    interval: slot.interval,
    provider: feedProviderId,
    onBar: (bar) => {
      if (entry.token !== token) return;
      // 断线重连后 WS 会直接推最新那根，中间的 K 线没人补 —— 图上就出现
      // 「一大段空白 + 右边孤零零一根」。检测到跳空就让它后台补一次。
      const prev = chart.bars[chart.bars.length - 1];
      const stepSec = INTERVAL_SEC[chart.interval] || 3600;
      // 逐笔推送的最新成价也要驱动价签 / 虚线（加密市场不走 ticker 轮询）
      chart.livePrice = Number.isFinite(bar.c) ? bar.c : null;
      chart.updateBar(bar);
      if (prev && bar.t - prev.t > stepSec * 2 && !chart.replay.active) entry.feed.notifyDiscontinuity();
      strategyPanel.refresh();
      updateTopbar();
    },
    onStatus: (s, m) => {
      if (entry.token !== token) return;
      // 缓存已经在图上：Feed 的 loading / connecting / reconnect 会把状态条刷成
      // 「加载中 / 连接中 / 重连中」，网络失败更不该刷成红色错误态 ——
      // 图是好的，状态就该稳定地写「缓存」。WS 真推上来之后的 live 照常显示。
      if (paintedFromCache
        && (s === 'loading' || s === 'connecting' || s === 'reconnect' || s === 'error')) return;
      setStatus(s, m);
    },
  });

  setStatus('loading');
  const wantBars = loadBarsFor(chart.interval, feedProviderId);
  // ① 缓存优先：这次读**不碰网络**（内存命中连磁盘都不读），同一帧内就能把 K 线画上去。
  //    用户重新打开看过的标的时，图先出来，网络在后面慢慢补。
  const cached = await readCachedBars({
    provider: PROVIDERS[feedProviderId],
    providerId: feedProviderId,
    symbol: slot.symbol,
    interval: chart.interval,
    limit: wantBars,
  }).catch(() => []);     // 读缓存失败（磁盘/归一化异常）就当没有，绝不能挡住正常取数
  if (entry.token !== token) return;      // 读缓存期间用户已经切走了
  if (cached.length && !chart.replay.active) {
    paintedFromCache = true;
    chart.setData(cached);
    chart.sourceLabel = `${sourceLabelFor(slot.symbol)} · 缓存`;
    strategyPanel.refresh();
    chart.renderOverlay();
    setStatus('stale', `本地缓存 · 后台更新中（截至 ${new Date(cached[cached.length - 1].t * 1000).toLocaleString('zh-CN', { hour12: false })}）`);
    updateTopbar();
    // 先连上（WS / 轮询），别等历史补齐 —— 否则最新一根要等完整一轮取数才动
    entry.feed.connect();
  }

  try {
    const bars = await entry.feed.load(wantBars, {
      // 每次查看都整段重取一遍窗口历史并与缓存合并：既发现新增的 K 线，
      // 也能发现上游修订过的旧 K 线（复权口径调整、补发的分钟线等）。
      refresh: paintedFromCache || Boolean(opts.refresh),
      // 首屏可能是借来的旧缓存（当前源没数据时）。后台补到当前源的新数据后走这里替换，
      // 令牌不变（没切标的）且不在回放中才推给图表。
      onLate: (fresh) => {
        if (entry.token !== token || chart.replay.active || !fresh.length) return;
        const lt = fresh[fresh.length - 1].t;
        // 窗口内整段换新的，更早的历史（用户左拉出来的）留着；
        // keepZoom/keepView：后台补的是同一段行情，别把缩放/滚动位置重置掉
        chart.setData(mergeFresh(chart, fresh), { keepZoom: true, keepView: true });
        strategyPanel.refresh();
        // 后台补到的就是当前节点的数据了（借来的标记由 Feed._repair 负责清）
        chart.sourceLabel = sourceLabelFor(chart.symbol);
        chart.renderOverlay();
        setStatus(isStaleQuote(chart.symbol, chart.interval, lt) ? 'stale' : 'live', `数据截至 ${new Date(lt * 1000).toLocaleString('zh-CN', { hour12: false })}`);
        updateTopbar();
      },
    });
    if (entry.token !== token) return; // 用户已切换品种，丢弃旧请求
    if (paintedFromCache) {
      // 合并而不是整段替换：用户左拉出来的更早历史、刚调好的缩放和滚动位置都保住。
      // 但先看这次的窗口是不是图上早就有 —— 有就不画，见 freshCovered 的注释。
      if (!freshCovered(chart.bars, bars)) {
        chart.setData(mergeFresh(chart, bars), { keepZoom: true, keepView: true });
        strategyPanel.refresh();
      }
    } else {
      chart.setData(bars);
      strategyPanel.refresh();
    }
    entry.fallbackStep = 0;            // 加载成功，降级进度归零（下次还能重新降）
    if (!paintedFromCache) entry.feed.connect();

    // 拿到数据 ≠ 拿到「最新的」数据。上游连不上时 getBars 会退回本地缓存，
    // 此时最后一根可能停在几个小时前 —— 状态要如实标成「缓存」，不能亮绿点说实时。
    const lastT = bars.length ? bars[bars.length - 1].t : 0;
    // 收盘后「距今 18 小时」是正常的（休市），只有期间真的开过盘才算没拿到最新
    const stale = isStaleQuote(chart.symbol, chart.interval, lastT);
    // 借来的数据要标明出处：选了 A 节点却显示 B 节点的缓存，
    // 不写清楚就成了「换了节点但行情没变」的假象
    const bf = entry.feed.borrowedFrom;
    if (bf) {
      const cur = providerLabelOf(slot.symbol);
      setStatus('stale', `${cur} 暂不可用，当前显示的是 ${PROVIDER_LABEL[bf] || bf} 的缓存`);
    } else {
      // 鼠标悬停能看到「数据截至什么时候」，排查「是不是旧数据」时不用猜
      setStatus(stale ? 'stale' : 'live', lastT
        ? `数据截至 ${new Date(lastT * 1000).toLocaleString('zh-CN', { hour12: false })}`
        : '');
    }

    // 解析成功后 secid 已缓存，这时才能确定到底是 NASDAQ 还是 NYSE
    // 借来数据时图例也要标出来源，否则「换了节点但行情没变」说不通
    chart.sourceLabel = bf
      ? `${providerLabelOf(slot.symbol)} · 借 ${PROVIDER_LABEL[bf] || bf}`
      : sourceLabelFor(slot.symbol);
    chart.render();
    startExtQuote();
    chart.renderOverlay();   // 图例画在 overlay 层，render() 不会重画它
    // 换标的 / 切周期后对比标的要跟着换数据（同周期、同时间轴）
    ensureCompareData(entry);
  } catch (err) {
    if (entry.token !== token) return;

    // 缓存已经画在图上：请求失败 / 返回空都只是「这一轮没更新成功」，
    // 继续显示缓存 —— 不空图、不红条、也不自动切源（切源会改掉用户选的节点，
    // 还可能把这份缓存换成空的）。状态条已经写着「缓存」，信息不缺。
    if (paintedFromCache) {
      console.warn('[loadEntry] 后台更新失败，继续显示本地缓存', err && err.message);
      chart.sourceLabel = `${sourceLabelFor(slot.symbol)} · 缓存`;
      setStatus('stale', `${providerLabelOf(slot.symbol)} 暂时没取到新数据，继续显示本地缓存`);
      chart.renderOverlay();
      startExtQuote();
      updateTopbar();
      ensureCompareData(entry);
      return;
    }

    // 加密源降级：按 CRYPTO_FALLBACK 依次往下走（binance → okx → gate → lbank）。
    // 每失败一步降一次，全试过还不行就老实报错，别无限重试。
    // 注意 chain 是按**当前**源算的，所以降级后下一次查的是新源自己的链。
    // 永续没有可降级的同族源：换加密节点（OKX/Gate 现货）也取不到币安合约 / HL 永续
    const chain = (perpVenueOf(slot.symbol) || isMetalSymbol(slot.symbol))
      ? []
      : state.market === 'crypto'
      ? (CRYPTO_FALLBACK[state.provider] || [])
      : state.market === 'fx'
        // 新浪外汇 / 雅虎外汇只是一个「替代取数口」，出问题就退回东财外汇
        ? (state.provider === 'forex' ? [] : ['forex'])
        : (state.provider !== 'eastmoney' ? ['eastmoney'] : []);
    const fallback = chain[entry.fallbackStep || 0] || null;
    if (fallback) {
      entry.fallbackStep = (entry.fallbackStep || 0) + 1;
      const from = state.provider;
      state.provider = fallback;
      if (state.market === 'crypto') state.cryptoProvider = fallback;
      else state.stockProviders[state.market] = fallback;
      $('#srcText').textContent = PROVIDER_LABEL[fallback];
      persist();
      if (ticker) ticker.stop();
      ticker = new TickerService(state.provider, state.watchlist.concat(state.metalWatch), onTickers);
      ticker.start();
      // 刚在节点菜单里手动选过 → 把「为什么不通」一起说出来，
      // 否则用户只看到「已切回 Binance」，以为是自己点错了
      const manual = state.lastManualAt && Date.now() - state.lastManualAt < 30000;
      toast(manual
        ? `${PROVIDER_LABEL[from]} 不可用（${err.message}），已切回 ${PROVIDER_LABEL[fallback]}`
        : `${PROVIDER_LABEL[from]} 连不上，已自动切换到 ${PROVIDER_LABEL[fallback]}`, 4200);
      return loadEntry(entry, i);
    }

    console.warn('[loadEntry] 行情加载失败', state.provider, slot.symbol, err && err.stack ? err.stack : err);
    // 失败就清空，别让上一个标的（或上一轮）的 K 线继续挂在图上冒充当前标的
    chart.setData([]);
    strategyPanel.refresh();
    setStatus('error', err.message);
    // 连不上和「这只票没数据」是两回事，提示要分开：
    // 前者多半是当前网络到不了交易所（币安/Gate 都在境外），用户该去查网络/代理
    const netErr = /timeout|HTTP 0\b|HTTP 0 |Failed to fetch|ECONN|ENOTFOUND|network|abort|没有取到 K 线/i.test(String(err.message));
    // 「上游只给了快照」是数据源覆盖问题，不是网络问题 —— 要告诉用户换源，而不是查网络
    const noHist = /暂无 .*历史|只返回 \d+ 根/.test(String(err.message));
    toast(noHist
      ? `${providerLabelOf(slot.symbol)} 没有这个标的的历史 K 线（上游只给当日快照）；换一个数据源试试`
      : netErr
        ? `${providerLabelOf(slot.symbol)} 连不上（当前网络到不了该交易所）；有本地缓存时会先显示历史 K 线`
        : `${providerLabelOf(slot.symbol)} 加载失败：${err.message}`, 4800);
  }
  // 换标的可能把「现货 ↔ 合约」换了，左下角的数据源标签要跟着变
  updateSourceLabel();
  updateTopbar();
}

/**
 * 后台补回来的窗口，是不是图上**已经有**了（同时间戳、同收盘价全都能对上）。
 *
 * 能对上就别重画。两个原因：
 *   1. 省一次全量重绘 —— 缓存已经是最新时这是常态；
 *   2. `mergeFresh` 会拿旧窗口整段替换，把 **WS 刚推上来、或测试注入的那根新 K 线
 *      一起抹掉**（它的时间戳比 fresh 的尾部还新）。图会「倒退一根」，策略引擎也会
 *      再推进一次，挂单/成交凭空动一下。
 */
function freshCovered(shown, fresh) {
  if (!shown || !shown.length || !fresh || !fresh.length) return false;
  const map = new Map();
  for (const b of shown) map.set(b.t, b.c);
  for (const b of fresh) {
    const c = map.get(b.t);
    if (c === undefined || c !== b.c) return false;
  }
  return true;
}

/**
 * 把新取到的「最近窗口」接回图表已有数据上。
 * 窗口内整段用新的（避免两个源的价格混在一段里），窗口外的更早历史保留 ——
 * 否则后台补一次数、或点一次刷新，用户左拉加载的历史就被截掉了。
 *
 * **必须「接得上」才合并**：首屏可能是借来的别的源旧缓存（例如 LBank 的 5m 停在 10-28），
 * 而当前源的新窗口从 10-30 开始 —— 无缝判据不满足时整段换掉，否则就是
 * 「10-28 的旧段 + 10-30 的新段」外加中间一个六天的洞，还混了两个源的价格。
 */
function mergeFresh(chart, fresh) {  if (!fresh || !fresh.length) return chart.bars;
  const cut = fresh[0].t;
  const older = chart.bars ? chart.bars.filter((b) => b.t < cut) : [];
  if (older.length < 2) return fresh;
  const gap = older[older.length - 1].t - older[older.length - 2].t;
  const connectable = gap > 0 && (cut - older[older.length - 1].t) <= gap * 1.5;
  return connectable ? older.concat(fresh) : fresh;
}

/**
 * 右上角「刷新」：把当前窗口（最近 1000 根）整段重取一遍。
 * 与切周期不同，这里**不清图**：失败了还能继续看原来的 K 线，只是状态标红。
 * 也不做跨源借用 —— 刷新的意义就是要当前数据源的真实数据。
 */
let refreshSeq = 0;

async function refreshActive() {
  const entry = activeEntry();
  if (!entry) return;
  const { chart } = entry;
  const btn = $('#btnRefresh');
  // 连点时先完成的那一轮不能把后一轮的动画提前停掉
  const my = (refreshSeq += 1);
  btn.classList.add('spin');
  try {
    // feed 还没建好（例如切标的途中）时交给 loadEntry，必须 await，
    // 否则 finally 会立刻把还在加载的动画关掉
    if (!entry.feed) { await loadEntry(entry, state.active, { refresh: true }); return; }

    const token = (entry.token || 0) + 1;
    entry.token = token;
    // 回放中刷新会把数据整体换掉，回放游标就失去意义了 —— 先退出回放
    if (chart.replay.active) {
      chart.stopReplay();
      replayBar.classList.remove('show');
      $('#btnReplay').classList.remove('active');
    }
    setStatus('loading');
    try {
      const bars = await entry.feed.load(loadBarsFor(chart.interval, state.provider), { refresh: true });
      if (entry.token !== token) return;
      // 刷新只重取当前窗口，别把左拉出来的更早历史截掉
      chart.setData(mergeFresh(chart, bars), { keepZoom: chart.bars.length > 0, keepView: true });
      strategyPanel.refresh();
      const lastT = bars.length ? bars[bars.length - 1].t : 0;
      const stale = isStaleQuote(chart.symbol, chart.interval, lastT);
      setStatus(stale ? 'stale' : 'live', lastT
        ? `数据截至 ${new Date(lastT * 1000).toLocaleString('zh-CN', { hour12: false })}`
        : '');
      chart.render();
      updateTopbar();
      const span = lastT ? new Date(lastT * 1000).toLocaleString('zh-CN', { hour12: false }) : '--';
      toast(stale
        ? `已刷新，但 ${PROVIDER_LABEL[state.provider]} 最新只到 ${span}`
        : `已刷新 ${chart.symbol} · ${chart.interval}（${bars.length} 根，截至 ${span}）`, 3200);
    } catch (err) {
      if (entry.token !== token) return;
      setStatus('error', err.message);
      toast(`刷新失败：${err.message}`, 4400);
    }
  } finally {
    // 成功 / 失败 / token 作废 / 切标的都算「这一轮结束」，动画必须停
    if (my === refreshSeq) btn.classList.remove('spin');
  }
}

function makeEntry(i) {
  const cell = document.createElement('div');
  cell.className = 'cell';
  cell.dataset.slot = String(i);
  grid.appendChild(cell);

  const slot = slotOf(i);
  const chart = new Chart(cell, {
    symbol: slot.symbol,
    interval: slot.interval,
    theme: state.theme,
    updown: state.updown,
    provider: state.provider,
  });

  const entry = { chart, feed: null, cell };

  // 主图图例胶囊上的「可见 / 参数 / 删除」按钮（画在 canvas 上，命中由 chart 负责）
  chart.onIndicatorAction = (action, key, rect) => {
    if (action === 'params') {
      const inst = chart.indicators.find((i) => i.key === key);
      if (!inst) return;
      // 弹层按锚点定位，这里把 canvas 上的矩形包装成 getBoundingClientRect
      openParams({ getBoundingClientRect: () => rect }, inst, entry);
      return;
    }
    saveSlot(state.active, entry);
  };

  // 副图高度：用户拖过分隔条就把比例记在这个分屏里，下次进来还原
  if (slot.mainRatio) {
    chart.mainRatio = clamp(+slot.mainRatio, 0.3, 0.88);
    chart.mainRatioCustom = true;
    chart._layout();
  }

  chart.drawings.load(loadLS(drawingKey(slot.symbol, slot.interval), []));
  // 旧版本可能把「经济数据」当副图指标存进 slot；现在它已经是独立标的，
  // 定义已移除 —— 恢复布局时直接丢掉未知类型，别让 compileIndicator 抛错
  chart.indicators = (slot.indicators || []).filter((ind) => INDICATORS[ind.type]).map((ind) => ({
    key: uid('ind'),
    type: ind.type,
    params: ind.params,
    colors: ind.colors,
    visible: ind.visible !== false,
  }));
  chart.rebuildIndicators();

  chart.onChange = () => { saveDrawings(entry); saveSlot(i, entry); };
  chart.onToolDone = () => renderToolrail();
  chart.onHover = throttle(() => {
    if (charts[state.active] === entry) updateTopbar();
  }, 250);
  chart.onNeedHistory = async () => {
    // 宏观一次就取回全部历史（36 个月 / 24 个季度），没有「更早的一页」
    if (isMacroSymbol(chart.symbol)) return [];
    const oldest = chart.bars[0] && chart.bars[0].t;
    if (!oldest || !entry.feed) return null;
    const limit = 1000;
    try {
      const older = await loadOlder(state.provider, chart.symbol, chart.interval, oldest, limit);
      const added = chart.prepend(older);
      // 前插历史后，成交与挂单记录里的蜡烛下标也要一起平移；
      // 否则后续手工成交会写到偏左的蜡烛，详情定位与「第 N 根」提示都会错。
      if (added) {
        for (const o of strategyPanel.getOrders()) {
          if (o.symbol !== chart.symbol || o.interval !== chart.interval) continue;
          if (Number.isFinite(o.lastIndex) && o.lastIndex >= 0) o.lastIndex += added;
        }
      }
      strategyPanel.refresh();
      // 回给图表：空数组 = 数据源已经没有更早的 K 线，别再触发
      return older;
    } catch { return null; /* 网络抖动，下次还能再试 */ }
  };

  cell.addEventListener('pointerdown', () => {
    if (state.active !== i) setActive(i);
  });

  loadEntry(entry, i);
  return entry;
}

function buildLayout(n) {
  for (const e of charts) {
    if (e.feed) e.feed.close();
    e.chart.replayPause();
    e.chart._ro.disconnect();
  }
  charts.length = 0;
  grid.innerHTML = '';
  state.layout = n;

  const cols = n === 1 ? 1 : n === 2 ? 2 : 2;
  const rows = n === 1 ? 1 : n === 2 ? 1 : 2;
  grid.style.gridTemplateColumns = `repeat(${cols}, minmax(0, 1fr))`;
  grid.style.gridTemplateRows = `repeat(${rows}, minmax(0, 1fr))`;

  for (let i = 0; i < n; i += 1) charts.push(makeEntry(i));

  state.active = clamp(state.active, 0, n - 1);
  setActive(state.active);
  persist();
  // 恢复出来的指标（缓存可能已过期）在这里补数据
  ensureIndicatorData();
}

function setActive(i) {
  state.active = i;
  charts.forEach((e, idx) => e.cell.classList.toggle('active', idx === i));
  // 周期栏跟随「当前激活」的图表：宏观标的只有一个频率，普通标的是整排周期
  buildTfBar();
  updateTopbar();
  renderWatchlist();
  updateReplayBar();
  strategyPanel.refresh();
}

function applySymbol(symbol) {
  const entry = activeEntry();
  if (!entry) return;
  const { chart } = entry;
  if (chart.symbol === symbol) { closeSearch(); return; }

  // 从宏观标的（1M/1Q）切回普通行情时，周期要落回该市场支持的档位
  if (isMacroSymbol(chart.symbol) && !isMacroSymbol(symbol)
    && ['1M', '1Q'].includes(chart.interval)) {
    chart.interval = DEFAULT_SLOT[state.market].interval;
  }

  chart.symbol = symbol;
  chart.livePrice = null;
  // 从宏观标的切回行情（或反过来）时，顶栏周期按钮要跟着换一套
  buildTfBar();
  // 立刻清掉上一个标的的 K 线。不清的话，新标的加载失败时旧数据会留在图上，
  // 配着新标的的名字 —— 看起来就是「点了切换但图没变」，比空白更容易误判。
  chart.setData([]);
  chart.drawings.load(loadLS(drawingKey(symbol, chart.interval), []));
  saveSlot(state.active, entry);
  closeSearch();
  loadEntry(entry, state.active);
  updateTopbar();
  renderWatchlist();
}

function applyInterval(tf) {
  const entry = activeEntry();
  if (!entry) return;
  const { chart } = entry;
  if (chart.interval === tf) return;
  if (isMacroSymbol(chart.symbol)) {
    const ind = macroIndicatorOf(chart.symbol);
    const only = ind ? macroIntervalOf(ind) : '1M';
    if (tf !== only) {
      toast(`宏观数据按${only === '1Q' ? '季度' : '月度'}发布，只有这一个周期`, 2600);
      return;
    }
  }
  // 现货黄金/白银只有日线以上（新浪没有分钟线接口），别切过去拿空图
  if (isMetalSymbol(chart.symbol) && !metalSupportsInterval(chart.symbol, tf)) {
    toast(`${metalDisplayOf(chart.symbol)} 只有日线及以上周期`, 2800);
    return;
  }
  saveDrawings(entry);
  chart.interval = tf;
  // 同上：换周期也要先清空，否则失败时会把旧周期的图当新周期的
  chart.setData([]);
  chart.drawings.load(loadLS(drawingKey(chart.symbol, tf), []));
  saveSlot(state.active, entry);
  loadEntry(entry, state.active);
  updateTopbar();
}

/** 切换市场：加密 / A股 / 港股 / 美股 / 指数。自选、分屏、周期整套换掉 */
function switchMarket(next) {
  if (!MARKETS.includes(next) || next === state.market) {
    closePopovers();
    return;
  }
  // 先把当前市场的现场存下来
  for (let i = 0; i < charts.length; i += 1) {
    if (charts[i]) { saveSlot(i, charts[i]); saveDrawings(charts[i]); }
  }
  persist();

  state.market = next;
  state.provider = next === 'crypto' ? state.cryptoProvider : (state.stockProviders[next] || 'eastmoney');
  state.watchlist = state.watch[next];
  state.slots = state.slotsByMarket[next];

  // 新市场不支持的周期（比如股票没有 4H）落到该市场的默认周期
  const allowed = providerIntervals(state.provider);
  for (const slot of state.slots) {
    if (!allowed.includes(slot.interval)) slot.interval = DEFAULT_SLOT[next].interval;
  }

  closePopovers();
  tickerMap.clear();
  buildTfBar();
  buildMarketTabs();
  updateSourceLabel();
  buildLayout(state.layout);
  renderWatchlist();
  restartTicker();
  persist();
  toast(`已切换到 ${MARKET_LABEL[next]}`, 2200);
}

/** 数据源入口（节点菜单 / 设置面板 / 测试用） */
function switchProvider(next) {
  if (!PROVIDERS[next]) { closePopovers(); return; }
  if (next === 'eastmoney') {
    switchMarket(state.market === 'crypto' ? (state.lastStockMarket || 'us') : state.market);
    return;
  }
  // binance / binancevision / binanceus / okx / gate / lbank / infoway
  state.cryptoProvider = next;
  if (state.market !== 'crypto') {
    state.lastStockMarket = state.market;
    switchMarket('crypto');
    return;
  }
  if (next === state.provider) { closePopovers(); return; }
  for (let i = 0; i < charts.length; i += 1) {
    if (charts[i]) { saveSlot(i, charts[i]); saveDrawings(charts[i]); }
  }
  state.provider = next;
  state.lastManualAt = Date.now();   // 手动选节点：失败时提示要说清原因（见 loadEntry 的降级分支）
  // 新节点不一定支持当前周期：落到它支持的默认周期，
  // 否则会拿 1h 的数据冒充 4h（上游参数不认识就悄悄回退到其他周期）
  const allowed = providerIntervals(next);
  const fallbackIv = allowed.includes(DEFAULT_SLOT.crypto.interval) ? DEFAULT_SLOT.crypto.interval : allowed[0];
  for (const slot of state.slots) {
    if (!allowed.includes(slot.interval)) slot.interval = fallbackIv;
  }
  closePopovers();
  tickerMap.clear();
  buildTfBar();
  updateSourceLabel();
  buildLayout(state.layout);
  renderWatchlist();
  restartTicker();
  persist();
  toast(`已切换到 ${PROVIDER_LABEL[next]}`, 2200);
}

/** 股票市场切换数据源节点：只换 provider，不动市场/自选/分屏数量 */
function switchStockProvider(next) {
  if (!PROVIDERS[next] || state.market === 'crypto') { closePopovers(); return; }
  if (state.market === 'fx' && !['forex', 'forexsina', 'yahoofx'].includes(next)) { closePopovers(); return; }
  if (next === state.provider) { closePopovers(); return; }
  for (let i = 0; i < charts.length; i += 1) {
    if (charts[i]) { saveSlot(i, charts[i]); saveDrawings(charts[i]); }
  }
  state.stockProviders[state.market] = next;
  state.provider = next;
  state.lastManualAt = Date.now();
  closePopovers();
  tickerMap.clear();
  buildTfBar();
  updateSourceLabel();
  buildLayout(state.layout);
  renderWatchlist();
  restartTicker();
  persist();
  toast(`已切换到 ${PROVIDER_LABEL[next] || next}`, 2200);
}

function restartTicker() {
  if (ticker) ticker.stop();
  ticker = new TickerService(state.provider, state.watchlist.concat(state.metalWatch), onTickers);
  ticker.start();
}

/* ------------------------------------------------ 美股盘前 / 盘后价 */

/* 只取「一个价格」，画在价格轴上（K 线不掺和延长时段）。
 * 60s 刷一次就够：延长时段的价格变化慢，且新浪那个接口是整包报价，没必要高频。 */
let extTimer = null;

function refreshExtQuote(entry) {
  const chart = entry && entry.chart;
  if (!chart) return;
  const sym = chart.symbol;
  if (!isUsSymbol(sym)) {
    if (chart.extPrice) { chart.extPrice = null; chart.render(); }
    return;
  }
  loadUsExtended(sym).then((q) => {
    if (chart.symbol !== sym) return;         // 期间换了标的，丢弃
    chart.extPrice = q;                       // 没有延长时段数据时是 null
    chart.render();
  }).catch(() => { /* 盘前盘后价拿不到不影响主图 */ });
}

function startExtQuote() {
  clearInterval(extTimer);
  const tick = () => {
    for (const e of charts) if (e && e.chart) refreshExtQuote(e);
  };
  tick();
  extTimer = setInterval(tick, 60000);
}

/** 侧栏底部那行数据源文字：加密显示交易所，股票显示当前市场 */
/** 左下角既是「市场标签」也是「数据源节点入口」：两个信息都给，但用短名别撑破侧栏 */
const SOURCE_SHORT = {
  eastmoney: '东财', ths: '同花顺', sinaus: '新浪美股',
  forex: '东财外汇', forexsina: '新浪外汇', infowaystock: 'Infoway',
  yahoo: '雅虎', yahoofx: '雅虎外汇',
};
function updateSourceLabel() {
  // 当前图如果是永续合约，数据源固定是币安 fapi —— 节点只影响现货，
  // 这里继续显示节点名（OKX / LBank…）会让人以为合约走的是那家
  const entry = activeEntry();
  const venue = entry && entry.chart ? perpVenueOf(entry.chart.symbol) : null;
  const fut = Boolean(venue);
  const txt = fut
    ? (PROVIDER_LABEL[venue] || venue)
    : state.market === 'crypto'
      ? (PROVIDER_LABEL[state.provider] || state.provider)
      : `${MARKET_LABEL[state.market]} · ${SOURCE_SHORT[state.provider] || state.provider}`;
  $('#srcText').textContent = txt;
  $('#srcText').title = fut
    ? `合约 · 数据源 ${PROVIDER_LABEL[venue] || venue}，不随节点切换`
    : `${MARKET_LABEL[state.market]} · 当前数据源 ${PROVIDER_LABEL[state.provider] || state.provider}（点开可切换）`;
}

/** 图例上显示的来源：股票要精确到交易所（纳斯达克 / 纽交所 / 上交所…） */
function sourceLabelFor(symbol) {
  // 永续按后缀固定标成币安合约，与「当前加密节点」无关
  const venue = perpVenueOf(symbol);
  if (venue) return PROVIDER_LABEL[venue] || venue;
  if (isMetalSymbol(symbol)) {
    const m = metalOf(symbol);
    return metalVenueLabel(m);
  }
  if (state.market === 'crypto') return PROVIDER_LABEL[state.provider] || state.provider;
  return exchangeLabel(symbol) || MARKET_LABEL[state.market];
}

/* ---------------------------------------------------------------- 工具栏 */

let toolrailOpen = false;

function renderToolrail() {
  const entry = activeEntry();
  const activeTool = entry ? entry.chart.tool : null;
  toolrail.innerHTML = '';
  toolrail.classList.toggle('collapsed', !toolrailOpen);

  const mk = (icon, title, onClick, active) => {
    const b = el('button', { html: icon, title });
    if (active) b.classList.add('active');
    b.addEventListener('click', onClick);
    return b;
  };

  // 蓝色箭头：收起时点击展开；展开时点击收起（并回到光标）
  const arrow = mk(ICONS.cursor, toolrailOpen ? '收起画线工具' : '展开画线工具', () => {
    if (!toolrailOpen) {
      toolrailOpen = true;
      renderToolrail();
      return;
    }
    if (entry) entry.chart.setTool(null);
    toolrailOpen = false;
    renderToolrail();
  }, !activeTool && toolrailOpen);
  arrow.classList.add('rail-toggle');
  toolrail.appendChild(arrow);

  // 收起状态只留这一个箭头
  if (!toolrailOpen) return;

  toolrail.appendChild(el('div', { class: 'sep' }));

  for (const [key, def] of Object.entries(TOOLS)) {
    toolrail.appendChild(mk(ICONS[key] || ICONS.trend, def.name, () => {
      if (!entry) return;
      entry.chart.setTool(activeTool === key ? null : key);
      renderToolrail();
    }, activeTool === key));
  }

  toolrail.appendChild(el('div', { class: 'sep' }));
  toolrail.appendChild(mk(ICONS.eraser, '清除本图全部画线', () => {
    if (!entry) return;
    entry.chart.drawings.clear();
    saveDrawings(entry);
    toast('已清除画线');
  }));
}

/* ------------------------------------------------------------ 指标弹层 */

const indPop = $('#indicatorPopover');
const paramPop = $('#paramsPopover');
const nodePop = $('#nodePopover');

function closePopovers() {
  indPop.classList.remove('show');
  paramPop.classList.remove('show');
  nodePop.classList.remove('show');
}

/* 各数据源的密钥规格：节点只带 keyId，存取与申请链接集中在这里。 */
const KEY_SPECS = {
  infoway: {
    label: 'Infoway',
    get: infowayKey,
    set: setInfowayKey,
    apply: IFW_APPLY_URL,
    plan: true,
  },
};
const keySpecOf = (node) => (node && KEY_SPECS[node.keyId]) || null;

/** 外部链接统一走系统浏览器（浏览器版退化成新标签页） */
function openUrl(url) {
  if (!url) return;
  const n = window.native;
  if (n && n.openExternal) { n.openExternal(url); return; }
  try { window.open(url, '_blank', 'noopener,noreferrer'); } catch { /* noop */ }
}

/**
 * 需要 API Key 的节点：在行下方展开一个输入框，粘贴后回车即保存并试连。
 * （Electron 里没有 window.prompt，只能自己画一个）
 * 底下带「申请 / 升级」链接：免费档额度不够时一键去服务商开新 Key。
 */
function openKeyEditor(node, row, onSaved) {
  const old = nodePop.querySelector('.node-editor');
  if (old) old.remove();
  const spec = keySpecOf(node);
  if (!spec) return null;
  const box = el('div', { class: 'node-editor' });
  const inp = el('input', { type: 'password', placeholder: `${spec.label} API Key`, spellcheck: 'false' });
  inp.value = spec.get();
  const save = el('button', { class: 'node-check', text: '保存' });
  const quit = el('button', { class: 'node-check ghost', text: '取消' });

  const commit = () => {
    spec.set(inp.value);
    if (spec.plan) clearEconCache();   // 换 Key / 换套餐后经济数据要重取
    box.remove();
    if (onSaved) onSaved(inp.value.trim());
  };
  save.addEventListener('click', (e) => { e.stopPropagation(); commit(); });
  quit.addEventListener('click', (e) => { e.stopPropagation(); box.remove(); });
  inp.addEventListener('click', (e) => e.stopPropagation());
  inp.addEventListener('keydown', (e) => {
    e.stopPropagation();
    if (e.key === 'Enter') commit();
  });
  const apply = el('a', {
    class: 'node-apply',
    href: spec.apply,
    text: `额度不够？去 ${spec.label} 申请 / 升级 API Key →`,
  });
  apply.addEventListener('click', (e) => { e.preventDefault(); e.stopPropagation(); openUrl(spec.apply); });
  box.append(inp, save, quit, apply);
  row.after(box);
  inp.focus();
  return box;
}

/**
 * 左下角「节点」菜单：列出加密数据源，点一行即切换；
 * 打开时顺手探活（各要一根 1m K 线），把「国内能不能用、多少毫秒」直接写在行上。
 */
function openNodePopover(anchor) {
  closePopovers();
  const isStock = state.market !== 'crypto';
  const isFx = state.market === 'fx';
  const active = activeEntry();
  const activeSymbol = active && active.chart ? active.chart.symbol : '';
  // 永续的「数据源」是交易所本身（.P 固定归属币安 U 本位），
  // 和现货节点是两套清单：这里列币安合约。
  const perpVenue = isStock ? null : perpVenueOf(activeSymbol);
  const list = isFx ? fxNodesOf('fx')
    : isStock ? stockNodesOf(state.market)
      : (perpVenue ? PERP_NODES : NODES);
  const lookUp = (id) => (isFx ? fxNodeById(id)
    : isStock ? stockNodeById(id)
      : (perpVenue ? perpNodeById(id) : nodeById(id)));
  nodePop.innerHTML = '';
  nodePop.appendChild(el('div', {
    class: 'pop-head',
    text: isStock ? `数据源节点 · ${MARKET_LABEL[state.market]}`
      : (perpVenue ? '合约数据源' : '数据源节点'),
  }));

  const onId = perpVenue || state.provider;
  const dots = new Map();
  for (const n of list) {
    const row = el('div', { class: `node-row${n.id === onId ? ' on' : ''}${n.soon ? ' off' : ''}` });
    const dot = el('span', { class: 'node-dot' });
    dots.set(n.id, dot);
    row.appendChild(dot);

    const box = el('div', { class: 'node-main' });
    box.appendChild(el('div', { class: 'node-name', text: n.label }));
    const note = el('div', { class: 'node-note', text: n.soon || n.note });
    note.dataset.base = note.textContent;
    box.appendChild(note);
    row.appendChild(box);
    // 探活延迟单独一列，紧贴地区徽章左侧；不再塞进说明文字里被截断
    row.appendChild(el('span', { class: 'node-ping', text: '' }));
    row.appendChild(el('span', { class: `node-badge${n.region === '境内' ? ' cn' : ''}`, text: n.region }));

    if (n.soon) {
      row.title = n.soon;
    } else if (n.needsKey) {
      row.title = `${n.host}\n${n.note}`;
      const spec = keySpecOf(n);
      const configured = Boolean(spec && spec.get());
      if (!configured) {
        note.textContent = '未配置 API Key · 点这行填入';
        note.dataset.base = note.textContent;
      }
      // 有 Key 时点一下直接切；没 Key 时点一下展开输入框
      row.addEventListener('click', () => {
        if (spec && spec.get()) { closePopovers(); (isStock ? switchStockProvider : switchProvider)(n.id); return; }
        openKeyEditor(n, row, async () => {
          closePopovers();
          (isStock ? switchStockProvider : switchProvider)(n.id);
          // 刚填的 Key 到底行不行，立刻验一次并说明白（不然只会看到一张「缓存」的图）
          const r = await (isStock
            ? probeStockNode(n, PROVIDERS[n.id], state.market, 15000)
            : probeNode(PROVIDERS[n.id], 15000, n.probeSymbol || 'BTCUSDT'));
          toast(r.ok
            ? `${n.label} 已连通 · ${r.ms}ms`
            : `${n.label} 验证失败：${friendlyReason(r.reason)}`, r.ok ? 2400 : 5600);
        });
      });
    } else {
      row.title = `${n.host}\n${n.note}`;
      row.addEventListener('click', () => {
        if (isStock) { closePopovers(); switchStockProvider(n.id); return; }
        // 永续只有币安合约一个归属，点这一行不切现货源
        if (perpVenue) { closePopovers(); return; }
        closePopovers();
        switchProvider(n.id);
      });
    }
    nodePop.appendChild(row);
  }

  const runProbes = async () => {
    for (const dot of dots.values()) { dot.className = 'node-dot'; dot.title = ''; }
    await Promise.all([...dots.entries()].map(async ([id, dot]) => {
      const node = lookUp(id);
      if (!node) return;
      const note = dot.parentElement.querySelector('.node-note');
      if (node.soon) { dot.classList.add('na'); dot.title = node.soon; return; }
      const kspec = keySpecOf(node);
      if (node.needsKey && !(kspec && kspec.get())) {
        dot.classList.add('na');
        dot.title = '未配置 API Key';
        if (note) note.textContent = '未配置 API Key · 点这行填入';
        return;
      }
      dot.classList.add('busy');
      const probeMs = kspec ? 15000 : 6000;   // 需 Key 的聚合源要排队，6 秒不够
      const r = isStock
        ? await probeStockNode(node, PROVIDERS[id], state.market, probeMs)
        : await probeNode(PROVIDERS[id], probeMs, node.probeSymbol || 'BTCUSDT');
      dot.classList.remove('busy');
      dot.classList.add(r.ok ? 'ok' : 'bad');
      // 行上只放一句人话，原始报错挂在 title 里（含域名，排障要用）
      const short = r.ok ? '' : friendlyReason(r.reason);
      dot.title = r.ok ? `可用 · ${r.ms}ms` : `${short}${r.reason ? `\n${r.reason}` : ''}`;
      if (note) {
        const base = node.needsKey && r.ok ? `${node.note}（已配置 Key）` : note.dataset.base;
        note.textContent = r.ok ? base : `${base} · ${short}`;
      }
      const ping = dot.parentElement.querySelector('.node-ping');
      if (ping) ping.textContent = r.ok ? `${r.ms}ms` : '';
      dot.parentElement.title = `${node.label}\n${node.host}\n${node.note}${r.ok ? ` · ${r.ms}ms` : `\n${r.reason || ''}`}`;
    }));
  };

  const foot = el('div', { class: 'node-foot' });
  foot.appendChild(el('span', {
    class: 'node-hint',
    text: perpVenue ? '点一行即换到该交易所的同名永续' : '点一行即切换',
  }));
  // Infoway 没有宏观经济统计接口：在它的节点菜单里直接给一个「经济数据」入口，
  // 看的是宏观代理指标卡（不是 K 线，避免把指数行情误读成统计发布值）。
  if (list.some((n) => n.keyId === 'infoway')) {
    const econBtn = el('button', { class: 'node-check', text: '经济数据' });
    econBtn.addEventListener('click', (e) => { e.stopPropagation(); openEconPanel(anchor); });
    foot.appendChild(econBtn);
  }
  const again = el('button', { class: 'node-check', text: '重新检测' });
  again.addEventListener('click', () => runProbes());
  foot.appendChild(again);
  nodePop.appendChild(foot);

  // 贴右下角：底边压在侧栏页脚上沿、右边与侧栏右缘对齐（自选列在右侧，弹层向左展开）。
  // 不能用 placePopover —— 它按「面板有 maxHeight 那么高」估算 top，
  // 内容比 maxHeight 矮时就会浮到半空中，离右下角老远。
  nodePop.style.width = '300px';
  nodePop.style.maxHeight = `${Math.min(window.innerHeight * 0.7, window.innerHeight - 90)}px`;
  nodePop.classList.add('show');
  const sideRect = (anchor.closest('.sidebar') || anchor.parentElement).getBoundingClientRect();
  const aRect = anchor.getBoundingClientRect();
  const top = Math.max(8, aRect.top - 6 - nodePop.offsetHeight);
  nodePop.style.top = `${Math.round(top)}px`;
  nodePop.style.left = `${Math.round(clamp(sideRect.right - 308, 8, window.innerWidth - 308))}px`;
  runProbes();
}

function positionPopover(pop, anchor, width = 268) {
  const r = anchor.getBoundingClientRect();
  pop.style.width = `${width}px`;
  pop.style.left = `${clamp(r.left, 8, window.innerWidth - width - 8)}px`;
  pop.style.top = `${r.bottom + 6}px`;
}

/** 放在锚点下方（下方不够就放上方），并限制高度，保证底部的「应用」等按钮始终可点到 */
function placePopover(pop, anchor, width, left) {
  const r = anchor.getBoundingClientRect();
  const margin = 10;
  const spaceBelow = window.innerHeight - r.bottom - margin;
  const spaceAbove = r.top - margin;
  let top;
  let maxH;
  if (spaceBelow >= 220 || spaceAbove < 220) {
    top = r.bottom + 4;
    maxH = Math.min(window.innerHeight * 0.7, Math.max(140, spaceBelow));
  } else {
    maxH = Math.min(window.innerHeight * 0.7, Math.max(140, spaceAbove));
    top = Math.max(margin, r.top - 4 - maxH);
  }
  // 锚点可能被可滚动的父弹层裁到视口外：指标项一多，「已添加」区就落在
  // indicatorPopover 的滚动区之外，r.bottom 会远大于 innerHeight，按它定位
  // 整个参数面板就跑到窗口下方，「应用」按钮点不到。统一把 top 钳回视口内，
  // 同时保证 top + maxH 不越界（面板本身 overflow-y:auto，内容仍可滚动）。
  top = clamp(top, margin, Math.max(margin, window.innerHeight - maxH - margin));
  pop.style.width = `${width}px`;
  pop.style.maxHeight = `${maxH}px`;
  pop.style.top = `${top}px`;
  pop.style.left = `${clamp(left, 8, window.innerWidth - width - 8)}px`;
  pop.classList.add('show');
}

let breadthBusy = false;
let sentiBusy = false;

/**
 * 市场宽度指标的数据是 500 只成分股日线算出来的（约 15 秒），
 * 指标本身是同步计算，所以先添加（图上空白），数据到位后统一刷新重画。
 */
async function ensureBreadthData() {
  if (breadthBusy) return;
  if (liveBreadth()) return;      // 有缓存（含磁盘缓存）就不必再拉
  breadthBusy = true;
  toast('正在拉取 S&P 500 成分股日线…（首次约 15 秒）');
  try {
    await loadBreadth({
      onProgress: (done, total) => {
        const p = Math.round((done / total) * 100);
        if (p > 0 && p % 20 === 0) toast(`S&P 500 市场宽度 ${p}%`);
      },
    });
    let n = 0;
    for (const e of charts) {
      if (!e || !e.chart) continue;
      if (e.chart.indicators.some((i) => i.type === 'BREADTH')) {
        e.chart.refreshIndicators();
        n += 1;
      }
    }
    toast(`市场宽度已就绪${n > 1 ? `（刷新了 ${n} 个图表）` : ''}`);
  } catch (err) {
    toast(`市场宽度取数失败：${(err && err.message) || err}`);
  }
  breadthBusy = false;
}

/**
 * 环境指标（VIX / 恐惧贪婪 / ahr999）的历史序列：三条一起拉（约 2 秒），
 * 到位后把用到它们的图刷新一遍。与市场宽度同理，指标是同步计算，先空着再补。
 */
const ENV_TYPES = ['VIX', 'FNG', 'AHR999'];
const ENV_KEY = { VIX: 'vix', FNG: 'fng', AHR999: 'ahr' };

async function ensureSentimentSeries() {
  if (sentiBusy) return;
  // 只补「图上真的用到了、而且现在还是空」的那几条：
  // 某个源当天挂了会被整包缓存 6 小时，这里发现空就强制重拉，不至于空等半天
  const need = new Set();
  for (const e of charts) {
    if (!e || !e.chart) continue;
    for (const ind of e.chart.indicators) {
      if (ENV_KEY[ind.type]) need.add(ENV_KEY[ind.type]);
    }
  }
  if (!need.size) return;
  const cur = liveSeries();
  const missing = [...need].filter((k) => !cur || !Array.isArray(cur[k]) || !cur[k].length);
  if (!missing.length) return;

  sentiBusy = true;
  toast('正在拉取 VIX / 恐惧贪婪 / ahr999 历史序列…（首次约 2 秒）');
  try {
    const d = await loadSeries({ force: true });
    let n = 0;
    for (const e of charts) {
      if (!e || !e.chart) continue;
      if (e.chart.indicators.some((i) => ENV_TYPES.includes(i.type))) {
        e.chart.refreshIndicators();
        n += 1;
      }
    }
    // loadSeries 用的是 allSettled，某条源挂了不会抛错 —— 必须自己检查缺哪条，
    // 否则会出现「提示已就绪、图上却什么都没有」这种最难查的情况
    const LABEL = { vix: 'VIX', fng: '恐惧贪婪', ahr: 'ahr999' };
    const stillMissing = [...need].filter((k) => !Array.isArray(d[k]) || !d[k].length);
    if (stillMissing.length) {
      const detail = d.errors && d.errors.length ? ` · ${d.errors.join('；')}` : '';
      toast(`环境指标缺数据：${stillMissing.map((k) => LABEL[k] || k).join(' / ')}${detail}`, 6000);
    } else {
      toast(`环境指标已就绪${n > 1 ? `（刷新了 ${n} 个图表）` : ''}`);
    }
  } catch (err) {
    toast(`环境指标取数失败：${(err && err.message) || err}`, 5000);
  }
  sentiBusy = false;
}


/**
 * 启动 / 换布局后兜底：把「需要外部数据」的指标扫一遍，缺数据就补。
 * 之前只在「点添加指标」时触发，导致缓存过期（宽度 12h、环境 6h）后重启，
 * 老图上的指标会一直空着，除非用户再手动加一次。
 */
function ensureIndicatorData() {
  let needBreadth = false;
  let needEnv = false;
  for (const e of charts) {
    if (!e || !e.chart) continue;
    let hasCompare = false;
    for (const ind of e.chart.indicators) {
      if (ind.type === 'BREADTH') needBreadth = true;
      else if (ind.type === 'COMPARE') hasCompare = true;
      else if (ENV_TYPES.includes(ind.type)) needEnv = true;
    }
    // 对比标的的数据是按「图表 × 周期」缓存的，重启 / 换布局后必须补一次
    if (hasCompare) ensureCompareData(e);
  }
  if (needBreadth) ensureBreadthData();
  if (needEnv) ensureSentimentSeries();
}

/* ------------------------------------------------------ 对比标的（叠加）

 * 把别的品种的走势叠到主图上：取**与主图相同周期**的收盘序列，
 * 按时间戳前向填充对齐，再折算到主图起点价位（两条线从同一点出发，涨跌幅可直接比）。
 * 对齐与归一化在 indicators.js 的 COMPARE 指标里做，这里只负责取数和生命周期。
 */
const COMPARE_MAX = 2000;

async function loadCompareSeries(symbol, interval, want = 800) {
  const hit = liveCompare(symbol, interval);
  if (hit && hit.length) return hit;
  const pid = providerIdOf(symbol, state.cryptoProvider);
  const provider = PROVIDERS[pid];
  if (!provider) throw new Error(`没有可用的数据源：${symbol}`);
  const bars = await getBars({
    provider,
    providerId: pid,
    symbol,
    interval,
    limit: Math.min(COMPARE_MAX, Math.max(300, want)),
  });
  if (!bars || !bars.length) throw new Error('没有取到 K 线');
  const rows = bars.map((b) => ({ t: b.t, c: b.c }));
  setCompareSeries(symbol, interval, rows);
  return rows;
}

/** 补齐 / 刷新当前图上所有对比标的（换标的、切周期、从布局恢复时都要跑） */
async function ensureCompareData(entry) {
  const { chart } = entry;
  const list = chart.indicators.filter((i) => i.type === 'COMPARE' && i.params.symbol);
  if (!list.length) return;
  for (const inst of list) {
    // 周期永远跟主图一致：切到 1H 就看对比标的的 1H
    inst.params.interval = chart.interval;
    if (liveCompare(inst.params.symbol, chart.interval)) continue;
    try {
      await loadCompareSeries(inst.params.symbol, chart.interval, chart.bars.length || 800);
    } catch (err) {
      toast(`对比标的 ${inst.params.symbol} 取数失败：${(err && err.message) || err}`, 4400);
    }
  }
  chart.refreshIndicators();
}

/** 把某个标的叠加到当前主图 */
async function addCompare(symbol) {
  const entry = activeEntry();
  if (!entry || !symbol) return;
  const { chart } = entry;
  if (symbol === chart.symbol) {
    toast('对比标的不能和主图相同');
    return;
  }
  const before = chart.indicators.length;
  const inst = chart.addIndicator('COMPARE', { symbol, interval: chart.interval });
  if (!inst || chart.indicators.length === before) {
    toast(`${symbol} 已经在对比里了`);
    return;
  }
  saveSlot(state.active, entry);
  try {
    await loadCompareSeries(symbol, chart.interval, chart.bars.length || 800);
    chart.refreshIndicators();
    toast(`已叠加 ${symbol}（与主图终点对齐，图例显示区间涨跌幅）`, 3600);
  } catch (err) {
    chart.removeIndicator(inst.key);
    saveSlot(state.active, entry);
    toast(`叠加 ${symbol} 失败：${(err && err.message) || err}`, 4600);
  }
  if (indPop.classList.contains('show')) openIndicatorPopover($('#btnIndicators'));
}

function openIndicatorPopover(anchor) {
  const entry = activeEntry();
  if (!entry) return;
  const { chart } = entry;
  closePopovers();
  indPop.innerHTML = '';

  // 顶部这行原来只是「添加指标」四个字，没有信息量 —— 改成「添加标的」入口，
  // 把别的品种叠到主图上做对比；指标列表本身还在下面，分组标题照旧
  const addCmp = el('button', { class: 'pop-item pop-compare' });
  addCmp.appendChild(el('span', { class: 'nm', text: '添加标的' }));
  addCmp.appendChild(el('span', { class: 'tag', text: '+' }));
  addCmp.addEventListener('click', () => openSearch('compare'));
  indPop.appendChild(addCmp);

  // Pine 编辑器入口挂在这里，不占顶栏（顶栏宽度已用满，见 MEMORY 的宽度纪律）
  const addPine = el('button', { class: 'pop-item pop-pine' });
  addPine.appendChild(el('span', { class: 'nm', text: 'Pine 编辑器' }));
  addPine.appendChild(el('span', { class: 'tag', text: '⌘⇧P' }));
  addPine.addEventListener('click', () => { closePopovers(); pineEditor.open(); });
  indPop.appendChild(addPine);

  indPop.appendChild(el('div', { class: 'pop-sep' }));
  indPop.appendChild(el('div', { class: 'pop-head', text: '添加指标' }));

  let lastGroup = null;
  for (const key of INDICATOR_ORDER) {
    const def = INDICATORS[key];
    if (def.group !== lastGroup) {
      lastGroup = def.group;
      indPop.appendChild(el('div', { class: 'pop-sep' }));
      indPop.appendChild(el('div', { class: 'pop-head', text: def.group }));
    }
    const item = el('button', { class: 'pop-item' });
    item.appendChild(el('span', { class: 'nm', text: def.name }));
    item.appendChild(el('span', { class: 'tag', text: '+' }));
    item.addEventListener('click', () => {
      const before = chart.indicators.length;
      chart.addIndicator(key);
      const added = chart.indicators.length > before;
      saveSlot(state.active, entry);
      openIndicatorPopover(anchor);
      toast(added ? `已添加 ${def.name}` : `${def.name} 已存在（改参数或先删掉再加）`);
      // 市场宽度依赖 500 只成分股日线，添加后异步补数据
      if (key === 'BREADTH') ensureBreadthData();
      // 环境指标（VIX / 恐惧贪婪 / ahr999）依赖外部日线序列，同样异步补
      if (ENV_TYPES.includes(key)) ensureSentimentSeries();
    });
    indPop.appendChild(item);
  }

  indPop.appendChild(el('div', { class: 'pop-sep' }));
  indPop.appendChild(el('div', { class: 'pop-head', text: `已添加（${chart.indicators.length}）` }));

  if (!chart.indicators.length) {
    indPop.appendChild(el('div', { class: 'pop-item', text: '暂无指标' }));
  }

  for (const inst of chart.indicators) {
    const def = INDICATORS[inst.type];
    const row = el('div', { class: 'pop-item' });
    row.appendChild(el('span', { class: 'nm', text: def.label(inst.params) }));
    const acts = el('div', { class: 'acts' });

    const eye = el('button', { html: inst.visible === false ? ICONS.eyeOff : ICONS.eye, title: '显示/隐藏' });
    eye.addEventListener('click', () => {
      chart.toggleIndicator(inst.key);
      saveSlot(state.active, entry);
      openIndicatorPopover(anchor);
    });
    acts.appendChild(eye);

    if (def.params.length) {
      const gear = el('button', { html: ICONS.gear, title: '参数' });
      gear.addEventListener('click', () => openParams(gear, inst, entry));
      acts.appendChild(gear);
    }

    const del = el('button', { class: 'del', html: ICONS.trash, title: '删除' });
    del.addEventListener('click', () => {
      chart.removeIndicator(inst.key);
      saveSlot(state.active, entry);
      openIndicatorPopover(anchor);
    });
    acts.appendChild(del);

    row.appendChild(acts);
    indPop.appendChild(row);
  }

  positionPopover(indPop, anchor, 300);
  indPop.classList.add('show');
}

function openParams(anchor, inst, entry) {
  const def = INDICATORS[inst.type];
  paramPop.innerHTML = '';
  paramPop.appendChild(el('div', { class: 'pop-head', text: `${def.name} 参数` }));

  const inputs = {};
  for (const p of def.params) {
    const row = el('div', { class: 'param-row' });
    row.appendChild(el('label', { text: p.label }));
    let input;
    if (p.type === 'multi' && Array.isArray(p.options)) {
      // 多选：勾选框一组（最大痛点要同时看几个时间档）
      const box = el('div', { class: 'param-multi' });
      const cur = (Array.isArray(inst.params[p.key]) ? inst.params[p.key] : []).map(String);
      for (const [val, text] of p.options) {
        const cb = el('input', { type: 'checkbox', value: String(val) });
        cb.checked = cur.includes(String(val));
        box.appendChild(el('label', { class: 'pm-item' }, [cb, el('span', { text })]));
      }
      inputs[p.key] = box;
      row.appendChild(box);
      paramPop.appendChild(row);
      continue;
    }
    if (p.type === 'select' && Array.isArray(p.options)) {
      input = el('select', {
        style: 'height:26px;border-radius:6px;border:1px solid var(--border);background:var(--bg);color:var(--text-2);font-size:11px;padding:0 4px;',
      });
      for (const [val, text] of p.options) {
        const o = el('option', { value: String(val), text });
        if (String(val) === String(inst.params[p.key])) o.selected = true;
        input.appendChild(o);
      }
    } else if (p.type === 'text') {
      // Pine 的 input.string：原样存字符串（别走 Number，会把文本变成 NaN）
      input = el('input', { type: 'text', value: inst.params[p.key] == null ? '' : String(inst.params[p.key]) });
    } else {
      input = el('input', {
        type: 'number', value: inst.params[p.key], min: p.min, max: p.max, step: p.step,
      });
    }
    inputs[p.key] = input;
    row.appendChild(input);
    paramPop.appendChild(row);
  }

  const actions = el('div', { class: 'pop-actions' });
  const cancel = el('button', { class: 'btn-ghost', text: '取消' });
  cancel.addEventListener('click', () => paramPop.classList.remove('show'));
  const ok = el('button', { class: 'btn-primary', text: '应用' });
  ok.addEventListener('click', () => {
    const params = {};
    for (const p of def.params) {
      const raw = inputs[p.key].value;
      // 多选：收集勾上的值，一个都没勾就回默认
      if (p.type === 'multi') {
        const allowed = p.options.map(([v]) => String(v));
        const kept = [...inputs[p.key].querySelectorAll('input[type="checkbox"]')]
          .filter((c) => c.checked).map((c) => c.value).filter((v) => allowed.includes(v));
        params[p.key] = kept.length ? kept : [...p.def];
        continue;
      }
      // 下拉型参数要按选项里的原始值回填：TWO 的「缺口探测」是数值下拉（0/1），
      // 直接把 DOM 里的字符串 '0' 存进去会变成真值，关不掉
      if (p.type === 'select') {
        const hit = Array.isArray(p.options) ? p.options.find(([v]) => String(v) === String(raw)) : null;
        params[p.key] = hit ? hit[0] : p.def;
        continue;
      }
      if (p.type === 'text') { params[p.key] = String(raw); continue; }
      const v = Number(raw);
      if (Number.isFinite(v)) params[p.key] = clamp(v, p.min, p.max);
    }
    entry.chart.setIndicatorParams(inst.key, params);
    saveSlot(state.active, entry);
    paramPop.classList.remove('show');
    // 只有参数是从「指标列表」里点开的，才顺手刷新那一行文案（列表本来就开着）；
    // 从图例齿轮进来的别把顶栏指标列表弹出来 —— 用户只是想改个参数。
    if (indPop.classList.contains('show')) openIndicatorPopover($('#btnIndicators'));
  });
  actions.append(cancel, ok);
  paramPop.appendChild(actions);

  const r = anchor.getBoundingClientRect();
  placePopover(paramPop, anchor, 236, r.left - 210);
}



/* ------------------------------------------------------------ 搜索弹层 */

const searchModal = $('#searchModal');
const searchInput = $('#searchInput');
const searchList = $('#searchList');
let searchResults = [];
let searchSel = 0;

function closeSearch() {
  searchModal.classList.remove('show');
  // 焦点必须交还，否则全局快捷键会被判定为「正在输入」而失效
  if (document.activeElement === searchInput) searchInput.blur();
  if (document.activeElement && document.activeElement.tagName === 'INPUT') {
    document.activeElement.blur();
  }
}

/* 搜索弹层的两种用途：
 *   switch  —— 换掉当前图表的标的（默认）
 *   compare —— 把选中的标的叠加到主图上做对比（从指标菜单的「添加标的」进入）
 */
let searchMode = 'switch';

function openSearch(mode = 'switch') {
  closePopovers();
  searchMode = mode === 'compare' ? 'compare' : 'switch';
  const tip = $('#searchTip');
  if (tip) {
    tip.textContent = searchMode === 'compare'
      ? '选择要叠加到主图的对比标的（同周期、按主图起点归一化）'
      : '';
    tip.style.display = searchMode === 'compare' ? '' : 'none';
  }
  const hint = document.querySelector('#searchModal .modal-hint');
  if (hint) {
    hint.textContent = searchMode === 'compare'
      ? '↑↓ 选择 · Enter 叠加到主图 · Esc 关闭'
      : '↑↓ 选择 · Enter 打开 · Esc 关闭 · ⌘K 随时唤起';
  }
  searchModal.classList.add('show');
  searchInput.value = '';
  searchInput.focus();
  runSearch('');
}

/**
 * 搜索框的「立刻可给」候选：当前标的 + 自选。
 * 远端标的清单要一两秒（慢网更久），先拿本地的顶上，别让弹层一直是「搜索中…」。
 */
function localMatches(q) {
  const up = String(q || '').trim().toUpperCase();
  const out = [];
  const seen = new Set();
  const push = (sym) => {
    if (!sym || seen.has(sym)) return;
    if (isMacroSymbol(sym)) {
      const ind = macroIndicatorOf(sym);
      const name = ind ? macroShortName(ind) : sym;
      if (up && !sym.toUpperCase().includes(up) && !name.toUpperCase().includes(up)) return;
      seen.add(sym);
      out.push({ symbol: sym, code: ind ? ind.key : sym, base: name, quote: '宏观', macro: true });
      return;
    }
    if (up && !sym.includes(up)) return;
    seen.add(sym);
    const m = /(USDT|USDC|USD)$/.exec(sym);
    out.push({ symbol: sym, base: m ? sym.slice(0, -m[0].length) : sym, quote: m ? m[0] : '' });
  };
  const entry = activeEntry();
  if (entry) push(entry.chart.symbol);
  // 对比模式要能跨市场挑：把四个市场的自选都放进来，
  // 否则在 A股 里就搜不到自选里的 BTCUSDT，叠加就变成了「只能同市场比」
  if (searchMode === 'compare') {
    for (const m of Object.keys(state.watch || {})) {
      for (const s of state.watch[m] || []) push(s);
    }
  } else {
    for (const s of state.watchlist || []) push(s);
  }
  return out;
}

let searchToken = 0;

const runSearch = throttle(async (q) => {
  const my = (searchToken += 1);
  // 1) 先用本地结果上屏
  // 宏观指标是本地静态目录，跟远端清单并行给出（排在自选之后、交易所标的之前）
  const local = localMatches(q);
  const localSeen = new Set(local.map((x) => x.symbol));
  // 外汇市场的 165 个品种表是本地静态目录，比跨市场的宏观候选更相关：
  // 搜「欧元」时不该让 5 条 eu_* 宏观压在 36 个货币对前面
  const fxLocal = state.market === 'fx'
    ? searchForexPairs(q)
      .filter((x) => !localSeen.has(x.symbol))
      .map((x) => ({ symbol: x.symbol, code: x.base, base: x.name, quote: '外汇' }))
    : [];
  for (const x of fxLocal) localSeen.add(x.symbol);
  // 宏观数据已移到「指数」市场里：其它市场不再给宏观候选
  const macroHits = state.market === 'idx' ? searchMacroSymbols(q) : [];
  searchResults = local.concat(fxLocal, macroHits.filter((x) => !localSeen.has(x.symbol)));
  searchSel = 0;
  if (searchResults.length) renderSearchResults();
  else searchList.innerHTML = '<div class="wl-empty">搜索中…</div>';

  // 2) 远端清单回来了再合并（本地命中排前面，同一个标的只留一条）
  const list = await searchSymbols(q, state.provider, state.market);
  if (my !== searchToken) return;                 // 用户又改了关键字，这次结果作废
  const seen = new Set(searchResults.map((x) => x.symbol));
  searchResults = searchResults.concat(list.filter((x) => !seen.has(x.symbol))).slice(0, 60);
  if (searchSel >= searchResults.length) searchSel = 0;
  renderSearchResults();
}, 180);

/** 搜索结果点选：换标的 / 叠加对比，取决于搜索是从哪个入口进来的 */
function pickSearchResult(s) {
  if (!s || !s.symbol) return;
  rememberName(s.symbol, s.base);
  if (searchMode === 'compare') {
    closeSearch();
    addCompare(s.symbol);
    return;
  }
  openSymbol(s.symbol);
}

function renderSearchResults() {
  searchList.innerHTML = '';
  if (!searchResults.length) {
    searchList.appendChild(el('div', { class: 'wl-empty', text: '没有找到匹配的品种' }));
    return;
  }
  searchResults.forEach((s, i) => {
    const row = el('div', { class: `mrow${i === searchSel ? ' sel' : ''}` });
    // 永续合约：符号带 .P、名称后加「永续」、右列直接标「合约」——
    // 现货与合约在交易所侧同名（BTCUSDT），不标出来用户分不清选的是哪个
    const venue = s.venue || perpVenueOf(s.symbol);
    const fut = Boolean(venue) || s.kind === 'fut';
    // 第三列标出「合约」，与现货同名时用户才分得清点的是哪一条
    const tag = '合约';
    row.appendChild(el('span', { class: 'sym', text: s.code || s.symbol }));
    row.appendChild(el('span', { class: 'base', text: fut ? `${s.base} 永续` : s.base }));
    row.appendChild(el('span', { class: fut ? 'fav fut' : 'fav', text: fut ? tag : s.quote }));
    const add = el('button', { class: 'add', title: '加入自选', text: '+' });
    add.addEventListener('click', (e) => {
      e.stopPropagation();
      rememberName(s.symbol, s.base);
      addToWatchlist(s.symbol);
      add.textContent = '✓';
      add.classList.add('done');
    });    row.appendChild(add);
    row.addEventListener('click', () => pickSearchResult(s));
    searchList.appendChild(row);
  });
}

/* ---------------------------------------------------------------- 回放 */

const replayBar = $('#replayBar');

function toggleReplay() {
  const entry = activeEntry();
  if (!entry) return;
  const { chart } = entry;
  if (chart.replay.active) {
    chart.stopReplay();
    replayBar.classList.remove('show');
    $('#btnReplay').classList.remove('active');
    loadEntry(entry, state.active);
  } else {
    chart.startReplay(0.4);
    replayBar.classList.add('show');
    $('#btnReplay').classList.add('active');
    updateReplayBar();
  }
}

function updateReplayBar() {
  const entry = activeEntry();
  if (!entry || !entry.chart.replay.active) {
    replayBar.classList.remove('show');
    $('#btnReplay').classList.remove('active');
    return;
  }
  replayBar.classList.add('show');
  $('#btnReplay').classList.add('active');
  const { chart } = entry;
  const total = chart.bars.length;
  const idx = chart.replay.index;
  const pct = (idx / Math.max(1, total)) * 100;
  $('#rpProgress').style.width = `${pct}%`;
  $('#rpTrack').style.setProperty('--rp-pos', `${pct}%`);   // 滑块位置
  const bar = chart.bars[Math.min(idx - 1, total - 1)];
  const when = bar ? new Date(bar.t * 1000) : null;
  const label = when
    ? `${when.getMonth() + 1}/${when.getDate()} ${String(when.getHours()).padStart(2, '0')}:${String(when.getMinutes()).padStart(2, '0')}`
    : '--';
  $('#rpLabel').textContent = `${label} · ${idx}/${total}`;
  $('#rpPlay').innerHTML = chart.replay.playing
    ? '<svg viewBox="0 0 14 14" fill="currentColor"><rect x="3.4" y="2.6" width="2.6" height="8.8" rx="0.6"/><rect x="8" y="2.6" width="2.6" height="8.8" rx="0.6"/></svg>'
    : '<svg viewBox="0 0 14 14" fill="currentColor"><path d="M4 2.4l7 4.6-7 4.6z"/></svg>';
}

setInterval(updateReplayBar, 160);

/* ---------------------------------------------------------- 全屏独立页 */

// 资金流向页：独立全屏页面，数据来自 TheMarketMemo 资产表快照
const flowPage = createFlowPage({ toast });

/* 策略：不做独立页面，右侧一列参数 + 图上直接预览买卖点。
 * 只作用于当前激活的图表，切分屏/换标的/行情更新都会重算。 */
const strategyPanel = createStrategyPanel({
  onOpen: () => { if (warPanel) warPanel.close(); },
  onChange: () => syncRightSlot(),
  // 分屏：撮合只由「写者」推进；写者未定时按窗口角色兜底（副窗口默认不推进）
  isOwner: () => (SHARE.ownerId ? SHARE.myId === SHARE.ownerId : WIN_ROLE !== 'secondary'),
  // 任何策略单变更（建/改/删/成交/止盈）都推给共享库，另一侧立刻看到
  onOrdersChange: (orders) => publishStrategy(orders),
  getChart: () => { const e = activeEntry(); return e ? e.chart : null; },
  getAllCharts: () => charts.map((e) => e.chart),
  toast,
  // 面板标题栏的标的下拉框：直接复用顶栏同一套切标的逻辑
  applySymbol,
  applyInterval,
  // 点「非当前图表」的策略单：一次切到该单的标的 + 周期
  openSymbolInterval: (symbol, interval) => {
    const entry = activeEntry();
    if (!entry) return;
    const { chart } = entry;
    if (chart.symbol === symbol && chart.interval === interval) return;
    applySymbol(symbol);       // 内部 token 递增，先发的那次 loadEntry 会被丢弃
    applyInterval(interval);
    buildTfBar();
    toast(`已切换到 ${displaySymbol(symbol)} · ${interval}`, 2200);
  },
  getSymbols: () => state.watchlist.slice(),
  labelOf: displaySymbol,
});

/* 多空战场：K 线右侧第三列，与策略互斥；数据跟随当前激活图表的标的。
 * 内嵌 src/war/，通过 postMessage 把标的推给 iframe。 */
warPanel = createWarPanel({
  getChart: () => { const e = activeEntry(); return e ? e.chart : null; },
  getMarket: () => state.market,
  getAllCharts: () => charts.map((e) => e.chart),
  onOpen: () => strategyPanel.close(),
  onChange: () => syncRightSlot(),
});

/* Pine 编辑器：底部抽屉，与右侧槽位互不抢占（它压的是图表高度，不是列宽）。
 * 引擎在这张图上登记一次后，K 线/参数变化会自动重跑脚本。 */
const pineEditor = createPineEditor({
  getChart: () => { const e = activeEntry(); return e ? e.chart : null; },
  allCharts: () => charts,
  persist: () => saveSlot(state.active, activeEntry()),
  onOpenChange: () => {
    requestAnimationFrame(() => { for (const e of charts) e.chart.resize(); });
  },
});

/* 右侧槽位只有一个：自选（默认）↔ 策略面板 / 战场面板（互斥）。
 * 由 .workspace 的 slot-open 类切换显示（见 app.css），这里只负责判定与重排。 */
let wlScrollTop = 0;   // 自选被面板替换期间 display:none 会把滚动位置清零，先存后还原
function syncRightSlot() {
  const ws = document.querySelector('.workspace');
  if (!ws) return;
  const wl = document.getElementById('watchlist');
  const wasOpen = ws.classList.contains('slot-open');
  const occupied = strategyPanel.isOpen() || warPanel.isOpen();
  if (!wasOpen && occupied && wl) wlScrollTop = wl.scrollTop;
  ws.classList.toggle('slot-open', occupied);
  // 自选回来时把滚动位置放回去（读 scrollTop 会强制重排，类名已生效）
  if (wasOpen && !occupied && wl) wl.scrollTop = wlScrollTop;
  // 槽位换了主体，先把该主体记住的宽度装回去，再让图表按新宽度重算画布
  applyRail();
  requestAnimationFrame(() => { for (const e of charts) e.chart.resize(); });
}

/* ------------------------------------------- 可拉伸右侧槽位（#vsplit）
 * 拖分隔条改「K 线主图 ↔ 右侧面板」的宽度分配，按面板分别记忆。
 * 与副图高度那条分隔条（chart.js::mainDividerY）互不影响：一个改列宽、一个改行高。 */
const RAIL_KEY = WIN_ROLE === 'secondary' ? 'tl.rail.w2' : 'tl.rail';
function railStore() {
  try { return JSON.parse(localStorage.getItem(RAIL_KEY) || '{}') || {}; } catch { return {}; }
}
function railSave(obj) {
  try { localStorage.setItem(RAIL_KEY, JSON.stringify(obj)); } catch { /* 配额满就只当次生效 */ }
}

/** 当前可见的右侧主体（自选 / 策略 / 战场）及其最小宽度 */
function railTarget() {
  if (strategyPanel && strategyPanel.isOpen()) {
    return { el: document.getElementById('strategyPanel'), key: 'strategy', min: 260 };
  }
  if (warPanel && warPanel.isOpen()) {
    return { el: document.getElementById('warPanel'), key: 'war', min: 300 };
  }
  return { el: document.getElementById('sidebar'), key: 'side', min: 180 };
}

function applyRail() {
  const cur = railTarget();
  if (!cur || !cur.el) return;
  const w = railStore()[cur.key];
  if (Number.isFinite(w) && w > 0) {
    cur.el.style.flex = `0 0 ${w}px`;
    cur.el.style.width = `${w}px`;
  } else {
    cur.el.style.flex = '';
    cur.el.style.width = '';
  }
}

function setRailWidth(cur, want) {
  const ws = document.querySelector('.workspace');
  const total = ws ? ws.getBoundingClientRect().width : 1200;
  // 左边永远给主图留出至少 340px，否则 K 线会被挤成一条缝
  const max = Math.max(cur.min + 40, total - 340);
  const px = Math.round(clamp(want, cur.min, max));
  cur.el.style.flex = `0 0 ${px}px`;
  cur.el.style.width = `${px}px`;
  return px;
}

function initSplitter() {
  const sp = document.getElementById('vsplit');
  if (!sp) return;
  let drag = null;
  sp.addEventListener('pointerdown', (e) => {
    const cur = railTarget();
    if (!cur || !cur.el) return;
    e.preventDefault();
    try { sp.setPointerCapture(e.pointerId); } catch { /* 合成事件可能没有 pointerId */ }
    sp.classList.add('dragging');
    document.body.classList.add('is-col-resizing');
    drag = { cur, startX: e.clientX, startW: cur.el.getBoundingClientRect().width };
  });
  sp.addEventListener('pointermove', (e) => {
    if (!drag) return;
    setRailWidth(drag.cur, drag.startW - (e.clientX - drag.startX));
  });
  const end = () => {
    if (!drag) return;
    sp.classList.remove('dragging');
    document.body.classList.remove('is-col-resizing');
    const store = railStore();
    store[drag.cur.key] = Math.round(drag.cur.el.getBoundingClientRect().width);
    railSave(store);
    drag = null;
    for (const e2 of charts) e2.chart.resize();
  };
  sp.addEventListener('pointerup', end);
  sp.addEventListener('pointercancel', end);
  // 双击复位：删掉记忆值并清掉内联宽度，回落到 CSS 默认值
  sp.addEventListener('dblclick', () => {
    const cur = railTarget();
    if (!cur || !cur.el) return;
    const store = railStore();
    delete store[cur.key];
    railSave(store);
    cur.el.style.flex = '';
    cur.el.style.width = '';
    for (const e2 of charts) e2.chart.resize();
  });
}

initSplitter();
applyRail();

/* ---------------------------------------------------------------- 设置 */

function applyTheme() {
  document.body.classList.toggle('theme-dark', state.theme === 'dark');
  for (const e of charts) e.chart.setTheme(state.theme);
  // 战场侧栏的外围配色跟随主程序主题（iframe 内只换皮、不重连行情）
  if (warPanel) warPanel.sync();
}

function openSettings(anchor) {
  closePopovers();
  paramPop.innerHTML = '';
  paramPop.appendChild(el('div', { class: 'pop-head', text: '外观与数据' }));

  const mkRow = (label, options, current, onPick) => {
    const row = el('div', { class: 'param-row' });
    row.appendChild(el('label', { text: label }));
    const sel = el('select', {
      style: 'height:26px;border-radius:6px;border:1px solid var(--border);background:var(--bg);color:var(--text-2);font-size:11px;padding:0 4px;',
    });
    for (const [val, text] of options) {
      const o = el('option', { value: val, text });
      if (val === current) o.selected = true;
      sel.appendChild(o);
    }
    sel.addEventListener('change', () => onPick(sel.value));
    row.appendChild(sel);
    paramPop.appendChild(row);
  };

  mkRow('主题', [['light', '浅色'], ['dark', '深色']], state.theme, (v) => {
    state.theme = v;
    applyTheme();
    persist();
  });

  mkRow('涨跌配色', [['cn', '涨红跌绿'], ['us', '涨绿跌红']], state.updown, (v) => {
    state.updown = v;
    for (const e of charts) e.chart.setUpDown(v);
    renderWatchlist();
    persist();
  });

  mkRow('市场', MARKETS.map((m) => [m, MARKET_LABEL[m]]), state.market, (v) => {
    switchMarket(v);
  });

  // 设置里的交易所下拉只是入口之一：完整的节点清单与各节点实测在左下角点开源
  // （放在 Infoway 分组之后：它是「通用」选项，也让「加密交易所」保持为最后一个下拉，
  //   旧套件按「最后一个 select」定位它）

  /* Infoway：密钥 / 套餐 / 经济数据入口。
   * 套餐只影响客户端排队间隔（服务端仍按账号真实额度计），所以放一个下拉即可。 */
  {
    const row = el('div', { class: 'param-row' });
    row.appendChild(el('label', { text: 'Infoway Key' }));
    const inp = el('input', {
      type: 'password',
      placeholder: '未配置 · 点击填写',
      spellcheck: 'false',
      style: 'flex:1;min-width:0;height:24px;padding:0 6px;border-radius:5px;border:1px solid var(--border);background:var(--bg);color:var(--text);font-size:11px;',
    });
    inp.value = infowayKey();
    inp.addEventListener('change', () => {
      setInfowayKey(inp.value);
      clearEconCache();
      toast(inp.value.trim() ? 'Infoway Key 已保存' : '已清除 Infoway Key', 2200);
    });
    inp.addEventListener('click', (e) => e.stopPropagation());
    row.appendChild(inp);
    paramPop.appendChild(row);
  }

  mkRow('Infoway 套餐', Object.entries(IFW_PLANS).map(([id, p]) => [id, p.label]), infowayPlan(), (v) => {
    const plan = IFW_PLANS[v] ? v : 'free';
    setInfowayPlan(plan);
    clearEconCache();
    toast(`Infoway 节流已按 ${IFW_PLANS[plan].note} 设置`, 2600);
    openSettings(anchor);
  });

  {
    const row = el('div', { class: 'param-row' });
    row.appendChild(el('label', { text: '额度 / 经济数据' }));
    const apply = el('a', {
      href: IFW_APPLY_URL,
      text: '申请 API',
      style: 'color:var(--accent);font-size:11px;text-decoration:none;margin-right:8px;',
    });
    apply.addEventListener('click', (e) => { e.preventDefault(); openUrl(IFW_APPLY_URL); });
    const econ = el('button', {
      class: 'tb-btn',
      style: 'height:24px;padding:0 8px;font-size:11px;',
      text: '看板',
      title: '宏观代理指标看板（Infoway 无 CPI/GDP 统计接口）',
    });
    econ.addEventListener('click', () => openEconPanel($('#btnTheme')));
    row.append(apply, econ);
    paramPop.appendChild(row);
  }

  // 加密交易所下拉：保持为设置里**最后一个 select**（suite3 按这个位置定位）
  mkRow('加密交易所', NODES.filter((n) => !n.soon).map((n) => [n.id, n.label]),
    state.market === 'crypto' ? state.provider : state.cryptoProvider, (v) => {
      state.cryptoProvider = v;
      if (state.market === 'crypto') switchProvider(v);
      else persist();
    });

  // 行情缓存：显示占用，可一键清空
  {
    const row = el('div', { class: 'param-row' });
    row.appendChild(el('label', { text: '行情缓存' }));
    const val = el('span', {
      style: 'color:var(--muted);font-size:11px;flex:1;text-align:right;padding-right:6px;',
      text: '统计中…',
    });
    row.appendChild(val);
    const btn = el('button', {
      class: 'tb-btn',
      style: 'height:24px;padding:0 8px;font-size:11px;',
      text: '清空',
    });
    btn.addEventListener('click', async () => {
      btn.disabled = true;
      await clearCache();
      val.textContent = '已清空';
      btn.disabled = false;
      toast('行情缓存已清空');
      openSettings(anchor);
    });
    row.appendChild(btn);
    paramPop.appendChild(row);

    cacheInfo().then((info) => {
      const d = info && info.disk;
      const mb = d ? (d.bytes / 1048576).toFixed(1) : '0';
      const n = d && d.files ? d.files.length : 0;
      const memK = info && info.mem ? Math.round(info.mem.total / 1000) : 0;
      val.textContent = `${mb} MB · ${n} 个文件 · 内存 ${memK}k 根`;
    }).catch(() => { val.textContent = '--'; });
  }

  paramPop.appendChild(el('div', { class: 'pop-head', text: '关于' }));
  const info = window.native ? '' : ' · 浏览器预览模式';
  paramPop.appendChild(el('div', {
    class: 'param-row',
    style: 'color:var(--muted);font-size:11px;line-height:1.6;display:block;white-space:pre-line;',
    text: `TradeLens 1.0.0${info}\n自研 Canvas 图表引擎 · 数据来自公开行情接口`,
  }));

  const r = anchor.getBoundingClientRect();
  paramPop.style.width = '260px';
  paramPop.style.left = `${clamp(r.right - 260, 8, window.innerWidth - 268)}px`;
  paramPop.style.top = `${r.bottom + 6}px`;
  paramPop.classList.add('show');
}

/**
 * 经济数据看板：Infoway 没有统计发布接口，这里用宏观代理指标卡片呈现。
 * 与设置共用 paramPop，宽度 320 才放得下两列卡片。
 */
function openEconPanel(anchor) {
  closePopovers();
  paramPop.innerHTML = '';
  renderEconPanel(paramPop, { onApply: () => openUrl(IFW_APPLY_URL) });
  const r = anchor.getBoundingClientRect();
  placePopover(paramPop, anchor, 320, r.right - 320);
}

/* ---------------------------------------------------------------- 事件 */
function onTickers(rows) {
  for (const r of rows) tickerMap.set(r.symbol, r);
  rememberNames(rows);
  renderWatchlist();
  updateTopbar();
  // 最新价线要跟着实时报价走：ticker 是 6 秒一轮（股票/外汇），
  // 加密的逐笔由 Feed.onBar 走另一条路。价变了才重绘，避免每轮空转 4 张画布。
  for (const e of charts) {
    if (!e || !e.chart) continue;
    const q = tickerMap.get(e.chart.symbol);
    const next = q && Number.isFinite(q.price) ? q.price : null;
    if (e.chart.livePrice !== next) {
      e.chart.livePrice = next;
      e.chart.render();
    }
  }
}

function bindEvents() {
  $('#symTrigger').addEventListener('click', openSearch);
  $('#btnAddSym').addEventListener('click', openSearch);
  $('#btnIndicators').addEventListener('click', (e) => {
    if (indPop.classList.contains('show')) closePopovers();
    else openIndicatorPopover(e.currentTarget);
  });
  $('#btnStrategy').addEventListener('click', () => strategyPanel.toggle());
  $('#btnTheme').addEventListener('click', (e) => {
    if (paramPop.classList.contains('show')) closePopovers();
    else openSettings(e.currentTarget);
  });
  $('#btnReplay').addEventListener('click', toggleReplay);
  $('#btnRefresh').addEventListener('click', refreshActive);
  $('#btnShot').addEventListener('click', copyChartToClipboard);
  $('#btnSplit').addEventListener('click', openSplitWindow);
  // 左下角的节点标签本身就是入口：点一下选数据源
  $('#srcText').addEventListener('click', (e) => {
    // 永续也会打开同一张菜单（此时列的是币安合约）
    if (nodePop.classList.contains('show')) closePopovers();
    else openNodePopover(e.currentTarget);
  });
  $('#btnFlow').addEventListener('click', () => {
    if (flowPage.isOpen()) flowPage.close(); else flowPage.open();
  });

  /* 面板：悬停展开，点击条目切换右侧面板（目前只有多空战场）。 */
  const favWrap = $('#favWrap');
  const favMenu = $('#favMenu');
  const btnFav = $('#btnFav');
  let favTimer = 0;
  const setFavOpen = (on) => {
    favWrap.classList.toggle('open', on);
    btnFav.setAttribute('aria-expanded', on ? 'true' : 'false');
  };
  const closeFav = (delay = 0) => {
    clearTimeout(favTimer);
    if (!delay) { setFavOpen(false); return; }
    favTimer = setTimeout(() => setFavOpen(false), delay);
  };
  if (favWrap && favMenu && btnFav) {
    favWrap.addEventListener('mouseenter', () => { clearTimeout(favTimer); setFavOpen(true); });
    // 留 150ms 缓冲：指针从按钮移到菜单的缝隙里不要闪断
    favWrap.addEventListener('mouseleave', () => closeFav(150));
    btnFav.addEventListener('click', () => {
      if (favWrap.classList.contains('open')) closeFav(); else setFavOpen(true);
    });
    favMenu.addEventListener('click', (e) => {
      const item = e.target.closest('[data-ext]');
      if (!item) return;
      closeFav();
      // 应用内面板：战场（右侧槽位，跟随当前 K 线标的）
      if (item.dataset.ext === 'war') warPanel.toggle();
    });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && favWrap.classList.contains('open')) closeFav();
    });
  }

  $('#rpPlay').addEventListener('click', () => {
    const c = activeEntry() && activeEntry().chart;
    if (!c) return;
    if (c.replay.playing) c.replayPause(); else c.replayPlay();
    updateReplayBar();
  });
  $('#rpStep').addEventListener('click', () => {
    const c = activeEntry() && activeEntry().chart;
    if (c) c.replayStep(1);
    updateReplayBar();
  });
  $('#rpBack').addEventListener('click', () => {
    const c = activeEntry() && activeEntry().chart;
    if (c) c.replayStep(-1);
    updateReplayBar();
  });
  $('#rpSpeed').addEventListener('change', (e) => {
    const c = activeEntry() && activeEntry().chart;
    if (c) c.setReplaySpeed(Number(e.target.value));
  });
  $('#rpExit').addEventListener('click', toggleReplay);

  /* 进度条当时间轴用：点一下跳到那里，按住左右拖可以快速扫时间。
     拖动期间先暂停播放，松手后如果原来在播就接着播（同媒体播放器的习惯）。 */
  const rpTrack = $('#rpTrack');
  let rpDragging = false;
  let rpResume = false;
  let rpRect = null;      // 按下时锁住轨道位置，拖动全程用它算比例（避免轨道抖动导致发飘）

  const seekFromPointer = (e) => {
    const entry = activeEntry();
    if (!entry || !entry.chart.replay.active) return;
    const rect = rpRect;
    if (!rect) return;
    const px = e.clientX - rect.left;
    const ratio = clamp(px / Math.max(1, rect.width), 0, 1);
    const total = entry.chart.bars.length;
    // 两端按「像素」吸附：最左 4px = 最早一根，最右 4px = 回到最新
    const idx = px >= rect.width - 4 ? total : px <= 4 ? 10 : ratio * total;
    entry.chart.seekReplay(idx);
    updateReplayBar();
  };

  rpTrack.addEventListener('pointerdown', (e) => {
    const entry = activeEntry();
    if (!entry || !entry.chart.replay.active) return;
    e.preventDefault();
    rpDragging = true;
    rpResume = entry.chart.replay.playing;
    if (rpResume) entry.chart.replayPause();
    rpRect = rpTrack.getBoundingClientRect();
    rpTrack.classList.add('dragging');
    try { rpTrack.setPointerCapture(e.pointerId); } catch { /* 老版本没有就算了 */ }
    seekFromPointer(e);
  });
  rpTrack.addEventListener('pointermove', (e) => {
    if (rpDragging) seekFromPointer(e);
  });
  const rpEndDrag = (e) => {
    if (!rpDragging) return;
    rpDragging = false;
    rpRect = null;
    rpTrack.classList.remove('dragging');
    try { rpTrack.releasePointerCapture(e.pointerId); } catch { /* ignore */ }
    const entry = activeEntry();
    if (rpResume && entry && entry.chart.replay.active) entry.chart.replayPlay();
    rpResume = false;
    updateReplayBar();
  };
  rpTrack.addEventListener('pointerup', rpEndDrag);
  rpTrack.addEventListener('pointercancel', rpEndDrag);

  searchInput.addEventListener('input', (e) => runSearch(e.target.value));
  searchInput.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      searchSel = clamp(searchSel + 1, 0, searchResults.length - 1);
      renderSearchResults();
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      searchSel = clamp(searchSel - 1, 0, searchResults.length - 1);
      renderSearchResults();
    } else if (e.key === 'Enter') {
      const pick = searchResults[searchSel];
      if (pick) pickSearchResult(pick);
    } else if (e.key === 'Escape') {
      closeSearch();
    }
  });
  searchModal.addEventListener('pointerdown', (e) => {
    if (e.target === searchModal) closeSearch();
  });

  document.addEventListener('pointerdown', (e) => {
    if (!indPop.contains(e.target) && !paramPop.contains(e.target) && !nodePop.contains(e.target)
      && !e.target.closest('#btnIndicators') && !e.target.closest('#btnTheme')
      && !e.target.closest('#srcText')) {
      closePopovers();
    }
  });

  window.addEventListener('keydown', (e) => {
    const typing = /^(INPUT|SELECT|TEXTAREA)$/.test(document.activeElement.tagName);
    const entry = activeEntry();
    const chart = entry && entry.chart;

    // 资金流页是全屏独立页面，打开时独占键盘
    if (flowPage.isOpen()) {
      if ((e.metaKey || e.ctrlKey) && e.shiftKey && (e.key === 'f' || e.key === 'F')) {
        e.preventDefault();
        flowPage.close();
      }
      return;
    }

    if ((e.metaKey || e.ctrlKey) && e.shiftKey && (e.key === 'f' || e.key === 'F')) {
      e.preventDefault();
      flowPage.open();
      return;
    }

    if ((e.metaKey || e.ctrlKey) && e.shiftKey && (e.key === 'p' || e.key === 'P')) {
      e.preventDefault();
      pineEditor.toggle();
      return;
    }

    if (e.key === 'Escape') {
      closePopovers();
      closeSearch();
      if (chart) { chart.cancelTool(); renderToolrail(); }
      return;
    }
    if (typing) return;

    // ⌘⌥R：刷新当前图（⌘R 已给回放用）
    if ((e.metaKey || e.ctrlKey) && e.altKey && (e.key === 'r' || e.key === 'R')) {
      e.preventDefault();
      refreshActive();
      return;
    }

    if ((e.key === 'Delete' || e.key === 'Backspace') && chart) {
      if (chart.drawings.selected) {
        chart.drawings.removeSelected();
        saveDrawings(entry);
      }
      return;
    }
    if (!chart) return;
    // 方向键 / ± 也是「视口变了」：光标与日期标签同样要重算（和拖动、触控板一致）
    if (e.key === 'ArrowLeft') { chart.timeScale.panPixels(40); chart._syncHover(); chart.render(); chart.renderOverlay(); }
    if (e.key === 'ArrowRight') { chart.timeScale.panPixels(-40); chart._syncHover(); chart.render(); chart.renderOverlay(); }
    if (e.key === '=' || e.key === '+') { chart.timeScale.zoomAt(chart.plotW / 2, 1.15); chart._syncHover(); chart.render(); chart.renderOverlay(); }
    if (e.key === '-') { chart.timeScale.zoomAt(chart.plotW / 2, 0.87); chart._syncHover(); chart.render(); chart.renderOverlay(); }
  });

  window.addEventListener('resize', throttle(() => {
    for (const e of charts) e.chart.resize();
  }, 120));

  if (window.native && window.native.onMenu) {
    window.native.onMenu((action, payload) => {
      const entry = activeEntry();
      switch (action) {
        case 'search': openSearch(); break;
        case 'indicators': openIndicatorPopover($('#btnIndicators')); break;
        case 'settings': openSettings($('#btnTheme')); break;
        case 'replay': toggleReplay(); break;
        case 'flow': if (flowPage.isOpen()) flowPage.close(); else flowPage.open(); break;
        case 'theme':
          state.theme = state.theme === 'dark' ? 'light' : 'dark';
          applyTheme();
          persist();
          break;
        case 'colors':
          state.updown = state.updown === 'cn' ? 'us' : 'cn';
          for (const e of charts) e.chart.setUpDown(state.updown);
          renderWatchlist();
          persist();
          break;
        case 'timeframe': applyInterval(payload); break;
        case 'layout': setLayout(payload); break;
        case 'reset': if (entry) entry.chart.resetView(); break;
        case 'export': exportChart(); break;
        case 'system-theme':
          if (state.theme === 'system' || true) {
            state.theme = payload;
            applyTheme();
          }
          break;
        case 'shortcuts': toast('←→ 平移 · +/- 缩放 · Esc 取消 · ⌫ 删除画线 · ⌘K 搜索', 4200); break;
        case 'about-data': toast('行情来自 Binance / Gate 公开接口，仅供研究使用', 4200); break;
        default: break;
      }
    });
  }
}

function setLayout(n) {
  if (state.layout === n) return;
  buildLayout(n);
}

function exportChart() {
  const entry = activeEntry();
  if (!entry) return;
  const url = entry.chart.screenshot();
  const a = document.createElement('a');
  a.href = url;
  a.download = `${entry.chart.symbol}_${entry.chart.interval}_${Date.now()}.png`;
  a.click();
  toast('已导出图表截图');
}

/** dataURL → Blob（不走 fetch，避开 CSP 的 connect-src 限制） */
function dataUrlToBlob(url) {
  const comma = url.indexOf(',');
  const mime = /^data:([^;]+)/.exec(url.slice(0, comma));
  const bin = atob(url.slice(comma + 1));
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
  return new Blob([bytes], { type: mime ? mime[1] : 'image/png' });
}

/**
 * 快照底图：按屏幕上的布局把 #grid 里**所有**图表拼成一张图。
 * 单图布局等价于原来那张图；2 / 4 图布局下把每张图按它所在的格子位置贴回去，
 * 图与图之间的 1px 缝隙用 .grid 的底色补齐，拼出来和眼睛看到的一致。
 * 直接取 canvas 位图（同步、不重新渲染），所以不会漏掉指标 / 画线 / 十字光标。
 */
function captureChartsImage() {
  const gridEl = $('#grid');
  const gr = gridEl.getBoundingClientRect();
  const W = Math.max(1, Math.round(gr.width));
  const H = Math.max(1, Math.round(gr.height));
  const dpr = window.devicePixelRatio || 1;
  const c = document.createElement('canvas');
  c.width = Math.round(W * dpr);
  c.height = Math.round(H * dpr);
  const ctx = c.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.fillStyle = getComputedStyle(gridEl).backgroundColor || '#1b1f28';
  ctx.fillRect(0, 0, W, H);
  const boxes = [];
  for (const e of charts) {
    const ch = e && e.chart;
    if (!ch || !ch.base || !ch.w || !ch.h) continue;
    // 用屏幕坐标算偏移：布局是 CSS grid，别自己推行列
    const r = ch.base.getBoundingClientRect();
    if (!r.width || !r.height) continue;      // 被隐藏的图不参与
    const x = r.left - gr.left;
    const y = r.top - gr.top;
    ctx.drawImage(ch.base, x, y, ch.w, ch.h);
    ctx.drawImage(ch.overlay, x, y, ch.w, ch.h);
    boxes.push({ x, y, w: ch.w, h: ch.h });
  }
  // 边框：粘到剪贴板后常被放到白底文档里，没有框的图看着像被裁掉了。
  // 按图框内沿描 1px（--border-strong），多图时每张图各自成框，最外层也顺带有边。
  const strong = getComputedStyle(document.documentElement).getPropertyValue('--border-strong').trim()
    || getComputedStyle(gridEl).backgroundColor;
  ctx.strokeStyle = strong;
  ctx.lineWidth = 1;
  for (const b of boxes) {
    ctx.strokeRect(b.x + 0.5, b.y + 0.5, b.w - 1, b.h - 1);
  }
  return c.toDataURL('image/png');
}

/**
 * 快照：把当前布局下的全部 K 线图复制到系统剪贴板。
 * 桌面走主进程 clipboard（nativeImage 带上 dpr，粘贴出来是 Retina 尺寸），
 * 浏览器版走 Async Clipboard API。
 */
async function copyChartToClipboard() {
  if (!charts.length) return;
  const url = captureChartsImage();
  const n = charts.length;
  const name = activeEntry() ? (activeEntry().chart.displayName || activeEntry().chart.symbol) : '';
  try {
    if (window.native && window.native.clipImage) {
      const r = await window.native.clipImage({ dataUrl: url, scale: window.devicePixelRatio || 1 });
      if (!r || !r.ok) throw new Error((r && r.error) || '剪贴板写入失败');
    } else {
      await navigator.clipboard.write([new ClipboardItem({ 'image/png': dataUrlToBlob(url) })]);
    }
    toast(n > 1 ? `已将 ${n} 张 K 线图复制到剪贴板` : `当前 K 线图已复制到剪贴板（${name}）`, 2200);
  } catch (err) {
    toast(`复制截图失败：${(err && err.message) || err}`, 4200);
  }
}

/**
 * 分屏：桌面版再开一个同样的窗口（有第二块显示器时主进程会直接放过去），
 * 浏览器版退化成新标签页。
 */
async function openSplitWindow() {
  try {
    if (window.native && window.native.splitWindow) {
      const r = await window.native.splitWindow();
      if (!r || !r.ok) throw new Error((r && r.error) || '无法创建分屏窗口');
      toast(r.displays > 1
        ? '已开启分屏：新窗口已放到另一块显示器'
        : '已开启分屏：把新窗口拖到第二块显示器即可', 2800);
      return;
    }
    // 浏览器版同样分主 / 副：?win=secondary 让新标签页用独立状态
    const href = `${location.pathname}${location.search ? `${location.search}&` : '?'}win=secondary`;
    if (window.open(href, '_blank', 'noopener')) {
      toast('已在新标签页打开分屏', 2400);
      return;
    }
    throw new Error('浏览器拦截了新窗口');
  } catch (err) {
    toast(`分屏失败：${(err && err.message) || err}`, 4200);
  }
}

/* ---------------------------------------------------------------- 启动 */

function boot() {
  buildTfBar();
  buildLayoutSeg();
  buildMarketTabs();
  applyTheme();
  updateSourceLabel();
  renderToolrail();
  bindEvents();

  // 老状态里可能留着新市场不支持的周期，先纠正再建图
  const allowed = providerIntervals(state.provider);
  for (const slot of state.slots) {
    if (!allowed.includes(slot.interval)) slot.interval = DEFAULT_SLOT[state.market].interval;
  }

  ticker = new TickerService(state.provider, state.watchlist.concat(state.metalWatch), onTickers);
  ticker.start();

  buildLayout(state.layout);
  // 宏观自选的数值后台预热（6 小时缓存，命中时几乎不花时间）
  hydrateMacroQuotes();

  // Pine：每张图登记给引擎（恢复布局时带进来的 PINE:<id> 实例靠这条链自动补跑），
  // 编辑器打开/切标的时也会再登记一次（trackChart 内部是 Set，重复无害）
  for (const e of charts) if (e && e.chart) trackPineChart(e.chart);
  startPineEngine();

  // 首帧后重算尺寸，避免 grid 布局未完成时画布过小
  requestAnimationFrame(() => {
    for (const e of charts) e.chart.resize();
  });

  window.tradelens = {
    state, charts, applySymbol, applyInterval, setLayout, refreshActive,
    // 快照按钮的同一个入口（测试与脚本用）：captureCharts 只出图不碰剪贴板
    copyChart: copyChartToClipboard,
    captureCharts: captureChartsImage,
    splitWindow: openSplitWindow,
    addToWatchlist, removeFromWatchlist, syncWatchlist, openSymbol, moveInWatchlist,
    switchProvider, switchStockProvider, switchMarket, MARKETS, MARKET_LABEL, exchangeLabel,
    // 资金流向页（TheMarketMemo 资产表）
    flow: flowPage,
    openFlow: () => flowPage.open(),
    closeFlow: () => flowPage.close(),
    // 宏观标的：搜索目录与自选分组（没有独立页面）
    macroWatch: state.macroWatch,
    searchMacroSymbols,
    strategy: strategyPanel,
    // Pine 编辑器（测试/脚本用：open/pinned 后可直接 open() 看抽屉）
    pine: pineEditor,
    // 指标注册表：测试要按类型查参数定义（Pine 的类型是运行时注册的，静态查不到）
    indicators: INDICATORS,
    // AI 策略：把一份已校验的规格注册进策略模块（测试 / 自动化用；正常走面板里的 AI 解析）
    ai: { install: installAiSpec },
    // 多空战场侧栏（跟随当前 K 线标的）
    war: warPanel,
    openWar: () => warPanel.open(),
    closeWar: () => warPanel.close(),
    // Infoway 数据源：密钥 / 套餐 / 经济数据看板（测试与脚本用）
    infoway: {
      key: infowayKey, setKey: setInfowayKey,
      plan: infowayPlan, setPlan: setInfowayPlan,
      econ: () => openEconPanel($('#srcText')),
    },
  };
  // 首帧就把「本窗口这份状态」写下来：副窗口因此立刻拥有自己的存档，
  // 之后不再依赖主窗口那份（两个窗口各记各的标的 / 布局 / 自选）
  persist();
  window.__TL_BOOTED = true;
}

initSharedRuntime();
/* 先 boot 再握手：`window.tradelens` 必须在首帧就存在（回归套件、自动化都靠它），
 * 共享数据晚几十毫秒到位，再就地刷新一次列表即可。反过来的话，
 * 启动期会有一小段「API 不存在」的窗口，测试和脚本都会撞上。 */
boot();
hydrateShared()
  .then(() => repaintWatchlist())
  .catch(() => { /* 握手失败也要能看盘：退化成各窗口独立 */ });
