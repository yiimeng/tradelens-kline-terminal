/* 股票分钟线长历史：时区换算、同花顺/新浪解析、可切换节点的注册一致性。
 *
 * 口径（2026-11-08 实测）：
 *   · 东财美股 K 线是北京时间字符串（emTime 减 8 转 UTC）
 *   · 同花顺 / 新浪美股是美东时间，EST(冬) +5、EDT(夏) +4
 *   · 不对齐就会在拼接处出现重复或断层
 *
 * 跑法：node test/unit-stockhist.mjs
 */
import {
  usEtOffsetHours, thsCode, parseThsPayload, parseSinaMinute,
  SINA_MIN_TYPE, PROVIDERS,
} from '../src/js/feed.js';
import { STOCK_NODES, stockNodesOf, stockNodeById, probeStockNode } from '../src/js/nodes.js';

const R = [];
const test = (name, fn) => R.push({ name, fn });

/* ---------------------------------------------------------------- 时区 */
test('美东 EST/EDT 偏移：1 月 +5、7 月 +4', () => {
  return {
    pass: usEtOffsetHours(2026, 1, 15) === 5 && usEtOffsetHours(2026, 2, 1) === 5
      && usEtOffsetHours(2026, 7, 15) === 4 && usEtOffsetHours(2026, 4, 10) === 4
      && usEtOffsetHours(2026, 12, 1) === 5,
    info: '1月=5 / 4月=4 / 7月=4 / 12月=5',
  };
});

test('夏令时切换日落在 3 月第二个周日、11 月第一个周日', () => {
  // 2026-03-08 与 2026-11-01 都是周日休市，边界 ±1 小时不影响 K 线
  return {
    pass: usEtOffsetHours(2026, 3, 7) === 5 && usEtOffsetHours(2026, 3, 9) === 4
      && usEtOffsetHours(2026, 10, 31) === 4 && usEtOffsetHours(2026, 11, 2) === 5,
    info: '3/7→5 3/9→4 10/31→4 11/2→5',
  };
});

test('同花顺代码：A股 / 上证指数 / 美股 / 港股', () => {
  return {
    pass: thsCode('600519.SH') === 'hs_600519'
      && thsCode('000001.SH') === 'hs_1A0001'
      && thsCode('AAPL.US') === 'usa_AAPL'
      && thsCode('00700.HK') === 'hk_HK0700'
      && thsCode('BTCUSDT') === null,
    info: ['600519.SH', '000001.SH', 'AAPL.US', '00700.HK'].map(thsCode).join(' / '),
  };
});

/* ------------------------------------------------------------ 同花顺解析 */
const THS = {
  start: '202601081030',
  dates: '01081530,01081630',
  price: '254900,1295,2070,1060,255150,810,1240,230',
  volumn: '100,200',
  priceFactor: 1000,
};

test('同花顺美股：美东 15:30(EST) → UTC 20:30', () => {
  const bars = parseThsPayload(THS, 'US');
  const want = Date.UTC(2026, 0, 8, 20, 30) / 1000;
  return {
    pass: bars.length === 2 && bars[0].t === want
      && bars[0].l === 254.9 && bars[0].o === 256.195
      && bars[0].h === 256.97 && bars[0].c === 255.96,
    info: `t=${new Date(bars[0].t * 1000).toISOString()} o=${bars[0].o} l=${bars[0].l}`,
  };
});

test('同花顺 A股/港股：北京 15:30 → UTC 07:30', () => {
  const bars = parseThsPayload(THS, 'CN');
  const want = Date.UTC(2026, 0, 8, 7, 30) / 1000;
  return { pass: bars[0].t === want, info: new Date(bars[0].t * 1000).toISOString() };
});

test('同花顺坏报文不抛异常', () => {
  return {
    pass: parseThsPayload(null, 'US').length === 0
      && parseThsPayload({ dates: '', price: '' }, 'US').length === 0,
    info: 'ok',
  };
});

/* -------------------------------------------------------------- 新浪解析 */
const SINA_TEXT = '/*<script>location.href=\'//sina.com\';</script>*/var _x=([{"d":"2026-04-10 16:00:00","o":"259.7200","h":"260.5400","l":"259.2900","c":"260.3800","v":"3655175","a":"950244000"},{"d":"2026-01-08 16:00:00","o":"254.90","h":"256.97","l":"254.90","c":"255.96","v":"100"}]);';

