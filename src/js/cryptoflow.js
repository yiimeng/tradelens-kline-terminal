/* 加密资金流：合约持仓 / 资金费率 / 爆仓 / 现货 ETF 净流入
 *
 * 数据源分工：
 *
 *   持仓量     → 币安 fapi /futures/data/openInterestHist 的 sumOpenInterestValue
 *                （USDT 名义，1h 粒度，直接能算 1h/24h 变化）
 *   资金费率   → 币安 fapi /fapi/v1/premiumIndex（lastFundingRate + nextFundingTime）
 *                间隔用 /fapi/v1/fundingInfo 校正（BTC/ETH 是 8h，部分合约 4h），不硬编码
 *   单币爆仓   → Gate contract_stats 的 long_liq_usd / short_liq_usd 按小时汇总
 *                （**币安官方强平流 2021 年已下线**，免鉴权能拿到的只有这一份口径）
 *   BTC ETF → bitbo.io /etf/ 的 NUXT 载荷（各基金 1d/7d/30d/90d 净申赎，单位 BTC）
 *   ETH ETF → 东财美股资金流（二级市场主力净流入，口径与上面不同，UI 里要标清楚）
 *
 * 2026-12 之前持仓/费率/爆仓走 Gate，因为当时 fapi 在国内不可达；
 * 实测 fapi.binance.com 现在直连正常（~0.6s），且币安的持仓量级约为 Gate 的 1.7 倍，
 * 更接近真实市场，所以持仓与费率整块换成币安。
 *
 * 本文件只做「取数 + 纯计算」，不碰 DOM，方便单测。渲染在 flow.js。
 */

/* 复用股票模块里已经调通的「代码 → 东财 secid」解析，别再猜市场号 */
import { searchSymbols } from './feed.js';

const CACHE_KEY = 'tl.crypto.v2';
const CACHE_MS = 5 * 60 * 1000;
const SECID_KEY = 'tl.crypto.secid.v1';

/* 币安 U 本位合约（fapi）。它的 /futures/data/* 也在同一个域名下，与 K 线源一致。 */
const BN_FUT = 'https://fapi.binance.com';

/* Gate 的 U 本位合约接口：现在只作单币爆仓的兜底，持仓与费率已换币安。 */
const GATE_FUT = 'https://api.gateio.ws/api/v4/futures/usdt';

/** BTC 现货 ETF：交易代码 → 发行商中文名（bitbo 只给代码） */
export const BTC_ETF_NAMES = {
  IBIT: '贝莱德', FBTC: '富达', GBTC: '灰度', BTC: '灰度迷你',
  BITB: 'Bitwise', ARKB: '21Shares', HODL: 'VanEck', BTCO: '景顺',
  BRRR: 'Valkyrie', EZBC: '富兰克林', MSBT: '摩根士丹利', BTCW: 'WisdomTree',
  DEFI: '其他',
};

/** ETH 现货 ETF：代码 + 发行商。东财的美股市场号不统一（105 纳斯达克 / 107 纽交所 Arca），
 *  所以不写死 secid，逐个试，谁能返回数据就用谁。 */
export const ETH_ETF_FUNDS = [
  ['ETHA', '贝莱德'],
  ['FETH', '富达'],
  ['ETHE', '灰度'],
  ['ETHW', 'Bitwise'],
  ['ETHV', 'VanEck'],
  ['QETH', '景顺'],
  ['EZET', '富兰克林'],
  ['TETH', '21Shares'],
  ['ETH', '灰度迷你'],
];
const EM_MARKETS = ['105', '107'];

function secidCache() {
  try { return JSON.parse(localStorage.getItem(SECID_KEY) || '{}'); } catch { return {}; }
}

function rememberSecid(ticker, secid) {
  try {
    const c = secidCache();
    c[ticker] = secid;
    localStorage.setItem(SECID_KEY, JSON.stringify(c));
  } catch { /* 配额满就算了，下次重新解析 */ }
}

