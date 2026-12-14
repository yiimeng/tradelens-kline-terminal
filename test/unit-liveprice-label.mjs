/* 右侧价格轴：盘前/盘后价与最新价的指示线（纯 Node + canvas 桩）
 *
 * 2026-11-10 用户要求「参考 TradingView 重写」，并明确「颜色还是跟我们之前的一样，
 * 与 K 线颜色一样」。对照 lightweight-charts 源码：
 *   - HorizontalLineRenderer + draw-line.ts：价格线横贯整个绘图区，
 *     lineWidth=1、LineStyle.Dashed → dash [2,2]；颜色默认取最后一根 K 线涨跌色。
 *   - PriceAxisViewRenderer：单侧圆角、宽度随文字自适应、中心严格贴价位线；
 *     底色/文字按用户要求压成很淡的同色（PRICE_TAG_*_ALPHA）。
 *   - price-axis-widget.ts::_fixLabelOverlap / recalculateOverlapping：以主 series 标签
 *     为中心分组，重叠标签按方向推到相邻位置，**线不动、只挪标签**。
 * 色相保持项目原样（最新价=涨跌色、盘前盘后=accent），透明度统一调淡。
 *
 * 不实例化 Chart（需要真实 canvas），用 Object.create(Chart.prototype) + 桩对象。
 * 跑法：node test/unit-liveprice-label.mjs
 */
import fs from 'node:fs';
import { Chart } from '../src/js/chart.js';
import { PriceScale } from '../src/js/scales.js';

const H = 432;          // 60 美元铺满 432px ⇒ 10 美元刻度间隔 72px
const LABEL_H = 18;     // 价签高度

const R = [];
const test = (name, fn) => R.push({ name, fn });

/** 记录所有绘制调用的假 ctx */
function stubCtx() {
  const calls = [];
  const ctx = {
    save() {}, restore() {}, beginPath() {}, rect() {}, roundRect() {},
    arc() {}, fill() {}, stroke() {},
    moveTo(x, y) { calls.push({ op: 'moveTo', x, y }); },
    lineTo(x, y) { calls.push({ op: 'lineTo', x, y }); },
    setLineDash(d) { calls.push({ op: 'setLineDash', d: d.slice() }); },
    fillRect(x, y, w, h) { calls.push({ op: 'fillRect', x, y, w, h }); },
    strokeRect(x, y, w, h) { calls.push({ op: 'strokeRect', x, y, w, h }); },
    fillText(text, x, y) { calls.push({ op: 'fillText', text, x, y }); },
    measureText(s) { return { width: String(s).length * 6 }; },
  };
  return { ctx, calls };
}

/** 依次调用 _drawExtPrice / _drawLivePrice，返回两枚价签与两条虚线的位置 */
function draw({ ext, live, min = 660, max = 720 }) {
  const scale = new PriceScale();
  scale.log = false;
  scale.auto = false;
  scale.setFrame(0, H);
  scale.min = min;
  scale.max = max;

  const c = Object.create(Chart.prototype);
  c.panes = [{ scale, top: 0, height: H }];
  c.bars = [{ t: 1, o: live, h: live, l: live, c: live, v: 1 }];
  c.replay = { active: false };
  c.livePrice = live;
  c.extPrice = ext;
  Object.defineProperty(c, 'theme', {
    value: { bg: '#ffffff', accent: '#2962ff', axisText: '#333', muted: '#888' }, configurable: true,
  });
  Object.defineProperty(c, 'colors', {
    value: { up: '#d93025', down: '#0f9d58' }, configurable: true,
  });
  c.timeScale = { x: () => 100 };
  c.plotW = 500;
  c.digits = 2;
  c.valueUnit = null;
  c.fixedDigits = null;
  c._fmtValue = (v, d) => Number(v).toFixed(d == null ? 2 : d);

  const { ctx, calls } = stubCtx();
  c._drawExtPrice(ctx);
  const extPart = calls.slice();
  c._drawLivePrice(ctx);
  const livePart = calls.slice(extPart.length);

  const texts = (part) => part.filter((x) => x.op === 'fillText').map((x) => ({ text: x.text, y: x.y }));
  return {
    extY: ext && Number.isFinite(ext.price) ? scale.v2y(ext.price) : null,
    liveY: scale.v2y(live),
    extLabels: texts(extPart),
    liveLabels: texts(livePart),
    extLines: extPart.filter((x) => x.op === 'moveTo').map((x) => x.y),
    liveLines: livePart.filter((x) => x.op === 'moveTo').map((x) => x.y),
    extDash: (extPart.find((x) => x.op === 'setLineDash') || {}).d,
    liveDash: (livePart.find((x) => x.op === 'setLineDash') || {}).d,
    lineToX: (livePart.find((x) => x.op === 'lineTo') || {}).x,
    extFillRects: extPart.filter((x) => x.op === 'fillRect'),
    liveFillRects: livePart.filter((x) => x.op === 'fillRect'),
    extMark: c._extPriceMark,
    mark: c._livePriceMark,
  };
}

