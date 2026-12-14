/* 贵金属标的目录（放在「指数」市场的自选分组里，不占一级 tab）。
 *
 * 数据源分工（2026-11-20 实测）：
 *   · 东财 101.*：COMEX 黄金/白银/铜连续，1m~1M 全周期，批量报价带涨跌幅
 *   · 新浪 GlobalFuturesService：现货黄金 XAU / 现货白银 XAG 日线自 2006 年起，
 *     布伦特 OIL 自 2016 年起；hq.sinajs.cn 的 hf_* 给实时价。**没有可用的分钟线接口**，
 *     所以这一路标的只开放日线及以上。
 *   · 东财 101.* 没有原油合约；**WTI 在 102.CL00Y**（NYMEX 原油连续，
 *     1m/5m/15m/30m/1h/1d/1w/1M 全周期）+ ulist.np 实时报价。
 *
 * 本文件不碰 DOM，解析函数可直接单测。
 */

export const METAL_SUFFIX = /\.MT$/i;

export const METALS = [
  {
    code: 'GC00Y', symbol: 'GC00Y.MT', name: 'COMEX黄金', short: '黄金',
    src: 'em', secid: '101.GC00Y', digits: 1, aliases: 'hj huangjin gold comex',
  },
  {
    code: 'SI00Y', symbol: 'SI00Y.MT', name: 'COMEX白银', short: '白银',
    src: 'em', secid: '101.SI00Y', digits: 3, aliases: 'by baiyin silver comex',
  },
  {
    code: 'HG00Y', symbol: 'HG00Y.MT', name: 'COMEX铜', short: '铜',
    src: 'em', secid: '101.HG00Y', digits: 4, aliases: 'tong copper comex',
  },
  {
    code: 'XAU', symbol: 'XAU.MT', name: '伦敦金（现货黄金）', short: '伦敦金',
    src: 'sina', sina: 'XAU', digits: 2, aliases: 'xau hj huangjin gold spot',
  },
  {
    code: 'XAG', symbol: 'XAG.MT', name: '伦敦银（现货白银）', short: '伦敦银',
    src: 'sina', sina: 'XAG', digits: 3, aliases: 'xag by baiyin silver spot',
  },
  {
    // 东财 102.CL00Y：NYMEX 原油连续，1m~1M 全周期（101 段没有这个合约）
    code: 'CL', symbol: 'CL.MT', name: 'WTI原油（NYMEX）', short: 'WTI原油',
    src: 'em', secid: '102.CL00Y', digits: 2, venue: 'NYMEX',
    aliases: 'cl wti yuanyou crude oil ny',
  },
  {
    // 新浪 GlobalFuturesService 的 CL：纽约原油连续，日线自 1996-12-04（7693 根），
    // 当天仍在更新；东财 102.CL00Y 只从 2021-05 起，长历史要靠这一路。
    // 新浪没有外盘分钟接口，所以只开放日线及以上（与 XAU / OIL 同口径）。
    code: 'USOIL', symbol: 'USOIL.MT', name: 'WTI原油（现货）', short: 'WTI现货',
    src: 'sina', sina: 'CL', digits: 2,
    aliases: 'cl wti usoil yuanyou crude oil spot xianhuo',
  },
  {
    code: 'OIL', symbol: 'OIL.MT', name: '布伦特原油', short: '布伦特原油',
    src: 'sina', sina: 'OIL', digits: 3, aliases: 'oil brent bulunte yuanyou crude',
  },
];

export const METAL_DEFAULT_WATCH = METALS.map((m) => m.symbol);

const BY_SYMBOL = new Map(METALS.map((m) => [m.symbol, m]));
const BY_CODE = new Map(METALS.map((m) => [m.code, m]));

export function isMetalSymbol(symbol) {
  return METAL_SUFFIX.test(String(symbol || ''));
}

export function metalCodeOf(symbol) {
  const s = String(symbol || '');
  return BY_SYMBOL.get(s.toUpperCase()) ? BY_SYMBOL.get(s.toUpperCase()).code
    : (METAL_SUFFIX.test(s) ? s.replace(METAL_SUFFIX, '').toUpperCase() : '');
}

export function metalOf(symbol) {
  return BY_SYMBOL.get(String(symbol || '').toUpperCase()) || BY_CODE.get(String(symbol || '').toUpperCase()) || null;
}

export function metalNameOf(symbol) {
  const m = metalOf(symbol);
  return m ? m.name : metalCodeOf(symbol);
}

