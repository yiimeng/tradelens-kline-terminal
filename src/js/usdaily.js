/* 美股日线取数（国内可达方案）
 *
 * 资金流页有两处要美股 ETF 日线：悬停迷你 K 线、S&P 500 市场宽度。
 * 两边原来各写一份、都走 Yahoo —— 而 Yahoo 在国内基本必挂（429 或直接连不上），
 * 于是迷你图整片「无数据」、市场宽度卡在 0%。
 *
 * 现在统一走这里：
 *   1) 新浪  US_MinKService.getDailyK —— 国内直连，一次请求返回全部历史
 *            （SPY 到 2001 年共 6 千多根），ETF 覆盖齐全，做主力
 *   2) 东财  feed.js 的 Eastmoney —— 内部还带腾讯 fqkline 兜底
 *
 * 时间口径统一成**北京 00:00**（= UTC 前一日 16:00），和 feed.js 的 emTime /
 * txTimeDay 一致。这点很关键：新浪给的只是 "2026-10-26" 这种美东交易日日期，
 * 如果一边按 UTC 00:00 落桶、一边按北京 00:00 落桶，按日对齐会整体错一天，
 * 成对相对强弱、板块等权这些混源计算就全歪了。
 */

import { PROVIDERS } from './feed.js';

const SINA = 'https://stock.finance.sina.com.cn/usstock/api/jsonp.php';

/** 文本请求：桌面端走主进程（受白名单约束），浏览器端直连 */
async function getText(url) {
  if (window.native && window.native.apiGet) {
    const res = await window.native.apiGet(url);
    if (!res || !res.ok) throw new Error(`HTTP ${res ? res.status : 0}`);
    return res.body;
  }
  const r = await fetch(url);
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return r.text();
}

/** "2026-10-26" → 北京当天 00:00 的 UTC 秒（与 feed.js 的 emTime 同口径） */
export function usDayToSec(str) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(str));
  if (!m) return null;
  return Math.floor(Date.UTC(+m[1], +m[2] - 1, +m[3], -8) / 1000);
}

/**
 * 新浪美股日线。
 *
 * 返回是 JSONP：`/*<script>location.href='//sina.com';<\/*script>*\/ var _SPY=([...])`，
 * 前面那行脚本里也有 `=`，所以正则要从 `=(` 后面紧跟 `[` 的位置切，别贪到别处。
 *
 * @param {string} ticker 纯代码（SPY / VNQ / XLK…），不带 .US 后缀
 * @param {number} [keep] >0 时只保留最后 N 根
 */
export async function fetchSinaDaily(ticker, keep = 0) {
  const t = encodeURIComponent(String(ticker).toUpperCase());
  const url = `${SINA}/var%20_${t}=/US_MinKService.getDailyK?symbol=${t}&___qn=3`;
  const text = await getText(url);
  const m = /=\s*\(\s*(\[[\s\S]*\])\s*\)/.exec(text);
  if (!m) throw new Error('sina 返回格式不对');

  const rows = JSON.parse(m[1]);
  const out = [];
  for (const r of rows) {
    const t0 = usDayToSec(r.d);
    const c = +r.c;
    if (!t0 || !Number.isFinite(c)) continue;
    out.push({
      t: t0,
      o: Number.isFinite(+r.o) ? +r.o : c,
      h: Number.isFinite(+r.h) ? +r.h : c,
      l: Number.isFinite(+r.l) ? +r.l : c,
      c,
      v: Number.isFinite(+r.v) ? +r.v : 0,
    });
  }
  if (!out.length) throw new Error('sina 空数据');
  out.sort((a, b) => a.t - b.t);
  return keep > 0 ? out.slice(-keep) : out;
}

/**
 * 对外统一入口：新浪 → 东财（东财内部还会落腾讯）。
 *
 * @param {string} ticker 纯代码；也接受 `SPY.US` 这种带后缀的写法（会自动剥掉）
 * @param {object} [opts]
 * @param {number} [opts.keep] 只保留最后 N 根；0 = 全历史
 * @returns {Promise<Array<{t:number,o:number,h:number,l:number,c:number,v:number}>>}
 */
export async function fetchUsDaily(ticker, { keep = 0 } = {}) {
  const raw = String(ticker).toUpperCase();

  // 「BTC-USD」「ETH-USDT」这类不是美股 ticker，是加密对。
  // 以前直接拼成 `BTC-USD.US` 去查美股，必然查不到 —— 资金流页 ahr999 浮层里的
  // BTC 价格曲线就是这么丢的（overlay 写的是 BTC-USD）。
  const cm = /^([A-Z0-9]{2,12})[-/_]?USD(T)?$/.exec(raw);
  if (cm) {
    try {
      const bars = await PROVIDERS.lbank.klines(`${cm[1]}USDT`, '1d', keep > 0 ? keep : 400);
      if (bars && bars.length) return bars;
    } catch { /* 落回下面美股那条链 */ }
  }

  const code = raw.replace(/\.US$/, '');

  try {
    return await fetchSinaDaily(code, keep);
  } catch { /* 新浪偶发抽风，换东财 */ }

  // 东财的 lmt 是交易日根数；要给全历史就传一个大数（接口上限 2000 根 ≈ 8 年）
  const bars = await PROVIDERS.eastmoney.klines(`${code}.US`, '1d', keep > 0 ? keep : 2000);
  if (!bars || !bars.length) throw new Error(`${code} 无日线`);
  return bars;
}
