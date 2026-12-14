/* 雅虎财经（Yahoo Finance）行情适配层
 *
 * 雅虎没有官方公开 API，这里用的是网页自己那一套非公开端点：
 *   GET https://query1|query2.finance.yahoo.com/v8/finance/chart/<ticker>
 *       ?interval=1m|5m|15m|30m|60m|1d|1wk|1mo&period1=<秒>&period2=<秒>&includePrePost=false
 *
 * 口径与踩点（2026-12，本机实测）：
 *   · 返回体：chart.result[0].timestamp[] + indicators.quote[0].{open,high,low,close,volume}，
 *     close 为 null 的位置是停牌/无成交，必须整根丢掉（否则图上会出现价格 0 的针）。
 *   · 单次请求有硬上限：1m 只能 7 天（且只保留最近 30 天）；2m~30m 60 天；
 *     60m 730 天；日线及以上基本不设限。超过上限雅虎直接报错而不是截断，
 *     所以按窗口分段往前翻，不能像币安那样「一次要 2000 根」。
 *   · 日线的 timestamp 是「交易所当地开盘时刻」（美股 13:30/14:30 UTC），
 *     与本项目其它源「北京 00:00 落桶」不同，混在一起会整体错位一天；
 *     这里统一按**交易所时区的日期**折回北京 00:00（与 feed.js::emTime 一致）。
 *   · 用 quote.close 而不是 adjclose：close 已做拆股调整、不含分红再投，
 *     与东财 fqt=0 + 本地拆股前复权的口径对得上；adjclose 会把历史价格压得比
 *     任何一家国内源都低，切换节点时看着像「换了只票」。
 *   · 国内网络/机房 IP 常被雅虎边缘节点直接 429（Edge: Too Many Requests），
 *     与代码无关。两个域名都失败时如实抛 429，由上层显示「被限流」。
 *     搜索 / 报价仍委托东财（feed.js 里 spread Eastmoney），切节点不会丢代码联想。
 *
 * 纯函数（代码映射 / 解析 / 窗口）都导出，Node 单测不联网即可覆盖。
 */

export const YAHOO_INTERVALS = ['1m', '5m', '15m', '30m', '1h', '1d', '1w', '1M'];

/** 本项目周期 → 雅虎 interval（雅虎的「小时」叫 60m，「周」叫 1wk，「月」叫 1mo） */
const YAHOO_IV = {
  '1m': '1m', '5m': '5m', '15m': '15m', '30m': '30m',
  '1h': '60m', '1d': '1d', '1w': '1wk', '1M': '1mo',
};

/** 各周期秒数（不 import feed.js，避免循环依赖） */
const STEP_SEC = {
  '1m': 60, '5m': 300, '15m': 900, '30m': 1800,
  '1h': 3600, '1d': 86400, '1w': 604800, '1M': 2592000,
};

/** 单次请求最多覆盖多少个自然日（雅虎硬限制，超了直接报错） */
export const YAHOO_MAX_DAYS = {
  '1m': 7, '5m': 60, '15m': 60, '30m': 60, '1h': 730,
  '1d': 36500, '1w': 36500, '1M': 36500,
};

/** 按 K 线根数折算自然日时要乘的倍数：交易时段只占一天的一小截，
 *  不留够倍数的话一个窗口取回来的根数总比 limit 少一大半，翻页次数白白翻几倍。 */
function sessionFactor(ex, tf) {
  if (STEP_SEC[tf] >= 86400) return 1.7;          // 日线：一年 252 个交易日 → ≈1.45，留点余量
  if (ex === 'FX') return 1.6;                    // 外汇 24x5，周末两天
  // 股票：A股/港股一天 4~5.5 小时、美股 6.5 小时，日历/交易时段 ≈ 4~6 倍；
  // 取 8 是为了让 1h 一次就能覆盖 730 天上限，少翻两页
  return 8;
}

/** 单次 klines() 最多交出去多少根（避免调用方要「全历史」时把内存打爆） */
const MAX_BARS = 8000;

/** 雅虎对分钟线的**保留期**（不是单次窗口）：超出这条线不是返回空数组，而是直接 422，
 *  所以必须在请求前夹住 period1，否则第 2、3 次翻页必然失败。
 *  1m 只留 30 天、2m~30m 留 60 天、60m 留 730 天；日线及以上不设限。 */
const YAHOO_RETENTION_DAYS = {
  '1m': 30, '5m': 60, '15m': 60, '30m': 60, '1h': 730,
};

const YAHOO_HOSTS = ['https://query1.finance.yahoo.com', 'https://query2.finance.yahoo.com'];
let yahooHostIdx = 0;