/** 自选列表显示中文名，不再显示 GC00Y.MT 这种内部代码 */
export function metalDisplayOf(symbol) {
  const m = metalOf(symbol);
  return m ? m.short : metalCodeOf(symbol);
}

export function metalSecidOf(symbol) {
  const m = metalOf(symbol);
  return m && m.secid ? m.secid : '';
}

export function metalSinaOf(symbol) {
  const m = metalOf(symbol);
  return m && m.src === 'sina' ? m.sina : '';
}

/** 图例/搜索里的来源标签：黄金白银是现货，原油是外盘期货 */
export function metalVenueLabel(symbolOrRow) {
  const m = typeof symbolOrRow === 'string' ? metalOf(symbolOrRow) : symbolOrRow;
  if (!m) return '';
  if (m.src === 'em') return '东财期货';
  return m.code === 'OIL' ? '新浪外盘' : '新浪现货';
}

/** 现货没有分钟线；期货与股票一样全周期 */
export function metalSupportsInterval(symbol, interval) {
  const m = metalOf(symbol);
  if (!m) return false;
  if (m.src === 'sina') return ['1d', '1w', '1M'].includes(interval);
  return ['1m', '5m', '15m', '30m', '1h', '1d', '1w', '1M'].includes(interval);
}

/** 本地静态搜索：品种只有 5 个，没必要走服务端联想（东财 type=14 对「黄金」只回板块） */
export function searchMetals(query, limit = 20) {
  const q = String(query || '').trim().toUpperCase().replace(/[\s/\-_]/g, '');
  const rows = q
    ? METALS.filter((m) => m.symbol.includes(q) || m.code.includes(q)
      || m.name.includes(String(query || '')) || m.aliases.includes(q.toLowerCase()))
    : METALS;
  return rows.slice(0, limit).map((m) => ({
    symbol: m.symbol,
    base: m.name,
    quote: metalVenueLabel(m) === '新浪外盘' ? '外盘'
      : (m.src === 'sina' ? '现货' : (m.venue || 'COMEX')),
    name: m.name,
    kind: 'metal',
  }));
}

/** 新浪日线：JSONP `var _data=([...]);`，date 为 yyyy-mm-dd，OHLC 是字符串 */
export function parseSinaMetalDaily(text) {
  const m = /\(?\s*\[([\s\S]*)\]\s*\)?\s*;?\s*$/.exec(String(text || '').trim());
  if (!m) return [];
  let rows;
  try { rows = JSON.parse(`[${m[1]}]`); } catch { return []; }
  return rows
    .map((r) => {
      const t = Date.parse(`${r.date}T00:00:00+08:00`);
      return Number.isFinite(t)
        ? { t: Math.floor(t / 1000), o: +r.open, h: +r.high, l: +r.low, c: +r.close, v: +r.volume || 0 }
        : null;
    })
    .filter((b) => b && b.t && Number.isFinite(b.c) && b.c > 0)
    .sort((a, b) => a.t - b.t);
}

/** 现货日线 → 周线 / 月线，t 取桶内最后一根（与项目里日线聚合口径一致） */
export function aggregateMetalDaily(daily, interval) {
  if (interval === '1d') return daily;
  const out = [];
  let cur = null;
  let key = '';
  for (const b of daily) {
    const d = new Date((b.t + 8 * 3600) * 1000);
    let k;
    if (interval === '1M') {
      k = `${d.getUTCFullYear()}-${d.getUTCMonth()}`;
    } else {
      const back = (d.getUTCDay() + 6) % 7;
      const m = new Date(d.getTime() - back * 86400000);
      k = `${m.getUTCFullYear()}-${m.getUTCMonth()}-${m.getUTCDate()}`;
    }
    if (!cur || k !== key) {
      if (cur) out.push(cur);
      cur = { ...b };
      key = k;
    } else {
      cur.h = Math.max(cur.h, b.h);
      cur.l = Math.min(cur.l, b.l);
      cur.c = b.c;
      cur.v += b.v;
      cur.t = b.t;
    }
  }
  if (cur) out.push(cur);
  return out;
}

/** 新浪 hf_XAU / hf_XAG 实时报价：字段 0=现价、7=昨收、8=今开 */
export function parseSinaMetalQuote(text, symbol) {
  const m = /="([^"]*)"/.exec(String(text || ''));
  if (!m) return null;
  const f = m[1].split(',');
  const price = +f[0];
  const prev = +f[7];
  if (!Number.isFinite(price) || price <= 0) return null;
  return {
    symbol,
    price,
    changePct: Number.isFinite(prev) && prev > 0 ? (price / prev - 1) * 100 : 0,
    volume: 0,
  };
}
