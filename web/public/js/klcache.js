/* K 线缓存：内存 LRU + 磁盘（gzip）两层。
 *
 * 目标：同一「数据源 + 品种 + 周期」只真正拉一次。
 *   · 图上已经有 → 直接命中；
 *   · App 重启后再打开 → 命中磁盘，只补最新几根；
 *   · 回测换参数扫参 → 全命中；
 *   · 回测换成更早的区间 → 只补前面缺的那段。
 *
 * 磁盘由主进程写（<userData>/kline-cache/<key>.json.gz），渲染层拿不到 fs；
 * 存储格式是「数组的数组」再 gzip，1 年 1m（约 52 万根）压完 ~6MB。
 */

import {
  fetchRange, INTERVAL_SEC, PROVIDERS, sessionsBetween, sessionExchangeOf, sessionDaySec,
  isOffSessionBar,
} from './feed.js';

/** 每个周期最多留多少根（决定磁盘与内存的占用上限） */
export const RETENTION = {
  '1m': 700000, '3m': 300000, '5m': 300000, '15m': 300000, '30m': 200000,
  '1h': 200000, '2h': 150000, '4h': 120000, '6h': 100000,
  '1d': 30000, '3d': 12000, '1w': 6000, '1M': 3000,
};
const retentionOf = (iv) => RETENTION[iv] || 100000;

/**
 * 「最近 limit 根」在股票上要按**开市时长**折算成自然时长。
 *
 * A股一天只开 4 小时：1m 的 1000 根横跨 4 个交易日，但 1000 分钟的自然时间
 * 只有 16 小时 —— 隔夜/盘前打开，整个请求窗口都落在休市里，一根都取不到
 * （这就是「股票、指数除日线外拿不到最新数据」的根因之一）。
 * 5m 的 1000 根需要 20 个交易日，而按自然时间算只有 3.5 天，
 * 结果图上只有 144 根，还容易被误当成「数据不全」。
 */
function windowSecFor(limit, step, provider, symbol) {
  const natural = Math.max(1, limit) * step;
  if (!provider || !provider.isStock || step >= 86400) return natural;
  const daySec = sessionDaySec(sessionExchangeOf(symbol));
  if (!daySec) return natural;
  // 外汇是 24x5，一天满 24 小时；再按「需要多少交易日 × 7/5」折算会把窗口平白
  // 放大 40%（1h 的 2500 根变成 149 天），首屏并发翻页反而更慢。补上周末两天即可。
  if (daySec >= 86400) return natural + 2 * 86400;
  // natural/daySec 是「需要多少个**交易日**」，还要折成自然日才能铺开周末
  const days = Math.ceil(natural / daySec);
  const calendar = Math.ceil((days * 7) / 5);
  // 再多留两天：跨周末、长假时不至于把窗口算短
  return calendar * 86400 + 2 * 86400;
}

/** 测试用：验证「最近 N 根」折算出来的自然窗口 */
export const _windowSecFor = windowSecFor;

/** 内存层总根数上限（约 100MB 量级，超了按 LRU 淘汰） */
const MEM_BUDGET_BARS = 1200000;
const mem = new Map();     // key -> bars[]
let memBars = 0;
// 同一个缓存键的取数/写回串行化，避免 load 与 _repair 并发时旧窗口覆盖新窗口。
const queues = new Map();

export const keyOf = (providerId, symbol, interval) => `${providerId}:${symbol}:${interval}`;

/** 缓存键用的 id：镜像/别名源共享同一份历史（binance 与 .vision 是同一家交易所） */
const cacheIdOf = (providerId, provider) => (provider && provider.cacheId) || providerId;

const rowsToBars = (rows) => {
  const out = [];
  for (const r of rows || []) {
    if (!Array.isArray(r) || r.length < 5) continue;
    out.push({ t: +r[0], o: +r[1], h: +r[2], l: +r[3], c: +r[4], v: +(r[5] || 0) });
  }
  return out.sort((a, b) => a.t - b.t);
};

const barsToRows = (bars) => bars.map((b) => [b.t, b.o, b.h, b.l, b.c, b.v]);

const native = () => (typeof window !== 'undefined' ? window.native : null);

function memGet(key) {
  if (!mem.has(key)) return null;
  const v = mem.get(key);
  mem.delete(key);      // LRU：命中后挪到队尾
  mem.set(key, v);
  return v;
}

