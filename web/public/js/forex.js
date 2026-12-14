/* 外汇市场数据层：品种表 / 代码与 secid / 两个数据源的行解析。
 *
 * 这里全是纯函数，不碰网络也不依赖 feed.js（避免循环引用），Node 单测可直接 import。
 * 真正的取数在 feed.js 的 Forex / ForexSina 两个 provider 里。
 *
 * 实测口径（2026-11-08，境内直连）：
 *   · 东财外汇 secid = 119.<code>（145 个）与 133.<code>（离岸人民币 20 个），共 165 个；
 *     K 线字段与股票同形「日期,开,收,高,低,量,额,振幅」，但外汇没有复权，fqt 一律 0；
 *     时间是**北京时间**字符串（分钟线 2026-11-07 05:59 即纽约周五收盘），减 8 小时转 UTC；
 *     价格 decimal 一律 4 位。
 *   · 新浪外汇日线 getDayKLine 返回 JSONP 字符串，行以 | 分隔，字段是
 *     date,open,low,high,close（注意与东财的 open,close,high,low 不同），1986 年起全历史。
 *     两个源是不同做市商报价，同日收盘会有几个点的差异，切换节点时属正常现象。
 */

export const FX_SUFFIX = '.FX';
export const FOREX_INTERVALS = ['1m', '5m', '15m', '30m', '1h', '1d', '1w', '1M'];
/** 新浪外汇只有日线；周/月由日线本地聚合，分钟线回落东财 */
export const FOREX_SINA_INTERVALS = ['1d', '1w', '1M'];
export const FOREX_DIGITS = 4;

/* 东财外汇品种清单（2026-11-08 从 clist m:119 / m:133 全量导出并固化）。
 * 固化而不是每次联网拉：搜索框要能离线秒出结果，也便于单测断言市场号。 */
