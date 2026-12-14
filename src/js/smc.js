/* Smart Money Concepts（ICT / SMC）指标算法 —— 纯 JS 移植
 *
 * 参考：joshyattridge/smart-money-concepts v0.0.27（MIT），smartmoneyconcepts/smc.py。
 * 原库是 pandas/numpy 的 Python 包，本文件把它的 8 个指标重写成不依赖 DOM、
 * 不依赖任何第三方库的纯函数，可直接被 indicators.js 注册、被 Node 单测调用。
 *
 * 统一输入 bars = [{ t, o, h, l, c, v }]（t 为秒级时间戳，v 可缺省）。
 * 输出统一用「事件数组」：每个事件带 i（bars 下标）、dir（1 看涨 / -1 看跌）以及
 * 该事件自己的价位、缓解点等；没有事件就是空数组，而不是等长的 NaN 数组 ——
 * 图表层只需要遍历几十个几何图形，不需要逐根扫描。
 *
 * 口径说明（与原库的差异均在此登记，避免以后误当成 bug 改回去）：
 *  1. swing_highs_lows 的 rolling 窗口是 [i-L+1, i+L]，共 2L 根，前 2L-1 根与
 *     后 L 根无值。这一点严格照抄。默认 L 由上层参数给出（原库默认 50）。
 *  2. previous_high_low：原库用 searchsorted 求「起始时间 < 当前 K 线」的周期数再减 2，
 *     K 线时间戳恰好等于周期起点时会再退一格，导致前高落在上上个周期（README 亦记录
 *     「broken high/low」有问题）。本移植取「上一个已完成周期」，语义与
 *     TradingView 的 Previous Day High/Low 一致。
 *  3. ob：原库 bullish 分支的 default 初值写成 obBtm=high / obTop=low（上下颠倒），
 *     仅在跨越数正好为 1 时生效。本移植统一为 top=high / bottom=low。
 *  4. retracements：原库把「前 3 段数据不足」的位置清零为 0；本移植置 null，
 *     避免图上画出一条假的 0% 直线。
 */
import { clamp } from './util.js';

const isNum = (v) => typeof v === 'number' && Number.isFinite(v);
const vol = (b) => (isNum(b.v) ? b.v : 0);
const round1 = (x) => Math.round(x * 10) / 10;

/* ------------------------------------------------------------------ 1. 波段高低点 */

/**
 * Swing Highs / Lows —— 其余 4 个指标（BOS/CHOCH、OB、Liquidity、Retracements）的公共输入。
 * 返回 { hl: (null|1|-1)[], level: (number|null)[] }，与 bars 等长。
 */
