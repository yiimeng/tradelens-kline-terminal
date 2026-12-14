/* 经济数据（宏观）：中国 · 美国 · 欧洲
 *
 * 数据源只有东方财富数据中心（datacenter-web.eastmoney.com）——本机实测国内直连
 * 0.12~0.2s 就回，而金十 / TradingView / investing 这类日历接口全部不可达。
 * 两套报表：
 *   · 中国  → `RPT_ECONOMY_*`（一次返回整张表，值字段随报表不同，如 NATIONAL_SAME）
 *   · 海外  → `RPT_ECONOMICVALUE_<USANEW|EURONEW|GER|JPAN|BRITAIN|…>`
 *              + `filter=(INDICATOR_ID="EMG…")`，字段统一为 VALUE / PRE_VALUE / REPORT_DATE_CH
 *
 * 统一成 `{ points: [{t, period, value, prev}], pending: {period, publish, prev} }`：
 *   points  —— 已公布的期次，按时间升序
 *   pending —— 最新一条但 VALUE 还是 null，即「下一期待公布」（东财提前建好了行）
 *
 * 缓存：localStorage，6 小时。宏观数据一个月才更新一次，没必要每次开页都重拉。
 *
 * 现在的形态：每个指标是一个可搜索的「虚拟标的」（MACRO:<key>，见 macroSymbol.js），
 * 点开就是主图的 K 线；没有独立页面，也不再是挂在别人行情上的副图指标。
 */

const EM_BASE = 'https://datacenter-web.eastmoney.com/api/data/v1/get';
const CACHE_KEY = 'tl.macro.v1';
const CACHE_TTL = 6 * 3600 * 1000;

/** 区域（顺序即页签顺序） */
export const MACRO_REGIONS = [
  { id: 'cn', label: '中国' },
  { id: 'us', label: '美国' },
  { id: 'eu', label: '欧洲' },
  { id: 'jp', label: '日本' },
  { id: 'de', label: '德国' },
  { id: 'gb', label: '英国' },
  { id: 'fr', label: '法国' },
  { id: 'it', label: '意大利' },
  { id: 'au', label: '澳大利亚' },
  { id: 'in', label: '印度' },
];

/**
 * 指标目录。
 *  unit: pct 百分数 / idx 指数点 / yi 亿元或亿(本币) / wan 万人
 *  freq: 用于「数据滞后」提示（月/季/周）
 */
