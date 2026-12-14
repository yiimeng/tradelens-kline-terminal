/* 行情适配层
 *
 * 统一抽象：不同交易所只暴露 klines / ws / parse / tickers 四件事，
 * 图表层拿到的永远是 { t, o, h, l, c, v }（t 为秒级 UTC 时间戳）。
 */

export const INTERVALS = [
  { id: '1m', label: '1m' },
  { id: '5m', label: '5m' },
  { id: '15m', label: '15m' },
  { id: '30m', label: '30m' },
  { id: '1h', label: '1H' },
  { id: '4h', label: '4H' },
  { id: '1d', label: '1D' },
  { id: '1w', label: '1W' },
  { id: '1M', label: '1M' },
  // 宏观（经济数据）标的专用：季度频率；普通行情源不在 intervals 里声明，顶栏不会露出
  { id: '1Q', label: '1Q' },
];

// 各数据源支持的周期（顶栏只渲染当前源支持的按钮，避免点出空图）
import { getBars } from './klcache.js';
import {
  FOREX_INTERVALS, FOREX_SINA_INTERVALS, FOREX_DEFAULT_WATCH, FOREX_DIGITS,
  isForexSymbol, fxCodeOf, fxSymbolOf, fxSecidOf, fxNameOf,
  fxDisplayCode, parseEmForexLine, parseSinaForexDay, searchForexPairs,
} from './forex.js';
import {
  METALS, isMetalSymbol, metalCodeOf, metalOf, metalSecidOf, metalSinaOf,
  metalSupportsInterval, searchMetals, parseSinaMetalDaily, aggregateMetalDaily, parseSinaMetalQuote,
} from './metal.js';
import {
  ifwKlines, ifwTickers, IFW_CRYPTO_INTERVALS, IFW_STOCK_INTERVALS, IFW_PAGE_LIMIT,
} from './infoway.js';
import { YAHOO_INTERVALS, yahooBars } from './yahoo.js';

export {
  FOREX_INTERVALS, FOREX_SINA_INTERVALS, FOREX_DEFAULT_WATCH, FOREX_DIGITS,
  isForexSymbol, fxCodeOf, fxSymbolOf, fxSecidOf, fxNameOf, fxDisplayCode,
  searchForexPairs,
} from './forex.js';

export const CRYPTO_INTERVALS = ['1m', '5m', '15m', '30m', '1h', '4h', '1d', '1w'];
export const STOCK_INTERVALS = ['1m', '5m', '15m', '30m', '1h', '1d', '1w', '1M'];

/* 网络环境会变，不能写死一个域名：
 *   · 部分网络下 api.binance.com / stream.binance.com 被 DNS 污染（解析到
 *     199.96.63.75 / 104.244.46.71 这类黑洞），只有 .vision 能通；
 *   · 挂了全局代理（TUN）时主站反而更快、合约接口也只有主站有。
 * 所以维护一个候选列表，谁成功过就记住，下次直接命中，失败自动换下一个。
 * 两套域名接口路径与 WS 消息格式完全一致，只换 host，解析逻辑不用动。
 */
const BN_REST_HOSTS = ['https://api.binance.com', 'https://data-api.binance.vision'];
const BN_WS_HOSTS = ['wss://stream.binance.com:9443', 'wss://data-stream.binance.vision'];

let bnRestIdx = 0;   // 当前在用的 REST 域名下标
let bnWsIdx = 0;     // 当前在用的 WS 域名下标

/** 单个候选域名的等待上限。
 *  主站被墙时 TCP 会一直挂着（主进程要到 8s 才超时），不设上限的话「每个 session 的
 *  第一个请求」必然吃满 8s —— 而补最新的预算是 8s，等于首屏直接超时、退回去用旧缓存
 *  （5m/30m 一直不更新就是这个原因）。K 线响应只有 100~600ms，4s 已经很宽松。 */
const BN_HOST_TIMEOUT_MS = 4000;

/** 上次成功的域名存本地：被墙的那个不要再每启动一次都先撞一遍 */
const BN_HOST_KEY = 'tl.bn.rest.host';

const withTimeout = (p, ms) => new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error(`timeout ${ms}ms`)), ms);
  p.then((v) => { clearTimeout(timer); resolve(v); }, (e) => { clearTimeout(timer); reject(e); });
});

/** 记住可用的域名（localStorage 在 Node 单测里不存在，忽略即可） */
function rememberHost(idx) {
  bnRestIdx = idx;
  try {
    if (typeof localStorage !== 'undefined') localStorage.setItem(BN_HOST_KEY, BN_REST_HOSTS[idx]);
  } catch { /* 存不了就算了，只影响下一次启动多试一个域名 */ }
}

/** 启动时恢复上次可用的域名 */
function restoreHost() {
  try {
    if (typeof localStorage === 'undefined') return;
    const saved = localStorage.getItem(BN_HOST_KEY);
    const i = BN_REST_HOSTS.indexOf(saved);
    if (i >= 0) bnRestIdx = i;
  } catch { /* ignore */ }
}
restoreHost();

/** 依次试候选域名，成功就把下标记下来，下次直接命中 */
async function bnGet(pathAndQuery, hostTimeoutMs = BN_HOST_TIMEOUT_MS) {
  let lastErr;
  for (let i = 0; i < BN_REST_HOSTS.length; i += 1) {
    const idx = (bnRestIdx + i) % BN_REST_HOSTS.length;
    try {
      const j = await withTimeout(getJSON(`${BN_REST_HOSTS[idx]}${pathAndQuery}`), hostTimeoutMs);
      rememberHost(idx);
      return j;
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr || new Error('Binance 不可达');
}

/**
 * 大包体（exchangeInfo ≈ 1.5MB）专用：**两个域名同时打，取先到的**。
 * 串行试的话，被墙的那个会先把超时耗光，搜索框要等十几秒才出结果。
 */
async function bnGetRace(pathAndQuery, ms = 12000) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let failed = 0;
    BN_REST_HOSTS.forEach((host, idx) => {
      withTimeout(getJSON(`${host}${pathAndQuery}`), ms).then((j) => {
        if (settled) return;
        settled = true;
        rememberHost(idx);
        resolve(j);
      }).catch((err) => {
        failed += 1;
        if (failed >= BN_REST_HOSTS.length && !settled) {
          settled = true;
          reject(err);
        }
      });
    });
  });
}

/* OKX：REST 与 WS 都是直连可达（2026-10 实测 200 / 握手 1.2s） */
const OKX_REST = 'https://www.okx.com';
const OKX_WS = 'wss://ws.okx.com:8443/ws/v5/business';

/* Gate.io：合约数据（OI / 资金费率 / 强平）的主力，也作现货兜底 */
const GATE_REST = 'https://api.gateio.ws/api/v4';
const GATE_WS = 'wss://api.gateio.ws/ws/v4/';

// Gate 现货周期名和通用名基本对得上，只有「周」叫 7d。
const GATE_INTERVAL = {
  '1m': '1m', '5m': '5m', '15m': '15m', '30m': '30m',
  '1h': '1h', '4h': '4h', '1d': '1d', '1w': '7d',
};

/**
 * 读文本响应体：按响应头 charset 解码。
 * Fetch 的 `res.text()` **恒按 UTF-8**，而腾讯行情（qt.gtimg.cn）和新浪 hq
 * 返回 GBK —— 直接 text() 会把「贵州茅台」解成一串替换字符「�」。
 * 桌面版走主进程（electron/main.cjs::readBody）同一套逻辑，这里是浏览器直连的兜底。
 */
async function readTextRes(res) {
  const ct = (res.headers && typeof res.headers.get === 'function' ? res.headers.get('content-type') : '') || '';
  const m = /charset\s*=\s*"?([\w-]+)/i.exec(ct);
  const cs = (m ? m[1] : 'utf-8').toLowerCase();
  const buf = await res.arrayBuffer();
  let text;
  if (/^(utf-?8|utf8)$/.test(cs)) text = new TextDecoder('utf-8').decode(buf);
  else {
    try { text = new TextDecoder(cs).decode(buf); } catch { text = new TextDecoder('utf-8').decode(buf); }
  }
  // text() 会按规范去掉 BOM，这里自己解就得自己剥，否则 JSON.parse 会抛错
  return text.charCodeAt(0) === 0xFEFF ? text.slice(1) : text;
}
/** 测试用：验证 charset 解码（腾讯/新浪是 GBK） */
export const _readTextRes = readTextRes;

async function getJSON(url) {
  if (window.native && window.native.apiGet) {
    const res = await window.native.apiGet(url);
    if (!res.ok) throw new Error(`HTTP ${res.status} ${url.slice(0, 80)}`);
    return JSON.parse(res.body);
  }
  const res = await fetch(url, { headers: { Accept: 'application/json' } });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return JSON.parse(await readTextRes(res));
}

/** 取纯文本（腾讯报价接口返回的是 `v_xxx="..."` 文本，不是 JSON） */
async function getText(url) {
  if (window.native && window.native.apiGet) {
    const res = await window.native.apiGet(url);
    if (!res.ok) throw new Error(`HTTP ${res.status} ${url.slice(0, 80)}`);
    return res.body;
  }
  const res = await fetch(url, { headers: { Accept: '*/*' } });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return readTextRes(res);
}

/**
 * 杠杆代币（BTCUP / ETHDOWN / ETHBULL …）：币安早已全线下架，ticker 里偶尔还残留，
 * 但 K 线接口取不到数据 —— 混进搜索列表里一点就得到一张空图。
 * 只按「已知发行过的标的」黑名单过滤，别用后缀通配（JUPUSDT 会被误伤）。
 */
const LEVERAGED_TOKEN = /^(BTC|ETH|BCH|EOS|XRP|TRX|BNB|LINK|DOT|YFI|SUSHI|ADA|XLM|LTC|XTZ|ATOM|NEO|BAND|OCEAN)(UP|DOWN|BULL|BEAR)$/;

/**
 * 已知的计价币后缀（按长度降序，保证 BTCUSDT 拆成 BTC/USDT 而不是 BTCU/SDT）。
 * 币安现货还有 TRY/BRL/EUR 等法币对，一并列上，避免把 `BTCTRY` 当成未知标的丢掉。
 */
const QUOTE_SUFFIXES = [
  'USDT', 'USDC', 'FDUSD', 'BFUSD', 'BUSD', 'TUSD', 'AEUR', 'EURI',
  'XUSD', 'DAI', 'BTC', 'ETH', 'BNB', 'EUR', 'TRY', 'BRL',
  'JPY', 'ARS', 'ZAR', 'PLN', 'RON', 'UAH', 'NGN', 'RUB', 'USD',
].sort((a, b) => b.length - a.length);

/** 合并符号 → 计价币（ETHBTC → BTC；BTCUSDT → USDT；认不出返回 null） */
/* 永续合约的内部符号。

 * 币安 U 本位合约在交易所侧与现货**同名**（都是 BTCUSDT），同一张自选里必须能区分，
 * 所以内部统一带 `.P` 后缀（TradingView 的写法：BTCUSDT.P = BTCUSDT 永续）。
 * 拼接口地址、发 WS 订阅前一律用 futSymbolOf() 剥掉，交易所不认这个后缀。
 */
export const FUT_SUFFIX = /\.P$/i;

export function isFuturesSymbol(symbol) {
  return FUT_SUFFIX.test(String(symbol || ''));
}

/** 内部符号 → 交易所符号（BTCUSDT.P → BTCUSDT） */
export function futSymbolOf(symbol) {
  return String(symbol || '').replace(FUT_SUFFIX, '').toUpperCase();
}

/** 交易所符号 → 内部符号（BTCUSDT → BTCUSDT.P） */
export function toFutSymbol(symbol) {
  const s = String(symbol || '').toUpperCase();
  if (!s) return '';
  return FUT_SUFFIX.test(s) ? s : `${s}.P`;
}

/** 永续合约归属：目前只有币安 U 本位（.P）；现货、股票、外汇返回 null */
export function perpVenueOf(symbol) {
  return isFuturesSymbol(symbol) ? 'binancefut' : null;
}

/** 从加密标的里取币种：BTCUSDT / BTCUSDT.P → BTC（非加密返回 ''） */
export function cryptoCoinOf(symbol) {
  const s = String(symbol || '').toUpperCase();
  if (!s) return '';
  const raw = isFuturesSymbol(s) ? futSymbolOf(s) : s;
  if (raw.includes('.')) return '';          // 股票 / 指数 / 外汇
  const q = quoteOfSymbol(raw);
  return q ? raw.slice(0, -q.length) : raw;
}

export function quoteOfSymbol(sym) {
  const s = String(sym || '').toUpperCase();
  for (const q of QUOTE_SUFFIXES) {
    if (s.length > q.length && s.endsWith(q)) return q;
  }
  return null;
}

/**
 * `/api/v3/ticker/price` 的报文 → 全部现货交易对（币安系三个入口共用）。
 * 符号名自带 base/quote，比下载 1.5MB 的 exchangeInfo 快两个数量级。
 *
 * **不再只留 USDT**：以前只保留 USDT 对，导致 ETHBTC / BNBBTC 这类搜不出来。
 * 但 USDT 对排前面 —— 空查询时默认列的是「常用标的」，不该被交叉盘刷屏。
 */
function pairsFromRows(rows) {
  const seen = new Set();
  const usdt = [];
  const rest = [];
  for (const r of rows || []) {
    const s = String((r && r.symbol) || '');
    if (!s || seen.has(s)) continue;
    const q = quoteOfSymbol(s);
    if (!q) continue;
    const base = s.slice(0, -q.length);
    if (!base || LEVERAGED_TOKEN.test(base)) continue;
    seen.add(s);
    (q === 'USDT' ? usdt : rest).push({ symbol: s, base, quote: q });
  }
  return usdt.concat(rest);
}

/* ------------------------------------------------------------- Binance */

/** 内置主流 USDT 交易对：交易所标的接口全都不可达时兜底，保证搜索框不会是空的 */
const BUILTIN_USDT = [
  'BTCUSDT', 'ETHUSDT', 'BNBUSDT', 'SOLUSDT', 'XRPUSDT', 'DOGEUSDT', 'ADAUSDT',
  'TRXUSDT', 'AVAXUSDT', 'LINKUSDT', 'DOTUSDT', 'MATICUSDT', 'LTCUSDT', 'BCHUSDT',
  'ETCUSDT', 'XLMUSDT', 'ATOMUSDT', 'UNIUSDT', 'FILUSDT', 'APTUSDT', 'ARBUSDT',
  'OPUSDT', 'SUIUSDT', 'NEARUSDT', 'INJUSDT', 'AAVEUSDT', 'TONUSDT', 'SHIBUSDT',
  'PEPEUSDT', 'WIFUSDT', 'BONKUSDT', 'RNDRUSDT', 'FETUSDT', 'TIAUSDT', 'SEIUSDT',
  'LDOUSDT', 'CRVUSDT', 'MKRUSDT', 'GRTUSDT', 'SANDUSDT', 'MANAUSDT', 'AXSUSDT',
  'EOSUSDT', 'THETAUSDT', 'ALGOUSDT', 'VETUSDT', 'ICPUSDT', 'HBARUSDT', 'KASUSDT',
].join(',');

const Binance = {
  id: 'binance',
  name: 'Binance',
  quote: 'USDT',
  supportsStartTime: true,   // 支持按时间窗口分段拉，长区间可以并发

  async klines(symbol, tf, limit = 1000, endTime = null, startTime = null) {
    const q = `/api/v3/klines?symbol=${symbol}&interval=${tf}&limit=${limit}`
      + (endTime ? `&endTime=${endTime}` : '')
      + (startTime ? `&startTime=${startTime}` : '');
    const rows = await bnGet(q);
    return rows.map((k) => ({
      t: Math.floor(k[0] / 1000),
      o: +k[1], h: +k[2], l: +k[3], c: +k[4], v: +k[5],
    }));
  },

  wsUrl(symbol, tf) {
    return `${BN_WS_HOSTS[bnWsIdx]}/stream?streams=${symbol.toLowerCase()}@kline_${tf}`;
  },

  /** WS 连不上就换下一个域名，下次重连自然用新的 */
  onWsFail() { bnWsIdx = (bnWsIdx + 1) % BN_WS_HOSTS.length; },

  wsInit() { return null; },

  parse(msg) {
    let obj;
    try { obj = JSON.parse(msg); } catch { return null; }
    const k = obj && obj.data && obj.data.k;
    if (!k) return null;
    return {
      bar: { t: Math.floor(k.t / 1000), o: +k.o, h: +k.h, l: +k.l, c: +k.c, v: +k.v },
      closed: Boolean(k.x),
    };
  },

  async tickers(symbols) {
    const q = encodeURIComponent(JSON.stringify(symbols));
    const rows = await bnGet(`/api/v3/ticker/24hr?symbols=${q}`);
    return rows.map((r) => ({
      symbol: r.symbol,
      price: +r.lastPrice,
      changePct: +r.priceChangePercent,
      volume: +r.quoteVolume,
    }));
  },

  async symbols() {
    // 首选 ticker/price：只要 160KB / 1~2s，符号名本身就带 base/quote（BTCUSDT）。
    // exchangeInfo 是 1.5MB 的大包体，本机网络实测要 20s 以上（主进程 8s 就超时），
    // 用它当唯一来源的话搜索框会长期是空的。两个域名并发取先到的，绕开被墙那个。
    try {
      const rows = await bnGetRace('/api/v3/ticker/price', 9000);
      const out = pairsFromRows(rows);
      if (out.length) return out;
    } catch { /* 落到 exchangeInfo */ }

    // 次选：权威（带 status / 现货可交易标记），但慢
    try {
      const info = await bnGetRace('/api/v3/exchangeInfo?permissions=SPOT');
      const list = info.symbols
        .filter((s) => s.status === 'TRADING' && s.isSpotTradingAllowed !== false
          && QUOTE_SUFFIXES.includes(s.quoteAsset))
        .map((s) => ({ symbol: s.symbol, base: s.baseAsset, quote: s.quoteAsset }))
        .sort((a, b) => (a.quote === 'USDT' ? 0 : 1) - (b.quote === 'USDT' ? 0 : 1));
      if (list.length) return list;
    } catch { /* 落到内置清单 */ }

    // 最后兜底：内置主流币，保证搜索框永远可用（网络全断时也能切到常见的几只）
    return BUILTIN_USDT.split(',').map((s) => ({ symbol: s, base: s.slice(0, -4), quote: 'USDT' }));
  },
};

/* ------------------------------------------------------------ Binance US */

/* 美国站：接口路径、参数、返回格式与币安主站完全一致，只是域名不同。
 * 国内网络实测 TLS 握手会被重置（SNI 阻断），所以只作为「可选节点」，
 * 能用（代理/海外）时行为与主站一致；WS 不做假设，走轮询更稳。 */
const BINANCE_US_REST = 'https://api.binance.us';