export function swingHighsLows(bars, swingLength = 50) {
  const n = bars.length;
  const hl = new Array(n).fill(null);
  const level = new Array(n).fill(null);
  const L = Math.max(1, Math.round(swingLength));
  const win = 2 * L;
  // rolling 需要满窗口：有效下标为 [2L-1, n-L-1]，即至少需要 3L 根 K 线
  if (n < 3 * L) return { hl, level };

  for (let i = win - 1; i <= n - L - 1; i += 1) {
    let mx = -Infinity;
    let mn = Infinity;
    for (let k = i - L + 1; k <= i + L; k += 1) {
      if (bars[k].h > mx) mx = bars[k].h;
      if (bars[k].l < mn) mn = bars[k].l;
    }
    // 原库是 high == rolling_max ? 1 : (low == rolling_min ? -1 : NaN)，
    // 即高点优先；同为一根既是最高又是最低（十字星）时记 1。
    if (bars[i].h === mx) { hl[i] = 1; level[i] = bars[i].h; }
    else if (bars[i].l === mn) { hl[i] = -1; level[i] = bars[i].l; }
  }

  // 相邻同类极点去重：高点保留更高的、低点保留更低的，直到收敛
  for (let guard = 0; guard < n; guard += 1) {
    const pos = [];
    for (let k = 0; k < n; k += 1) if (hl[k] !== null) pos.push(k);
    if (pos.length < 2) break;
    const rm = new Array(pos.length).fill(false);
    for (let k = 0; k < pos.length - 1; k += 1) {
      const a = pos[k];
      const b = pos[k + 1];
      if (hl[a] === 1 && hl[b] === 1) {
        if (bars[a].h < bars[b].h) rm[k] = true; else rm[k + 1] = true;
      } else if (hl[a] === -1 && hl[b] === -1) {
        if (bars[a].l > bars[b].l) rm[k] = true; else rm[k + 1] = true;
      }
    }
    if (!rm.some(Boolean)) break;
    for (let k = 0; k < pos.length; k += 1) {
      if (rm[k]) { hl[pos[k]] = null; level[pos[k]] = null; }
    }
  }

  // 首尾各补一个反向极点：原库用它们凑够 BOS/CHOCH 需要的 4 点结构，
  // 也保证 direction 在整段行情里都有定义。
  const pos = [];
  for (let k = 0; k < n; k += 1) if (hl[k] !== null) pos.push(k);
  if (pos.length) {
    const first = pos[0];
    const last = pos[pos.length - 1];
    if (hl[first] === 1) { hl[0] = -1; level[0] = bars[0].l; }
    if (hl[first] === -1) { hl[0] = 1; level[0] = bars[0].h; }
    if (hl[last] === -1) { hl[n - 1] = 1; level[n - 1] = bars[n - 1].h; }
    if (hl[last] === 1) { hl[n - 1] = -1; level[n - 1] = bars[n - 1].l; }
  }
  return { hl, level };
}

/* 同一段 bars + 同一 swingLength 只算一次：8 个指标里有 5 个依赖 swing，
 * 每次重算是 O(n·L) 的朴素滚动窗口，缓存能省掉 4/5 的开销。
 * 多槽而不是单槽：用户可能给 FVG 调了 10、给 OB 调了 50，单槽会来回失效、
 * 每帧重算两次。按 bars 引用（WeakMap，不阻碍 GC）再按 L 分桶；
 * 校验长度与首尾时间戳，数组被原地 prepend 时整条失效。 */
const _swingCache = new WeakMap();
export function cachedSwings(bars, swingLength) {
  const L = Math.max(1, Math.round(swingLength));
  const n = bars.length;
  const t0 = n ? bars[0].t : 0;
  const t1 = n ? bars[n - 1].t : 0;
  // 最后一根经常被盘中行情原地替换，时间戳不变但 high/low 已变。
  // 只校验 n/t0/t1 会命中旧摆幅，必须把末根高低点一起纳入缓存签名。
  const lastH = n ? bars[n - 1].h : 0;
  const lastL = n ? bars[n - 1].l : 0;
  let e = _swingCache.get(bars);
  if (!e || e.n !== n || e.t0 !== t0 || e.t1 !== t1 || e.lastH !== lastH || e.lastL !== lastL) {
    e = { n, t0, t1, lastH, lastL, byL: new Map() };
    _swingCache.set(bars, e);
  }
  if (e.byL.has(L)) return e.byL.get(L);
  const result = swingHighsLows(bars, L);
  if (e.byL.size > 6) e.byL.clear();   // 参数面板反复拖动时别无限堆积
  e.byL.set(L, result);
  return result;
}

/* ------------------------------------------------------------------ 2. FVG 公允价值缺口 */

/**
 * Fair Value Gap：当前 K 线为阳线且 high[i-1] < low[i+1]（看涨缺口），
 * 或当前为阴线且 low[i-1] > high[i+1]（看跌缺口）。
 * 返回 [{ i, dir, top, bottom, mitigatedIndex }]，mitigatedIndex 为 null 表示未缓解。
 */
