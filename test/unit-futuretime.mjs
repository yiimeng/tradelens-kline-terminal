/* 横轴未来时间坐标回归 —— TradingView TickMarks / weightByTime 口径（纯 Node）
 *
 * 2026-11-10 用户要求「横轴未来时间坐标也按 TradingView 重写」：
 * 不再是固定 step 索引网格 + 单独补一个日期标记，而是每个索引（含未来留白）
 * 按「跨过的最大日历边界」打权重，按权重从高到低分层加入刻度，
 * 只保留与左右刻度索引间距足够的点；标签格式随权重（年/月/日/时）变化。
 *
 * 跑法：node test/unit-futuretime.mjs
 */
import { Chart, timeWeightOf, fmtTimeTick, TIME_WEIGHT } from '../src/js/chart.js';
import { TimeScale } from '../src/js/scales.js';
import { fmtFullTime } from '../src/js/util.js';

const R = [];
const test = (name, fn) => R.push({ name, fn });
const U = (y, m, d, h = 0, mi = 0) => Math.floor(Date.UTC(y, m - 1, d, h, mi) / 1000);

function stub(symbol, interval, stepSec, {
  n = 400, bs = 4, rightOffset = 60, plotW = 1196, lastT = U(2026, 11, 10),
} = {}) {
  const c = Object.create(Chart.prototype);
  c.symbol = symbol;
  c.interval = interval;
  c.plotW = plotW;
  c.bars = Array.from({ length: n }, (_, i) => ({
    t: lastT - (n - 1 - i) * stepSec, o: 1, h: 1, l: 1, c: 1, v: 1,
  }));
  const ts = new TimeScale();
  ts.width = plotW;
  ts.count = n;
  ts.barSpacing = bs;
  ts.rightOffset = rightOffset;
  c.timeScale = ts;
  return c;
}

const ticksOf = (c) => {
  const { from, to } = c.timeScale.visibleRange();
  return c._timeTicks(from, to, null);
};

test('timeWeightOf：跨年 / 跨月 / 跨日 / 整点边界', () => {
  const cases = [
    [U(2027, 1, 1), U(2026, 12, 31), TIME_WEIGHT.YEAR],
    [U(2026, 12, 1), U(2026, 11, 30), TIME_WEIGHT.MONTH],
    [U(2026, 11, 11), U(2026, 11, 10), TIME_WEIGHT.DAY],
    [U(2026, 11, 10, 13), U(2026, 11, 10, 12), TIME_WEIGHT.H1],
  ];
  const bad = cases.filter(([cur, prev, want]) => timeWeightOf(cur, prev) !== want);
  return { pass: bad.length === 0, info: bad.length ? JSON.stringify(bad) : `${cases.length} 个边界权重正确` };
});

test('fmtTimeTick：按权重取最短形式（年 / 月 / 日 / 时）', () => {
  const t = U(2026, 11, 10, 14, 30);
  const got = [
    fmtTimeTick(t, TIME_WEIGHT.YEAR), fmtTimeTick(t, TIME_WEIGHT.MONTH),
    fmtTimeTick(t, TIME_WEIGHT.DAY), fmtTimeTick(t, TIME_WEIGHT.H1),
  ];
  return {
    pass: got[0] === '2026' && got[1] === '11月' && got[2] === '11/10' && got[3] === '22:30',
    info: got.join(' | '),
  };
});

test('历史与未来用同一套日历权重规则（不再是固定 step 网格）', () => {
  const c = stub('600519.SH', '1d', 86400);
  const ticks = ticksOf(c);
  const hist = ticks.filter((i) => i < c.bars.length);
  const fut = ticks.filter((i) => i >= c.bars.length);
  return {
    pass: hist.length >= 3 && fut.length >= 1 && fut.every((i) => c.timeLabel(i))
      && c.timeLabel(fut[0]) === fmtTimeTick(c.futureTimeAt(fut[0]), TIME_WEIGHT.MONTH),
    info: `历史 ${hist.length} 档 / 未来 ${fut.length} 档 → ${fut.map((i) => c.timeLabel(i)).join(',')}`,
  };
});

test('刻度落在日历边界：A股 1d 出现月份 / 年份标签', () => {
  const c = stub('600519.SH', '1d', 86400);
  const labels = ticksOf(c).map((i) => c.timeLabel(i));
  const months = labels.filter((s) => s.endsWith('月')).length;
  return {
    pass: months >= 3 && labels.some((s) => /^\d{4}$/.test(s)),
    info: `${labels.length} 档：${labels.slice(0, 10).join(' → ')}`,
  };
});

test('加密 1h：月初标月份、日内标日期，未来同样延续', () => {
  const c = stub('BTCUSDT', '1h', 3600);
  const labels = ticksOf(c).map((i) => c.timeLabel(i));
  return {
    pass: labels.some((s) => s.endsWith('月')) && labels.filter((s) => /^\d{2}\/\d{2}$/.test(s)).length >= 5,
    info: labels.slice(0, 10).join(' → '),
  };
});

test('未来时间按交易时段推算：历史索引返回 NaN，未来第 n 根递增', () => {
  const c = stub('BTCUSDT', '1h', 3600);
  const last = c.bars[c.bars.length - 1].t;
  return {
    pass: Number.isNaN(c.futureTimeAt(100))
      && c.futureTimeAt(c.bars.length) === last + 3600
      && c.futureTimeAt(c.bars.length + 1) === last + 7200,
    info: `末根 ${last} → 下一根 ${c.futureTimeAt(c.bars.length)}`,
  };
});

test('rightOffset=0（没有留白）时不画未来标签', () => {
  const c = stub('BTCUSDT', '1h', 3600, { rightOffset: 0 });
  const ticks = ticksOf(c);
  return { pass: ticks.every((i) => i < c.bars.length), info: `${ticks.length} 档全在历史区` };
});

test('_timeLabelBox：默认居中，只有贴右边缘才右对齐', () => {
  const c = stub('BTCUSDT', '1h', 3600);
  const mid = c._timeLabelBox(c.bars.length + 5, 30);
  const edge = c._timeLabelBox(c.bars.length + 60, 66);
  return {
    pass: mid.align === 'center' && Math.abs(mid.drawX - c.timeScale.x(c.bars.length + 5)) < 1e-9
      && edge.align === 'right' && edge.drawX === c.plotW - 6,
    info: `居中 x=${mid.drawX.toFixed(0)} / 贴边 x=${edge.drawX}`,
  };
});

test('_thinTimeTicks：未来索引不再因「没有 bar」被丢弃', () => {
  const c = stub('BTCUSDT', '1h', 3600);
  const kept = c._thinTimeTicks([300, 330, 360, 400], null);
  return { pass: kept.includes(400) && kept.length === 4, info: `保留 ${kept.join(',')}` };
});

test('鼠标落在未来留白：时间按周期继续外推，不显示末根日期', () => {
  const c = stub('600519.SH', '1d', 86400);
  const x = c.plotW - 20;
  const idx = Math.round(Math.max(0, c.timeScale.indexAt(x)));
  const t = c.futureTimeAt(idx);
  const txt = fmtFullTime(t, c.interval);
  return {
    pass: idx >= c.bars.length && t > c.bars[c.bars.length - 1].t
      && txt !== fmtFullTime(c.bars[c.bars.length - 1].t, c.interval),
    info: `idx=${idx} → ${txt}`,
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
