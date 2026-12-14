/* 价格轴刻度回归 —— TradingView lightweight-charts 口径（纯 Node）
 *
 * 2026-11-10 用户指出此前几轮「先凑屏幕像素间距、再反推价格数值」的思路走偏：
 * 正确顺序是**先定整齐数值档位，像素是自然结果**。现在按
 *   price-tick-span-calculator.ts：10^ceil(log10(range)) 反复除以 [2,2.5,2]（三种排列取最小）
 *   price-tick-mark-builder.ts：从 high-high%span 起按 span 递减，对数轴逐根重算 span
 * 重写。放弃原先的「max/min 间距 ≤3 倍」硬标准与 fillLogGaps 补档。
 *
 * 跑法：node test/unit-logticks.mjs
 */
import fs from 'node:fs';
import { Chart, priceTicks, priceTickSpan, PRICE_DIVIDERS } from '../src/js/chart.js';
import { PriceScale } from '../src/js/scales.js';

const HEIGHT = 862;
const R = [];
const test = (name, fn) => R.push({ name, fn });

function scaleFor(lo, hi, log) {
  const scale = new PriceScale();
  scale.log = log;
  scale.auto = false;
  scale.setFrame(0, HEIGHT);
  scale.min = lo;
  scale.max = hi;
  return scale;
}

function ticksFor(lo, hi, log = true) {
  const scale = scaleFor(lo, hi, log);
  const pane = { scale, top: 0, height: HEIGHT };
  const c = Object.create(Chart.prototype);
  return { ticks: c._priceTicks(pane), scale, pane, c };
}

/** 数值差是否落在 1 / 2 / 2.5 / 5 / 10 × 10^k 系列（TradingView 的步长口径） */
const isNiceStep = (d) => {
  if (!(d > 0)) return false;
  const mag = 10 ** Math.floor(Math.log10(d));
  const m = d / mag;
  return [1, 2, 2.5, 5, 10].some((n) => Math.abs(m - n) < 1e-6);
};

test('priceTickSpan：走 10^k 反复除 2/2.5/2 的三种排列，取最小', () => {
  const got = PRICE_DIVIDERS.map((d) => priceTickSpan(400, 25, d));
  const allFinite = got.every((v) => Number.isFinite(v) && v > 0);
  return {
    // 400/25 的三种排列在 TradingView 序列里分别是 50 / 25 / 40（40 = 4×10，合法档位）
    pass: allFinite && Math.min(...got) === 25 && got[0] === 50 && got[2] === 40,
    info: `三种排列 ${got.join(' / ')} → 取 ${Math.min(...got)}`,
  };
});

test('线性 BTC 62000~90000：与 TradingView 截图一致，步长 2000 等间隔', () => {
  const { ticks, scale } = ticksFor(62000, 90000, false);
  const diffs = ticks.slice(1).map((v, i) => v - ticks[i]);
  const ys = ticks.map((v) => scale.v2y(v)).sort((a, b) => a - b);
  const px = ys.slice(1).map((v, i) => Math.abs(v - ys[i]));
  return {
    pass: diffs.every((d) => d === 2000) && ticks[0] === 62000 && ticks.length >= 10
      && Math.max(...px) / Math.min(...px) < 1.01,
    info: `${ticks.length} 档 · ${ticks.slice(0, 5).join(',')} · 步长 ${diffs[0]}`,
  };
});

test('所有刻度都是有限位小数、线性时严格等间隔（无 2072/2094 式任意尾数）', () => {
  const cases = [
    [2050, 2450, true], [2030, 2470, true], [310, 640, true],
    [1000, 100000, true], [1438.97, 2949.81, true], [666, 790, true],
    [1.00069, 1.00171, false], [74000, 76000, false],
  ];
  const bad = cases.filter(([lo, hi, log]) => {
    const { ticks } = ticksFor(lo, hi, log);
    if (ticks.length < 4) return true;
    const diffs = ticks.slice(1).map((v, i) => v - ticks[i]);
    // 步长是 10^k 除以 2/2.5 的组合，最多带有限位小数，不会出现长浮点尾巴
    if (diffs.some((d) => !(d > 0) || Math.abs(d - Number(d.toPrecision(6))) > 1e-9)) return true;
    // 线性坐标必须严格等间隔
    if (!log && new Set(diffs.map((d) => Number(d.toPrecision(6)))).size !== 1) return true;
    return false;
  });
  return { pass: bad.length === 0, info: bad.length ? JSON.stringify(bad) : `${cases.length} 组通过` };
});

test('刻度值合法：正数、严格升序、落在值域内、无浮点尾巴', () => {
  const cases = [[310, 640], [1438.97, 2949.81], [55919.65, 90334.73], [0.9, 1.3]];
  const bad = cases.filter(([lo, hi]) => {
    const { ticks } = ticksFor(lo, hi, true);
    return ticks.some((v, i) => !(v > 0) || v < lo - 1e-9 || v > hi + 1e-9
      || (i > 0 && v <= ticks[i - 1])
      || Math.abs(v - Number(v.toPrecision(12))) > 1e-9);
  });
  return { pass: bad.length === 0, info: bad.length ? JSON.stringify(bad) : `${cases.length} 组合法` };
});

