/* 回测引擎 vs 实盘引擎「对拍」单测。
 *
 * 需求（2026-11-11 定稿）：两边必须是同一套限价挂单口径 ——
 *   - 触发：已收盘 K 线的收盘价越过挂单价（无未来函数）
 *   - 成交价：一律取挂单价（加仓 = 上次买入价×(1−跌幅) 阶梯；止盈 = 含费保本价×(1+止盈)）
 *   - 首单：市价，按该根收盘价成交
 *   - 一根 K 线可连续穿过多档加仓单（单根上限 MAX_VISIBLE_LEVELS）
 *   - 同一根 K 线止盈优先；平仓后冷却 cooldown 根才开新轮
 *
 * 做法：同一段 bars、同一套参数，回测跑 runMartingale，实盘从第 0 根建单再逐根推进，
 * 比对「成交序列（下标 / 方向 / 成交价 / 盈亏）」是否逐项相等。实盘用极大资金，
 * 保证不走「资金不足撤单」分支（回测本来就不设资金上限）。
 *
 * 跑法：node test/unit-strategy-parity.mjs
 */
import { runMartingale, strategyDefaults, MAX_VISIBLE_LEVELS } from '../src/js/strategies.js';
import { createOrder, advanceOrder } from '../src/js/strategyLive.js';

const R = [];
const ok = (name, pass, info = '') => R.push({ name, pass: !!pass, info });
const near = (a, b, eps = 1e-6) => Math.abs(a - b) <= eps * Math.max(1, Math.abs(a), Math.abs(b));
const P = (over = {}) => Object.assign(strategyDefaults('martingale'), over);

/** 用收盘价造 K 线；h/l 按振幅撑开，避免「只有收盘价」掩盖影线相关的实现差异 */
const mkBars = (closes, amp = 0.004, t0 = 1700000000, step = 3600) => closes.map((c, k) => ({
  t: t0 + k * step,
  o: k === 0 ? c : closes[k - 1],
  h: Math.max(c, k === 0 ? c : closes[k - 1]) * (1 + amp),
  l: Math.min(c, k === 0 ? c : closes[k - 1]) * (1 - amp),
  c, v: 1,
}));

/** 实盘：从第 0 根建单（首单市价），再把后面所有 K 线推进一遍 */
function runLive(bars, params, budget = 1e12) {
  const o = createOrder({ bars: bars.slice(0, 1), price: bars[0].c, params, budget });
  if (bars.length > 1) advanceOrder(o, bars);
  return o;
}

const fmt = (list) => list.map((x) => `${x.i}:${x.type}@${Number(x.price).toFixed(4)}`).join(' | ');

/** 逐项比对两边的成交序列 */
function cmp(name, bars, params) {
  const bt = runMartingale(bars, params, {});
  const lv = runLive(bars, params);
  const bMarks = bt.marks.map((m) => ({ i: m.i, type: m.type, price: m.price, pnl: m.pnl }));
  const lFills = lv.fills.map((f) => ({ i: f.i, type: f.type, price: f.price, pnl: f.pnl }));
  const sameLen = bMarks.length === lFills.length;
  const sameSeq = sameLen && bMarks.every((m, k) => m.i === lFills[k].i
    && m.type === lFills[k].type && near(m.price, lFills[k].price, 1e-9));
  const samePnl = sameLen && bMarks.every((m, k) => (m.type === 'sell'
    ? near(m.pnl, lFills[k].pnl, 1e-9) : true));
  ok(`${name}：成交序列逐项一致`, sameSeq, `\n    回测 ${bMarks.length}: ${fmt(bMarks)}\n    实盘 ${lFills.length}: ${fmt(lFills)}`);
  ok(`${name}：止盈盈亏一致`, samePnl,
    `回测 ${bMarks.filter((m) => m.type === 'sell').map((m) => m.pnl.toFixed(4)).join(',')} vs 实盘 ${lFills.filter((m) => m.type === 'sell').map((m) => m.pnl.toFixed(4)).join(',')}`);
  return { bt, lv };
}