const EXT_ABOVE = { price: 680.81, session: '盘后' };   // 盘后价 > 昨收
const EXT_BELOW = { price: 678.10, session: '盘前' };   // 盘前价 < 昨收
const CLOSE = 679.35;

test('盘后价高于昨收：盘后签在上、最新签在下，两枚紧贴（中心距 = 标签高）', () => {
  const r = draw({ ext: EXT_ABOVE, live: CLOSE });
  const ext = r.extLabels[0];
  const live = r.liveLabels[0];
  const gap = ext && live ? live.y - ext.y : NaN;
  return {
    pass: !!ext && !!live && ext.y < live.y && Math.abs(gap - LABEL_H) < 1e-9,
    info: `盘后签 y=${ext && ext.y} 最新签 y=${live && live.y}，中心距 ${gap}`,
  };
});

test('盘前价低于昨收：最新签在上、盘前签在下，两枚紧贴', () => {
  const r = draw({ ext: EXT_BELOW, live: CLOSE });
  const ext = r.extLabels[0];
  const live = r.liveLabels[0];
  const gap = ext && live ? ext.y - live.y : NaN;
  return {
    pass: !!ext && !!live && live.y < ext.y && Math.abs(gap - LABEL_H) < 1e-9,
    info: `最新签 y=${live && live.y} 盘前签 y=${ext && ext.y}，中心距 ${gap}`,
  };
});

test('TradingView 避让口径：主标签（最新价）不动，只把另一枚按方向推开', () => {
  const cases = [
    { ext: EXT_ABOVE, live: CLOSE },
    { ext: EXT_BELOW, live: CLOSE },
    { ext: { price: CLOSE, session: '盘后' }, live: CLOSE },
    { ext: { price: 680.10, session: '盘后' }, live: CLOSE },
  ];
  const bad = [];
  for (const spec of cases) {
    const r = draw(spec);
    if (!r.extLabels.length || !r.liveLabels.length) { bad.push('标签缺失'); continue; }
    const e = r.extLabels[0].y;
    const l = r.liveLabels[0].y;
    const ly = Math.round(r.liveY) + 0.5;
    if (Math.abs(l - ly) > 1e-9) bad.push(`主标签偏离 ${l}≠${ly}`);
    if (Math.abs(Math.abs(e - l) - LABEL_H) > 1e-9) bad.push(`中心距 ${Math.abs(e - l)}`);
    // 不再是「组合中心 = 两线中点」那套自造布局
    const ex = Math.round(r.extY) + 0.5;
    if (Math.abs((e + l) / 2 - (ex + ly) / 2) < 1e-9 && Math.abs(ex - ly) > LABEL_H) {
      bad.push('仍在中点对称');
    }
  }
  return { pass: bad.length === 0, info: bad.length ? bad.slice(0, 3).join(' | ') : '4 组：主标签贴线、另一枚推开' };
});

test('联合排布标记：价位相近时两枚价签共用同一布局', () => {
  const near = draw({ ext: EXT_ABOVE, live: CLOSE });
  const far = draw({ ext: { price: 690, session: '盘后' }, live: CLOSE });
  return {
    pass: near.extMark.paired === true && near.mark.paired === true
      && far.extMark.paired === false && far.mark.paired === false,
    info: `相近 paired=${near.mark.paired}/${near.extMark.paired}，间距足够 paired=${far.mark.paired}/${far.extMark.paired}`,
  };
});

test('两条虚线始终留在真实价位，且横贯整个绘图区', () => {
  const above = draw({ ext: EXT_ABOVE, live: CLOSE });
  const below = draw({ ext: EXT_BELOW, live: CLOSE });
  const ok = (r) => r.extLines.length === 1 && r.liveLines.length === 1
    && Math.abs(r.extLines[0] - Math.round(r.extY) - 0.5) < 1e-9
    && Math.abs(r.liveLines[0] - Math.round(r.liveY) - 0.5) < 1e-9
    && r.lineToX === 500 && r.mark.y === r.liveLines[0];
  return {
    pass: ok(above) && ok(below),
    info: `盘后线 ${above.extLines[0]} / 最新线 ${above.liveLines[0]}，横线终点 x=${above.lineToX}`,
  };
});