/** 用东财联想搜索把 ETF 代码解析成 secid（形如 105.ETHA），解析不到返回 null */
async function resolveSecid(ticker) {
  const hit = secidCache()[ticker];
  if (hit) return hit;
  try {
    const rows = await searchSymbols(ticker, 'eastmoney', 'us');
    const want = `${ticker}.US`.toUpperCase();
    const row = (rows || []).find((r) => String(r.symbol || '').toUpperCase() === want && r.secid)
      || (rows || []).find((r) => String(r.symbol || '').toUpperCase().startsWith(`${ticker}.`) && r.secid);
    if (row && row.secid) {
      rememberSecid(ticker, row.secid);
      return row.secid;
    }
  } catch { /* 搜索挂了就退回逐个市场号探测 */ }
  return null;
}

const TRACKED_COINS = ['BTC', 'ETH'];

/* ------------------------------------------------------------------ 取数 */

/** 带一次重试的取数：币安对同一 IP 的并发请求会偶发 fetch failed */
async function withRetry(fn, tries = 2) {
  let last;
  for (let i = 0; i < tries; i += 1) {
    try { return await fn(); } catch (e) {
      last = e;
      if (i < tries - 1) await new Promise((r) => setTimeout(r, 350));
    }
  }
  throw last;
}

async function getJSON(url) {
  return withRetry(async () => {
    if (window.native && window.native.apiGet) {
      const res = await window.native.apiGet(url);
      if (!res || !res.ok) throw new Error(`HTTP ${res ? res.status : 0}`);
      return JSON.parse(res.body);
    }
    const r = await fetch(url);
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    return r.json();
  });
}

async function getText(url) {
  return withRetry(async () => {
    if (window.native && window.native.apiGet) {
      const res = await window.native.apiGet(url);
      if (!res || !res.ok) throw new Error(`HTTP ${res ? res.status : 0}`);
      return res.body;
    }
    const r = await fetch(url);
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    return r.text();
  });
}

/* ------------------------------------------------------- 纯计算（可单测） */

/** 资金费率年化：8 小时结算一次，一天 3 次 */
export function annualizeFunding(rate, perDay = 3) {
  if (!Number.isFinite(rate)) return null;
  return rate * perDay * 365;
}

/** 爆仓单聚合：多空分开，并给出这批样本实际覆盖多久 */
export function summarizeLiq(details) {
  const rows = (details || []).map((d) => ({
    ts: +d.ts,
    px: +d.bkPx,
    sz: +d.sz,
    // OKX：side=buy 是空头被强平，posSide 更直接
    long: d.posSide === 'long' || (d.posSide !== 'short' && d.side === 'sell'),
  })).filter((r) => Number.isFinite(r.ts) && Number.isFinite(r.px) && Number.isFinite(r.sz));

  const usd = (list) => list.reduce((s, r) => s + r.px * r.sz, 0);
  const longs = rows.filter((r) => r.long);
  const shorts = rows.filter((r) => !r.long);
  const ts = rows.map((r) => r.ts);
  return {
    count: rows.length,
    totalUsd: usd(rows),
    longUsd: usd(longs),
    shortUsd: usd(shorts),
    spanHours: ts.length ? (Math.max(...ts) - Math.min(...ts)) / 3600000 : 0,
    newest: ts.length ? Math.max(...ts) : null,
  };
}

/* ------------------------------------------------ 持仓量（币安 / Gate 共用算法） */

/**
 * 通用 OI 序列 → 持仓量 + 1h/24h 变化。输入是已归一化的 [{t: 秒, v: USDT 名义}]。
 *
 * 两个坑（币安与 Gate 都有）：
 *   1) 接口按 limit 少回一根时拿不到 24h 基线；
 *   2) 合约可能中途上线或缺数据，根数不等于小时数。
 * 所以**按时间戳**回溯，不按下标：目标根偏离超过容差就返回 null，不拿邻近的冒充。
 */
