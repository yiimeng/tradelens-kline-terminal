/* 经济数据作为「独立标的」画在主图上的单测。
 *
 * 两种对齐口径（互不冲突，各自用在不同的地方）：
 *   · macroCandles  —— 每期一根蜡烛，开=上期值、收=本期值（主图 K 线用这个）
 *   · mapMacroToBars —— 期次值阶梯保持到下一期（历史对齐参考，不能前向填 0）
 * 宏观不再是挂在别人行情图上的副图指标，所以这里也锁住「指标菜单里没有 MACRO」。
 *
 * 跑法：node test/unit-macro-chart.mjs
 */
import { mapMacroToBars, parseMacroRows, indicatorByKey, macroCandles } from '../src/js/macro.js';
import { INDICATORS, INDICATOR_ORDER } from '../src/js/indicators.js';

const R = [];
const test = (name, fn) => {
  try {
    const r = fn();
    R.push({ name, pass: r === undefined ? true : !!r.pass, info: r === undefined ? '' : (r.info || '') });
  } catch (e) {
    R.push({ name, pass: false, info: 'EXCEPTION: ' + e.message });
  }
};

const DAY = 86400;
const T0 = Date.UTC(2026, 0, 1) / 1000;
/** 造 n 根日线 */
const bars = (n, step = DAY) => Array.from({ length: n }, (_, i) => ({ t: T0 + i * step, o: 1, h: 1, l: 1, c: 1, v: 1 }));
/** 造期次：t 为生效时间 */
const pts = (...list) => list.map(([t, value]) => ({ t, value, period: String(t) }));

test('期次之前没有值（不能前向填充成 0）', () => {
  const b = bars(10);
  const v = mapMacroToBars(pts([T0 + 5 * DAY, 3.2]), b);
  return {
    pass: v.slice(0, 5).every((x) => x === null) && v[5] === 3.2 && v[9] === 3.2,
    info: `前5根=${JSON.stringify(v.slice(0, 5))} 之后=${v[5]}…${v[9]}`,
  };
});

test('阶梯：每个期次生效到下一期次，跳变发生在期次当根', () => {
  const b = bars(10);
  const v = mapMacroToBars(pts([T0 + 2 * DAY, 1.0], [T0 + 6 * DAY, 2.0]), b);
  const want = [null, null, 1, 1, 1, 1, 2, 2, 2, 2];
  return { pass: JSON.stringify(v) === JSON.stringify(want), info: JSON.stringify(v) };
});

test('值为 null 的期次（未公布）不能把线打断', () => {
  const b = bars(6);
  const v = mapMacroToBars(pts([T0, 5], [T0 + 3 * DAY, null]), b);
  return { pass: JSON.stringify(v) === JSON.stringify([5, 5, 5, 5, 5, 5]), info: JSON.stringify(v) };
});

test('空输入不抛异常，全为 null', () => {
  const b = bars(4);
  const a = mapMacroToBars([], b);
  const c = mapMacroToBars(null, b);
  const d = mapMacroToBars(pts([T0, 1]), []);
  return {
    pass: a.every((x) => x === null) && c.every((x) => x === null) && d.length === 0,
    info: `${a.length}/${c.length}/${d.length}`,
  };
});

test('真实报文：中国 CPI 三期 → 日线阶梯（期次里的月份 1 号生效）', () => {
  const rows = [
    { REPORT_DATE: '2026-10-01 00:00:00', TIME: '2026年10月份', NATIONAL_SAME: 1.1 },
    { REPORT_DATE: '2026-09-01 00:00:00', TIME: '2026年09月份', NATIONAL_SAME: 0.9 },
    { REPORT_DATE: '2026-08-01 00:00:00', TIME: '2026年08月份', NATIONAL_SAME: 0.8 },
  ];
  const parsed = parseMacroRows(indicatorByKey('cn_cpi'), rows);
  const b = bars(320);                      // 2026-01-01 起 320 天 → 覆盖到 11 月中
  const v = mapMacroToBars(parsed.points, b);
  // 8 月 1 日之前应为 null；8/1~8/31 = 0.8；9/1~9/30 = 0.9；10/1 之后 = 1.1
  const idx = (m, d) => Math.round((Date.UTC(2026, m - 1, d) / 1000 - T0) / DAY);
  const ok = v[idx(7, 31)] === null && v[idx(8, 15)] === 0.8
    && v[idx(9, 15)] === 0.9 && v[idx(10, 15)] === 1.1;
  return { pass: ok, info: `7/31=${v[idx(7, 31)]} 8/15=${v[idx(8, 15)]} 9/15=${v[idx(9, 15)]} 10/15=${v[idx(10, 15)]}` };
});