export const MACRO_INDICATORS = [
  /* ------------------------------------------------------------- 中国 */
  { key: 'cn_gdp', region: 'cn', label: 'GDP 同比', freq: 'q', unit: 'pct', digits: 1,
    source: { report: 'RPT_ECONOMY_GDP', field: 'SUM_SAME' } },
  { key: 'cn_cpi', region: 'cn', label: 'CPI 同比', freq: 'm', unit: 'pct', digits: 1,
    source: { report: 'RPT_ECONOMY_CPI', field: 'NATIONAL_SAME' } },
  { key: 'cn_ppi', region: 'cn', label: 'PPI 同比', freq: 'm', unit: 'pct', digits: 1,
    source: { report: 'RPT_ECONOMY_PPI', field: 'BASE_SAME' } },
  { key: 'cn_pmi', region: 'cn', label: '制造业 PMI', freq: 'm', unit: 'idx', digits: 1,
    source: { report: 'RPT_ECONOMY_PMI', field: 'MAKE_INDEX' } },
  { key: 'cn_npmi', region: 'cn', label: '非制造业 PMI', freq: 'm', unit: 'idx', digits: 1,
    source: { report: 'RPT_ECONOMY_PMI', field: 'NMAKE_INDEX' } },
  { key: 'cn_fai', region: 'cn', label: '固定资产投资（累计）', freq: 'm', unit: 'yi', digits: 0,
    source: { report: 'RPT_ECONOMY_ASSET_INVEST', field: 'BASE_ACCUMULATE' } },
  { key: 'cn_export', region: 'cn', label: '出口 同比', freq: 'm', unit: 'pct', digits: 1,
    source: { report: 'RPT_ECONOMY_CUSTOMS', field: 'EXIT_BASE_SAME' } },
  { key: 'cn_import', region: 'cn', label: '进口 同比', freq: 'm', unit: 'pct', digits: 1,
    source: { report: 'RPT_ECONOMY_CUSTOMS', field: 'IMPORT_BASE_SAME' } },
  { key: 'cn_loan', region: 'cn', label: '新增人民币贷款', freq: 'm', unit: 'yi', digits: 0,
    source: { report: 'RPT_ECONOMY_RMB_LOAN', field: 'RMB_LOAN' } },
  { key: 'cn_rrr', region: 'cn', label: '存款准备金率（大型）', freq: 'q', unit: 'r', digits: 2,
    source: { report: 'RPT_ECONOMY_DEPOSIT_RESERVE', field: 'INTEREST_RATE_BA', period: 'MONTH_DATE' } },

  /* ------------------------------------------------------------- 美国 */
  { key: 'us_cpi', region: 'us', label: 'CPI 同比', freq: 'm', unit: 'pct', digits: 1,
    source: { report: 'RPT_ECONOMICVALUE_USANEW', indicator: 'EMG00000733' } },
  { key: 'us_core_cpi', region: 'us', label: '核心 CPI 同比', freq: 'm', unit: 'pct', digits: 1,
    source: { report: 'RPT_ECONOMICVALUE_USANEW', indicator: 'EMG00000746' } },
  { key: 'us_nfp', region: 'us', label: '非农就业人数变化', freq: 'm', unit: 'wan', digits: 1,
    source: { report: 'RPT_ECONOMICVALUE_USANEW', indicator: 'EMG00152118' } },
  { key: 'us_unemp', region: 'us', label: '失业率', freq: 'm', unit: 'r', digits: 1,
    source: { report: 'RPT_ECONOMICVALUE_USANEW', indicator: 'EMG00001039' } },
  { key: 'us_ism', region: 'us', label: 'ISM 制造业指数', freq: 'm', unit: 'idx', digits: 1,
    source: { report: 'RPT_ECONOMICVALUE_USANEW', indicator: 'EMG00002790' } },
  { key: 'us_gdp', region: 'us', label: 'GDP 年化季率（初值）', freq: 'q', unit: 'pct', digits: 1,
    source: { report: 'RPT_ECONOMICVALUE_USANEW', indicator: 'EMG00159633' } },
  { key: 'us_retail', region: 'us', label: '零售销售 月率', freq: 'm', unit: 'pct', digits: 1,
    source: { report: 'RPT_ECONOMICVALUE_USANEW', indicator: 'EMG00003721' } },
  { key: 'us_rate', region: 'us', label: '联邦基金利率（上限）', freq: 'q', unit: 'r', digits: 2,
    source: { report: 'RPT_ECONOMICVALUE_USANEW', indicator: 'EMG00342250' } },

  /* ------------------------------------------------- 欧洲（欧元区 + 德国） */
  { key: 'eu_gdp', region: 'eu', area: '欧元区', label: 'GDP 同比', freq: 'q', unit: 'pct', digits: 1,
    source: { report: 'RPT_ECONOMICVALUE_EURONEW', indicator: 'EMG00007355' } },
  { key: 'eu_core_cpi', region: 'eu', area: '欧元区', label: '核心 CPI 月率（终值）', freq: 'm', unit: 'pct', digits: 1,
    source: { report: 'RPT_ECONOMICVALUE_EURONEW', indicator: 'EMG00008252' } },
  { key: 'eu_rate', region: 'eu', area: '欧元区', label: '欧央行利率决议', freq: 'q', unit: 'r', digits: 2,
    source: { report: 'RPT_ECONOMICVALUE_EURONEW', indicator: 'EMG00342251' } },
  { key: 'eu_retail', region: 'eu', area: '欧元区', label: '零售销售 月率', freq: 'm', unit: 'pct', digits: 1,
    source: { report: 'RPT_ECONOMICVALUE_EURONEW', indicator: 'EMG01555816' } },
  { key: 'eu_trade', region: 'eu', area: '欧元区', label: '贸易帐（季调）', freq: 'm', unit: 'yi', digits: 1,
    source: { report: 'RPT_ECONOMICVALUE_EURONEW', indicator: 'EMG01340964' } },
  { key: 'de_cpi', region: 'eu', area: '德国', label: 'CPI 同比（终值）', freq: 'm', unit: 'pct', digits: 1,
    source: { report: 'RPT_ECONOMICVALUE_GER', indicator: 'EMG00009756' } },
  { key: 'de_ifo', region: 'eu', area: '德国', label: 'Ifo 商业景气指数', freq: 'm', unit: 'idx', digits: 1,
    source: { report: 'RPT_ECONOMICVALUE_GER', indicator: 'EMG00179154' } },
  { key: 'de_zew', region: 'eu', area: '德国', label: 'ZEW 经济景气指数', freq: 'm', unit: 'idx', digits: 1,
    source: { report: 'RPT_ECONOMICVALUE_GER', indicator: 'EMG00172577' } },
  { key: 'de_gdp', region: 'eu', area: '德国', label: 'GDP 同比（现价）', freq: 'q', unit: 'pct', digits: 1,
    source: { report: 'RPT_ECONOMICVALUE_GER', indicator: 'EMG00009720' } },
];

