/* 雅虎财经适配层单测（不联网）
 *
 * 覆盖：符号 → 雅虎 ticker 映射、周期映射与硬窗口、响应解析（null/脏数据/日线落桶）、
 * 往前翻页、1m 只保留 30 天的提前退出、429 的如实上报、chart.error 透传。
 *
 * 跑法：node test/unit-yahoo.mjs
 */
import {
  yahooTickerOf, yahooTzOf, dayStampOf, parseYahooChart, yahooBars,
  yahooWindowSec, YAHOO_INTERVALS, YAHOO_MAX_DAYS,
  __setYahooTransport, __resetYahooHost,
} from '../src/js/yahoo.js';

const R = [];
const ok = (name, pass, info = '') => R.push({ name, pass: !!pass, info });
const throws = (fn, re) => {
  try { fn(); return false; } catch (e) { return re ? re.test(String(e.message)) : true; }
};

/* ------------------------------------------------------------ 符号映射 */

ok('美股：AAPL.US → AAPL', yahooTickerOf('AAPL.US') === 'AAPL');
ok('美股：BRK.B.US → BRK-B（雅虎用连字符）', yahooTickerOf('BRK.B.US') === 'BRK-B');
ok('A股：600519.SH → 600519.SS', yahooTickerOf('600519.SH') === '600519.SS');
ok('A股：000001.SZ 原样', yahooTickerOf('000001.SZ') === '000001.SZ');
ok('港股：00700.HK → 0700.HK（4 位）', yahooTickerOf('00700.HK') === '0700.HK');
ok('港股：09988.HK → 9988.HK', yahooTickerOf('09988.HK') === '9988.HK');
ok('港股：700.HK 补零到 4 位', yahooTickerOf('700.HK') === '0700.HK');
ok('上指：000001.SH → 000001.SS', yahooTickerOf('000001.SH') === '000001.SS');
ok('指数：SPX.IDX → ^GSPC', yahooTickerOf('SPX.IDX') === '^GSPC');
ok('指数：NDX.IDX → ^NDX（不是 ^IXIC）', yahooTickerOf('NDX.IDX') === '^NDX');
ok('指数：DJIA.IDX → ^DJI', yahooTickerOf('DJIA.IDX') === '^DJI');
ok('指数：未登记的代码按 ^CODE 兜底', yahooTickerOf('KS11.IDX') === '^KS11');
ok('外汇：EURUSD.FX → EURUSD=X', yahooTickerOf('EURUSD.FX') === 'EURUSD=X');
ok('外汇：USDJPY.FX → JPY=X（美元直盘去掉前缀）', yahooTickerOf('USDJPY.FX') === 'JPY=X');
ok('外汇：USDCNH.FX → CNH=X', yahooTickerOf('USDCNH.FX') === 'CNH=X');
ok('北交所：明确报错而不是静默给错代码', throws(() => yahooTickerOf('830799.BJ'), /北交所/));
ok('无后缀：提示要带后缀', throws(() => yahooTickerOf('AAPL'), /后缀/));

ok('时区：美股按纽约、A股/港股按上海、外汇按 UTC',
  yahooTzOf('AAPL.US') === 'America/New_York' && yahooTzOf('00700.HK') === 'Asia/Shanghai'
  && yahooTzOf('EURUSD.FX') === 'UTC' && yahooTzOf('SPX.IDX') === 'America/New_York'
  && yahooTzOf('N225.IDX') === 'Asia/Tokyo');

/* ------------------------------------------------------------ 日线落桶 */

ok('日线落桶：美股 14:30 UTC 归到「北京 00:00」当天（与 emTime 一致）', (() => {
  const t = Date.UTC(2026, 11, 1, 14, 30) / 1000;   // 2026-12-01 14:30 UTC = 纽约 09:30
  const got = dayStampOf(t, 'America/New_York');
  return got === Date.UTC(2026, 11, 1) / 1000 - 8 * 3600;
})());

ok('日线落桶：美股收盘 21:00 UTC（北京次日）仍算前一个交易日', (() => {
  const t = Date.UTC(2026, 11, 2, 1, 0) / 1000;    // 2026-12-02 01:00 UTC = 纽约 12-01 20:00
  const got = dayStampOf(t, 'America/New_York');
  return got === Date.UTC(2026, 11, 1) / 1000 - 8 * 3600;
})());

/* ------------------------------------------------------------ 响应解析 */