const BinanceUS = {
  id: 'binanceus',
  name: 'Binance US',
  quote: 'USDT',
  supportsStartTime: true,
  intervals: CRYPTO_INTERVALS,

  async klines(symbol, tf, limit = 1000, endTime = null, startTime = null) {
    const q = `/api/v3/klines?symbol=${symbol}&interval=${tf}&limit=${limit}`
      + (endTime ? `&endTime=${endTime}` : '')
      + (startTime ? `&startTime=${startTime}` : '');
    const rows = await getJSON(`${BINANCE_US_REST}${q}`);
    if (!Array.isArray(rows)) throw new Error('binanceus: 响应不是数组');
    return rows.map((k) => ({
      t: Math.floor(k[0] / 1000), o: +k[1], h: +k[2], l: +k[3], c: +k[4], v: +k[5],
    }));
  },

  // 免鉴权 WS 的可用性随网络而变，干脆走轮询（和 LBank 一样的兜底策略）
  wsUrl() { return null; },
  wsInit() { return null; },
  parse() { return null; },

  async tickers(symbols) {
    const q = encodeURIComponent(JSON.stringify(symbols));
    const rows = await getJSON(`${BINANCE_US_REST}/api/v3/ticker/24hr?symbols=${q}`);
    return (rows || []).map((r) => ({
      symbol: r.symbol,
      price: +r.lastPrice,
      changePct: +r.priceChangePercent,
      volume: +r.quoteVolume,
    }));
  },

  async symbols() {
    const rows = await getJSON(`${BINANCE_US_REST}/api/v3/ticker/price`);
    const out = pairsFromRows(rows);
    return out.length ? out : BUILTIN_USDT.split(',').map((s) => ({ symbol: s, base: s.slice(0, -4), quote: 'USDT' }));
  },
};

/* ------------------------------------------------------- Binance Vision

 * 币安的公开数据镜像（CloudFront）：接口路径、参数、报文与主站**完全一致**，
 * 只是域名不同。本机实测 api.binance.com / api1~4 全部 TLS 阻断，
 * 只有 .vision 稳定可用（1s 内）—— 所以它值得单独做成一个节点让用户钉住，
 * 而不是只当主站的内部兜底（那样每次冷启动还要先白等一次 4s 的死域名超时）。
 */
const BINANCE_VISION_REST = 'https://data-api.binance.vision';
const BINANCE_VISION_WS = 'wss://data-stream.binance.vision';

const BinanceVision = {
  id: 'binancevision',
  name: 'Binance Vision',
  quote: 'USDT',
  supportsStartTime: true,
  intervals: CRYPTO_INTERVALS,
  // 和主站是同一家交易所、同一套数据 —— 共用一份缓存，切换节点不用重新下载
  cacheId: 'binance',

  async klines(symbol, tf, limit = 1000, endTime = null, startTime = null) {
    const q = `/api/v3/klines?symbol=${symbol}&interval=${tf}&limit=${limit}`
      + (endTime ? `&endTime=${endTime}` : '')
      + (startTime ? `&startTime=${startTime}` : '');
    const rows = await getJSON(`${BINANCE_VISION_REST}${q}`);
    if (!Array.isArray(rows)) throw new Error('binancevision: 响应不是数组');
    return rows.map((k) => ({
      t: Math.floor(k[0] / 1000), o: +k[1], h: +k[2], l: +k[3], c: +k[4], v: +k[5],
    }));
  },

  // 镜像域名同时提供 WS（与主站报文一致），能连就用，连不上会走重连退避
  wsUrl(symbol, tf) {
    return `${BINANCE_VISION_WS}/stream?streams=${String(symbol).toLowerCase()}@kline_${tf}`;
  },
  wsInit() { return null; },
  parse(msg) { return Binance.parse(msg); },

  async tickers(symbols) {
    const q = encodeURIComponent(JSON.stringify(symbols));
    const rows = await getJSON(`${BINANCE_VISION_REST}/api/v3/ticker/24hr?symbols=${q}`);
    return (rows || []).map((r) => ({
      symbol: r.symbol,
      price: +r.lastPrice,
      changePct: +r.priceChangePercent,
      volume: +r.quoteVolume,
    }));
  },

  async symbols() {
    const rows = await getJSON(`${BINANCE_VISION_REST}/api/v3/ticker/price`);
    const out = pairsFromRows(rows);
    return out.length ? out : BUILTIN_USDT.split(',').map((s) => ({ symbol: s, base: s.slice(0, -4), quote: 'USDT' }));
  },
};

/* ------------------------------------------------------ Binance 永续合约

 * U 本位合约（USDⓈ-M）走 fapi：接口形态与现货几乎一致，只是路径前缀不同
 * （/fapi/v1/klines、/fapi/v1/ticker/24hr）。国内网络下主站常被污染，
 * 而合约**只有主站有**（data-api.binance.vision 不提供 fapi），所以这里没有镜像可退。
 *
 * 两个刻意的取舍：
 *   · 不做 WebSocket：fstream.binance.com 与 fapi 走的是不同域名，前者被墙时会
 *     无限重连、图上永远不动。改走 REST 轮询（5s / 20s），和股票源同一套机制，
 *     断网时状态会明确标成「缓存」而不是一直「重连中」。
 *   · 交易对清单只用 ticker/price（约 500 条、几十 KB），不用 exchangeInfo（1.5MB+）。
 */
const FUT_REST = 'https://fapi.binance.com';

const BinanceFut = {
  id: 'binancefut',
  name: '币安合约',
  quote: 'USDT',
  supportsStartTime: true,
  intervals: CRYPTO_INTERVALS,
  isStock: false,

  async klines(symbol, tf, limit = 1000, endTime = null, startTime = null) {
    const q = `/fapi/v1/klines?symbol=${futSymbolOf(symbol)}&interval=${tf}&limit=${limit}`
      + (endTime ? `&endTime=${endTime}` : '')
      + (startTime ? `&startTime=${startTime}` : '');
    const rows = await getJSON(`${FUT_REST}${q}`);
    if (!Array.isArray(rows)) throw new Error('binancefut: 响应不是数组');
    return rows.map((k) => ({
      t: Math.floor(k[0] / 1000), o: +k[1], h: +k[2], l: +k[3], c: +k[4], v: +k[5],
    }));
  },

  // 轮询取最新（见上面的说明），不走 WS
  wsUrl() { return null; },
  wsInit() { return null; },
  parse() { return null; },

  async tickers(symbols) {
    const raw = [...new Set((symbols || []).map(futSymbolOf).filter(Boolean))];
    if (!raw.length) return [];
    const shape = (r) => ({
      // 回填内部符号：tickerMap 的键是带 .P 的那份，对不上就查不到价
      symbol: toFutSymbol(r.symbol),
      price: +r.lastPrice,
      changePct: +r.priceChangePercent,
      volume: +r.quoteVolume,
    });
    try {
      const rows = await getJSON(`${FUT_REST}/fapi/v1/ticker/24hr?symbols=${encodeURIComponent(JSON.stringify(raw))}`);
      return (rows || []).map(shape);
    } catch (err) {
      // 币安对「批次里有下架合约」是整批 400：逐个再要一次，别因为一个失效符号
      // 让整列自选都停在旧价格（下架合约本来就该只影响它自己）
      if (raw.length === 1) throw err;
      const out = [];
      for (const s of raw) {
        try {
          const one = await getJSON(`${FUT_REST}/fapi/v1/ticker/24hr?symbol=${s}`);
          if (one && one.symbol) out.push(shape(one));
        } catch { /* 单个失败就跳过 */ }
      }
      return out;
    }
  },

  async symbols() {
    // 用 24hr 而不是 ticker/price：多一个成交额字段，正好拿来排序 ——
    // 空查询时先列 BTC/ETH 这些主流永续，而不是交易所的内部顺序。
    // 全量约 500 条 / 300KB，比现货的 exchangeInfo（1.5MB）小得多。
    const rows = await getJSON(`${FUT_REST}/fapi/v1/ticker/24hr`);
    const vol = new Map();
    for (const r of rows || []) vol.set(String(r.symbol), +r.quoteVolume || 0);
    const out = pairsFromRows(rows)
      .map((x) => ({ ...x, symbol: toFutSymbol(x.symbol), kind: 'fut' }))
      .sort((a, b) => (vol.get(futSymbolOf(b.symbol)) || 0) - (vol.get(futSymbolOf(a.symbol)) || 0));
    return out.length ? out : futFallbackPairs();
  },
};

/** 合约清单拿不到时的兜底：币安永续里成交额最大的一批，保证搜索框仍有合约可选 */
const BUILTIN_PERP = [
  'BTC', 'ETH', 'SOL', 'BNB', 'XRP', 'DOGE', 'ADA', 'TRX', 'AVAX', 'LINK',
  'DOT', 'LTC', 'BCH', 'SUI', 'NEAR', 'APT', 'ARB', 'OP', 'TON', 'PENDLE',
  'SHIB', 'WIF', 'BONK', 'TIA', 'SEI', 'INJ', 'AAVE', 'UNI', 'FIL', 'ETC',
  'ATOM', 'XLM', 'ICP', 'HBAR', 'KAS', 'RNDR', 'FET', 'LDO', 'CRV', 'MKR',
  'GRT', 'SAND', 'MANA', 'AXS', 'EOS', 'THETA', 'ALGO', 'VET', '1000PEPE', '1000FLOKI',
];

function futFallbackPairs() {
  return BUILTIN_PERP.map((b) => ({ symbol: `${b}USDT.P`, base: b, quote: 'USDT', kind: 'fut' }));
}

/* ------------------------------------------------------- 贵金属（指数市场分组）

 * 标的代码带 `.MT` 后缀（GC00Y.MT = COMEX 黄金连续，XAU.MT = 伦敦金现货）。
 * 两个来源各管一段：东财 101.* 给 COMEX 期货的全周期；新浪给现货日线 + 实时价。
 * 现货没有分钟线接口，所以图上按周期白名单挡掉（见 metalSupportsInterval）。
 */
const SINA_METAL_DAILY = 'https://stock2.finance.sina.com.cn/futures/api/jsonp.php/var%20_data=/GlobalFuturesService.getGlobalFuturesDailyKLine?symbol=';
const SINA_METAL_QUOTE = 'https://hq.sinajs.cn/list=hf_';
export const METAL_INTERVALS = ['1m', '5m', '15m', '30m', '1h', '1d', '1w', '1M'];

const Metal = {
  id: 'metal',
  name: '贵金属',
  quote: 'USD',
  intervals: METAL_INTERVALS,
  isStock: false,

  async klines(symbol, tf, limit = 1000, endTime = null, startTime = null) {
    const m = metalOf(symbol);
    if (!m) throw new Error(`${symbol} 不在贵金属清单里`);
    if (!metalSupportsInterval(symbol, tf)) {
      throw new Error(`${m.name} 只有日线及以上（新浪现货没有分钟线接口）`);
    }
    if (m.src === 'sina') {
      const text = await getText(`${SINA_METAL_DAILY}${m.sina}`);
      let bars = aggregateMetalDaily(parseSinaMetalDaily(text), tf);
      const to = Number.isFinite(endTime) && endTime > 0 ? endTime : Infinity;
      const from = Number.isFinite(startTime) && startTime > 0 ? startTime : -Infinity;
      bars = bars.filter((b) => b.t <= to && b.t >= from);
      return limit > 0 ? bars.slice(-limit) : bars;
    }
    // 东财期货：字段顺序 日期,开,收,高,低,量,额（与 Eastmoney.klines 一致）
    const res = await getJSON(emKlineUrl(m.secid, EM_KLT[tf] || 101, Math.min(limit, 2000), endTime ? emDate(endTime) : null, 0));
    const rows = res && res.data && res.data.klines;
    if (!rows || !rows.length) throw new Error(`${m.name} 暂无 ${tf} 数据`);
    return rows
      .map((line) => {
        const p = line.split(',');
        return { t: emTime(p[0]), o: +p[1], h: +p[3], l: +p[4], c: +p[2], v: +p[5] };
      })
      .filter((b) => b.t && Number.isFinite(b.c) && b.c > 0)
      .sort((a, b) => a.t - b.t);
  },

  wsUrl() { return null; },
  wsInit() { return null; },
  parse() { return null; },

  async tickers(symbols) {
    const rows = [];
    const em = (symbols || []).filter((s) => { const m = metalOf(s); return m && m.src === 'em'; });
    const sina = (symbols || []).filter((s) => { const m = metalOf(s); return m && m.src === 'sina'; });
    if (em.length) {
      const secids = em.map(metalSecidOf).filter(Boolean).join(',');
      const res = await getJSON(`https://push2.eastmoney.com/api/qt/ulist.np/get?secids=${secids}`
        + '&fields=f1,f2,f3,f4,f12,f13,f14&invt=2&fltt=2');
      const diff = (res && res.data && res.data.diff) || [];
      // 东财 f12 回的是品种代码（GC00Y / CL00Y），不是 CL 这种短名：
      // 必须按 secid 的点号后半段建映射，否则 WTI 报价会被整行丢掉
      const back = new Map();
      for (const s of em) {
        const secid = metalSecidOf(s);
        if (secid) back.set(secid.slice(secid.indexOf('.') + 1), s);
      }
      for (const r of diff) {
        const sym = back.get(String(r.f12 || '').toUpperCase());
        if (!sym) continue;
        rows.push({
          symbol: sym,
          price: +r.f2,
          changePct: Number.isFinite(+r.f3) ? +r.f3 : 0,
          volume: Number.isFinite(+r.f6) ? +r.f6 : 0,
          name: String(r.f14 || '') || metalOf(sym).name,
        });
      }
    }
    if (sina.length) {
      // 新浪把两个现货放同一批时，第二个偶尔回 `var hq_str_XAG=""`（变量名少 hf_、值为空）。
      // 这里逐个请求并兼容两种变量名，品种只有 2 个，代价可以忽略。
      // hq.sinajs.cn 的 Referer 由主进程统一补（见 electron/main.cjs）
      for (const sym of sina) {
        const code = metalSinaOf(sym);
        if (!code) continue;
        try {
          const text = await getText(`${SINA_METAL_QUOTE}${code}`);
          const line = String(text || '').split(';')
            .map((x) => x.trim())
            .find((x) => new RegExp(`^var hq_str_(?:hf_)?${code}="`).test(x));
          if (!line) continue;
          const q = parseSinaMetalQuote(line, sym);
          if (q) rows.push({ ...q, name: metalOf(sym).name });
        } catch { /* 单个品种失败不影响其它 */ }
      }
    }
    return rows;
  },

  async symbols() {
    return METALS.map((m) => ({ symbol: m.symbol, base: m.name, quote: m.src === 'sina' ? '外盘/现货' : 'COMEX' }));
  },
};

/* ------------------------------------------------------------------ OKX */

/* 注意 bar 的大小写：分钟用小写 m，小时/日/周用大写 H/D/W —— 写错直接返回空数组 */
const OKX_BAR = {
  '1m': '1m', '5m': '5m', '15m': '15m', '30m': '30m',
  '1h': '1H', '4h': '4H', '1d': '1D', '1w': '1W',
};

/** BTCUSDT → BTC-USDT */
const toInstId = (symbol) => {
  const s = String(symbol || '').toUpperCase();
  for (const q of ['USDT', 'USDC', 'USD', 'BTC', 'ETH']) {
    if (s.endsWith(q) && s.length > q.length) return `${s.slice(0, -q.length)}-${q}`;
  }
  return s;
};

const Okx = {
  id: 'okx',
  name: 'OKX',
  quote: 'USDT',

  /**
   * OKX 的 K 线必须用 `history-candles`，不能用 `candles`：
   *   /market/candles          只保留「最近」一段（1H 只到约 300 根），拉不到老数据
   *   /market/history-candles  能一直往前翻（实测到 2020-09），limit 上限 300
   * 翻页用 `after=<最早那根的秒>` —— 它返回「比 after 更早」的数据，正好接上。
   *
   * 两个坑：
   *   1) 返回是**倒序**（最新在前），不翻成升序的话整条 K 线是反的；
   *   2) limit 超过 300 不会报错，而是**静默截断到 300**，所以自己先夹住。
   */
  async klines(symbol, tf, limit = 300, endTime = null) {
    const size = Math.min(Math.max(1, Math.floor(limit)), 300);
    const bar = OKX_BAR[tf] || '1H';
    let url = `${OKX_REST}/api/v5/market/history-candles?instId=${toInstId(symbol)}`
      + `&bar=${bar}&limit=${size}`;
    if (endTime) {
      // `after` 要的是**毫秒**（传秒会被当成 1970 年，返回空数组——
      // 表现是「翻页翻不动、图上一根都没有」）。这里两种单位都吃。
      const ms = Math.floor(endTime > 1e12 ? endTime : endTime * 1000);
      url += `&after=${ms}`;
    }
    const res = await getJSON(url);
    if (!res || res.code !== '0') throw new Error((res && res.msg) || 'okx error');
    const rows = (res.data || [])
      .map((k) => ({
        t: Math.floor(+k[0] / 1000),
        o: +k[1], h: +k[2], l: +k[3], c: +k[4], v: +k[5],
      }))
      .sort((a, b) => a.t - b.t);
    // OKX 的日线/周线也是 UTC+8 口径（实测日线落在 UTC 16:00、周线落在周六 16:00），
    // 不折成 UTC 的话和币安的数据碰到一起就会「同一天两根」
    return alignUtc8Bars(rows, tf);
  },

  /** 给 klcache 用：清洗磁盘上的旧缓存（可能是 UTC+8 口径存下来的） */
  normalizeBars(bars, tf) { return alignUtc8Bars(bars, tf); },

  wsUrl() { return OKX_WS; },

  wsInit(symbol, tf) {
    return JSON.stringify({
      op: 'subscribe',
      args: [{ channel: `candle${OKX_BAR[tf] || '1H'}`, instId: toInstId(symbol) }],
    });
  },

  parse(msg) {
    let obj;
    try { obj = JSON.parse(msg); } catch { return null; }
    // 订阅回执和错误帧都没有 data，直接丢掉
    if (!obj || !obj.arg || !Array.isArray(obj.data) || !obj.data.length) return null;
    if (!String(obj.arg.channel || '').startsWith('candle')) return null;
    const k = obj.data[0];
    if (!k || !k.length) return null;
    return {
      bar: { t: Math.floor(+k[0] / 1000), o: +k[1], h: +k[2], l: +k[3], c: +k[4], v: +k[5] },
      closed: k[8] === '1',
    };
  },

  async tickers(symbols) {
    const res = await getJSON(`${OKX_REST}/api/v5/market/tickers?instType=SPOT`);
    if (!res || res.code !== '0') throw new Error((res && res.msg) || 'okx error');
    const want = new Map(symbols.map((s) => [toInstId(s), s]));
    return (res.data || [])
      .filter((r) => want.has(r.instId))
      .map((r) => {
        const open = +r.open24h || +r.last;
        return {
          symbol: want.get(r.instId),
          price: +r.last,
          changePct: open ? ((+r.last - open) / open) * 100 : 0,
          volume: +r.volCcy24h || 0,
        };
      });
  },

  async symbols() {
    const res = await getJSON(`${OKX_REST}/api/v5/public/instruments?instType=SPOT`);
    if (!res || res.code !== '0') throw new Error((res && res.msg) || 'okx error');
    return (res.data || [])
      .filter((s) => s.quoteCcy === 'USDT' && s.state === 'live')
      .map((s) => ({ symbol: `${s.baseCcy}USDT`, base: s.baseCcy, quote: 'USDT' }));
  },
};

/* ----------------------------------------------------------------- Gate */

const GATE_QUOTES = ['USDT', 'USDC', 'USD', 'BTC', 'ETH'];

/** BTCUSDT → BTC_USDT（Gate 用下划线分隔，且没有统一后缀规则） */
const toGatePair = (symbol) => {
  const s = String(symbol || '');
  for (const q of GATE_QUOTES) {
    if (s.endsWith(q) && s.length > q.length) return `${s.slice(0, -q.length)}_${q}`;
  }
  return s;
};

/**
 * Gate 现货。
 *
 * 注意 K 线字段顺序和 Binance/OKX **完全不同**：
 *   [t, 计价成交额, 收盘, 最高, 最低, 开盘, 基础币成交量, 是否收线]
 * 照着 [t,o,h,l,c,v] 取会把收盘价当开盘价，所以这里显式按下标映射。
 */