/* ----------------------------------------------------------- 利率水平
 * 东财债券行情 171.<国家><期限>：日线约 3 年，字段与股票 K 线一致。
 * 实测覆盖 10 国 × 3M~30Y 共 65 条（见 unit-macro-rates.mjs）。
 * 期限口径：3M / 6M 是月数，其余是年数；统一 freq='d'，图上按日周期画。
 */
const RATE_SPECS = [
  { region: 'us', area: '美国', terms: ['3M', '6M', '2Y', '3Y', '5Y', '7Y', '10Y', '20Y', '30Y'] },
  { region: 'cn', area: '中国', terms: ['2Y', '3Y', '5Y', '7Y', '10Y', '20Y', '30Y'] },
  { region: 'jp', area: '日本', terms: ['2Y', '3Y', '5Y', '7Y', '10Y', '20Y', '30Y'] },
  { region: 'de', area: '德国', terms: ['2Y', '3Y', '5Y', '7Y', '10Y', '20Y', '30Y'] },
  { region: 'gb', area: '英国', terms: ['2Y', '3Y', '5Y', '7Y', '10Y', '20Y', '30Y'] },
  { region: 'fr', area: '法国', terms: ['2Y', '3Y', '5Y', '7Y', '10Y', '20Y', '30Y'] },
  { region: 'it', area: '意大利', terms: ['2Y', '3Y', '5Y', '7Y', '10Y', '20Y', '30Y'] },
  { region: 'au', area: '澳大利亚', terms: ['2Y', '3Y', '5Y', '7Y', '10Y', '20Y', '30Y'] },
  { region: 'in', area: '印度', terms: ['2Y', '3Y', '5Y', '7Y', '10Y', '20Y', '30Y'] },
];

const termLabel = (term) => (/M$/.test(term)
  ? `${parseInt(term, 10)}月期国债收益率`
  : `${parseInt(term, 10)}年期国债收益率`);

export const MACRO_RATE_INDICATORS = RATE_SPECS.flatMap((spec) => spec.terms.map((term) => ({
  key: `rate_${spec.region}_${term.toLowerCase()}`,
  region: spec.region,
  area: spec.area,
  label: termLabel(term),
  freq: 'd',
  unit: 'pct',
  digits: 2,
  source: { kind: 'bond', secid: `171.${spec.region.toUpperCase()}${term}` },
})));
MACRO_INDICATORS.push(...MACRO_RATE_INDICATORS);