const PAIRS_RAW = [
  ['AUDCAD', '澳元兑加元', 119],
  ['AUDCHF', '澳元兑瑞郎', 119],
  ['AUDEUR', '澳元兑欧元', 119],
  ['AUDGBP', '澳元兑英镑', 119],
  ['AUDHKD', '澳元兑港币', 119],
  ['AUDJPY', '澳元兑日元', 119],
  ['AUDNZD', '澳元兑新西兰元', 119],
  ['AUDSGD', '澳元兑新加坡元', 119],
  ['AUDUSD', '澳元兑美元', 119],
  ['CADAUD', '加元兑澳元', 119],
  ['CADCHF', '加元兑瑞郎', 119],
  ['CADEUR', '加元兑欧元', 119],
  ['CADGBP', '加元兑英镑', 119],
  ['CADHKD', '加元兑港币', 119],
  ['CADJPY', '加元兑日元', 119],
  ['CADNZD', '加元兑新西兰元', 119],
  ['CADSGD', '加元兑新加坡元', 119],
  ['CADUSD', '加元兑美元', 119],
  ['CHFAUD', '瑞郎兑澳元', 119],
  ['CHFCAD', '瑞郎兑加元', 119],
  ['CHFEUR', '瑞郎兑欧元', 119],
  ['CHFGBP', '瑞郎兑英镑', 119],
  ['CHFHKD', '瑞郎兑港币', 119],
  ['CHFJPY', '瑞郎兑日元', 119],
  ['CHFNZD', '瑞郎兑新西兰元', 119],
  ['CHFSGD', '瑞郎兑新加坡元', 119],
  ['CHFUSD', '瑞郎兑美元', 119],
  ['CHFZAR', '瑞郎兑南非兰特', 119],
  ['CZKEUR', '捷克克朗兑欧元', 119],
  ['CZKUSD', '捷克克朗兑美元', 119],
  ['DKKEUR', '丹麦克朗兑欧元', 119],
  ['DKKUSD', '丹麦克朗兑美元', 119],
  ['EURAUD', '欧元兑澳元', 119],
  ['EURCAD', '欧元兑加元', 119],
  ['EURCHF', '欧元兑瑞郎', 119],
  ['EURCZK', '欧元兑捷克克朗', 119],
  ['EURDKK', '欧元兑丹麦克朗', 119],
  ['EURGBP', '欧元兑英镑', 119],
  ['EURHKD', '欧元兑港币', 119],
  ['EURHUF', '欧元兑匈牙利福林', 119],
  ['EURJPY', '欧元兑日元', 119],
  ['EURNOK', '欧元兑挪威克朗', 119],
  ['EURNZD', '欧元兑新西兰元', 119],
  ['EURPLN', '欧元兑波兰兹罗提', 119],
  ['EURSEK', '欧元兑瑞典克朗', 119],
  ['EURSGD', '欧元兑新加坡元', 119],
  ['EURTRY', '欧元兑土耳其里拉', 119],
  ['EURUSD', '欧元兑美元', 119],
  ['EURZAR', '欧元兑南非兰特', 119],
  ['GBPAUD', '英镑兑澳元', 119],
  ['GBPCAD', '英镑兑加元', 119],
  ['GBPCHF', '英镑兑瑞郎', 119],
  ['GBPEUR', '英镑兑欧元', 119],
  ['GBPHKD', '英镑兑港币', 119],
  ['GBPJPY', '英镑兑日元', 119],
  ['GBPNZD', '英镑兑新西兰元', 119],
  ['GBPPLN', '英镑兑波兰兹罗提', 119],
  ['GBPSGD', '英镑兑新加坡元', 119],
  ['GBPUSD', '英镑兑美元', 119],
  ['GBPZAR', '英镑兑南非兰特', 119],
  ['HKDAUD', '港币兑澳元', 119],
  ['HKDCAD', '港币兑加元', 119],
  ['HKDCHF', '港币兑瑞郎', 119],
  ['HKDEUR', '港币兑欧元', 119],
  ['HKDGBP', '港币兑英镑', 119],
  ['HKDJPY', '港币兑日元', 119],
  ['HKDNZD', '港币兑新西兰元', 119],
  ['HKDSGD', '港币兑新加坡元', 119],
  ['HKDUSD', '港币兑美元', 119],
  ['HUFEUR', '匈牙利福林兑欧元', 119],
  ['HUFUSD', '匈牙利福林兑美元', 119],
  ['INRUSD', '印度卢比兑美元', 119],
  ['JPYAUD', '100日元兑澳元', 119],
  ['JPYCAD', '100日元兑加元', 119],
  ['JPYCHF', '100日元兑瑞郎', 119],
  ['JPYEUR', '100日元兑欧元', 119],
  ['JPYGBP', '100日元兑英镑', 119],
  ['JPYHKD', '100日元兑港币', 119],
  ['JPYNZD', '100日元兑新西兰元', 119],
  ['JPYSGD', '100日元兑新加坡元', 119],
  ['JPYTRY', '100日元兑土耳其里拉', 119],
  ['JPYUSD', '100日元兑美元', 119],
  ['JPYZAR', '100日元兑南非兰特', 119],
  ['MXNUSD', '墨西哥元兑美元', 119],
  ['NOKEUR', '挪威克朗兑欧元', 119],
  ['NOKUSD', '挪威克朗兑美元', 119],
  ['NZDAUD', '新西兰元兑澳元', 119],
  ['NZDCAD', '新西兰元兑加元', 119],
  ['NZDCHF', '新西兰元兑瑞郎', 119],
  ['NZDEUR', '新西兰元兑欧元', 119],
  ['NZDGBP', '新西兰元兑英镑', 119],
  ['NZDHKD', '新西兰元兑港币', 119],
  ['NZDJPY', '新西兰元兑日元', 119],
  ['NZDSGD', '新西兰元兑新加坡元', 119],
  ['NZDUSD', '新西兰元兑美元', 119],
  ['PLNEUR', '波兰兹罗提兑欧元', 119],
  ['PLNGBP', '波兰兹罗提兑英镑', 119],
  ['PLNUSD', '波兰兹罗提兑美元', 119],
  ['SARUSD', '沙特里亚尔兑美元', 119],
  ['SEKEUR', '瑞典克朗兑欧元', 119],
  ['SEKUSD', '瑞典克朗兑美元', 119],
  ['SGDAUD', '新加坡元兑澳元', 119],
  ['SGDCAD', '新加坡元兑加元', 119],
  ['SGDCHF', '新加坡元兑瑞郎', 119],
  ['SGDEUR', '新加坡元兑欧元', 119],
  ['SGDGBP', '新加坡元兑英镑', 119],
  ['SGDHKD', '新加坡元兑港币', 119],
  ['SGDJPY', '新加坡元兑日元', 119],
  ['SGDNZD', '新加坡元兑新西兰元', 119],
  ['SGDUSD', '新加坡元兑美元', 119],
  ['THBUSD', '泰铢兑美元', 119],
  ['TRYEUR', '土耳其里拉兑欧元', 119],
  ['TRYJPY', '土耳其里拉兑日元', 119],
  ['TRYUSD', '土耳其里拉兑美元', 119],
  ['USDARS', '美元兑阿根廷比索', 119],
  ['USDAUD', '美元兑澳元', 119],
  ['USDBRL', '美元兑巴西雷亚尔', 119],
  ['USDCAD', '美元兑加元', 119],
  ['USDCHF', '美元兑瑞郎', 119],
  ['USDCZK', '美元兑捷克克朗', 119],
  ['USDDKK', '美元兑丹麦克朗', 119],
  ['USDEUR', '美元兑欧元', 119],
  ['USDGBP', '美元兑英镑', 119],
  ['USDHKD', '美元兑港币', 119],
  ['USDHUF', '美元兑匈牙利福林', 119],
  ['USDIDR', '美元兑印尼卢比', 119],
  ['USDINR', '美元兑印度卢比', 119],
  ['USDJPY', '美元兑日元', 119],
  ['USDKRW', '美元兑韩元', 119],
  ['USDMXN', '美元兑墨西哥元', 119],
  ['USDNOK', '美元兑挪威克朗', 119],
  ['USDNZD', '美元兑新西兰元', 119],
  ['USDPLN', '美元兑波兰兹罗提', 119],
  ['USDRUB', '美元兑俄罗斯卢布', 119],
  ['USDSAR', '美元兑沙特里亚尔', 119],
  ['USDSEK', '美元兑瑞典克朗', 119],
  ['USDSGD', '美元兑新加坡元', 119],
  ['USDTHB', '美元兑泰铢', 119],
  ['USDTRY', '美元兑土耳其里拉', 119],
  ['USDZAR', '美元兑南非兰特', 119],
  ['ZARCHF', '南非兰特兑瑞郎', 119],
  ['ZAREUR', '南非兰特兑欧元', 119],
  ['ZARGBP', '南非兰特兑英镑', 119],
  ['ZARJPY', '南非兰特兑日元', 119],
  ['ZARUSD', '南非兰特兑美元', 119],
  ['AUDCNH', '澳元兑离岸人民币', 133],
  ['CADCNH', '加元兑离岸人民币', 133],
  ['CHFCNH', '瑞士法郎兑离岸人民币', 133],
  ['CNHAUD', '离岸人民币兑澳元', 133],
  ['CNHCAD', '离岸人民币兑加元', 133],
  ['CNHCHF', '离岸人民币兑瑞士法郎', 133],
  ['CNHEUR', '离岸人民币兑欧元', 133],
  ['CNHGBP', '离岸人民币兑英镑', 133],
  ['CNHHKD', '离岸人民币兑港币', 133],
  ['CNHJPY', '离岸人民币兑日元', 133],
  ['CNHNZD', '离岸人民币兑新西兰元', 133],
  ['CNHSGD', '离岸人民币兑新加坡元', 133],
  ['CNHUSD', '离岸人民币兑美元', 133],
  ['EURCNH', '欧元兑离岸人民币', 133],
  ['GBPCNH', '英镑兑离岸人民币', 133],
  ['HKDCNH', '港币兑离岸人民币', 133],
  ['JPYCNH', '100日元兑离岸人民币', 133],
  ['NZDCNH', '新西兰元兑离岸人民币', 133],
  ['SGDCNH', '新加坡元兑离岸人民币', 133],
  ['USDCNH', '美元兑离岸人民币', 133],
];

