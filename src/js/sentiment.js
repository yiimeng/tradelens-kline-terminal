/* 环境指标：美股波动率（VIX）、比特币恐惧贪婪指数、ahr999
 *
 * 三个都是「当前状态」而不是时间序列，所以只取最新值 + 前值，10 分钟缓存。
 *
 * 数据源：
 *   · VIX      → CBOE 官方 CSV（全历史，国内可达）；Yahoo 兜底
 *   · 恐惧贪婪 → alternative.me 官方 API（limit=2 拿今天和昨天）
 *   · ahr999   → 自己算：BTC 日线（币安 .vision，国内可达）+ 200 日均线 + 指数增长拟合
 *
 * Yahoo 在国内会 403，所以这两个都换成了「能用直连源就不用 Yahoo」的顺序。
 */

const CACHE_KEY = 'tl.sentiment.v2';
const CACHE_MS = 10 * 60 * 1000;

async function getJSON(url) {
  if (window.native && window.native.apiGet) {
    const res = await window.native.apiGet(url);
    if (!res || !res.ok) throw new Error(`HTTP ${res ? res.status : 0}`);
    return JSON.parse(res.body);
  }
  const r = await fetch(url);
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return r.json();
}

/** 取 [时间戳, 收盘] 序列 */
async function fetchCloses(sym, range = '1mo') {
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(sym)}`
    + `?range=${range}&interval=1d`;
  const j = await getJSON(url);
  const res = j && j.chart && j.chart.result && j.chart.result[0];
  if (!res) throw new Error('no result');
  const ts = res.timestamp || [];
  const closes = (res.indicators.quote[0] || {}).close || [];
  const rows = [];
  for (let i = 0; i < ts.length; i += 1) {
    if (Number.isFinite(closes[i])) rows.push([ts[i], closes[i]]);
  }
  if (!rows.length) throw new Error('empty');
  return rows;
}

/* ---------------------------------------------------------------- ahr999 */

const GENESIS = Math.floor(Date.parse('2009-01-03T00:00:00Z') / 1000);

/**
 * ahr999（九神指数）= （价格 / 200 日均线）×（价格 / 指数增长估值）
 *   拟合估值 = 10^(5.84 × log10(自 2009-01-03 起的天数) − 17.01)
 *
 * 含义：< 0.45 抄底区，0.45 ~ 1.2 定投区，> 1.2 高估（停止定投）。
 * 用真实历史核对过：2018-12 底部 0.27、2020-03 崩盘 0.24、2021-04 顶部 5.92、
 * 2022-11 FTX 底部 0.26，和公认区间一致。
 */
export function ahr999(price, ma200, ts) {
  if (!(price > 0) || !(ma200 > 0)) return null;
  const days = Math.floor((ts - GENESIS) / 86400);
  if (days < 200) return null;
  const growth = 10 ** (5.84 * Math.log10(days) - 17.01);
  if (!(growth > 0)) return null;
  return (price / ma200) * (price / growth);
}

/** 按 ahr999 数值给区间标签与颜色（红=贵、绿=便宜，和全站「红热绿冷」一致） */
export function ahrZone(v) {
  if (v == null) return { label: '—', color: 'var(--muted)' };
  if (v < 0.45) return { label: '抄底区', color: '#089981' };
  if (v <= 1.2) return { label: '定投区', color: '#3b82f6' };
  return { label: '高估区', color: '#f23645' };
}

/**
 * 恐惧贪婪的颜色：**照 alternative.me 官方仪表盘** —— 恐惧偏红、贪婪偏绿。
 * 官方页面上同一档「Greed」在 57 和 70 用的也不是一个色，说明是随数值连续的色相带，
 * 这里就按实测到的三个锚点做线性插值（50 = #dfce60、70 ≈ #9bbe44 与官方一致）。
 */
const FNG_ANCHORS = [
  [0, { h: 0, s: 0.70, l: 0.45 }],      // 极度恐惧：深红
  [25, { h: 20, s: 0.70, l: 0.48 }],    // 恐惧：橙红
  [50, { h: 52, s: 0.66, l: 0.625 }],   // 中性：官方 #dfce60
  [70, { h: 77, s: 0.48, l: 0.506 }],   // 贪婪：官方 #9bbe44
  [100, { h: 114, s: 0.45, l: 0.42 }],  // 极度贪婪：绿
];

export function fngColor(v) {
  if (v == null || Number.isNaN(v)) return 'var(--muted)';
  const x = Math.max(0, Math.min(100, v));
  for (let i = 1; i < FNG_ANCHORS.length; i += 1) {
    const [x1, c1] = FNG_ANCHORS[i];
    if (x <= x1) {
      const [x0, c0] = FNG_ANCHORS[i - 1];
      const t = (x - x0) / (x1 - x0 || 1);
      const h = c0.h + (c1.h - c0.h) * t;
      const s = c0.s + (c1.s - c0.s) * t;
      const l = c0.l + (c1.l - c0.l) * t;
      return `hsl(${h.toFixed(0)}, ${(s * 100).toFixed(0)}%, ${(l * 100).toFixed(0)}%)`;
    }
  }
  return 'hsl(114, 45%, 42%)';
}

/** 恐惧贪婪的分档（文字标签用官方那五档，颜色用 fngColor 的连续色相带） */
export function fngZone(v) {
  if (v == null) return { label: '—', color: 'var(--muted)' };
  const color = fngColor(v);
  if (v <= 24) return { label: '极度恐惧', color };
  if (v <= 44) return { label: '恐惧', color };
  if (v <= 55) return { label: '中性', color };
  if (v <= 75) return { label: '贪婪', color };
  return { label: '极度贪婪', color };
}

/** VIX 分档：越高越恐慌 */
export function vixZone(v) {
  if (v == null) return { label: '—', color: 'var(--muted)' };
  if (v < 15) return { label: '平静', color: '#089981' };
  if (v < 20) return { label: '正常', color: '#3b82f6' };
  if (v < 28) return { label: '紧张', color: '#e0a33e' };
  if (v < 40) return { label: '恐慌', color: '#f23645' };
  return { label: '极度恐慌', color: '#b3202c' };
}

/* ------------------------------------------------------------ 历史序列 */
/* 副图指标要的是「整条时间序列」而不是当前值，所以单独一套缓存：
 *   VIX  1990 年起全历史日线
 *   F&G  2018-02 起（官方 API limit=0 给全量）
 *   ahr999 用 BTC 全历史日线自己逐日算（需要 200 日均线） */

const SERIES_KEY = 'tl.sentiment.series.v2';
const SERIES_MS = 6 * 3600 * 1000;
let LIVE_SERIES = null;

/** 按时间区间取日线（range=max 会退化成月频，必须用 period1/period2） */
const BN_VISION = 'https://data-api.binance.vision';
const LBANK_REST = 'https://api.lbkex.com/v2';
const CBOE_VIX = 'https://cdn.cboe.com/api/global/us_indices/daily_prices/VIX_History.csv';

async function getText(url) {
  if (window.native && window.native.apiGet) {
    const res = await window.native.apiGet(url);
    if (!res || !res.ok) throw new Error(`HTTP ${res ? res.status : 0}`);
    return res.body;
  }
  const r = await fetch(url);
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return r.text();
}

/**
 * CBOE 官方的 VIX 全历史 CSV（1990 起，每天一行 `DATE,OPEN,HIGH,LOW,CLOSE`）。
 * Yahoo 在国内 403，这个是直连可达的。
 */
async function fetchVixCboe() {
  const text = await getText(CBOE_VIX);
  const out = [];
  for (const line of String(text).split('\n')) {
    const [d, , , , c] = line.trim().split(',');
    if (!d || !c || d === 'DATE') continue;
    const [mm, dd, yyyy] = d.split('/').map(Number);
    if (!mm || !dd || !yyyy) continue;
    const t = Math.floor(Date.UTC(yyyy, mm - 1, dd) / 1000);
    const v = Number(c);
    if (Number.isFinite(t) && Number.isFinite(v)) out.push([t, v]);
  }
  if (out.length < 100) throw new Error('CBOE 返回为空');
  return out;
}

/**
 * 币安日线（.vision 国内可达），往回翻页直到覆盖 fromTs。
 * 每页单独 try：币安这阵子单次要 5~12 秒，翻 6 页容易中途掉链子，
 * 掉一页就用手上已有的（够 300 根就行），别整条序列作废。
 */
async function fetchBinanceDaily(symbol, fromTs) {
  const out = new Map();
  let endTime = Date.now();
  for (let page = 0; page < 4; page += 1) {
    let rows;
    try {
      rows = await getJSON(`${BN_VISION}/api/v3/klines?symbol=${symbol}`
        + `&interval=1d&limit=1000&endTime=${endTime}`);
    } catch { break; }
    if (!Array.isArray(rows) || !rows.length) break;
    for (const r of rows) out.set(Math.round(+r[0] / 1000), +r[4]);
    const oldest = Math.round(+rows[0][0] / 1000);
    if (oldest <= fromTs) break;
    endTime = oldest * 1000 - 1;
  }
  if (out.size < 300) throw new Error('币安日线太少');
  return [...out].sort((a, b) => a[0] - b[0]);
}

/** Gate 现货日线兜底：行是 [t, 计价额, 收盘, 高, 低, 开, 基础量, 收线]，收盘在下标 2 */
async function fetchGateDaily(pair, fromTs) {
  const out = new Map();
  let to = Math.floor(Date.now() / 1000);
  for (let page = 0; page < 4; page += 1) {
    let rows;
    try {
      rows = await getJSON(`https://api.gateio.ws/api/v4/spot/candlesticks`
        + `?currency_pair=${pair}&interval=1d&limit=1000&to=${to}`);
    } catch { break; }
    if (!Array.isArray(rows) || !rows.length) break;
    for (const r of rows) {
      const t = Number(r[0]);
      const c = Number(r[2]);
      if (Number.isFinite(t) && c > 0) out.set(t, c);
    }
    const oldest = Math.min(...rows.map((r) => +r[0]));
    if (oldest <= fromTs) break;
    to = oldest - 1;
  }
  if (out.size < 300) throw new Error('Gate 日线太少');
  return [...out].sort((a, b) => a[0] - b[0]);
}

