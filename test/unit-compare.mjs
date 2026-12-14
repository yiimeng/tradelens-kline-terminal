/* 对比标的（把别的品种叠到主图）的口径回归。
 *
 * 两条容易被改坏的东西：
 *   ① 归一化 —— 对比线必须从主图的起点价位出发，否则两条线量级不同、没法比涨跌幅；
 *   ② 前向填充 —— 对比标的休市（A股夜间/周末）时保持最后收盘，不能断成一节一节。
 *
 * 跑法：node test/unit-compare.mjs
 */
import { INDICATORS, INDICATOR_ORDER } from '../src/js/indicators.js';
import { setCompareSeries, liveCompare, clearCompareSeries } from '../src/js/compares.js';

const R = [];
const test = (name, fn) => {
  try {
    const r = fn();
    R.push({ name, pass: r === undefined ? true : !!r.pass, info: r === undefined ? '' : (r.info || '') });
  } catch (e) {
    R.push({ name, pass: false, info: 'EXCEPTION: ' + e.message });
  }
};

const day = (d) => Math.floor(Date.UTC(2026, 0, d) / 1000);
const near = (a, b, eps = 1e-6) => Number.isFinite(a) && Math.abs(a - b) <= eps;
const compute = (bars, params) => INDICATORS.COMPARE.compute(bars, params)[0];

/* ---------------------------------------------------------------- 用例 */

test('缓存/按「标的 + 周期」隔离，清空后取不到', () => {
  clearCompareSeries();
  setCompareSeries('ETHUSDT', '1h', [{ t: day(1), c: 3000 }]);
  const a = liveCompare('ETHUSDT', '1h');
  const b = liveCompare('ETHUSDT', '5m');
  clearCompareSeries();
  return {
    pass: a && a.length === 1 && b === null && liveCompare('ETHUSDT', '1h') === null,
    info: `1h=${a ? a.length : 'null'} 5m=${b} 清空后=${liveCompare('ETHUSDT', '1h')}`,
  };
});

test('归一化/两条线在最新一根重合（终点对齐）', () => {
  clearCompareSeries();
  const bars = [
    { t: day(1), o: 100, h: 101, l: 99, c: 100 },
    { t: day(2), o: 100, h: 111, l: 100, c: 110 },
    { t: day(3), o: 110, h: 121, l: 110, c: 120 },
  ];
  // 对比标的 10 → 11 → 12（同样 +20%），起点量级差 10 倍
  setCompareSeries('AAPL.US', '1d', [
    { t: day(1), c: 10 }, { t: day(2), c: 11 }, { t: day(3), c: 12 },
  ]);
  const s = compute(bars, { symbol: 'AAPL.US', interval: '1d' });
  const v = s.values;
  return {
    pass: near(v[0], 100) && near(v[1], 110) && near(v[2], 120) && near(v[2], bars[2].c),
    info: `${v.join(' / ')}（末值=${v[2]} = 主图 ${bars[2].c}）`,
  };
});

test('归一化/涨幅不同时起点分叉，图例百分比正确', () => {
  clearCompareSeries();
  const bars = [
    { t: day(1), o: 100, h: 100, l: 100, c: 100 },
    { t: day(2), o: 100, h: 100, l: 100, c: 100 },
  ];
  setCompareSeries('X', '1d', [{ t: day(1), c: 50 }, { t: day(2), c: 75 }]);   // +50%
  const s = compute(bars, { symbol: 'X', interval: '1d' });
  const v = s.values;
  const p0 = s.pctValues[0];
  // 终点对齐：末值 = 主图 100，起点 = 100 / 1.5 = 66.67；相对基准 -33.33%
  return {
    pass: near(v[1], 100) && near(v[0], 100 / 1.5) && near(p0, -33.333333, 1e-4),
    info: `${v.map((x) => x.toFixed(2)).join(' / ')} · pct0=${p0.toFixed(2)}%`,
  };
});

test('对齐/对比标的休市时保持最后收盘（前向填充）', () => {
  clearCompareSeries();
  const bars = [
    { t: day(1), o: 100, h: 100, l: 100, c: 100 },
    { t: day(2), o: 100, h: 100, l: 100, c: 100 },
    { t: day(3), o: 100, h: 100, l: 100, c: 100 },
    { t: day(4), o: 100, h: 100, l: 100, c: 100 },
  ];
  // 对比标的只有 1 号和 4 号（中间停牌）
  setCompareSeries('X', '1d', [{ t: day(1), c: 20 }, { t: day(4), c: 40 }]);
  const v = compute(bars, { symbol: 'X', interval: '1d' }).values;
  // 终点对齐（4 号 40 → 100，k = 2.5）：1-3 号都用 20 → 50，4 号 100
  return {
    pass: near(v[0], 50) && near(v[1], 50) && near(v[2], 50) && near(v[3], 100),
    info: v.join(' / '),
  };
});

test('对齐/对比标的历史更短时，前面留空不硬凑', () => {
  clearCompareSeries();
  const bars = [
    { t: day(1), o: 100, h: 100, l: 100, c: 100 },
    { t: day(2), o: 102, h: 102, l: 102, c: 102 },
    { t: day(3), o: 104, h: 104, l: 104, c: 104 },
  ];
  setCompareSeries('X', '1d', [{ t: day(2), c: 50 }, { t: day(3), c: 55 }]);
  const v = compute(bars, { symbol: 'X', interval: '1d' }).values;
  // 终点对齐在 3 号（104 / 55）：2 号 = 50 × (104/55) = 94.55，1 号仍是空
  return {
    pass: v[0] === null && near(v[1], 94.545454, 1e-5) && near(v[2], 104),
    info: `${v[0]} / ${Number(v[1]).toFixed(2)} / ${v[2]}`,
  };
});

test('缺数据/无重叠时给一条空线，不抛错', () => {
  clearCompareSeries();
  const bars = [{ t: day(1), o: 100, h: 100, l: 100, c: 100 }];
  const a = compute(bars, { symbol: 'NOPE', interval: '1d' });
  const b = compute(bars, {});
  return {
    pass: a.values.every((v) => v === null) && b.values.every((v) => v === null),
    info: `${a.label} / ${b.label}`,
  };
});

test('指标定义：主图、无参数、不进指标菜单', () => {
  const def = INDICATORS.COMPARE;
  return {
    pass: def.pane === 'main' && def.params.length === 0 && INDICATOR_ORDER.indexOf('COMPARE') < 0,
    info: `pane=${def.pane} params=${def.params.length} 在菜单里=${INDICATOR_ORDER.indexOf('COMPARE') >= 0}`,
  };
});

const pass = R.filter((x) => x.pass).length;
const failed = R.filter((x) => !x.pass);
for (const f of failed) console.log(`FAIL ${f.name} | ${f.info}`);
for (const x of R) if (x.pass) console.log(`ok   ${x.name} | ${x.info}`);
console.log(`\ntotal ${R.length} pass ${pass} fail ${failed.length}`);
process.exit(failed.length ? 1 : 0);