export function oiFromSeries(points) {
  const rows = (Array.isArray(points) ? points : [])
    .map((s) => ({ t: +s.t, v: +s.v }))
    .filter((r) => Number.isFinite(r.t) && Number.isFinite(r.v) && r.v > 0)
    .sort((a, b) => a.t - b.t);
  if (!rows.length) return null;

  const last = rows[rows.length - 1];

  /** 找 <= target 的最近一根；偏离超过 tol 秒视为缺失 */
  const atOrBefore = (target, tol = 1800) => {
    let best = null;
    for (const r of rows) {
      if (r.t <= target) best = r;
      else break;
    }
    if (!best || target - best.t > tol) return null;
    return best;
  };

  const pct = (prev) => (prev && prev.v > 0 ? last.v / prev.v - 1 : null);
  return {
    now: last.v,
    chg1h: pct(atOrBefore(last.t - 3600)),
    chg24h: pct(atOrBefore(last.t - 86400)),
  };
}

/** 币安 openInterestHist → 持仓量。timestamp 是毫秒，值取 USDT 名义（不是张数）。 */
export function bnOiFromHist(rows) {
  return oiFromSeries((Array.isArray(rows) ? rows : []).map((r) => ({
    t: Math.round(+r.timestamp / 1000),
    v: +r.sumOpenInterestValue,
  })));
}

/** Gate contract_stats → 持仓量（爆仓兜底接口的同一份数据，留作备用）。 */
export function gateOiFromStats(stats) {
  return oiFromSeries((Array.isArray(stats) ? stats : []).map((s) => ({
    t: +s.time,
    v: +s.open_interest_usd,
  })));
}

/**
 * Gate 合约统计 → 24h 强平汇总。
 *
 * 比原来抓 OKX「最近 100 笔强平单」靠谱：每根 1h 自带 long_liq_usd / short_liq_usd，
 * 累加最近 24 小时就是真正的 24 小时汇总，不会因为笔数上限被截断。
 * 窗口按时间戳切（当前根 + 往前 23 小时），spanHours 用「首末时间差 + 1」如实算。
 */
export function gateLiqFromStats(stats) {
  const rows = (Array.isArray(stats) ? stats : [])
    .map((s) => ({ t: +s.time, l: +s.long_liq_usd, s: +s.short_liq_usd }))
    .filter((r) => Number.isFinite(r.t))
    .sort((a, b) => a.t - b.t);
  if (!rows.length) return null;

  const newest = rows[rows.length - 1].t;
  const cutoff = newest - 23 * 3600;          // 含当前这根共 24 根
  const win = rows.filter((r) => r.t >= cutoff);

  let longUsd = 0;
  let shortUsd = 0;
  for (const r of win) {
    if (Number.isFinite(r.l)) longUsd += r.l;
    if (Number.isFinite(r.s)) shortUsd += r.s;
  }
  return {
    count: win.length,
    totalUsd: longUsd + shortUsd,
    longUsd,
    shortUsd,
    // 覆盖时长按首末时间差算，缺根时不会谎报 24h
    spanHours: win.length ? (newest - win[0].t) / 3600 + 1 : 0,
    newest: newest * 1000,
  };
}

/**
 * 币安 premiumIndex → 资金费率。
 *
 * lastFundingRate 是「每个结算周期」的费率，不是 8h 费率：BTC/ETH 确实是 8h，
 * 但币安给部分合约改成 4h（个别 1h），所以间隔要由 /fapi/v1/fundingInfo 校正，
 * 年化按 365 × (24 / 间隔小时) 折算，不能硬编码 ×3。
 */
export function bnFundingFromPremium(prem, intervalHours = 8) {
  if (!prem || typeof prem !== 'object') return null;
  const rate = parseFloat(prem.lastFundingRate);
  if (!Number.isFinite(rate)) return null;

  const ih = intervalHours > 0 ? intervalHours : 8;
  return {
    rate,
    ann: annualizeFunding(rate, 24 / ih),
    nextSettle: +prem.nextFundingTime || null,   // 已是毫秒
    intervalHours: ih,
  };
}

