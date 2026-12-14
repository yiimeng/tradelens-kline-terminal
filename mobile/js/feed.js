/* 行情适配层（移动端）
 *
 * 与桌面版的差别：
 *   · 桌面版由 Electron 主进程代发请求，这里跑在浏览器里，受 CORS 与运营商网络影响，
 *     所以每个市场都有「多域名 + 代理」两级兜底；
 *   · 只保留看图需要的四件事：K 线、标的搜索、最新一根增量、离线缓存。
 *
 * 统一返回 { t(秒), o, h, l, c, v, q? }，q 为成交额（有就带）。
 */

import { fetchWithTimeout } from './util.js';
import {
  FX_PAIRS, matchForex, fxNameOf, fxDisplayCode,
  parseSinaForexDay, aggregateFx,
} from './forex.js';

const PROXY = '/api/proxy?u=';
const BARS_API = '/api/bars?';
const BARS_KEY_PREFIX = 'tl.k.';
/** 服务端目前只落日线 / 小时线（加密用 1h，东财系用 60m），其它周期仍走直连链 */
const SERVER_INTERVALS = new Set(['1d', '1h', '60m']);
const SERVER_LIMIT = 20000;

/* 部署平台用分享码做鉴权：首次带 ?sharecode= 访问会种 cookie，
 * 但主屏幕启动时可能没有 query，cookie 过期后代理会 403。
 * 所以把分享码存下来，每次都显式带上，不依赖 cookie。 */
let shareCode = '';
export function setShareCode(v) {
  shareCode = v ? String(v) : '';
}

const proxyUrl = (url) => `${PROXY}${encodeURIComponent(url)}${shareCode ? `&sharecode=${encodeURIComponent(shareCode)}` : ''}`;

/* ---------------- 标的目录 ---------------- */

const CRYPTO_NAMES = [
  ['BTC', '比特币'], ['ETH', '以太坊'], ['SOL', 'Solana'], ['BNB', '币安币'], ['XRP', '瑞波'],
  ['DOGE', '狗狗币'], ['ADA', '艾达币'], ['TRX', '波场'], ['AVAX', '雪崩'], ['LINK', 'Chainlink'],
  ['TON', 'Toncoin'], ['DOT', '波卡'], ['POL', 'Polygon'], ['SHIB', '柴犬'], ['LTC', '莱特币'],
  ['BCH', '比特现金'], ['NEAR', 'NEAR'], ['APT', 'Aptos'], ['ARB', 'Arbitrum'], ['OP', 'Optimism'],
  ['SUI', 'Sui'], ['SEI', 'Sei'], ['TIA', 'Celestia'], ['INJ', 'Injective'], ['PEPE', 'PEPE'],
  ['WIF', 'dogwifhat'], ['BONK', 'Bonk'], ['FLOKI', 'Floki'], ['RENDER', 'Render'], ['FET', 'Fetch.ai'],
  ['TAO', 'Bittensor'], ['AAVE', 'Aave'], ['UNI', 'Uniswap'], ['MKR', 'Maker'], ['CRV', 'Curve'],
  ['LDO', 'Lido'], ['ENA', 'Ethena'], ['EIGEN', 'EigenLayer'], ['JUP', 'Jupiter'], ['PYTH', 'Pyth'],
  ['WLD', 'Worldcoin'], ['ORDI', 'Ordinals'], ['STX', 'Stacks'], ['IMX', 'Immutable'], ['GRT', 'The Graph'],
  ['SAND', 'The Sandbox'], ['MANA', 'Decentraland'], ['AXS', 'Axie'], ['GALA', 'Gala'], ['THETA', 'Theta'],
  ['FIL', 'Filecoin'], ['ICP', 'ICP'], ['ETC', '以太经典'], ['XLM', '恒星币'], ['ALGO', 'Algorand'],
  ['VET', '唯链'], ['HBAR', 'Hedera'], ['ATOM', 'Cosmos'], ['KAS', 'Kaspa'], ['AR', 'Arweave'],
  ['RUNE', 'THORChain'], ['DYDX', 'dYdX'], ['SNX', 'Synthetix'], ['COMP', 'Compound'], ['ZEC', 'Zcash'],
  ['DASH', 'Dash'], ['XTZ', 'Tezos'], ['EGLD', 'MultiversX'], ['FLOW', 'Flow'], ['CHZ', 'Chiliz'],
  ['ONE', 'Harmony'], ['ZIL', 'Zilliqa'], ['IOTA', 'IOTA'], ['NEO', 'NEO'], ['QTUM', 'Qtum'],
  ['ENS', 'ENS'], ['BLUR', 'Blur'], ['APE', 'ApeCoin'], ['GMT', 'STEPN'], ['LPT', 'Livepeer'],
  ['ONDO', 'Ondo'], ['STRK', 'Starknet'], ['W', 'Wormhole'], ['ZK', 'zkSync'], ['AEVO', 'Aevo'],
  ['NOT', 'Notcoin'], ['DOGS', 'Dogs'], ['TONUSDT', 'Toncoin'], ['RAY', 'Raydium'], ['JTO', 'Jito'],
  ['MEME', 'Memecoin'], ['PENDLE', 'Pendle'], ['ETHFI', 'Ether.fi'], ['REZ', 'Renzo'], ['BB', 'BounceBit'],
];