const fixture = {
  chart: {
    result: [{
      meta: { symbol: 'AAPL', gmtoffset: -18000 },
      timestamp: [1796000000, 1796086400, 1796172800, 1796172800, 1796259200],
      indicators: {
        quote: [{
          open: [100, 101, null, 103, 104],
          high: [101, 102, null, 104, 105],
          low: [99, 100, null, 102, 103],
          close: [100.5, null, 103.5, 103.5, 104.5],
          volume: [1000, null, 0, 0, 2000],
        }],
      },
    }],
    error: null,
  },
};

{
  const bars = parseYahooChart(fixture, 'AAPL.US', '1d');
  ok('解析：close 为 null 的整根丢掉（不是补 0）', bars.length === 3, `bars=${bars.length}`);
  ok('解析：同一时间戳去重（盘前那根被后到的覆盖）',
    new Set(bars.map((b) => b.t)).size === bars.length);
  ok('解析：升序', bars.every((b, i) => i === 0 || b.t > bars[i - 1].t));
  ok('解析：量缺失按 0', bars.every((b) => Number.isFinite(b.v) && b.v >= 0));
  ok('解析：开高低缺失时回落收盘价', bars.every((b) => b.o > 0 && b.h > 0 && b.l > 0));
  ok('解析：日线时间是北京 00:00 整（%86400 对齐）',
    bars.every((b) => (b.t + 8 * 3600) % 86400 === 0));
  ok('解析：intraday 不做落桶（原样保留秒级时间戳）', (() => {
    const b = parseYahooChart(fixture, 'AAPL.US', '5m');
    return b.length === 3 && (b[0].t + 8 * 3600) % 86400 !== 0;
  })());
  ok('解析：脏数据（0 / 负价）整根丢掉', (() => {
    const dirty = JSON.parse(JSON.stringify(fixture));
    dirty.chart.result[0].indicators.quote[0].close = [0, 100, -5, 103.5, 104.5];
    // 0 与 -5 各丢一根；idx2/idx3 是同一时间戳，只剩后到的 103.5 → 3 根
    return parseYahooChart(dirty, 'AAPL.US', '1d').length === 3;
  })());
}

ok('解析：chart.error 透出雅虎原文', throws(() => parseYahooChart(
  { chart: { result: null, error: { code: 'Not Found', description: 'No data found, symbol may be delisted' } } },
  'XX.US', '1d',
), /No data found/));
ok('解析：空 result 报错', throws(() => parseYahooChart({ chart: { result: [] } }, 'AAPL.US', '1d'), /空结果/));

/* ------------------------------------------------------------ 窗口硬限制 */

ok('窗口：1m 单次不超过 7 天', yahooWindowSec('1m', 1000) <= 7 * 86400);
ok('窗口：30m 单次不超过 60 天', yahooWindowSec('30m', 3000) <= 60 * 86400);
ok('窗口：1h 单次不超过 730 天', yahooWindowSec('1h', 2500) <= 730 * 86400);
ok('窗口：日线按根数折算（2000 根 ≈ 340 天 × 1.7 缓冲）',
  yahooWindowSec('1d', 2000) === Math.ceil(2000 * 86400 * 1.7));
ok('周期表：雅虎不支持 4h/3m，别假装支持', !YAHOO_INTERVALS.includes('4h') && !YAHOO_INTERVALS.includes('3m'));

/* ------------------------------------------------------------ 翻页与请求 */

const STEP = { '1m': 60, '5m': 300, '30m': 1800, '1h': 3600, '1d': 86400 };
const IV_MAP = { '1m': '1m', '5m': '5m', '30m': '30m', '1h': '60m', '1d': '1d' };
const urls = [];

/** 假雅虎：按 period1/period2 生成等比 K 线，close 单调递增便于断言顺序 */
function fakeChart(url) {
  urls.push(url);
  const u = new URL(url);
  const iv = u.searchParams.get('interval');
  const p1 = Number(u.searchParams.get('period1'));
  const p2 = Number(u.searchParams.get('period2'));
  const tf = Object.keys(IV_MAP).find((k) => IV_MAP[k] === iv);
  const step = STEP[tf];
  const ts = [];
  const close = [];
  for (let t = p1; t < p2; t += step) {
    ts.push(t);
    close.push(100 + ts.length / 1000);
  }
  return {
    chart: {
      result: [{
        timestamp: ts,
        indicators: { quote: [{ open: close, high: close, low: close, close, volume: close.map(() => 1) }] },
      }],
      error: null,
    },
  };
}