export const indicatorsOf = (region) => MACRO_INDICATORS.filter((x) => x.region === region);
export const indicatorByKey = (key) => MACRO_INDICATORS.find((x) => x.key === key) || null;

/** 取数条数：月度指标看 3 年、季度看 5 年，够画走势也够看周期 */
export const historyLimit = (ind) => (
  ind.source.kind === 'bond' ? 1000 : (ind.freq === 'q' ? 24 : 36)
);

export function macroUrl(ind, limit = historyLimit(ind)) {
  if (ind.source.kind === 'bond') {
    return 'https://push2his.eastmoney.com/api/qt/stock/kline/get'
      + `?secid=${encodeURIComponent(ind.source.secid)}`
      + '&fields1=f1,f2,f3,f4,f5,f6'
      + '&fields2=f51,f52,f53,f54,f55,f56,f57'
      + `&klt=101&fqt=0&end=20500101&lmt=${Math.max(2, limit)}`;
  }
  const q = [
    `reportName=${encodeURIComponent(ind.source.report)}`,
    'columns=ALL',
    'pageNumber=1',
    `pageSize=${Math.max(2, limit)}`,
    'sortColumns=REPORT_DATE',
    'sortTypes=-1',
    'source=WEB',
    'client=WEB',
  ];
  if (ind.source.indicator) {
    q.push(`filter=${encodeURIComponent(`(INDICATOR_ID="${ind.source.indicator}")`)}`);
  }
  return `${EM_BASE}?${q.join('&')}`;
}

/** 东财把日期写成 "2026-10-01 00:00:00"，按北京时间取到秒即可（只用于排序/画图） */
function toSec(s) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(s || ''));
  if (!m) return null;
  return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])) / 1000;
}