export const CRYPTO_CATALOG = CRYPTO_NAMES
  .filter(([s]) => s !== 'TONUSDT')
  .map(([base, cn]) => ({
    id: `crypto:${base}USDT`,
    name: `${base}/USDT`,
    cn,
    kind: 'crypto',
    provider: 'auto',
    base,
    quote: 'USDT',
    sym: `${base}USDT`,
  }));

/** 外汇标的：id 沿用 em:<secid>，直接复用东财 K 线取数（fqt=0，价格 4 位小数） */
export const FOREX_CATALOG = FX_PAIRS.map(([code, name, market]) => ({
  id: `em:${market}.${code}`,
  name: fxDisplayCode(code),
  cn: name,
  kind: 'fx',
  provider: 'eastmoney',
  secid: `${market}.${code}`,
  code,
  fqt: 0,
  digits: 4,
}));

/** 常用标的（首次打开的自选） */
export const DEFAULT_WATCH = [
  'crypto:BTCUSDT',
  'crypto:ETHUSDT',
  'crypto:SOLUSDT',
  'em:1.600519',
  'em:1.000001',
  'em:105.AAPL',
  'em:105.NVDA',
  'em:119.EURUSD',
  'em:119.USDJPY',
  'em:133.USDCNH',
];

/** 内置几个非加密标的，保证没有网络搜索时也能进图表 */
export const BUILTIN_SYMBOLS = {
  'em:1.600519': { id: 'em:1.600519', name: '贵州茅台', kind: 'cn', provider: 'eastmoney', secid: '1.600519', code: '600519' },
  'em:1.000001': { id: 'em:1.000001', name: '上证指数', kind: 'idx', provider: 'eastmoney', secid: '1.000001', code: '000001' },
  'em:105.AAPL': { id: 'em:105.AAPL', name: '苹果 AAPL', kind: 'us', provider: 'eastmoney', secid: '105.AAPL', code: 'AAPL' },
  'em:105.NVDA': { id: 'em:105.NVDA', name: '英伟达 NVDA', kind: 'us', provider: 'eastmoney', secid: '105.NVDA', code: 'NVDA' },
  'em:105.TSLA': { id: 'em:105.TSLA', name: '特斯拉 TSLA', kind: 'us', provider: 'eastmoney', secid: '105.TSLA', code: 'TSLA' },
};

/* ---------------- 周期 ---------------- */

export const INTERVALS = [
  { id: '1m', label: '1m' },
  { id: '5m', label: '5m' },
  { id: '15m', label: '15m' },
  { id: '30m', label: '30m' },
  { id: '60m', label: '60m' },
  { id: '1h', label: '1H' },
  { id: '4h', label: '4H' },
  { id: '1d', label: '1D' },
  { id: '1w', label: '1W' },
  { id: '1M', label: '1M' },
];

