/* S&P 500 市场宽度（Market Breadth）
 *
 * 复刻 TradingView 上「S&P500 Market Breadth」的口径：
 *   **11 个 GICS 行业各自的价格，相对自己 20 日均线的偏离距离**，
 *   映射成 0~100（50 = 正好贴均线，100 = 高出 5%，0 = 低于 5%），
 *   总分 = 11 个行业相加（0~1100）。
 *
 * 数据：11 个行业 ETF 的日线（XLC/XLY/XLP/XLE/XLF/XLV/XLI/XLB/XLRE/XLK/XLU）。
 *       主源是**新浪美股**（国内直连，一次返回全历史），新浪不通落东财（`107.<ETF>`），
 *       再不行才 Yahoo —— 它在国内基本必挂，只当最后的保险。
 * 原版读的是 TV 专有的 INDEX:S5TW 等 11 个行业指数，本 App 没有那套数据，
 * 用对应的 SPDR 行业 ETF 代替 —— 行业划分完全一致，走势也基本一致。
 */

import { fetchUsDaily, usDayToSec } from './usdaily.js';

export const SECTORS = [
  // 只用自己的行业 ETF，不用别的标的替代：某个行业当时还没单列（COM 2018-06 才有 XLC、
  // REI 2015-10 才有 XLRE），那一段就留白 —— 空白本身就是「当时没有这个行业」的信息。
  { key: 'Communication Services', cn: '通信服务', short: 'COM', etf: 'XLC' },
  { key: 'Consumer Discretionary', cn: '可选消费', short: 'CND', etf: 'XLY' },
  { key: 'Consumer Staples', cn: '必需消费', short: 'CNS', etf: 'XLP' },
  { key: 'Energy', cn: '能源', short: 'ENE', etf: 'XLE' },
  { key: 'Financials', cn: '金融', short: 'FIN', etf: 'XLF' },
  { key: 'Health Care', cn: '医疗保健', short: 'HLT', etf: 'XLV' },
  { key: 'Industrials', cn: '工业', short: 'IND', etf: 'XLI' },
  { key: 'Materials', cn: '原材料', short: 'MAT', etf: 'XLB' },
  { key: 'Real Estate', cn: '房地产', short: 'REI', etf: 'XLRE' },
  { key: 'Information Technology', cn: '信息技术', short: 'TEC', etf: 'XLK' },
  { key: 'Utilities', cn: '公用事业', short: 'UTL', etf: 'XLU' },
];

// v7：日线落桶口径从「UTC 00:00」改成「北京 00:00」（对齐 usdaily 的新浪源），
// 旧缓存是错位一天的数据，必须换 key 让它失效
const CACHE_KEY = 'tl.breadth.v7';
const CACHE_MS = 12 * 3600 * 1000;
// 取全历史：Yahoo 的 range=max 会退化成月频（335 根），必须用 period1/period2 才给日线。
// 9 个行业 ETF 上市于 1998-12，XLC 2018-06、XLRE 2015-10 —— 能用多早算多早。
const HIST_FROM = Math.floor(Date.parse('1998-01-01T00:00:00Z') / 1000);
const MA_N = 20;
const DEV_FULL = 5;                  // 偏离 ±5% 就画到 0/100 满格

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


const EM_KLINE = 'https://push2his.eastmoney.com/api/qt/stock/kline/get';

/**
 * 东方财富的美股日线（备用源）。SPDR 行业 ETF 都在 NYSE Arca，市场号 107；
 * 105/106 是纳斯达克/纽交所，个别标的会落在那边，按顺序试一遍。
 *
 * 时间戳用**北京 00:00**（= UTC 前一日 16:00），和 usdaily.js 的新浪源、
 * 以及 feed.js 的 emTime / txTimeDay 保持同一个落桶口径 —— 混源时不会错位一天。
 */
async function fetchEastmoney(etf) {
  for (const sec of [`107.${etf}`, `105.${etf}`, `106.${etf}`]) {
    let j;
    try {
      j = await getJSON(`${EM_KLINE}?secid=${encodeURIComponent(sec)}&klt=101&fqt=1`
        + `&lmt=10000&fields1=f1,f2,f3&fields2=f51,f53&end=20500101`);
    } catch { continue; }
    const rows = (j && j.data && j.data.klines) || [];
    const out = [];
    for (const line of rows) {
      const [d, c] = String(line).split(',');
      const t = usDayToSec(d);
      const v = Number(c);
      if (!t || !Number.isFinite(v) || v <= 0) continue;
      out.push([t, v]);
    }
    if (out.length >= MA_N + 1) return out;
  }
  throw new Error('东财没有这只标的的日线');
}

