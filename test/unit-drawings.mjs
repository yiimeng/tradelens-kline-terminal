/* 画线量度标签单测：方框里到底写了什么。
 *
 * 背景：矩形原来只画一个框，框住了多大一段行情、跨了几根 K 线全靠眼睛估。
 * 现在框内两行：`起价 → 终价` / `涨幅|跌幅 x%    N 根`，正负按**落笔方向**来
 * （从高往低画是跌幅，从低往高画是涨幅）。这里把口径钉死，避免以后改坏。
 *
 * 跑法：node test/unit-drawings.mjs
 */
import { DrawingLayer, spanOf } from '../src/js/drawings.js';

const R = [];
const ok = (name, pass, info = '') => R.push({ name, pass: !!pass, info });

/* ------------------------------------------------------------------ 假图表 */
const STEP = 60;
const T0 = 1600000000;
const BARS = Array.from({ length: 400 }, (_, i) => ({
  t: T0 + i * STEP, o: 100, h: 110, l: 90, c: 100, v: 1,
}));

function makeChart() {
  const bars = BARS;
  const timeScale = {
    barSpacing: 8,
    count: bars.length,
    width: 640,
    x(i) { return this.width - (this.count - 1 - i) * this.barSpacing - this.barSpacing / 2; },
    indexAt(x) { return (this.count - 1) - ((this.width - this.barSpacing / 2 - x) / this.barSpacing); },
  };
  const chart = {
    bars,
    timeScale,
    plotW: 640,
    plotH: 400,
    digits: 2,
    colors: { up: '#f23645', down: '#089981' },
    emitChange() {},
    t2i(t) {
      if (t <= bars[0].t) return (t - bars[0].t) / STEP;
      if (t >= bars[bars.length - 1].t) {
        return (bars.length - 1) + (t - bars[bars.length - 1].t) / STEP;
      }
      return (t - bars[0].t) / STEP;
    },
    i2t(i) {
      const i0 = Math.floor(i);
      if (i0 < 0) return bars[0].t + i * STEP;
      if (i0 >= bars.length - 1) return bars[bars.length - 1].t + (i - (bars.length - 1)) * STEP;
      return bars[i0].t + (bars[i0 + 1].t - bars[i0].t) * (i - i0);
    },
  };
  chart.snapT = (t) => chart.i2t(Math.round(chart.t2i(t)));
  // 价格 → 屏幕：只要求单调（高价 y 更小），不追求真实刻度
  chart.ctxHelpers = () => ({
    t2x: (t) => timeScale.x(chart.t2i(t)),
    p2y: (p) => 400 - p,
    x2t: (x) => chart.i2t(timeScale.indexAt(x)),
    y2p: (y) => 400 - y,
  });
  return chart;
}

/** 只记 fillText 的 canvas 桩：断言的是「画了什么字」，不是像素 */
function makeCtx() {
  const texts = [];
  return {
    texts,
    font: '', fillStyle: '', strokeStyle: '', lineWidth: 1,
    textAlign: '', textBaseline: '', globalAlpha: 1, lineJoin: '', lineCap: '',
    save() {}, restore() {}, beginPath() {}, closePath() {}, rect() {}, roundRect() {},
    moveTo() {}, lineTo() {}, arc() {}, stroke() {}, fill() {},
    fillRect() {}, strokeRect() {}, clearRect() {}, setLineDash() {},
    measureText: (s) => ({ width: String(s).length * 5.5 }),
    fillText: (s) => texts.push(String(s)),
  };
}

const THEME = { bg: '#ffffff', muted: '#6b7280', text: '#131722' };
const chart = makeChart();
const TH = (i) => BARS[i].t;

/* ------------------------------------------------------------------ 口径 */
{
  // 从高往低：200 → 150，跨 41 个间隔 = 42 根
  const m = spanOf(chart, { t: TH(350), p: 200 }, { t: TH(391), p: 150 });
  ok('量度/高→低算出跌幅',
    Math.abs(m.pct + 25) < 1e-9 && m.bars === 42 && m.up === false,
    `${m.pct.toFixed(2)}% ${m.bars} 根`);
}