test('对数轴逐根重算 span：数值间隔从下往上不减（ETH 2050~2450）', () => {
  const { ticks } = ticksFor(2050, 2450, true);
  const diffs = ticks.slice(1).map((v, i) => v - ticks[i]);
  return {
    pass: diffs.length >= 8 && diffs[diffs.length - 1] > diffs[0]
      && diffs.every((d, i) => i === 0 || d >= diffs[i - 1] - 1e-9),
    info: `${ticks.length} 档 · 间隔 ${diffs[0]}→${diffs[diffs.length - 1]} · ${ticks.slice(0, 5).join(',')}`,
  };
});

test('对数轴宽跨度 1000~100000：低端不空白', () => {
  const { ticks, scale } = ticksFor(1000, 100000, true);
  const below10k = ticks.filter((v) => v < 10000).length;
  const first = ticks[0];
  return {
    pass: ticks.length >= 8 && below10k >= 3 && Math.abs(scale.v2y(first) - scale.v2y(1000)) < HEIGHT * 0.2,
    info: `${ticks.length} 档 · 1 万以下 ${below10k} 档 · 首档 ${first}`,
  };
});

test('稳定币对：步长 0.0001，刻度可分辨（5 位小数口径）', () => {
  const { ticks } = ticksFor(1.00069, 1.00171, false);
  const diffs = ticks.slice(1).map((v, i) => +(v - ticks[i]).toFixed(8));
  return {
    pass: ticks.length >= 8 && diffs.every((d) => Math.abs(d - 0.0001) < 1e-9),
    info: `${ticks.length} 档 · 步长 ${diffs[0]} · ${ticks.slice(0, 4).join(',')}`,
  };
});

test('线性/对数统一由 _priceTicks 生成，_logTicks 只是兼容别名', () => {
  const { ticks, pane, c } = ticksFor(2050, 2450, true);
  const alias = c._logTicks(pane);
  return {
    pass: JSON.stringify(alias) === JSON.stringify(ticks),
    info: `${ticks.length} 档一致`,
  };
});

test('极端跨度 1e-8~1e9 不崩、档数受控', () => {
  const { ticks } = ticksFor(1e-8, 1e9, true);
  return {
    pass: ticks.length >= 2 && ticks.length <= 60 && ticks.every(Number.isFinite),
    info: `${ticks.length} 档`,
  };
});

test('不再有间距倍率硬标准：只保证标签不重叠', () => {
  const cases = [[2050, 2450, true], [2030, 2470, true], [1000, 100000, true], [310, 640, true]];
  const bad = cases.filter(([lo, hi, log]) => {
    const { ticks, scale } = ticksFor(lo, hi, log);
    const ys = ticks.map((v) => scale.v2y(v)).sort((a, b) => a - b);
    // 只需相邻屏幕间距大于标签高度（约 18px），不要求等分
    return ys.slice(1).some((v, i) => Math.abs(v - ys[i]) < 18);
  });
  return { pass: bad.length === 0, info: bad.length ? JSON.stringify(bad) : `${cases.length} 组无重叠` };
});

test('priceTicks 纯函数与 Chart._priceTicks 输出一致', () => {
  const scale = scaleFor(2050, 2450, true);
  return {
    pass: JSON.stringify(priceTicks(scale, HEIGHT)) === JSON.stringify(ticksFor(2050, 2450, true).ticks),
    info: '纯函数可独立单测',
  };
});

test('自造算法已移除：不再有 NICE 吸附 / fillLogGaps 补档 / 间距倍率硬标准', () => {
  const src = fs.readFileSync(new URL('../src/js/chart.js', import.meta.url), 'utf8');
  const forbidden = ['fillLogGaps', 'niceOf(', '_fillLogGaps', 'maxGap <= 72'];
  const found = forbidden.filter((s) => src.includes(s));
  return {
    pass: found.length === 0 && src.includes('priceTickSpan') && src.includes('timeWeightOf'),
    info: found.length ? `仍有残留：${found.join(',')}` : 'TradingView 口径已就位',
  };
});

const results = R.map((x) => {
  try { return { name: x.name, ...x.fn() }; }
  catch (e) { return { name: x.name, pass: false, info: String(e.message || e) }; }
});
const pass = results.filter((x) => x.pass).length;
const failed = results.filter((x) => !x.pass);
for (const f of failed) console.log(`FAIL ${f.name} | ${f.info}`);
for (const x of results) if (x.pass) console.log(`ok   ${x.name} | ${x.info}`);
console.log(`\ntotal ${results.length} pass ${pass} fail ${failed.length}`);
process.exit(failed.length ? 1 : 0);
