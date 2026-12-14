/* Infoway 行情适配层（https://infoway.io）
 *
 * 只做三件事：
 *   1) 把项目内的 symbol（BTCUSDT / 600519.SH / AAPL.US / SPX.IDX）翻译成 Infoway 代码与端点；
 *   2) 把 /v2/batch_kline 的返回字段映射成 { t, o, h, l, c, v }（t 为秒级 UTC）；
 *   3) 管住配额：请求串行排队 + 按套餐限速 + 短缓存 + 429/501 退避。
 *
 * 文档口径（2026-11 实测 + docs.infoway.io）：
 *   · 端点：/stock /crypto /common + /v2/batch_kline，POST JSON，apiKey 走 **请求头**；
 *   · klineType：1=1m 2=5m 3=15m 4=30m 5=1h 6=2h 7=4h 8=1d 9=1w 10=1M 11=1Q 12=1y；
 *   · 单标的单次最多 500 根；多标的每次每标的只回 2 根；
 *   · 返回按时间**倒序**，字段是字符串；timestamp 为「含」的截止秒，翻页用最旧 t - 1；
 *   · 限频：Free 1/s 60/min，Basic 2/s，Premium 10/s，Pro 20/s；
 *   · 业务错误在 JSON 的 ret（HTTP 仍是 200）：501 分钟限频、502 日额度、508 无此标的、
 *     513 历史窗口超套餐、514 无权限（整批失败，不会跳过）。
 *
 * 注意：Infoway **没有** CPI / GDP / 非农这类宏观经济统计接口。经济数据视图见
 * infowayEcon.js：用可交易的宏观代理指标（美元指数 / VIX / 黄金 / 股指期货）呈现，
 * 并在界面上写明口径，不拿行情冒充统计发布值。
 */

export const IFW_BASE = 'https://data.infoway.io';
export const IFW_APPLY_URL = 'https://infoway.io/en/create-account';
export const IFW_PRICING_URL = 'https://infoway.io/en#pricing';

const KEY_STORE = 'tl.infoway.key';
const KEY_CLEARED = 'tl.infoway.key.cleared';
const PLAN_STORE = 'tl.infoway.plan';
const ECON_CACHE = 'tl.infoway.econ.v1';
const ECON_TTL = 10 * 60 * 1000;

/* 内置试用 Key（用户提供）。
 * 优先级：本机保存的 Key > 内置 Key。用户点「保存」清空输入框即写入停用标记，
 * 不会再回落到内置 Key（否则「清除」看起来没生效）。
 * 这是可替换的试用 Key：换账号 / 换套餐只需在设置里粘贴新 Key，不必改代码。 */
const BUILTIN_KEY = 'b0a72a7e207442038c8e5bdcd9390cee-infoway';

/** 套餐 → 每秒请求数（客户端节流用，真实额度仍以服务端为准） */
export const IFW_PLANS = {
  free: { label: 'Free 免费', rps: 1, note: '1 次/秒 · 60 次/分钟' },
  basic: { label: 'Basic', rps: 2, note: '2 次/秒 · 120 次/分钟' },
  premium: { label: 'Premium', rps: 10, note: '10 次/秒 · 600 次/分钟' },
  pro: { label: 'Pro', rps: 20, note: '20 次/秒 · 1200 次/分钟' },
};

export const ifwPlanRps = (plan) => (IFW_PLANS[plan] || IFW_PLANS.free).rps;

function lsGet(k) {
  try { return (typeof localStorage !== 'undefined' && localStorage.getItem(k)) || ''; } catch { return ''; }
}
function lsSet(k, v) {
  try {
    if (typeof localStorage === 'undefined') return;
    if (v) localStorage.setItem(k, v);
    else localStorage.removeItem(k);
  } catch { /* 隐私模式：本次会话仍可用调用方传入的值 */ }
}

export function infowayKey() {
  const own = lsGet(KEY_STORE).trim();
  if (own) return own;
  if (lsGet(KEY_CLEARED) === '1') return '';
  return String(BUILTIN_KEY || '').trim();
}
export function setInfowayKey(key) {
  const v = String(key || '').trim();
  if (v) {
    lsSet(KEY_STORE, v);
    lsSet(KEY_CLEARED, '');
  } else {
    lsSet(KEY_STORE, '');
    // 显式停用：不再回落到内置 Key
    lsSet(KEY_CLEARED, '1');
  }
  clearDenied();
  clearEconCache();
}
export function infowayPlan() {
  const p = lsGet(PLAN_STORE).trim();
  return IFW_PLANS[p] ? p : 'free';
}
export function setInfowayPlan(plan) {
  lsSet(PLAN_STORE, IFW_PLANS[plan] ? plan : '');
  clearDenied();
  clearEconCache();
}