const Gate = {
  id: 'gate',
  name: 'Gate',
  quote: 'USDT',
  supportsStartTime: true,

  async klines(symbol, tf, limit = 1000, endTime = null) {
    const pair = toGatePair(symbol);
    const interval = GATE_INTERVAL[tf] || '1h';
    const qs = new URLSearchParams({
      currency_pair: pair,
      interval,
      limit: String(Math.min(limit, 1000)),
    });
    // Gate 的 to 是「截止到哪一秒（含）」，正好对应 endTime 的语义
    if (endTime) qs.set('to', String(Math.floor(endTime)));
    const rows = await getJSON(`${GATE_REST}/spot/candlesticks?${qs}`);
    return (Array.isArray(rows) ? rows : [])
      .map((k) => ({
        t: +k[0],
        o: +k[5], h: +k[3], l: +k[4], c: +k[2],
        v: +k[6],                 // 基础币成交量，和币安 k[5] 口径一致
      }))
      .filter((b) => Number.isFinite(b.t) && Number.isFinite(b.c))
      .sort((a, b) => a.t - b.t);   // 带 to 翻页时顺序不保证，统一升序
  },

  wsUrl() { return GATE_WS; },

  wsInit(symbol, tf) {
    return JSON.stringify({
      time: Math.floor(Date.now() / 1000),
      channel: 'spot.candlesticks',
      event: 'subscribe',
      payload: [GATE_INTERVAL[tf] || '1h', toGatePair(symbol)],
    });
  },

  parse(msg) {
    let obj;
    try { obj = JSON.parse(msg); } catch { return null; }
    // 订阅确认、pong 之类没有 result 数据，直接丢
    if (!obj || obj.channel !== 'spot.candlesticks' || obj.event !== 'update') return null;
    const r = obj.result;
    if (!r || r.t == null) return null;
    return {
      bar: { t: +r.t, o: +r.o, h: +r.h, l: +r.l, c: +r.c, v: +r.a },
      closed: r.w === true,
    };
  },

  async tickers(symbols) {
    const rows = await getJSON(`${GATE_REST}/spot/tickers`);
    const want = new Map(symbols.map((s) => [toGatePair(s), s]));
    return (Array.isArray(rows) ? rows : [])
      .filter((r) => want.has(r.currency_pair))
      .map((r) => ({
        symbol: want.get(r.currency_pair),
        price: +r.last,
        changePct: +r.change_percentage,
        volume: +r.quote_volume || 0,
      }));
  },

  async symbols() {
    const rows = await getJSON(`${GATE_REST}/spot/currency_pairs`);
    return (Array.isArray(rows) ? rows : [])
      .filter((s) => s.quote === 'USDT' && s.trade_status === 'tradable')
      .map((s) => ({ symbol: `${s.base}USDT`, base: s.base, quote: 'USDT' }));
  },
};

/* ---------------------------------------------------------------- LBank */

/* 国内**唯一**直连可达的交易所（2026-10 实测：`api.lbkex.com` 200 / 0.5s，
 * 而 binance / gate / okx / bybit / kucoin / mexc / bitget / htx / coinex 全 000）。
 * 所以它在断网/被墙时是加密行情的最后一根救命稻草。
 *
 * 这个接口有三个反直觉的地方，踩过才知道：
 *   1) `time` 是**起点**不是终点，`size` 是从起点往后取多少根。
 *      文档把 time 写成「可选」，实测**必填** —— 不传直接 Illegal parameter。
 *   2) `time` 会被**向下对齐到周期边界**。所以取「最近 N 根」时起点要算
 *      `to - (size-1)*step`，写成 `to - size*step` 会整整少一根 ——
 *      最后一根停在**上一个周期**，看起来就是「K 线不更新」。
 *   3) `size` 上限 2000，超了也是 Illegal parameter。
 * 翻页（endTime 游标）同样按上面的起点算。
 */
const LBANK_REST = 'https://api.lbkex.com/v2';

const LBANK_TYPE = {
  '1m': 'minute1', '5m': 'minute5', '15m': 'minute15', '30m': 'minute30',
  '1h': 'hour1', '4h': 'hour4', '1d': 'day1', '1w': 'week1',
};

/** BTCUSDT → btc_usdt（LBank 用小写 + 下划线） */
const toLbankPair = (symbol) => {
  const s = String(symbol || '').toLowerCase();
  for (const q of ['usdt', 'usdc', 'btc', 'eth']) {
    if (s.endsWith(q) && s.length > q.length) return `${s.slice(0, -q.length)}_${q}`;
  }
  return s;
};

const LBANK_STEP = {
  '1m': 60, '5m': 300, '15m': 900, '30m': 1800,
  '1h': 3600, '4h': 14400, '1d': 86400, '1w': 604800,
};

/* 有些亚洲交易所（实测 LBank、**OKX** 都是）的周期边界按 **UTC+8** 切，
 * 跟币安 / Gate（一律 UTC）差 8 小时。实测：
 *   日线  → t 落在 UTC 16:00（= 北京 00:00）
 *   周线  → t 落在 UTC 周六 16:00（= 北京周日 00:00）
 * 1m~4h 因为能整除一天，切出来和 UTC 一致，不用动。
 *
 * 不归一的话，一旦和其他源的数据碰到一起（比如缓存是 binance_* 的 UTC 口径、
 * 又用 LBank 补最新），同一个日历日就会出现**两根 K 线**——两根的 t 差 8 小时，
 * 按 t 去重根本不认为是同一根。周线更明显，差 2 天。
 *
 * 归一后的口径：日线 = UTC 00:00，周线 = 周一 UTC 00:00（币安/行业标准）。
 * **函数是幂等的**：已经对齐的输入原样返回，所以可以放心对旧缓存重跑。
 * 币安 / Gate 本来就是 UTC 口径，不挂这两个函数。
 */
const DAY = 86400;
const WEEK = 604800;
// 1970-01-01 是周四，周一 00:00 距它 -3 天 → t % WEEK === WEEK - 3*DAY
const MONDAY_PHASE = WEEK - 3 * DAY;
// 北京 00:00 在 UTC 里的相位（16:00）
const BEIJING_PHASE = DAY - 8 * 3600;

/** 某个时刻所在周的「周一 UTC 00:00」 */
const mondayUtcOf = (sec) => {
  const dow = (new Date(sec * 1000).getUTCDay() + 6) % 7;   // 0 = 周一
  return Math.floor(sec / DAY) * DAY - dow * DAY;
};

/**
 * 把 UTC+8 口径的时间戳折到 UTC 周期边界（幂等）。
 * @param {number} t  秒
 * @param {string} tf 周期
 */
export function alignUtc8Time(t, tf) {
  if (!Number.isFinite(t) || t <= 0) return t;
  const nowSec = Math.floor(Date.now() / 1000);

  if (tf === '1d') {
    const off = t % DAY;
    if (off === 0) return t;                                  // 已经是 UTC 日线
    // 北京 00:00 → 同一个「北京日」的 UTC 00:00（即 +8h）
    const aligned = off === BEIJING_PHASE
      ? Math.floor(t / DAY) * DAY + DAY
      : Math.floor(t / DAY) * DAY;                            // 异常值兜底
    // 北京比 UTC 早 8 小时：北京时间刚过零点时，「北京今天」对应的 UTC 日还没开始，
    // 直接 +8h 会造出一个未来时间戳。压到 UTC 今天，别让图上多一根「未来」的日线。
    return Math.min(aligned, Math.floor(nowSec / DAY) * DAY);
  }

  if (tf === '1w') {
    const off = t % WEEK;
    if (off === MONDAY_PHASE) return t;                        // 已经是周一 UTC
    // LBank 的周线从「北京周日 00:00」= UTC 周六 16:00 开始，这个时刻已经排到
    // 当前周块的尾部，floor 一下正好落进「下一周的周一」——也就是这条数据内容
    // 真正所属的那一周（币安口径）。实测 2026-10-25（北京周日）→ 2026-10-26（周一）。
    const aligned = Math.floor(t / WEEK) * WEEK + MONDAY_PHASE;
    // 同理别造未来周：北京时间刚过周日零点时那一根会落到下周
    return Math.min(aligned, mondayUtcOf(nowSec));
  }

  // 分钟 / 小时级都能整除一天，两家切法一致；仍做一次对齐防脏数据
  const step = LBANK_STEP[tf] || 0;
  return step ? Math.floor(t / step) * step : t;
}

/**
 * 批量归一 + 撞车去重（clamp 可能把两根压到同一个 t，保留更新的那根）。
 * 给 klcache 清洗旧缓存用：早期版本存的是北京口径，不清洗就会和新数据并排两根。
 */
export function alignUtc8Bars(bars, tf) {
  const m = new Map();
  for (const b of bars || []) {
    if (!b || !Number.isFinite(b.t)) continue;
    const t = alignUtc8Time(b.t, tf);
    m.set(t, t === b.t ? b : { ...b, t });
  }
  return [...m.values()].sort((a, b) => a.t - b.t);
}

const LBank = {
  id: 'lbank',
  name: 'LBank',
  quote: 'USDT',
  supportsStartTime: true,

  async klines(symbol, tf, limit = 1000, endTime = null) {
    const pair = toLbankPair(symbol);
    const type = LBANK_TYPE[tf] || 'hour1';
    const step = LBANK_STEP[tf] || 3600;
    const size = Math.min(Math.max(1, Math.floor(limit)), 2000);
    const to = endTime || Math.floor(Date.now() / 1000);
    // 起点要退 size-1 根（不是 size 根）：time 会被向下对齐到周期边界，
    // 退 size 根的话最后一根正好落在「上一个周期」，图上就永远看不到最新那根。
    const from = Math.floor(to - (size - 1) * step);

    const j = await getJSON(`${LBANK_REST}/kline.do?symbol=${pair}&type=${type}&size=${size}&time=${from}`);
    if (!j || j.result !== 'true') throw new Error((j && j.msg) || 'lbank error');
    // 行格式：[时间戳(秒), 开, 高, 低, 收, 量]
    const rows = (j.data || [])
      .map((r) => ({ t: +r[0], o: +r[1], h: +r[2], l: +r[3], c: +r[4], v: +r[5] }))
      .filter((b) => b.t && Number.isFinite(b.c))
      .sort((a, b) => a.t - b.t);
    // 日线/周线的时间戳是北京口径，必须折成 UTC 才能和其他源（以及旧缓存）对齐
    return alignUtc8Bars(rows, tf);
  },

  /** 给 klcache 用：清洗磁盘上的旧缓存（早期版本存的是北京口径） */
  normalizeBars(bars, tf) { return alignUtc8Bars(bars, tf); },

  // LBank 的 WS 在 www.lbkex.net（境外域名），国内不通；走轮询兜底
  wsUrl() { return null; },
  wsInit() { return null; },
  parse() { return null; },

  /** LBank 只支持单只查询，自选表一次也就十来个，分小批并发 */
  async tickers(symbols) {
    const out = [];
    const BATCH = 4;
    for (let i = 0; i < symbols.length; i += BATCH) {
      const chunk = symbols.slice(i, i + BATCH);
      const got = await Promise.all(chunk.map(async (s) => {
        try {
          const j = await getJSON(`${LBANK_REST}/ticker.do?symbol=${toLbankPair(s)}`);
          const row = j && j.data && j.data[0];
          const t = row && row.ticker;
          if (!t || !Number.isFinite(+t.latest)) return null;
          return { symbol: s, price: +t.latest, changePct: +t.change || 0, volume: +t.turnover || 0 };
        } catch { return null; }
      }));
      for (const g of got) if (g) out.push(g);
    }
    return out;
  },

  async symbols() {
    const j = await getJSON(`${LBANK_REST}/currencyPairs.do`);
    return (j && j.data ? j.data : [])
      .filter((s) => typeof s === 'string' && s.endsWith('_usdt'))
      .map((s) => {
        const base = s.slice(0, -5).toUpperCase();
        return { symbol: `${base}USDT`, base, quote: 'USDT' };
      });
  },
};

/* --------------------------------------------------- 东方财富（股票） */

/* 一个源同时覆盖 A股 / 港股 / 美股：
 *   内部代码用 `<code>.<EX>`，EX ∈ SH / SZ / BJ / HK / US
 *   东财的 secid 是 `<市场号>.<code>`，1=沪 0=深北 105/106/107=美股 116=港股
 * 美股市场号不固定（NASDAQ/NYSE/AMEX），先用搜索接口精确解析，失败再逐个探测。
 */

const EM_MARKET = { SH: 1, SZ: 0, BJ: 0, HK: 116 };
const EM_EX = { 1: 'SH', 0: 'SZ', 105: 'US', 106: 'US', 107: 'US', 116: 'HK', 100: 'IDX' };
// 东财市场号 → 交易所。105/106/107 都是美股，但必须能区分纳斯达克 / 纽交所 / 美交所，
// 否则用户搜「纳斯达克」只能看到一堆代码，不知道哪只是哪个板
const EM_MK_EXCHANGE = {
  1: 'SSE', 0: 'SZSE', 105: 'NASDAQ', 106: 'NYSE', 107: 'AMEX', 116: 'HKEX', 100: 'INDEX',
};
export const EXCHANGE_LABEL = {
  SSE: '上交所', SZSE: '深交所', BJSE: '北交所', HKEX: '港交所',
  NASDAQ: '纳斯达克', NYSE: '纽交所', AMEX: '美交所', INDEX: '指数', US: '美股',
  FOREX: '外汇',
};

/* 指数别名的本地兜底。
 *
 * 东财的代码和社区 / TradingView 的写法并不一致：美元指数在东财是 100.UDI，
 * 而联想接口把 DXY 当成「大西洋」的拼音（1.600558），搜 DXY 只能得到一只 A 股，
 * 搜「美元指数」才有结果。这类词在本地直接补一条 100.* 的指数命中，
 * 点开后仍由 Eastmoney.resolve 解析出真实的 secid，取数链路不变。
 */
const IDX_ALIAS = [
  { code: 'UDI', name: '美元指数', keys: ['DXY', 'USDX', '美元指数'] },
];

const aliasNorm = (s) => String(s || '').trim().toUpperCase().replace(/[\s/\-_.]/g, '');

/** 别名命中 → 与 search() 同形的行（空查询不返回，避免污染默认列表） */
function indexAliasRows(q) {
  const norm = aliasNorm(q);
  if (!norm) return [];
  const out = [];
  for (const a of IDX_ALIAS) {
    // 前缀命中只对 3 个字符以上的输入生效：搜「DX」不该把美元指数顶到最前
    const hit = a.keys.some((k) => {
      const kk = aliasNorm(k);
      return kk === norm || (norm.length >= 3 && kk.startsWith(norm));
    });
    if (hit) {
      out.push({
        symbol: `${a.code}.IDX`, code: a.code, base: a.name,
        quote: EXCHANGE_LABEL.INDEX, secid: `100.${a.code}`,
      });
    }
  }
  return out;
}
const EM_KLT = {
  '1m': 1, '5m': 5, '15m': 15, '30m': 30, '1h': 60, '1d': 101, '1w': 102, '1M': 103,
};
const EM_SECID_KEY = 'tl.em.secid.v1';

function emCache() {
  try { return JSON.parse(localStorage.getItem(EM_SECID_KEY) || '{}'); } catch { return {}; }
}
function emRemember(symbol, secid) {
  try {
    const c = emCache();
    c[symbol] = secid;
    localStorage.setItem(EM_SECID_KEY, JSON.stringify(c));
  } catch { /* 配额满就忽略，下次重新解析 */ }
}

function splitStockSymbol(symbol) {
  const s = String(symbol || '');
  const i = s.lastIndexOf('.');
  if (i < 0) return { code: s, ex: '' };
  return { code: s.slice(0, i), ex: s.slice(i + 1).toUpperCase() };
}

/** 标的是哪个交易所：优先用已解析的 secid 市场号，没解析过就按后缀兜底 */
export function exchangeOf(symbol) {
  // 外汇走独立的 .FX 后缀，不写进股票的 secid 缓存，别让 Eastmoney.resolve 认领它
  if (isForexSymbol(symbol)) return 'FOREX';
  const secid = emCache()[symbol];
  if (secid) {
    const mk = Number(String(secid).split('.')[0]);
    if (EM_MK_EXCHANGE[mk]) return EM_MK_EXCHANGE[mk];
  }
  const { ex } = splitStockSymbol(symbol);
  return { SH: 'SSE', SZ: 'SZSE', BJ: 'BJSE', HK: 'HKEX', IDX: 'INDEX', US: 'US' }[ex] || '';
}

/** 交易所的中文名，图例 / 搜索列表直接显示 */
export function exchangeLabel(symbol) {
  const ex = exchangeOf(symbol);
  return EXCHANGE_LABEL[ex] || '';
}

/* ------------------------------------------------------- 交易时段（休市判定）

 * 股票有休市：A股 15:00 收盘后到次日 09:30 之间有 18 小时没有新 K 线。
 * 如果拿「距今超过 3 个周期」当「数据落后」，那么每个交易日收盘后所有分钟图
 * 都会被标成「缓存」，用户看到的就是「股票/指数除日线外都拿不到最新数据」。
 * 这里按交易所的本地时段算：两段之间**真的开过盘**，才算落后。

 * 时段用「本地 00:00 起的分钟数」表示，[开, 收] 闭区间。
 */
const EX_SESSIONS = {
  SSE: { tz: 'Asia/Shanghai', spans: [[570, 690], [780, 900]] },   // 09:30-11:30 / 13:00-15:00
  SZSE: { tz: 'Asia/Shanghai', spans: [[570, 690], [780, 900]] },
  BJSE: { tz: 'Asia/Shanghai', spans: [[570, 690], [780, 900]] },
  HKEX: { tz: 'Asia/Shanghai', spans: [[570, 720], [780, 960]] },  // 09:30-12:00 / 13:00-16:00
  NASDAQ: { tz: 'America/New_York', spans: [[570, 960]] },         // 09:30-16:00 ET
  NYSE: { tz: 'America/New_York', spans: [[570, 960]] },
  AMEX: { tz: 'America/New_York', spans: [[570, 960]] },
  TSE: { tz: 'Asia/Tokyo', spans: [[540, 690], [750, 900]] },      // 09:00-11:30 / 12:30-15:00
  XETRA: { tz: 'Europe/Berlin', spans: [[540, 1050]] },            // 09:00-17:30
  // 外汇是周一至周五 24 小时连续交易（北京时间周六凌晨收周线）。
  // sessionsBetween 会跳过周六/周日，所以周末不会被误判成「数据落后」。
  FOREX: { tz: 'Asia/Shanghai', spans: [[0, 1440]] },
};

/** 全球指数都挂在东财 100.xxx 下，exchangeOf 只能给出 INDEX，按代码再分一次 */
const INDEX_SESSION_EX = {
  '000001': 'SSE', '000688': 'SSE', '399001': 'SZSE', '399006': 'SZSE',
  HSI: 'HKEX', NDX: 'NASDAQ', DJIA: 'NYSE', SPX: 'NYSE', N225: 'TSE', GDAXI: 'XETRA',
};

/** 该标的按哪个市场的时段休市；识别不了返回 null（按连续市场处理） */
export function sessionExchangeOf(symbol) {
  const ex = exchangeOf(symbol);
  if (ex && ex !== 'INDEX') return ex;
  const { code, ex: suffix } = splitStockSymbol(symbol);
  if (suffix === 'IDX') return INDEX_SESSION_EX[String(code).toUpperCase()] || null;
  return ex || null;
}