function memPut(key, bars) {
  if (mem.has(key)) {
    memBars -= mem.get(key).length;
    mem.delete(key);
  }
  mem.set(key, bars);
  memBars += bars.length;
  while (memBars > MEM_BUDGET_BARS && mem.size > 1) {
    const oldest = mem.keys().next().value;
    memBars -= mem.get(oldest).length;
    mem.delete(oldest);
  }
}

async function readDisk(key) {
  const n = native();
  if (!n || !n.cacheRead) return null;
  try {
    const r = await n.cacheRead(key);
    if (!r || !r.ok || !Array.isArray(r.rows) || !r.rows.length) return null;
    return rowsToBars(r.rows);
  } catch {
    return null;
  }
}

async function writeDisk(key, bars) {
  const n = native();
  if (!n || !n.cacheWrite) return false;
  try {
    await n.cacheWrite(key, barsToRows(bars));
    return true;
  } catch {
    return false;
  }
}

/** 合并两段（按 t 去重，后写覆盖先写），返回升序数组 */
export function mergeBars(a, b) {
  if (!a || !a.length) return (b || []).slice().sort((x, y) => x.t - y.t);
  if (!b || !b.length) return a.slice();
  const m = new Map();
  for (const x of a) m.set(x.t, x);
  for (const x of b) m.set(x.t, x);
  return [...m.values()].sort((x, y) => x.t - y.t);
}

/** 日线及以上「只有个位数根」＝ 上游只给了快照，不是历史。
 *
 * 实测（2026-12）：Yahoo 对 399006.SZ（创业板指）、000688.SS（科创50）、CNH=X ，
 * 东财对美股 ETF（ARKK / XLE / AGG…），新浪对部分美股，**无论请求多大的窗口都只回 1 根**。
 * 以前这 1 根会被当成「加载成功」：图上变成一根从最低拉到最高的巨柱、y 轴被撑满，
 * 看着像数据坏了；还会覆盖掉本来正常的缓存。
 *
 * 判据只对日线及以上生效（分钟线有保留期，返回少是正常的），阈值取 3：
 * 1~2 根几乎必然是快照，新股上市首日这种极端情况降级到别源也是同样几根。
 */
const MIN_HISTORY_BARS = 3;
function tooShortHistory(bars, interval) {
  if (!bars || !bars.length) return false;
  if ((INTERVAL_SEC[interval] || 0) < 86400) return false;
  return bars.length < MIN_HISTORY_BARS;
}
/** 测试用 */
export const _tooShortHistory = tooShortHistory;

/**
 * 丢掉落在非交易时段的**分钟线**（周末幽灵日 / 午休 / 盘外）。
 *
 * 上游（尤其港股的同花顺分页）偶尔会把某一天的数据写成「周六」多吐一套，
 * 价格还是别的年份的。这类行一旦进缓存就永远出不去 —— 合并是「后写覆盖、旧的不删」。
 * 所以读和写两头都要过一遍筛子；日线及以上、外汇、加密原样放过（见 isOffSessionBar）。
 */
function dropOffSession(bars, provider, symbol, interval) {
  if (!provider || !provider.isStock || !bars || !bars.length) return bars;
  if ((INTERVAL_SEC[interval] || 0) >= 86400) return bars;
  let cut = false;
  for (const b of bars) {
    if (b && isOffSessionBar(symbol, interval, b.t)) { cut = true; break; }
  }
  if (!cut) return bars;
  return bars.filter((b) => b && !isOffSessionBar(symbol, interval, b.t));
}

/** 只保留最近 n 根 */
const trimTo = (bars, n) => (bars.length > n ? bars.slice(bars.length - n) : bars);

/**
 * 缓存体检：OHLC 必须都是有限的正数。
 *
 * 东财 fqt=1（前复权）是按**减法**扣分红的，长期历史会被扣成负数：
 * 00700.HK 月线 2004 年是 -41、2011 年 -9.6，2012 年穿过 0 再跳到 +5.5；
 * 周线 1170 根里 245 根 ≤ 0。老版本把这批数据写进了缓存，后来取数改成
 * fqt=0 + 本地拆股前复权（全正），但缓存 key 没变，用户就一直读到旧脏数据：
 * 线性轴上表现为「2012 年前一截画不出来」，对数轴上更糟 —— 非正价让
 * PriceScale.fit 把下限兜到 max×1e-6，0~200 被拉成一大片空白。
 *
 * 所以读到这种缓存就当没有，强制整窗重取并覆盖写回（自愈，不用清用户数据）。
 */
