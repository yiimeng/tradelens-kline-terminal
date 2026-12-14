/* 宏观利率水平单测：东财 171.* 各国各期限国债收益率。
 *
 * 验收点：65 条指标覆盖 10 国 × 3M~30Y；日线 K 线解析；搜索「利率」能找到；
 * 宏观分组只在指数市场显示（DOM 部分由后台 UI 验证覆盖）。
 *
 * 跑法：node test/unit-macro-rates.mjs
 */
import {
  MACRO_INDICATORS, MACRO_RATE_INDICATORS, MACRO_REGIONS,
  indicatorByKey, macroUrl, historyLimit, parseBondRows, loadIndicator,
} from '../src/js/macro.js';
import {
  searchMacroSymbols, macroIntervalOf, macroShortName, DEFAULT_MACRO_KEYS,
} from '../src/js/macroSymbol.js';

const R = [];
const test = (name, fn) => {
  try {
    const r = fn();
    R.push({ name, pass: r === undefined ? true : !!r.pass, info: r === undefined ? '' : (r.info || '') });
  } catch (e) {
    R.push({ name, pass: false, info: 'EXCEPTION: ' + e.message });
  }
};
const atest = async (name, fn) => {
  try {
    const r = await fn();
    R.push({ name, pass: r === undefined ? true : !!r.pass, info: r === undefined ? '' : (r.info || '') });
  } catch (e) {
    R.push({ name, pass: false, info: 'EXCEPTION: ' + e.message });
  }
};

const store = new Map();
globalThis.localStorage = {
  getItem: (k) => (store.has(k) ? store.get(k) : null),
  setItem: (k, v) => store.set(k, String(v)),
  removeItem: (k) => store.delete(k),
};

const urls = [];
globalThis.window = {
  native: {
    apiGet: async (url) => {
      urls.push(url);
      if (url.includes('push2his.eastmoney.com') && url.includes('secid=171.')) {
        return {
          ok: true,
          status: 200,
          body: JSON.stringify({ data: { klines: [
            '2026-11-18,5.4610,5.4168,5.4754,5.4059,0,0.0000',
            '2026-11-19,5.4168,5.4078,5.4499,5.3908,0,0.0000',
            '2026-11-20,5.4078,5.0119,5.1000,4.9800,0,0.0000',
          ] } }),
        };
      }
      throw new Error('未预期的 URL ' + url);
    },
  },
};

/* --------------------------------------------------------- 目录 */

test('目录/利率指标数量与覆盖国家', () => {
  const regions = new Set(MACRO_RATE_INDICATORS.map((x) => x.region));
  const terms = new Set(MACRO_RATE_INDICATORS.map((x) => x.source.secid.replace(/^171\.[A-Z]+/, '')));
  return {
    pass: MACRO_RATE_INDICATORS.length === 65 && regions.size === 9
      && terms.has('3M') && terms.has('6M') && terms.has('10Y') && terms.has('30Y')
      && MACRO_INDICATORS.length >= 90,
    info: `${MACRO_RATE_INDICATORS.length} 条 / ${regions.size} 国 / ${terms.size} 期限`,
  };
});

test('目录/所有利率指标 secid 形状正确', () => {
  return {
    pass: MACRO_RATE_INDICATORS.every((x) => /^171\.[A-Z]{2}(3M|6M|\d+Y)$/.test(x.source.secid)
      && x.source.kind === 'bond' && x.freq === 'd' && x.unit === 'pct'),
    info: `样例 ${MACRO_RATE_INDICATORS[0].source.secid}`,
  };
});

test('目录/区域标签含新增国家', () => {
  const ids = MACRO_REGIONS.map((r) => r.id);
  return {
    pass: ['cn', 'us', 'eu', 'jp', 'de', 'gb', 'fr', 'it', 'au', 'in'].every((x) => ids.includes(x)),
    info: ids.join(','),
  };
});

test('目录/搜索「利率」「国债」「10年」都能命中', () => {
  const byRate = searchMacroSymbols('利率', 12).map((x) => x.code);
  const byBond = searchMacroSymbols('国债收益率', 12).map((x) => x.code);
  const byTerm = searchMacroSymbols('中国 10年期', 6).map((x) => x.code);
  return {
    pass: byRate.some((x) => x.startsWith('rate_'))
      && byBond.some((x) => x.startsWith('rate_'))
      && byTerm.includes('rate_cn_10y'),
    info: `利率命中 ${byRate.filter((x) => x.startsWith('rate_')).length} 条`,
  };
});

test('目录/默认宏观自选已含中美 10 年期', () => {
  const ind = indicatorByKey('rate_us_10y');
  return {
    pass: Boolean(ind) && macroIntervalOf(ind) === '1d'
      && macroShortName(ind) === '美国 10年期国债收益率'
      && DEFAULT_MACRO_KEYS.includes('rate_cn_10y')
      && DEFAULT_MACRO_KEYS.includes('rate_us_10y'),
    info: `${macroShortName(ind)} / 默认 ${DEFAULT_MACRO_KEYS.length} 项`,
  };
});

/* --------------------------------------------------------- 取数与解析 */

test('URL/债券指标走 171.* 日线而不是 report 接口', () => {
  const ind = indicatorByKey('rate_us_10y');
  const url = macroUrl(ind);
  return {
    pass: url.startsWith('https://push2his.eastmoney.com/api/qt/stock/kline/get')
      && url.includes('secid=171.US10Y') && url.includes('klt=101')
      && url.includes('fqt=0') && historyLimit(ind) === 1000,
    info: url.slice(0, 95),
  };
});

test('解析/K 线收盘价 → 收益率序列（开=上一期，高低包住）', () => {
  const ind = indicatorByKey('rate_us_10y');
  const parsed = parseBondRows(ind, [
    '2026-11-18,5.4610,5.4168,5.4754,5.4059,0,0.0000',
    '2026-11-19,5.4168,5.4078,5.4499,5.3908,0,0.0000',
  ]);
  return {
    pass: parsed.points.length === 2 && parsed.points[0].value === 5.4168
      && parsed.points[1].value === 5.4078
      && parsed.points[1].period === '2026-11-19'
      && parsed.pending === null,
    info: `${parsed.points.length} 点，末值 ${parsed.points[1] && parsed.points[1].value}`,
  };
});

await atest('加载/完整链路：loadIndicator → 916 根日线形状', async () => {
  urls.length = 0;
  const ind = indicatorByKey('rate_us_10y');
  const parsed = await loadIndicator(ind, { force: true });
  return {
    pass: urls.length === 1 && parsed.points.length === 3
      && parsed.points[2].value === 5.0119 && parsed.lastPeriod === '2026-11-20'
      && parsed.unit === 'pct' && parsed.freq === 'd',
    info: `${parsed.points.length} 点，末值 ${parsed.points[2] && parsed.points[2].value}`,
  };
});

/* --------------------------------------------------------- 运行 */

for (const t of R) if (t.info && t.info.startsWith('EXCEPTION')) t.pass = false;
const pass = R.filter((x) => x.pass).length;
const failed = R.filter((x) => !x.pass);
for (const f of failed) console.log(`FAIL ${f.name} | ${f.info}`);
for (const x of R) if (x.pass) console.log(`ok   ${x.name} | ${x.info}`);
console.log(`\ntotal ${R.length} pass ${pass} fail ${failed.length}`);
process.exit(failed.length ? 1 : 0);