test('虚线用 TradingView 的 Dashed [2,2]（线宽 1），不再是 [5,4]/[2,4]', () => {
  const r = draw({ ext: EXT_ABOVE, live: CLOSE });
  const same = (d) => Array.isArray(d) && d.length === 2 && d[0] === 2 && d[1] === 2;
  return {
    pass: same(r.extDash) && same(r.liveDash),
    info: `盘后 ${JSON.stringify(r.extDash)} / 最新 ${JSON.stringify(r.liveDash)}`,
  };
});

test('价签宽度随文字自适应、不超过轴宽（不再是固定整轴宽）', () => {
  const r = draw({ ext: EXT_ABOVE, live: CLOSE });
  const axis = 66;
  return {
    pass: r.mark.tagWidth >= 34 && r.mark.tagWidth < r.extMark.tagWidth
      && r.extMark.tagWidth <= axis,
    info: `最新签宽 ${r.mark.tagWidth}px / 盘后签宽 ${r.extMark.tagWidth}px（上限 ${axis}px）`,
  };
});

test('两枚价签相距足够时不避让，各自贴自己的价位线', () => {
  const r = draw({ ext: { price: 690, session: '盘后' }, live: CLOSE });
  return {
    pass: r.mark.labelY === r.mark.y && r.extLabels[0].y < r.liveLabels[0].y,
    info: `间距 ${(r.liveY - r.extY).toFixed(1)}px，labelY=${r.mark.labelY}`,
  };
});

test('两者同价：不倒挂，盘后签让到上方且不重叠', () => {
  const r = draw({ ext: { price: CLOSE, session: '盘后' }, live: CLOSE });
  return {
    pass: r.liveLabels[0].y > r.extLabels[0].y
      && r.liveLabels[0].y - r.extLabels[0].y >= LABEL_H,
    info: `盘后签 y=${r.extLabels[0].y} 最新签 y=${r.liveLabels[0].y}`,
  };
});

test('盘后价位被挤出视口：不画价签、也不为它让位', () => {
  const r = draw({ ext: { price: 750, session: '盘后' }, live: CLOSE });
  return {
    pass: r.extLabels.length === 0 && r.mark.labelY === r.mark.y,
    info: `ext 线 y=${r.extY.toFixed(1)}（视口 0~${H}），labelY=${r.mark.labelY}`,
  };
});

test('没有盘前盘后价 / 价位非有限：不避让、不抛错', () => {
  const a = draw({ ext: null, live: CLOSE });
  const b = draw({ ext: { price: NaN, session: '盘后' }, live: CLOSE });
  return {
    pass: a.mark.labelY === a.mark.y && b.mark.labelY === b.mark.y && b.extLabels.length === 0,
    info: `null→labelY=${a.mark.labelY}, NaN→labelY=${b.mark.labelY}`,
  };
});

test('贴主图底边时整组平移回视口，两枚仍紧贴且次序不倒挂', () => {
  // live=662 ⇒ y≈418（底边 422 内），ext=663 在其上方约 7px
  const r = draw({ ext: { price: 663, session: '盘后' }, live: 662 });
  const e = r.extLabels[0] && r.extLabels[0].y;
  const l = r.liveLabels[0] && r.liveLabels[0].y;
  return {
    pass: e < l && Math.abs(l - e - LABEL_H) < 1e-9
      && e - LABEL_H / 2 >= 10 && l + LABEL_H / 2 <= H - 10,
    info: `盘后签 y=${e} 最新签 y=${l}（整组平移，未硬 clamp 到边界）`,
  };
});

test('浮动价签先用不透明主题底色盖住整行，价格轴刻度不会透出', () => {
  const r = draw({ ext: EXT_ABOVE, live: CLOSE });
  const cover = (list) => list.some((f) => f.x === 501 && f.w === 66 && f.h === 18);
  return {
    pass: cover(r.extFillRects) && cover(r.liveFillRects),
    info: `盘后垫底 ${r.extFillRects.length} 条 / 最新垫底 ${r.liveFillRects.length} 条（x=501, w=66, h=18）`,
  };
});

test('淡色口径：色相仍是涨跌色/accent，标签与线只用低透明度', () => {
  const src = fs.readFileSync(new URL('../src/js/chart.js', import.meta.url), 'utf8');
  const ok = src.includes('PRICE_TAG_BG_ALPHA = 0.12')
    && src.includes('PRICE_TAG_FG_ALPHA = 0.72')
    && src.includes('PRICE_LINE_ALPHA = { dark: 0.30, light: 0.22, ext: 0.25 }')
    && src.includes('const col = t.accent || \'#2962ff\'')
    && src.includes('this._drawPriceTag(ctx, label, labelY, col)')
    && !src.includes('opts.fg || \'#ffffff\'')
    && !src.includes('dark ? 0.62 : 0.42');
  return { pass: ok, info: ok ? '底色 0.12 / 字 0.72 / 线 0.22~0.30，色相不变' : '淡色常量或色相不对' };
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