export const FOREX_PAIRS = PAIRS_RAW.map(([code, name, market]) => ({
  code, name, market, symbol: `${code}${FX_SUFFIX}`,
}));
const BY_CODE = new Map(FOREX_PAIRS.map((p) => [p.code, p]));

/** 首次进入外汇市场的自选：主要直盘 + 两个交叉盘 + 离岸人民币 */
export const FOREX_DEFAULT_WATCH = [
  'EURUSD', 'USDJPY', 'GBPUSD', 'USDCHF', 'AUDUSD', 'USDCAD',
  'EURJPY', 'GBPJPY', 'USDCNH', 'EURCNH',
].map((c) => `${c}${FX_SUFFIX}`);

export const isForexSymbol = (s) => /\.FX$/i.test(String(s || ''));
export const fxCodeOf = (s) => String(s || '').replace(/\.FX$/i, '').toUpperCase();
export const fxSymbolOf = (code) => `${String(code || '').toUpperCase()}${FX_SUFFIX}`;

/** 东财 secid：表内按市场号，表外（用户手输代码）按 CNH 规则兜底 */
export function fxSecidOf(symbol) {
  const code = fxCodeOf(symbol);
  const hit = BY_CODE.get(code);
  const market = hit ? hit.market : (/CNH/.test(code) ? 133 : 119);
  return `${market}.${code}`;
}

