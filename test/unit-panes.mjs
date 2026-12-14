/* 副图布局单测：所有 pane 的高度加起来必须正好装进 plotH。
 *
 * 复现的线上问题：4 图布局（每格约 417px 的 plot 区）+ 4 个副图时，
 * 第 4 个副图落到 y=412..468，被时间轴背景整个盖住 —— 用户看到的是
 * 「我加了 4 个指标，只显示了 3 个」。
 * 根因：`_layout()` 里副图高度写死 `Math.max(56, ...)`，空间不够时仍然按 56 排，
 * 越往下越超出 plotH。
 *
 * 这里不构造真 DOM：用 Chart.prototype 造一个只带 _layout 所需字段的对象。
 *
 * 跑法：node test/unit-panes.mjs
 */
import { Chart } from '../src/js/chart.js';
import { PriceScale, TimeScale } from '../src/js/scales.js';

const R = [];
const test = (name, fn) => {
  try {
    const r = fn();
    R.push({ name, pass: r === undefined ? true : !!r.pass, info: r === undefined ? '' : (r.info || '') });
  } catch (e) {
    R.push({ name, pass: false, info: 'EXCEPTION: ' + e.message });
  }
};

/** 造一个「有 w×h、n 个副图」的假图表，只用于跑 _layout */
function mkChart(w, h, subs) {
  const chart = Object.create(Chart.prototype);
  chart.w = w;
  chart.h = h;
  chart.bars = Array.from({ length: 800 }, (_, i) => ({ t: 1700000000 + i * 3600, o: 1, h: 2, l: 0.5, c: 1.5, v: 1 }));
  chart.replay = { active: false };
  chart.timeScale = new TimeScale();
  chart.panes = [{ id: 'main', kind: 'main', scale: new PriceScale(), series: [], top: 0, height: 1 }];
  for (let i = 0; i < subs; i += 1) {
    chart.panes.push({ id: `sub${i}`, kind: 'sub', scale: new PriceScale(), series: [], top: 0, height: 1 });
  }
  chart.mainRatio = 0.66;
  chart.mainRatioCustom = false;
  return chart;
}

const bottom = (c) => Math.max(...c.panes.map((p) => p.top + p.height));

test('1 图 + 4 副图：总和正好等于 plotH，主图高度不变（回归）', () => {
  const c = mkChart(1500, 940, 4);
  c._layout();
  const mainH = c.panes[0].height;
  return {
    pass: Math.abs(bottom(c) - c.plotH) < 0.01 && Math.abs(mainH - Math.round(c.plotH * 0.56 - 0) ) < 40,
    info: `plotH=${c.plotH} 主图=${mainH.toFixed(0)} 底边=${bottom(c).toFixed(1)}`,
  };
});

test('4 图布局（plot 区 417px）+ 4 副图：不再溢出到时间轴下面', () => {
  const c = mkChart(760, 490, 4);     // 4 图布局的单格尺寸
  c._layout();
  return {
    pass: bottom(c) <= c.plotH + 0.01,
    info: `plotH=${c.plotH} 底边=${bottom(c).toFixed(1)} 各 pane=${c.panes.map((p) => Math.round(p.height)).join('/')}`,
  };
});

test('极端：9 个副图也不溢出，且每个副图都还有正高度', () => {
  const c = mkChart(760, 490, 9);
  c._layout();
  const heights = c.panes.map((p) => p.height);
  return {
    pass: bottom(c) <= c.plotH + 0.01 && heights.every((x) => x >= 1),
    info: `plotH=${c.plotH} 底边=${bottom(c).toFixed(1)} 最小=${Math.min(...heights).toFixed(1)}`,
  };
});

test('窗口极矮（plot 区 120px）+ 6 副图：仍不溢出', () => {
  const c = mkChart(400, 150, 6);
  c._layout();
  return {
    pass: bottom(c) <= c.plotH + 0.01,
    info: `plotH=${c.plotH} 底边=${bottom(c).toFixed(1)} 各 pane=${c.panes.map((p) => Math.round(p.height)).join('/')}`,
  };
});

test('没有副图时主图占满整个 plot 区', () => {
  const c = mkChart(1500, 940, 0);
  c._layout();
  return {
    pass: c.panes[0].top === 0 && Math.abs(c.panes[0].height - c.plotH) < 0.01,
    info: `main=${c.panes[0].top}+${c.panes[0].height} plotH=${c.plotH}`,
  };
});

const pass = R.filter((x) => x.pass).length;
const failed = R.filter((x) => !x.pass);
for (const f of failed) console.log(`FAIL ${f.name} | ${f.info}`);
for (const x of R) if (x.pass) console.log(`ok   ${x.name} | ${x.info}`);
console.log(`\ntotal ${R.length} pass ${pass} fail ${failed.length}`);
process.exit(failed.length ? 1 : 0);
