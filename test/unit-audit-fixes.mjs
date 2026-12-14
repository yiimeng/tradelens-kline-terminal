/* 全工程审查修复的针对性回归（不联网、不依赖 Electron）。 */
import fs from 'node:fs';
import vm from 'node:vm';
import { Chart } from '../src/js/chart.js';
import { INDICATORS } from '../src/js/indicators.js';
import { parseIfwKlines } from '../src/js/infoway.js';
import { createOrder, advanceOrder, editTakeProfit } from '../src/js/strategyLive.js';
import { strategyDefaults } from '../src/js/strategies.js';
import { fetchSheets, MEMO } from '../src/js/memo.js';
import { clearMacroCache, indicatorsOf, loadIndicator, readMacroCache } from '../src/js/macro.js';

const R = [];
const test = (name, fn) => R.push({ name, fn });
const bar = (c, i = 0, t = 1700000000 + i * 60) => ({ t, o: c, h: c, l: c, c, v: 1 });

test('图表：同一根 K 线盘中更新也会重算指标', () => {
  const chart = Object.create(Chart.prototype);
  chart.bars = [bar(100)];
  chart.replay = { active: false };
  chart.valueUnit = null;
  let rebuilt = 0;
  chart.rebuildIndicators = () => { rebuilt += 1; };
  chart.render = () => {};
  chart.renderOverlay = () => {};
  chart.updateBar(bar(101));
  return { pass: rebuilt === 1 && chart.bars[0].c === 101, info: `rebuild=${rebuilt}` };
});

test('图表：前插历史会平移策略标记并返回实际新增根数', () => {
  const chart = Object.create(Chart.prototype);
  chart.bars = [bar(100, 2), bar(101, 3), bar(102, 4)];
  chart.strategy = { mode: 'live', marks: [{ i: 2 }, { i: 4 }] };
  chart.replay = { active: false };
  chart.timeScale = { count: 3 };
  chart.rebuildIndicators = () => {};
  chart.render = () => {};
  chart.renderOverlay = () => {};
  const added = chart.prepend([bar(98, 0), bar(99, 1), bar(99, 1)]);
  return {
    pass: added === 3 && chart.strategy.marks[0].i === 5 && chart.strategy.marks[1].i === 7,
    info: `added=${added} marks=${chart.strategy.marks.map((x) => x.i).join(',')}`,
  };
});

test('RSI：脏收盘价不会污染后续平滑状态', () => {
  const bars = [bar(1, 0), bar(2, 1), bar(NaN, 2), bar(3, 3), bar(4, 4)];
  const values = INDICATORS.RSI.compute(bars, { length: 2 })[0].values;
  return { pass: values[4] === 100, info: JSON.stringify(values) };
});

test('Infoway：响应不含目标代码时返回空，不能借用其它标的', () => {
  const rows = parseIfwKlines({ data: [{ s: 'MSFT.US', respList: [{ t: '1', o: '1', h: '1', l: '1', c: '1' }] }] }, 'AAPL.US');
  return { pass: rows.length === 0, info: `rows=${rows.length}` };
});

test('策略：资金不足撤销的加仓档不会在刷新时复活', () => {
  const params = strategyDefaults('martingale');
  params.feePct = 0;
  params.maxLayers = 6;
  const bars = [bar(100, 0), bar(96, 1)];
  const o = createOrder({ bars: bars.slice(0, 1), params, budget: 1000 });
  advanceOrder(o, bars);
  const removed = o.removedLayers.slice().sort((a, b) => a - b);
  o.cash = 100000;
  const edited = editTakeProfit(o, 102);
  const adds = o.orders.filter((x) => x.kind === 'add').length;
  return {
    pass: edited.ok && adds === 0 && removed.join(',') === '2,3,4,5,6',
    info: `removed=${removed.join(',')} adds=${adds}`,
  };
});

test('宏观：并发更新不同指标不会互相覆盖缓存', async () => {
  const store = new Map();
  globalThis.localStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: (k) => store.delete(k),
  };
  clearMacroCache();
  const list = indicatorsOf('cn').filter((x) => x.source.kind !== 'bond').slice(0, 2);
  const oldFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const ind = list.find((x) => String(url).includes(x.source.report)) || list[0];
    await new Promise((r) => setTimeout(r, ind === list[0] ? 30 : 5));
    return {
      ok: true,
      json: async () => ({ success: true, result: { data: [{
        REPORT_DATE: '2026-10-01 00:00:00', TIME: '2026年10月份', [ind.source.field]: 1.2,
      }] } }),
    };
  };
  try {
    await Promise.all(list.map((ind) => loadIndicator(ind, { force: true })));
    const cached = readMacroCache('cn');
    return { pass: list.every((ind) => cached.some((x) => x.key === ind.key)), info: `cached=${cached.length}` };
  } finally {
    globalThis.fetch = oldFetch;
  }
});

test('Memo：Google Sheet 刷新走统一 apiGet 通道', async () => {
  const oldWindow = globalThis.window;
  let calls = 0;
  globalThis.window = { native: { apiGet: async () => {
    calls += 1;
    return { ok: true, status: 200, body: 'Ticker,Name\n' };
  } } };
  try {
    await fetchSheets();
    return { pass: calls === MEMO.sheets.length, info: `calls=${calls}` };
  } finally {
    globalThis.window = oldWindow;
  }
});

test('浏览器缓存：cacheRead 与桌面返回同构 {ok,rows}', async () => {
  const source = fs.readFileSync(new URL('../web/browser-native.js', import.meta.url), 'utf8');
  const window = {};
  vm.runInNewContext(source, {
    window,
    fetch: async () => ({ ok: true, json: async () => ({ rows: [[1, 2, 3, 4, 5, 6]] }) }),
  });
  const got = await window.native.cacheRead('k');
  return { pass: got && got.ok === true && Array.isArray(got.rows) && got.rows.length === 1, info: JSON.stringify(got) };
});

let failed = 0;
for (const item of R) {
  try {
    const r = await item.fn();
    const pass = r === undefined || r.pass !== false;
    if (!pass) failed += 1;
    console.log(`${pass ? 'ok  ' : 'FAIL'} ${item.name}${r && r.info ? ` | ${r.info}` : ''}`);
  } catch (e) {
    failed += 1;
    console.log(`FAIL ${item.name} | EXCEPTION: ${e.message}`);
  }
}
console.log(`\ntotal ${R.length} pass ${R.length - failed} fail ${failed}`);
process.exit(failed ? 1 : 0);