/** 中文名：表内用东财原名，表外按币种拼一个 */
const CURRENCY_CN = {
  AUD: '澳元', CAD: '加元', CHF: '瑞郎', CNH: '离岸人民币', CZK: '捷克克朗',
  DKK: '丹麦克朗', EUR: '欧元', GBP: '英镑', HKD: '港币', HUF: '匈牙利福林',
  JPY: '日元', NOK: '挪威克朗', NZD: '新西兰元', PLN: '波兰兹罗提',
  SEK: '瑞典克朗', SGD: '新加坡元', THB: '泰铢', TRY: '土耳其里拉',
  USD: '美元', ZAR: '南非兰特', XAU: '黄金', XAG: '白银',
};
export function fxNameOf(code) {
  const c = String(code || '').toUpperCase();
  const hit = BY_CODE.get(c);
  if (hit) return hit.name;
  const a = c.slice(0, 3);
  const b = c.slice(3);
  return `${CURRENCY_CN[a] || a}兑${CURRENCY_CN[b] || b}`;
}

/** EURUSD → EUR/USD；6 位以外的代码原样返回 */
export function fxDisplayCode(code) {
  const c = String(code || '').toUpperCase();
  return c.length === 6 ? `${c.slice(0, 3)}/${c.slice(3)}` : c;
}

/** 北京时间字符串 → UTC 秒（东财外汇与股票同一口径） */
export function fxTimeSec(str) {
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2}))?/.exec(String(str || ''));
  if (!m) return NaN;
  return Math.floor(Date.UTC(+m[1], +m[2] - 1, +m[3], +(m[4] || 0) - 8, +(m[5] || 0)) / 1000);
}

