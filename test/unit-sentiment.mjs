/* 环境指标单测：ahr999 公式 / 三个分档边界（不联网）
 *
 * ahr999（九神指数）= （价格 / 200 日均线）×（价格 / 指数增长估值）
 *   拟合估值 = 10^(5.84 × log10(自 2009-01-03 起的天数) − 17.01)
 *
 * 验证用的是真实历史点位（Yahoo BTC-USD 日线算出来的）：
 *   2018-12-15 BTC 3237 / MA200 6318 → 0.27（抄底区）
 *   2021-04-14 BTC 63110 / MA200 32514 → 5.92（顶部高估）
 *   2022-11-21 BTC 15787 / MA200 22336 → 0.26（FTX 底部）
 *   2024-01-10 BTC 46628 / MA200 32771 → 0.99（定投区）
 *
 * 跑法：node test/unit-sentiment.mjs
 */
import {
  ahr999, ahrZone, fngZone, fngColor, vixZone, liveSeries, _resetLiveSeries,
} from '../src/js/sentiment.js';
import { INDICATORS } from '../src/js/indicators.js';

// 指标拿数据走的是 localStorage 缓存，Node 里补一个最小实现
const store = {};
globalThis.localStorage = {
  getItem: (k) => (k in store ? store[k] : null),
  setItem: (k, v) => { store[k] = String(v); },
  removeItem: (k) => { delete store[k]; },
};
const SERIES_KEY = 'tl.sentiment.series.v2';
const putSeries = (data) => {
  store[SERIES_KEY] = JSON.stringify({ at: Date.now(), data });
  _resetLiveSeries();
};

const R = [];
const test = (name, fn) => {
  try {
    const r = fn();
    R.push({ name, pass: r === undefined ? true : !!r.pass, info: r === undefined ? '' : (r.info || '') });
  } catch (e) {
    R.push({ name, pass: false, info: 'EXCEPTION: ' + e.message });
  }
};
const near = (a, b, tol = 0.01) => Math.abs(a - b) <= tol;
const D = (s) => Math.floor(Date.parse(`${s}T00:00:00Z`) / 1000);

/* ---------------------------------------------------------------- ahr999 */

test('ahr999/2018-12 底部 ≈ 0.27（抄底区）', () => {
  const v = ahr999(3237, 6318, D('2018-12-15'));
  return { pass: near(v, 0.27, 0.02), info: v.toFixed(3) };
});

test('ahr999/2021-04 顶部 ≈ 5.92（高估区）', () => {
  const v = ahr999(63110, 32514, D('2021-04-14'));
  return { pass: near(v, 5.92, 0.05), info: v.toFixed(3) };
});

test('ahr999/2022-11 FTX 底部 ≈ 0.26', () => {
  const v = ahr999(15787, 22336, D('2022-11-21'));
  return { pass: near(v, 0.26, 0.02), info: v.toFixed(3) };
});

test('ahr999/2024-01 ≈ 0.99（定投区）', () => {
  const v = ahr999(46628, 32771, D('2024-01-10'));
  return { pass: near(v, 0.99, 0.02), info: v.toFixed(3) };
});

test('ahr999/贴均线且等于拟合估值时 = 1', () => {
  // 取某天，把「价格」设成那天的拟合估值，且 ma200 也等于它 → 结果应为 1
  const t = D('2024-01-10');
  const days = Math.floor((t - D('2009-01-03')) / 86400);
  const growth = 10 ** (5.84 * Math.log10(days) - 17.01);
  const v = ahr999(growth, growth, t);
  return { pass: near(v, 1, 1e-9), info: `${v.toFixed(6)}（拟合估值 ${growth.toFixed(0)}）` };
});

test('ahr999/上市不足 200 天或数据非法返回 null', () => {
  const a = ahr999(100, 100, D('2009-03-01'));       // 才 57 天
  const b = ahr999(0, 100, D('2024-01-01'));
  const c = ahr999(100, 0, D('2024-01-01'));
  return { pass: a === null && b === null && c === null, info: `${a} / ${b} / ${c}` };
});

test('ahr999/价格翻倍 → 指数翻 4 倍（两个价格项相乘）', () => {
  const base = ahr999(10000, 10000, D('2024-01-01'));
  const twice = ahr999(20000, 10000, D('2024-01-01'));
  return { pass: near(twice / base, 4, 1e-9), info: `${base.toFixed(3)} → ${twice.toFixed(3)}` };
});

/* ---------------------------------------------------------------- 分档 */

test('ahr999 分档：<0.45 抄底 / 0.45~1.2 定投 / >1.2 高估', () => {
  const a = ahrZone(0.44).label;
  const b = ahrZone(0.45).label;
  const c = ahrZone(1.2).label;
  const d = ahrZone(1.21).label;
  return {
    pass: a === '抄底区' && b === '定投区' && c === '定投区' && d === '高估区',
    info: `${a} / ${b} / ${c} / ${d}`,
  };
});

test('恐惧贪婪分档：25/45/56/76 是边界（24 仍属极度恐惧）', () => {
  const got = [24, 25, 44, 45, 55, 56, 75, 76].map((v) => fngZone(v).label);
  return {
    pass: got[0] === '极度恐惧' && got[1] === '恐惧' && got[4] === '中性'
      && got[5] === '贪婪' && got[7] === '极度贪婪',
    info: got.join(' / '),
  };
});

