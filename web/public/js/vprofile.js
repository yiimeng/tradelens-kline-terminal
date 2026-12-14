/* 可视区间成交量分布（VRVP）的纯计算部分。
 *
 * 原来这套算法埋在 chart.js 的绘制函数里，只能靠肉眼看图判断对错 —— 抽出来才测得了。
 * 口径对齐 TradingView 的 Volume Profile：
 *   · 可见 K 线按价格切成 rows 个格，价格范围取可见区间的 [min(low), max(high)]
 *   · 每根 bar 的成交量**均摊**到它 high-low 覆盖到的所有格
 *     （TradingView 文档的说法是 evenly distributed，不是按重叠长度加权）
 *   · 对数刻度下按 log10 等分（屏幕上等高的格，价格跨度不同）
 *
 * 不碰 canvas、不依赖主题，只做数学。
 */

/**
 * 建立价格网格。
 * @param {Array} bars 可见 K 线（升序）
 * @param {{rows?: number, log?: boolean}} opt
 * @returns {null | {rows, log, lmin, lmax, step, priceAt(k), binOf(price)}}
 */
export function buildGrid(bars, { rows = 120, log = false } = {}) {
  let gmin = Infinity;
  let gmax = -Infinity;
  for (const b of bars || []) {
    if (!b) continue;
    if (b.l < gmin) gmin = b.l;
    if (b.h > gmax) gmax = b.h;
  }
  if (!Number.isFinite(gmin) || !Number.isFinite(gmax) || !(gmax > gmin)) return null;

  // 价格里出现 0 或负数就没法取对数（加密不会，但股票/期货的价差合约会）
  const useLog = Boolean(log) && gmin > 0;
  const lmin = useLog ? Math.log10(gmin) : gmin;
  const lmax = useLog ? Math.log10(gmax) : gmax;
  const step = (lmax - lmin) / rows;
  if (!(step > 0)) return null;

  const priceAt = (k) => (useLog ? 10 ** (lmin + k * step) : lmin + k * step);
  const binOf = (price) => {
    const raw = useLog ? Math.log10(Math.max(1e-12, price)) : price;
    let k = Math.floor((raw - lmin) / step);
    if (k < 0) k = 0;
    if (k >= rows) k = rows - 1;
    return k;
  };

  return { rows, log: useLog, lmin, lmax, step, priceAt, binOf };
}

/**
 * 把成交量摊到网格里。
 *
 * 无成交量的 bar 会被**跳过**：以前拿「典型价」冒充成交量，
 * BTC 典型价 8 万 vs 真实成交量几百，量级差几个数量级，
 * 只要可见区间里混进几根没量的 bar，整张分布就被带偏了。
 *
 * @param {Array} bars
 * @param {object} grid buildGrid 的返回值
 * @param {{quote?: boolean, delta?: boolean}} opt
 *   quote: 用报价币计量（基础币量 × 典型价），适合 USDT 计价对
 *   delta: 额外按买卖拆分（收盘价高于该格下界算买，否则算卖）
 * @returns {{total: number[], buy: number[], sell: number[], mx: number, usedBars: number, skipped: number}}
 */