/**
 * 新浪「全球期货」的 VX —— **VIX 恐慌指数期货**的日线。
 *
 * 为什么用它：CBOE 的官方 CSV（cdn.cboe.com）和 Yahoo 在国内都不通，
 * 而新浪这个是国内直连、一次返回全历史（2018-05 起 2180 根）。
 *
 * 口径差异要记着：VX 是**期货**不是现货指数，期货会带 contango / backwardation，
 * 和 VIX 现货能差几个点。但趋势一致，做技术判断够用；UI 上标「VIX 期货」别含糊。
 */
async function fetchSinaVx() {
  const url = 'https://stock.finance.sina.com.cn/futures/api/jsonp.php/var%20_VX='
    + '/GlobalFuturesService.getGlobalFuturesDailyKLine?symbol=VX';
  const text = await getText(url);
  const m = /=\s*\(\s*(\[[\s\S]*\])\s*\)/.exec(text);
  if (!m) throw new Error('sina VX 格式不对');

  const rows = JSON.parse(m[1]);
  const out = [];
  for (const r of rows) {
    const t = Math.floor(Date.parse(`${r.date}T00:00:00Z`) / 1000);
    const c = Number(r.close);
    if (Number.isFinite(t) && Number.isFinite(c) && c > 0) out.push([t, c]);
  }
  if (out.length < 100) throw new Error('sina VX 太少');
  return out;
}