test('VIX 分档：15/20/28/40', () => {
  const got = [10, 15, 20, 28, 40].map((v) => vixZone(v).label);
  return {
    pass: got[0] === '平静' && got[1] === '正常' && got[2] === '紧张'
      && got[3] === '恐慌' && got[4] === '极度恐慌',
    info: got.join(' / '),
  };
});

/* -------------------------------------------------------------- 副图指标 */

test('指标/三个环境指标都在副图分组，标签为 VIX / 恐惧贪婪 / ahr999', () => {
  const want = [['VIX', 'VIX'], ['FNG', '恐惧贪婪'], ['AHR999', 'ahr999']];
  const bad = want.filter(([k, l]) => !INDICATORS[k] || INDICATORS[k].pane !== 'sub' || INDICATORS[k].label({}) !== l);
  return { pass: bad.length === 0, info: bad.length ? `不符合：${bad.map((x) => x[0]).join(',')}` : '3/3' };
});

test('指标/有序列时对齐到 K 线（周末/停牌沿用前值）', () => {
  // 缓存是整包存的，残缺包会被 readSeriesCache 拒收，所以三条都要给
  putSeries({
    vix: [[D('2026-10-21'), 18], [D('2026-10-23'), 22]],
    fng: [[D('2026-10-21'), 50]],
    ahr: [[D('2026-10-21'), 0.5]],
    updated: '2026-10-23',
    errors: [],
  });
  const bars = [
    { t: D('2026-10-20') }, { t: D('2026-10-22') }, { t: D('2026-10-23') }, { t: D('2026-10-26') },
  ];
  const vals = INDICATORS.VIX.compute(bars, {})[0].values;
  return {
    pass: vals[0] === null && vals[1] === 18 && vals[2] === 22 && vals[3] === 22,
    info: JSON.stringify(vals),
  };
});

test('缓存/缺序列的缓存不算命中（Yahoo 挂掉时缓存过空数组，不能挡住重试）', () => {
  store[SERIES_KEY] = JSON.stringify({
    at: Date.now(),
    data: { vix: [], fng: [[1, 50]], ahr: [], updated: '' },
  });
  _resetLiveSeries();
  const got = liveSeries();
  store[SERIES_KEY] = JSON.stringify({
    at: Date.now(),
    data: { vix: [[1, 18]], fng: [[1, 50]], ahr: [[1, 0.5]], updated: '2026-01-01' },
  });
  _resetLiveSeries();
  const ok = liveSeries();
  return {
    pass: got === null && ok && ok.ahr.length === 1,
    info: `残缺→${got === null ? 'null' : 'hit'}，完整→${ok ? 'hit' : 'null'}`,
  };
});

test('指标/没数据时给一条空线，不报错', () => {
  store[SERIES_KEY] = null;
  delete store[SERIES_KEY];
  _resetLiveSeries();
  const bars = [{ t: D('2026-10-20') }, { t: D('2026-10-21') }];
  const s = INDICATORS.AHR999.compute(bars, {});
  return {
    pass: s.length === 1 && s[0].label === '等待数据' && s[0].values.every((v) => v === null),
    info: `${s[0].label} · ${s[0].values.length} 个空值`,
  };
});

test('恐惧贪婪配色/按官方：50 复现 #dfce60、70 复现 #9bbe44', () => {
  const toRgb = (css) => {
    const m = /hsl\((\d+), (\d+)%, (\d+)%\)/.exec(css);
    if (!m) return null;
    const h = +m[1]; const s = +m[2] / 100; const l = +m[3] / 100;
    const k = (n) => (n + h / 30) % 12;
    const a = s * Math.min(l, 1 - l);
    const f = (n) => l - a * Math.max(-1, Math.min(k(n) - 3, Math.min(9 - k(n), 1)));
    return [f(0), f(8), f(4)].map((x) => Math.round(x * 255));
  };
  const near = (rgb, target, tol = 6) => rgb.every((v, i) => Math.abs(v - target[i]) <= tol);
  const at50 = toRgb(fngColor(50));
  const at70 = toRgb(fngColor(70));
  return {
    pass: !!at50 && !!at70 && near(at50, [223, 206, 96]) && near(at70, [155, 190, 68]),
    info: `50→rgb(${at50})（官方 223,206,96）  70→rgb(${at70}）（官方 155,190,68）`,
  };
});

test('恐惧贪婪配色/恐惧偏红、贪婪偏绿（和官网一致，不是红热绿冷）', () => {
  const rgb = (v) => {
    const m = /hsl\((\d+)/.exec(fngColor(v));
    return +m[1];
  };
  const fear = rgb(10);
  const greed = rgb(90);
  return { pass: fear < 20 && greed > 90, info: `10 → 色相 ${fear}°（偏红）  90 → 色相 ${greed}°（偏绿）` };
});

const pass = R.filter((x) => x.pass).length;
const failed = R.filter((x) => !x.pass);
for (const f of failed) console.log(`FAIL ${f.name} | ${f.info}`);
for (const x of R) if (x.pass) console.log(`ok   ${x.name} | ${x.info}`);
console.log(`\ntotal ${R.length} pass ${pass} fail ${failed.length}`);
process.exit(failed.length ? 1 : 0);
