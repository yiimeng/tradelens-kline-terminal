/* 美股盘前 / 盘后价格（只取价格，不取 K 线）。
 *
 * 数据源：新浪财经 `hq.sinajs.cn/list=gb_aapl`（国内直连，0.2s；要带 Referer，主进程已加）。
 * 它把「常规时段收盘」和「延长时段」分成两套字段：
 *   1  常规时段最新价      24 延长时段报价的时间（如 "Nov 03 07:59PM EST"）
 *   21 延长时段最新价      25 常规时段收盘时间（如 "Nov 03 04:00PM EST"）
 *   22 相对常规收盘的涨跌幅%  23 涨跌额
 *   （索引按实测报文对：0 名称 / 1 价 / … / 20 一项占位 / 21 延长价）
 * 盘前（04:00–09:30 ET）和盘后（16:00–20:00 ET）都写在 22~25 这组里，
 * 靠 25 的时间判断属于哪一段；非延长时段（9:30–16:00）直接不显示。
 *
 * 为什么不用它画 K 线：美股分时分钟线取不到延长时段，且跨时段拼接容易错位。
 * 需求只是「在价格标尺上标一条价」，所以这里只回一个价格点。
 */

export const isUsSymbol = (sym) => /\.US$/i.test(String(sym || ''));

/** AAPL.US → gb_aapl */
export function sinaUsCode(symbol) {
  return `gb_${String(symbol || '').replace(/\.US$/i, '').toLowerCase()}`;
}

/** "07:59PM" → 19.98（小时 + 分钟/60） */
export function parseClockAmPm(str) {
  const m = /(\d{1,2}):(\d{2})\s*(AM|PM)/i.exec(String(str || ''));
  if (!m) return null;
  let h = Number(m[1]) % 12;
  if (/PM/i.test(m[3])) h += 12;
  return h + Number(m[2]) / 60;
}

/**
 * 解析 `var hq_str_gb_aapl="..."` 里的字段。
 * @returns {{price:number, pct:number, chg:number, session:'盘前'|'盘后', at:string, regular:number}|null}
 *   没有延长时段报价时返回 null（常规时段、或数据没更新都算）。
 */
export function parseSinaUsQuote(text) {
  const m = /="([^"]*)"/.exec(String(text || ''));
  if (!m) return null;
  const f = m[1].split(',');
  if (f.length < 26) return null;

  const regular = Number(f[1]);
  const price = Number(f[21]);
  const at = String(f[24] || '').trim();
  if (!Number.isFinite(price) || price <= 0) return null;
  if (!at) return null;

  // 只有延长时段才有意义：盘中（9:30–16:00）那份时间不在这里，价格通常也是 0
  const clock = parseClockAmPm(at);
  if (clock == null) return null;
  let session = null;
  if (clock >= 16) session = '盘后';
  else if (clock < 9.5) session = '盘前';
  if (!session) return null;

  const pct = Number(f[22]);
  const chg = Number(f[23]);
  return {
    price,
    pct: Number.isFinite(pct) ? pct : 0,
    chg: Number.isFinite(chg) ? chg : 0,
    session,
    at,
    regular: Number.isFinite(regular) ? regular : 0,
  };
}

/** 拉一把（失败返回 null，不抛：盘前盘后价只是锦上添花，不能影响主图） */
export async function loadUsExtended(symbol) {
  if (!isUsSymbol(symbol)) return null;
  const url = `https://hq.sinajs.cn/list=${sinaUsCode(symbol)}`;
  try {
    let body;
    if (window.native && window.native.apiGet) {
      const res = await window.native.apiGet(url);
      if (!res.ok) return null;
      body = res.body;
    } else {
      const res = await fetch(url, { headers: { Referer: 'https://finance.sina.com.cn' } });
      if (!res.ok) return null;
      body = await res.text();
    }
    return parseSinaUsQuote(body);
  } catch {
    return null;
  }
}
