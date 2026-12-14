/* 十字线竖线吸附到 K 线中心 —— TradingView 口径（纯 Node）
 *
 * 2026-11-10 用户反馈「之前做过鼠标十字星自动吸附在时间轴 K 线中间，现在没有了」。
 * 根因：_onMove 里只有 `if (this.tool)`（画线工具）才 Math.round(indexAt(x)) 并换 hx，
 * 平时竖线用鼠标原始 x，飘在两根之间。
 *
 * TradingView chart-model.ts::setAndSaveCurrentPosition 用
 * `coordinateToIndex(x, true)` 直接取最近 bar 的整数索引，竖线画在
 * `indexToCoordinate(index)`；Magnet（crosshair.ts / magnet.ts）只负责
 * 水平线吸附到 OHLC/Close，与时间轴无关。
 *
 * 跑法：node test/unit-crosshair-snap.mjs
 */
import fs from 'node:fs';
import { Chart } from '../src/js/chart.js';
import { TimeScale } from '../src/js/scales.js';

const R = [];
const test = (name, fn) => R.push({ name, fn });

function stub({ n = 100, bs = 8, rightOffset = 12, plotW = 900 } = {}) {
  const c = Object.create(Chart.prototype);
  c.plotW = plotW;
  c.symbol = 'BTCUSDT';
  c.interval = '1h';
  c.bars = Array.from({ length: n }, (_, i) => ({
    t: 1700000000 + i * 3600, o: 1, h: 1, l: 1, c: 1, v: 1,
  }));
  const ts = new TimeScale();
  ts.width = plotW;
  ts.count = n;
  ts.barSpacing = bs;
  ts.rightOffset = rightOffset;
  c.timeScale = ts;
  return c;
}

test('鼠标停在两根之间：竖线吸附到最近一根 K 线中心', () => {
  const c = stub();
  const ts = c.timeScale;
  const center = ts.x(50);
  const snap = c.snapCrossX(center + ts.barSpacing * 0.3);
  return {
    pass: snap.idx === 50 && Math.abs(snap.x - center) < 1e-9,
    info: `鼠标 ${(center + 2.4).toFixed(1)} → idx ${snap.idx} / x ${snap.x.toFixed(1)}（中心 ${center.toFixed(1)}）`,
  };
});

test('越过半根就吸到下一根，恰好在中心则不动', () => {
  const c = stub();
  const ts = c.timeScale;
  const a = c.snapCrossX(ts.x(50) + ts.barSpacing * 0.7);
  const b = c.snapCrossX(ts.x(50));
  return {
    pass: a.idx === 51 && b.idx === 50 && Math.abs(b.x - ts.x(50)) < 1e-9,
    info: `偏 0.7 根 → ${a.idx}；正好中心 → ${b.idx}`,
  };
});

test('未来留白也按索引吸附，不 clamp 回最后一根', () => {
  const c = stub();
  const x = c.plotW - 4;
  const snap = c.snapCrossX(x);
  const t = c.futureTimeAt(snap.idx);
  return {
    pass: snap.idx >= c.bars.length && Number.isFinite(t) && t > c.bars[c.bars.length - 1].t,
    info: `idx=${snap.idx}（末根 ${c.bars.length - 1}）· x=${snap.x.toFixed(1)} · 时间有限=${Number.isFinite(t)}`,
  };
});

test('鼠标超出左右边界时索引被 clamp，不产生负索引', () => {
  const c = stub();
  const left = c.snapCrossX(-100);
  const right = c.snapCrossX(c.plotW + 100);
  const futureTo = Math.ceil(c.timeScale.indexAt(c.plotW));
  return {
    pass: left.idx >= 0 && right.idx <= futureTo && Number.isFinite(right.x),
    info: `左 idx=${left.idx} · 右 idx=${right.idx}（上限 ${futureTo}）`,
  };
});

test('水平线不受时间轴吸附影响：snapCrossX 只返回整数索引与中心 x', () => {
  const c = stub();
  const snap = c.snapCrossX(c.timeScale.x(60) + 3);
  return {
    pass: Number.isInteger(snap.idx) && Object.keys(snap).join(',') === 'idx,x',
    info: `返回 ${JSON.stringify(snap)}（价格/OHLC magnet 不在这里）`,
  };
});

test('源码守卫：hover.x 保留鼠标原始坐标，竖线与时间标签用吸附值', () => {
  const src = fs.readFileSync(new URL('../src/js/chart.js', import.meta.url), 'utf8');
  const ok = src.includes('this.hover = { x, y, index: snap.idx, crossX: snap.x }')
    && src.includes('const crossX = this.hover.crossX == null ? this.snapCrossX(x).x : this.hover.crossX')
    && src.includes('const snapIdx = this.hover.index != null')
    // 日期标签贴在竖线下面（用吸附值），不是鼠标原始 x
    && src.includes('clamp(crossX - tw / 2')
    // 视口动过之后必须重算光标（平移 / 缩放 / 前插 / 新 K 线）
    && src.includes('_syncHover()')
    && (src.match(/_syncHover\(\)/g) || []).length >= 5;
  return {
    pass: ok,
    info: ok ? '命中检测用原始 x；竖线/时间标签用吸附索引' : '吸附接线不完整',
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