export const INTERVALS_BY_KIND = {
  crypto: ['1m', '5m', '15m', '30m', '1h', '4h', '1d', '1w'],
  cn: ['1m', '5m', '15m', '30m', '60m', '1d', '1w', '1M'],
  idx: ['1m', '5m', '15m', '30m', '60m', '1d', '1w', '1M'],
  us: ['1m', '5m', '15m', '30m', '60m', '1d', '1w', '1M'],
  hk: ['1m', '5m', '15m', '30m', '60m', '1d', '1w', '1M'],
  fx: ['1m', '5m', '15m', '30m', '60m', '1d', '1w', '1M'],
};

export const intervalsFor = (kind) => INTERVALS_BY_KIND[kind] || INTERVALS_BY_KIND.crypto;

/* ---------------- 网络 ---------------- */

/** 直连优先，失败走本站代理（代理只接受行情域名白名单，见 server.mjs）
 *
 * 交易所接口大多不回 Access-Control-Allow-Origin，浏览器直连会被 CORS 拦。
 * 第一次撞上就记住「走代理」，后续不再浪费一次往返；网络环境变化时用户
 * 点一次刷新即可重新判断（见 resetProxyHint）。 */
const PROXY_FLAG = 'tl.prefer.proxy';
let preferProxy = (() => {
  try { return localStorage.getItem(PROXY_FLAG) === '1'; } catch { return false; }
})();

export function resetProxyHint() {
  preferProxy = false;
  try { localStorage.removeItem(PROXY_FLAG); } catch { /* ignore */ }
}