export function fvg(bars, joinConsecutive = false) {
  const n = bars.length;
  const dir = new Array(n).fill(0);
  const top = new Array(n).fill(null);
  const bottom = new Array(n).fill(null);
  for (let i = 1; i <= n - 2; i += 1) {
    const p = bars[i - 1];
    const c = bars[i];
    const q = bars[i + 1];
    if (p.h < q.l && c.c > c.o) { dir[i] = 1; top[i] = q.l; bottom[i] = p.h; }
    else if (p.l > q.h && c.c < c.o) { dir[i] = -1; top[i] = p.l; bottom[i] = q.h; }
  }
  // 连续同向缺口合并成一个：取最高 top、最低 bottom，事件落在最后一根
  if (joinConsecutive) {
    for (let i = 0; i < n - 1; i += 1) {
      if (dir[i] !== 0 && dir[i] === dir[i + 1]) {
        top[i + 1] = Math.max(top[i], top[i + 1]);
        bottom[i + 1] = Math.min(bottom[i], bottom[i + 1]);
        dir[i] = 0; top[i] = null; bottom[i] = null;
      }
    }
  }
  const out = [];
  for (let i = 0; i < n; i += 1) {
    if (dir[i] === 0) continue;
    let mitigated = null;
    // 原库从 i+2 开始找：看涨缺口被 low <= top 缓解，看跌被 high >= bottom 缓解
    for (let j = i + 2; j < n; j += 1) {
      if (dir[i] === 1 ? bars[j].l <= top[i] : bars[j].h >= bottom[i]) { mitigated = j; break; }
    }
    out.push({ i, dir: dir[i], top: top[i], bottom: bottom[i], mitigatedIndex: mitigated });
  }
  return out;
}

/* ------------------------------------------------------------------ 3. BOS / CHoCH 结构突破 */

/**
 * 依据连续 4 个 swing 点的形态判定 BOS（顺势突破）与 CHoCH（反转）。
 * 返回 [{ i, kind: 'BOS'|'CHOCH', dir, level, brokenIndex }]。
 * 原库只保留「确实被突破」的事件，未突破的全部丢弃，这里口径一致。
 */
export function bosChoch(bars, shl, closeBreak = true) {
  const n = bars.length;
  const bos = new Array(n).fill(0);
  const choch = new Array(n).fill(0);
  const level = new Array(n).fill(0);
  const levelOrder = [];
  const hlOrder = [];
  const lastPositions = [];

  for (let i = 0; i < n; i += 1) {
    if (shl.hl[i] === null) continue;
    levelOrder.push(shl.level[i]);
    hlOrder.push(shl.hl[i]);
    // 注意：此刻 lastPositions 还没 push 当前 i，[-2] 是倒数第二个 swing 点的下标
    if (levelOrder.length >= 4 && lastPositions.length >= 2) {
      const p = lastPositions[lastPositions.length - 2];
      const h = hlOrder.slice(-4);
      const L = levelOrder.slice(-4);
      const bullPat = h[0] === -1 && h[1] === 1 && h[2] === -1 && h[3] === 1;
      const bearPat = h[0] === 1 && h[1] === -1 && h[2] === 1 && h[3] === -1;
      // 原库链式比较：L[-4] < L[-2] < L[-3] < L[-1] 即 L0 < L2 < L1 < L3
      const bullBOS = bullPat && L[0] < L[2] && L[2] < L[1] && L[1] < L[3];
      const bearBOS = bearPat && L[0] > L[2] && L[2] > L[1] && L[1] > L[3];
      const bullCHOCH = bullPat && L[3] > L[1] && L[1] > L[0] && L[0] > L[2];
      const bearCHOCH = bearPat && L[3] < L[1] && L[1] < L[0] && L[0] < L[2];

      bos[p] = bullBOS ? 1 : 0;
      level[p] = bos[p] !== 0 ? L[1] : 0;
      bos[p] = bearBOS ? -1 : bos[p];
      level[p] = bos[p] !== 0 ? L[1] : 0;
      choch[p] = bullCHOCH ? 1 : 0;
      level[p] = choch[p] !== 0 ? L[1] : level[p];
      choch[p] = bearCHOCH ? -1 : choch[p];
      level[p] = choch[p] !== 0 ? L[1] : level[p];
    }
    lastPositions.push(i);
  }

  const broken = new Array(n).fill(0);
  const events = [];
  for (let k = 0; k < n; k += 1) if (bos[k] !== 0 || choch[k] !== 0) events.push(k);
  for (const i of events) {
    const up = bos[i] === 1 || choch[i] === 1;
    const down = bos[i] === -1 || choch[i] === -1;
    if (!up && !down) continue;
    let j0 = null;
    for (let j = i + 2; j < n; j += 1) {
      const v = closeBreak ? bars[j].c : (up ? bars[j].h : bars[j].l);
      if (up ? v > level[i] : v < level[i]) { j0 = j; break; }
    }
    if (j0 === null) continue;
    broken[i] = j0;
    // 更早开始、却更晚才被突破的结构信号视作被这一轮覆盖，清掉
    for (let k = 0; k < n; k += 1) {
      if (k < i && (bos[k] !== 0 || choch[k] !== 0) && broken[k] >= j0) {
        bos[k] = 0; choch[k] = 0; level[k] = 0;
      }
    }
  }
  for (let i = 0; i < n; i += 1) {
    if ((bos[i] !== 0 || choch[i] !== 0) && broken[i] === 0) {
      bos[i] = 0; choch[i] = 0; level[i] = 0;
    }
  }

  const out = [];
  for (let i = 0; i < n; i += 1) {
    if (bos[i] !== 0) out.push({ i, kind: 'BOS', dir: bos[i], level: level[i], brokenIndex: broken[i] });
    else if (choch[i] !== 0) out.push({ i, kind: 'CHOCH', dir: choch[i], level: level[i], brokenIndex: broken[i] });
  }
  return out;
}