/* ------------------------------------------------- 无权限标的的黑名单缓存
 *
 * 免费 / 试用 Key 往往只放行少数标的，而批量接口的规则是「有一个没权限就整批
 * 514」。不记住的话每 6 秒轮询都会先失败再逐个试，白白烧配额。
 * 这里按代码记 24 小时：批量失败后退化成逐个请求，并把无权限的记下来，
 * 下一轮直接从批量列表里剔掉。换 Key / 换套餐时 clearDenied()。
 */
const DENY_STORE = 'tl.infoway.denied.v1';
const DENY_TTL = 24 * 3600 * 1000;

function readDenied() {
  try {
    const j = JSON.parse(lsGet(DENY_STORE) || '{}');
    const now = Date.now();
    const out = {};
    for (const [k, at] of Object.entries(j || {})) {
      if (Number.isFinite(at) && now - at < DENY_TTL) out[k] = at;
    }
    return out;
  } catch { return {}; }
}

function markDenied(code) {
  try {
    const map = readDenied();
    map[String(code).toUpperCase()] = Date.now();
    lsSet(DENY_STORE, JSON.stringify(map));
  } catch { /* ignore */ }
}

export function clearDenied() {
  try { if (typeof localStorage !== 'undefined') localStorage.removeItem(DENY_STORE); } catch { /* ignore */ }
}

/* --------------------------------------------------------------- 周期映射 */

export const IFW_KLINE_TYPE = {
  '1m': 1, '5m': 2, '15m': 3, '30m': 4, '1h': 5, '2h': 6, '4h': 7,
  '1d': 8, '1w': 9, '1M': 10, '1Q': 11,
};

export const ifwKlineType = (interval) => IFW_KLINE_TYPE[interval] || 0;

/** 顶栏只露真正有数据的周期：Infoway 没有 3m / 6h / 年线。 */
export const IFW_CRYPTO_INTERVALS = ['1m', '5m', '15m', '30m', '1h', '4h', '1d', '1w'];
export const IFW_STOCK_INTERVALS = ['1m', '5m', '15m', '30m', '1h', '1d', '1w', '1M'];

/** 单请求上限（文档：单标的 500 根） */
export const IFW_PAGE_LIMIT = 500;

/* --------------------------------------------------------------- 代码映射 */

/* 项目里的全球指数代码 → Infoway 指数代码。
 * 只列已确认对应的；没列的宁可报错，也不要拿一个相近的指数冒充。 */
const IDX_MAP = {
  HSI: 'HSII',      // 恒生指数
  HSCEI: 'HSHCI',   // 恒生中国企业指数
  HSTECH: 'HSTECH', // 恒生科技
  NDX: 'NAS100',    // 纳斯达克 100
  DJIA: 'US30',     // 道琼斯工业平均
  SPX: 'US500',     // 标普 500
  N225: 'JPN225',   // 日经 225
  GDAXI: 'GER30',   // 德国 DAX 30
  FTSE: 'UK100',    // 英国富时 100
  DXY: 'DXY',       // 美元指数
  VIX: 'VIX',       // 波动率指数
};


const SUPPORTED_STOCK = /\.(SH|SZ|HK|US)$/i;
const UNSUPPORTED = /\.(BJ|MT|FX)$/i;

/**
 * 解析项目 symbol。
 * @returns {{ market:'crypto'|'stock'|'common', code:string }}
 * @throws {Error} 不支持的代码（北交所 / 外汇 / 未知后缀等）
 */