export function hasInvalidPrice(bars) {
  for (const b of bars || []) {
    if (!b) return true;
    if (![b.o, b.h, b.l, b.c].every((v) => Number.isFinite(v) && v > 0)) return true;
  }
  return false;
}

/**
 * 给 Promise 加个上限，超时就返回 fallback。
 *
 * 用途：**已经有缓存时**，补最新那几根只是锦上添花。上游被墙的话请求会一直挂着，
 * 不加这个上限，getBars 就永远不 resolve —— 用户看到的是「有缓存也加载不出来」。
 */
function withTimeout(p, ms, fallback) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (v) => { if (!done) { done = true; clearTimeout(timer); resolve(v); } };
    const timer = setTimeout(() => finish(fallback), ms);
    p.then(finish, () => finish(fallback));
  });
}

/** 有缓存时补最新最多等这么久；没缓存时（首屏）给足时间，别把正常慢请求掐了 */
const PATCH_TIMEOUT_MS = 8000;
const COLD_TIMEOUT_MS = 10000;

/** 同一 key 的空洞复查间隔：空洞有时是上游真的没数据，反复白跑会拖慢每次切换；
 *  但也不能太长 —— 第一次补失败了，下一次切换就该再试（以前是 10 分钟，
 *  期内一直「不补」，用户只能手动刷新）。补成功了会立刻清掉这个戳。 */
const GAP_RETRY_MS = 45 * 1000;
const gapChecked = new Map();   // key -> 上次复查时间戳

/** 借来的数据**立刻上屏**，只等这么久就去问当前源。
 *  宁可先给一张「别的源的旧图」（状态会标成「缓存」），也别让首屏空白六七秒
 *  —— 当前源的数据由 `Feed._repair()` 后台接力，拿到就整段替换并推给图表。
 *  这里只做个礼貌性的等待，避免「其实一秒就能拿到」的情况也要闪一下旧图。 */
const BORROW_WAIT_MS = 1500;

/**
 * 只读缓存：**不发任何网络请求**，内存命中就直接返回，没有才读磁盘。
 *
 * 用途：「先把本地 K 线画上去，再去问网络」。首屏不能等 fetchRange ——
 * 上游被墙时它会挂满 8 秒，用户看到的是一张空白图；而本地明明有历史。
 *
 * @param {object} o { provider, providerId, symbol, interval, limit, memOnly }
 * @returns {Promise<Array>} 升序 K 线（没有缓存返回空数组）
 */
export async function readCachedBars(o = {}) {
  const { provider, providerId, symbol, interval, limit = 1000, memOnly = false } = o;
  const key = keyOf(cacheIdOf(providerId, provider), symbol, interval);
  let bars = memGet(key);
  if (!bars && !memOnly) bars = await readDisk(key);
  if (!bars || !bars.length) return [];
  // 负价脏缓存当作没有：让 loadEntry 走正常取数自愈，别把脏图画上屏
  if (hasInvalidPrice(bars)) {
    mem.delete(key);
    return [];
  }
  // 旧版本可能存的是 UTC+8 口径，洗一遍（幂等）
  const norm = provider && provider.normalizeBars ? provider.normalizeBars(bars, interval) : bars;
  if (!norm || !norm.length) return [];
  if (tooShortHistory(norm, interval)) { mem.delete(key); return []; }   // 快照，不算历史
  const out = dropOffSession(norm, provider, symbol, interval);
  if (!mem.has(key)) memPut(key, out);    // 磁盘读出来的顺手进内存层，下次切换零 IO
  return limit > 0 && out.length > limit ? out.slice(out.length - limit) : out;
}

/**
 * 取一段 K 线，优先走缓存，只补缺的部分。
 *
 * @param {object} o
 * @param {object} o.provider     PROVIDERS 里的一项
 * @param {string} o.providerId
 * @param {string} o.symbol
 * @param {string} o.interval
 * @param {number} [o.limit]      不传 from/to 时，取最近这么多根
 * @param {number} [o.from]       起始秒（含）
 * @param {number} [o.to]         结束秒（含）
 * @param {number} [o.maxBars]    本次最多要多少根（默认按周期保留量）
 * @param {boolean} [o.force]     忽略缓存强制重拉
 * @param {boolean} [o.refresh]   手动刷新：保留历史缓存，但把请求窗口整段重取一遍
 * @param {(n:number)=>void} [o.onProgress]
 * @returns {Promise<Array>} 升序 K 线
 */