/* ------------------------------------------------------------------ 4. OB 订单块 */

/** 在有序数组里找「第一个 >= x」的位置，返回它前面那个元素（等价于 np.searchsorted side=left） */
function lastBefore(arr, x) {
  let lo = 0;
  let hi = arr.length;
  while (lo < hi) {
    const m = (lo + hi) >> 1;
    if (arr[m] < x) lo = m + 1; else hi = m;
  }
  return lo > 0 ? arr[lo - 1] : null;
}

/**
 * Order Blocks：价格突破前一个 swing high / low 时，把突破前那根（或区间内
 * 最低/最高的那根）K 线标成订单块；随后价格回填到底部/顶部即记缓解。
 * 返回 [{ i, dir, top, bottom, volume, percentage, mitigatedIndex }]。
 */
export function orderBlocks(bars, shl, closeMitigation = false) {
  const n = bars.length;
  if (n < 3) return [];
  const H = (i) => bars[i].h;
  const L = (i) => bars[i].l;
  const C = (i) => bars[i].c;
  const O = (i) => bars[i].o;
  const V = (i) => vol(bars[i]);

  const crossed = new Array(n).fill(false);
  const blocks = new Map();
  const swingHigh = [];
  const swingLow = [];
  for (let i = 0; i < n; i += 1) {
    if (shl.hl[i] === 1) swingHigh.push(i);
    else if (shl.hl[i] === -1) swingLow.push(i);
  }

  const put = (obIndex, dir, obTop, obBtm, ci, bullish) => {
    const vc = V(ci);
    const v1 = ci >= 1 ? V(ci - 1) : 0;
    const v2 = ci >= 2 ? V(ci - 2) : 0;
    const hiVol = bullish ? vc + v1 : v2;
    const loVol = bullish ? v2 : vc + v1;
    const maxVol = Math.max(hiVol, loVol);
    blocks.set(obIndex, {
      i: obIndex, dir, top: obTop, bottom: obBtm,
      volume: vc + v1 + v2,
      percentage: maxVol !== 0 ? (Math.min(hiVol, loVol) / maxVol) * 100 : 100,
      mitigatedIndex: null, breaker: false,
    });
  };

  // ---- 看涨订单块 ----
  const activeBull = [];
  for (let ci = 0; ci < n; ci += 1) {
    for (const idx of [...activeBull]) {
      const b = blocks.get(idx);
      if (!b) continue;
      if (b.breaker) {
        if (H(ci) > b.top) { blocks.delete(idx); activeBull.splice(activeBull.indexOf(idx), 1); }
      } else {
        const v = closeMitigation ? Math.min(O(ci), C(ci)) : L(ci);
        if (v < b.bottom) { b.breaker = true; b.mitigatedIndex = ci - 1; }
      }
    }
    const lastTop = lastBefore(swingHigh, ci);
    if (lastTop === null || C(ci) <= H(lastTop) || crossed[lastTop]) continue;
    crossed[lastTop] = true;
    let obIndex = ci - 1;
    let obTop = H(ci - 1);
    let obBtm = L(ci - 1);
    if (ci - lastTop > 1) {
      let minVal = Infinity;
      let cand = -1;
      for (let k = lastTop + 1; k < ci; k += 1) {
        if (L(k) <= minVal) { minVal = L(k); cand = k; }  // 并列取最后一个
      }
      if (cand >= 0) { obBtm = L(cand); obTop = H(cand); obIndex = cand; }
    }
    put(obIndex, 1, obTop, obBtm, ci, true);
    if (!activeBull.includes(obIndex)) activeBull.push(obIndex);
  }

  // ---- 看跌订单块 ----
  const activeBear = [];
  for (let ci = 0; ci < n; ci += 1) {
    for (const idx of [...activeBear]) {
      const b = blocks.get(idx);
      if (!b) continue;
      if (b.breaker) {
        if (L(ci) < b.bottom) { blocks.delete(idx); activeBear.splice(activeBear.indexOf(idx), 1); }
      } else {
        const v = closeMitigation ? Math.max(O(ci), C(ci)) : H(ci);
        if (v > b.top) { b.breaker = true; b.mitigatedIndex = ci; }
      }
    }
    const lastBtm = lastBefore(swingLow, ci);
    if (lastBtm === null || C(ci) >= L(lastBtm) || crossed[lastBtm]) continue;
    crossed[lastBtm] = true;
    let obIndex = ci - 1;
    let obTop = H(ci - 1);
    let obBtm = L(ci - 1);
    if (ci - lastBtm > 1) {
      let maxVal = -Infinity;
      let cand = -1;
      for (let k = lastBtm + 1; k < ci; k += 1) {
        if (H(k) >= maxVal) { maxVal = H(k); cand = k; }
      }
      if (cand >= 0) { obTop = H(cand); obBtm = L(cand); obIndex = cand; }
    }
    put(obIndex, -1, obTop, obBtm, ci, false);
    if (!activeBear.includes(obIndex)) activeBear.push(obIndex);
  }

  return [...blocks.values()].sort((a, b) => a.i - b.i);
}

