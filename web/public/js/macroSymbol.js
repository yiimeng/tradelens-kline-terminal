/* 宏观指标 → 「可搜索的虚拟标的」
 *
 * 用户要求经济数据跟股票一样：在搜索框里查、放进自选、点开就是主图的 K 线。
 * 所以每个宏观指标编码成一个 symbol（MACRO:cn_cpi），走的是 applySymbol / loadEntry
 * 这条**原有**链路，不再有独立的宏观页，也不再是挂在别人行情上的副图指标。
 *
 * 这个文件只做纯函数（编解码 / 名称 / 搜索 / 报价摘要），不碰 DOM、不取数，
 * 浏览器和 Node 单测都能直接跑。
 */
import {
  MACRO_INDICATORS, MACRO_REGIONS, indicatorByKey, fmtMacroValue, macroChange,
} from './macro.js';

export const MACRO_PREFIX = 'MACRO:';

/** 空查询时搜索框里露出的几个常用项，也是首次启动自选中预置的宏观标的 */
export const DEFAULT_MACRO_KEYS = [
  'cn_cpi', 'us_cpi', 'us_nfp', 'eu_gdp', 'rate_cn_10y', 'rate_us_10y',
];
export const DEFAULT_MACRO_WATCH = DEFAULT_MACRO_KEYS.map((k) => `${MACRO_PREFIX}${k}`);

export const isMacroSymbol = (sym) => typeof sym === 'string' && sym.startsWith(MACRO_PREFIX);
export const macroKeyOf = (sym) => (isMacroSymbol(sym) ? sym.slice(MACRO_PREFIX.length) : null);
export const macroSymbolOf = (key) => `${MACRO_PREFIX}${key}`;

const regionLabel = (ind) => (MACRO_REGIONS.find((r) => r.id === ind.region) || {}).label || ind.region;

/** 有 area（德国 / 欧元区）就用更具体的名字，否则用中国/美国/欧洲 */
export const macroAreaLabel = (ind) => ind.area || regionLabel(ind);

/** 顶栏 / 自选 / 搜索结果里显示的中文名 */
export const macroShortName = (ind) => `${macroAreaLabel(ind)} ${ind.label}`;

/** 宏观只有月、季两种频率；对应 chart.interval（时间轴会据此格式化） */
export const macroIntervalOf = (ind) => (
  ind.freq === 'd' ? '1d' : (ind.freq === 'q' ? '1Q' : '1M')
);

/** 「较上期」的文案：同比类是百分点，金额/人数/指数是绝对差，别混成涨跌幅% */
export function macroDeltaText(ind, d) {
  if (d === null || d === undefined || !Number.isFinite(d) || d === 0) {
    return d === 0 ? fmtMacroValue(ind, 0) : '';
  }
  // pct 的 fmtMacroValue 已经带正负号；其它单位要自己补一个 +
  const body = fmtMacroValue(ind, d);
  return ind.unit === 'pct' ? body : `${d > 0 ? '+' : ''}${body}`;
}

/** 已解析序列 → 自选列表要显示的报价摘要 */
export function macroQuote(parsed) {
  const pts = (parsed && parsed.points) || [];
  const last = pts[pts.length - 1] || null;
  return {
    value: last ? last.value : null,
    period: last ? last.period : '',
    diff: macroChange(parsed),
    pending: (parsed && parsed.pending) || null,
  };
}

/** 搜索用的归一化：中文保留、英文大写、去掉常见分隔符和 MACRO: 前缀 */
function normalize(q) {
  return String(q || '')
    .trim()
    .toUpperCase()
    .replace(/[\s/\\._:+-]/g, '')
    .replace(/^MACRO/, '');
}

const HAY = new Map(MACRO_INDICATORS.map((ind) => [ind.key, [
  ind.key, ind.label, macroShortName(ind), regionLabel(ind),
  ind.area || '', ind.region, ind.freq === 'q' ? '季度' : (ind.freq === 'd' ? '日度' : '月度'),
  // 利率指标要能被「利率 / 国债收益率 / interest / bond」搜到
  ...(ind.source && ind.source.kind === 'bond' ? ['利率', '国债收益率', '利率水平', 'interest', 'bond'] : []),
].join(' ').toUpperCase().replace(/[\s/\\._:+-]/g, '')]));

/** 「宏观 / 经济 / macro」这类词不给具体指标，直接把整份目录摊开 */
const ALL_WORDS = ['宏观', '经济', 'MACRO', 'ECON', 'ECONOMY', '数据', '全部'];

/**
 * 本地静态搜索，返回的结构和 searchSymbols 一致，
 * 另带 code（列表左列显示的短码）和 macro:true（点选时分流用）。
 */
export function searchMacroSymbols(query, limit = 14) {
  const q = normalize(query);
  if (!q) return DEFAULT_MACRO_KEYS.map(macroRowOf).filter(Boolean);
  const all = ALL_WORDS.some((w) => w === q || (w.length >= 3 && q.includes(w)));
  const list = all ? MACRO_INDICATORS.slice() : MACRO_INDICATORS.filter((ind) => HAY.get(ind.key).includes(q));
  return list
    .sort((a, b) => rank(a, q) - rank(b, q)
      || MACRO_INDICATORS.indexOf(a) - MACRO_INDICATORS.indexOf(b))
    .slice(0, limit)
    .map(macroRowOf)
    .filter(Boolean);
}

function rank(ind, q) {
  const key = normalize(ind.key);
  const label = normalize(ind.label);
  if (key === q || label === q) return 0;
  if (key.startsWith(q) || label.startsWith(q)) return 1;
  if (key.includes(q)) return 2;
  return 3;
}

function macroRowOf(ind) {
  if (!ind) return null;
  return {
    symbol: macroSymbolOf(ind.key),
    code: ind.key,
    base: macroShortName(ind),
    quote: '宏观',
    macro: true,
  };
}

/** 给定 symbol 拿完整指标定义（供 app 加载数据时用） */
export const macroIndicatorOf = (sym) => indicatorByKey(macroKeyOf(sym));