async function getBarsUnlocked(o) {
  const {
    provider, providerId, symbol, interval,
    limit = 1000, from = null, to = null, maxBars = null, force = false, refresh = false,
    onProgress = null,
    fallbackProviderIds = [],
  } = o;

  const step = INTERVAL_SEC[interval] || 3600;
  const now = Math.floor(Date.now() / 1000);
  const needTo = to != null ? to : now;
  const needFrom = from != null ? from : needTo - windowSecFor(limit, step, provider, symbol);
  const cap = maxBars || retentionOf(interval);
  const key = keyOf(cacheIdOf(providerId, provider), symbol, interval);

  let bars = force ? null : (memGet(key) || await readDisk(key));
  // 旧版减法前复权留下的负价缓存：直接作废整段（内存也清掉），走下面的整窗重取
  if (bars && hasInvalidPrice(bars)) {
    mem.delete(key);
    bars = null;
  }
  // 只有 1~2 根的日线缓存是上游给的快照（Yahoo 的部分指数、东财的美股 ETF 都这样），
  // 画出来就是一根撑满 y 轴的巨柱 —— 当没有缓存，重新问、必要时降级。
  if (bars && tooShortHistory(bars, interval)) {
    mem.delete(key);
    bars = null;
  }
  let borrowed = false;
  let borrowedFrom = null;   // 借自哪个源（上层要如实告诉用户「这不是当前节点的数据」）

  // 当前数据源没有缓存时，看看**同一个品种、同一个周期在别的源下**有没有。
  // 场景：币安连不上会自动降级到 Gate，而历史缓存全是 binance_* 开头的 ——
  // 降级之后 key 一换就什么都读不到，用户看到的是「明明有缓存却加载不出来」。
  // 不同交易所的价格会差一点点，断网时能看图比空白强，所以借来用；
  // 只在「当前源完全没数据」时借，不跟当前源的数据混。
  // 手动刷新时不借：刷新的目的就是要当前源的数据。
  if ((!bars || !bars.length) && !force && !refresh && fallbackProviderIds.length) {
    for (const alt of fallbackProviderIds) {
      const ak = keyOf(cacheIdOf(alt, PROVIDERS[alt]), symbol, interval);
      const ab = memGet(ak) || await readDisk(ak);
      // 别从别的源借一份同样脏的负价数据来顶上
      if (ab && ab.length && !hasInvalidPrice(ab)) {
        // 用**来源**的口径清洗：OKX / LBank 的日线周线是 UTC+8，币安是 UTC。
        // 拿当前 provider 的规则去洗别人的数据，遇到没有 normalizeBars 的源
        // （币安、Gate）就没人洗了，UTC+8 的历史会直接混进来。
        const ap = PROVIDERS[alt];
        bars = ap && ap.normalizeBars ? ap.normalizeBars(ab, interval) : ab;
        borrowed = true;
        borrowedFrom = alt;
        break;
      }
    }
  }

  // 自己名下的缓存也要洗一遍：旧版本可能存的是 UTC+8 口径的时间戳。
  // normalizeBars 是幂等的，已经对齐过的数据原样返回。
  if (!borrowed && bars && bars.length && provider.normalizeBars) {
    bars = provider.normalizeBars(bars, interval);
  }
  // 缓存里可能有「幽灵交易日」的分钟线（上游把某天写成了周六，价格还是别的年份的）。
  // 合并只增不删，不在这里清掉就会一直挂在图上 —— 价格轴被拉高、中间悬着孤零零几簇。
  bars = dropOffSession(bars, provider, symbol, interval);

  // 借来的数据**不写进当前源的 key**：写进去下次就「命中」了，会跳过 borrowed 判断，
  // 接着在当前源上补最新 —— 两个源口径一混，同一个日期就冒出两根 K 线。
  if (bars && bars.length && !borrowed) memPut(key, bars);

  // 算出还要补哪几段
  const jobs = [];
  if (!bars || !bars.length) {
    jobs.push([needFrom, needTo]);
  } else if (borrowed) {
    // 借来的数据只能当「断网时的占位」，**不能当加载完成**：
    // 以前这里直接不给任务，于是别的源那份旧缓存（可能停在一周前）就顶替了当前源，
    // 图上看着有数据、实际永远不更新（5m/30m 只剩一根最新 K 线就是这个症状）。
    // 这里仍然向当前源要一份完整窗口：拿到就整段替换，拿不到才继续用借来的。
    jobs.push([needFrom, needTo]);
  } else if (refresh) {
    // 手动刷新：整段重取（不重建缓存，历史保留）
    jobs.push([needFrom, needTo]);
  } else {
    const first = bars[0].t;
    const last = bars[bars.length - 1].t;
    // 前面缺
    if (needFrom < first) jobs.push([needFrom, Math.min(needTo, first - 1)]);
    // 后面真的缺 → 补；如果请求的是「到现在为止」，最后一根还在走，
    // 也要把末尾两根重取一遍（历史区间则不必，白费请求）
    const live = to == null || needTo >= now - 2 * step;
    if (needTo > last) {
      jobs.push([Math.max(needFrom, last - 2 * step), needTo]);
    } else if (live && !jobs.length) {
      jobs.push([Math.max(needFrom, last - 2 * step), needTo]);
    }
    // 中间的空洞：某次分页失败 / 上游断档会在缓存里留下缺口，而「前后都不缺」
    // 的判断永远刷不到它 —— 图上表现为一段巨大的空白（5m 缺 6 天就是这样）。
    // 只对「最近 N 根」这种连续窗口检查；同一 key 45 秒内只查一次，避免来回切周期时反复白跑。
    //
    // 股票不能按连续时间轴算：A股 5m 一天只有 48 根，夜间/周末/午休全是「洞」，
    // 每次加载都会误判成一整段缺口、白拉一遍全窗口。改成逐根看「两根之间真的开过盘
    // 的时长」——跨夜/午休的区间开市时长为 0，天然不算洞；缺一整天仍能算出来。
    if (from == null && bars.length > 1) {
      const win = bars.filter((b) => b.t >= needFrom && b.t <= needTo);
      if (win.length > 1) {
        const last = win[win.length - 1].t;
        const span = Math.round((last - win[0].t) / step) + 1;
        let holes;
        if (provider.isStock) {
          const ex = sessionExchangeOf(symbol);
          holes = 0;
          for (let i = 1; i < win.length; i += 1) {
            const d = win[i].t - win[i - 1].t;
            if (d <= step * 1.5) continue;
            const traded = sessionsBetween(win[i - 1].t, win[i].t, ex);
            if (traded != null && traded > step * 1.5) holes += Math.round(traded / step) - 1;
          }
        } else {
          holes = span - win.length;
        }
        const tol = provider.isStock ? 3 : Math.max(2, span * 0.02);
        if (holes > tol && Date.now() - (gapChecked.get(key) || 0) > GAP_RETRY_MS) {
          gapChecked.set(key, Date.now());
          jobs.push([Math.max(needFrom, win[0].t), Math.min(needTo, last)]);
        }
      }
    }
  }

  let changed = false;
  let shortSnapshot = 0;      // 上游「只给快照」时回了几根（用于报错文案）
  const hasCache = Boolean(bars && bars.length);
  for (const [f, t] of jobs) {
    if (!(t >= f)) continue;
    // 补最新往往只要 2~5 根，但默认页大小是 1000/2000 —— 白拉一大堆历史，
    // 又慢又容易顶到超时上限。有缓存时按实际需要收窄页大小。
    // 借来的数据要**整段替换**，走满页：一次拿满整个窗口，少一次分页就少一次
    // 「某一页失败 → 整段没法替换 → 只能继续用旧缓存」的机会（4h 要翻 3 页时最容易中）。
    const need = Math.max(1, Math.ceil((t - f) / step));
    // 手动整段重取（refresh）走满页：它的窗口就是整个首屏，按「补最新」收窄到 500
    // 会变成十几页小请求，比之前还慢。
    const pageSize = (borrowed || refresh) ? 0 : (hasCache ? Math.min(500, Math.max(60, need * 3)) : 0);
    const pull = () => fetchRange(provider, providerId, symbol, interval, f, t, {
      maxBars: cap,
      pageSize,
      onProgress: (n) => { if (onProgress) onProgress(n); },
    });

    // 有缓存 → 补最新只是优化，超时就用缓存；没缓存 → 这是首屏，多等一会儿。
    // 借来的数据只等 3s：能拿到就整段替换，拿不到先用借的，后台由上层再补一次。
    const budget = borrowed ? BORROW_WAIT_MS : (hasCache ? PATCH_TIMEOUT_MS : COLD_TIMEOUT_MS);
    const t0 = Date.now();
    let got = await withTimeout(pull(), budget, null);
    // 只有「快速失败」才重试（连接被拒、数据源限流这类抖一下就好）。
    // 真超时说明上游就是不通，再等一轮只会把用户干等的时间翻倍；借来的数据也不重试。
    const fastFail = Date.now() - t0 < 2500;
    if ((!got || !got.length) && hasCache && fastFail && !borrowed) {
      got = await withTimeout(pull(), budget, null);
    }
    // 日线窗口要 20 根以上却只回来 1~2 根 → 上游只给了快照（不是「数据很新」）。
    // 按这一页失败处理：不合并、不落盘，最后没缓存时抛出明确原因，让上层降级。
    if (got && got.length && step >= 86400 && need >= 20 && got.length < MIN_HISTORY_BARS) {
      shortSnapshot = Math.max(shortSnapshot, got.length);
      got = null;
    }
    if (got && got.length) {
      if (borrowed) {
        // 借来的数据前面算过「整段替换」：混起来会出现「历史是 A 所、最新几根是 B 所」
        // 的价格断层。只有拿到的量够覆盖这个窗口才替换，避免一次半截响应把图变短。
        const want = Math.min(limit, Math.max(1, Math.ceil((needTo - needFrom) / step)));
        if (got.length >= want * 0.6) {
          bars = got.slice().sort((x, y) => x.t - y.t);
          borrowed = false;
          borrowedFrom = null;
          changed = true;
        }
      } else {
        bars = mergeBars(bars, got);
        changed = true;
      }
    }
  }

  // 一根都没有、而且上游明确只回了快照：报清楚原因（上层会据此降级到别的源）
  if ((!bars || !bars.length) && shortSnapshot) {
    throw new Error(`${symbol} 暂无 ${interval} 历史（上游只返回 ${shortSnapshot} 根快照）`);
  }
  if (!bars) bars = [];
  // 上游这次要是又塞了幽灵交易日的行，别让它落盘（读的时候还会再筛一次，双保险）
  if (changed) bars = dropOffSession(bars, provider, symbol, interval);
  // 真的补到数据了 → 解除空洞复查的节流，下次切回来还能立刻补（洞可能补了一半）
  if (changed) gapChecked.delete(key);
  const trimmed = trimTo(bars, retentionOf(interval));
  // 借来的数据连内存都别放（见上），否则下次就「命中」了，源头标记全丢
  if (!borrowed && (changed || !mem.has(key))) {
    memPut(key, trimmed);
    // 只有真的补到新数据、且价格全为正才落盘：避免把上游偶发返回的负价又写回磁盘
    if (changed && !hasInvalidPrice(trimmed)) writeDisk(key, trimmed);
  }

  // 按请求区间裁剪
  let out = trimmed;
  if (from != null) out = out.filter((b) => b.t >= needFrom);
  if (to != null) out = out.filter((b) => b.t <= needTo);
  // 没指定起点时，按「最近 limit 根」裁剪（指定了 to 也一样，limit 是根数上限）
  if (from == null && out.length > limit) out = out.slice(out.length - limit);
  if (out.length > cap) out = out.slice(out.length - cap);
  // 借来的数据要能被上层识别：图表状态得写「缓存·借自 XX」，不能冒充当前节点的实时行情
  if (borrowedFrom) {
    try { Object.defineProperty(out, 'borrowedFrom', { value: borrowedFrom, enumerable: false }); } catch { /* 数组冻结等极端情况忽略 */ }
  }
  return out;
}

