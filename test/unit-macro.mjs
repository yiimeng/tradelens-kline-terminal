/* 经济数据（宏观）单测：解析 / 格式化 / 目录完整性。
 *
 * 数据源只有东财数据中心，报文有两种形状：
 *   中国   RPT_ECONOMY_*           → REPORT_DATE + TIME + 任意值字段（如 NATIONAL_SAME）
 *   海外   RPT_ECONOMICVALUE_XXX   → REPORT_DATE + REPORT_DATE_CH + VALUE / PRE_VALUE
 * 这两套都在这里用**真实报文片段**锁住，改解析时先跑这个。
 *
 * 跑法：node test/unit-macro.mjs
 */
import {
  MACRO_INDICATORS, MACRO_REGIONS, indicatorsOf, indicatorByKey, macroUrl, parseMacroRows,
  fmtMacroValue, macroChange, historyLimit,
} from '../src/js/macro.js';

const R = [];
const test = (name, fn) => {
  try {
    const r = fn();
    R.push({ name, pass: r === undefined ? true : !!r.pass, info: r === undefined ? '' : (r.info || '') });
  } catch (e) {
    R.push({ name, pass: false, info: 'EXCEPTION: ' + e.message });
  }
};

/* ------------------------------------------------------------ 真实报文片段 */

const CN_CPI = [
  { REPORT_DATE: '2026-10-01 00:00:00', TIME: '2026年10月份', NATIONAL_SAME: 1.1, NATIONAL_SEQUENTIAL: 0.2 },
  { REPORT_DATE: '2026-09-01 00:00:00', TIME: '2026年09月份', NATIONAL_SAME: 0.9, NATIONAL_SEQUENTIAL: 0.3 },
  { REPORT_DATE: '2026-08-01 00:00:00', TIME: '2026年08月份', NATIONAL_SAME: 0.8, NATIONAL_SEQUENTIAL: 0.4 },
];

const US_CPI = [
  { COUNTRY: '美国', INDICATOR_NAME: '美国:CPI:非季调:当月同比', REPORT_DATE_CH: '2026年10月', REPORT_DATE: '2026-10-01 00:00:00', PUBLISH_DATE: '2026-11-10 00:00:00', VALUE: null, PRE_VALUE: 3.7 },
  { COUNTRY: '美国', INDICATOR_NAME: '美国:CPI:非季调:当月同比', REPORT_DATE_CH: '2026年09月', REPORT_DATE: '2026-09-01 00:00:00', PUBLISH_DATE: '2026-10-10 00:00:00', VALUE: 3.7, PRE_VALUE: 3.4 },
  { COUNTRY: '美国', INDICATOR_NAME: '美国:CPI:非季调:当月同比', REPORT_DATE_CH: '2026年08月', REPORT_DATE: '2026-08-01 00:00:00', PUBLISH_DATE: '2026-09-10 00:00:00', VALUE: 3.4, PRE_VALUE: 3.4 },
];

const cnCpi = indicatorByKey('cn_cpi');
const usCpi = indicatorByKey('us_cpi');

/* ---------------------------------------------------------------- 解析 */

test('中国报表：字段映射 + 期次取 TIME', () => {
  const p = parseMacroRows(cnCpi, CN_CPI);
  const last = p.points[p.points.length - 1];
  return {
    pass: p.points.length === 3 && last.value === 1.1 && last.period === '2026年10月份'
      && p.points[0].value === 0.8,
    info: `${p.points.length} 期 · 最新 ${last.value}（${last.period}）`,
  };
});

test('海外报表：VALUE 为 null 的那条要单独变成 pending，不能混进 points', () => {
  const p = parseMacroRows(usCpi, US_CPI);
  return {
    pass: p.points.length === 2 && p.points[1].value === 3.7
      && p.pending && p.pending.period === '2026年10月' && p.pending.prev === 3.7,
    info: `points=${p.points.length} pending=${p.pending && p.pending.period}`,
  };
});

test('期次按时间升序：报文给的是倒序也不能画反', () => {
  const p = parseMacroRows(cnCpi, CN_CPI);     // 入参已是倒序
  const asc = p.points.every((x, i) => i === 0 || x.t > p.points[i - 1].t);
  return { pass: asc, info: p.points.map((x) => x.period).join(' → ') };
});

test('同一期重复出现只留一条（东财偶发重复行）', () => {
  const rows = [CN_CPI[0], { ...CN_CPI[0], NATIONAL_SAME: 1.2 }, CN_CPI[1]];
  const p = parseMacroRows(cnCpi, rows);
  const last = p.points[p.points.length - 1];
  return { pass: p.points.length === 2 && last.value === 1.2, info: `${p.points.length} 期 · 最新 ${last.value}` };
});

