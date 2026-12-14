/* S&P 500 市场宽度：聚合口径的单测（不联网，喂假日线）
 *
 * 口径（对齐 TradingView「S&P500 Market Breadth」）：
 *   板块宽度 = 该板块「收盘 > 最近 20 个交易日收盘均值」的成分股占比 × 100
 *   总分 = 11 个板块相加（0~1100）；平均分 = 总分 / 11
 *
 * 跑法：node test/unit-breadth.mjs
 */
import { aggregate, SECTORS, alignToBars, breadthColor, breadthTextColor } from '../src/js/breadth.js';
import { INDICATORS } from '../src/js/indicators.js';

const R = [];
const test = (name, fn) => {
  try {
    const r = fn();
    R.push({ name, pass: r === undefined ? true : !!r.pass, info: r === undefined ? '' : (r.info || '') });
  } catch (e) {
    R.push({ name, pass: false, info: 'EXCEPTION: ' + e.message });
  }
};
const near = (a, b, tol = 1e-9) => Math.abs(a - b) <= tol;

const T0 = 1700000000;
const DAY = 86400;

/** 造一只股票的日线：closes 数组 → [[t, c], ...] */
const mk = (closes, start = 0) => closes.map((c, i) => [T0 + (start + i) * DAY, c]);

/** 单调上涨：每天都高于前 20 日均线 */
const rising = (n) => Array.from({ length: n }, (_, i) => 100 + i);
/** 单调下跌：每天都低于前 20 日均线 */
const falling = (n) => Array.from({ length: n }, (_, i) => 200 - i);

test('偏离度/一直涨 → 100（价格远离均线上方）', () => {
  const rising = Array.from({ length: 30 }, (_, i) => [T0 + i * DAY, 100 + i * 2]);
  const agg = aggregate([rising]);
  const v = agg.series[0][agg.series[0].length - 1];
  return { pass: v === 100, info: `末值 ${v}` };
});

test('偏离度/横盘 → 50（正好贴均线）', () => {
  const flat = Array.from({ length: 30 }, (_, i) => [T0 + i * DAY, 100]);
  const agg = aggregate([flat]);
  const v = agg.series[0][agg.series[0].length - 1];
  return { pass: Math.abs(v - 50) < 1e-9, info: `末值 ${v}` };
});

test('偏离度/一直跌 → 0（价格远离均线下方）', () => {
  const falling = Array.from({ length: 30 }, (_, i) => [T0 + i * DAY, 200 - i * 2]);
  const agg = aggregate([falling]);
  const v = agg.series[0][agg.series[0].length - 1];
  return { pass: v === 0, info: `末值 ${v}` };
});

test('偏离度/序列长度 = 交易日数 − 20（前 20 天没有均线）', () => {
  const rising = Array.from({ length: 30 }, (_, i) => [T0 + i * DAY, 100 + i]);
  const agg = aggregate([rising]);
  return {
    pass: agg.dates.length === 10 && agg.series[0].length === 10,
    info: `30 根日线 → ${agg.dates.length} 个点`,
  };
});

test('偏离度/缺行业时总分按「均值 × 11」折算，尺子仍是 0~1100', () => {
  const rising = Array.from({ length: 30 }, (_, i) => [T0 + i * DAY, 100 + i * 2]);
  const agg = aggregate([rising]);   // 只有第 1 个行业有数据
  const last = agg.total[agg.total.length - 1];
  return {
    pass: Math.abs(last - 1100) < 1e-9,
    info: `总分 ${last.toFixed(1)}（1 个行业 100 → 折算 1100，不能只算 100 否则整条色带偏红）`,
  };
});

test('偏离度/两个行业各 100 和 0 → 总分 550（均值 50 × 11）', () => {
  const up = Array.from({ length: 30 }, (_, i) => [T0 + i * DAY, 100 + i * 2]);
  const down = Array.from({ length: 30 }, (_, i) => [T0 + i * DAY, 200 - i * 2]);
  const agg = aggregate([up, down]);
  const last = agg.total[agg.total.length - 1];
  return { pass: Math.abs(last - 550) < 1e-9, info: `总分 ${last.toFixed(1)}` };
});

/* -------------------------------------------- 指标对齐（副图指标用） */

test('对齐/当天生效：日线第 i 根 K 线用第 i 天的宽度（与原版一致）', () => {
  const d0 = Math.floor(Date.UTC(2026, 9, 23) / 1000);   // 10-23 00:00 UTC
  const bars = [
    { t: d0 },                     // 当天开盘：立即生效
    { t: d0 + 5 * 3600 },          // 当天盘中：同一个值
    { t: d0 + 86400 },             // 次日：还是 10-23 的值（没有更新的数据）
  ];
  const out = alignToBars(bars, [d0], [80]);
  return {
    pass: out[0] === 80 && out[1] === 80 && out[2] === 80,
    info: JSON.stringify(out),
  };
});