/** 东财 K 线一行 → bar。字段序 日期,开,收,高,低,量,额,振幅 */
export function parseEmForexLine(line) {
  const p = String(line || '').split(',');
  if (p.length < 5) return null;
  const t = fxTimeSec(p[0]);
  const o = +p[1]; const c = +p[2]; const h = +p[3]; const l = +p[4];
  if (!Number.isFinite(t) || ![o, c, h, l].every((x) => Number.isFinite(x) && x > 0)) return null;
  return { t, o, h: Math.max(h, o, c), l: Math.min(l, o, c), c, v: +p[5] || 0 };
}

/**
 * 新浪外汇日线 JSONP → bars。
 * 载荷形如：var _d("1986-05-07,0.98460,0.98070,0.98690,0.98460,|2026-11-06,...");
 * 字段序 date,open,low,high,close（每行末尾还有一个空字段）。
 */
export function parseSinaForexDay(text) {
  const src = String(text || '');
  // 只取 JSONP 回调里的载荷；原来的 /"([\s\S]*)"/ 是贪婪匹配，
  // 载荷后面再出现一对引号就会把无关内容一起吞进来
  const m = /[\w$]+\("([\s\S]*?)"\)/.exec(src);
  if (!m) return [];
  const out = [];
  for (const row of m[1].split('|')) {
    const p = row.trim().split(',');
    if (p.length < 5) continue;
    const t = fxTimeSec(p[0]);
    const o = +p[1]; const l = +p[2]; const h = +p[3]; const c = +p[4];
    if (!Number.isFinite(t) || ![o, c, h, l].every((x) => Number.isFinite(x) && x > 0)) continue;
    out.push({
      t, o, c, v: 0,
      h: Math.max(h, o, c, l),
      l: Math.min(l, o, c, h),
    });
  }
  return out.sort((a, b) => a.t - b.t);
}

/** 主流货币对：搜「欧元」「美元」时要排在边缘交叉盘前面，否则会被 40 个同名结果淹没 */
const MAJOR_ORDER = new Map(FOREX_DEFAULT_WATCH.map((s, i) => [s.replace(/\.FX$/i, ''), i]));

/** 搜索用的归一化：EUR/USD、eur-usd、eur usd 都归成 EURUSD */
export function normalizeForexQuery(q) {
  return String(q || '').trim().toUpperCase()
    .replace(/\.FX$/i, '')
    .replace(/[\s/\-_.]/g, '');
}

/**
 * 本地品种搜索：代码 / 中文名 / 显示写法都可命中。
 * 返回 [{ symbol, code, base, quote, name, secid }]，与 feed.js 的 search 结果同形。
 */
export function searchForexPairs(q, limit = 40) {
  const norm = normalizeForexQuery(q);
  const raw = String(q || '').trim();
  if (!raw) {
    return FOREX_DEFAULT_WATCH.map((symbol) => {
      const code = fxCodeOf(symbol);
      const hit = BY_CODE.get(code);
      return {
        symbol, code, base: fxDisplayCode(code), quote: '外汇',
        name: hit ? hit.name : fxNameOf(code), secid: fxSecidOf(symbol),
      };
    });
  }
  const rows = FOREX_PAIRS.filter((p) => {
    if (norm && (p.code.includes(norm) || fxDisplayCode(p.code).includes(norm))) return true;
    return raw && p.name.includes(raw);
  });
  rows.sort((a, b) => {
    const rank = (p) => (p.code === norm ? 0
      : (MAJOR_ORDER.has(p.code) ? 1
        : (p.code.startsWith(norm) ? 2 : (p.name.startsWith(raw) ? 3 : 4))));
    const d = rank(a) - rank(b);
    if (d) return d;
    const oa = MAJOR_ORDER.get(a.code);
    const ob = MAJOR_ORDER.get(b.code);
    if (oa !== undefined && ob !== undefined) return oa - ob;
    return a.code.length - b.code.length || a.code.localeCompare(b.code);
  });
  return rows.slice(0, limit).map((p) => ({
    symbol: p.symbol, code: p.code, base: fxDisplayCode(p.code), quote: '外汇',
    name: p.name, secid: `${p.market}.${p.code}`,
  }));
}