/** Gate 合约详情 → 资金费率。币安不可达时的备用口径，当前未接入 UI。 */
export function gateFundingFromContract(c) {
  if (!c || typeof c !== 'object') return null;
  const rate = parseFloat(c.funding_rate);
  if (!Number.isFinite(rate)) return null;

  const intervalSec = +c.funding_interval > 0 ? +c.funding_interval : 28800;
  return {
    rate,
    ann: annualizeFunding(rate, 86400 / intervalSec),
    nextSettle: +c.funding_next_apply ? +c.funding_next_apply * 1000 : null,
    intervalHours: intervalSec / 3600,
  };
}



/** 东财美股资金流 kline → 结构化。字段序：日期,主力,小单,中单,大单,超大单,占比×5 */
export function parseEastmoneyFflow(klines) {
  return (klines || []).map((line) => {
    const f = String(line).split(',');
    const num = (i) => (f[i] === '-' || f[i] == null ? null : Number(f[i]));
    return { date: f[0], main: num(1), small: num(2), mid: num(3), big: num(4), xbig: num(5) };
  }).filter((r) => r.date && Number.isFinite(r.main));
}

/* ---------------------------------------------------- bitbo NUXT 载荷解析 */

/** 按顶层逗号切分（尊重字符串/括号），用于拆参数表和对象体 */
function splitTop(str) {
  const out = [];
  let depth = 0; let cur = ''; let q = null;
  for (let i = 0; i < str.length; i += 1) {
    const c = str[i];
    if (q) {
      cur += c;
      if (c === '\\') { cur += str[++i]; continue; }
      if (c === q) q = null;
      continue;
    }
    if (c === '"' || c === "'") { q = c; cur += c; continue; }
    if (c === '{' || c === '[') depth += 1;
    if (c === '}' || c === ']') depth -= 1;
    if (c === ',' && depth === 0) { out.push(cur); cur = ''; continue; }
    cur += c;
  }
  if (cur.trim()) out.push(cur);
  return out;
}

/** JS 字面量 → 值（只处理字符串/数字/null，不做任何执行） */
function asValue(lit) {
  const t = String(lit).trim();
  if (t === 'null') return null;
  if (t === 'true') return true;
  if (t === 'false') return false;
  if (/^-?[\d.]+(?:e-?\d+)?$/i.test(t)) return Number(t);
  if (t[0] === '"' || t[0] === "'") {
    const inner = t.slice(1, -1);
    if (t[0] === '"') { try { return JSON.parse(t.replace(/\\u002F/g, '/')); } catch { return inner; } }
    return inner;
  }
  return undefined;
}

/** 从 src 里取出 `key:{...}` 这一块（花括号配对，跳过字符串） */
function blockOf(src, key) {
  const i = src.indexOf(`${key}:{`);
  if (i < 0) return null;
  const st = src.indexOf('{', i);
  let depth = 0; let q = null;
  for (let p = st; p < src.length; p += 1) {
    const c = src[p];
    if (q) { if (c === '\\') { p += 1; continue; } if (c === q) q = null; continue; }
    if (c === '"' || c === "'") { q = c; continue; }
    if (c === '{') depth += 1;
    else if (c === '}') { depth -= 1; if (depth === 0) return src.slice(st, p + 1); }
  }
  return null;
}

/**
 * 解析 bitbo /etf/ 的 `window.__NUXT__` 载荷。
 *
 * 它是 `(function(a,b,...){...}(实参...))` 形式：etfFlows 里的值大量写成闭包变量
 * （`flow_1d:a`、`latest_holding:n`），所以不能直接 JSON.parse。
 * 渲染进程的 CSP 没开 unsafe-eval，这里改成「把参数表还原出来再做文本替换」，
 * 全程不执行任何代码。
 */