test('宏观是独立标的，不再是指标菜单里的一项', () => {
  return {
    pass: !INDICATORS.MACRO && !INDICATOR_ORDER.includes('MACRO'),
    info: `目录 ${INDICATOR_ORDER.length} 项，MACRO=${String(Boolean(INDICATORS.MACRO))}`,
  };
});

test('蜡烛序列能直接喂给主图：字段齐全、时间递增、高低包住开收', () => {
  const b = macroCandles([
    { t: T0, value: 1.0, period: 'p1' },
    { t: T0 + 30 * DAY, value: 1.4, period: 'p2' },
    { t: T0 + 60 * DAY, value: 1.1, period: 'p3' },
  ]);
  const ok = b.every((x) => Number.isFinite(x.t) && Number.isFinite(x.o)
    && Number.isFinite(x.h) && Number.isFinite(x.l) && Number.isFinite(x.c)
    && x.v === 0 && x.period
    && x.h >= Math.max(x.o, x.c) && x.l <= Math.min(x.o, x.c))
    && b.every((x, i) => i === 0 || x.t > b[i - 1].t);
  return { pass: ok, info: `${b.length} 根 · ${b.map((x) => x.period).join(',')}` };
});

test('阶梯与蜡烛同源：期次生效点的值就是该根蜡烛的收盘', () => {
  const points = pts([T0, 1.0], [T0 + 5 * DAY, 1.4], [T0 + 10 * DAY, 1.1]);
  const b = bars(12);
  const step = mapMacroToBars(points, b);
  const candles = macroCandles(points);
  const ok = candles.every((k, i) => {
    const idx = b.findIndex((x) => x.t === k.t);
    return idx >= 0 && step[idx] === k.c;
  });
  return { pass: ok, info: candles.map((k) => `${k.period}=${k.c}`).join(' ') };
});

test('K 线口径：开=上期、收=本期，高低=两端，首期是十字星', () => {
  const pts = [
    { t: T0, value: 1.0, period: 'p1' },
    { t: T0 + 30 * DAY, value: 1.4, period: 'p2' },
    { t: T0 + 60 * DAY, value: 1.1, period: 'p3' },
  ];
  const b = macroCandles(pts);
  return {
    pass: b.length === 3
      && b[0].o === 1.0 && b[0].c === 1.0 && b[0].h === 1.0 && b[0].l === 1.0
      && b[1].o === 1.0 && b[1].c === 1.4 && b[1].h === 1.4 && b[1].l === 1.0
      && b[2].o === 1.4 && b[2].c === 1.1 && b[2].h === 1.4 && b[2].l === 1.1
      && b[2].period === 'p3',
    info: b.map((x) => x.o + '→' + x.c + '[' + x.l + ',' + x.h + ']').join(' '),
  };
});

test('K 线口径：未公布的期次不出蜡烛，也不打断上一期', () => {
  const b = macroCandles([
    { t: T0, value: 2, period: 'a' },
    { t: T0 + 30 * DAY, value: null, period: 'b' },
    { t: T0 + 60 * DAY, value: 3, period: 'c' },
  ]);
  return {
    pass: b.length === 2 && b[1].o === 2 && b[1].c === 3,
    info: b.map((x) => x.o + '→' + x.c).join(' '),
  };
});

test('K 线口径：空输入 / 坏数据不抛异常', () => {
  const a = macroCandles([]);
  const c = macroCandles(null);
  const d = macroCandles([{ t: NaN, value: 1 }, { t: T0, value: 'x' }]);
  return { pass: a.length === 0 && c.length === 0 && d.length === 0, info: a.length + "/" + c.length + "/" + d.length };
});

const pass = R.filter((x) => x.pass).length;
const failed = R.filter((x) => !x.pass);
for (const f of failed) console.log(`FAIL ${f.name} | ${f.info}`);
for (const x of R) if (x.pass) console.log(`ok   ${x.name} | ${x.info}`);
console.log(`\ntotal ${R.length} pass ${pass} fail ${failed.length}`);
process.exit(failed.length ? 1 : 0);