async function fetchJSONDirect(url, timeout) {
  const res = await fetchWithTimeout(url, timeout, { headers: { Accept: 'application/json' } });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

async function fetchJSONProxy(url, timeout) {
  const res = await fetchWithTimeout(proxyUrl(url), timeout + 4000, {
    headers: { Accept: 'application/json' },
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

async function getJSON(url, { timeout = 8000, direct = true } = {}) {
  const order = direct ? (preferProxy ? ['proxy', 'direct'] : ['direct', 'proxy']) : ['proxy'];
  let err = null;
  for (const mode of order) {
    try {
      return mode === 'direct'
        ? await fetchJSONDirect(url, timeout)
        : await fetchJSONProxy(url, timeout);
    } catch (e) {
      err = e;
      if (mode === 'direct') {
        const msg = String(e && e.message);
        if (e instanceof TypeError || /Failed to fetch|NetworkError|Load failed|CORS/i.test(msg)) {
          preferProxy = true;
          try { localStorage.setItem(PROXY_FLAG, '1'); } catch { /* ignore */ }
        }
      } else if (preferProxy) {
        // 代理也不通（例如部署机所在网络拿不到该交易所），下次改回直连，别把整条链堵死
        preferProxy = false;
        try { localStorage.removeItem(PROXY_FLAG); } catch { /* ignore */ }
      }
    }
  }
  throw err || new Error('network error');
}

const okBars = (bars) => Array.isArray(bars) && bars.length > 0 && bars.every((b) => Number.isFinite(b.c));

function dedupeSort(bars) {
  const seen = new Set();
  const out = [];
  for (const b of bars) {
    if (!b || !Number.isFinite(b.t) || !Number.isFinite(b.c)) continue;
    if (seen.has(b.t)) continue;
    seen.add(b.t);
    out.push(b);
  }
  out.sort((a, b) => a.t - b.t);
  return out;
}

/* ---------------- 加密 ---------------- */

const BN_HOSTS = [
  'https://data-api.binance.vision',
  'https://api.binance.com',
  'https://api1.binance.com',
  'https://api2.binance.com',
];
const BN_HOST_KEY = 'tl.bn.host';

function orderHosts(hosts, key) {
  let preferred = '';
  try { preferred = localStorage.getItem(key) || ''; } catch { /* ignore */ }
  const idx = hosts.indexOf(preferred);
  if (idx <= 0) return hosts;
  return [hosts[idx], ...hosts.slice(0, idx), ...hosts.slice(idx + 1)];
}

function rememberHost(key, host) {
  try { localStorage.setItem(key, host); } catch { /* ignore */ }
}

async function binanceBars(sym, interval, limit) {
  const ticker = sym.sym || sym.id;
  let lastErr = null;
  for (const host of orderHosts(BN_HOSTS, BN_HOST_KEY)) {
    try {
      const url = `${host}/api/v3/klines?symbol=${ticker}&interval=${interval}&limit=${limit}`;
      const rows = await getJSON(url, { timeout: 5000 });
      const bars = (rows || []).map((r) => ({
        t: Math.floor(Number(r[0]) / 1000),
        o: +r[1], h: +r[2], l: +r[3], c: +r[4], v: +r[5], q: +r[7],
      }));
      if (!okBars(bars)) throw new Error('empty');
      rememberHost(BN_HOST_KEY, host);
      return { bars: dedupeSort(bars), provider: 'binance' };
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr || new Error('binance unavailable');
}

const OKX_HOSTS = ['https://www.okx.com', 'https://aws.okx.com'];
const OKX_BAR = { '1m': '1m', '5m': '5m', '15m': '15m', '30m': '30m', '1h': '1H', '4h': '4H', '1d': '1D', '1w': '1W' };

async function okxBars(sym, interval, limit) {
  const bar = OKX_BAR[interval];
  if (!bar) throw new Error('okx interval');
  const inst = String(sym.sym || sym.id).replace(/USDT$/, '') + '-USDT';
  let lastErr = null;
  for (const host of OKX_HOSTS) {
    try {
      const n = Math.min(300, limit);
      const url = `${host}/api/v5/market/history-candles?instId=${inst}&bar=${bar}&limit=${n}`;
      const json = await getJSON(url, { timeout: 5000 });
      const rows = (json && json.data) || [];
      const bars = rows.map((r) => ({
        t: Math.floor(Number(r[0]) / 1000),
        o: +r[1], h: +r[2], l: +r[3], c: +r[4], v: +r[5], q: +r[6],
      }));
      if (!okBars(bars)) throw new Error('empty');
      return { bars: dedupeSort(bars), provider: 'okx' };
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr || new Error('okx unavailable');
}

const GATE_INTERVAL = { '1m': '1m', '5m': '5m', '15m': '15m', '30m': '30m', '1h': '1h', '4h': '4h', '1d': '1d', '1w': '7d' };

async function gateBars(sym, interval, limit) {
  const gi = GATE_INTERVAL[interval];
  if (!gi) throw new Error('gate interval');
  const pair = String(sym.sym || sym.id).replace(/USDT$/, '') + '_USDT';
  const n = Math.min(1000, limit);
  const url = `https://api.gateio.ws/api/v4/spot/candlesticks?currency_pair=${pair}&interval=${gi}&limit=${n}`;
  const rows = await getJSON(url, { timeout: 6000 });
  // Gate 行序：[时间, 计价币成交额, 收, 高, 低, 开, 基础币成交量, 是否收线]
  const bars = (rows || []).map((r) => ({
    t: Math.floor(Number(r[0])),
    o: +r[5], h: +r[3], l: +r[4], c: +r[2], v: +r[6], q: +r[1],
  }));
  if (!okBars(bars)) throw new Error('empty');
  return { bars: dedupeSort(bars), provider: 'gate' };
}

/* ---------------- 东财（A股 / 美股 / 港股 / 指数） ---------------- */

const EM_KLT = { '1m': 1, '5m': 5, '15m': 15, '30m': 30, '60m': 60, '1d': 101, '1w': 102, '1M': 103 };

/** 东财给的是北京时间字符串；统一转成秒级时间戳 */
function emTimeToSec(s) {
  const str = String(s).trim();
  const m = str.match(/^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2}))?/);
  if (!m) return NaN;
  const y = +m[1];
  const mo = +m[2];
  const d = +m[3];
  const hh = m[4] ? +m[4] : 0;
  const mi = m[5] ? +m[5] : 0;
  return Math.floor(Date.UTC(y, mo - 1, d, hh, mi) / 1000 - 8 * 3600);
}

/**
 * 1 分钟线：东财 kline 的 klt=1 已下线（rc=0 但 klines 恒空），改走分时接口 trends2。
 * 字段：时间,开(恒 0),收,高,低,量,额,均价 —— 开价用上一根收盘补；
 * 盘前会多一根未来时间的占位（09:30、量 0），必须滤掉，否则图上多出今天的假 K 线。
 */
async function emTrendsBars(sym, limit) {
  const pull = async (ndays) => {
    const url = 'https://push2his.eastmoney.com/api/qt/stock/trends2/get'
      + `?secid=${encodeURIComponent(sym.secid)}`
      + '&fields1=f1,f2,f3,f4,f5,f6,f7,f8'
      + '&fields2=f51,f52,f53,f54,f55,f56,f57,f58'
      + `&ndays=${ndays}&iscr=0`;
    const json = await getJSON(url, { timeout: 8000 });
    const data = json && json.data;
    const rows = (data && data.trends) || [];
    const now = Math.floor(Date.now() / 1000);
    const out = [];
    let prev = null;
    for (const line of rows) {
      const p = String(line).split(',');
      const t = emTimeToSec(p[0]);
      const c = +p[2];
      if (!Number.isFinite(t) || !Number.isFinite(c)) continue;
      if (t > now + 60) continue;
      const o = prev != null ? prev : c;
      out.push({ t, o, c, h: +p[3] || c, l: +p[4] || c, v: +p[5] || 0, q: +p[6] || 0 });
      prev = c;
    }
    return { bars: out, data };
  };
  // ndays=1 在盘前只有当天那根占位，过滤后为空 → 至少 2 天，仍空再拉满 5 天
  let r = await pull(limit <= 480 ? 2 : 5);
  if (!r.bars.length) r = await pull(5);
  if (!okBars(r.bars)) throw new Error('empty');
  return {
    bars: dedupeSort(r.bars).slice(-limit),
    provider: 'eastmoney',
    digits: Number.isFinite(r.data && r.data.decimal) ? r.data.decimal : undefined,
    name: r.data && r.data.name,
  };
}

async function emBars(sym, interval, limit) {
  // 东财外汇的 klt=1 仍返回 1 分钟 K 线（最近约 1439 根），只有股票才需要走分时接口
  if (interval === '1m' && sym.kind !== 'fx') return emTrendsBars(sym, limit);
  const klt = EM_KLT[interval];
  if (!klt) throw new Error('eastmoney interval');
  const fqt = sym.fqt === undefined ? 1 : sym.fqt;
  const url = 'https://push2his.eastmoney.com/api/qt/stock/kline/get'
    + `?secid=${encodeURIComponent(sym.secid)}`
    + '&fields1=f1,f2,f3,f4,f5,f6&fields2=f51,f52,f53,f54,f55,f56,f57'
    + `&klt=${klt}&fqt=${fqt}&end=20500101&lmt=${Math.min(1000, limit)}`;
  const json = await getJSON(url, { timeout: 8000 });
  const data = json && json.data;
  if (!data || !Array.isArray(data.klines)) throw new Error('no data');
  const bars = data.klines.map((line) => {
    const p = String(line).split(',');
    return {
      t: emTimeToSec(p[0]),
      o: +p[1], c: +p[2], h: +p[3], l: +p[4], v: +p[5], q: +p[6],
    };
  }).filter((b) => Number.isFinite(b.t) && Number.isFinite(b.c));
  if (!okBars(bars)) throw new Error('empty');
  return {
    bars: dedupeSort(bars),
    provider: 'eastmoney',
    digits: Number.isFinite(data.decimal) ? data.decimal : undefined,
    name: data.name,
  };
}

/* ---------------- 新浪外汇（日线长历史兜底） ---------------- */

const SINA_FX_URL = 'https://vip.stock.finance.sina.com.cn/forex/api/jsonp.php/var%20_d/NewForexService.getDayKLine';
const sinaFxCache = new Map();

/** 新浪的 JSONP 文本没有 CORS 头，直接走本站代理（白名单见 server.mjs） */
async function getText(url, { timeout = 8000 } = {}) {
  const res = await fetchWithTimeout(proxyUrl(url), timeout + 4000, {
    headers: { Accept: '*/*' },
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.text();
}

async function sinaFxBars(sym, interval, limit) {
  if (!['1d', '1w', '1M'].includes(interval)) throw new Error('sina fx interval');
  const code = sym.code || sym.secid.split('.')[1];
  let hit = sinaFxCache.get(code);
  if (!hit || Date.now() - hit.at > 6 * 3600 * 1000) {
    const text = await getText(`${SINA_FX_URL}?symbol=${encodeURIComponent(code)}`);
    const daily = parseSinaForexDay(text);
    if (!daily.length) throw new Error('empty');
    hit = { at: Date.now(), daily };
    sinaFxCache.set(code, hit);
  }
  const bars = interval === '1d' ? hit.daily : aggregateFx(hit.daily, interval);
  return {
    bars: dedupeSort(bars).slice(-limit),
    provider: 'sinaforex', digits: 4, name: fxNameOf(code),
  };
}

/* ---------------- 服务端长历史（/api/bars） ---------------- */

/**
 * 服务端把近 2 年日线/小时线落盘后，客户端优先读它：不用每次跨境翻页，
 * 也能拿到直连源给不了的长历史。服务端没磁盘 / 上游断 / 超时都会失败，
 * 由 fetchBars 静默回落到下面的直连链，首屏不能因为落库功能挂掉。
 */
async function fetchServerBars(sym, interval, limit = SERVER_LIMIT, opt = {}) {
  const p = new URLSearchParams({ symbol: sym.id, interval, limit: String(limit) });
  if (opt.invalidate) p.set('invalidate', '1');
  const url = `${BARS_API}${p.toString()}${shareCode ? `&sharecode=${encodeURIComponent(shareCode)}` : ''}`;
  // 首次回填可能翻十几页，给足超时；超时交给下层直连，不卡住首屏
  const res = await fetchWithTimeout(url, 15000, { headers: { Accept: 'application/json' } });
  if (!res.ok) throw new Error(`server HTTP ${res.status}`);
  const j = await res.json();
  if (!j || !j.ok || !Array.isArray(j.bars) || !j.bars.length) throw new Error('server empty');
  const bars = j.bars.map((r) => ({ t: r[0], o: r[1], h: r[2], l: r[3], c: r[4], v: r[5], q: r[6] }));
  if (!okBars(bars)) throw new Error('server bad bars');
  // 长历史只留在内存里：localStorage 仍由 saveBars 存最后 500 根做离线占位
  return { bars: dedupeSort(bars), provider: 'server' };
}

/* ---------------- 对外：取 K 线 ---------------- */

const PROVIDER_CHAIN = {
  crypto: [binanceBars, gateBars, okxBars],
  fx: [emBars, sinaFxBars],
};

/**
 * @param {object} sym 标的
 * @param {string} interval
 * @param {number} limit
 * @param {{only?:string}} opt only: 指定单一源（增量刷新时沿用上次成功的源）
 */
export async function fetchBars(sym, interval, limit = 500, opt = {}) {
  // 服务端长历史优先。指定了别的单一源（增量轮询沿用上次成功源）时尊重选择；
  // 服务端不可用时静默回落，绝不能让「落库」把首屏拖失败。
  if (SERVER_INTERVALS.has(interval) && !opt.noServer && (!opt.only || opt.only === 'server')) {
    try {
      const want = opt.only === 'server' ? limit : SERVER_LIMIT;
      const res = await fetchServerBars(sym, interval, want, opt);
      return { ...res, symbol: sym, interval };
    } catch { /* 落到下面的直连链 */ }
  }
  // 手动刷新要绕过新浪日线的 6 小时内存缓存
  if (opt.invalidate) sinaFxCache.clear();
  let chain = PROVIDER_CHAIN[sym.kind] || [emBars];
  // 新浪外汇只有日/周/月：分钟周期不把它放进降级链，否则东财真正失败时
  // 会被「sina fx interval」这条不相干的报错盖掉
  if (sym.kind === 'fx' && !['1d', '1w', '1M'].includes(interval)) {
    chain = chain.filter((fn) => fn !== sinaFxBars);
  }
  const named = {
    binance: binanceBars, gate: gateBars, okx: okxBars,
    eastmoney: emBars, sinaforex: sinaFxBars,
  };
  let list = chain;
  if (opt.only && named[opt.only]) list = [named[opt.only], ...chain.filter((f) => f !== named[opt.only])];

  let lastErr = null;
  for (const fn of list) {
    try {
      const res = await fn(sym, interval, limit);
      return { ...res, symbol: sym, interval };
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr || new Error('所有数据源都不可用');
}

/** 增量：只取最后几根，合并到已有序列（避免每次轮询拉 500 根） */
export function mergeBars(oldBars, fresh) {
  if (!Array.isArray(oldBars) || oldBars.length === 0) return fresh.slice();
  if (!Array.isArray(fresh) || fresh.length === 0) return oldBars.slice();
  const out = oldBars.slice();
  const map = new Map(out.map((b, i) => [b.t, i]));
  for (const b of fresh) {
    const i = map.get(b.t);
    if (i === undefined) {
      if (!out.length || b.t > out[out.length - 1].t) out.push(b);
    } else {
      out[i] = b;
    }
  }
  out.sort((a, b) => a.t - b.t);
  return out;
}

/* ---------------- 离线缓存 ---------------- */

const cacheKey = (sym, interval) => `${BARS_KEY_PREFIX}${sym.id}.${interval}`;

export function saveBars(sym, interval, bars, provider) {
  try {
    const trimmed = bars.slice(-500);
    localStorage.setItem(cacheKey(sym, interval), JSON.stringify({ ts: Date.now(), provider, bars: trimmed }));
  } catch { /* 配额满就放弃缓存，不影响使用 */ }
}

export function loadCachedBars(sym, interval) {
  try {
    const raw = localStorage.getItem(cacheKey(sym, interval));
    if (!raw) return null;
    const obj = JSON.parse(raw);
    if (!obj || !Array.isArray(obj.bars) || !obj.bars.length) return null;
    return obj;
  } catch {
    return null;
  }
}

/** 只保留最近 24 个 key，防止 localStorage 被撑爆 */
export function pruneCache() {
  try {
    const keys = [];
    for (let i = 0; i < localStorage.length; i += 1) {
      const k = localStorage.key(i);
      if (k && k.startsWith(BARS_KEY_PREFIX)) keys.push(k);
    }
    if (keys.length <= 24) return;
    const withTs = keys.map((k) => {
      let ts = 0;
      try { ts = JSON.parse(localStorage.getItem(k)).ts || 0; } catch { /* ignore */ }
      return { k, ts };
    }).sort((a, b) => b.ts - a.ts);
    withTs.slice(24).forEach(({ k }) => localStorage.removeItem(k));
  } catch { /* ignore */ }
}

export function clearCache() {
  try {
    const keys = [];
    for (let i = 0; i < localStorage.length; i += 1) {
      const k = localStorage.key(i);
      if (k && k.startsWith(BARS_KEY_PREFIX)) keys.push(k);
    }
    keys.forEach((k) => localStorage.removeItem(k));
  } catch { /* ignore */ }
}

/* ---------------- 搜索 ---------------- */

const EM_SUGGEST = 'https://searchapi.eastmoney.com/api/suggest/get'
  + '?type=14&token=D43BF722C8E33BDC906FB84D85E326E8&count=14&input=';

const EM_CLASS_KIND = {
  AStock: 'cn',
  UsStock: 'us',
  HKStock: 'hk',
  Index: 'idx',
  BStock: 'cn',
  FOREX: 'fx',
};

const EM_CLASS_LABEL = {
  cn: 'A股',
  us: '美股',
  hk: '港股',
  idx: '指数',
  fx: '外汇',
};

/** 本地加密目录匹配（不依赖网络，秒出） */
export function matchCrypto(q) {
  const s = String(q || '').trim().toUpperCase();
  if (!s) return [];
  return CRYPTO_CATALOG
    .filter((c) => c.base.startsWith(s) || c.cn.toUpperCase().includes(s) || c.sym.includes(s))
    .slice(0, 8);
}

/** 把用户输入当代码直接试：BTC → BTCUSDT，ETHBTC 保持原样 */
export function guessCryptoSymbol(q) {
  const s = String(q || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (!s) return null;
  if (/(USDT|USDC|BTC|ETH|BNB)$/.test(s)) return s;
  return `${s}USDT`;
}

export async function searchSymbols(q) {
  const query = String(q || '').trim();
  if (!query) return [];
  const out = [];
  const seen = new Set();

  for (const c of matchCrypto(query)) {
    out.push(c);
    seen.add(c.id);
  }

  for (const [code, name, market] of matchForex(query, 10)) {
    const id = `em:${market}.${code}`;
    if (seen.has(id)) continue;
    seen.add(id);
    out.push({
      id, name: fxDisplayCode(code), cn: `${name} · 外汇`,
      kind: 'fx', provider: 'eastmoney', secid: `${market}.${code}`,
      code, fqt: 0, digits: 4,
    });
  }

  // 输入像代码（全字母数字）时，给一个「直接看 XXXUSDT」的兜底
  const guess = guessCryptoSymbol(query);
  if (guess && /^[A-Z0-9]{3,20}$/.test(guess) && !seen.has(`crypto:${guess}`)) {
    const exists = CRYPTO_CATALOG.some((c) => c.sym === guess);
    if (!exists) {
      out.push({
        id: `crypto:${guess}`,
        name: `${guess.replace(/USDT$/, '')}/USDT`,
        cn: '按代码尝试',
        kind: 'crypto',
        provider: 'auto',
        base: guess.replace(/USDT$/, ''),
        quote: 'USDT',
        sym: guess,
        tentative: true,
      });
    }
  }

  try {
    const url = `${EM_SUGGEST}${encodeURIComponent(query)}`;
    // searchapi 不回 CORS 头，直连必失败，直接走代理省一次往返
    const json = await getJSON(url, { timeout: 6000, direct: false });
    const rows = (json && json.QuotationCodeTable && json.QuotationCodeTable.Data) || [];
    for (const r of rows) {
      const kind = EM_CLASS_KIND[r.Classify];
      if (!kind || !r.QuoteID) continue;
      const id = `em:${r.QuoteID}`;
      if (seen.has(id)) continue;
      seen.add(id);
      out.push({
        id,
        name: kind === 'fx' ? fxDisplayCode(r.Code)
          : (kind === 'us' || kind === 'hk' ? `${r.Name} ${r.Code}` : r.Name),
        cn: `${r.Code} · ${EM_CLASS_LABEL[kind]}`,
        kind,
        provider: 'eastmoney',
        secid: r.QuoteID,
        code: r.Code,
        ...(kind === 'fx' ? { fqt: 0, digits: 4 } : {}),
      });
    }
  } catch { /* 东财搜索不可用时，加密结果仍然可用 */ }

  return out;
}

/* ---------------- 头部报价 ---------------- */

/** 24 小时涨跌：优先用 24h 前的收盘，找不到就用前一根 */
export function changePct(bars, interval) {
  if (!Array.isArray(bars) || bars.length < 2) return null;
  const last = bars[bars.length - 1];
  let ref = null;
  if (interval === '1d' || interval === '1w' || interval === '1M') {
    ref = bars[bars.length - 2].c;
  } else {
    const target = last.t - 86400;
    for (let i = bars.length - 2; i >= 0; i -= 1) {
      if (bars[i].t <= target) { ref = bars[i].c; break; }
    }
    if (ref === null) ref = bars[bars.length - 2].c;
  }
  if (!ref) return null;
  return ((last.c - ref) / ref) * 100;
}

export const KIND_LABEL = {
  crypto: '加密', cn: 'A股', us: '美股', hk: '港股', idx: '指数', fx: '外汇',
};