test('空 / 坏报文不抛异常，返回空序列', () => {
  const a = parseMacroRows(cnCpi, []);
  const b = parseMacroRows(cnCpi, null);
  const c = parseMacroRows(cnCpi, [{ TIME: '没有日期' }, { REPORT_DATE: 'x' }]);
  return { pass: a.points.length === 0 && b.points.length === 0 && c.points.length === 0, info: 'ok' };
});

test('只有 pending、还没有已公布数据时，points 为空但 pending 保留', () => {
  const p = parseMacroRows(usCpi, [US_CPI[0]]);
  return { pass: p.points.length === 0 && p.pending && !p.lastPeriod, info: `pending=${p.pending && p.pending.period}` };
});

test('变化量 = 最新 - 上期（单位与指标一致）', () => {
  const p = parseMacroRows(cnCpi, CN_CPI);
  const d = macroChange(p);
  // 连续两期同值：浮点减法会给出 2.7e-17，必须收敛成 0（界面上不能显示「▲ 0.0%」）
  const zero = macroChange(parseMacroRows(usCpi, [US_CPI[1], { ...US_CPI[1], REPORT_DATE: '2026-08-01 00:00:00', VALUE: 3.7 }]));
  return { pass: Math.abs(d - 0.2) < 1e-9 && zero === 0, info: `Δ=${d} / 零变化=${zero}` };
});

/* ---------------------------------------------------------------- 格式化 */

const fmt = (key, v) => fmtMacroValue(indicatorByKey(key), v);

test('格式化：同比带正负号，利率/失业率不带', () => {
  return {
    pass: fmt('cn_cpi', 1.1) === '+1.1%' && fmt('cn_cpi', -0.4) === '-0.4%'
      && fmt('us_rate', 4) === '4.00%' && fmt('us_unemp', 4.2) === '4.2%'
      && fmt('cn_pmi', 49.3) === '49.3',
    info: `${fmt('cn_cpi', 1.1)} / ${fmt('us_rate', 4)} / ${fmt('cn_pmi', 49.3)}`,
  };
});

test('格式化：亿元 >10 万亿才换单位，人物用「万」', () => {
  return {
    pass: fmt('cn_loan', 12734) === '12,734 亿' && fmt('cn_fai', 334115) === '33.41 万亿'
      && fmt('us_nfp', 29) === '29.0 万' && fmt('cn_cpi', null) === '—',
    info: `${fmt('cn_loan', 12734)} / ${fmt('cn_fai', 334115)} / ${fmt('us_nfp', 29)}`,
  };
});

/* ---------------------------------------------------------------- 目录 */

test('目录：key 唯一、区域合法、每区至少 6 项', () => {
  const keys = MACRO_INDICATORS.map((x) => x.key);
  const uniq = new Set(keys);
  const badRegion = MACRO_INDICATORS.filter((x) => !MACRO_REGIONS.some((r) => r.id === x.region));
  const counts = MACRO_REGIONS.map((r) => indicatorsOf(r.id).length);
  return {
    pass: uniq.size === keys.length && !badRegion.length && counts.every((n) => n >= 6),
    info: `共 ${keys.length} 项 · 各区 ${counts.join('/')}`,
  };
});

test('目录：单位与数字位数都合法（避免出现 +undefined%）', () => {
  const units = new Set(['pct', 'r', 'idx', 'yi', 'wan']);
  const bad = MACRO_INDICATORS.filter((x) => !units.has(x.unit) || !Number.isInteger(x.digits));
  return { pass: !bad.length, info: bad.map((x) => x.key).join(',') || 'ok' };
});

test('URL：海外指标要带 INDICATOR_ID 过滤，中国报表不带', () => {
  const u1 = macroUrl(usCpi);
  const u2 = macroUrl(cnCpi);
  return {
    pass: u1.includes('reportName=RPT_ECONOMICVALUE_USANEW')
      && u1.includes(encodeURIComponent('(INDICATOR_ID="EMG00000733")'))
      && u2.includes('reportName=RPT_ECONOMY_CPI') && !u2.includes('filter=')
      && u1.includes(`pageSize=${historyLimit(usCpi)}`),
    info: u1.slice(0, 96),
  };
});

const pass = R.filter((x) => x.pass).length;
const failed = R.filter((x) => !x.pass);
for (const f of failed) console.log(`FAIL ${f.name} | ${f.info}`);
for (const x of R) if (x.pass) console.log(`ok   ${x.name} | ${x.info}`);
console.log(`\ntotal ${R.length} pass ${pass} fail ${failed.length}`);
process.exit(failed.length ? 1 : 0);