export function ifwCodeOf(symbol) {
  const s = String(symbol || '').trim().toUpperCase();
  if (!s) throw new Error('标的为空');

  if (UNSUPPORTED.test(s)) {
    if (/\.BJ$/.test(s)) throw new Error('Infoway 不提供北交所（.BJ）行情');
    if (/\.FX$/.test(s)) throw new Error('Infoway 外汇请用「外汇」市场的独立数据源');
    if (/\.MT$/.test(s)) throw new Error('贵金属请用「贵金属」数据源');
  }

  if (/\.IDX$/.test(s)) {
    const key = s.slice(0, -4);
    const code = IDX_MAP[key];
    if (!code) throw new Error(`Infoway 没有对应的指数代码：${s}`);
    return { market: 'common', code };
  }

  if (SUPPORTED_STOCK.test(s)) {
    const m = /^(.*)\.(SH|SZ|HK|US)$/.exec(s);
    if (!m) throw new Error(`代码格式不对：${symbol}`);
    const [, code, ex] = m;
    // 港股必须是 5 位：700.HK / 0700.HK 都归一成 00700.HK
    const normalized = ex === 'HK' ? code.replace(/^0*/, '').padStart(5, '0') : code;
    return { market: 'stock', code: `${normalized}.${ex}` };
  }

  // 币安 U 本位永续（.P）Infoway 也认，原样透传
  if (/\.P$/.test(s)) return { market: 'crypto', code: s };

  // 剩余带后缀的（含已下线的合约后缀）一律明确拒绝，别当加密代码发出去
  if (s.includes('.')) throw new Error(`Infoway 不支持该代码后缀：${s}`);

  // 其余按加密处理：BTCUSDT / ETHBTC
  return { market: 'crypto', code: s.replace(/[\s/_-]/g, '') };
}

export function ifwEndpointOf(market) {
  if (market === 'stock') return '/stock/v2/batch_kline';
  if (market === 'common') return '/common/v2/batch_kline';
  return '/crypto/v2/batch_kline';
}

export function ifwTradeEndpointOf(market) {
  if (market === 'stock') return '/stock/batch_trade';
  if (market === 'common') return '/common/batch_trade';
  return '/crypto/batch_trade';
}

/* --------------------------------------------------------------- 错误分类 */

export class InfowayError extends Error {
  constructor(ret, msg, kind) {
    super(msg || `Infoway ret=${ret}`);
    this.name = 'InfowayError';
    this.ret = ret;
    this.kind = kind;
  }
}

const KIND_BY_RET = {
  400: 'param', 404: 'param', 501: 'limit', 502: 'quota', 503: 'param',
  504: 'param', 505: 'param', 506: 'param', 507: 'param', 508: 'symbol',
  509: 'key', 513: 'window', 514: 'permission', 500: 'server', 524: 'network',
};

export function classifyIfwRet(ret, httpStatus = 200) {
  if (ret === 200) return 'ok';
  if (ret === 401 || httpStatus === 401) return 'key';
  if (ret === 429 || httpStatus === 429) return 'limit';
  return KIND_BY_RET[ret] || (httpStatus >= 500 ? 'server' : 'other');
}

/** 给界面看的一句人话（原始 msg 仍挂在 error.message 上） */
export function ifwErrorText(err) {
  const kind = err && err.kind;
  if (kind === 'key') return 'API Key 无效或未配置';
  if (kind === 'permission') return `当前套餐无该标的权限（${err.ret}）`;
  if (kind === 'limit') return '触发限频，已排队重试';
  if (kind === 'quota') return '当日调用额度已用完';
  if (kind === 'window') return '超出套餐允许的历史区间';
  if (kind === 'symbol') return '数据源没有这个标的';
  if (kind === 'param') return `参数被拒绝（${err.ret}）`;
  if (kind === 'network') return '连不上 Infoway';
  return (err && err.message) || 'Infoway 取数失败';
}

/* --------------------------------------------------------------- 请求调度 */

let lastAt = 0;
let chain = Promise.resolve();
let penaltyUntil = 0;

const sleep = (ms) => new Promise((r) => setTimeout(r, Math.max(0, ms)));

/** 串行队列：同一条链上按套餐 rps 排队，避免并发把 1 次/秒的免费档打爆 */
function schedule(task) {
  const run = chain.then(async () => {
    const rps = ifwPlanRps(infowayPlan());
    const gap = Math.ceil(1000 / rps) + 60;
    const wait = Math.max(lastAt + gap - Date.now(), penaltyUntil - Date.now());
    if (wait > 0) await sleep(wait);
    try {
      return await task();
    } finally {
      lastAt = Date.now();
    }
  });
  chain = run.then(() => {}, () => {});
  return run;
}

/** 测试用：注入一个假的网络层（url, method, body, headers）→ { ok,status,body } */
let transport = null;
export function __setInfowayTransport(fn) { transport = fn; }
export function __resetInfowayState() {
  lastAt = 0; penaltyUntil = 0; chain = Promise.resolve();
  mem.clear();
}