const num = (v) => {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

/**
 * 原始报文 → 统一结构。**纯函数**（单测直接喂假数据）。
 * @returns {{key,label,unit,digits,area,points:Array,pending:object|null,lastPeriod:string}}
 */
/** 债券 K 线 → 与 parseMacroRows 同形（period 用日期，value 用收盘收益率） */
export function parseBondRows(ind, klines) {
  const items = [];
  for (const line of klines || []) {
    const p = String(line || '').split(',');
    const t = toSec(p[0]);
    const value = num(p[2]);   // 字段顺序：日期,开,收,高,低,量,额
    if (!t || value === null) continue;
    items.push({ t, period: String(p[0]).slice(0, 10), value, prev: null, publish: null, name: null });
  }
  const points = items.sort((a, b) => a.t - b.t);
  return {
    key: ind.key,
    label: ind.label,
    area: ind.area || null,
    unit: ind.unit,
    digits: ind.digits,
    freq: ind.freq,
    name: ind.label,
    points,
    pending: null,
    lastPeriod: points.length ? points[points.length - 1].period : null,
  };
}

export function parseMacroRows(ind, rows) {
  const foreign = Boolean(ind.source.indicator);
  const items = [];
  for (const r of rows || []) {
    if (!r) continue;
    const t = toSec(r.REPORT_DATE);
    if (!t) continue;
    // 期次文字：海外是 REPORT_DATE_CH；国内多数是 TIME，个别报表（存准率）只有 MONTH_DATE
    const period = (foreign ? r.REPORT_DATE_CH : (r[ind.source.period] || r.TIME || r.MONTH_DATE || r.REPORT_DAY))
      || String(r.REPORT_DATE).slice(0, 10);
    const value = num(foreign ? r.VALUE : r[ind.source.field]);
    items.push({
      t,
      period: String(period).trim(),
      value,
      prev: num(r.PRE_VALUE),
      publish: r.PUBLISH_DATE || null,
      name: r.INDICATOR_NAME || null,
    });
  }
  // 同一个期次可能重复（东财偶尔两条），保留最后一条
  const byT = new Map();
  for (const it of items) byT.set(it.t, it);
  const all = [...byT.values()].sort((a, b) => a.t - b.t);

  const points = all.filter((x) => x.value !== null);
  // 「待公布」只在它比已公布的最新一期还新时才有意义
  const lastPub = points.length ? points[points.length - 1].t : -Infinity;
  const pending = all.find((x) => x.value === null && x.t > lastPub) || null;

  return {
    key: ind.key,
    label: ind.label,
    area: ind.area || null,
    unit: ind.unit,
    digits: ind.digits,
    freq: ind.freq,
    name: (all.find((x) => x.name) || {}).name || ind.label,
    points,
    pending: pending ? { period: pending.period, publish: pending.publish, prev: pending.prev } : null,
    lastPeriod: points.length ? points[points.length - 1].period : null,
  };
}

/** 数值格式化（面板与单测共用）：pct 带正负号，指数/金额不带 */
export function fmtMacroValue(ind, v) {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—';
  const d = ind.digits == null ? 1 : ind.digits;
  if (ind.unit === 'pct') return `${v > 0 ? '+' : ''}${v.toFixed(d)}%`;
  // r：利率/失业率这类「水平值」，不该带正负号
  if (ind.unit === 'r') return `${v.toFixed(d)}%`;
  if (ind.unit === 'idx') return v.toFixed(d);
  if (ind.unit === 'wan') return `${v.toFixed(d)} 万`;
  // yi：金额。10 万亿以上才换成「万亿」，否则 12,734 亿 比 1.27 万亿 更好横向对比
  if (Math.abs(v) >= 100000) return `${(v / 10000).toFixed(2)} 万亿`;
  return `${v.toLocaleString('zh-CN', { maximumFractionDigits: d })} 亿`;
}

/** 与上一期相比的变化（百分点 / 绝对差），拿不到上一期就返回 null */
export function macroChange(parsed) {
  const p = (parsed && parsed.points) || [];
  if (p.length < 2) return null;
  const a = p[p.length - 1].value;
  const b = p[p.length - 2].value;
  if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
  // 浮点减法会给出 2.7e-17 这种「假零」，界面上会变成「▲ 0.0%」——先收敛到 1e-6
  const d = Math.round((a - b) * 1e6) / 1e6;
  return d === 0 ? 0 : d;
}

/**
 * 把宏观期次变成 K 线的 OHLC（每期一根）。
 *
 * 官方只公布一个数值，「开/高/低/收」只能按**期初→期末**定义：
 *   open  = 上一期的值（首期用本期值，画成十字星）
 *   close = 本期值
 *   high  = max(open, close)，low = min(open, close)
 * 于是每根蜡烛的长度 = 这一期相对上期的变化幅度，红绿 = 上行/下行。
 * 不做「人造振幅」：没有真实的高低点就不编影子，图上看到的就是数据本身。
 */
export function macroCandles(points) {
  const out = [];
  let prev = null;
  for (const p of points || []) {
    if (!p || p.value === null || !Number.isFinite(p.value) || !Number.isFinite(p.t)) continue;
    const open = prev === null ? p.value : prev;
    const close = p.value;
    out.push({
      t: p.t,
      o: open,
      h: Math.max(open, close),
      l: Math.min(open, close),
      c: close,
      v: 0,
      period: p.period,
    });
    prev = close;
  }
  return out;
}

/**
 * 把宏观期次映射到 K 线索引：**阶梯线**（TradingView 上经济数据就是这么画的）。
 * 每个点的值从它的期次时间起生效，直到下一个期次 —— 介于两次发布之间保持上一次的值。
 * points 必须按时间升序（parseMacroRows 已保证）。
 */
export function mapMacroToBars(points, bars) {
  const values = new Array((bars || []).length).fill(null);
  if (!points || !points.length || !bars || !bars.length) return values;
  let k = 0;
  let cur = null;
  for (let i = 0; i < bars.length; i += 1) {
    const t = bars[i].t;
    while (k < points.length && points[k].t <= t) {
      if (points[k].value !== null) cur = points[k].value;
      k += 1;
    }
    values[i] = cur;
  }
  return values;
}

/* ------------------------------------------------------------------ 取数 */

function nativeGet() {
  return (typeof window !== 'undefined' && window.native && window.native.apiGet) || null;
}

async function getJSON(url, timeoutMs = 9000) {
  const call = (async () => {
    const api = nativeGet();
    if (api) {
      const res = await api(url);
      if (!res || !res.ok) throw new Error(`HTTP ${res && res.status}`);
      return JSON.parse(res.body);
    }
    const res = await fetch(url, { headers: { Accept: 'application/json' } });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  })();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('超时')), timeoutMs);
    call.then((v) => { clearTimeout(timer); resolve(v); }, (e) => { clearTimeout(timer); reject(e); });
  });
}