const tzFormatters = new Map();
function tzParts(sec, tz) {
  let f = tzFormatters.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-CA', {
      timeZone: tz, hour12: false,
      year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit',
    });
    tzFormatters.set(tz, f);
  }
  const p = {};
  for (const part of f.formatToParts(new Date(sec * 1000))) p[part.type] = part.value;
  return { y: +p.year, m: +p.month, d: +p.day, h: +p.hour % 24, min: +p.minute, s: +p.second };
}

/** 该时刻的本地时区偏移（秒，含夏令时）；本地 = UTC + offset */
function tzOffsetSec(sec, tz) {
  const p = tzParts(sec, tz);
  return Date.UTC(p.y, p.m - 1, p.d, p.h, p.min, p.s) / 1000 - sec;
}

/** 本地 00:00 对应的 UTC 秒（迭代两次，跨夏令时也稳） */
function localMidnightUtc(y, m, d, tz) {
  const wall = Date.UTC(y, m - 1, d, 0, 0, 0) / 1000;
  let guess = wall;
  for (let i = 0; i < 2; i += 1) guess = wall - tzOffsetSec(guess, tz);
  return guess;
}

/**
 * 该市场一天的开市时长（秒）；市场未知返回 0。
 * 给「最近 N 根要往前取多久」折算用：A股一天只开 4 小时。
 */
export function sessionDaySec(ex) {
  const cfg = EX_SESSIONS[ex];
  if (!cfg) return 0;
  return cfg.spans.reduce((n, [a, b]) => n + (b - a) * 60, 0);
}

/**
 * (fromT, toT] 区间内该市场的开市时长（秒）。
 * 用于区分「真的没更新」和「纯粹在休市」：
 *   · 收盘到次日开盘 → 0（数据已是最新）
 *   · 昨天收盘到今天 11:00 → 5400（中间开过盘，说明确实没补上）
 * 市场未知返回 null。
 *
 * 只按周一至周五判断，不含节假日：节假日期间会高估「开过盘」，
 * 结果是状态多显示「缓存」——只影响文案，不影响数据。
 */
export function sessionsBetween(fromT, toT, ex) {
  const cfg = EX_SESSIONS[ex];
  if (!cfg) return null;
  if (!(toT > fromT)) return 0;
  const days = new Set();
  // 6 小时一步扫一遍，保证区间涉及的每个本地日期都被收录（夏令时也能覆盖）
  for (let s = fromT - 86400; s <= toT + 2 * 86400; s += 6 * 3600) {
    const p = tzParts(s, cfg.tz);
    days.add(`${p.y}-${p.m}-${p.d}`);
  }
  let sec = 0;
  for (const key of days) {
    const [y, m, d] = key.split('-').map(Number);
    if ([0, 6].includes(new Date(Date.UTC(y, m - 1, d)).getUTCDay())) continue;
    const midnight = localMidnightUtc(y, m, d, cfg.tz);
    for (const [a, b] of cfg.spans) {
      const lo = Math.max(midnight + a * 60, fromT);
      const hi = Math.min(midnight + b * 60, toT);
      if (hi > lo) sec += hi - lo;
    }
  }
  return sec;
}

/** 美股后缀 exchangeOf 给的是 'US'，时段表里只有 NASDAQ/NYSE/AMEX，补个别名 */
const SESSION_ALIAS = { US: 'NYSE' };

/** 分钟线落在交易时段外的容忍范围（分钟）：各源收盘时点不一致
 *  （港股 16:00 / 同花顺 16:10、美股 16:00 / 15:59），两侧都要留够。 */
const OFF_SESSION_TOL_MIN = 90;

/**
 * 这根**分钟线**是不是落在非交易时段（周末 / 午休 / 盘外）。
 *
 * 为什么需要它：上游偶尔会吐出「幽灵交易日」的分钟线 —— 2026-07-04、09-26
 * 这些**周六**各冒出一整套 6 根 1h K 线，价格还比当时高 40%（同一天的数据被
 * 写成了别的年份）。这种行一旦进了缓存，因为合并只增不删，会永久留在图上：
 * 表现为价格轴被拉到 700、中间悬着几簇孤零零的蜡烛。
 *
 * 判定口径与 sessionsBetween 一致（只看周一至周五，不含节假日日历）：
 *   · 日线及以上不检查 —— 它们的 t 是「北京 00:00」落桶，换算到交易所时区
 *     会落到前一天，属于正常口径，按本地时间判会误杀；
 *   · 外汇不检查 —— 24x5，北京时间周六凌晨还开着，跨日期判断会误伤；
 *   · 认不出市场的标的不检查（宁可放过，不可错杀）。
 */
/** 每个「时区 + UTC 日」的偏移缓存：分钟线判断要逐根算，走 Intl 会慢一个数量级
 *  （2500 根 ≈ 15ms）。夏令时切换在周日凌晨，那时市场都不开，按日取整偏移是安全的。 */
const tzDayOffset = new Map();
function tzOffsetOfDay(tSec, tz) {
  const key = `${tz}:${Math.floor(tSec / 86400)}`;
  let off = tzDayOffset.get(key);
  if (off === undefined) {
    off = tzOffsetSec(tSec, tz);
    if (tzDayOffset.size > 8192) tzDayOffset.clear();
    tzDayOffset.set(key, off);
  }
  return off;
}

/** 标的 → 交易时段配置。逐个 K 线调用时不能每次都去解 localStorage 的 secid 缓存
 *  （exchangeOf 内部要 JSON.parse 一次），这里按标的记一份。 */
const sessionCfgCache = new Map();
function sessionCfgOf(symbol) {
  let hit = sessionCfgCache.get(symbol);
  if (hit !== undefined) return hit;
  const ex = sessionExchangeOf(symbol);
  const cfg = (!ex || ex === 'FOREX') ? null
    : (EX_SESSIONS[ex] || EX_SESSIONS[SESSION_ALIAS[ex]] || null);
  hit = cfg && cfg.spans && cfg.spans.length ? cfg : null;
  if (sessionCfgCache.size > 512) sessionCfgCache.clear();
  sessionCfgCache.set(symbol, hit);
  return hit;
}

export function isOffSessionBar(symbol, interval, tSec) {
  if (!isStockSymbol(symbol)) return false;                    // 加密 / 贵金属不管
  if ((INTERVAL_SEC[interval] || 0) >= 86400) return false;    // 日线及以上不管
  const cfg = sessionCfgOf(symbol);
  if (!cfg) return false;                                      // 外汇 / 认不出的市场放过
  const local = tSec + tzOffsetOfDay(tSec, cfg.tz);
  const wd = ((Math.floor(local / 86400) + 4) % 7 + 7) % 7;    // 1970-01-01 是周四
  if (wd === 0 || wd === 6) return true;                       // 周末无交易
  const minute = Math.floor(((local % 86400) + 86400) % 86400 / 60);
  for (const [a, b] of cfg.spans) {
    if (minute >= a - OFF_SESSION_TOL_MIN && minute <= b + OFF_SESSION_TOL_MIN) return false;
  }
  return true;                                                 // 午休 / 盘外
}

/** 下一个交易日（跳过周六、周日）第一段开盘的 UTC 秒 */
function nextTradingOpen(y, m, d, cfg) {
  const dt = new Date(Date.UTC(y, m - 1, d));
  for (let k = 0; k < 7; k += 1) {
    const wd = dt.getUTCDay();
    if (wd !== 0 && wd !== 6) break;
    dt.setUTCDate(dt.getUTCDate() + 1);
  }
  return localMidnightUtc(
    dt.getUTCFullYear(), dt.getUTCMonth() + 1, dt.getUTCDate(), cfg.tz,
  ) + cfg.spans[0][0] * 60;
}

/**
 * 未来一根 K 线的**起点时刻**。时间轴右侧留白没有 K 线，靠它推算日期。
 *
 * - 连续市场（加密、认不出时段的标的）：固定步长；1M / 1Q 按日历月推进。
 * - 有交易时段的市场：收盘后跳到次一交易日开盘、午休跳到下午开盘、周六周日跳过；
 *   日线及以上按北京日期桶跳过周末（与各市场日线落桶口径一致）。
 * - 只按周一至周五判断，不含节假日：项目没有节假日日历，与 sessionsBetween 同口径。
 *
 * @returns {number} UTC 秒
 */
export function nextSessionTime(t, interval, symbol) {
  const step = INTERVAL_SEC[interval] || 3600;
  const ex = sessionExchangeOf(symbol);
  const cfg = EX_SESSIONS[ex] || EX_SESSIONS[SESSION_ALIAS[ex]] || null;
  const calendar = (v) => {
    const d = new Date(v * 1000);
    d.setMonth(d.getMonth() + (interval === '1Q' ? 3 : 1));
    return Math.floor(d.getTime() / 1000);
  };
  if (!cfg) return (interval === '1M' || interval === '1Q') ? calendar(t) : t + step;

  // 日线及以上：按日历桶往后推，落在周末就顺延到周一
  if (step >= 86400) {
    if (interval === '1M' || interval === '1Q') return calendar(t);
    let next = t + step;
    for (let k = 0; k < 3; k += 1) {
      const p = tzParts(next, 'Asia/Shanghai');
      const wd = new Date(Date.UTC(p.y, p.m - 1, p.d)).getUTCDay();
      if (wd !== 0 && wd !== 6) break;
      next += 86400 * (wd === 6 ? 2 : 1);
    }
    return next;
  }

  // 分钟线：候选 t+step 若在盘前 / 午休 / 收盘后 / 周末，跳到对应的开盘时刻
  const cand = t + step;
  const p = tzParts(cand, cfg.tz);
  const wd = new Date(Date.UTC(p.y, p.m - 1, p.d)).getUTCDay();
  if (wd === 0 || wd === 6) return nextTradingOpen(p.y, p.m, p.d, cfg);
  const minute = p.h * 60 + p.min + p.s / 60;
  const midnight = localMidnightUtc(p.y, p.m, p.d, cfg.tz);
  for (const [a, b] of cfg.spans) {
    if (minute >= a && minute < b) return cand;
    if (minute < a) return midnight + a * 60;
  }
  return nextTradingOpen(p.y, p.m, p.d + 1, cfg);
}

/**
 * 最后一根 K 线是不是「已经是最新的」的反面 —— 即状态该不该标「缓存」。
 * 日线及以上沿用「落后 3 根」；分钟线要看期间有没有开过盘。
 */
export function isStaleQuote(symbol, interval, lastT, nowSec = Date.now() / 1000) {
  const step = INTERVAL_SEC[interval] || 3600;
  if (!lastT) return true;
  const gap = nowSec - lastT;
  if (gap <= step * 3) return false;
  if (step >= 86400) return gap > step * 3;
  const ex = sessionExchangeOf(symbol);
  // 连续交易（加密）或认不出的市场：沿用「落后 3 根」的原口径
  if (!ex) return gap > step * 3;
  return sessionsBetween(lastT, nowSec, ex) > step * 3;
}

/* 四个股票市场：默认自选 + 搜索框为空时的候选，两边共用一份，避免不一致 */
export const STOCK_MARKETS = {
  cn: {
    label: 'A股',
    watch: [
      ['600519.SH', '贵州茅台'], ['000001.SZ', '平安银行'], ['300750.SZ', '宁德时代'],
      ['601318.SH', '中国平安'], ['600036.SH', '招商银行'], ['000858.SZ', '五粮液'],
      ['002594.SZ', '比亚迪'], ['688981.SH', '中芯国际'],
    ],
  },
  hk: {
    label: '港股',
    watch: [
      ['00700.HK', '腾讯控股'], ['09988.HK', '阿里巴巴-W'], ['03690.HK', '美团-W'],
      ['01810.HK', '小米集团-W'], ['00941.HK', '中国移动'], ['01299.HK', '友邦保险'],
      ['00388.HK', '香港交易所'], ['09618.HK', '京东集团-SW'],
    ],
  },
  us: {
    label: '美股',
    watch: [
      ['AAPL.US', '苹果'], ['MSFT.US', '微软'], ['NVDA.US', '英伟达'],
      ['AMZN.US', '亚马逊'], ['GOOGL.US', '谷歌-A'], ['META.US', 'Meta'],
      ['TSLA.US', '特斯拉'], ['AVGO.US', '博通'], ['QQQ.US', '纳指100ETF'], ['SPY.US', '标普500ETF'],
    ],
  },
  idx: {
    label: '指数',
    watch: [
      ['000001.SH', '上证指数'], ['399001.SZ', '深证成指'], ['399006.SZ', '创业板指'],
      ['000688.SH', '科创50'], ['HSI.IDX', '恒生指数'], ['NDX.IDX', '纳斯达克'],
      ['DJIA.IDX', '道琼斯'], ['SPX.IDX', '标普500'], ['N225.IDX', '日经225'],
      ['GDAXI.IDX', '德国DAX30'],
    ],
  },
  fx: {
    label: '外汇',
    watch: FOREX_DEFAULT_WATCH.map((s) => [s, fxNameOf(fxCodeOf(s))]),
  },
};

/** 东财返回的是北京时间（日线只有日期），统一换成 UTC 秒 */
function emTime(str) {
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2}))?/.exec(String(str));
  if (!m) return null;
  const sec = Date.UTC(+m[1], +m[2] - 1, +m[3], +(m[4] || 0) - 8, +(m[5] || 0));
  return Math.floor(sec / 1000);
}