async function nativeCall(url, method, body, headers) {
  if (transport) return transport(url, method, body, headers);
  const n = typeof window !== 'undefined' ? window.native : null;
  if (n && (method === 'POST' ? n.apiPost : n.apiGet)) {
    return method === 'POST'
      ? n.apiPost(url, body, headers)
      : n.apiGet(url, headers);
  }
  if (typeof fetch !== 'function') throw new InfowayError(0, '没有可用的网络层', 'network');
  const res = await fetch(url, {
    method,
    headers: { Accept: 'application/json', ...(body != null ? { 'Content-Type': 'application/json' } : {}), ...headers },
    ...(body != null ? { body } : {}),
  });
  return { ok: res.ok, status: res.status, body: await res.text() };
}

function parseEnvelope(res, url) {
  let json = null;
  try { json = JSON.parse(res.body); } catch { /* 网关返回 HTML / 空体 */ }
  if (!json) {
    const kind = res.status === 0 ? 'network' : (res.status === 401 ? 'key' : 'server');
    throw new InfowayError(res.status, `HTTP ${res.status} ${String(url).slice(0, 60)}`, kind);
  }
  if (json.ret !== 200) {
    const kind = classifyIfwRet(json.ret, res.status);
    const err = new InfowayError(json.ret, json.msg || `ret=${json.ret}`, kind);
    err.raw = json.msg;          // 原始英文报文留着排障
    err.message = ifwErrorText(err);
    throw err;
  }
  return json;
}

/**
 * 发一次 Infoway 请求。**密钥只进请求头**，不进 URL（避免日志/代理记录）。
 * 501（分钟限频）/429 会退避后重试一次；其它错误直接抛给上层分类。
 */
async function ifwRequest(path, { method = 'POST', payload = null } = {}) {
  const key = infowayKey();
  if (!key) throw new InfowayError(401, '未配置 Infoway API Key', 'key');
  const url = `${IFW_BASE}${path}`;
  const body = payload == null ? null : JSON.stringify(payload);

  return schedule(async () => {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      let res;
      try {
        res = await nativeCall(url, method, body, { apiKey: key });
      } catch (e) {
        throw new InfowayError(0, String((e && e.message) || e), 'network');
      }
      try {
        return { json: parseEnvelope(res, url), url };
      } catch (err) {
        if (attempt === 0 && (err.kind === 'limit' || err.kind === 'network')) {
          penaltyUntil = Date.now() + 1200;
          continue;
        }
        throw err;
      }
    }
    throw new InfowayError(0, '请求失败', 'network');
  });
}

/* ------------------------------------------------------------------ 缓存 */

const mem = new Map();   // key -> { at, bars }
const MEM_MAX = 120;

const isLiveEnd = (endTime, stepSec) => !endTime || Date.now() / 1000 - endTime < stepSec * 3;

function cacheGet(key) {
  const hit = mem.get(key);
  if (!hit) return null;
  mem.delete(key);
  mem.set(key, hit);
  return hit;
}

function cachePut(key, bars, ttlMs) {
  mem.set(key, { at: Date.now(), bars, ttl: ttlMs });
  while (mem.size > MEM_MAX) mem.delete(mem.keys().next().value);
  return bars;
}

export function clearInfowayCache() { mem.clear(); }

/* ------------------------------------------------------------- K 线取数 */

/**
 * @param {string} symbol 项目 symbol
 * @param {string} interval 1m/5m/15m/30m/1h/4h/1d/1w/1M
 * @param {number} limit 需要的根数（>500 会被夹到 500，由上层翻页）
 * @param {number|null} endTime 含的截止秒（Infoway 的 timestamp）
 * @returns {Promise<Array<{t:number,o:number,h:number,l:number,c:number,v:number}>>}
 */
export async function ifwKlines(symbol, interval, limit = IFW_PAGE_LIMIT, endTime = null) {
  const klineType = ifwKlineType(interval);
  if (!klineType) throw new Error(`Infoway 不支持周期 ${interval}`);
  const { market, code } = ifwCodeOf(symbol);

  const n = Math.max(1, Math.min(Math.floor(limit) || IFW_PAGE_LIMIT, IFW_PAGE_LIMIT));
  const stepSec = interval === '1d' ? 86400 : interval === '1w' ? 604800 : 60;
  const live = isLiveEnd(endTime, stepSec);
  // 实时窗口 10s 内复用；历史窗口 30 分钟内复用（历史不会变，翻页/回放会重复请求）
  const key = `${market}:${code}:${interval}:${n}:${endTime || 'now'}`;
  const hit = cacheGet(key);
  if (hit && Date.now() - hit.at < (live ? 10000 : 30 * 60 * 1000)) return hit.bars;

  const payload = { klineType, klineNum: n, codes: code };
  if (endTime) payload.timestamp = Math.floor(endTime);

  const { json } = await ifwRequest(ifwEndpointOf(market), { payload });
  const bars = parseIfwKlines(json, code);
  if (!bars.length) {
    // 空数组在上层会被当成「加载失败」，这里给一句能定位问题的原因
    throw new InfowayError(204, `${code} 没有返回 K 线（可能停牌 / 合约刚上市）`, 'empty');
  }
  return cachePut(key, bars, live ? 10000 : 30 * 60 * 1000);
}