/** 指数代码 → 雅虎 ticker。没列到的按 ^<code> 兜底（雅虎的指数命名习惯） */
const IDX_TICKER = {
  HSI: '^HSI', NDX: '^NDX', DJIA: '^DJI', DJI: '^DJI', SPX: '^GSPC', GSPC: '^GSPC',
  IXIC: '^IXIC', COMP: '^IXIC', RUT: '^RUT', VIX: '^VIX', N225: '^N225',
  GDAXI: '^GDAXI', DAX: '^GDAXI', FTSE: '^FTSE', CAC: '^FCHI', STOXX50: '^STOXX50E',
  KOSPI: '^KS11', TWSE: '^TWII', SENSEX: '^BSESN', AEX: '^AEX', ASX: '^AXJO', TSX: '^GSPTSE',
};

/** 日线落桶时用哪个时区的「交易日」——必须按交易所本地日期，不能用北京日期：
 *  美股 16:00 ET 收盘已经是北京次日凌晨，按北京日期折会整体错一天。 */
const TZ_BY_SUFFIX = {
  US: 'America/New_York',
  HK: 'Asia/Shanghai', SH: 'Asia/Shanghai', SZ: 'Asia/Shanghai', BJ: 'Asia/Shanghai',
  FX: 'UTC',
};
const IDX_TZ = {
  HSI: 'Asia/Shanghai', NDX: 'America/New_York', DJIA: 'America/New_York',
  SPX: 'America/New_York', IXIC: 'America/New_York', RUT: 'America/New_York',
  VIX: 'America/New_York', N225: 'Asia/Tokyo', GDAXI: 'Europe/Berlin',
};

/* ------------------------------------------------------------ 代码映射 */

function splitSuffix(symbol) {
  const s = String(symbol || '').trim().toUpperCase();
  const i = s.lastIndexOf('.');
  if (i < 0) return { code: s, ex: '' };
  return { code: s.slice(0, i), ex: s.slice(i + 1) };
}

/**
 * 本项目符号 → 雅虎 ticker
 *   AAPL.US → AAPL        BRK.B.US → BRK-B
 *   600519.SH → 600519.SS 000001.SZ → 000001.SZ
 *   00700.HK → 0700.HK    09988.HK → 9988.HK（雅虎港股固定 4 位）
 *   SPX.IDX → ^GSPC       EURUSD.FX → EURUSD=X   USDJPY.FX → JPY=X
 */
export function yahooTickerOf(symbol) {
  const { code, ex } = splitSuffix(symbol);
  if (!ex) throw new Error(`雅虎数据源需要带后缀的代码（示例 AAPL.US / 600519.SH / EURUSD.FX）`);
  switch (ex) {
    case 'US':
      // 雅虎用连字符写股份类别（BRK-B），东财/本项目用点（BRK.B）
      return code.replace(/[.\/]/g, '-');
    case 'HK': {
      const n = code.replace(/^0+/, '').padStart(4, '0');
      return `${n}.HK`;
    }
    case 'SH':
      return `${code}.SS`;
    case 'SZ':
      return `${code}.SZ`;
    case 'BJ':
      throw new Error('雅虎没有北交所行情（.BJ），请切回东方财富');
    case 'IDX':
      return IDX_TICKER[code] || `^${code}`;
    case 'FX': {
      // 雅虎的美元直盘不写 USD 前缀：USDJPY → JPY=X，USDCNH → CNH=X；
      // 非美元基准的货币对才写全（EURUSD=X）。
      if (code.length === 6 && code.startsWith('USD')) return `${code.slice(3)}=X`;
      return `${code}=X`;
    }
    default:
      throw new Error(`雅虎数据源不支持 ${symbol}（示例 AAPL.US / 00700.HK / SPX.IDX / EURUSD.FX）`);
  }
}

/** 日线落桶时用哪个时区（供单测断言与排查用） */
export function yahooTzOf(symbol) {
  const { code, ex } = splitSuffix(symbol);
  if (ex === 'IDX') return IDX_TZ[code] || 'UTC';
  return TZ_BY_SUFFIX[ex] || 'UTC';
}

const tzFmt = new Map();
function tzFormatter(tz) {
  let f = tzFmt.get(tz);
  if (!f) {
    // en-CA 的日期格式正好是 YYYY-MM-DD，直接可拆，不用自己拼年/月/日
    f = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' });
    tzFmt.set(tz, f);
  }
  return f;
}

