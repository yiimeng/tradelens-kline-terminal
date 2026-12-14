/* TradeLens Mobile · 外汇品种表与解析
 *
 * 与桌面版 src/js/forex.js 同源（品种表从该文件导出后固化），移动端自包含，
 * 不跨目录引用桌面代码。东财外汇：119.* 145 个 + 133.* 离岸人民币 20 个。
 *
 * 东财 K 线字段 date,open,close,high,low,volume；新浪日线 JSONP 字段
 * date,open,low,high,close —— 两者顺序不同，别混用。
 */

export const FX_PAIRS = [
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

const BY_CODE = new Map(FX_PAIRS.map(([code, name, market]) => [code, { code, name, market }]));

export const fxNameOf = (code) => {
  const c = String(code || '').toUpperCase();
  return (BY_CODE.get(c) || {}).name || c;
};

export const fxDisplayCode = (code) => {
  const c = String(code || '').toUpperCase();
  return c.length === 6 ? `${c.slice(0, 3)}/${c.slice(3)}` : c;
};

export const fxSecidOf = (code) => {
  const c = String(code || '').toUpperCase();
  const hit = BY_CODE.get(c);
  return `${hit ? hit.market : (/CNH/.test(c) ? 133 : 119)}.${c}`;
};

/* 主流货币对优先：搜「欧元」时 EURUSD 要排在 40 个同名交叉盘前面 */
const MAJOR_ORDER = new Map([
  'EURUSD', 'USDJPY', 'GBPUSD', 'USDCHF', 'AUDUSD', 'USDCAD',
  'EURJPY', 'GBPJPY', 'USDCNH', 'EURCNH',
].map((c, i) => [c, i]));

/** 本地离线匹配：代码 / EUR/USD 写法 / 中文名 */
export function matchForex(q, limit = 12) {
  const raw = String(q || '').trim();
  if (!raw) return FX_PAIRS.slice(0, limit);
  // 先去 .FX 后缀再去分隔符：反过来的话 EURUSD.FX 会先变成 EURUSDFX，搜不到
  const norm = raw.toUpperCase().replace(/\.FX$/i, '').replace(/[\s/\-_.]/g, '');
  const rows = FX_PAIRS.filter(([code, name]) => {
    const disp = fxDisplayCode(code);
    return (norm && (code.includes(norm) || disp.includes(norm))) || (raw && name.includes(raw));
  });
  rows.sort((a, b) => {
    const rank = (p) => (p[0] === norm ? 0
      : (MAJOR_ORDER.has(p[0]) ? 1
        : (p[0].startsWith(norm) ? 2 : (p[1].startsWith(raw) ? 3 : 4))));
    const d = rank(a) - rank(b);
    if (d) return d;
    const oa = MAJOR_ORDER.get(a[0]);
    const ob = MAJOR_ORDER.get(b[0]);
    if (oa !== undefined && ob !== undefined) return oa - ob;
    return a[0].length - b[0].length || a[0].localeCompare(b[0]);
  });
  return rows.slice(0, limit);
}

/** 东财/新浪给的都是北京时间字符串，统一减 8 小时转 UTC 秒 */
export function fxTimeSec(str) {
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2}))?/.exec(String(str || ''));
  if (!m) return NaN;
  return Math.floor(Date.UTC(+m[1], +m[2] - 1, +m[3], +(m[4] || 0) - 8, +(m[5] || 0)) / 1000);
}

/** 新浪外汇日线 JSONP → bars（字段 date,open,low,high,close，行以 | 分隔） */
export function parseSinaForexDay(text) {
  const src = String(text || '');
  // 非贪婪匹配到回调的 ")" 结束，避免吞掉载荷之后的其它引号内容
  const m = /[\w$]+\("([\s\S]*?)"\)/.exec(src);
  if (!m) return [];
  const out = [];
  for (const row of m[1].split('|')) {
    const p = row.trim().split(',');
    if (p.length < 5) continue;
    const t = fxTimeSec(p[0]);
    const o = +p[1]; const l = +p[2]; const h = +p[3]; const c = +p[4];
    if (!Number.isFinite(t) || ![o, c, h, l].every((x) => Number.isFinite(x) && x > 0)) continue;
    out.push({ t, o, c, v: 0, h: Math.max(h, o, c, l), l: Math.min(l, o, c, h) });
  }
  return out.sort((a, b) => a.t - b.t);
}

/** 日线 → 周/月（北京日期分桶，t 取桶内最后一个交易日） */
export function aggregateFx(daily, period) {
  const monthly = period === '1M';
  const out = [];
  let cur = null;
  let key = '';
  for (const b of daily) {
    const d = new Date((b.t + 8 * 3600) * 1000);
    let k;
    if (monthly) {
      k = `${d.getUTCFullYear()}-${d.getUTCMonth()}`;
    } else {
      const back = (d.getUTCDay() + 6) % 7;
      const mon = new Date(d.getTime() - back * 86400000);
      k = `${mon.getUTCFullYear()}-${mon.getUTCMonth()}-${mon.getUTCDate()}`;
    }
    if (!cur || k !== key) {
      if (cur) out.push(cur);
      cur = { t: b.t, o: b.o, h: b.h, l: b.l, c: b.c, v: b.v || 0 };
      key = k;
    } else {
      cur.h = Math.max(cur.h, b.h);
      cur.l = Math.min(cur.l, b.l);
      cur.c = b.c;
      cur.v += b.v || 0;
      cur.t = b.t;
    }
  }
  if (cur) out.push(cur);
  return out;
}