/**
 * 响应 → bars。纯函数，单测直接喂 JSON。
 * 只取 s 匹配的那一段（多标的请求时 data 里会混着别的标的），按时间升序。
 */
export function parseIfwKlines(json, code) {
  const rows = json && Array.isArray(json.data) ? json.data : [];
  const want = String(code || '').toUpperCase();
  const rec = rows.find((x) => String(x && x.s).toUpperCase() === want);
  const list = (rec && Array.isArray(rec.respList)) ? rec.respList : [];
  const out = [];
  for (const r of list) {
    const t = Math.floor(Number(r.t));
    const o = Number(r.o);
    const h = Number(r.h);
    const l = Number(r.l);
    const c = Number(r.c);
    const v = Number(r.v);
    if (![t, o, h, l, c].every(Number.isFinite)) continue;
    out.push({ t, o, h, l, c, v: Number.isFinite(v) ? v : 0 });
  }
  out.sort((a, b) => a.t - b.t);
  // 同一秒重复（翻页边界）只留一根
  const dedup = [];
  for (const b of out) {
    if (dedup.length && dedup[dedup.length - 1].t === b.t) dedup[dedup.length - 1] = b;
    else dedup.push(b);
  }
  return dedup;
}

/* ---------------------------------------------------------------- 报价 */

/**
 * 自选列表的最新价 / 涨跌幅。
 * 一次 batch_trade 拿价，再一次 batch_kline(1d, 2) 拿前收 —— 都是批量接口，
 * 8 个自选也只花 2 次请求（免费档 1/s，6 秒轮询足够）。
 */
let tickersBusy = false;

/** 慢档一次批量报价可能十几秒：上一轮没回来就别再排一轮（TickerService 每 6 秒调一次） */
export async function ifwTickers(symbols) {
  if (tickersBusy) return [];
  tickersBusy = true;
  try {
    return await ifwTickersInner(symbols);
  } finally {
    tickersBusy = false;
  }
}

async function ifwTickersInner(symbols) {
  const rows = [];
  const items = [];
  for (const s of symbols || []) {
    try {
      const { code } = ifwCodeOf(s);
      items.push({ symbol: s, code });
    } catch { /* 不支持的标的直接跳过，别拖垮整批 */ }
  }
  if (!items.length) return rows;

  // 按市场分批：stock / common / crypto 端点不同
  const byMarket = new Map();
  for (const it of items) {
    const { market } = ifwCodeOf(it.symbol);
    if (!byMarket.has(market)) byMarket.set(market, []);
    byMarket.get(market).push(it);
  }

  const denied = readDenied();
  for (const [market, listAll] of byMarket) {
    // 已知无权限的标的先剔掉：批量接口有一个没权限就整批 514
    const list = listAll.filter((x) => !denied[x.code.toUpperCase()]);
    if (!list.length) continue;
    const codes = list.map((x) => x.code).join(',');
    const byCode = new Map(list.map((x) => [x.code.toUpperCase(), x.symbol]));

    let price = new Map();
    let prev = new Map();

    const takeTrade = (data) => {
      for (const r of data || []) {
        const s = byCode.get(String(r.s || '').toUpperCase());
        const p = Number(r.p);
        if (s && Number.isFinite(p)) price.set(s, { p, t: Number(r.t) });
      }
    };
    try {
      const { json } = await ifwRequest(`${ifwTradeEndpointOf(market)}/${codes}`, { method: 'GET' });
      takeTrade(json.data);
    } catch (e) {
      // 整批被拒：退化成逐个请求，能拿到几个是几个，并把无权限的记下来
      if (e.kind === 'permission') {
        for (const it of list) {
          try {
            const { json } = await ifwRequest(`${ifwTradeEndpointOf(market)}/${it.code}`, { method: 'GET' });
            takeTrade(json.data);
          } catch (e2) {
            if (e2.kind === 'permission') markDenied(it.code);
          }
        }
      }
    }

    const takeKline = (data) => {
      for (const rec of data || []) {
        const s = byCode.get(String(rec.s || '').toUpperCase());
        const rows2 = rec.respList || [];
        if (!s || !rows2.length) continue;
        // 倒序：第 0 根是今天，第 1 根是前收
        prev.set(s, Number(rows2[1] ? rows2[1].c : rows2[0].o));
      }
    };
    try {
      const { json } = await ifwRequest(ifwEndpointOf(market), {
        payload: { klineType: 8, klineNum: 2, codes },
      });
      takeKline(json.data);
    } catch (e) {
      if (e.kind === 'permission') {
        for (const it of list) {
          try {
            const { json } = await ifwRequest(ifwEndpointOf(market), {
              payload: { klineType: 8, klineNum: 2, codes: it.code },
            });
            takeKline(json.data);
          } catch (e2) {
            if (e2.kind === 'permission') markDenied(it.code);
          }
        }
      }
    }

    for (const it of list) {
      const q = price.get(it.symbol);
      const base = prev.get(it.symbol);
      const p = q ? q.p : base;
      if (!Number.isFinite(p)) continue;
      const changePct = Number.isFinite(base) && base > 0 ? ((p - base) / base) * 100 : null;
      rows.push({ symbol: it.symbol, price: p, changePct, volume: null, name: null });
    }
  }
  return rows;
}