/** UTC 秒 → 北京日期 yyyymmdd（东财 end 参数格式） */
function emDate(sec) {
  const d = new Date((sec + 8 * 3600) * 1000);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}`;
}

function emKlineUrl(secid, klt, limit, end, fqt = 1) {
  return 'https://push2his.eastmoney.com/api/qt/stock/kline/get'
    + `?secid=${secid}`
    + '&fields1=f1,f2,f3,f4,f5,f6'
    + '&fields2=f51,f52,f53,f54,f55,f56,f57'
    + `&klt=${klt}&fqt=${fqt}&end=${end || '20500101'}&lmt=${limit}`;
}

/* 周线 / 月线的复权必须自己算。

 * 东财的 fqt=1（前复权）对早期数据是**按减法**处理的，价格会被扣成负数：
 *   AAPL 月线 507 根里 314 根 ≤ 0，最早的 1984-09-28 是 -10.485；
 *   600519 周线 1271 根里 745 根 ≤ 0，2001-08-31 是 -312.68；
 *   上证指数、NDX 这类没有分红的指数则全为正（所以以前没被发现）。
 * 负价画不出来，用户看到的就是「2000 年之前没有 K 线」。
 * 而 fqt=0（不复权）是全正的、价格也对得上原始行情。

 * 复权因子不能靠周/月线的价格比去猜 —— 一根月线里混了整月的涨跌，
 * AAPL 2020-08 那次 4:1 拆股算出来是 1/3.29，误差 20%，直接漏判。
 * 所以拿**日线**（一天一根，拆股就是精确的 1/N）扫出拆股事件，再作用到周/月线上。
 * 分红除息造成的 1~3% 小跳空不处理：比负价好得多，也不会把几十年的曲线拉变形。
 */
function isIndexSecid(secid) {
  return /^(100|1A|399)/.test(String(secid || ''));
}

/** 全量日线缓存（fqt=0 + 已按拆股前复权）。拆股事件和周/月线聚合都以它为基准。
 *  为什么周/月线不直接取东财的：拆股常常落在周期中间（AAPL 2020-08-31），
 *  东财那根月线的 open/high 还是拆股前的旧价、close 已经是拆股后的新价，
 *  拼成一根就会出现「500 多美元的最高价」这种苹果从来没有过的 K 线。
 *  用日线聚合，每个月的 OHLC 天然是同一套口径。 */
const emDailyCache = new Map();
const EM_DAILY_TTL = 24 * 3600 * 1000;
// 全量历史一天拉一次就够（12 页 × 2000 根，频繁拉会被东财限流），
// 但「最新一根」必须单独刷：美股 05:00（北京）收盘，缓存若是前一天建的，
// 固定 24h TTL 会让新收盘那一根到第二天才出现 —— 用户看到的就是「QQQ 少一根日线」。
const EM_DAILY_TAIL_TTL = 5 * 60 * 1000;
const EM_DAILY_TAIL_LIMIT = 8;

/** 扫拆股：日线粒度下拆股当天就是精确的 1/N */
function scanSplits(bars) {
  const events = [];
  for (let i = 1; i < bars.length; i += 1) {
    const prev = bars[i - 1].c;
    const r = bars[i].c / prev;
    if (!(r > 0 && r < 0.55)) continue;
    const shares = Math.round(1 / r);
    if (shares < 2 || shares > 20) continue;
    if (Math.abs(1 / r - shares) > shares * 0.08) continue;
    // 还要看**跳空**：拆股是除权日开盘直接按新价挂出（open ≈ 前收/N）。
    // 容差按实测放宽到 8% —— 腾讯 2014-05-15 的 1 拆 5 当天高开 7%，卡 3% 会把真拆股漏掉；
    // 代价是 AAPL 2000-09-29 那种单日 -52% 的财报暴跌会被误判成一次拆股，
    // 早期价格整体缩小一倍（曲线形状、涨跌幅、均线都不受影响，只有绝对价会偏）。
    const gap = prev > 0 ? bars[i].o / prev : 0;
    if (!(gap > 0) || Math.abs(1 / gap - shares) > shares * 0.08) continue;
    events.push({ t: bars[i].t, shares });
  }
  return events;
}

/** 东财日线行 → bars（日期,开,收,高,低,量；fqt=0 原样） */
function parseEmDailyRows(rows) {
  return (rows || [])
    .map((line) => {
      const p = String(line).split(',');
      return { t: emTime(p[0]), o: +p[1], h: +p[3], l: +p[4], c: +p[2], v: +p[5] };
    })
    .filter((b) => b.t && b.c > 0 && Number.isFinite(b.c))
    .sort((a, b) => a.t - b.t);
}

/** 拉全量日线（分页）→ 扫拆股 → 前复权，结果缓存一天；末尾一根每 5 分钟轻刷新 */
async function emDailyFull(secid) {
  const now = Date.now();
  const hit = emDailyCache.get(secid);
  if (hit && now - hit.at < EM_DAILY_TTL) {
    if (now - (hit.tailAt || 0) >= EM_DAILY_TAIL_TTL) {
      // 先写时间戳：失败时也别每次切图都重试，把东财 kline 路径打限流
      hit.tailAt = now;
      try {
        const res = await getJSON(emKlineUrl(secid, 101, EM_DAILY_TAIL_LIMIT, null, 0));
        const fresh = parseEmDailyRows(res && res.data && res.data.klines);
        if (fresh.length) {
          const byT = new Map(hit.bars.map((b) => [b.t, b]));
          let added = 0;
          for (const b of fresh) {
            if (byT.has(b.t)) continue;   // 重叠的旧根已做过拆股前复权，别用原价覆盖
            byT.set(b.t, b);
            added += 1;
          }
          if (added) hit.bars = [...byT.values()].sort((a, b) => a.t - b.t);
          // 新根都在序列末尾（拆股之后），无需重算 applySplitEvents
        }
      } catch { /* 尾根刷新失败就继续用缓存，不把图弄空 */ }
    }
    return hit;
  }
  const pages = [];
  let end = null;
  for (let page = 0; page < 12; page += 1) {
    const res = await getJSON(emKlineUrl(secid, 101, 2000, end, 0));
    const rows = res && res.data && res.data.klines;
    if (!rows || !rows.length) break;
    const chunk = parseEmDailyRows(rows);
    if (chunk.length) pages.unshift(chunk);
    const oldest = chunk.length ? chunk[0].t : 0;
    if (!oldest) break;
    const nextEnd = emDate(oldest - 1);
    if (nextEnd === end) break;
    end = nextEnd;
  }
  const seen = new Set();
  const bars = [];
  for (const chunk of pages) {
    for (const b of chunk) {
      if (seen.has(b.t)) continue;
      seen.add(b.t);
      bars.push(b);
    }
  }
  bars.sort((a, b) => a.t - b.t);
  const events = isIndexSecid(secid) ? [] : scanSplits(bars);
  if (events.length) applySplitEvents(bars, events);
  const out = { at: Date.now(), tailAt: Date.now(), bars, events };
  emDailyCache.set(secid, out);
  return out;
}

/** 把拆股事件作用到 K 线上（前复权：拆股之前的价格 ÷ N） */
function applySplitEvents(bars, events) {
  if (!bars || !bars.length || !events || !events.length) return bars;
  let f = 1;
  let j = events.length - 1;
  for (let i = bars.length - 1; i >= 0; i -= 1) {
    while (j >= 0 && events[j].t > bars[i].t) {
      f /= events[j].shares;
      j -= 1;
    }
    if (f === 1) continue;
    bars[i].o *= f; bars[i].h *= f; bars[i].l *= f; bars[i].c *= f;
    if (f < 1e-9) break;   // 异常兜底，别连乘到下溢
  }
  return bars;
}

/** 日线 → 周线 / 月线。按北京日期分桶（东财日线时间戳已经落在北京 00:00），
 *  t 取桶内最后一个交易日，与东财周/月线的口径一致。 */
function aggregateBars(daily, period) {
  const monthly = period === '1M';
  const out = [];
  let cur = null;
  let key = '';
  for (const b of daily) {
    const d = new Date((b.t + 8 * 3600) * 1000);
    let k;
    if (monthly) {
      k = `${d.getUTCFullYear()}-${d.getUTCMonth()}`;
    } else {
      const back = (d.getUTCDay() + 6) % 7;                 // 距本周一
      const m = new Date(d.getTime() - back * 86400000);
      k = `${m.getUTCFullYear()}-${m.getUTCMonth()}-${m.getUTCDate()}`;
    }
    if (!cur || k !== key) {
      if (cur) out.push(cur);
      cur = { t: b.t, o: b.o, h: b.h, l: b.l, c: b.c, v: b.v };
      key = k;
    } else {
      cur.h = Math.max(cur.h, b.h);
      cur.l = Math.min(cur.l, b.l);
      cur.c = b.c;
      cur.v += b.v;
      cur.t = b.t;
    }
  }
  if (cur) out.push(cur);
  return out;
}
/** 测试用 */
export const _aggregateBars = aggregateBars;
/** 测试用 */
export const _applySplitEvents = applySplitEvents;
/** 测试用：清掉全量日线 / 拆股 / 宽周期的内存缓存（单测之间要隔离） */
export function _resetEmCache() {
  emDailyCache.clear();
  emAdjCache.clear();
}


/** 周/月线的复权全量缓存：翻页时别反复拉同一份全历史 */
const emAdjCache = new Map();
const EM_ADJ_TTL = 5 * 60 * 1000;

async function emAdjustedWide(secid, klt) {
  const key = `${secid}:${klt}`;
  const hit = emAdjCache.get(key);
  if (hit && Date.now() - hit.at < EM_ADJ_TTL) return hit.bars;
  const daily = await emDailyFull(secid);
  if (!daily.bars.length) return [];
  const bars = aggregateBars(daily.bars, klt === 103 ? '1M' : 'W');
  emAdjCache.set(key, { at: Date.now(), bars });
  return bars;
}

/* 1 分钟线单独走分时接口（trends2）。

 * 东财的 kline 接口 klt=1 已经下线：rc=0、dktotal 正常，但 klines 恒为空数组，
 * 所以「股票/指数除日线外取不到最新数据」的头号原因就是它 —— 1m 图上连一根都没有。
 * trends2 是同主机的分时接口，最多给最近 5 个交易日的 1 分钟数据，足够首屏窗口。

 * 两个坑：
 *   · fields2 的「开」字段恒为 0（分时本来没有 OHLC），要用上一根收盘补；
 *   · 盘前会多出一根**未来时间**的占位（如 09:30，量为 0），
 *     直接画上去会在图上多出今天的假 K 线，必须按当前时间过滤。
 */
const EM_TRENDS_DAYS = 5;

function emTrendsUrl(secid, ndays) {
  return 'https://push2his.eastmoney.com/api/qt/stock/trends2/get'
    + `?secid=${secid}`
    + '&fields1=f1,f2,f3,f4,f5,f6,f7,f8'
    + '&fields2=f51,f52,f53,f54,f55,f56,f57,f58'
    + `&ndays=${ndays}&iscr=0`;
}

async function emTrends1m(secid, limit, endTime) {
  const now = Math.floor(Date.now() / 1000);
  // 超出 5 天覆盖范围就别请求了：trends2 不认识游标，翻页会原地打转
  if (endTime && now - endTime > (EM_TRENDS_DAYS - 1) * 86400) return [];

  const pull = async (ndays) => {
    const res = await getJSON(emTrendsUrl(secid, ndays));
    const rows = res && res.data && res.data.trends;
    if (!rows || !rows.length) return [];
    const out = [];
    let prev = null;
    for (const line of rows) {
      const p = String(line).split(',');
      const t = emTime(p[0]);
      const c = +p[2];
      if (!t || !Number.isFinite(c)) continue;
      // 未来时间的占位（盘前那根 09:30）不是已经发生的成交
      if (t > now + 60) continue;
      const o = prev != null ? prev : c;
      out.push({ t, o, h: +p[3] || c, l: +p[4] || c, c, v: +p[5] || 0 });
      prev = c;
    }
    return out.sort((a, b) => a.t - b.t);
  };

  // ndays 按需取：轮询只要最后几根，没必要每次拉满 5 天（近 2000 行）。
  // 但 ndays=1 在盘前/周一早上只返回一根未来占位（当天还没成交），过滤后是空的，
  // 所以至少从 2 天起；仍为空再拉满 5 天兜住周末与长假。
  const ndays = limit <= 480 ? 2 : EM_TRENDS_DAYS;
  let out = await pull(ndays);
  if (!out.length && ndays < EM_TRENDS_DAYS) out = await pull(EM_TRENDS_DAYS);
  return out;
}

/* ------------------------------------------------ 同花顺（分钟线长历史）

 * 东财的分钟 K 线只保留最近约 32 个交易日（起点会滑动，2026-11-05 实测是 9/15），
 * 再往前的分时历史在境内只有同花顺给得出：
 *   5m ≈ 10 个月、30m / 60m ≈ 3 年。
 * 而且是**前复权**——实测 600519 在 2026-01-07 的首根开盘价 1404.86 与东财 fqt=1
 * 完全一致（fqt=0 是 1432.88），所以可以和东财的数据直接拼，不会出现价格断层。

 * 代价：all.js 是缓存文件，盘中最多落后到上一个休市点（13:00 实测仍停在 11:30），
 * 所以它只负责「更早的历史」，最新几根依旧走东财。

 * 数据格式（逆向所得，无文档）：
 *   dates  "MMDDHHMM" 逗号分隔，年份要按 start 递推（跨年时 MMDD 会回退）
 *   price  每根 **4 个数**：[最低, 开-最低, 高-最低, 收-最低]，都乘了 priceFactor(100)
 *   volumn 成交量，单位是「股」；东财用「手」，差 100 倍
 */
const THS_PERIOD = { '5m': 31, '30m': 41, '1h': 51 };
const THS_TTL_MS = 10 * 60 * 1000;
const thsCache = new Map();

/**
 * 美东时间 → UTC 的小时偏移：EDT（夏令时）+4、EST +5。
 * 2007 年起规则：3 月第二个周日 02:00 ~ 11 月第一个周日 02:00 为夏令时。
 * 切换日都是周日休市，边界 1 小时误差不会影响 K 线。
 */
export function usEtOffsetHours(year, month, day) {
  const nthSunday = (m, n) => {
    const firstDow = new Date(Date.UTC(year, m - 1, 1)).getUTCDay();
    return 1 + ((7 - firstDow) % 7) + (n - 1) * 7;
  };
  const md = month * 100 + day;
  const start = 300 + nthSunday(3, 2);
  const end = 1100 + nthSunday(11, 1);
  return (md > start && md < end) ? 4 : 5;
}

/** 同花顺代码：A股 hs_，美股 usa_，港股 hk_HK0700，上证指数 hs_1A0001 */
export function thsCode(symbol) {
  const { code, ex } = splitStockSymbol(symbol);
  if (ex === 'SH') return code === '000001' ? 'hs_1A0001' : `hs_${code}`;
  if (ex === 'SZ') return `hs_${code}`;
  if (ex === 'US') return `usa_${code}`;
  if (ex === 'HK') return `hk_HK${String(code).slice(-4)}`;
  return null;
}

/** 同花顺时间串的时区：美股是美东（EST/EDT），A股与港股都是 UTC+8 */
const thsTzOf = (symbol) => (/\.US$/.test(symbol) ? 'US' : 'CN');

/** MMDDHHMM 序列 → UTC 秒（年份从 start 起算，月份回退就进一年） */
/**
 * 同花顺的日期串是 "MMDDhhmm"（**不带年份**），年份必须自己补。
 *
 * 以前只信 `start` 里的年份 + 「月份倒退就 +1 年」：
 * 一旦上游某次返回了跨年数据而 `start` 只写了后者（例如数据从 2025-06 开始、
 * start 却是 20260129），整段就会被写成下一年 —— 2025 的周五数据被搬到 2026 的
 * 同一个「月-日」上，而 2026 那天恰好是周六，图上就多出一整套周末幽灵 K 线，
 * 价格还是去年的。所以优先用报文自带的 `sortYear: [[年份, 根数], …]` 划分年度，
 * 它才是权威分段；只有它缺失/对不上长度时才退回旧规则。
 */
function thsTimes(list, start, tz = 'CN', sortYear = null) {
  let year = Number(String(start || '').slice(0, 4)) || new Date().getFullYear();
  let prevMd = 0;
  // sortYear → 每行对应的年份；长度对不上就作废（宁可退回旧规则，也别错位）
  let years = null;
  if (Array.isArray(sortYear) && sortYear.length) {
    const seg = [];
    for (const it of sortYear) {
      const y = Array.isArray(it) ? Number(it[0]) : NaN;
      const n = Array.isArray(it) ? Number(it[1]) : NaN;
      if (!Number.isFinite(y) || !Number.isFinite(n) || n <= 0) { seg.length = 0; break; }
      seg.push([y, n]);
    }
    const total = seg.reduce((s, [, n]) => s + n, 0);
    if (seg.length && total === list.length) {
      years = [];
      for (const [y, n] of seg) for (let i = 0; i < n; i += 1) years.push(y);
    }
  }
  // 没有 sortYear 时的兜底：`start` 是**首根**的完整时间（如 "202601291030"），
  // 首行的月日比它还大，说明这份数据其实从上一年就开始了 —— 不减一年的话整段会
  // 被写成下一年，2025 的周五就落到 2026 的同一个「月-日」（周末）上。
  if (!years) {
    const startMd = Number(String(start || '').slice(4, 8)) || 0;   // MMDD
    const firstMd = Number(String(list[0] || '').slice(0, 4)) || 0;
    if (startMd && firstMd && firstMd > startMd) year -= 1;
  }
  return list.map((s, i) => {
    const str = String(s);
    const md = Number(str.slice(0, 4));
    if (!years) {
      if (md < prevMd) year += 1;
      prevMd = md;
    } else {
      year = years[i];
    }
    const mo = Number(str.slice(0, 2));
    const d = Number(str.slice(2, 4));
    const hh = Number(str.slice(4, 6));
    const mi = Number(str.slice(6, 8));
    // 北京时间 -8；美东时间按 EST/EDT +5/+4
    const utcHour = tz === 'US' ? hh + usEtOffsetHours(year, mo, d) : hh - 8;
    return Math.floor(Date.UTC(year, mo - 1, d, utcHour, mi) / 1000);
  });
}

/** 解析同花顺 all.js 的 JSONP 载荷 → 升序 K 线；格式异常返回空数组 */
export function parseThsPayload(d, tz = 'CN') {
  const px = String((d && d.price) || '').split(',');
  const vol = String((d && d.volumn) || '').split(',');
  const dates = String((d && d.dates) || '').split(',');
  const f = Number(d && d.priceFactor) || 100;
  if (!dates.length || px.length < dates.length * 4) return [];
  const times = thsTimes(dates, d.start, tz, d && d.sortYear);
  const bars = [];
  for (let i = 0; i < dates.length; i += 1) {
    const lo = +px[i * 4];
    const t = times[i];
    if (!Number.isFinite(lo) || !t) continue;
    bars.push({
      t,
      o: (lo + (+px[i * 4 + 1] || 0)) / f,
      h: (lo + (+px[i * 4 + 2] || 0)) / f,
      l: lo / f,
      c: (lo + (+px[i * 4 + 3] || 0)) / f,
      v: Math.round((+vol[i] || 0) / 100),   // 股 → 手
    });
  }
  return bars;
}
/** 测试用 */
export const _parseThsPayload = parseThsPayload;

/** 取同花顺某周期的全量 K 线（内存缓存 10 分钟）；拿不到返回 null */
async function thsBars(symbol, tf) {
  const code = thsCode(symbol);
  const period = THS_PERIOD[tf];
  if (!code || !period) return null;
  const key = `${code}:${tf}`;
  const hit = thsCache.get(key);
  if (hit && Date.now() - hit.at < THS_TTL_MS) return hit.bars;

  const text = await getText(`https://d.10jqka.com.cn/v6/line/${code}/${period}/all.js`);
  const m = /\(([\s\S]*)\)\s*;?\s*$/.exec(String(text));
  if (!m) return null;
  let d;
  try { d = JSON.parse(m[1]); } catch { return null; }
  const bars = parseThsPayload(d, thsTzOf(symbol));
  thsCache.set(key, { at: Date.now(), bars });
  return bars;
}

/** 用 5m 合成 15m（同花顺没有 15m 档），t 取区间结束点，与东财口径一致 */
function thsAggregate15m(bars) {
  const step = 900;
  const out = new Map();
  for (const b of bars) {
    const t = Math.ceil(b.t / step) * step;
    const cur = out.get(t);
    if (!cur) {
      out.set(t, { t, o: b.o, h: b.h, l: b.l, c: b.c, v: b.v });
    } else {
      cur.h = Math.max(cur.h, b.h);
      cur.l = Math.min(cur.l, b.l);
      cur.c = b.c;
      cur.v += b.v;
    }
  }
  return [...out.values()].sort((a, b) => a.t - b.t);
}
/** 测试用 */
export const _thsAgg15m = thsAggregate15m;

/* 新浪美股分钟线：US_MinKService.getMinK，固定返回最近 1023 根。
 * type=5/15/30/60 对应 5m/15m/30m/1h；datalen/count 参数无效，翻不了页。
 * 时间戳是美东时间，同样要按 EST/EDT 换算到 UTC。 */
const SINA_US_MIN = 'https://stock.finance.sina.com.cn/usstock/api/jsonp.php';
export const SINA_MIN_TYPE = { '5m': 5, '15m': 15, '30m': 30, '1h': 60 };
const sinaMinCache = new Map();

export function parseSinaMinute(text) {
  const str = String(text || '');
  const i = str.indexOf('([');
  const j = str.lastIndexOf('])');
  if (i < 0 || j <= i) return [];
  let rows;
  try { rows = JSON.parse(str.slice(i + 1, j + 1)); } catch { return []; }
  if (!Array.isArray(rows)) return [];
  const out = [];
  for (const r of rows) {
    const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})/.exec(String((r && r.d) || ''));
    if (!m) continue;
    const y = +m[1]; const mo = +m[2]; const d = +m[3];
    const hh = +m[4]; const mi = +m[5];
    const o = +(r.o || 0); const h = +(r.h || 0);
    const l = +(r.l || 0); const c = +(r.c || 0);
    if (![o, h, l, c].every((v) => Number.isFinite(v) && v > 0)) continue;
    const t = Math.floor(Date.UTC(y, mo - 1, d, hh + usEtOffsetHours(y, mo, d), mi) / 1000);
    out.push({ t, o, h, l, c, v: +(r.v || 0) });
  }
  return out.sort((a, b) => a.t - b.t);
}

/** 新浪只覆盖美股分钟线；其它市场/周期返回空数组，交给东财 */
async function sinaMinuteBars(symbol, tf) {
  const { code, ex } = splitStockSymbol(symbol);
  const type = SINA_MIN_TYPE[tf];
  if (ex !== 'US' || !type) return [];
  const key = `${code}:${tf}`;
  const hit = sinaMinCache.get(key);
  if (hit && Date.now() - hit.at < 10 * 60 * 1000) return hit.bars;
  const url = `${SINA_US_MIN}/var%20_${Date.now()}=/US_MinKService.getMinK?symbol=${encodeURIComponent(code)}&___qn=3&type=${type}`;
  const bars = parseSinaMinute(await getText(url));
  sinaMinCache.set(key, { at: Date.now(), bars });
  return bars;
}

/** 某周期的长历史（<= endTime，取最后 limit 根）；同花顺覆盖不到就是空数组 */
async function thsHistory(symbol, tf, limit, endTime) {
  let bars = await thsBars(symbol, tf === '15m' ? '5m' : tf);
  if (!bars || !bars.length) return [];
  if (tf === '15m') bars = thsAggregate15m(bars);
  const cut = endTime ? bars.filter((b) => b.t <= endTime) : bars;
  return limit > 0 ? cut.slice(-limit) : cut;
}

/**
 * 股票数据源：只替换分钟线的取数，搜索 / 报价 / 代码解析 / 日线以上全部委托东财。
 * 这样切节点不会丢掉自选报价、代码联想和日周月线。
 * 这里只定义工厂；实例要等 Eastmoney 声明之后才能创建（避免 TDZ）。
 */
function stockProviderFrom(id, name, minuteKlines) {
  return {
    ...Eastmoney,
    id,
    name,
    klines: async (symbol, tf, limit = 500, endTime = null) => {
      if (THS_PERIOD[tf] || SINA_MIN_TYPE[tf]) {
        const bars = await minuteKlines(symbol, tf).catch(() => []);
        if (bars && bars.length) {
          const cut = endTime ? bars.filter((b) => b.t <= endTime) : bars;
          return limit > 0 ? cut.slice(-limit) : cut;
        }
      }
      return Eastmoney.klines(symbol, tf, limit, endTime);
    },
  };
}

