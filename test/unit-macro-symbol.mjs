/* 宏观指标作为「可搜索标的」的单测：编解码、名称、周期、搜索、报价摘要。
 *
 * 用户口径：经济数据跟股票一样 —— 搜索框里查得到、能放进自选、点开就是主图的 K 线。
 * 没有独立页面，也不是副图指标。这些纯函数是那条链路的入口，改之前先跑这里。
 *
 * 跑法：node test/unit-macro-symbol.mjs
 */
import {
  MACRO_PREFIX, DEFAULT_MACRO_WATCH, DEFAULT_MACRO_KEYS,
  isMacroSymbol, macroKeyOf, macroSymbolOf, macroIndicatorOf, macroShortName,
  macroIntervalOf, macroDeltaText, macroQuote, searchMacroSymbols,
} from '../src/js/macroSymbol.js';
import { MACRO_INDICATORS, indicatorByKey, fmtMacroValue, parseMacroRows } from '../src/js/macro.js';

const R = [];
const test = (name, fn) => {
  try {
    const r = fn();
    R.push({ name, pass: r === undefined ? true : !!r.pass, info: r === undefined ? '' : (r.info || '') });
  } catch (e) {
    R.push({ name, pass: false, info: 'EXCEPTION: ' + e.message });
  }
};

/* ------------------------------------------------------------ 编解码 / 名称 */

test('symbol 编解码往返，普通交易标的不会被误判', () => {
  const keys = ['cn_cpi', 'us_nfp', 'de_gdp'];
  const roundTrip = keys.every((k) => macroKeyOf(macroSymbolOf(k)) === k);
  const plain = ['BTCUSDT', 'AAPL.US', 'ETHBTC', '600519.SH'].every((s) => !isMacroSymbol(s) && macroKeyOf(s) === null);
  return { pass: roundTrip && plain && MACRO_PREFIX === 'MACRO:', info: keys.join('/') };
});

test('默认收藏都是合法 symbol，且都在目录里', () => {
  return {
    pass: DEFAULT_MACRO_WATCH.length === DEFAULT_MACRO_KEYS.length
      && DEFAULT_MACRO_WATCH.every((s) => isMacroSymbol(s) && macroIndicatorOf(s)),
    info: DEFAULT_MACRO_WATCH.join(','),
  };
});

test('中文名带区域：中国 / 美国 / 欧元区 / 德国', () => {
  const a = macroShortName(indicatorByKey('cn_cpi'));
  const b = macroShortName(indicatorByKey('us_cpi'));
  const c = macroShortName(indicatorByKey('eu_gdp'));
  const d = macroShortName(indicatorByKey('de_cpi'));
  return {
    pass: a === '中国 CPI 同比' && b === '美国 CPI 同比'
      && c === '欧元区 GDP 同比' && d === '德国 CPI 同比（终值）',
    info: [a, b, c, d].join(' / '),
  };
});

test('周期按频率：月度 1M、季度 1Q', () => {
  const m = macroIntervalOf(indicatorByKey('cn_cpi'));
  const q = macroIntervalOf(indicatorByKey('cn_gdp'));
  const usQ = macroIntervalOf(indicatorByKey('us_gdp'));
  return { pass: m === '1M' && q === '1Q' && usQ === '1Q', info: `${m}/${q}/${usQ}` };
});

/* ------------------------------------------------------------------ 搜索 */

test('搜 CPI 能同时命中中美欧，且 CN 排前', () => {
  const rows = searchMacroSymbols('CPI');
  const keys = rows.map((r) => r.code);
  return {
    pass: keys.includes('cn_cpi') && keys.includes('us_cpi') && keys.includes('de_cpi')
      && keys[0] === 'cn_cpi' && rows.every((r) => r.quote === '宏观' && r.macro === true),
    info: keys.join(','),
  };
});

test('中文 / 区域 / 代码 三种写法都能查到', () => {
  const a = searchMacroSymbols('非农').map((r) => r.code);
  const b = searchMacroSymbols('德国').map((r) => r.code);
  const c = searchMacroSymbols('us_cpi').map((r) => r.code);
  const d = searchMacroSymbols('MACRO:CN_GDP').map((r) => r.code);
  const e = searchMacroSymbols('GDP').map((r) => r.code);
  return {
    pass: a.includes('us_nfp') && b.includes('de_cpi') && c.includes('us_cpi')
      && d.includes('cn_gdp') && e.length >= 4,
    info: `非农=${a.length} 德国=${b.length} us_cpi=${c.length} MACRO:CN_GDP=${d.length} GDP=${e.length}`,
  };
});