async function fetchVix() {
  // 国内可达性排序：新浪 VX 期货 → CBOE 官方 CSV → Yahoo
  try {
    const rows = await fetchSinaVx();
    if (rows.length) return rows;
  } catch { /* 换 CBOE */ }
  try {
    const rows = await fetchVixCboe();
    if (rows.length) return rows;
  } catch { /* 换 Yahoo */ }
  return fetchRange('^VIX', '1990-01-01');
}

/**
 * LBank 日线（**国内唯一直连可达的交易所**，见 feed.js 的 LBank provider）。
 *
 * 这个接口的 `time` 是「起点」不是终点，size 往后取，单次上限 2000 根 ——
 * 要 8 年（约 2920 天）就得翻两页。
 */
async function fetchLbankDaily(symbol, fromTs) {
  const pair = `${String(symbol).replace(/USDT$/i, '').toLowerCase()}_usdt`;
  const out = new Map();
  let cursor = Math.floor(Date.now() / 1000);

  for (let page = 0; page < 3; page += 1) {
    const size = 2000;
    // 同 feed.js 的 LBank provider：time 会被向下对齐到日界，
    // 起点要退 size-1 天，否则最后一根永远停在昨天
    const start = Math.floor(cursor - (size - 1) * 86400);
    let j;
    try {
      j = await getJSON(`${LBANK_REST}/kline.do?symbol=${pair}&type=day1&size=${size}&time=${start}`);
    } catch { break; }
    if (!j || j.result !== 'true') break;
    const rows = j.data || [];
    if (!rows.length) break;
    for (const r of rows) {
      const t = Number(r[0]);
      const c = Number(r[4]);
      if (Number.isFinite(t) && c > 0) out.set(t, c);
    }
    const oldest = Math.min(...rows.map((r) => +r[0]));
    if (!Number.isFinite(oldest) || oldest <= fromTs) break;
    cursor = oldest;
  }

  if (out.size < 300) throw new Error('LBank 日线太少');
  return [...out].sort((a, b) => a[0] - b[0]);
}