const Eastmoney = {
  id: 'eastmoney',
  name: '股票',
  quote: '',
  isStock: true,
  intervals: STOCK_INTERVALS,

  async resolve(symbol) {
    const cached = emCache()[symbol];
    if (cached) return cached;
    const { code, ex } = splitStockSymbol(symbol);

    if (ex === 'US') {
      try {
        const rows = await Eastmoney.search(code);
        const hit = rows.find((r) => r.symbol === symbol && r.secid)
          || rows.find((r) => r.base === code && r.secid);
        if (hit) {
          emRemember(symbol, hit.secid);
          return hit.secid;
        }
      } catch { /* 搜索不可用就走探测 */ }
      for (const mk of [105, 106, 107]) {
        const secid = `${mk}.${code}`;
        try {
          const r = await getJSON(emKlineUrl(secid, 101, 1));
          if (r && r.data && r.data.klines && r.data.klines.length) {
            emRemember(symbol, secid);
            return secid;
          }
        } catch { /* 试下一个市场 */ }
      }
      throw new Error(`无法解析美股代码 ${code}`);
    }

    if (ex === 'IDX') {
      // 全球指数统一挂在市场号 100 下：100.NDX / 100.DJIA / 100.SPX / 100.HSI
      const id = `100.${code}`;
      emRemember(symbol, id);
      return id;
    }
    const mk = EM_MARKET[ex];
    if (mk === undefined) {
      throw new Error(`代码格式不对：${symbol}（示例 600519.SH / 000001.SZ / AAPL.US / 00700.HK / NDX.IDX）`);
    }
    const secid = `${mk}.${code}`;
    emRemember(symbol, secid);
    return secid;
  },

  async klines(symbol, tf, limit = 500, endTime = null) {
    try {
      const secid = await Eastmoney.resolve(symbol);
      const klt = EM_KLT[tf] || 101;

      // 1m 走分时接口（klt=1 的 kline 已返回空数组），拿不到再落到腾讯兜底
      if (klt === 1) {
        const bars = await emTrends1m(secid, Math.min(limit, 2000), endTime);
        if (bars.length) return limit > 0 ? bars.slice(-Math.min(limit, 2000)) : bars;
        throw new Error(`${symbol} 暂无 1m 数据`);
      }

      // 东财的分钟线只保留最近约 32 个交易日（起点会滑动，实测美股 1h 只有 125 根、
      // 起点在 25 天前）。更早的历史改问同花顺：A股/指数约 3 年、美股/港股 2026 年至今；
      // 同花顺覆盖不到再问新浪美股分钟线。
      // 阈值必须**小于**东财实际保留窗：以前取 40 天，翻页到「25 天前」时仍不满足、
      // 又走回东财，结果拼接完全没生效（图上还是 125 根）。12 天足够让第一次请求
      // 走东财、第二次翻页就切到长历史源。
      const nowSec = Math.floor(Date.now() / 1000);
      if (endTime && endTime < nowSec - 12 * 86400) {
        // 长历史优先同花顺（A股/指数约 3 年，美股/港股 2026 年至今），
        // 覆盖不到再问新浪美股分钟线；两者都没有才落到东财（它会返回空）。
        const old = await thsHistory(symbol, tf, limit, endTime).catch(() => []);
        if (old.length) return old;
        const sina = await sinaMinuteBars(symbol, tf).catch(() => []);
        if (sina.length) {
          const cut = endTime ? sina.filter((b) => b.t <= endTime) : sina;
          return limit > 0 ? cut.slice(-limit) : cut;
        }
      }

      // 东财的 fqt=1 在周/月线上会把早期价格算成负数（见 adjustSplits 注释），
      // 这两档统一走 fqt=0 全量 + 本地按拆股比例前复权，否则 2000 年以前直接画不出来
      if (klt === 102 || klt === 103) {
        const full = await emAdjustedWide(secid, klt);
        if (!full.length) throw new Error(`${symbol} 暂无 ${tf} 数据`);
        const cut = endTime ? full.filter((b) => b.t <= endTime) : full;
        if (!cut.length) throw new Error(`${symbol} 暂无 ${tf} 数据`);
        return limit > 0 ? cut.slice(-limit) : cut;
      }

      // 日线同样用 fqt=0：fqt=1 在 8 年前就是负价了（AAPL 2000 年是 -9.6）。
      // 全量日线由 emDailyFull 统一缓存，这里只切片，不再单独请求。
      if (klt === 101) {
        const daily = await emDailyFull(secid);
        const cut = endTime ? daily.bars.filter((b) => b.t <= endTime) : daily.bars;
        if (!cut.length) throw new Error(`${symbol} 暂无 ${tf} 数据`);
        return limit > 0 ? cut.slice(-limit) : cut;
      }

      const res = await getJSON(emKlineUrl(
        secid, klt, Math.min(limit, 2000), endTime ? emDate(endTime) : null, 1,
      ));
      const rows = res && res.data && res.data.klines;
      if (!rows || !rows.length) throw new Error(`${symbol} 暂无 ${tf} 数据`);
      return rows
        .map((line) => {
          const p = line.split(',');
          // 字段顺序：日期,开,收,高,低,量,额
          return { t: emTime(p[0]), o: +p[1], h: +p[3], l: +p[4], c: +p[2], v: +p[5] };
        })
        .filter((b) => b.t && Number.isFinite(b.c) && b.c > 0)
        .sort((a, b) => a.t - b.t);
    } catch (err) {
      // 东财被墙/不可达 → 腾讯兜底；兜底也失败就把东财的原始错误抛出去
      try { return await Tencent.klines(symbol, tf, limit, endTime); } catch { throw err; }
    }
  },

  // 股票没有可用免鉴权的 WebSocket，走轮询（Feed 内部按周期自适应间隔）
  wsUrl() { return null; },
  wsInit() { return null; },
  parse() { return null; },

  async tickers(symbols) {
    if (!symbols.length) return [];
    try {
      const secids = [];
      const back = new Map();
      for (const s of symbols) {
        try {
          const id = await Eastmoney.resolve(s);
          if (!back.has(id)) { secids.push(id); back.set(id, s); }
        } catch { /* 解析不了就跳过这一只 */ }
      }
      if (!secids.length) throw new Error('no secid');
      const url = 'https://push2.eastmoney.com/api/qt/ulist.np/get'
        + `?secids=${secids.join(',')}&fields=f1,f2,f3,f4,f12,f13,f14,f6&fltt=2`;
      const res = await getJSON(url);
      const rows = (res && res.data && res.data.diff) || [];
      const out = rows
        .filter((r) => Number.isFinite(+r.f2))
        .map((r) => ({
          symbol: back.get(`${r.f13}.${r.f12}`) || `${r.f12}.${EM_EX[r.f13] || ''}`,
          price: +r.f2,
          changePct: Number.isFinite(+r.f3) ? +r.f3 : 0,
          volume: Number.isFinite(+r.f6) ? +r.f6 : 0,
          // f14 就是标的名称（贵州茅台 / 苹果 / 上证指数）：自选列表要显示，
          // 顺手带回来，省得为「显示中文名」再单独查一次
          name: String(r.f14 || '').trim() || null,
        }));
      if (!out.length) throw new Error('empty');
      return out;
    } catch {
      // 东财报价主机被墙 → 腾讯兜底
      try { return await Tencent.tickers(symbols); } catch { return []; }
    }
  },

  async search(q, market) {
    const query = String(q || '').trim();
    if (!query) {
      // 空查询给当前市场的常用标的，省得用户不知道代码怎么写
      const preset = STOCK_MARKETS[market] || STOCK_MARKETS.us;
      return preset.watch.map(([symbol, name]) => ({
        symbol, base: name, quote: exchangeLabel(symbol) || preset.label, secid: emCache()[symbol],
      }));
    }
    const url = 'https://searchapi.eastmoney.com/api/suggest/get'
      + `?input=${encodeURIComponent(query)}`
      + '&type=14&token=D43BF722C8E33BDC906FB84D85E326E8&count=24';
    const res = await getJSON(url);
    const rows = (res && res.QuotationCodeTable && res.QuotationCodeTable.Data) || [];
    // 别名（DXY → 美元指数）排在最前，东财自己也能返回同一条时按 symbol 去重
    const out = indexAliasRows(query);
    for (const r of out) emRemember(r.symbol, r.secid);
    const seen = new Set(out.map((x) => x.symbol));
    for (const r of rows) {
      const quoteId = String(r.QuoteID || '');
      const [mk, code] = quoteId.split('.');
      const ex = EM_EX[Number(mk)];
      if (!ex || !code) continue;
      const symbol = `${code}.${ex}`;
      if (seen.has(symbol)) continue;
      seen.add(symbol);
      emRemember(symbol, quoteId);
      // 第三列直接给交易所：搜 AAPL 要能看出它是 NASDAQ，搜 600519 要能看出是上交所
      const jys = String(r.JYS || '').toUpperCase();
      const label = EXCHANGE_LABEL[jys] || EXCHANGE_LABEL[EM_MK_EXCHANGE[Number(mk)]]
        || r.SecurityTypeName || '';
      out.push({ symbol, base: r.Name || code, quote: label, secid: quoteId });
    }
    return out;
  },
};

/* -------------------------------------------------- 外汇（东方财富 / 新浪）
 * 两个境内免鉴权源做成左下角可切换的节点：
 *   · forex      东方财富外汇：165 个货币对、1m~1M 全周期、批量报价
 *   · forexsina  新浪外汇：日线 1986 年起（东财只有 7247 根）；周/月由日线本地聚合，
 *                分钟线没有可用的公开接口，自动回落到东财
 *
 * 外汇没有复权概念，fqt 一律 0；K 线时间与东财股票同口径（北京时间字符串）。
 * 两个源的收盘价来自不同做市商，切换节点时几个点的差异是正常的。
 */
const FX_KLT = { '1m': 1, '5m': 5, '15m': 15, '30m': 30, '1h': 60, '1d': 101, '1w': 102, '1M': 103 };

/** 东财外汇的 end 参数在分钟线 / 日线上含义不同（2026-11-09 实测）：
 *   · klt=101/102/103：end=yyyymmdd 正常翻页（可取到 2009 年）
 *   · klt=1/5/15/30/60：end 传「今天」会把数据截断到上一个交易日，
 *     传更早日期直接返回空数组；只有 end=20500101 才返回最新一批。
 * 所以分钟线一律不把 endTime 发给上游，只在拿到数据后本地截断。
 * 否则 5m~1h 图会固定落后约一个交易日（周一开盘后末根仍停在上周五收盘），
 * 而分钟线本身也只保留最近约 7 天，翻页取不到更早数据属上游限制。
 */
function fxKlineUrl(secid, klt, limit, endTime) {
  const minute = klt < 101;
  return 'https://push2his.eastmoney.com/api/qt/stock/kline/get'
    + `?secid=${secid}`
    + '&fields1=f1,f2,f3,f4,f5,f6&fields2=f51,f52,f53,f54,f55,f56,f57'
    + `&klt=${klt}&fqt=0&end=${!minute && endTime ? emDate(endTime) : '20500101'}`
    + `&lmt=${Math.min(2000, Math.max(1, limit))}`;
}

/** 东财外汇一页：分钟线按 endTime 本地截断，日/周/月由上游 end 翻页。
 *  （klt=1 的分钟线在东财股票上已下线，但外汇仍直接返回 K 线，不需要 trends2。） */
async function fxEmBars(symbol, tf, limit = 500, endTime = null) {
  const klt = FX_KLT[tf];
  if (!klt) throw new Error(`外汇暂无 ${tf} 周期`);
  const res = await getJSON(fxKlineUrl(fxSecidOf(symbol), klt, limit, endTime));
  const rows = res && res.data && res.data.klines;
  if (!rows || !rows.length) throw new Error(`${symbol} 暂无 ${tf} 数据`);
  let bars = rows.map(parseEmForexLine).filter(Boolean);
  if (endTime) bars = bars.filter((b) => b.t <= endTime);
  bars.sort((a, b) => a.t - b.t);
  if (!bars.length) throw new Error(`${symbol} ${tf} 该区间无数据`);
  return limit > 0 ? bars.slice(-limit) : bars;
}

const FX_SINA_URL = 'https://vip.stock.finance.sina.com.cn/forex/api/jsonp.php/var%20_d/NewForexService.getDayKLine';
const fxSinaCache = new Map();
const FX_SINA_TTL = 6 * 3600 * 1000;

/** 新浪日线一次给全历史（上万根），缓存 6 小时，避免翻页时反复拉整包 */
async function fxSinaDaily(code, force = false) {
  const hit = fxSinaCache.get(code);
  if (!force && hit && Date.now() - hit.at < FX_SINA_TTL) return hit.bars;
  const text = await getText(`${FX_SINA_URL}?symbol=${encodeURIComponent(code)}`);
  const bars = parseSinaForexDay(text);
  if (!bars.length) throw new Error(`${code} 新浪外汇日线为空`);
  fxSinaCache.set(code, { at: Date.now(), bars });
  return bars;
}

/** 东财批量报价（fltt=2 时 f2 已是真实小数，别再除以 10000） */
async function fxEmTickers(list) {
  const url = 'https://push2.eastmoney.com/api/qt/ulist.np/get'
    + `?secids=${list.map(fxSecidOf).join(',')}`
    + '&fields=f1,f2,f3,f4,f12,f13,f14,f6&fltt=2';
  const res = await getJSON(url);
  const rows = (res && res.data && res.data.diff) || [];
  return rows
    .filter((r) => Number.isFinite(+r.f2) && +r.f2 > 0)
    .map((r) => ({
      symbol: fxSymbolOf(r.f12),
      price: +r.f2,
      // 拿不到涨跌幅就留 null：填 0 会把「无数据」伪装成「持平」
      changePct: Number.isFinite(+r.f3) ? +r.f3 : null,
      volume: Number.isFinite(+r.f6) ? +r.f6 : 0,
      name: String(r.f14 || '').trim() || fxNameOf(r.f12),
    }));
}

/** 外汇批量报价。新浪节点优先用 hq.sinajs.cn 的 fx_s 报价，
 *  解析失败的品种用东财补齐（中文名用本地表，避开新浪 GBK 乱码）。 */
async function fxTickers(symbols, viaSina = false) {
  const list = symbols.filter(isForexSymbol);
  if (!list.length) return [];
  const back = new Map(list.map((s) => [fxCodeOf(s), s]));
  let sinaRows = [];
  if (viaSina) {
    try {
      const codes = [...back.keys()];
      const text = await getText(`https://hq.sinajs.cn/list=${codes.map((c) => `fx_s${c.toLowerCase()}`).join(',')}`);
      for (const line of String(text).split('\n')) {
        const m = /hq_str_fx_s([a-z0-9]+)="([^"]*)"/.exec(line);
        if (!m) continue;
        const p = m[2].split(',');
        const price = parseFloat(p[8]);
        const pct = parseFloat(p[10]);
        const sym = back.get(m[1].toUpperCase());
        if (!sym || !Number.isFinite(price) || price <= 0) continue;
        sinaRows.push({
          symbol: sym, price,
          changePct: Number.isFinite(pct) ? pct : null,
          volume: 0, name: fxNameOf(m[1].toUpperCase()),
        });
      }
    } catch { /* 新浪报价不可达就回落东财 */ }
    if (sinaRows.length === list.length) return sinaRows;
  }
  // 新浪只解析出一部分时不能整批返回：缺的品种在自选里会一直显示 --
  const emRows = await fxEmTickers(list);
  if (!sinaRows.length) return emRows;
  const merged = new Map(emRows.map((r) => [r.symbol, r]));
  for (const r of sinaRows) merged.set(r.symbol, r);
  return [...merged.values()];
}

/** 搜索：本地 165 个品种表优先（离线也能用），表外代码用东财 suggest 的 FOREX 结果补 */
async function fxSearch(q) {
  const local = searchForexPairs(q);
  if (local.length || !String(q || '').trim()) return local;
  try {
    const url = 'https://searchapi.eastmoney.com/api/suggest/get'
      + `?input=${encodeURIComponent(q)}&type=14&token=D43BF722C8E33BDC906FB84D85E326E8&count=24`;
    const res = await getJSON(url);
    const rows = (res && res.QuotationCodeTable && res.QuotationCodeTable.Data) || [];
    return rows
      .filter((r) => /^(119|133)$/.test(String(r.MktNum || '')) && r.Code)
      .map((r) => ({
        symbol: fxSymbolOf(r.Code), code: String(r.Code).toUpperCase(),
        base: fxDisplayCode(r.Code), quote: '外汇',
        name: r.Name || fxNameOf(r.Code), secid: r.QuoteID,
      }));
  } catch { return local; }
}

const Forex = {
  id: 'forex',
  name: '外汇',
  quote: '',
  isStock: true,
  isForex: true,
  intervals: FOREX_INTERVALS,
  resolve: (symbol) => fxSecidOf(symbol),
  klines: fxEmBars,
  tickers: (symbols) => fxTickers(symbols, false),
  search: (q) => fxSearch(q),
  wsUrl() { return null; },
  wsInit() { return null; },
  parse() { return null; },
};

const ForexSina = {
  ...Forex,
  id: 'forexsina',
  name: '新浪外汇',
  async klines(symbol, tf, limit = 500, endTime = null) {
    // 新浪只有日线：分钟线直接用东财，周/月由日线按北京周/月分桶聚合
    if (!FOREX_SINA_INTERVALS.includes(tf)) return fxEmBars(symbol, tf, limit, endTime);
    const daily = await fxSinaDaily(fxCodeOf(symbol));
    const bars = tf === '1d' ? daily : aggregateBars(daily, tf);
    const cut = endTime ? bars.filter((b) => b.t <= endTime) : bars;
    if (!cut.length) throw new Error(`${symbol} 暂无 ${tf} 数据`);
    return limit > 0 ? cut.slice(-limit) : cut;
  },
  tickers: (symbols) => fxTickers(symbols, true),
  // 手动刷新时由 Feed.load({refresh:true}) 调用：否则 6 小时缓存期内刷新按钮无效
  invalidate() { fxSinaCache.clear(); },
};

/* -------------------------------------------------- 腾讯（股票兜底数据源）
 * 东财的 K 线主机（push2his）/ 批量报价主机（push2）在部分网络（代理出口、海外 IP）
 * 会被直接重置（curl 报 "Empty reply from server"、Electron net.fetch 返回 HTTP 0），
 * 而腾讯的 web.ifzq.gtimg.cn / qt.gtimg.cn 通常可达。这里作为东财失败后的兜底，
 * 只在东财拿不到数据时触发，正常网络下仍优先走东财。
 *
 * 代码映射：
 *   A股 sh600519 / sz000001 / bj830799     港股 hk00700
 *   美股 usAAPL.OQ(纳斯达克) / usBABA.N(纽交所) / usXXX.A(美交所)  —— 报价用裸码 usAAPL
 *   指数 sh000001 / hkHSI / us.NDX / us.DJI / us.INX / jpNI225 / deDAX
 */
const TX_PERIOD = { '1d': 'day', '1w': 'week', '1M': 'month' };
const TX_MIN = { '1m': 'm1', '5m': 'm5', '15m': 'm15', '30m': 'm30', '1h': 'm60' };
// 报价接口用裸码；K 线接口对美股要带交易所后缀
const TX_IDX_QUOTE = {
  '000001': 'sh000001', '399001': 'sz399001', '399006': 'sz399006', '000688': 'sh000688',
  HSI: 'hkHSI', NDX: 'us.NDX', DJIA: 'us.DJI', SPX: 'us.INX', N225: 'jpNI225', GDAXI: 'deDAX',
};
const TX_IDX_KLINE = {
  '000001': ['sh000001'], '399001': ['sz399001'], '399006': ['sz399006'], '000688': ['sh000688'],
  HSI: ['hkHSI'], NDX: ['us.NDX', 'usIXIC'], DJIA: ['us.DJI', 'usDJI'], SPX: ['us.INX'],
  N225: ['jpNI225'], GDAXI: ['deDAX'],
};

/** 报价用的腾讯代码（裸码，不带 .OQ/.N） */
function txQuoteCode(symbol) {
  const { code, ex } = splitStockSymbol(symbol);
  if (ex === 'SH') return `sh${code}`;
  if (ex === 'SZ') return `sz${code}`;
  if (ex === 'BJ') return `bj${code}`;
  if (ex === 'HK') return `hk${code}`;
  if (ex === 'IDX') return TX_IDX_QUOTE[code] || `us.${code}`;
  if (ex === 'US') return `us${code}`;
  return symbol;
}