/** 取一只标的的 [时间戳, 收盘] 序列（全历史日线）：新浪 → 东财 → Yahoo */
async function fetchCloses(sym) {
  // 新浪：国内直连、一次给全历史，是最省事也最稳的一条
  try {
    const bars = await fetchUsDaily(sym);
    if (bars && bars.length >= MA_N + 1) return bars.map((b) => [b.t, b.c]);
  } catch { /* 换东财 */ }

  try {
    return await fetchEastmoney(sym);
  } catch { /* 换 Yahoo */ }

  const to = Math.floor(Date.now() / 1000);
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${sym.replace(/\./g, '-')}`
    + `?period1=${HIST_FROM}&period2=${to}&interval=1d`;
  const j = await getJSON(url);
  const res = j && j.chart && j.chart.result && j.chart.result[0];
  if (!res) throw new Error('no result');
  const ts = res.timestamp || [];
  const closes = (res.indicators.quote[0] || {}).close || [];

  // Yahoo 的 timestamp 是「美东开盘时刻」（13:30/14:30 UTC），直接 floor 会落进 UTC 当天，
  // 和上面两家的「北京 00:00」差一天。这里按美东日期折回去，混源时不会整体错位。
  // en-CA 的日期格式正好是 YYYY-MM-DD，可以直接喂给 usDayToSec。
  const nyDate = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' });
  const rows = [];
  for (let i = 0; i < ts.length; i += 1) {
    if (!Number.isFinite(closes[i])) continue;
    const sec = usDayToSec(nyDate.format(new Date(ts[i] * 1000)));
    if (sec) rows.push([sec, closes[i]]);
  }
  if (rows.length < MA_N + 1) throw new Error(`bars ${rows.length}`);
  return rows;
}

/** 并发跑一遍，单个失败不影响整体 */
async function pool(items, n, fn, onEach) {
  let i = 0;
  let done = 0;
  const workers = Array.from({ length: Math.min(n, items.length) }, async () => {
    while (i < items.length) {
      const k = i;
      i += 1;
      try { await fn(items[k], k); } catch { /* 单个 ETF 取不到就跳过 */ }
      done += 1;
      if (onEach) onEach(done, items.length);
    }
  });
  await Promise.all(workers);
}

/**
 * 把 11 个行业 ETF 的日线聚合成「每日每行业的强弱」。
 *
 * 每个行业每天的值 = 50 + (收盘 / 20日均线 − 1) × 100 / DEV_FULL × 50
 *   · 贴均线 → 50
 *   · 高出 5% → 100
 *   · 低于 5% → 0
 * 这样颜色深浅直接反映「价格离 20 日均线有多远」，和原版 colorFill 的 0~100 对应。
 *
 * 导出是为了单测能直接喂假数据，不用联网。
 */
export function aggregate(series) {
  const dateSet = new Set();
  for (const s of series) if (s) for (const r of s) dateSet.add(r[0]);
  const dates = [...dateSet].sort((a, b) => a - b);
  if (dates.length <= MA_N) return null;

  const maps = series.map((s) => (s ? new Map(s) : null));
  const out = SECTORS.map(() => []);
  const total = [];

  for (let i = MA_N; i < dates.length; i += 1) {
    let ttl = 0;
    let cnt = 0;
    for (let k = 0; k < SECTORS.length; k += 1) {
      const m = maps[k];
      if (!m) { out[k].push(null); continue; }
      const closes = [];
      for (let j = i; j >= 0 && closes.length < MA_N; j -= 1) {
        const c = m.get(dates[j]);
        if (c != null) closes.push(c);
      }
      if (closes.length < MA_N) { out[k].push(null); continue; }
      let sum = 0;
      for (const c of closes) sum += c;
      const ma = sum / MA_N;
      const dev = (closes[0] / ma - 1) * 100;                    // 偏离百分比
      const v = Math.max(0, Math.min(100, 50 + (dev / DEV_FULL) * 50));
      out[k].push(Math.round(v * 10) / 10);                      // 留 1 位：JSON 小一半，颜色本来 5 分一档
      ttl += v;
      cnt += 1;
    }
    // 早期缺行业（XLC 2018 才上市、XLRE 2015 才有），总分按「可用行业的均值 × 11」折算，
    // 这样 0~1100 这把尺子在整段历史上都是同一个刻度，不会因为少算两个行业就偏红。
    total.push(cnt ? Math.round((ttl / cnt) * SECTORS.length * 10) / 10 : 0);
  }

  return { dates: dates.slice(MA_N), series: out, total };
}

export function readCache() {
  try {
    const raw = localStorage.getItem(CACHE_KEY);
    if (!raw) return null;
    const j = JSON.parse(raw);
    if (!j || !j.at || Date.now() - j.at > CACHE_MS) return null;
    return { ...j.data, cachedAt: j.at };
  } catch { return null; }
}

export function clearCache() {
  try { localStorage.removeItem(CACHE_KEY); } catch { /* ignore */ }
}

/* ---------------------------------------------------------------- 配色 */

/**
 * 宽度值 → 红绿渐变。**完全照搬原版 Pine 的 colorFill 分档，不要自作主张换配色**：
 *   0~50   → 红色，透明度 0/9/18/…/81（越接近 0 越实）
 *   50~100 → 绿色，透明度 81/72/…/0（越接近 100 越实）
 * 即「越低越红、越高越绿」—— 与 A 股涨跌配色相反，但这是原版的定义。
 *
 * 原版 green 段有个笔误：75~80 写的是 5*tp（与 70~75 重复），80~85 直接跳到 3*tp。
 * 按「不改原版」的要求照抄这张表。
 */
const GREEN_TP = [81, 72, 63, 54, 45, 45, 27, 18, 9, 0];

export function breadthColor(v) {
  const x = Math.max(0, Math.min(100, v));
  const step = Math.min(19, Math.floor(x / 5));   // 5 分一档，共 20 档
  // 透明度保留两位：既好读，也避免 1-0.81=0.18999999999999995 这种浮点噪音
  if (step < 10) return `rgba(242,54,69,${(1 - (step * 9) / 100).toFixed(2)})`;
  return `rgba(8,153,129,${(1 - GREEN_TP[step - 10] / 100).toFixed(2)})`;
}

/** 原版标签配色：>80 亮绿、<20 红、其余正常文字色（不是简单的 50 分界） */
export function breadthTextColor(v, normal) {
  if (v > 80) return '#00c853';
  if (v < 20) return '#f23645';
  return normal;
}

/* -------------------------------------------------- 给图表指标用的同步入口 */

// 指标计算是同步的，所以把最近一次拿到的宽度数据挂在模块上，
// 指标 compute 直接读这里；没有就返回空序列（图上先空着，拉完再刷）。
let LIVE = null;

export function liveBreadth() {
  if (!LIVE) LIVE = readCache();   // 有磁盘缓存就直接用，不必等网络
  return LIVE;
}

/**
 * 把日频的宽度序列对齐到 K 线时间轴。
 *
 * **当天生效**，不做任何延迟 —— 原版 Pine 的 `security(..., close)` 在日线图上就是
 * 「第 i 根 K 线显示第 i 天的宽度」，加了「次日生效」会让整条色带比 K 线晚一天，
 * 在 SPY 日线图上一眼就能看出错位。
 */
export function alignToBars(bars, dates, values) {
  const out = new Array(bars.length).fill(null);
  if (!dates || !dates.length) return out;
  // 东财/腾讯的日线把「当天」标成北京时间 00:00 = **UTC 前一天 16:00**，
  // 直接按 UTC 日界取整会让整条色带比 K 线晚一天（SPY 日线上一眼能看出错位）。
  // 统一 +12 小时再取整到日：16:00 → 次日 04:00，正确归到当天；
  // 而 00:00 UTC 开线的日线（币安）仍是同一天，不受影响。
  const dayOf = (t) => Math.floor((t + 12 * 3600) / 86400) * 86400;
  const avail = dates.map(dayOf);
  let di = -1;
  for (let i = 0; i < bars.length; i += 1) {
    const t = dayOf(bars[i].t);
    while (di + 1 < avail.length && avail[di + 1] <= t) di += 1;
    out[i] = di >= 0 ? values[di] : null;
  }
  return out;
}

/**
 * 拉一次宽度数据（11 个行业 ETF，约 1~2 秒）。
 * @param {{onProgress?: (done:number, total:number)=>void, force?: boolean}} opt
 */
export async function loadBreadth({ onProgress, force = false } = {}) {
  if (!force) {
    const hit = readCache();
    if (hit) { LIVE = hit; return hit; }
  }

  const series = new Array(SECTORS.length).fill(null);
  await pool(
    SECTORS,
    6,
    async (sec, k) => { series[k] = await fetchCloses(sec.etf); },
    onProgress,
  );

  const agg = aggregate(series);
  if (!agg) throw new Error('日线数据不足，算不出 20 日均线');

  const okCount = series.filter(Boolean).length;
  const data = {
    ...agg,
    okCount,
    universe: SECTORS.length,
    updated: agg.dates.length
      ? new Date(agg.dates[agg.dates.length - 1] * 1000).toISOString().slice(0, 10) : '',
  };

  LIVE = data;
  try {
    localStorage.setItem(CACHE_KEY, JSON.stringify({ at: Date.now(), data }));
  } catch { /* 存不下就算了 */ }

  return data;
}