/* ------------------------------------------------------------------ 5. 流动性池 */

/**
 * Liquidity：多个 swing 高点（或低点）落在 ±pip_range 内聚成一池，
 * 平均价作为池位；swept 是此后第一次扫过池位边界的 K 线。
 * 返回 [{ i, dir, level, end, swept }]。
 */
export function liquidity(bars, shl, rangePercent = 0.01) {
  const n = bars.length;
  if (n < 2) return [];
  let hiMax = -Infinity;
  let loMin = Infinity;
  for (const b of bars) { if (b.h > hiMax) hiMax = b.h; if (b.l < loMin) loMin = b.l; }
  const pip = (hiMax - loMin) * rangePercent;
  const H = shl.hl.slice();
  const L = shl.level.slice();
  const out = [];

  const run = (dir) => {
    const idxs = [];
    for (let k = 0; k < n; k += 1) if (H[k] === dir) idxs.push(k);
    for (const i of idxs) {
      if (H[i] !== dir) continue;
      const lv = L[i];
      const rl = lv - pip;
      const rh = lv + pip;
      const group = [lv];
      let end = i;
      let swept = 0;
      for (let j = i + 1; j < n; j += 1) {
        if (dir === 1 ? bars[j].h >= rh : bars[j].l <= rl) { swept = j; break; }
      }
      for (const j of idxs) {
        if (j <= i) continue;
        if (swept && j >= swept) break;
        if (H[j] === dir && L[j] >= rl && L[j] <= rh) {
          group.push(L[j]); end = j; H[j] = 0;   // 用过的高点不再参与下一池
        }
      }
      if (group.length > 1) {
        out.push({
          i, dir,
          level: group.reduce((a, b) => a + b, 0) / group.length,
          end,
          swept: swept || null,
        });
      }
    }
  };
  run(1);
  run(-1);
  return out.sort((a, b) => a.i - b.i);
}