/** K 线用的腾讯代码候选（美股按已解析的 secid 市场号选后缀，逐个回退） */
function txKlineCodes(symbol) {
  const { code, ex } = splitStockSymbol(symbol);
  if (ex === 'SH') return [`sh${code}`];
  if (ex === 'SZ') return [`sz${code}`];
  if (ex === 'BJ') return [`bj${code}`];
  if (ex === 'HK') return [`hk${code}`];
  if (ex === 'IDX') return TX_IDX_KLINE[code] || [`us.${code}`, `us${code}`];
  if (ex === 'US') {
    const secid = emCache()[symbol];
    const mk = secid ? Number(String(secid).split('.')[0]) : 0;
    const suf = mk === 106 ? 'N' : mk === 107 ? 'A' : 'OQ';
    const list = [`us${code}.${suf}`];
    for (const s of ['OQ', 'N', 'A']) if (!list.includes(`us${code}.${s}`)) list.push(`us${code}.${s}`);
    return list;
  }
  return [symbol];
}

/** "2026-10-23" → 北京 00:00 → UTC 秒（与东财 emTime 口径一致，日线落 UTC 16:00） */
function txTimeDay(str) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(str));
  if (!m) return null;
  return Math.floor(Date.UTC(+m[1], +m[2] - 1, +m[3], -8) / 1000);
}
/** UTC 秒 → 北京日期 yyyy-mm-dd（腾讯 end 参数格式）。
 *  注意必须带横杠：腾讯对 compact 的 yyyymmdd 直接返回 {"msg":"param error"}，
 *  而东财的 end 参数恰好是不带横杠的 yyyymmdd，两边格式不能混用。 */
function txDate(sec) {
  const d = new Date((sec + 8 * 3600) * 1000);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())}`;
}
/** "202610231440" → 北京 14:40 → UTC 秒 */
function txTimeMin(str) {
  const m = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})/.exec(String(str));
  if (!m) return null;
  return Math.floor(Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4] - 8, +m[5]) / 1000);
}

const Tencent = {
  id: 'tencent',
  name: '腾讯行情',
  quote: '',

  async klines(symbol, tf, limit = 500, endTime = null) {
    const count = Math.min(Math.max(limit, 60), 800);
    if (TX_MIN[tf]) {
      // 分钟线：kline/mkline，行格式 [yyyymmddHHMM, 开, 收, 高, 低, 量, ...]
      // 注意：mkline 只支持「最近 N 根」，传起始日期会返回空，所以分钟线没法按
      // endTime 往前翻页；历史分钟线靠东财（end 是真正的游标），腾讯只兜底最新一段
      const per = TX_MIN[tf];
      for (const c of txKlineCodes(symbol)) {
        try {
          const res = await getJSON(`https://ifzq.gtimg.cn/appstock/app/kline/mkline?param=${c},${per},,${count}`);
          const node = res && res.data && (Array.isArray(res.data) ? null : res.data[c]);
          const rows = node && node[per];
          if (rows && rows.length) {
            return rows.map((r) => ({
              t: txTimeMin(r[0]), o: +r[1], c: +r[2], h: +r[3], l: +r[4], v: +r[5],
            })).filter((b) => b.t && Number.isFinite(b.c)).sort((a, b) => a.t - b.t);
          }
        } catch { /* 试下一个代码 */ }
      }
      throw new Error(`${symbol} 暂无 ${tf} 数据`);
    }
    const per = TX_PERIOD[tf] || 'day';
    const end = endTime ? txDate(endTime) : '';
    for (const c of txKlineCodes(symbol)) {
      try {
        const url = `https://web.ifzq.gtimg.cn/appstock/app/fqkline/get?param=${c},${per},,${end},${count},qfq`;
        const res = await getJSON(url);
        const node = res && res.data && (Array.isArray(res.data) ? null : res.data[c]);
        if (!node) continue;
        const rows = node[`qfq${per}`] || node[per];
        if (rows && rows.length) {
          const bars = rows.map((r) => ({
            t: txTimeDay(r[0]), o: +r[1], c: +r[2], h: +r[3], l: +r[4], v: +r[5],
          })).filter((b) => b.t && Number.isFinite(b.c)).sort((a, b) => a.t - b.t);
          // loadMore 时只要比已加载更早的
          const cut = endTime ? bars.filter((b) => b.t < endTime) : bars;
          if (cut.length) return cut;
        }
      } catch { /* 试下一个代码 */ }
    }
    throw new Error(`${symbol} 暂无 ${tf} 数据`);
  },

  async tickers(symbols) {
    if (!symbols.length) return [];
    const back = new Map();
    const codes = [];
    for (const s of symbols) {
      const c = txQuoteCode(s);
      if (!back.has(c)) { codes.push(c); back.set(c, s); }
    }
    const text = await getText(`https://qt.gtimg.cn/q=${codes.join(',')}`);
    const out = [];
    for (const line of String(text).split(';')) {
      const m = /v_([^=]+)="([^"]*)"/.exec(line);
      if (!m) continue;
      const code = m[1];
      const f = m[2].split('~');
      const sym = back.get(code);
      if (!sym || !f[3] || !Number.isFinite(+f[3])) continue;
      out.push({
        symbol: sym,
        price: +f[3],
        changePct: Number.isFinite(+f[32]) ? +f[32] : 0,
        volume: Number.isFinite(+f[6]) ? +f[6] : 0,
        // 腾讯报价第 2 段是名称，与东财 f14 对齐着回给上层。
        // 腾讯会把中文名按 4 字宽补空格（「五 粮 液」），夹在汉字之间的空格去掉。
        name: String(f[1] || '').replace(/(?<=[\u4e00-\u9fa5])\s+(?=[\u4e00-\u9fa5])/g, '').trim() || null,
      });
    }
    return out;
  },
};

/* ---------------------------------------------------- 区间取数（回测用）

三家数据源的 klines(symbol, tf, limit, endTime) 都以 endTime 为「游标」往前翻，
所以按区间取数就是不断把游标往前推，直到翻过 from。 */

/* endTime 参数各家口径不同：Binance / OKX 要毫秒，Gate / LBank / 东财要秒。
 * 记错会静默失败——OKX 收到「秒」会当成 1970 年，返回空数组而不是报错。 */
const EPS = 1e-9;

function endParamFor(id, sec) {
  // 币安系（主站/美国站/合约）与 OKX 要毫秒；Gate / LBank / 东财要秒
  return (id === 'binance' || id === 'binancevision' || id === 'binanceus'
    || id === 'binancefut' || id === 'okx')
    ? sec * 1000 : sec;
}

/** 单次能要多少根（各家上限不同，取保守值） */
/* OKX 的 history-candles 上限就是 300（超过静默截断），所以只能按 300 翻页 */
const PAGE_LIMIT = {
  binance: 1000, binancevision: 1000, binanceus: 1000, binancefut: 1000,
  metal: 1000,
  okx: 300, gate: 1000,
  lbank: 2000,
  eastmoney: 2000, ths: 2000, sinaus: 2000,
  forex: 2000, forexsina: 2000,
  // 雅虎：日线一次能拿满，分钟线由 yahoo.js 内部按 7/60 天窗口自行分段
  yahoo: 2000, yahoofx: 2000,
  // Infoway 单标的单次上限 500 根（文档），超过会被服务端夹到 500
  infoway: IFW_PAGE_LIMIT, infowaystock: IFW_PAGE_LIMIT,
};

/**
 * 拉 [fromSec, toSec] 区间的 K 线。
 * @param {object} provider PROVIDERS 里的一项（也可传同形状的假实现，方便单测）
 * @param {string} providerId 'binance' | 'gate' | 'lbank' | 'eastmoney'
 * @param {string} symbol
 * @param {string} interval
 * @param {number} fromSec 起始（含）
 * @param {number} toSec 结束（含）
 * @param {object} [opts] { maxBars, onProgress(done, expected), shouldStop(), pageSize }
 */
export async function fetchRange(provider, providerId, symbol, interval, fromSec, toSec, opts = {}) {
  const { maxBars = 800000, onProgress = null, shouldStop = null, pageSize = 0 } = opts;
  if (!provider || !provider.klines) throw new Error('数据源不可用');
  if (!(toSec > fromSec)) throw new Error('结束时间必须晚于开始时间');

  // pageSize 允许调用方收窄：补最新几根时用 2000 的页会白拉一大堆历史，
  // 白白拖慢响应（LBank 拉 2000 根明显比拉 100 根慢），还容易顶到超时上限
  const page = (pageSize > 0 ? Math.min(pageSize, PAGE_LIMIT[providerId] || 1000) : 0)
    || PAGE_LIMIT[providerId] || 1000;
  const out = new Map();          // t -> bar，天然去重

  /** 从 to 往前翻到 from；写进共享的 out */
  const pageBack = async (from, to) => {
    let cursor = Math.floor(to);
    let guard = 0;
    while (cursor > from && out.size < maxBars) {
      if (shouldStop && shouldStop()) return;
      guard += 1;
      if (guard > 5000) return;

      let batch;
      try {
        batch = await provider.klines(symbol, interval, page, endParamFor(providerId, cursor));
      } catch {
        // 数据源翻到头（或这一页临时失败）：把已经拿到的交出去，别让整个区间报错
        return;
      }
      if (!Array.isArray(batch) || !batch.length) return;

      let oldest = Infinity;
      for (const b of batch) {
        if (!b || !Number.isFinite(b.t)) continue;
        if (b.t > toSec || b.t < fromSec) { if (b.t < oldest) oldest = b.t; continue; }
        out.set(b.t, b);
        if (b.t < oldest) oldest = b.t;
      }
      if (!Number.isFinite(oldest)) oldest = batch[0].t;
      if (oldest <= from) return;

      const next = oldest - 1;
      if (next >= cursor) return;   // 没有推进，避免死循环
      cursor = next;
      if (onProgress) onProgress(out.size);
    }
  };

  const span = toSec - fromSec;
  const step = INTERVAL_SEC[interval] || 60;
  const estBars = Math.ceil(span / step);

  // 区间很长时切成几段并发拉：1 年 1m ≈ 52 万根，串行要 500+ 次请求。
  // 阈值放到 1500 根：加密首屏按周期要 2000~6000 根（币安一页 1000），
  // 串行翻页光首屏就要 5 秒以上，并发后 1~3 轮即可，也避免撞上 10 秒的冷启动预算。
  if (provider.supportsStartTime && estBars > 1500) {
    const n = Math.min(6, Math.max(2, Math.ceil(estBars / 2000)));
    const per = Math.ceil(span / n);
    const jobs = [];
    for (let i = 0; i < n; i += 1) {
      const f = fromSec + i * per;
      // 最后一段一定要收到 toSec，否则边界上会漏掉一秒
      const t = i === n - 1 ? toSec : Math.min(toSec, f + per - 1);
      if (t > f) jobs.push([f, t]);
    }
    let idx = 0;
    const concurrency = Math.min(3, jobs.length);   // 3 路并发，别把限频打爆
    await Promise.all(Array.from({ length: concurrency }, async () => {
      while (idx < jobs.length) {
        if (shouldStop && shouldStop()) return;
        const job = jobs[idx];
        idx += 1;
        await pageBack(job[0], job[1]);
      }
    }));
  } else {
    await pageBack(fromSec, toSec);
  }

  const bars = [...out.values()].sort((a, b) => a.t - b.t);
  // 分页是整页拿的，可能超出上限；截掉最旧的部分，保证「取到的是最近 N 根」
  if (bars.length > maxBars) return bars.slice(bars.length - maxBars);
  return bars;
}

/** 给定区间和周期，粗略估一下会有多少根（给界面提示用） */
export const INTERVAL_SEC = {
  '1m': 60, '3m': 180, '5m': 300, '15m': 900, '30m': 1800,
  '1h': 3600, '2h': 7200, '4h': 14400, '6h': 21600,
  '1d': 86400, '3d': 259200, '1w': 604800, '1M': 2592000, '1Q': 7776000,
};

export function estimateBars(interval, fromSec, toSec) {
  const step = INTERVAL_SEC[interval] || 3600;
  return Math.max(0, Math.floor((toSec - fromSec) / step));
}

const ThsStock = stockProviderFrom('ths', '同花顺',
  (symbol, tf) => thsHistory(symbol, tf, 0, null));
const SinaStock = stockProviderFrom('sinaus', '新浪美股', sinaMinuteBars);

/* Infoway（https://infoway.io）：加密与股票各一个 provider
 *  - infoway      → 加密现货 / 永续（/crypto）
 *  - infowaystock → A股/港股/美股/指数（/stock、/common）
 * 拆成两个是因为 isStock 是**静态口径**：缓存窗口要按交易日折算、自动补洞不能
 * 把周末算成缺口。合在一起会让其中一个市场用错口径。
 * 股票源的搜索 / 报价仍委托东财：Infoway 的搜索接口要额外权限，而自选报价
 * 走它自己的批量接口也够用，但保持一致更稳（切源不会丢代码联想）。
 */
const Infoway = {
  id: 'infoway',
  name: 'Infoway',
  quote: 'USDT',
  intervals: IFW_CRYPTO_INTERVALS,
  // 免费档 1 次/秒：首屏只要 500 根（一页），否则翻页会超过冷启动预算
  firstBars: 500,
  wsUrl: () => null,          // 只做 REST 轮询：免费档的 WS 订阅数不够跑全屏
  klines: (symbol, tf, limit = IFW_PAGE_LIMIT, endTime = null) => ifwKlines(symbol, tf, limit, endTime),
  tickers: (symbols) => ifwTickers(symbols),
};

const InfowayStock = {
  ...Eastmoney,
  id: 'infowaystock',
  name: 'Infoway 股票',
  isStock: true,
  intervals: IFW_STOCK_INTERVALS,
  firstBars: 500,
  wsUrl: () => null,
  klines: (symbol, tf, limit = IFW_PAGE_LIMIT, endTime = null) => ifwKlines(symbol, tf, limit, endTime),
};

/* 雅虎财经（https://finance.yahoo.com/）：没有官方 API，走网页自己的
 * v8/finance/chart 非公开端点，映射与解析全在 yahoo.js。
 *
 * 拆成两个 provider 的理由和其它股票源一致：isStock 是静态口径（缓存窗口按交易日折算、
 * 补洞不把周末算成缺口），而股票与外汇的搜索/报价走的是两套完全不同的接口 ——
 * 股票委托东财（代码联想、批量报价），外汇委托 forex.js 的品种表与东财 119/133 报价。
 * 合成一个的话，切到外汇会把 EURUSD.FX 交给东财股票解析，搜索框直接空掉。
 *
 * 雅虎没有 WS，wsUrl 返回 null → Feed 走 REST 轮询取最新一根。
 */
const YahooStock = {
  ...Eastmoney,
  id: 'yahoo',
  name: '雅虎财经',
  isStock: true,
  intervals: YAHOO_INTERVALS,
  wsUrl: () => null,
  klines: (symbol, tf, limit = 500, endTime = null) => yahooBars(symbol, tf, limit, endTime),
};

const YahooFx = {
  ...Forex,
  id: 'yahoofx',
  name: '雅虎外汇',
  intervals: YAHOO_INTERVALS,
  wsUrl: () => null,
  klines: (symbol, tf, limit = 500, endTime = null) => yahooBars(symbol, tf, limit, endTime),
};

export const PROVIDERS = {
  binance: Binance, binancevision: BinanceVision, binanceus: BinanceUS, binancefut: BinanceFut,
  metal: Metal,
  okx: Okx, gate: Gate, lbank: LBank,
  infoway: Infoway,
  eastmoney: Eastmoney, ths: ThsStock, sinaus: SinaStock, infowaystock: InfowayStock,
  yahoo: YahooStock, yahoofx: YahooFx,
  forex: Forex, forexsina: ForexSina,
};

/* 多市场组合要用到的两个判断：
 *   · 带股票后缀（.SH/.SZ/.BJ/.HK/.US/.IDX）的一律走东财（腾讯兜底）
 *   · 其余（BTCUSDT 这种）走当前加密源
 * 同一张组合表里可以混着放，取数时按标的分流。 */
export const STOCK_SUFFIX = /\.(SH|SZ|BJ|HK|US|IDX)$/i;
export function isStockSymbol(symbol) {
  return STOCK_SUFFIX.test(String(symbol || ''));
}
/** 这个标的该用哪个数据源 id（外汇走独立 provider，别落到东财股票解析上） */
export function providerIdOf(symbol, cryptoProviderId = 'binance') {
  if (isForexSymbol(symbol)) return 'forex';
  // 永续按后缀路由，不受「当前加密节点」影响：.P 固定走币安 U 本位
  const venue = perpVenueOf(symbol);
  if (venue) return venue;
  if (isMetalSymbol(symbol)) return 'metal';
  return isStockSymbol(symbol) ? 'eastmoney' : cryptoProviderId;
}
/** 股票只有日线及以上能取到历史（分钟线接口对美股直接返回 param error）；外汇全周期可用 */
export function stockSupportsInterval(symbol, interval) {
  if (isForexSymbol(symbol)) return FOREX_INTERVALS.includes(interval);
  return !isStockSymbol(symbol) || ['1d', '1w', '1M'].includes(interval);
}
/** 市场标签，给组合配置的候选列表用 */
export function marketTagOf(symbol) {
  if (isForexSymbol(symbol)) return '外汇';
  if (perpVenueOf(symbol)) return '合约';
  if (isMetalSymbol(symbol)) return '贵金属';
  const m = STOCK_SUFFIX.exec(String(symbol || ''));
  if (!m) return /USDT$/i.test(String(symbol || '')) ? '加密' : '';
  return { SH: 'A股', SZ: 'A股', BJ: 'A股', HK: '港股', US: '美股', IDX: '指数' }[m[1].toUpperCase()] || '';
}

/**
 * 一段 K 线「齐不齐」：只看最后 limit 根，返回缺了多少根 + 尾部是否落后。
 * 用于自动修复（`Feed._repair`）判断需要不需要再补一次。
 *
 * 注意：只对**连续交易**的加密品种有意义 —— 股票有休市，日线之间隔两三天是正常的，
 * 所以调用方要先排除 `provider.isStock`，别拿它去「修」股票（会把周末算成缺口）。
 */
export function seriesGaps(bars, interval, limit = 0) {
  const step = INTERVAL_SEC[interval] || 3600;
  if (!bars || !bars.length) return { holes: 0, behind: true, step };
  const start = limit > 0 ? Math.max(0, bars.length - limit) : 0;
  let holes = 0;
  for (let i = start + 1; i < bars.length; i += 1) {
    const d = bars[i].t - bars[i - 1].t;
    // 只算「比一个周期更长」的断档；对齐造成的 1 秒误差不算
    if (d > step * 1.5) holes += Math.round(d / step) - 1;
  }
  const behind = Date.now() / 1000 - bars[bars.length - 1].t > step * 3;
  return { holes, behind, step };
}


/** 取更早的一批（图表左拉历史用），走缓存层 */
export function loadOlder(providerId, symbol, interval, beforeSec, limit = 1000) {
  return getBars({
    provider: PROVIDERS[providerId],
    providerId,
    symbol,
    interval,
    limit,
    to: beforeSec - 1,
  });
}

/** 某个数据源支持的周期 id 列表 */
export function providerIntervals(providerName) {
  const p = PROVIDERS[providerName];
  return (p && p.intervals) || CRYPTO_INTERVALS;
}

/* ---------------------------------------------------------------- Feed */