/* --------------------------------------------- 1. 跳空一根穿多档 */
{
  // 100 → 90 一根跌 10%，跌幅 3%：97 / 94.09 / 91.27 三档应在这根同时成交
  const bars = mkBars([100, 90, 91]);
  const { bt } = cmp('跳空多档', bars, P({ feePct: 0.05, cooldown: 0 }));
  const b = bt.marks.filter((m) => m.type === 'buy');
  ok('跳空多档：一根 K 线成交 4 笔买入（首单 + 3 档）',
    b.length === 4 && b.slice(1).every((m) => m.i === 1),
    JSON.stringify(b.map((m) => [m.i, +m.price.toFixed(4)])));
  ok('跳空多档：成交价是阶梯挂单价而非收盘价',
    near(b[1].price, 97) && near(b[2].price, 100 * 0.97 ** 2) && near(b[3].price, 100 * 0.97 ** 3)
    && b.every((m) => !near(m.price, 90)),
    JSON.stringify(b.map((m) => +m.price.toFixed(4))));
}

/* --------------------------------------------- 2. 逐根下跌 + 止盈 */
cmp('逐根下跌后止盈', mkBars([100, 97, 94.09, 96, 100, 105]), P({ feePct: 0, cooldown: 0 }));

/* --------------------------------------------- 3. 平仓冷却 */
{
  const bars = mkBars([100, 103, 100, 103, 100, 104]);
  cmp('冷却 1 根', bars, P({ feePct: 0, cooldown: 1 }));
  cmp('冷却 0 根', bars, P({ feePct: 0, cooldown: 0 }));
  cmp('冷却 3 根', bars, P({ feePct: 0, cooldown: 3 }));
}

/* --------------------------------------------- 4. 高费率 / 单层 / 多层 */
{
  cmp('5% 费率', mkBars([100, 120, 100, 90]), P({ feePct: 5, takeProfitPct: 5, cooldown: 0 }));
  cmp('maxLayers=1', mkBars([100, 90, 80, 120]), P({ feePct: 0.1, maxLayers: 1, cooldown: 0 }));
  cmp('maxLayers=200 深跌', mkBars([100, 99, 98, 97, 96, 95, 94]), P({ feePct: 0.05, maxLayers: 200 }));
}

/* --------------------------------------------- 5. 连续阴跌 + 反弹多轮 */
{
  const closes = [];
  for (let k = 0; k < 40; k += 1) closes.push(100 * (1 - 0.008 * (k % 7)) * (k % 11 < 5 ? 1 : 1.06));
  cmp('40 根震荡', mkBars(closes), P({ feePct: 0.05, cooldown: 1 }));
}

/* --------------------------------------------- 6. 确定性伪随机序列 */
{
  let seed = 20261111;
  const rnd = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
  const closes = [100];
  for (let k = 1; k < 120; k += 1) closes.push(closes[k - 1] * (0.97 + rnd() * 0.06));
  cmp('120 根随机游走', mkBars(closes, 0.01), P({ feePct: 0.1, cooldown: 2 }));
}

/* ------------------------------------- 7. 单根成交档数上限两边一致 */
{
  // 一根直接跌 90%：回测与实盘都只能在这根成交 MAX_VISIBLE_LEVELS 档
  const bars = mkBars([100, 10]);
  const { bt, lv } = cmp('单根暴跌', bars, P({ feePct: 0, maxLayers: 200 }));
  const n = bt.marks.filter((m) => m.type === 'buy').length - 1;
  ok(`单根暴跌：两边都封顶在 ${MAX_VISIBLE_LEVELS} 档`,
    n === MAX_VISIBLE_LEVELS && lv.fills.filter((f) => f.type === 'buy').length - 1 === MAX_VISIBLE_LEVELS,
    `回测 ${n} 实盘 ${lv.fills.filter((f) => f.type === 'buy').length - 1}`);
}

/* ------------------------------------- 8. 止盈成交价 = 挂单价（不是收盘价） */
{
  const bars = mkBars([100, 110]);   // 收盘 110 远超止盈价 102
  const { bt } = cmp('跳空高开止盈', bars, P({ feePct: 0, cooldown: 0 }));
  const sell = bt.marks.find((m) => m.type === 'sell');
  ok('跳空高开：止盈按挂单价 102 成交，不给更优价', near(sell.price, 102), String(sell && sell.price));
}

/* ----------------------------------------------------------- 输出 */
const pass = R.filter((x) => x.pass).length;
const failed = R.filter((x) => !x.pass);
for (const f of failed) console.log(`FAIL ${f.name} | ${f.info}`);
for (const x of R) if (x.pass) console.log(`ok   ${x.name}`);
console.log(`\ntotal ${R.length} pass ${pass} fail ${failed.length}`);
process.exit(failed.length ? 1 : 0);