/* ------------------------------------------------------------------ 6. 前高前低 */

export const SMC_TIMEFRAMES = ['15m', '1H', '4H', '1D', '1W', '1M'];

const TF_SECONDS = { '15m': 900, '1H': 3600, '4H': 14400, '1D': 86400, '1W': 604800 };

/**
 * Previous High / Low：把 K 线按更高周期分桶，返回每根 K 线所处的
 * 「上一个已完成周期」的高低点，以及本周期内是否已突破。
 * utcOffset 是 K 线时间戳相对 UTC 的小时偏移（8 = 北京时间口径的日界）。
 */
export function previousHighLow(bars, timeFrame = '1D', utcOffset = 0) {
  const n = bars.length;
  const high = new Array(n).fill(null);
  const low = new Array(n).fill(null);
  const brokenHigh = new Array(n).fill(0);
  const brokenLow = new Array(n).fill(0);
  if (n < 2) return { high, low, brokenHigh, brokenLow };

  const off = utcOffset * 3600;
  const span = TF_SECONDS[timeFrame];
  const keyOf = (t) => {
    const x = t + off;
    if (timeFrame === '1M') {
      const d = new Date(x * 1000);
      return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1) / 1000;
    }
    if (timeFrame === '1W') {
      // Unix epoch 是周四；+3 天让分桶边界落在周一 00:00（ISO 周）
      return Math.floor((x + 3 * 86400) / 604800) * 604800 - 3 * 86400;
    }
    return Math.floor(x / (span || 86400)) * (span || 86400);
  };

  const buckets = new Map();
  const keys = new Array(n);
  for (let i = 0; i < n; i += 1) {
    const k = keyOf(bars[i].t);
    keys[i] = k;
    const b = buckets.get(k);
    if (!b) buckets.set(k, { high: bars[i].h, low: bars[i].l });
    else {
      if (bars[i].h > b.high) b.high = bars[i].h;
      if (bars[i].l < b.low) b.low = bars[i].l;
    }
  }
  const sorted = [...buckets.keys()].sort((a, b) => a - b);
  const idxOf = new Map(sorted.map((k, j) => [k, j]));

  let prevKey = null;
  let cumH = -Infinity;
  let cumL = Infinity;
  for (let i = 0; i < n; i += 1) {
    if (keys[i] !== prevKey) { prevKey = keys[i]; cumH = -Infinity; cumL = Infinity; }
    if (bars[i].h > cumH) cumH = bars[i].h;
    if (bars[i].l < cumL) cumL = bars[i].l;
    const j = idxOf.get(keys[i]);
    const prev = j > 0 ? buckets.get(sorted[j - 1]) : null;
    high[i] = prev ? prev.high : null;
    low[i] = prev ? prev.low : null;
    brokenHigh[i] = prev && cumH > prev.high ? 1 : 0;
    brokenLow[i] = prev && cumL < prev.low ? 1 : 0;
  }
  return { high, low, brokenHigh, brokenLow };
}

/* ------------------------------------------------------------------ 7. 交易时段 */

/** 预设时段，start/end 是一天内的分钟数，按 UTC 口径解释（可由 utcOffset 平移） */
export const SMC_SESSIONS = [
  { key: 'Sydney', label: '悉尼', start: 21 * 60, end: 6 * 60 },
  { key: 'Tokyo', label: '东京', start: 0, end: 9 * 60 },
  { key: 'London', label: '伦敦', start: 7 * 60, end: 16 * 60 },
  { key: 'New York', label: '纽约', start: 13 * 60, end: 22 * 60 },
  { key: 'Asian kill zone', label: '亚洲 killer zone', start: 0, end: 4 * 60 },
  { key: 'London open kill zone', label: '伦敦开盘 kill zone', start: 6 * 60, end: 9 * 60 },
  { key: 'New York kill zone', label: '纽约 kill zone', start: 11 * 60, end: 14 * 60 },
  { key: 'london close kill zone', label: '伦敦收盘 kill zone', start: 14 * 60, end: 16 * 60 },
  { key: 'Custom', label: '自定义', start: null, end: null },
];