function readCache() {
  try {
    const raw = localStorage.getItem(CACHE_KEY);
    if (!raw) return {};
    const j = JSON.parse(raw);
    return (j && j.items && typeof j.items === 'object') ? j.items : {};
  } catch { return {}; }
}

function writeCache(patch) {
  try {
    // loadMacro 会并发更新多个指标；写回前必须合并磁盘上的最新快照，
    // 否则先完成的请求会被后完成的旧快照覆盖，最终只剩最后一个指标。
    const items = Object.assign(readCache(), patch || {});
    localStorage.setItem(CACHE_KEY, JSON.stringify({ at: Date.now(), items }));
  } catch { /* 配额满就算了 */ }
}

/** 读缓存（面板打开时先渲染一版，不用等网络） */
export function readMacroCache(region) {
  const items = readCache();
  return indicatorsOf(region)
    .map((ind) => items[ind.key])
    .filter((x) => x && x.points && x.points.length);
}

export function clearMacroCache() {
  try { localStorage.removeItem(CACHE_KEY); } catch { /* noop */ }
}

/** 单指标：缓存命中且未过期就直接用 */
export async function loadIndicator(ind, { force = false } = {}) {
  const items = readCache();
  const hit = items[ind.key];
  if (!force && hit && Date.now() - (hit.at || 0) < CACHE_TTL && hit.points && hit.points.length) {
    return hit;
  }
  const j = await getJSON(macroUrl(ind));
  if (!j) throw new Error('东财没有返回数据');
  let parsed;
  if (ind.source.kind === 'bond') {
    if (!j.data || !j.data.klines) throw new Error((j && j.message) || '东财没有返回数据');
    parsed = { ...parseBondRows(ind, j.data.klines), at: Date.now() };
  } else {
    if (j.success === false || !j.result) throw new Error((j && j.message) || '东财没有返回数据');
    parsed = { ...parseMacroRows(ind, j.result.data), at: Date.now() };
  }
  if (!parsed.points.length) throw new Error('该指标暂无已公布数据');
  writeCache({ [ind.key]: parsed });
  return parsed;
}

/**
 * 一个区域的整组指标。
 * 并发 4 个：东财对同一 IP 的并发不算严格，但 28 个并发会偶发空响应，
 * 4 路并行 ≈ 2s 拉完，比串行快、比全并发稳。
 */
export async function loadMacro(region, { force = false, concurrency = 4 } = {}) {
  const list = indicatorsOf(region);
  const out = [];
  const errors = [];
  let i = 0;
  const worker = async () => {
    while (i < list.length) {
      const ind = list[i];
      i += 1;
      try {
        out.push(await loadIndicator(ind, { force }));
      } catch (err) {
        errors.push({ key: ind.key, label: ind.label, reason: String((err && err.message) || err) });
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, list.length) }, worker));
  // 保持目录顺序，不然卡片顺序每次都不一样
  out.sort((a, b) => list.findIndex((x) => x.key === a.key) - list.findIndex((x) => x.key === b.key));
  return { region, items: out, errors, at: Date.now() };
}