export function accumulate(bars, grid, { quote = false, delta = false } = {}) {
  const rows = grid.rows;
  const total = new Array(rows).fill(0);
  const buy = new Array(rows).fill(0);
  const sell = new Array(rows).fill(0);
  let usedBars = 0;
  let skipped = 0;

  for (const b of bars || []) {
    if (!b) continue;
    const tp = (b.h + b.l + b.c) / 3;
    let v = b.v;
    if (!(v > 0)) { skipped += 1; continue; }   // 没量就不参与，别拿价格凑数
    if (quote) v *= tp;
    if (!(v > 0) || !Number.isFinite(v)) { skipped += 1; continue; }

    const lo = Math.min(b.l, b.h);
    const hi = Math.max(b.l, b.h);
    const range = hi - lo;

    // 买卖拆分：买量占比 = 收盘价在 [低, 高] 里的相对位置。
    // 收盘越靠近最高价，说明这根 bar 是被买盘推上去的。
    // （不是按「格下界和收盘价比较」——那样同一根 bar 的量会按价格位置被切成两段。）
    let buyRatio = 0.5;
    if (range > 0) buyRatio = (b.c - lo) / range;
    if (!Number.isFinite(buyRatio)) buyRatio = 0.5;
    buyRatio = Math.min(1, Math.max(0, buyRatio));

    const kLo = grid.binOf(lo);
    const kHi = grid.binOf(hi);

    // 一字板（最高=最低）没有价格区间，整根落到它所在的那一格
    if (!(range > 0)) {
      total[kLo] += v;
      if (delta) { buy[kLo] += v * buyRatio; sell[kLo] += v * (1 - buyRatio); }
      usedBars += 1;
      continue;
    }

    // 按「该格与 [低, 高] 的重叠长度」加权：首尾格只分到实际重叠的那部分，
    // 均摊（每格 v/n）会把最高价所在格的量也算满，柱子尾端会鼓出来。
    // 顺带解决了「最高价正好落在格边界」时多算一格的问题（那格重叠为 0，直接跳过）。
    for (let k = kLo; k <= kHi; k += 1) {
      const rowLo = grid.priceAt(k);
      const rowHi = grid.priceAt(k + 1);
      const overlap = Math.min(hi, rowHi) - Math.max(lo, rowLo);
      if (!(overlap > 0)) continue;
      const share = (v * overlap) / range;
      total[k] += share;
      if (delta) {
        buy[k] += share * buyRatio;
        sell[k] += share * (1 - buyRatio);
      }
    }
    usedBars += 1;
  }

  let mx = 0;
  for (let k = 0; k < rows; k += 1) {
    if (delta) mx = Math.max(mx, buy[k], sell[k]);
    else mx = Math.max(mx, total[k]);
  }
  return { total, buy, sell, mx, usedBars, skipped };
}

/**
 * 成交量最大的一格（POC, Point of Control）。
 * TradingView 的 VRVP 会把它画成一条高亮线；返回 null 表示没有有效数据。
 */
export function pointOfControl(acc) {
  if (!acc || !(acc.mx > 0)) return null;
  let best = -1;
  let bestV = 0;
  for (let k = 0; k < acc.total.length; k += 1) {
    if (acc.total[k] > bestV) { bestV = acc.total[k]; best = k; }
  }
  return best < 0 ? null : { row: best, volume: bestV };
}

/**
 * 价值区（Value Area）：从 POC 出发向两侧扩张，直到累计成交量达到 `pct`（默认 70%）。
 *
 * 每一步比较「上方一格」和「下方一格」的成交量，先吃掉大的那侧 —— 这是
 * TradingView / 传统市场轮廓（Market Profile）的通用做法，不是简单取中间 70% 的区间。
 *
 * @returns {null | {loRow, hiRow, lo, hi, volume}}
 */
export function valueArea(acc, grid, pct = 0.7) {
  const poc = pointOfControl(acc);
  if (!poc) return null;
  const total = acc.total;
  const rows = total.length;
  let sum = 0;
  for (let k = 0; k < rows; k += 1) sum += total[k];
  if (!(sum > 0)) return null;

  const target = sum * pct;
  let lo = poc.row;
  let hi = poc.row;
  let got = total[poc.row];
  while (got < target && (lo > 0 || hi < rows - 1)) {
    const up = hi < rows - 1 ? total[hi + 1] : -1;
    const down = lo > 0 ? total[lo - 1] : -1;
    if (up < 0 && down < 0) break;
    if (up >= down) { hi += 1; got += up; } else { lo -= 1; got += down; }
  }
  return {
    loRow: lo,
    hiRow: hi,
    lo: grid.priceAt(lo),
    hi: grid.priceAt(hi + 1),
    volume: got,
    share: got / sum,
  };
}