/**
 * Sessions：标出落在指定时段内的 K 线，并给出时段内累计高低。
 * 返回 { active: 0/1[], high: number[], low: number[] }（非活跃根 high/low 为 0）。
 */
export function sessions(bars, opts = {}) {
  const n = bars.length;
  const active = new Array(n).fill(0);
  const high = new Array(n).fill(0);
  const low = new Array(n).fill(0);
  const {
    session = 'London', utcOffset = 0, customStart = 8, customEnd = 16,
  } = opts;
  const def = SMC_SESSIONS.find((s) => s.key === session) || SMC_SESSIONS[2];
  const s = def.start == null ? Math.round(clamp(customStart, 0, 23.5) * 60) : def.start;
  const e = def.end == null ? Math.round(clamp(customEnd, 0, 23.5) * 60) : def.end;
  const off = utcOffset * 3600;

  for (let i = 0; i < n; i += 1) {
    const d = new Date((bars[i].t + off) * 1000);
    const cur = d.getUTCHours() * 60 + d.getUTCMinutes();
    const on = (s < e && s <= cur && cur <= e)
      || (s >= e && (s <= cur || cur <= e));   // 跨午夜（含 s==e 视为全天）
    if (!on) continue;
    active[i] = 1;
    high[i] = Math.max(bars[i].h, i > 0 ? high[i - 1] : 0);
    low[i] = Math.min(bars[i].l, i > 0 && low[i - 1] !== 0 ? low[i - 1] : Infinity);
  }
  return { active, high, low };
}

/* ------------------------------------------------------------------ 8. 回撤 */

/**
 * Retracements：相对最近一对 swing 高/低点的当前回撤% 与最深回撤%。
 * 返回 { direction, current, deepest }，与 bars 等长；前 3 段（数据不足）置 null。
 */
export function retracements(bars, shl) {
  const n = bars.length;
  const direction = new Array(n).fill(0);
  const current = new Array(n).fill(0);
  const deepest = new Array(n).fill(0);
  let top = 0;
  let bottom = 0;

  for (let i = 0; i < n; i += 1) {
    if (shl.hl[i] === 1) { direction[i] = 1; top = shl.level[i]; }
    else if (shl.hl[i] === -1) { direction[i] = -1; bottom = shl.level[i]; }
    else direction[i] = i > 0 ? direction[i - 1] : 0;

    const prevDir = i > 0 ? direction[i - 1] : 0;
    if (prevDir === 1) {
      const div = top - bottom;
      current[i] = div !== 0 ? round1(100 - ((bars[i].l - bottom) / div) * 100) : 0;
      deepest[i] = Math.max(deepest[i - 1] || 0, current[i]);
    }
    if (direction[i] === -1) {
      const div = bottom - top;
      current[i] = div !== 0 ? round1(100 - ((bars[i].h - top) / div) * 100) : 0;
      deepest[i] = Math.max(prevDir === -1 ? (deepest[i - 1] || 0) : 0, current[i]);
    }
  }

  // np.roll(..., 1)：整体右移一位，索引 0 取原来的最后一位
  const roll = (a) => a.map((_, i) => a[(i - 1 + n) % n]);
  const d = roll(direction);
  const c = roll(current);
  const dp = roll(deepest);

  // 前 3 次方向切换之前的数据不足，原库置 0；这里置 null（不画线）
  let changes = 0;
  for (let i = 0; i < n - 1; i += 1) {
    if (d[i] !== d[i + 1]) changes += 1;
    d[i] = null; c[i] = null; dp[i] = null;
    if (changes === 3) { d[i + 1] = null; c[i + 1] = null; dp[i + 1] = null; break; }
  }
  return { direction: d, current: c, deepest: dp };
}