test('新浪美股分钟线：4 月 EDT 16:00 → UTC 20:00、1 月 EST 16:00 → UTC 21:00', () => {
  const bars = parseSinaMinute(SINA_TEXT);
  const edt = Date.UTC(2026, 3, 10, 20, 0) / 1000;
  const est = Date.UTC(2026, 0, 8, 21, 0) / 1000;
  return {
    pass: bars.length === 2 && bars[0].t === est && bars[1].t === edt
      && bars[1].o === 259.72 && bars[1].c === 260.38 && bars[1].v === 3655175,
    info: bars.map((b) => new Date(b.t * 1000).toISOString()).join(' / '),
  };
});

test('新浪：跳过负价 / 坏日期 / 空报文', () => {
  const bad = 'var t=([{"d":"bad","o":"1","h":"2","l":"1","c":"1"},{"d":"2026-04-10 16:00:00","o":"-1","h":"2","l":"-2","c":"1"}]);';
  return {
    pass: parseSinaMinute('').length === 0 && parseSinaMinute(bad).length === 0
      && parseSinaMinute('not json ([]);').length === 0,
    info: 'ok',
  };
});

test('新浪周期映射：5m/15m/30m/1h → 5/15/30/60', () => {
  return {
    pass: SINA_MIN_TYPE['5m'] === 5 && SINA_MIN_TYPE['15m'] === 15
      && SINA_MIN_TYPE['30m'] === 30 && SINA_MIN_TYPE['1h'] === 60
      && SINA_MIN_TYPE['1d'] === undefined,
    info: JSON.stringify(SINA_MIN_TYPE),
  };
});

/* ------------------------------------------------- provider 与节点一致性 */
test('新增 provider 已注册，且搜索/报价委托东财', () => {
  const em = PROVIDERS.eastmoney;
  const ths = PROVIDERS.ths;
  const sina = PROVIDERS.sinaus;
  return {
    pass: !!ths && !!sina && ths.isStock === true && sina.isStock === true
      && ths.search === em.search && ths.tickers === em.tickers
      && sina.search === em.search && sina.tickers === em.tickers
      && ths.klines !== em.klines && sina.klines !== em.klines,
    info: `PROVIDERS=${Object.keys(PROVIDERS).length} 个`,
  };
});

test('节点清单：Infoway 覆盖四个股票市场，新浪美股只在美股，id 都能对上 provider', () => {
  const us = stockNodesOf('us').map((n) => n.id);
  const cn = stockNodesOf('cn').map((n) => n.id);
  const allOk = STOCK_NODES.every((n) => PROVIDERS[n.id] && n.markets.length && n.probeTf);
  const marketsOk = ['cn', 'hk', 'us', 'idx'].every((m) => {
    const ids = stockNodesOf(m).map((n) => n.id);
    return ids.length >= 2 && ids.includes('infowaystock');
  });
  return {
    pass: us.includes('sinaus') && us.includes('infowaystock') && !cn.includes('sinaus')
      && allOk && marketsOk
      && stockNodeById('ths').label === '同花顺',
    info: `us=${us.join(',')} cn=${cn.join(',')}`,
  };
});

test('未接入的 provider 探活直接判不可用', async () => {
  const r = await probeStockNode(stockNodeById('ths'), null, 'us', 100);
  return { pass: r.ok === false && r.reason === '未接入', info: r.reason };
});

/* ----------------------------------------------------------- 运行 */
const results = [];
for (const t of R) {
  try {
    const r = await t.fn();
    results.push({
      name: t.name,
      pass: r === undefined ? true : !!r.pass,
      info: r === undefined ? '' : (r.info || ''),
    });
  } catch (e) {
    results.push({ name: t.name, pass: false, info: 'EXCEPTION: ' + e.message });
  }
}
const pass = results.filter((x) => x.pass).length;
const failed = results.filter((x) => !x.pass);
for (const f of failed) console.log(`FAIL ${f.name} | ${f.info}`);
for (const x of results) if (x.pass) console.log(`ok   ${x.name} | ${x.info}`);
console.log(`\ntotal ${results.length} pass ${pass} fail ${failed.length}`);
process.exit(failed.length ? 1 : 0);