async function fetchBtcDaily() {
  // 只回看 8 年（约 3 页）：ahr999 只需要 200 日均线，图上也不会画到十年前
  const from = Math.floor(Date.now() / 1000) - 8 * 365 * 86400;
  // LBank 排最前：币安 .vision / Gate 在国内现在都连不上，只有它能通
  try {
    const rows = await fetchLbankDaily('BTCUSDT', from);
    if (rows.length) return rows;
  } catch { /* 换币安 */ }
  try {
    const rows = await fetchBinanceDaily('BTCUSDT', from);
    if (rows.length) return rows;
  } catch { /* 换 Gate */ }
  try {
    const rows = await fetchGateDaily('BTC_USDT', from);
    if (rows.length) return rows;
  } catch { /* 换 Yahoo */ }
  return fetchRange('BTC-USD', '2014-01-01');
}

async function fetchRange(sym, fromISO) {
  const p1 = Math.floor(Date.parse(`${fromISO}T00:00:00Z`) / 1000);
  const p2 = Math.floor(Date.now() / 1000);
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(sym)}`
    + `?period1=${p1}&period2=${p2}&interval=1d`;
  const j = await getJSON(url);
  const res = j && j.chart && j.chart.result && j.chart.result[0];
  if (!res) throw new Error('no result');
  const ts = res.timestamp || [];
  const closes = (res.indicators.quote[0] || {}).close || [];
  const rows = [];
  for (let i = 0; i < ts.length; i += 1) {
    if (Number.isFinite(closes[i])) rows.push([ts[i], closes[i]]);
  }
  if (!rows.length) throw new Error('empty');
  return rows;
}

/** 把 BTC 日线逐日算成 ahr999 序列（滚动 200 日均线） */
export function ahr999Series(btcRows) {
  const out = [];
  const win = [];
  let sum = 0;
  for (const [t, c] of btcRows) {
    win.push(c);
    sum += c;
    if (win.length > 200) sum -= win.shift();
    if (win.length < 200) continue;
    const v = ahr999(c, sum / 200, t);
    if (v != null) out.push([t, Math.round(v * 1000) / 1000]);
  }
  return out;
}

export function readSeriesCache() {
  try {
    const raw = localStorage.getItem(SERIES_KEY);
    if (!raw) return null;
    const j = JSON.parse(raw);
    if (!j || !j.at || Date.now() - j.at > SERIES_MS) return null;
    // 缺序列的缓存等于没缓存：之前 Yahoo 403 时把「空数组」也存了进去，
    // 结果 6 小时内都不会重试，换了好数据源也还是空的。
    const d = j.data || {};
    if (!Array.isArray(d.ahr) || !d.ahr.length) return null;
    if (!Array.isArray(d.vix) || !d.vix.length) return null;
    return d;
  } catch { return null; }
}

/** 指标计算是同步的，所以把最近一次拿到的序列挂在模块上；没有就先返回空 */
export function liveSeries() {
  if (!LIVE_SERIES) LIVE_SERIES = readSeriesCache();
  return LIVE_SERIES;
}

/** 测试用：清掉模块里缓存的序列（单测要在「有数据/没数据」之间切换） */
export function _resetLiveSeries() {
  LIVE_SERIES = null;
}

export async function loadSeries({ force = false } = {}) {
  if (!force) {
    const hit = readSeriesCache();
    if (hit) { LIVE_SERIES = hit; return hit; }
  }

  const out = {
    vix: [], fng: [], ahr: [], updated: '', errors: [],
  };

  const [vixR, fngR, btcR] = await Promise.allSettled([
    fetchVix(),
    getJSON('https://api.alternative.me/fng/?limit=0&format=json'),
    fetchBtcDaily(),
  ]);

  if (vixR.status === 'fulfilled') {
    out.vix = vixR.value.map(([t, c]) => [t, Math.round(c * 100) / 100]);
  } else {
    out.errors.push(`VIX：${vixR.reason && vixR.reason.message ? vixR.reason.message : '取数失败'}`);
  }

  if (fngR.status === 'fulfilled') {
    const arr = (fngR.value && fngR.value.data) || [];
    out.fng = arr
      .map((x) => [Number(x.timestamp), Number(x.value)])
      .filter((r) => Number.isFinite(r[0]) && Number.isFinite(r[1]))
      .sort((a, b) => a[0] - b[0]);
    if (!out.fng.length) out.errors.push('恐惧贪婪：空数据');
  } else {
    out.errors.push(`恐惧贪婪：${fngR.reason && fngR.reason.message ? fngR.reason.message : '取数失败'}`);
  }

  if (btcR.status === 'fulfilled') {
    out.ahr = ahr999Series(btcR.value);
  } else {
    out.errors.push(`ahr999：${btcR.reason && btcR.reason.message ? btcR.reason.message : '取数失败'}`);
  }

  const lastT = Math.max(
    out.vix.length ? out.vix[out.vix.length - 1][0] : 0,
    out.fng.length ? out.fng[out.fng.length - 1][0] : 0,
    out.ahr.length ? out.ahr[out.ahr.length - 1][0] : 0,
  );
  out.updated = lastT ? new Date(lastT * 1000).toISOString().slice(0, 10) : '';

  // 只有三条都拿到才替换内存快照并落盘；残缺结果缓存了反而会挡住下一次重试，
  // 也会让 liveSeries() 不再回读上一份有效磁盘缓存。
  if (out.ahr.length && out.vix.length && out.fng.length) {
    LIVE_SERIES = out;
    try {
      localStorage.setItem(SERIES_KEY, JSON.stringify({ at: Date.now(), data: out }));
    } catch { /* 存不下就算了 */ }
  }
  return out;
}

/* ---------------------------------------------------------------- 加载 */

export function readCache() {
  try {
    const raw = localStorage.getItem(CACHE_KEY);
    if (!raw) return null;
    const j = JSON.parse(raw);
    if (!j || !j.at || Date.now() - j.at > CACHE_MS) return null;
    // 缺 VIX 的包当没命中：Yahoo 403 那阵子把 {vix:null} 也缓存了，10 分钟内不会重试
    if (!j.data || !j.data.vix) return null;
    return j.data;
  } catch { return null; }
}

export function clearCache() {
  try { localStorage.removeItem(CACHE_KEY); } catch { /* ignore */ }
}

/**
 * 三个指标各自独立取数，谁失败都不影响另外两个。
 * @param {{force?: boolean}} opt
 */
export async function loadSentiment({ force = false } = {}) {
  if (!force) {
    const hit = readCache();
    if (hit) return hit;
  }

  const out = { vix: null, fng: null, ahr: null, errors: [] };

  // 和 loadSeries 用同一套源：CBOE 的 VIX + 币安的 BTC 日线，Yahoo 只作兜底
  const [vixR, fngR, btcR] = await Promise.allSettled([
    fetchVix(),
    getJSON('https://api.alternative.me/fng/?limit=2&format=json'),
    fetchBtcDaily(),
  ]);

  if (vixR.status === 'fulfilled' && vixR.value.length) {
    const rows = vixR.value;
    const last = rows[rows.length - 1];
    const prev = rows.length > 1 ? rows[rows.length - 2] : null;
    out.vix = {
      value: last[1],
      prev: prev ? prev[1] : null,
      chg: prev ? last[1] - prev[1] : null,
      date: last[0],
    };
  } else {
    out.errors.push(`VIX：${vixR.reason && vixR.reason.message ? vixR.reason.message : '取数失败'}`);
  }

  if (fngR.status === 'fulfilled') {
    const arr = (fngR.value && fngR.value.data) || [];
    if (arr.length) {
      out.fng = {
        value: Number(arr[0].value),
        label: arr[0].value_classification || '',
        prev: arr[1] ? Number(arr[1].value) : null,
        date: Number(arr[0].timestamp) || null,
      };
    } else {
      out.errors.push('恐惧贪婪：空数据');
    }
  } else {
    out.errors.push(`恐惧贪婪：${fngR.reason && fngR.reason.message ? fngR.reason.message : '取数失败'}`);
  }

  if (btcR.status === 'fulfilled') {
    const rows = btcR.value;
    if (rows.length > 200) {
      const closes = rows.slice(-200).map((r) => r[1]);
      const ma200 = closes.reduce((a, b) => a + b, 0) / closes.length;
      const [t, price] = rows[rows.length - 1];
      const v = ahr999(price, ma200, t);
      const days = Math.floor((t - GENESIS) / 86400);
      out.ahr = {
        value: v,
        price,
        ma200,
        growth: 10 ** (5.84 * Math.log10(days) - 17.01),
        date: t,
      };
    } else {
      out.errors.push('ahr999：BTC 日线不足 200 根');
    }
  } else {
    out.errors.push(`ahr999：${btcR.reason && btcR.reason.message ? btcR.reason.message : '取数失败'}`);
  }

  // 三条都拿到才落盘，残缺包会挡住下一次重试
  if (out.vix && out.fng && out.ahr) {
    try {
      localStorage.setItem(CACHE_KEY, JSON.stringify({ at: Date.now(), data: out }));
    } catch { /* 存不下就算了 */ }
  }
  return out;
}
