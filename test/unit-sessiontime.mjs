/* 未来时间坐标的交易时段口径（纯 Node）
 *
 * 背景（2026-11-10 用户）：股票的下一根 K 线要落在收盘后的开盘时刻，周末要跳过；
 * 未来坐标至少覆盖当前 K 线之后 200 根，但渲染按页面宽度。
 *
 * 跑法：node test/unit-sessiontime.mjs
 */
import { nextSessionTime, sessionExchangeOf } from '../src/js/feed.js';
import { Chart } from '../src/js/chart.js';

const R = [];
const test = (name, fn) => R.push({ name, fn });
const U = (y, m, d, h = 0, mi = 0) => Math.floor(Date.UTC(y, m - 1, d, h, mi) / 1000);
const iso = (t) => new Date(t * 1000).toISOString().replace('T', ' ').slice(0, 16) + 'Z';

/** 北京日期桶（项目日线 t = 北京 00:00 = UTC 前一日 16:00）的星期：0=日 6=六 */
const bjWeekday = (t) => new Date((t + 8 * 3600) * 1000).getUTCDay();

function chartStub(symbol, interval, lastT, n = 400) {
  const c = Object.create(Chart.prototype);
  c.symbol = symbol;
  c.interval = interval;
  c.plotW = 1196;
  c.bars = Array.from({ length: n }, (_, i) => ({ t: lastT - (n - 1 - i) * 86400, o: 1, h: 1, l: 1, c: 1, v: 1 }));
  return c;
}

test('标的时段映射：加密无时段，股票/指数/外汇都能识别', () => {
  const want = {
    BTCUSDT: null, '600519.SH': 'SSE', '000001.SZ': 'SZSE', '00700.HK': 'HKEX',
    'AAPL.US': 'US', '000001.SH': 'SSE', 'EURUSD.FX': 'FOREX',
  };
  const bad = Object.entries(want).filter(([s, ex]) => sessionExchangeOf(s) !== ex);
  return { pass: bad.length === 0, info: bad.length ? JSON.stringify(bad) : `${Object.keys(want).length} 个标的全部匹配` };
});

test('连续市场：固定步长；1M / 1Q 按日历月推进', () => {
  const t = U(2026, 10, 15, 8);
  const h = nextSessionTime(t, '1h', 'BTCUSDT');
  const m = nextSessionTime(t, '1M', 'BTCUSDT');
  const q = nextSessionTime(t, '1Q', 'BTCUSDT');
  return {
    pass: h === t + 3600 && iso(m).startsWith('2026-11-15') && iso(q).startsWith('2027-01-15'),
    info: `1h=${iso(h)} · 1M=${iso(m)} · 1Q=${iso(q)}`,
  };
});

test('A股 5m：周五 14:55 收盘 → 下周一 09:30 开盘（跳过周末）', () => {
  const t = U(2026, 11, 13, 6, 55);           // 北京 11/13 周五 14:55
  const want = U(2026, 11, 16, 1, 30);        // 北京 11/16 周一 09:30
  const got = nextSessionTime(t, '5m', '600519.SH');
  return { pass: got === want, info: `${iso(got)}（期望 ${iso(want)}）` };
});

test('A股 5m：午休前 11:25 → 当日 13:00 开盘', () => {
  const t = U(2026, 11, 13, 3, 25);           // 北京 11:25
  const want = U(2026, 11, 13, 5, 0);         // 北京 13:00
  const got = nextSessionTime(t, '5m', '000001.SZ');
  return { pass: got === want, info: `${iso(got)}` };
});

test('A股 1d：周五 → 周一，不落在周末', () => {
  const t = U(2026, 11, 12, 16);              // 北京 11/13 周五 00:00 桶
  const got = nextSessionTime(t, '1d', '600519.SH');
  return {
    pass: got === U(2026, 11, 15, 16) && [0, 6].includes(bjWeekday(t)) === false
      && [0, 6].includes(bjWeekday(got)) === false,
    info: `${iso(got)} 星期${bjWeekday(got)}`,
  };
});

test('美股 30m：US 别名生效，周五 15:30 ET → 周一 09:30 ET', () => {
  const t = U(2026, 11, 13, 20, 30);          // 2026-11 为 EST(UTC-5) → 15:30 ET
  const want = U(2026, 11, 16, 14, 30);       // 周一 09:30 ET
  const got = nextSessionTime(t, '30m', 'AAPL.US');
  return { pass: got === want, info: `${iso(got)}（期望 ${iso(want)}）` };
});

test('外汇 5m：周五 23:55 北京 → 周一 00:00 北京（周末跳过）', () => {
  const t = U(2026, 11, 13, 15, 55);
  const want = U(2026, 11, 15, 16, 0);
  const got = nextSessionTime(t, '5m', 'EURUSD.FX');
  return { pass: got === want, info: `${iso(got)}` };
});

test('_futureTimes：至少 256 根，同一标的/周期/末根命中缓存', () => {
  const c = chartStub('600519.SH', '1d', U(2026, 11, 12, 16));
  const a = c._futureTimes();
  const b = c._futureTimes();
  return {
    pass: a.length >= 256 && a === b && a.every((v, i) => i === 0 || v > a[i - 1]),
    info: `${a.length} 根 · 首 ${iso(a[0])} · 末 ${iso(a[a.length - 1])}`,
  };
});

test('_futureTimes：A股 1d 的未来 256 根全部落在工作日', () => {
  const c = chartStub('600519.SH', '1d', U(2026, 11, 12, 16));
  const times = c._futureTimes();
  const weekend = times.filter((t) => [0, 6].includes(bjWeekday(t)));
  return { pass: weekend.length === 0, info: `周末命中 ${weekend.length} 根` };
});

test('_futureTimes：超过 256 根会按需扩展，且切标的后重算', () => {
  const c = chartStub('600519.SH', '1d', U(2026, 11, 12, 16));
  const grown = c._futureTimes(300);
  const t260 = c.futureTimeAt(c.bars.length + 259);
  c.symbol = 'BTCUSDT';
  const crypto = c._futureTimes();
  return {
    pass: grown.length >= 300 && Number.isFinite(t260) && t260 === grown[259]
      && crypto[0] !== grown[0],
    info: `扩展 ${grown.length} 根 · 第260根 ${iso(t260)} · 切标的后首根 ${iso(crypto[0])}`,
  };
});

test('futureTimeAt：历史索引返回 NaN，未来第 n 根取时间表 n-1', () => {
  const c = chartStub('BTCUSDT', '1h', U(2026, 11, 12, 16));
  const last = c.bars[c.bars.length - 1].t;
  return {
    pass: Number.isNaN(c.futureTimeAt(100)) && c.futureTimeAt(c.bars.length) === last + 3600
      && c.futureTimeAt(c.bars.length + 1) === last + 7200,
    info: `末根 ${iso(last)} → 下一根 ${iso(c.futureTimeAt(c.bars.length))}`,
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
