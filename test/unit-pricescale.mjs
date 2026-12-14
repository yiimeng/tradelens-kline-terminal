/* PriceScale 的对数刻度单测。
 *
 * 主图刚加了「对数坐标」开关，这里钉住四件事：
 *   1. log 下 fit 的留白必须是**比例**的 —— 线性留白会把 min 算成负数，
 *      而 v2y 的 log 分支要求 min/max 都 > 0，一旦跌破就静默退回线性
 *      （表现是「点了 LOG 但图没变」，最难查）
 *   2. log 下「价格翻 N 倍」占固定像素（这就是对数坐标的意义）
 *   3. v2y / y2v 互逆
 *   4. 缩放、平移都在 log 空间里做（线性公式会让高位被拉得不成比例）
 *
 * 跑法：node test/unit-pricescale.mjs
 */
import { PriceScale } from '../src/js/scales.js';
import { cleanWick } from '../src/js/util.js';
import { Chart } from '../src/js/chart.js';

const R = [];
const ok = (name, pass, info = '') => R.push({ name, pass: !!pass, info });

const mkLog = (min, max, top = 0, height = 500) => {
  const ps = new PriceScale();
  ps.setFrame(top, height);
  ps.log = true;
  ps.fit(min, max, 0.1);
  return ps;
};

/* ------------------------------------------------------------- 留白 */
{
  // 1 → 1000 跨度很大：线性留白是 (1000-1)*0.1 = 99.9，min 会变成 -98.9
  const ps = mkLog(1, 1000);
  ok('log/fit 留白后 min 仍为正（否则 log 分支失效）', ps.min > 0 && ps.max > 0,
    `min=${ps.min.toFixed(4)} max=${ps.max.toFixed(2)}`);
}

{
  // 线性模式保持原样，别被 log 的改动带偏
  const ps = new PriceScale();
  ps.setFrame(0, 500);
  ps.fit(1, 1000, 0.1);
  ok('线性/fit 仍是线性留白', Math.abs(ps.min - (-98.9)) < 1e-6 && Math.abs(ps.max - 1099.9) < 1e-6,
    `${ps.min.toFixed(2)} ~ ${ps.max.toFixed(2)}`);
}

/* ------------------------------------------------------- 对数等距 */
{
  const ps = mkLog(1, 1000);
  const d1 = ps.v2y(1) - ps.v2y(10);
  const d2 = ps.v2y(10) - ps.v2y(100);
  const d3 = ps.v2y(100) - ps.v2y(1000);
  ok('log/每个数量级占相同像素', Math.abs(d1 - d2) < 1e-6 && Math.abs(d2 - d3) < 1e-6,
    `${d1.toFixed(2)} / ${d2.toFixed(2)} / ${d3.toFixed(2)} px`);
}

{
  // 线性刻度下 1→10 和 10→100 的像素差是 10 倍，用来说明两者的区别
  const ps = new PriceScale();
  ps.setFrame(0, 500);
  ps.fit(1, 1000, 0.1);
  const d1 = ps.v2y(1) - ps.v2y(10);
  const d2 = ps.v2y(10) - ps.v2y(100);
  ok('线性/像素差不相等（对照组）', Math.abs(d1 - d2) > 1,
    `${d1.toFixed(2)} vs ${d2.toFixed(2)} px`);
}

/* ----------------------------------------------------------- 互逆 */
{
  const ps = mkLog(100, 100000);
  const bad = [];
  for (const v of [100, 250, 1000, 20000, 100000]) {
    const back = ps.y2v(ps.v2y(v));
    if (Math.abs(back - v) / v > 1e-9) bad.push(`${v}→${back.toFixed(2)}`);
  }
  ok('log/v2y 与 y2v 互逆', bad.length === 0, bad.join(', ') || '5 个价位全对');
}

/* --------------------------------------------------------- 缩放平移 */
{
  const ps = mkLog(100, 100000);
  const y0 = 200;
  const before = ps.y2v(y0);
  ps.zoomAt(y0, 0.5);
  const after = ps.y2v(y0);
  ok('log/缩放时锚点价位不动', Math.abs(after - before) / before < 1e-9,
    `${before.toFixed(2)} → ${after.toFixed(2)}`);
}

{
  const ps = mkLog(100, 100000);
  const before = ps.max / ps.min;
  ps.panPixels(60);
  const after = ps.max / ps.min;
  ok('log/平移是整体乘比例（min/max 比值不变）', Math.abs(after - before) / before < 1e-9,
    `比值 ${before.toFixed(4)} → ${after.toFixed(4)}`);
}

{
  // 平移后值域必须整体移动（不能原地不动，那说明 k 算成了 1）
  const ps = mkLog(100, 100000);
  const m0 = ps.min;
  ps.panPixels(60);
  ok('log/平移确实改变了值域', Math.abs(ps.min - m0) / m0 > 0.01,
    `min ${m0.toFixed(2)} → ${ps.min.toFixed(2)}`);
}