__resetYahooHost();
urls.length = 0;
__setYahooTransport(fakeChart);

{
  const bars = await yahooBars('AAPL.US', '1h', 200, null);
  ok('翻页：要 200 根就交 200 根', bars.length === 200, `bars=${bars.length}`);
  ok('周期映射：1h 走雅虎的 60m', urls.every((u) => /[?&]interval=60m/.test(u)));
  ok('请求参数：带 period1/period2 且 includePrePost=false',
    urls.every((u) => /period1=\d+/.test(u) && /period2=\d+/.test(u) && /includePrePost=false/.test(u)));
  ok('翻页：结果升序且不重复',
    bars.every((b, i) => i === 0 || b.t > bars[i - 1].t));
  ok('翻页：endTime 之外的数据不会混进来', bars[bars.length - 1].t <= Math.floor(Date.now() / 1000));
}

{
  urls.length = 0;
  const end = 1767225600;   // 固定游标：2026-01-01 00:00 UTC
  const bars = await yahooBars('AAPL.US', '1d', 50, end);
  ok('游标：以 endTime 为最后一根往前取', bars.length === 50 && bars[bars.length - 1].t <= end);
  ok('游标：日线一天一根、时间落在北京 00:00', bars.every((b) => (b.t + 8 * 3600) % 86400 === 0));
}

{
  urls.length = 0;
  const old = Math.floor(Date.now() / 1000) - 40 * 86400;
  const bars = await yahooBars('AAPL.US', '1m', 100, old);
  ok('1m 保留期：30 天以前的区间直接返回空，不发请求', bars.length === 0 && urls.length === 0,
    `calls=${urls.length}`);
}

/* 只有当日快照的标的（创业板指 399006.SZ、科创50 000688.SS、CNH=X）：
 * Yahoo 任何参数都只回 1 根。必须报错让上层降级，不能画成一根撑满 y 轴的巨柱。 */
{
  __resetYahooHost();
  __setYahooTransport(() => ({
    chart: {
      result: [{
        timestamp: [1796000000],
        indicators: { quote: [{ open: [2400], high: [2410], low: [2390], close: [2405], volume: [1] }] },
      }],
      error: null,
    },
  }));
  let msg = '';
  try { await yahooBars('399006.SZ', '1d', 300, null); } catch (e) { msg = e.message; }
  ok('日线只回 1 根 → 抛错（该源没有它的历史）', /只有 1 根/.test(msg), msg || '(没抛错)');
  const h = await yahooBars('AAPL.US', '1h', 300, null);
  ok('分钟线只回 1 根 → 不抛（保留期内的正常情况）', h.length === 1, `${h.length} 根`);
}

/* ------------------------------------------------------------ 错误上报 */

{
  __resetYahooHost();
  let calls = 0;
  __setYahooTransport(() => { calls += 1; throw new Error('HTTP 429 https://query1.finance.yahoo.com/x'); });
  let msg = '';
  try { await yahooBars('AAPL.US', '1d', 10, null); } catch (e) { msg = e.message; }
  ok('429：如实报限流，且不无谓地反复重试', /429|限流/.test(msg) && calls <= 2, `calls=${calls} msg=${msg.slice(0, 40)}`);
}

{
  // 第一个域名失败、第二个成功 → 要能自动切换
  __resetYahooHost();
  let n = 0;
  __setYahooTransport((url) => {
    n += 1;
    if (/query1\./.test(url)) throw new Error('HTTP 0 query1');
    return fakeChart(url);
  });
  const bars = await yahooBars('AAPL.US', '1d', 5, null);
  ok('域名回退：query1 失败自动走 query2', bars.length === 5 && n >= 2, `calls=${n}`);
}

ok('合法周期都在图表的周期表里',
  YAHOO_INTERVALS.every((x) => ['1m', '5m', '15m', '30m', '1h', '1d', '1w', '1M'].includes(x))
  && Object.keys(YAHOO_MAX_DAYS).length === YAHOO_INTERVALS.length);

/* ---------------------------------------------------------------- 汇总 */

const fail = R.filter((x) => !x.pass);
for (const x of R) {
  if (!x.pass) console.log(`FAIL ${x.name}${x.info ? ` | ${x.info}` : ''}`);
}
console.log(`total ${R.length} pass ${R.length - fail.length} fail ${fail.length}`);
process.exit(fail.length ? 1 : 0);
