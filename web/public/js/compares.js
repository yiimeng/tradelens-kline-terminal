/* 对比标的：把别的品种的走势叠到主图上。
 *
 * 只负责缓存「按周期取到的收盘序列」，对齐与归一化都在 indicators.js 的
 * COMPARE 指标里做（指标是纯函数，数据靠模块级缓存注入 —— 与 VIX / 市场宽度同一套路）。
 *
 * key 必须带周期：同一张图切到 5m 和 1d 时要的是两份不同的序列，
 * 多图布局下不同格子也可能用同一标的的不同周期。
 */
const cache = new Map();   // `${symbol}:${interval}` -> { at, bars:[{t,c}] }

const keyOf = (symbol, interval) => `${String(symbol)}:${String(interval)}`;

export function setCompareSeries(symbol, interval, bars) {
  if (!symbol || !interval) return;
  cache.set(keyOf(symbol, interval), { at: Date.now(), bars: Array.isArray(bars) ? bars : [] });
}

/** 取某标的某周期的收盘序列；没有返回 null（指标层会画成「等待数据」） */
export function liveCompare(symbol, interval) {
  const hit = cache.get(keyOf(symbol, interval));
  return hit && hit.bars && hit.bars.length ? hit.bars : null;
}

/** 换标的 / 切周期后旧序列不再需要，清掉避免串味（多图布局各自重拉） */
export function clearCompareSeries() {
  cache.clear();
}