/** 交易日 → 北京 00:00 的时间戳（= UTC 前一日 16:00），与 emTime 的日线口径一致 */
export function dayStampOf(tSec, tz = 'UTC') {
  const s = tzFormatter(tz).format(new Date(tSec * 1000));
  const [y, m, d] = s.split('-').map(Number);
  if (!y || !m || !d) return null;
  return Math.floor(Date.UTC(y, m - 1, d) / 1000) - 8 * 3600;
}

/* ------------------------------------------------------------ 解析 */

const pct = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);

/**
 * 雅虎 chart 响应 → 本项目 K 线
 * @param {object} j 已经 JSON.parse 过的响应体
 * @param {string} symbol 本项目符号（用来决定日线落桶时区）
 * @param {string} tf 本项目周期
 */
export function parseYahooChart(j, symbol, tf = '1d') {
  const chart = j && j.chart;
  const err = chart && chart.error;
  if (err) throw new Error(`雅虎：${err.description || err.code || '返回错误'}`);
  const r = chart && Array.isArray(chart.result) ? chart.result[0] : null;
  if (!r) throw new Error('雅虎返回空结果');

  const ts = Array.isArray(r.timestamp) ? r.timestamp : [];
  const q = ((r.indicators && r.indicators.quote) || [])[0] || {};
  const daily = tf === '1d' || tf === '1w' || tf === '1M';
  const tz = daily ? yahooTzOf(symbol) : null;

  const byT = new Map();     // 日线偶尔会返回同一交易日两次（含盘前那根），后到的覆盖前面的
  for (let i = 0; i < ts.length; i += 1) {
    const c = pct(q.close ? q.close[i] : null);
    if (!Number.isFinite(ts[i]) || c == null) continue;
    const t = daily ? dayStampOf(ts[i], tz) : ts[i];
    if (!t) continue;
    const o = pct(q.open ? q.open[i] : null);
    const h = pct(q.high ? q.high[i] : null);
    const l = pct(q.low ? q.low[i] : null);
    const v = pct(q.volume ? q.volume[i] : null);
    byT.set(t, {
      t,
      o: o == null ? c : o,
      h: h == null ? c : h,
      l: l == null ? c : l,
      c,
      v: v == null ? 0 : v,
    });
  }
  const bars = [...byT.values()].sort((a, b) => a.t - b.t);
  // 价格全 0 / 负价是脏数据（雅虎对极老的周月线偶尔给 0），整根丢掉
  return bars.filter((b) => b.c > 0 && b.o > 0);
}

/* ------------------------------------------------------------ 网络 */

/** 单测注入点：拿到 URL 直接回一个对象（不联网） */
let transport = null;
export function __setYahooTransport(fn) { transport = fn; }
export function __resetYahooHost() { yahooHostIdx = 0; }

async function httpJson(url) {
  if (transport) return transport(url);
  if (typeof window !== 'undefined' && window.native && window.native.apiGet) {
    const res = await window.native.apiGet(url);
    if (!res || !res.ok) throw new Error(`HTTP ${res ? res.status : 0} ${url}`);
    return JSON.parse(res.body);
  }
  const res = await fetch(url, { headers: { Accept: 'application/json' } });
  if (!res.ok) throw new Error(`HTTP ${res.status} ${url}`);
  return res.json();
}

/** 429 单独给一句人话：雅虎对陌生 IP（机房/共享出口）几乎是「先限流再说」 */
function rateLimitError(url) {
  const e = new Error(`HTTP 429 ${url}\n雅虎对该 IP 限流（Edge: Too Many Requests），换网络或稍后重试`);
  e.rateLimited = true;
  return e;
}

async function fetchChart(ticker, iv, fromSec, toSec) {
  const qs = `?interval=${iv}&period1=${Math.floor(fromSec)}&period2=${Math.floor(toSec)}`
    + '&includePrePost=false';
  let lastErr = null;
  for (let i = 0; i < YAHOO_HOSTS.length; i += 1) {
    const idx = (yahooHostIdx + i) % YAHOO_HOSTS.length;
    const url = `${YAHOO_HOSTS[idx]}/v8/finance/chart/${encodeURIComponent(ticker)}${qs}`;
    try {
      const j = await httpJson(url);
      yahooHostIdx = idx;      // 记住能用的域名，下次直接命中
      return j;
    } catch (err) {
      lastErr = err;
      // 429 换域名也没用（同一套边缘节点），直接把原始报错抛上去
      if (err && err.rateLimited) break;
      if (/HTTP 429/.test(String(err && err.message))) {
        lastErr = rateLimitError(url);
        break;
      }
    }
  }
  throw lastErr || new Error('雅虎不可达');
}