test('对齐/没有新数据的交易日沿用前值（周末、停牌）', () => {
  const d0 = Math.floor(Date.UTC(2026, 9, 20) / 1000);   // 周一
  const bars = [{ t: d0 + 2 * 86400 }, { t: d0 + 3 * 86400 }];   // 周三、周四
  const out = alignToBars(bars, [d0, d0 + 86400], [60, 70]);
  return { pass: out[0] === 70 && out[1] === 70, info: JSON.stringify(out) };
});

test('对齐/东财日线（UTC 前一天 16:00）要归到当天，不能整体晚一天', () => {
  // SPY 日线 2026-10-23 那根的 t = 2026-10-22T16:00Z
  const d1 = Math.floor(Date.UTC(2026, 9, 23) / 1000);
  const barOf1023 = d1 - 8 * 3600;          // 10-22 16:00 UTC
  const bars = [{ t: barOf1023 }, { t: barOf1023 + 86400 }];
  const out = alignToBars(bars, [d1 - 86400, d1], [66, 88]);   // 10-22=66, 10-23=88
  return {
    pass: out[0] === 88 && out[1] === 88,
    info: `10-23 那根=${out[0]}（要 88，不是 66）`,
  };
});

test('对齐/北京时间日线不能把次日宽度贴到当天', () => {
  const d0 = Math.floor(Date.UTC(2026, 9, 22) / 1000);
  const d1 = d0 + DAY;
  const bars = [{ t: d1 - 8 * 3600 }, { t: d1 - 8 * 3600 + 86400 }];
  const out = alignToBars(bars, [d0, d1], [66, 88]);
  return { pass: out[0] === 88 && out[1] === 88, info: `10-23=${out[0]}（要 88，不是 66）` };
});

test('对齐/早于第一条数据的 bar 一律为 null', () => {
  const d0 = Math.floor(Date.UTC(2026, 9, 23) / 1000);
  const out = alignToBars([{ t: d0 - 10 * 86400 }], [d0], [50]);
  return { pass: out[0] === null, info: String(out[0]) };
});

test('指标/没数据时返回「等待数据」的空序列，不报错', () => {
  const bars = Array.from({ length: 5 }, (_, i) => ({ t: 1700000000 + i * 3600, o: 1, h: 1, l: 1, c: 1 }));
  const series = INDICATORS.BREADTH.compute(bars, { show: 'total', smooth: 0 });
  const vals = series[0].values;
  return {
    pass: series.length === 1 && vals.length === 5 && vals.every((v) => v === null),
    info: `${series[0].label} · ${vals.length} 个空值`,
  };
});

test('指标/没有可调参数，12 行一起显示（照原版），副图名称为「市场宽度」', () => {
  const def = INDICATORS.BREADTH;
  return {
    pass: def.params.length === 0 && def.label({}) === '市场宽度' && def.fixedScale[1] === 12,
    info: `params ${def.params.length} 个 · label「${def.label({})}」· y 轴 0~${def.fixedScale[1]}`,
  };
});

test('配色/照抄原版：低红高绿，两端最实、中间最淡', () => {
  // 原版 colorFill：0~50 红（透明度 0→81）、50~100 绿（81→0）
  const c0 = breadthColor(0);
  const c45 = breadthColor(45);
  const c50 = breadthColor(50);
  const c100 = breadthColor(100);
  const ok = /^rgba\(242,54,69,1\.00\)$/.test(c0)     // 0：实红
    && /^rgba\(242,54,69,0\.19\)$/.test(c45)         // 45~50：最淡的红
    && /^rgba\(8,153,129,0\.19\)$/.test(c50)         // 50~55：最淡的绿
    && /^rgba\(8,153,129,1\.00\)$/.test(c100);       // 100：实绿
  return { pass: ok, info: `0→${c0} 45→${c45} 50→${c50} 100→${c100}` };
});

test('配色/标签颜色按原版阈值：>80 亮绿、<20 红、中间正常', () => {
  const hi = breadthTextColor(85, '#000');
  const lo = breadthTextColor(15, '#000');
  const mid = breadthTextColor(50, '#000');
  return {
    pass: hi === '#00c853' && lo === '#f23645' && mid === '#000',
    info: `85→${hi} 15→${lo} 50→${mid}`,
  };
});

/* ---------------------------------------------------------- 汇总 */

const pass = R.filter((x) => x.pass).length;
const failed = R.filter((x) => !x.pass);
for (const f of failed) console.log(`FAIL ${f.name} | ${f.info}`);
for (const x of R) if (x.pass) console.log(`ok   ${x.name} | ${x.info}`);
console.log(`\ntotal ${R.length} pass ${pass} fail ${failed.length}`);
process.exit(failed.length ? 1 : 0);