/* ---------------------------------------------------------- 经济数据视图
 *
 * Infoway 没有宏观经济统计接口（无 CPI / GDP / 非农发布值）。这里给一个
 * **明确标注口径**的宏观代理看板：美元指数、VIX、美股大盘、黄金、A50、美债期货。
 * 只展示日线收盘与 30 日走势，不做 K 线；数据源仍是 Infoway 的 /common。
 */
export const IFW_ECON = [
  { code: 'DXY', name: '美元指数', note: 'DXY · 全球美元强弱' },
  { code: 'VIX', name: 'VIX 波动率', note: 'CBOE · 美股风险偏好' },
  { code: 'US500', name: '标普 500', note: 'US500 · 美股大盘' },
  { code: 'NAS100', name: '纳斯达克 100', note: 'NAS100 · 科技股风险偏好' },
  { code: 'XAUUSD', name: '现货黄金', note: 'XAU/USD · 避险资产' },
  { code: 'HSII', name: '恒生指数', note: 'HSII · 港股风险偏好' },
];

function readEconCache() {
  try {
    const j = JSON.parse(lsGet(ECON_CACHE) || 'null');
    if (j && Array.isArray(j.items) && Date.now() - j.at < ECON_TTL) return j.items;
  } catch { /* ignore */ }
  return null;
}
function writeEconCache(items) {
  try { lsSet(ECON_CACHE, JSON.stringify({ at: Date.now(), items })); } catch { /* 配额满就算了 */ }
}

/**
 * 逐标的取 30 根日线。多次请求在免费档要排队，所以按顺序返回并回调进度。
 * @param {(item:object)=>void} [onItem]
 */
export async function fetchEconSnapshot(onItem = null) {
  const cached = readEconCache();
  if (cached) {
    for (const it of cached) if (onItem) onItem(it);
    return cached;
  }
  const out = [];
  for (let i = 0; i < IFW_ECON.length; i += 1) {
    const def = IFW_ECON[i];
    let item;
    try {
      const { json } = await ifwRequest(ifwEndpointOf('common'), {
        payload: { klineType: 8, klineNum: 30, codes: def.code },
      });
      const bars = parseIfwKlines(json, def.code);
      const last = bars[bars.length - 1] || null;
      const prev = bars[bars.length - 2] || null;
      item = {
        ...def,
        status: 'ok',
        last: last ? last.c : null,
        changePct: last && prev && prev.c > 0 ? ((last.c - prev.c) / prev.c) * 100 : null,
        asOf: last ? last.t : null,
        closes: bars.map((b) => b.c),
      };
    } catch (err) {
      item = { ...def, status: err.kind || 'error', error: ifwErrorText(err) };
    }
    out.push(item);
    if (onItem) onItem(item);
  }
  // 成功与「套餐未授权」都缓存：额度/权限 10 分钟内不会变，避免反复打开反复排队
  writeEconCache(out);
  return out;
}

/** 清经济数据缓存（换 Key / 换套餐后强制刷新） */
export function clearEconCache() {
  try { if (typeof localStorage !== 'undefined') localStorage.removeItem(ECON_CACHE); } catch { /* noop */ }
}