/** 一段窗口按周期折算成自然日秒数（导出给单测断言 7/60/730 天的硬限制）
 *  @param {string} tf 周期
 *  @param {number} wantBars 想覆盖多少根
 *  @param {string} [ex] 市场后缀（US/HK/SH/SZ/IDX/FX），决定交易时段占比 */
export function yahooWindowSec(tf, wantBars, ex = 'US') {
  const step = STEP_SEC[tf];
  if (!step) throw new Error(`雅虎不支持周期 ${tf}`);
  const cap = (YAHOO_MAX_DAYS[tf] || 36500) * 86400;
  const sec = Math.ceil(Math.max(1, wantBars) * step * sessionFactor(ex, tf));
  return Math.min(sec, cap);
}

/**
 * 取 K 线，签名与其它 provider 一致：(symbol, tf, limit, endTime) → 升序 bars
 * endTime 为**秒**级游标（含），limit<=0 时按 500 处理。
 */
export async function yahooBars(symbol, tf, limit = 500, endTime = null) {
  const iv = YAHOO_IV[tf];
  if (!iv) throw new Error(`雅虎不支持周期 ${tf}`);
  const ticker = yahooTickerOf(symbol);
  const { ex } = splitSuffix(symbol);
  const step = STEP_SEC[tf];
  const want = Math.max(1, Math.min(limit > 0 ? limit : 500, MAX_BARS));
  // 一次请求最多能覆盖多少根（1m 7 天 = 10080 根、5m 60 天 = 17280 根…）
  const perReq = Math.max(1, Math.floor(((YAHOO_MAX_DAYS[tf] || 36500) * 86400) / step));

  const nowSec = Math.floor(Date.now() / 1000);
  let cursor = Number.isFinite(endTime) && endTime > 0 ? Math.floor(endTime) : nowSec;
  // 保留期地板：分钟线早于这条线雅虎直接 422，请求前就要夹住
  const keepDays = YAHOO_RETENTION_DAYS[tf];
  const floor = keepDays ? nowSec - keepDays * 86400 + 3600 : 0;
  if (cursor < floor) return [];    // 整个区间都在保留期外：直接认 0 根，不发请求

  const out = new Map();
  for (let guard = 0; guard < 12 && out.size < want; guard += 1) {
    // 每次至少按 500 根铺窗口：只剩几根时要是一个「整交易时段」的量，
    // 否则 64 分钟一段地往回蹭，周末/隔夜全空，一个周期要发七八个请求。
    const span = Math.min(perReq, Math.max(want - out.size, Math.min(want, 500)));
    const back = yahooWindowSec(tf, span, ex);
    // 夹到保留期地板上：少拿几根也比整个请求 422 强
    const from = Math.max(cursor - back, floor);
    if (!(from < cursor)) break;

    let bars;
    try {
      const j = await fetchChart(ticker, iv, from, cursor);
      bars = parseYahooChart(j, symbol, tf);
    } catch (err) {
      // 已经拿到一部分时，后续窗口被拒（422）就当作「没有更早的了」，别把整张图弄没
      if (out.size && /HTTP 422/.test(String(err && err.message))) break;
      throw err;
    }

    let oldest = Infinity;
    const had = out.size;
    for (const b of bars) {
      if (b.t > cursor || b.t < from) continue;
      out.set(b.t, b);
      if (b.t < oldest) oldest = b.t;
    }
    // 这一段一根都没有（长假 / 超出保留期）：整段跳过继续往前翻
    if (!Number.isFinite(oldest)) {
      cursor = from - 1;
      if (cursor < floor) break;
      continue;
    }
    // 这一页没带来任何新 K 线 → 再往前翻也是同一根（Yahoo 对只有快照的标的就这行为），
    // 直接收摊，别为同一根数据连发十几次请求
    if (out.size === had) break;
    cursor = oldest - 1;
    if (cursor < floor) break;
  }

  const bars = [...out.values()].sort((a, b) => a.t - b.t);
  // 日线要 20 根以上却只有 1~2 根：Yahoo 对 399006.SZ（创业板指）、000688.SS（科创50）、
  // CNH=X 这类标的只有当日快照、没有历史。必须报错让上层降级 —— 否则会画成一根
  // 从最低拉到最高的巨柱，y 轴被撑满，看着像数据坏了。
  if (step >= 86400 && want >= 20 && bars.length < 3) {
    throw new Error(`雅虎 ${ticker} 只有 ${bars.length} 根 ${tf}（该源没有它的历史）`);
  }
  return bars.length > want ? bars.slice(bars.length - want) : bars;
}