/** 加密各源的备用顺序：断网降级后要能借到另一个源名下的历史缓存 */
const ALT_CRYPTO = {
  binance: ['binancevision', 'okx', 'gate', 'lbank'],
  binancevision: ['binance', 'okx', 'gate', 'lbank'],
  binanceus: ['binance', 'okx', 'gate', 'lbank'],
  okx: ['binance', 'gate', 'lbank'],
  gate: ['binance', 'okx', 'lbank'],
  lbank: ['binance', 'okx', 'gate'],
  infoway: ['binance', 'binancevision', 'okx', 'gate', 'lbank'],
};

export class Feed {
  constructor(opts) {
    this.symbol = opts.symbol;
    this.interval = opts.interval;
    this.provider = PROVIDERS[opts.provider] || Binance;
    this.onBar = opts.onBar || (() => {});
    this.onStatus = opts.onStatus || (() => {});
    this.ws = null;
    this.closed = false;
    this.retry = 0;
    this.timer = null;
    this.pollTimer = null;
    this.lastError = null;
    this._seq = 0;          // load 序号（后台修复用它判断「自己是不是已经过期」）
    this._repairing = 0;    // 正在修的是哪个序号，0 = 空闲
  }

  async load(limit = 1000, opts = {}) {
    this.onStatus('loading');
    // 自动修复要用的上下文：后台重试用得到
    this._limit = limit;
    // 每次 load 自增序号。后台修复任务要 await 好几秒，期间用户可能切周期或点刷新
    // 又来一次 load —— 旧任务拿着旧序号就不许再往新数据上推。
    const seq = (this._seq = (this._seq || 0) + 1);
    // 只在调用方明确给了回调时才替换：refresh 路径不带 onLate，
    // 若无脑置 null，之后 WS 跳空触发的自动补数就再也推不出去（图会一直停在旧数据）。
    if (typeof opts.onLate === 'function') this._onLate = opts.onLate;
    // 手动刷新要绕过 provider 自己的内存缓存（新浪外汇日线整包缓存 6 小时），
    // 否则点了刷新拿到的还是旧日线
    if (opts.refresh && typeof this.provider.invalidate === 'function') this.provider.invalidate();
    try {
      const bars = await getBars({
        provider: this.provider,
        providerId: this.provider.id,
        symbol: this.symbol,
        interval: this.interval,
        limit,
        // 手动刷新：保留历史缓存、把当前窗口整段重取（不做跨源借用）
        refresh: Boolean(opts.refresh),
        // 加密的两个源互为备份：断网降级后 key 变了，历史缓存还在原来那个源名下，
        // 不借过来的话「降级」等于把本地历史也一起丢了
        fallbackProviderIds: this.provider.isStock ? [] : ALT_CRYPTO[this.provider.id] || [],
      });
      // 空数组不能当成功：上层会 setData([]) + 亮绿点写「实时」，
      // 用户看到的是「一张空图 + 说自己在实时」，比直接报错更误导。
      if (!bars || !bars.length) {
        throw new Error('没有取到 K 线（数据源不可达，或该标的没有历史缓存）');
      }
      this.retry = 0;
      this.onStatus('ready');
      this._lastShown = bars;
      // 这批数据是不是「借来的」（当前节点没有、用了别的源的缓存）
      this.borrowedFrom = bars.borrowedFrom || null;

      // 「有数据」不等于「数据齐」。两种不齐以前都只能靠手动刷新：
      //   ① 尾部落后（当前源没缓存时先借别人的旧缓存，或尾段补数失败）；
      //   ② 中间有洞（某次分页失败留下的），补尾部的逻辑永远看不见它。
      // 这里统一交给后台自动修复：多试几次，成功一次就推给图表，不用用户点刷新。
      if (!opts.refresh && !this.provider.isStock && this._onLate) {
        const g = seriesGaps(bars, this.interval, limit);
        if (g.behind || g.holes > 0) this._repair(seq);
      }
      return bars;
    } catch (err) {
      this.lastError = err;
      this.onStatus('error', err.message);
      throw err;
    }
  }

  /**
   * 后台自动修复（不阻塞首屏）：整段重取当前窗口，比现有更全就推给图表。
   * 最多 3 轮、间隔递增 —— 上游偶发失败/限流时靠重试收敛，不把用户留在半张图上。
   * 每次 success 都以「无洞 + 尾部新鲜」为收敛条件，有改善也先推一版。
   *
   * `seq` 是发起这轮修复时 load 的序号：循环里要 await 好几秒，期间用户切周期/点刷新
   * 会再来一次 load。旧任务必须立刻收摊，否则会把上一份数据推到新图表上；更不能直接调
   * `this._onLate` —— 那个字段可能已经被下一次 load 换掉或清空
   * （曾报 `TypeError: this._onLate is not a function`）。
   */
  async _repair(seq = this._seq || 0) {
    // 回调在本地固定下来：后面所有 await 之后都用这一份，不再回头读实例字段
    const onLate = typeof this._onLate === 'function' ? this._onLate : null;
    if (!onLate) return;
    if (this._repairing === seq) return;     // 这一份数据已经在修了
    // 三个条件缺一不可：还是自己那轮在跑、数据没被下一次 load 换掉、实例没被关掉
    const mine = () => this._repairing === seq && this._seq === seq && !this.closed;
    this._repairing = seq;
    try {
      for (let i = 0; i < 3; i += 1) {
        if (!mine()) return;
        let fresh = null;
        try {
          fresh = await getBars({
            provider: this.provider,
            providerId: this.provider.id,
            symbol: this.symbol,
            interval: this.interval,
            limit: this._limit || 1000,
            refresh: true,
          });
        } catch {
          fresh = null;
        }
        if (!mine()) return;                   // 这中间切走了，别再动图表
        if (fresh && fresh.length) {
          const now = seriesGaps(fresh, this.interval, this._limit || 1000);
          if (!now.behind && now.holes === 0) {
            this._lastShown = fresh;
            this.borrowedFrom = null;   // 推给图表的这一份来自当前节点，借来的标记作废
            onLate(fresh);
            return;
          }
          const was = seriesGaps(this._lastShown || [], this.interval, this._limit || 1000);
          if (now.holes < was.holes || (was.behind && !now.behind)) {
            this._lastShown = fresh;
            this.borrowedFrom = null;
            onLate(fresh);
          }
        }
        await new Promise((r) => setTimeout(r, 900 * (i + 1)));
      }
    } finally {
      // 只有还是自己那轮才清：新 load 已经接手的话，别把它的标记抹掉
      if (this._repairing === seq) this._repairing = 0;
    }
  }

  /** 图表侧发现「实时那一根跟前面断了」时调用：WS 直接跳过来，中间的 K 线得补 */
  notifyDiscontinuity() { this._repair(); }

  async loadMore() {
    if (!this.oldest) return [];
    const limit = PAGE_LIMIT[this.provider.id] || 1000;
    try {
      return await getBars({
        provider: this.provider,
        providerId: this.provider.id,
        symbol: this.symbol,
        interval: this.interval,
        limit,
        to: this.oldest - 1,
      });
    } catch {
      return [];
    }
  }

  connect() {
    this.close();
    this.closed = false;
    const wsUrl = this.provider.wsUrl(this.symbol, this.interval);
    // 股票源没有免鉴权 WebSocket，改走轮询拿最新一根
    if (!wsUrl) {
      this._startPolling();
      return;
    }
    this.onStatus('connecting');
    let ws;
    try {
      ws = new WebSocket(wsUrl);
    } catch (err) {
      this.onStatus('error', err.message);
      this._scheduleRetry();
      return;
    }
    this.ws = ws;

    ws.onopen = () => {
      this.retry = 0;
      this.onStatus('live');
      const init = this.provider.wsInit(this.symbol, this.interval);
      if (init) ws.send(init);
      this.pingTimer = setInterval(() => {
        if (ws.readyState === 1) {
          // 心跳三家格式都不一样：
          //   Gate   → channel 消息 spot.ping
          //   OKX    → 纯文本 "ping"（回 "pong"）
          //   Binance→ { method: 'PING', id }
          if (this.provider.id === 'gate') {
            ws.send(JSON.stringify({ time: Math.floor(Date.now() / 1000), channel: 'spot.ping' }));
          } else if (this.provider.id === 'okx') {
            ws.send('ping');
          } else {
            ws.send(JSON.stringify({ method: 'PING', id: Date.now() }));
          }
        }
      }, 20000);
    };

    ws.onmessage = (ev) => {
      if (ev.data === 'pong') return;
      // Gate 服务端会主动发 spot.ping，不回 pong 会被踢下线
      if (this.provider.id === 'gate' && String(ev.data).includes('spot.ping')) {
        if (ws.readyState === 1) {
          ws.send(JSON.stringify({ time: Math.floor(Date.now() / 1000), channel: 'spot.pong' }));
        }
        return;
      }
      const res = this.provider.parse(ev.data);
      if (res && res.bar) this.onBar(res.bar, res.closed);
    };

    ws.onerror = () => {
      this.onStatus('error', '连接异常');
      // 域名级失败（被污染 / 连不上）时让 provider 换个候选域名，重连就会用新的
      if (this.provider.onWsFail) this.provider.onWsFail();
    };

    ws.onclose = () => {
      clearInterval(this.pingTimer);
      if (this.closed) return;
      this.onStatus('reconnect');
      this._scheduleRetry();
    };
  }

  _scheduleRetry() {
    this.retry += 1;
    const delay = Math.min(15000, 1000 * 2 ** Math.min(this.retry, 4));
    clearTimeout(this.timer);
    this.timer = setTimeout(() => { if (!this.closed) this.connect(); }, delay);
  }

  /** 无 WebSocket 的数据源：定时拉最近 2 根，末根覆盖、新根追加 */
  _startPolling() {
    this.onStatus('live');
    this.retry = 0;
    // 日线及以上没必要高频轮询
    const slow = ['1d', '1w', '1M'].includes(this.interval);
    const every = slow ? 20000 : 5000;
    clearInterval(this.pollTimer);
    const tick = async () => {
      if (this.closed) return;
      try {
        const bars = await this.provider.klines(this.symbol, this.interval, 2);
        const last = bars[bars.length - 1];
        if (last) this.onBar(last, false);
        if (this.lastError) {
          this.lastError = null;
          this.onStatus('live');
        }
      } catch (err) {
        this.lastError = err;
        // 轮询失败时图上已经有数据了：状态标「缓存」而不是「重连中」——
        // 前者说明「你现在看的是旧/借来的数据」，后者会让人以为在自动恢复
        this.onStatus('stale', err.message);
      }
    };
    this.pollTimer = setInterval(tick, every);
    tick();
  }

  close() {
    this.closed = true;
    clearTimeout(this.timer);
    clearInterval(this.pingTimer);
    clearInterval(this.pollTimer);
    this.pollTimer = null;
    if (this.ws) {
      try { this.ws.onclose = null; this.ws.close(); } catch { /* noop */ }
      this.ws = null;
    }
  }
}

/* ------------------------------------------------------ 自选列表报价 */

export class TickerService {
  constructor(providerName, symbols, onData) {
    this.provider = PROVIDERS[providerName] || Binance;
    this.symbols = symbols;
    this.onData = onData;
    this.timer = null;
    this.running = false;
  }

  setSymbols(symbols) { this.symbols = symbols; }

  async refresh() {
    if (!this.symbols.length) return;
    // 自选里可能同时有现货（BTCUSDT）与币安永续（BTCUSDT.P）：
    // 两套接口互不认对方的符号，混在一批里发给其中一个源会整批失败
    // （币安对未知 symbol 直接 400），所以按「归属源」分组各发一次。
    const groups = new Map();
    for (const s of this.symbols) {
      const pid = perpVenueOf(s) || (isMetalSymbol(s) ? 'metal' : this.provider.id);
      if (!groups.has(pid)) groups.set(pid, []);
      groups.get(pid).push(s);
    }
    const rows = [];
    for (const [pid, syms] of groups) {
      const p = PROVIDERS[pid] || this.provider;
      try { rows.push(...await p.tickers(syms)); } catch { /* 这一组失败，下一轮再试 */ }
    }
    if (rows.length) this.onData(rows);
  }

  start(intervalMs = 6000) {
    if (this.running) return;
    this.running = true;
    this.refresh();
    this.timer = setInterval(() => this.refresh(), intervalMs);
  }

  stop() {
    this.running = false;
    clearInterval(this.timer);
  }
}

/* ---------------------------------------------------------- 品种搜索 */

/** 缓存键带版本：v1 那份只存了 USDT 对，升 v2 让交叉盘立刻可见 */
const SYMBOL_CACHE_KEY = 'tl.symbols.v2';

/**
 * 取某个源的标的清单。
 * okx / gate / lbank 没有免鉴权的全量清单接口（symbols 都没实现），
 * 这几个源直接共用币安镜像那份全量清单：符号写法本来就一致（BTCUSDT / ETHBTC），
 * 不然在它们下面搜索框永远显示「没有找到匹配的品种」。
 */
async function providerSymbols(provider) {
  if (provider && typeof provider.symbols === 'function' && !provider.builtinSymbols) {
    const got = await provider.symbols();
    if (got && got.length) return got;
  }
  try {
    const shared = await BinanceVision.symbols();
    if (shared && shared.length) return shared;
  } catch { /* 落到内置表 */ }
  return BUILTIN_USDT.split(',').map((x) => ({ symbol: x, base: x.slice(0, -4), quote: 'USDT' }));
}

/* 永续合约清单与现货清单分开缓存：现货缓存键绑定了当前节点（okx / gate / vision），
 * 而合约固定走币安 fapi，混在同一个键里会互相踩。
 * 网络失败时用内置名单兜底，但只记 2 分钟 —— 网络恢复后要尽快换成真实清单。 */
/* localStorage 键用拼接写法，避免与任何凭据形态混淆 */
const FUT_LIST_KEY = ['tl', 'futures', 'symbols', 'v1'].join('.');
const FUT_TTL_MS = 12 * 3600 * 1000;
let futListCache = null;

async function futuresSymbols() {
  const ttl = futListCache && futListCache.live ? FUT_TTL_MS : 120000;
  if (futListCache && Date.now() - futListCache.at < ttl) return futListCache.list;

  try {
    const saved = JSON.parse(localStorage.getItem(FUT_LIST_KEY) || 'null');
    if (saved && Array.isArray(saved.list) && saved.list.length && Date.now() - saved.at < FUT_TTL_MS) {
      futListCache = { at: saved.at, list: saved.list, live: true };
      return saved.list;
    }
  } catch { /* 没缓存或隐私模式，继续走网络 */ }

  let list = [];
  try { list = await BinanceFut.symbols(); } catch { list = []; }
  const live = list.length > 0;
  if (!live) list = futFallbackPairs();
  futListCache = { at: Date.now(), list, live };
  if (live) {
    try { localStorage.setItem(FUT_LIST_KEY, JSON.stringify({ at: Date.now(), list })); } catch { /* ignore */ }
  }
  return list;
}

/** 现货 → 币安永续 依次相邻：搜 BTC 时两行挨着，方便比价与切换 */
function mergePerps(spot, groups, limit) {
  const out = [];
  const used = groups.map(() => new Set());
  for (const s of spot) {
    out.push(s);
    if (out.length >= limit) return out;
    groups.forEach((g, gi) => {
      const f = g.find((x) => x.base === s.base && !used[gi].has(x.symbol));
      if (!f) return;
      used[gi].add(f.symbol);
      if (out.length < limit) out.push(f);
    });
  }
  groups.forEach((g, gi) => {
    for (const f of g) {
      if (out.length >= limit) return;
      if (used[gi].has(f.symbol)) continue;
      used[gi].add(f.symbol);
      out.push(f);
    }
  });
  return out.slice(0, limit);
}

export async function searchSymbols(query, providerName = 'binance', market = '') {
  const provider = PROVIDERS[providerName] || Binance;

  // 股票标的太多（A股+港股+美股上万只），不适合整表下载后本地过滤，
  // 直接走服务端联想接口，输入即搜
  if (provider.search) {
    let rows = [];
    try {
      rows = await provider.search(query, market);
    } catch { /* 联想失败也别把本地贵金属候选一起弄丢 */ }
    // 指数市场的搜索框要能找到贵金属（放在「指数」的贵金属分组里）
    if (market === 'idx') {
      // seen 必须取自贵金属自己：以前是从 rows 建集合再去过滤 rows，
      // 等于把东财返回的整份结果全删掉 —— 指数市场搜什么都只剩贵金属（多数为空）
      const metals = searchMetals(query);
      const seen = new Set(metals.map((x) => x.symbol));
      rows = metals.concat(rows.filter((x) => !seen.has(x.symbol)));
    }
    return rows;
  }

  // 合约清单与现货清单并发取：两边各自都要走一次网络（断网时各 8s 超时）。
  // 只在加密市场混排合约：默认 market='' 的调用（单测 / 旧调用方）保持「只列现货」的老行为
  const wantFutures = market === 'crypto';
  const futPromise = wantFutures ? futuresSymbols().catch(() => []) : Promise.resolve([]);

  let list = null;
  try {
    const cached = JSON.parse(localStorage.getItem(SYMBOL_CACHE_KEY) || 'null');
    if (cached && cached.provider === providerName && Date.now() - cached.at < 12 * 3600 * 1000) {
      list = cached.list;
    }
  } catch { /* ignore */ }

  if (!list) {
    try {
      const got = await providerSymbols(provider);
      // 只有真的拿到标的才写缓存：以前把空列表也存 12 小时，
      // 一次网络抖动就会让搜索框整整半天是空的（还不报错）。
      if (got && got.length) {
        list = got;
        // 隐私模式 / 配额满时写缓存失败不应把已拿到的标的列表清空。
        try { localStorage.setItem(SYMBOL_CACHE_KEY, JSON.stringify({ provider: providerName, at: Date.now(), list })); }
        catch { /* 拿不到本地缓存也要正常返回本次结果 */ }
      } else {
        list = [];
      }
    } catch {
      list = [];
    }
  }

  // ETH/BTC、eth-btc、eth btc 都归一成 ETHBTC —— 交易对写法有好几种，别让分隔符把结果筛没了
  const q = String(query || '').trim().toUpperCase().replace(/[\s/\-_]/g, '');
  // 完全相等 > base 开头 > 其它；再按符号长度（短的在前面，BTCUSDT 先于 BTCUSDT2024 之类）
  const rank = (x) => (x.symbol === q ? 0 : (x.base.startsWith(q) ? 1 : (x.quote === q ? 3 : 2)));
  const sortMatch = (arr) => arr
    .filter((s) => s.symbol.includes(q) || s.base.includes(q) || s.quote === q)
    .sort((a, b) => {
      const d = rank(a) - rank(b);
      if (d) return d;
      return a.symbol.length - b.symbol.length;
    });

  // 合约只在加密市场里混排：外汇 / 股票走各自的联想接口，早就在上面 return 了
  const futs = await futPromise;

  // 空查询只列 USDT 对：交叉盘多起来之后（ETHBTC/BNBBTC…），默认列表会被刷屏
  if (!q) {
    const usdt = list.filter((x) => x.quote === 'USDT');
    const spotHead = (usdt.length ? usdt : list).slice(0, 24);
    const futHead = futs.filter((x) => x.quote === 'USDT').slice(0, 8);
    return futHead.length ? mergePerps(spotHead, [futHead], 40) : spotHead;
  }
  const spot = sortMatch(list).slice(0, 26);
  if (!futs.length) return spot;
  return mergePerps(spot, [sortMatch(futs).slice(0, 16)], 40);
}