export function parseBitboFlows(html) {
  const st = String(html || '').indexOf('window.__NUXT__=');
  if (st < 0) throw new Error('bitbo 载荷缺失');
  const text = String(html || '');
  const end = text.indexOf('</script>', st);
  // 真实页面有结束标签；单测/裁剪载荷可能只给脚本片段，这时取到字符串末尾。
  const code = text.slice(st, end < 0 ? text.length : end);
  const sigStart = code.indexOf('(function(');
  if (sigStart < 0) throw new Error('bitbo 载荷格式变了');
  const params = code.slice(sigStart + 10, code.indexOf('){')).split(',');
  const ai = code.lastIndexOf('}(');
  if (ai < 0) throw new Error('bitbo 实参缺失');
  const args = splitTop(code.slice(ai + 2).replace(/\)\)\s*;?\s*$/, ''));

  const env = {};
  params.forEach((p, i) => { env[p.trim()] = asValue(args[i] ?? 'null'); });

  const blk = blockOf(code, 'etfFlows');
  if (!blk) throw new Error('bitbo 无 etfFlows');
  // 把 `:x` / `,x` / `[x` 这种「单个字母变量」换回真实值
  const resolved = blk.replace(/([:[,])\s*([a-zA-Z_])\s*(?=[,}\]])/g, (m, pre, id) => {
    const v = env[id];
    return v === undefined ? m : pre + JSON.stringify(v);
  });

  const flows = {};
  for (const part of splitTop(resolved.slice(1, -1))) {
    const idx = part.indexOf(':');
    if (idx < 0) continue;
    const name = part.slice(0, idx).replace(/["'\s]/g, '');
    const body = part.slice(idx + 1).trim();
    if (body[0] !== '{') continue;
    const obj = {};
    for (const f of splitTop(body.slice(1, -1))) {
      const ci = f.indexOf(':');
      if (ci < 0) continue;
      const k = f.slice(0, ci).replace(/["'\s]/g, '');
      const v = asValue(f.slice(ci + 1));
      if (v !== undefined) obj[k] = v;
    }
    flows[name] = obj;
  }

  const mp = code.match(/market:\{p:([0-9.]+)/);
  return { price: mp ? Number(mp[1]) : null, flows, dated: /flow_1d/.test(blk) };
}

/** bitbo 的流量单位是 BTC，按现价折美元，并按 7d 规模排序 */
export function btcEtfRows(flows, price, names = BTC_ETF_NAMES) {
  const rows = Object.entries(flows || {})
    .filter(([sym]) => sym !== 'DEFI')
    .map(([sym, f]) => {
      const n = (x) => (Number.isFinite(+x) ? +x : null);
      return {
        symbol: sym,
        name: names[sym] || '—',
        flow1d: n(f.flow_1d) == null ? null : n(f.flow_1d) * price,
        flow7d: n(f.flow_7d) == null ? null : n(f.flow_7d) * price,
        flow30d: n(f.flow_30d) == null ? null : n(f.flow_30d) * price,
        flow90d: n(f.flow_90d) == null ? null : n(f.flow_90d) * price,
        holdingBtc: n(f.latest_holding),
        holdingUsd: n(f.latest_holding) == null ? null : n(f.latest_holding) * price,
      };
    })
    .filter((r) => r.flow7d != null || r.holdingUsd != null);
  rows.sort((a, b) => (b.holdingUsd || 0) - (a.holdingUsd || 0));
  const sum = (k) => rows.reduce((s, r) => s + (r[k] || 0), 0);
  return {
    price, rows, total1d: sum('flow1d'), total7d: sum('flow7d'), total30d: sum('flow30d'), total90d: sum('flow90d'), totalHolding: sum('holdingUsd'),
  };
}

/* ---------------------------------------------------------------- 汇总 */

/** 币安合约符号：BTC → BTCUSDT */
const bnSym = (coin) => `${coin}USDT`;

async function fetchOi(coin) {
  // 要 26 根：24h 基线 + 1h 基线 + 当前根，多留一根防接口少回
  const j = await getJSON(`${BN_FUT}/futures/data/openInterestHist?symbol=${bnSym(coin)}&period=1h&limit=26`);
  const oi = bnOiFromHist(j);
  if (!oi) throw new Error('持仓量空');
  return oi;
}

/**
 * 资金费率结算间隔：/fapi/v1/fundingInfo 只列「被改过」的合约，
 * 没列到的一律 8h。整张表一次拿完，缓存 1 小时 —— 这个配置几乎不变，
 * 没必要每个币都多打一次请求。
 */
let bnIntervalCache = { at: 0, map: {} };

async function bnIntervalHours(symbol) {
  if (Date.now() - bnIntervalCache.at > 3600 * 1000) {
    try {
      const j = await getJSON(`${BN_FUT}/fapi/v1/fundingInfo`);
      const map = {};
      for (const r of (Array.isArray(j) ? j : [])) {
        if (r && r.symbol) map[r.symbol] = +r.fundingIntervalHours || 8;
      }
      bnIntervalCache = { at: Date.now(), map };
    } catch { /* 拿不到就全按 8h，不影响主流程 */ }
  }
  return bnIntervalCache.map[symbol] || 8;
}

async function fetchFunding(coin) {
  const sym = bnSym(coin);
  const [prem, ih] = await Promise.all([
    getJSON(`${BN_FUT}/fapi/v1/premiumIndex?symbol=${sym}`),
    bnIntervalHours(sym),
  ]);
  const f = bnFundingFromPremium(prem, ih);
  if (!f) throw new Error('资金费率空');
  return f;
}



/**
 * 单币 24h 爆仓：Gate 每根 1h 自带 long_liq_usd / short_liq_usd，取最近 24 根汇总。
 * 币安 2021 年就下线了 allForceOrders，没有任何公开的强平数据，所以这是免鉴权可得的唯一口径。
 */
async function fetchLiq(coin) {
  // limit=24 只回 23 根，要 25
  const j = await getJSON(`${GATE_FUT}/contract_stats?contract=${coin}_USDT&interval=1h&limit=25`);
  const v = gateLiqFromStats(j);
  if (!v || !v.spanHours) throw new Error('强平数据空');
  return { ...v, src: 'gate', coin };
}

/** BTC 现货 ETF 净申赎（bitbo） */
async function fetchBtcEtf() {
  const html = await getText('https://www.bitbo.io/etf/');
  const { price, flows } = parseBitboFlows(html);
  if (!price) throw new Error('BTC 价格缺失');
  return btcEtfRows(flows, price);
}

/**
 * 单只 ETH ETF 的资金流。
 *
 * 东财的美股 secid 市场号不固定（105 纳斯达克 / 107 纽交所 Arca），
 * 直接写死容易错，所以先用股票模块那套「联想搜索解析 secid」拿准确值，
 * 解析不出来再按 105/107 逐个探测。两种都失败就跳过这只基金。
 *
 * 窗口口径要老实：东财美股 fflow 的历史可能只有几天，凑不满 5/20 天就返回 null，
 * 不能拿 1 天的数据冒充「5 日合计」。
 */
async function fetchEthEtfOne(ticker, name) {
  const resolved = await resolveSecid(ticker);
  const tries = [...new Set([...(resolved ? [resolved] : []), ...EM_MARKETS.map((m) => `${m}.${ticker}`)])];
  for (const secid of tries) {
    try {
      const j = await getJSON('https://push2.eastmoney.com/api/qt/stock/fflow/daykline/get'
        + `?lmt=25&klt=101&secid=${secid}&fields1=f1,f2,f3,f7`
        + '&fields2=f51,f52,f53,f54,f55,f56,f57,f58,f59,f60,f61');
      const ks = parseEastmoneyFflow(j && j.data && j.data.klines);
      if (!ks.length) continue;
      const last = ks[ks.length - 1];
      const win = (n) => (ks.length >= n ? ks.slice(-n).reduce((s, r) => s + r.main, 0) : null);
      return {
        symbol: ticker,
        name,
        secid,
        date: last.date,
        flow1d: last.main,
        flow5d: win(5),
        flow20d: win(20),
        days: ks.length,
      };
    } catch { /* 换下一个市场号 */ }
  }
  return null;
}

/** ETH 现货 ETF 二级市场主力资金流（东财）。逐个基金单独拉，失败不影响其它 */
async function fetchEthEtf() {
  // 控制并发：东财对突发请求敏感，分批跑比 9 个一起打稳
  const out = [];
  for (let i = 0; i < ETH_ETF_FUNDS.length; i += 3) {
    const batch = ETH_ETF_FUNDS.slice(i, i + 3);
    // eslint-disable-next-line no-await-in-loop
    out.push(...await Promise.all(batch.map(([t, n]) => fetchEthEtfOne(t, n))));
  }
  const ok = out.filter(Boolean).sort((a, b) => (b.flow5d ?? b.flow1d ?? 0) - (a.flow5d ?? a.flow1d ?? 0));
  if (!ok.length) throw new Error('ETF 资金流不可用');
  const sum = (k) => {
    const vals = ok.map((r) => r[k]).filter((v) => Number.isFinite(v));
    return vals.length ? vals.reduce((s, v) => s + v, 0) : null;
  };
  return {
    rows: ok,
    days: Math.max(...ok.map((r) => r.days || 0)),
    total1d: sum('flow1d'),
    total5d: sum('flow5d'),
    total20d: sum('flow20d'),
  };
}

/* ---------------------------------------------------------------- 入口 */

export function readCryptoCache() {
  try {
    const raw = JSON.parse(localStorage.getItem(CACHE_KEY) || 'null');
    if (!raw || Date.now() - raw.at > CACHE_MS) return null;
    return raw.data;
  } catch { return null; }
}

export function clearCryptoCache() {
  try { localStorage.removeItem(CACHE_KEY); } catch { /* 无痕模式 */ }
}

/**
 * 拉一份加密资金流快照。
 * 每一块都是独立的 Promise，任何一块挂了只让那一张卡显示「不可用」，不影响其它卡。
 */
export async function loadCrypto({ force = false } = {}) {
  if (!force) {
    const hit = readCryptoCache();
    if (hit) return hit;
  }
  const wrap = (fn) => fn().then((v) => ({ ok: true, v })).catch((e) => ({ ok: false, err: String(e && e.message ? e.message : e) }));

  // 注意：Promise.all 会把展开的数组拍平，所以不能按名字解构，要按下标切回来
  const results = await Promise.all([
    ...TRACKED_COINS.map((c) => wrap(() => fetchOi(c))),
    ...TRACKED_COINS.map((c) => wrap(() => fetchFunding(c))),
    ...TRACKED_COINS.map((c) => wrap(() => fetchLiq(c))),
    wrap(fetchBtcEtf),
    wrap(fetchEthEtf),
  ]);
  const n = TRACKED_COINS.length;
  const oiR = results.slice(0, n);
  const fundR = results.slice(n, n * 2);
  const liqR = results.slice(n * 2, n * 3);
  const etfBtc = results[n * 3];
  const etfEth = results[n * 3 + 1];

  const data = {
    at: Date.now(),
    coins: TRACKED_COINS.map((coin, i) => ({
      coin,
      oi: oiR[i],
      funding: fundR[i],
      liq: liqR[i],
    })),
    etfBtc,
    etfEth,
  };
  // 全站瞬断时不要把一张空快照缓存 5 分钟；至少成功一块才落盘，
  // 让部分可用的卡片继续显示，同时保留下次重试的机会。
  if (results.some((r) => r.ok)) {
    try { localStorage.setItem(CACHE_KEY, JSON.stringify({ at: Date.now(), data })); } catch { /* 配额满 */ }
  }
  return data;
}