{
  // 从低往高：150 → 200，同样的 42 根
  const m = spanOf(chart, { t: TH(350), p: 150 }, { t: TH(391), p: 200 });
  ok('量度/低→高算出涨幅',
    Math.abs(m.pct - 33.333333) < 1e-4 && m.bars === 42 && m.up === true,
    `${m.pct.toFixed(2)}% ${m.bars} 根`);
}

{
  // 同一根内画完：含首尾算 1 根（不是 0 根）
  const m = spanOf(chart, { t: TH(100), p: 100 }, { t: TH(100), p: 99 });
  ok('量度/同一根算 1 根', m.bars === 1, `${m.bars} 根`);
}

/* ------------------------------------------------------------------ 渲染 */
{
  const layer = new DrawingLayer(chart);
  layer.add('rect', [{ t: TH(350), p: 200 }, { t: TH(391), p: 150 }], '#2962ff');
  const ctx = makeCtx();
  layer.render(ctx, THEME, null);
  const s = ctx.texts.join(' | ');
  ok('矩形/框内标出价格范围与跌幅',
    s.includes('200.00 → 150.00') && s.includes('跌幅 25.00%') && s.includes('42 根'), s);
}

{
  const layer = new DrawingLayer(chart);
  layer.add('rect', [{ t: TH(350), p: 150 }, { t: TH(391), p: 200 }], '#2962ff');
  const ctx = makeCtx();
  layer.render(ctx, THEME, null);
  const s = ctx.texts.join(' | ');
  ok('矩形/反着画就是涨幅',
    s.includes('150.00 → 200.00') && s.includes('涨幅 33.33%') && s.includes('42 根'), s);
}

{
  const layer = new DrawingLayer(chart);
  const d = layer.add('trend', [{ t: TH(350), p: 200 }, { t: TH(391), p: 150 }], '#2962ff');
  const ctx = makeCtx();
  layer.render(ctx, THEME, null);
  const sel = ctx.texts.join(' | ');
  layer.selected = null;
  const ctx2 = makeCtx();
  layer.render(ctx2, THEME, null);
  const unsel = ctx2.texts.join(' | ');
  ok('趋势线/选中才标量度（不选中不留常驻标签）',
    sel.includes('跌幅 25.00%') && sel.includes('42 根') && unsel === '',
    `选中=${sel} 未选=${unsel || '空'}`);
  layer.removeSelected();
  void d;
}

{
  const layer = new DrawingLayer(chart);
  layer.add('measure', [{ t: TH(350), p: 200 }, { t: TH(391), p: 150 }], '#2962ff');
  const ctx = makeCtx();
  layer.render(ctx, THEME, null);
  const s = ctx.texts.join(' | ');
  ok('测量尺/涨跌幅 + 价差 + 根数',
    s.includes('跌幅 25.00%') && s.includes('-50.00') && s.includes('42 根'), s);
}

{
  const layer = new DrawingLayer(chart);
  layer.add('fib', [{ t: TH(350), p: 200 }, { t: TH(391), p: 150 }], '#ab47bc');
  const ctx = makeCtx();
  layer.render(ctx, THEME, null);
  const s = ctx.texts.join(' | ');
  ok('斐波那契/补一段总幅度（档位标签之外）',
    s.includes('0.0%  200.00') && s.includes('100.0%  150.00') && s.includes('跌幅 25.00%'),
    s);
}

/* ------------------------------------------------------------------ 收尾 */
const pass = R.filter((r) => r.pass).length;
for (const r of R) if (!r.pass) console.log('FAIL ' + r.name + ' | ' + r.info);
console.log(`total ${R.length} pass ${pass} fail ${R.length - pass}`);