/** 同 key 串行取数：后到的刷新必须看到前一次已写回的最新缓存。 */
export function getBars(o) {
  const key = keyOf(cacheIdOf(o.providerId, o.provider), o.symbol, o.interval);
  const prev = queues.get(key) || Promise.resolve();
  const run = prev.catch(() => {}).then(() => getBarsUnlocked(o));
  queues.set(key, run);
  const done = () => { if (queues.get(key) === run) queues.delete(key); };
  run.then(done, done);
  return run;
}

/** 缓存占用情况（给界面/诊断用） */
export async function cacheInfo() {
  const n = native();
  const memList = [...mem.entries()].map(([k, v]) => ({ key: k, bars: v.length }));
  if (!n || !n.cacheStats) return { mem: { total: memBars, entries: memList }, disk: null };
  const disk = await n.cacheStats().catch(() => null);
  return { mem: { total: memBars, entries: memList }, disk };
}

/** 清空两层缓存 */
export async function clearCache() {
  mem.clear();
  memBars = 0;
  gapChecked.clear();
  const n = native();
  if (n && n.cacheClear) await n.cacheClear().catch(() => {});
}

/** 测试用：把内存层清掉（磁盘层由 fake native 控制） */
export function _resetMem() {
  mem.clear();
  memBars = 0;
  gapChecked.clear();
}
