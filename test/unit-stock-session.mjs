/* 股票 / 指数的「最新数据」口径回归。
 *
 * 三条曾经同时出错、表现都是「除日线外拿不到最新数据」：
 *   ① 东财 kline 的 klt=1 已下线（rc=0 但 klines 恒空），1m 图上连一根都没有；
 *   ② 「最近 1000 根」按自然时间换算 → 1m 只有 16 小时、5m 只有 3.5 天，
 *      隔夜打开时整个窗口落在休市里，一根都取不到；
 *   ③ 用「距今超过 3 个周期」判落后 → 收盘后所有分钟周期都被标成「缓存」，
 *      看起来像永远没更新。
 *
 * 跑法：node test/unit-stock-session.mjs
 */
import {
  PROVIDERS, sessionsBetween, isStaleQuote, sessionExchangeOf, sessionDaySec,
  _parseThsPayload, _thsAgg15m, _applySplitEvents, isOffSessionBar,
} from '../src/js/feed.js';
import { _windowSecFor } from '../src/js/klcache.js';

const R = [];
const tests = [];
const test = (name, fn) => tests.push({ name, fn });

/* ------------------------------------------------------------- 假环境 */

const BJ = (y, m, d, hh = 0, mm = 0) => Math.floor(Date.UTC(y, m - 1, d, hh - 8, mm) / 1000);
// 2026-11-04 已过夏令时结束（11-01），美东 = UTC-5
const ET = (y, m, d, hh = 0, mm = 0) => Math.floor(Date.UTC(y, m - 1, d, hh + 5, mm) / 1000);
const bjStamp = (sec) => {
  const d = new Date((sec + 8 * 3600) * 1000);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}`;
};

let trendsRows = [];
const urls = [];
globalThis.window = {
  native: {
    apiGet: async (url) => {
      urls.push(url);
      if (url.includes('/trends2/get')) {
        return { ok: true, status: 200, body: JSON.stringify({ rc: 0, data: { trends: trendsRows } }) };
      }
      throw new Error('未预期的 URL ' + url);
    },
  },
};

/* --------------------------------------------------------------- 用例 */

test('时段/收盘到次日开盘 = 0（数据已是最新）', () => {
  const sec = sessionsBetween(BJ(2026, 11, 4, 15, 0), BJ(2026, 11, 5, 9, 0), 'SSE');
  return { pass: sec === 0, info: `${sec}s` };
});

test('时段/昨天收盘到今天 11:00 = 5400s（真的开过盘）', () => {
  const sec = sessionsBetween(BJ(2026, 11, 4, 15, 0), BJ(2026, 11, 5, 11, 0), 'SSE');
  return { pass: sec === 5400, info: `${sec}s` };
});

test('时段/午休不算开市', () => {
  const sec = sessionsBetween(BJ(2026, 11, 4, 11, 30), BJ(2026, 11, 4, 13, 0), 'SSE');
  return { pass: sec === 0, info: `${sec}s` };
});

test('时段/周五收盘到周一开盘 = 0（跨周末）', () => {
  const sec = sessionsBetween(BJ(2026, 10, 30, 15, 0), BJ(2026, 11, 2, 9, 30), 'SSE');
  return { pass: sec === 0, info: `${sec}s` };
});

test('时段/港股收盘 16:00 比 A股晚一小时', () => {
  const hk = sessionsBetween(BJ(2026, 11, 4, 15, 0), BJ(2026, 11, 4, 16, 0), 'HKEX');
  const a = sessionsBetween(BJ(2026, 11, 4, 15, 0), BJ(2026, 11, 4, 16, 0), 'SSE');
  return { pass: hk === 3600 && a === 0, info: `HK=${hk}s SSE=${a}s` };
});

test('时段/美股跨夜（ET 16:00 → 次日 09:30）= 0', () => {
  const sec = sessionsBetween(ET(2026, 11, 4, 16, 0), ET(2026, 11, 5, 9, 30), 'NASDAQ');
  return { pass: sec === 0, info: `${sec}s` };
});

test('时段/美股盘中 10:00-11:00 = 3600s', () => {
  const sec = sessionsBetween(ET(2026, 11, 4, 10, 0), ET(2026, 11, 4, 11, 0), 'NYSE');
  return { pass: sec === 3600, info: `${sec}s` };
});

test('时段/一天开市时长：A股 4h、港股 5.5h、美股 6.5h', () => {
  const v = [sessionDaySec('SSE'), sessionDaySec('HKEX'), sessionDaySec('NASDAQ')];
  return { pass: v[0] === 14400 && v[1] === 19800 && v[2] === 23400, info: v.join(' / ') };
});

test('休市判定/收盘后 5m 不该标缓存', () => {
  const stale = isStaleQuote('600519.SH', '5m', BJ(2026, 11, 4, 15, 0), BJ(2026, 11, 5, 9, 0));
  return { pass: stale === false, info: `stale=${stale}` };
});

test('休市判定/今天已开盘两小时还没数据 → 标缓存', () => {
  const stale = isStaleQuote('600519.SH', '5m', BJ(2026, 11, 4, 15, 0), BJ(2026, 11, 5, 11, 0));
  return { pass: stale === true, info: `stale=${stale}` };
});

test('休市判定/周六看周五收盘不是缓存', () => {
  const stale = isStaleQuote('600519.SH', '30m', BJ(2026, 11, 6, 15, 0), BJ(2026, 11, 7, 20, 0));
  return { pass: stale === false, info: `stale=${stale}` };
});

test('休市判定/日线周末照旧用 3 根口径', () => {
  const fri = BJ(2026, 11, 6, 0, 0);
  const ok = isStaleQuote('600519.SH', '1d', fri, BJ(2026, 11, 8, 0, 0));
  const bad = isStaleQuote('600519.SH', '1d', fri, BJ(2026, 11, 12, 0, 0));
  return { pass: ok === false && bad === true, info: `周末=${ok} 四天后=${bad}` };
});

test('休市判定/加密没有交易所时段，沿用原口径', () => {
  const t = Math.floor(Date.now() / 1000) - 600;   // 10 分钟前 = 2 根 5m
  const fresh = isStaleQuote('BTCUSDT', '5m', t, t + 600);
  const stale = isStaleQuote('BTCUSDT', '5m', t, t + 3600);
  return { pass: fresh === false && stale === true, info: `10分钟=${fresh} 1小时=${stale}` };
});

test('市场/指数按代码归到具体交易所时段', () => {
  const cases = [
    ['HSI.IDX', 'HKEX'], ['NDX.IDX', 'NASDAQ'], ['SPX.IDX', 'NYSE'],
    ['N225.IDX', 'TSE'], ['GDAXI.IDX', 'XETRA'], ['600519.SH', 'SSE'],
    ['399006.SZ', 'SZSE'], ['00700.HK', 'HKEX'], ['BTCUSDT', null],
  ];
  const bad = cases.filter(([s, want]) => sessionExchangeOf(s) !== want);
  return { pass: bad.length === 0, info: bad.length ? `错: ${bad.map((x) => x[0]).join(',')}` : `${cases.length} 项全对` };
});

test('窗口折算/1m 1000 根要跨 5 个交易日（不能只 16 小时）', () => {
  const w = _windowSecFor(1000, 60, { isStock: true }, '600519.SH');
  const days = w / 86400;
  return { pass: days >= 6 && days <= 11, info: `${days.toFixed(1)} 天` };
});

test('窗口折算/5m 1000 根要跨 20+ 个交易日', () => {
  const w = _windowSecFor(1000, 300, { isStock: true }, '600519.SH');
  const days = w / 86400;
  // 21 个交易日 → 约 30 个自然日（不是 21），再加两天缓冲
  return { pass: days >= 28 && days <= 36, info: `${days.toFixed(1)} 天` };
});

test('窗口折算/日线与加密不折算', () => {
  const d1 = _windowSecFor(1000, 86400, { isStock: true }, '600519.SH');
  const btc = _windowSecFor(1000, 60, { isStock: false }, 'BTCUSDT');
  return { pass: d1 === 1000 * 86400 && btc === 60000, info: `日线=${d1 / 86400}天 加密=${btc}s` };
});

test('1m/走 trends2：盘前的未来占位要滤掉', async () => {
  const now = Math.floor(Date.now() / 1000);
  trendsRows = [
    `${bjStamp(now - 120)},0.00,10.00,10.10,9.90,100,1000,10.00`,
    `${bjStamp(now - 60)},0.00,10.20,10.30,10.00,120,1200,10.10`,
    // 盘前占位：时间在未来，量 0
    `${bjStamp(now + 3600)},10.20,10.20,10.20,10.20,0,0,10.20`,
  ];
  urls.length = 0;
  const bars = await PROVIDERS.eastmoney.klines('600519.SH', '1m', 5);
  return {
    pass: bars.length === 2 && bars[1].t <= now && !urls.some((u) => u.includes('klt=1')),
    info: `${bars.length} 根 / 末根=${bars.length ? bjStamp(bars[bars.length - 1].t) : '-'} / trends2 请求 ${urls.filter((u) => u.includes('trends2')).length} 次`,
  };
});

test('1m/「开」字段恒为 0 → 用上一根收盘补', async () => {
  const now = Math.floor(Date.now() / 1000);
  trendsRows = [
    `${bjStamp(now - 180)},0.00,10.00,10.10,9.90,100,1000,10.00`,
    `${bjStamp(now - 120)},0.00,10.20,10.30,10.00,120,1200,10.10`,
    `${bjStamp(now - 60)},0.00,10.40,10.50,10.10,90,900,10.20`,
  ];
  urls.length = 0;
  const bars = await PROVIDERS.eastmoney.klines('600519.SH', '1m', 5);
  const ok = bars.length === 3
    && bars[0].o === bars[0].c          // 首根没有前收，用自身收盘兜底
    && bars[1].o === bars[0].c          // 之后每根的开价 = 上一根收盘
    && bars[2].o === bars[1].c;
  return { pass: ok, info: bars.map((b) => `o=${b.o}/c=${b.c}`).join(' ') };
});

test('1m/ndays 至少 2 天：盘前 ndays=1 只有一根未来占位', async () => {
  const now = Math.floor(Date.now() / 1000);
  trendsRows = [`${bjStamp(now + 3600)},0,10,10,10,0,0,10`];
  urls.length = 0;
  // 两次都空 → 交给腾讯兜底，而假网络里腾讯不可达 → 抛错（预期）
  let bars = [];
  try { bars = await PROVIDERS.eastmoney.klines('600519.SH', '1m', 5); } catch { /* 预期 */ }
  const nd = urls.map((u) => (/ndays=(\d+)/.exec(u) || [])[1]).filter(Boolean);
  return { pass: nd[0] === '2' && nd[1] === '5', info: `ndays=${nd.join(' → ') || '-'} bars=${bars.length}` };
});

/* --------------------------------------------- 同花顺（分钟线长历史）
 * 逆向出的私有格式：每根 4 个数 = [最低, 开-最低, 高-最低, 收-最低]，乘了 priceFactor。
 * 一旦解析错，拼到东财的历史上就是整段价格错位，所以单独锁死。
 */

test('同花顺/4 元组解码与实盘数据一致', () => {
  // 2026-11-05 11:30 600519：低 1439.01 开 1439.93 高 1445.66 收 1445.66（东财同根）
  const bars = _parseThsPayload({
    priceFactor: 100,
    start: '202611051130',
    dates: ['11051130'],
    price: ['143901', '92', '665', '665'],
    volumn: ['73200'],
  });
  const b = bars[0];
  return {
    pass: bars.length === 1 && b.l === 1439.01 && b.o === 1439.93 && b.h === 1445.66 && b.c === 1445.66 && b.v === 732,
    info: `o=${b.o} h=${b.h} l=${b.l} c=${b.c} v=${b.v}`,
  };
});

test('同花顺/成交量按「股→手」换算', () => {
  const bars = _parseThsPayload({
    priceFactor: 100, start: '202611051130', dates: ['11051130'],
    price: ['143901', '92', '665', '665'], volumn: ['82125'],
  });
  return { pass: bars[0].v === 821, info: `v=${bars[0].v}（东财同日 821 手）` };
});

test('同花顺/跨年时年份要自动进一（dates 只有 MMDDHHMM）', () => {
  const bars = _parseThsPayload({
    priceFactor: 100,
    start: '202512301030',                    // 2025-12-30 10:30
    dates: ['12301030', '12311030', '01021030'],
    price: ['1000', '10', '20', '15', '1010', '5', '15', '10', '1020', '8', '18', '12'],
    volumn: ['100', '200', '300'],
  });
  const years = bars.map((b) => new Date((b.t + 8 * 3600) * 1000).getUTCFullYear());
  return { pass: years.join(',') === '2025,2025,2026', info: years.join(',') };
});

/* 2026-12 的港股幽灵日事故：上游返回跨年数据但 start 只写了后一年，
 * 旧规则把 2025 的整段写成了 2026 —— 2025 的周五被搬到 2026 的同一天（周六），
 * 图上多出 19 套周末 K 线、价格轴被拉高一倍。sortYear 才是权威年度分段。 */
test('同花顺/跨年按 sortYear 分段，start 写错也不影响', () => {
  const bars = _parseThsPayload({
    priceFactor: 100,
    start: '202601021030',                 // 故意只写后一年（真实报文踩过）
    sortYear: [[2025, 2], [2026, 2]],
    dates: ['12301030', '12311030', '01021030', '01051030'],
    price: ['1000', '10', '20', '15', '1010', '5', '15', '10', '1020', '8', '18', '12', '1030', '4', '9', '6'],
    volumn: ['100', '200', '300', '400'],
  });
  const days = bars.map((b) => new Date((b.t + 8 * 3600) * 1000).toISOString().slice(0, 10));
  return {
    pass: days.join(',') === '2025-12-30,2025-12-31,2026-01-02,2026-01-05',
    info: days.join(','),
  };
});

test('同花顺/sortYear 长度对不上时退回旧规则（不能错位硬塞）', () => {
  const bars = _parseThsPayload({
    priceFactor: 100,
    start: '202512301030',
    sortYear: [[2025, 9]],                 // 根数不符 → 作废
    dates: ['12301030', '01021030'],
    price: ['1000', '10', '20', '15', '1020', '8', '18', '12'],
    volumn: ['100', '200'],
  });
  const years = bars.map((b) => new Date((b.t + 8 * 3600) * 1000).getUTCFullYear());
  return { pass: years.join(',') === '2025,2026', info: years.join(',') };
});

/* sortYear 缺失时还有一层兜底：start 是**首根**时间，首行月日比它大就说明数据
 * 从上一年开始 —— 不减一年就会重演「2025 的周五被写成 2026 的周六」。 */
test('同花顺/无 sortYear 时按「首行早于 start」回退一年', () => {
  const bars = _parseThsPayload({
    priceFactor: 100,
    start: '202601291030',                  // 只写了后一年
    dates: ['06231030', '06241030', '01291030'],
    price: ['1000', '10', '20', '15', '1010', '5', '15', '10', '1020', '8', '18', '12'],
    volumn: ['100', '200', '300'],
  });
  const days = bars.map((b) => new Date((b.t + 8 * 3600) * 1000).toISOString().slice(0, 10));
  return {
    pass: days.join(',') === '2025-06-23,2025-06-24,2026-01-29',
    info: days.join(','),
  };
});

/* 非交易时段的分钟线一律判脏：周末幽灵日、午休、盘外。
 * 日线及以上、外汇、加密不判（口径不同，判了会误杀）。 */
test('非交易时段判定：周末/盘外为脏，日线与外汇/加密放过', () => {
  const hkSat = BJ(2026, 9, 26, 10, 30);      // 周六
  const hkFri = BJ(2026, 9, 25, 10, 30);
  const hkClose = BJ(2026, 9, 25, 16, 10);    // 港股 16:10（同花顺收盘）
  const usSat = Math.floor(Date.UTC(2026, 8, 26, 14, 30) / 1000);
  const usFri = Math.floor(Date.UTC(2026, 8, 25, 14, 30) / 1000);
  const cases = [
    ['00700.HK', '1h', hkSat, true],
    ['00700.HK', '1h', hkFri, false],
    ['00700.HK', '1h', hkClose, false],       // 收盘时点差异要容忍
    ['AAPL.US', '1h', usSat, true],
    ['AAPL.US', '1h', usFri, false],
    ['600519.SH', '1h', BJ(2026, 9, 26, 10, 0), true],
    ['BTCUSDT', '1h', usSat, false],          // 加密周末照常
    ['00700.HK', '1d', hkSat, false],         // 日线落桶口径不同，不判
    ['EURUSD.FX', '1h', Math.floor(Date.UTC(2026, 8, 26, 2, 0) / 1000), false],
  ];
  const bad = cases.filter(([s, iv, t, want]) => isOffSessionBar(s, iv, t) !== want);
  return {
    pass: bad.length === 0,
    info: bad.length ? `不符：${bad.map((x) => x.join(':')).join(' / ')}` : `${cases.length} 例全对`,
  };
});

test('同花顺/15m 由 5m 合成：时间取区间结束点', () => {
  const t = (hh, mm) => Math.floor(Date.UTC(2026, 10, 5, hh - 8, mm) / 1000);
  const five = [
    { t: t(9, 35), o: 10, h: 11, l: 9.5, c: 10.5, v: 1 },
    { t: t(9, 40), o: 10.5, h: 12, l: 10.2, c: 11.5, v: 2 },
    { t: t(9, 45), o: 11.5, h: 11.8, l: 11, c: 11.2, v: 3 },
    { t: t(9, 50), o: 11.2, h: 11.4, l: 11.1, c: 11.3, v: 4 },
  ];
  const out = _thsAgg15m(five);
  const b = out[0];
  const ok = out.length === 2
    && b.t === t(9, 45)
    && b.o === 10 && b.h === 12 && b.l === 9.5 && b.c === 11.2 && b.v === 6;
  return {
    pass: ok,
    info: `${out.length} 根，首根 ${b && new Date((b.t + 8 * 3600) * 1000).toISOString().slice(11, 16)} o=${b && b.o} h=${b && b.h} l=${b && b.l} c=${b && b.c} v=${b && b.v}`,
  };
});

test('同花顺/格式异常时返回空数组（不能抛，否则整条取数链断）', () => {
  const cases = [null, {}, { dates: ['11051130'], price: [] }, { dates: [], price: [] }];
  const bad = cases.filter((c) => {
    try { return _parseThsPayload(c).length !== 0; } catch { return true; }
  });
  return { pass: bad.length === 0, info: `${cases.length} 种异常输入全部返回空` };
});

/* ------------------------------------------- 周/月线复权（东财 fqt=1 早期为负）
 * 东财的 fqt=1 对早期数据按减法处理，AAPL 月线 507 根里 314 根 ≤ 0，
 * 负价画不出来 → 用户看到「2000 年之前没有 K 线」。修复方式是拿 fqt=0 的原始价，
 * 再用日线扫出的拆股事件做前复权。这里锁死「拆股之前除以 N、之后不动」。
 */

test('复权/拆股之前的价格除以 N，之后保持原值', () => {
  const day = (d) => Math.floor(Date.UTC(2026, 0, d) / 1000);
  const bars = [
    { t: day(1), o: 100, h: 110, l: 90, c: 105 },
    { t: day(2), o: 50, h: 55, l: 45, c: 52 },
    { t: day(3), o: 51, h: 53, l: 50, c: 51 },
  ];
  // 第 2 天 2:1 拆股
  _applySplitEvents(bars, [{ t: day(2), shares: 2 }]);
  const ok = Math.abs(bars[0].c - 52.5) < 1e-9
    && Math.abs(bars[0].h - 55) < 1e-9
    && bars[1].c === 52 && bars[2].c === 51;
  return { pass: ok, info: `拆股前 ${bars[0].c}/${bars[0].h}，拆股后 ${bars[1].c}/${bars[2].c}` };
});

test('复权/多次拆股累乘，最新一根永远不动', () => {
  const day = (d) => Math.floor(Date.UTC(2026, 0, d) / 1000);
  const bars = [
    { t: day(1), o: 400, h: 400, l: 400, c: 400 },
    { t: day(2), o: 200, h: 200, l: 200, c: 200 },
    { t: day(3), o: 50, h: 50, l: 50, c: 50 },
  ];
  _applySplitEvents(bars, [{ t: day(2), shares: 2 }, { t: day(3), shares: 4 }]);
  // day1 要除 2 再除 4 → 400/8 = 50；day2 只除 4 → 50；day3 不动
  return {
    pass: bars[0].c === 50 && bars[1].c === 50 && bars[2].c === 50,
    info: bars.map((b) => b.c).join(' / '),
  };
});

test('复权/没有拆股事件时一行都不改', () => {
  const bars = [{ t: 1, o: 10, h: 11, l: 9, c: 10.5 }];
  const before = JSON.stringify(bars);
  _applySplitEvents(bars, []);
  _applySplitEvents(bars, null);
  return { pass: JSON.stringify(bars) === before, info: '空事件 / null 都原样返回' };
});

/* --------------------------------------------------------------- 运行 */

for (const t of tests) {
  try {
    const r = await t.fn();
    R.push({ name: t.name, pass: r === undefined ? true : !!r.pass, info: r === undefined ? '' : (r.info || '') });
  } catch (e) {
    R.push({ name: t.name, pass: false, info: 'EXCEPTION: ' + e.message });
  }
}

const pass = R.filter((x) => x.pass).length;
const failed = R.filter((x) => !x.pass);
for (const f of failed) console.log(`FAIL ${f.name} | ${f.info}`);
for (const x of R) if (x.pass) console.log(`ok   ${x.name} | ${x.info}`);
console.log(`\ntotal ${R.length} pass ${pass} fail ${failed.length}`);
process.exit(failed.length ? 1 : 0);