test('空查询露出默认项；「宏观」摊开整份目录；无关词返回空', () => {
  const empty = searchMacroSymbols('');
  // 指标目录扩充后超过 40 条（新增 65 条利率），按目录长度取而不是写死 40
  const all = searchMacroSymbols('宏观', MACRO_INDICATORS.length);
  const none = searchMacroSymbols('zzzz-不存在-zzzz');
  return {
    pass: empty.length === DEFAULT_MACRO_KEYS.length
      && all.length === MACRO_INDICATORS.length
      && none.length === 0,
    info: `空=${empty.length} 全部=${all.length} 无关=${none.length}`,
  };
});

test('目录里每个 key 都能被自己的代码搜到（不漏指标）', () => {
  const missing = MACRO_INDICATORS.filter((ind) => !searchMacroSymbols(ind.key, 40).some((r) => r.code === ind.key));
  return { pass: missing.length === 0, info: missing.map((x) => x.key).join(',') || `全部 ${MACRO_INDICATORS.length} 项可达` };
});

test('结果结构可直接喂给搜索列表（code/名称/标签齐全）', () => {
  const r = searchMacroSymbols('cn_cpi')[0];
  return {
    pass: r && r.symbol === 'MACRO:cn_cpi' && r.code === 'cn_cpi'
      && r.base === '中国 CPI 同比' && r.quote === '宏观',
    info: JSON.stringify(r),
  };
});

/* -------------------------------------------------------------- 数值与摘要 */

test('较上期变化：同比带符号，利率/指数/人数正数补 +', () => {
  const cpi = indicatorByKey('cn_cpi');
  const unemp = indicatorByKey('us_unemp');
  const pmi = indicatorByKey('cn_pmi');
  return {
    pass: macroDeltaText(cpi, 0.2) === '+0.2%' && macroDeltaText(cpi, -0.2) === '-0.2%'
      && macroDeltaText(cpi, 0) === '0.0%'
      && macroDeltaText(unemp, 0.1) === '+0.1%'
      && macroDeltaText(pmi, 1.2) === '+1.2'
      && macroDeltaText(pmi, null) === '',
    info: [macroDeltaText(cpi, 0.2), macroDeltaText(unemp, 0.1), macroDeltaText(pmi, 1.2)].join(' / '),
  };
});

test('macroQuote：最新值、期次、较上期差、待公布都能读出来', () => {
  const ind = indicatorByKey('us_cpi');
  const rows = [
    { COUNTRY: '美国', INDICATOR_NAME: '美国 CPI 同比', REPORT_DATE_CH: '2026年10月', REPORT_DATE: '2026-10-01 00:00:00', PUBLISH_DATE: '2026-11-10 00:00:00', VALUE: null, PRE_VALUE: 3.7 },
    { COUNTRY: '美国', INDICATOR_NAME: '美国 CPI 同比', REPORT_DATE_CH: '2026年09月', REPORT_DATE: '2026-09-01 00:00:00', PUBLISH_DATE: '2026-10-10 00:00:00', VALUE: 3.7, PRE_VALUE: 3.4 },
    { COUNTRY: '美国', INDICATOR_NAME: '美国 CPI 同比', REPORT_DATE_CH: '2026年08月', REPORT_DATE: '2026-08-01 00:00:00', PUBLISH_DATE: '2026-09-10 00:00:00', VALUE: 3.4, PRE_VALUE: 3.4 },
  ];
  const q = macroQuote(parseMacroRows(ind, rows));
  return {
    pass: q.value === 3.7 && q.period === '2026年09月' && q.diff === 0.3
      && q.pending && q.pending.period === '2026年10月'
      && fmtMacroValue(ind, q.value) === '+3.7%',
    info: `${q.period} ${fmtMacroValue(ind, q.value)} Δ${q.diff} pending=${q.pending && q.pending.period}`,
  };
});

test('空序列的报价摘要不抛异常，全是空值', () => {
  const q = macroQuote(null);
  const q2 = macroQuote({ points: [] });
  return {
    pass: q.value === null && q.diff === null && q2.value === null && q2.pending === null,
    info: JSON.stringify(q),
  };
});

const pass = R.filter((x) => x.pass).length;
const failed = R.filter((x) => !x.pass);
for (const f of failed) console.log(`FAIL ${f.name} | ${f.info}`);
for (const x of R) if (x.pass) console.log(`ok   ${x.name} | ${x.info}`);
console.log(`\ntotal ${R.length} pass ${pass} fail ${failed.length}`);
process.exit(failed.length ? 1 : 0);