{
  // 线性模式的平移还是「加减」：跨度的绝对值不变
  const ps = new PriceScale();
  ps.setFrame(0, 500);
  ps.fit(100, 200, 0);
  const span = ps.span;
  ps.panPixels(50);
  ok('线性/平移跨度不变', Math.abs(ps.span - span) < 1e-9, `${span} → ${ps.span}`);
}

/* ------------------------------------------------------- 退化输入 */
{
  // 价格里有 0 时不能取对数；fit 要把它兜成正数，v2y 才不会算出 NaN
  const ps = new PriceScale();
  ps.setFrame(0, 500);
  ps.log = true;
  ps.fit(0, 100, 0.1);
  const y = ps.v2y(50);
  ok('log/价格含 0 时不产生 NaN', Number.isFinite(ps.min) && ps.min > 0 && Number.isFinite(y),
    `min=${ps.min} y=${y}`);
}

{
  // 值域贴得很近（1 和 1.001）也不能炸
  const ps = mkLog(1, 1.001);
  const y = ps.v2y(1.0005);
  ok('log/极窄值域仍然有限', Number.isFinite(y) && Number.isFinite(ps.min) && ps.min > 0,
    `min=${ps.min.toExponential(3)} y=${y.toFixed(1)}`);
}

/* -------------------------------------------------- 脏影线 / 对数刻度 */
{
  // SPY.US 2026-02-01 的真实脏行：low 少了一位
  const dirty = { o: 684.236, h: 691.529, l: 68.47, c: 690.021 };
  const w = cleanWick(dirty);
  ok('脏影线：low 少一位时用实体下沿代替，值域不被拉到 68',
    w.l === 684.236 && w.h === 691.529, `l=${w.l} h=${w.h}`);

  const normal = { o: 100, h: 104, l: 93, c: 102 };
  const n = cleanWick(normal);
  ok('脏影线：正常插针原样保留',
    n.l === 93 && n.h === 104, `l=${n.l} h=${n.h}`);

  const highBad = { o: 100, h: 1000, l: 99, c: 101 };
  ok('脏影线：high 高出实体两倍时用实体上沿', cleanWick(highBad).h === 101);

  ok('脏影线：负价 / 零价 / NaN 整根判脏',
    cleanWick({ o: -41, h: -41, l: -42, c: -41 }) === null
    && cleanWick({ o: 1, h: 2, l: 0, c: 1 }) === null
    && cleanWick({ o: 1, h: NaN, l: 1, c: 1 }) === null
    && cleanWick(null) === null);
}

{
  // 对数尺下限兜底：即使真收到 min<=0，也不能把轴拉到接近 0
  const ps = new PriceScale();
  ps.log = true;
  ps.fit(-41, 800, 0.08);
  ok('log/min<=0 兜底不再让下限低到 max×1e-6',
    ps.min > 0 && ps.min > 800 / 1e4, `min=${ps.min.toFixed(4)} max=${ps.max.toFixed(1)}`);
}

{
  // TradingView 步长（10^k 反复除 2/2.5/2）：宽跨度低位也要有整齐档位
  const ps = new PriceScale();
  ps.log = true;
  ps.fit(80, 780, 0.08);
  const ticks = Chart.prototype._logTicks.call(null, { scale: ps, height: 800 });
  ok('log/宽跨度低位也有整齐档位（TradingView 步长）',
    ticks.length >= 4 && ticks[0] <= ps.min * 2
    && ticks.some((v) => v === 100) && ticks.some((v) => v >= 500),
    `首=${ticks[0]} 末=${ticks[ticks.length - 1]} 共 ${ticks.length} 档`);
}

{
  // 窄区间同样按步长生成整齐档位，不再有「NICE 尾数落空 → 退回线性」的特例
  const ps = new PriceScale();
  ps.log = true;
  ps.fit(666, 790, 0.08);
  const ticks = Chart.prototype._logTicks.call(null, { scale: ps, height: 800 });
  ok('log/窄区间也有整齐档位，价格轴不空白',
    ticks.length >= 3 && ticks.every((v) => v >= ps.min && v <= ps.max),
    `${ticks.length} 档：${ticks.slice(0, 4).join(',')}…`);
}

/* ----------------------------------------------------------- 输出 */
const pass = R.filter((x) => x.pass).length;
const failed = R.filter((x) => !x.pass);
for (const f of failed) console.log(`FAIL ${f.name} | ${f.info}`);
for (const x of R) if (x.pass) console.log(`ok   ${x.name} | ${x.info}`);
console.log(`\ntotal ${R.length} pass ${pass} fail ${failed.length}`);
process.exit(failed.length ? 1 : 0);
