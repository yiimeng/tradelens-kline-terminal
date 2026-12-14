/* 股票数据源单测：东财 + 腾讯兜底的口径回归。
 *
 * 背景：腾讯 fqkline 的 end 参数只认 yyyy-mm-dd（带横杠），传东财那种 compact 的
 * yyyymmdd 会返回 {"msg":"param error"}；而东财被墙时全靠腾讯兜底，格式错一条
 * 就整条链路取不到数（曾导致 suite9 两条股票用例回归）。这里用假网络锁死：
 *   · 腾讯日线 URL 的 end 必须带横杠
 *   · 东财可达时不该碰腾讯
 *   · 东财失败（抛错 / 返回空）都要能兜底
 *   · 分钟线 mkline 不支持分页，URL 里 end 槽必须留空
 *   · 时区口径：日线落北京 00:00 = UTC 16:00
 *
 * 跑法：node test/unit-stock-feed.mjs
 */
import { PROVIDERS, fetchRange, providerIdOf, isStockSymbol, stockSupportsInterval, marketTagOf, searchSymbols, _resetEmCache } from '../src/js/feed.js';

const R = [];
const test = (name, fn) => {
  try {
    const r = fn();
    R.push({ name, pass: r === undefined ? true : !!r.pass, info: r === undefined ? '' : (r.info || '') });
  } catch (e) {
    R.push({ name, pass: false, info: 'EXCEPTION: ' + e.message });
  }
};

/* ----------------------------------------------------------- 假环境 */

const urls = [];
let emMode = 'ok';           // 'ok' | 'throw' | 'empty'
globalThis.window = {
  native: {
    apiGet: async (url) => {
      urls.push(url);
      if (url.includes('push2his.eastmoney.com')) {
        if (emMode === 'throw') throw new Error('HTTP 0');           // 东财被墙
        if (emMode === 'empty') return { ok: true, status: 200, body: JSON.stringify({ data: { klines: [] } }) };
        return { ok: true, status: 200, body: JSON.stringify({ data: { klines: EM_KLINES } }) };
      }
      if (url.includes('web.ifzq.gtimg.cn')) {
        const days = /,day,,,/.test(url) ? TX_DAYS_FIXED : txDaysFor(url);
        return { ok: true, status: 200, body: JSON.stringify({ code: 0, msg: '', data: { sh600519: { qfqday: days } } }) };
      }
      if (url.includes('ifzq.gtimg.cn')) {
        return { ok: true, status: 200, body: JSON.stringify({ code: 0, msg: '', data: { sh600519: { m5: TX_M5 } } }) };
      }
      if (url.includes('searchapi.eastmoney.com')) {
        // 东财联想：搜 dxy 只会命中「大西洋」（拼音 DXY），搜「美元指数」才给 100.UDI
        const q = decodeURIComponent(url);
        const data = /input=dxy/i.test(q)
          ? [{ Code: '600558', Name: '大西洋', QuoteID: '1.600558', JYS: '2', MktNum: '1' }]
          : [{ Code: 'UDI', Name: '美元指数', QuoteID: '100.UDI', JYS: 'QQZS', MktNum: '100' }];
        return { ok: true, status: 200, body: JSON.stringify({ QuotationCodeTable: { Data: data } }) };
      }
      throw new Error('未预期的 URL ' + url);
    },
  },
};

// 东财口径：日期,开,收,高,低,量,额（注意开收高的顺序）
const EM_KLINES = [
  '2026-10-21,1600,1610,1620,1590,1000,1600000',
  '2026-10-22,1610,1620,1630,1600,1100,1780000',
];
// 腾讯日线口径：日期,开,收,高,低,量。桩按 URL 里的 end 日期动态生成
// 「end 之前最近 3 个交易日」，模拟真实翻页语义（可以无限往前翻）
function txDaysFor(url) {
  const m = /,day,,(\d{4}-\d{2}-\d{2})?,/.exec(url);
  const end = m && m[1];
  if (!end) return [];   // 不带 end 的调用走不到动态生成，用固定样本
  const out = [];
  const d = new Date(end + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() - 1);
  while (out.length < 3) {
    const wd = d.getUTCDay();
    if (wd !== 0 && wd !== 6) {
      const ds = d.toISOString().slice(0, 10);
      out.push([ds, '1600.00', '1610.00', '1620.00', '1590.00', '1000.000']);
    }
    d.setUTCDate(d.getUTCDate() - 1);
    if (d.getUTCFullYear() < 2020) break;
  }
  return out;
}
/** 不带 end 时的固定样本（图表首屏 / 轮询路径） */
const TX_DAYS_FIXED = [
  ['2026-10-21', '1600.00', '1610.00', '1620.00', '1590.00', '1000.000'],
  ['2026-10-22', '1610.00', '1620.00', '1630.00', '1600.00', '1100.000'],
];
// 腾讯分钟线口径：yyyymmddHHMM,开,收,高,低,量
const TX_M5 = [
  ['202610221400', '1600.00', '1610.00', '1620.00', '1590.00', '100.000'],
  ['202610221405', '1610.00', '1620.00', '1630.00', '1600.00', '110.000'],
];

const EAST = PROVIDERS.eastmoney;
const END_SEC = Math.floor(Date.UTC(2026, 9, 23, 0, 0, 0) / 1000);   // 2026-10-23 00:00 UTC
const txUrls = () => urls.filter((u) => u.includes('gtimg.cn'));
const emUrls = () => urls.filter((u) => u.includes('push2his.eastmoney.com'));

const tests = [];
const add = (name, fn) => tests.push({ name, fn });

/* ---------------------------------------------------------------- 用例 */

add('东财可达时直接用它，不碰腾讯', async () => {
  urls.length = 0;
  emMode = 'ok';
  const bars = await EAST.klines('600519.SH', '1d', 100, END_SEC);
  // 日线现在会额外扫一遍拆股事件（fqt=0 全量，见 feed.js 的 emSplitEvents），
  // 所以东财请求次数 >= 1 都算正常；关键是**一次腾讯都不该碰**
  return {
    pass: bars.length === 2 && emUrls().length >= 1 && txUrls().length === 0
      && bars[1].t === Math.floor(Date.UTC(2026, 9, 22, -8) / 1000)   // 北京 10-22 00:00 = UTC 16:00
      && bars[1].o === 1610 && bars[1].c === 1620 && bars[1].h === 1630 && bars[1].l === 1600,
    info: `东财 ${emUrls().length} 次（含拆股扫描）/ 腾讯 ${txUrls().length} 次，末根 t=${bars[1] && new Date(bars[1].t * 1000).toISOString()}`,
  };
});

add('腾讯日线兜底：end 日期必须带横杠（yyyy-mm-dd）', async () => {
  urls.length = 0;
  emMode = 'throw';   // 东财被墙，强制走腾讯
  const bars = await EAST.klines('600519.SH', '1d', 100, END_SEC);
  const u = txUrls()[0] || '';
  return {
    pass: bars.length === 3 && u.includes(',day,,2026-10-23,') && !u.includes('end=20261023'),
    info: `URL=${u.slice(u.indexOf('param='))} → ${bars.length} 根`,
  };
});

add('腾讯日线兜底：不带 endTime 时 end 槽留空', async () => {
  urls.length = 0;
  emMode = 'throw';
  const bars = await EAST.klines('600519.SH', '1d', 100);
  const u = txUrls()[0] || '';
  return {
    pass: bars.length === 2 && /,day,,,\d+,qfq/.test(u),
    info: `URL=${u.slice(u.indexOf('param='))}`,
  };
});

add('东财返回空 klines 也要能兜底到腾讯', async () => {
  urls.length = 0;
  emMode = 'empty';
  const bars = await EAST.klines('600519.SH', '1d', 100, END_SEC);
  return {
    pass: bars.length === 3 && emUrls().length === 1 && txUrls().length === 1,
    info: `东财空数据 → 腾讯兜底 ${bars.length} 根`,
  };
});

add('两家都不可达时抛出东财的原始错误', async () => {
  urls.length = 0;
  emMode = 'throw';
  // 把腾讯也打死：临时让 apiGet 对所有 gtimg 抛错
  const orig = globalThis.window.native.apiGet;
  globalThis.window.native.apiGet = async (url) => {
    urls.push(url);
    if (url.includes('push2his.eastmoney.com')) throw new Error('HTTP 0');
    throw new Error('tencent down');
  };
  let msg = '';
  try { await EAST.klines('600519.SH', '1d', 100, END_SEC); } catch (e) { msg = e.message; }
  globalThis.window.native.apiGet = orig;
  return { pass: /HTTP 0/.test(msg), info: `错误信息=${msg}` };
});

add('分钟线兜底：mkline 不支持分页，URL 里 end 槽必须留空', async () => {
  urls.length = 0;
  emMode = 'throw';
  const bars = await EAST.klines('600519.SH', '5m', 300, END_SEC);
  const u = txUrls()[0] || '';
  return {
    pass: bars.length === 2 && /mkline\?param=sh600519,m5,,300$/.test(u),
    info: `URL=${u.slice(u.indexOf('param='))} → ${bars.length} 根`,
  };
});

add('分钟线时间戳落在北京 14:00/14:05（UTC 06:00/06:05）', async () => {
  urls.length = 0;
  emMode = 'throw';
  const bars = await EAST.klines('600519.SH', '5m', 300, END_SEC);
  const t0 = bars[0].t;
  return {
    pass: new Date(t0 * 1000).toISOString() === '2026-10-22T06:00:00.000Z',
    info: `首根=${new Date(t0 * 1000).toISOString()}`,
  };
});

add('fetchRange 给东财传的 endTime 是秒（不是毫秒）', async () => {
  urls.length = 0;
  emMode = 'ok';
  // 日线现在走「全量缓存 + 本地切窗口」，不再按 endTime 翻页，所以用 5m 验证游标格式
  await fetchRange(EAST, 'eastmoney', '600519.SH', '5m', END_SEC - 5 * 86400, END_SEC);
  const u = emUrls()[0] || '';
  // end=20261023（北京日期，compact 是东财自己的格式，这里本来就对）
  return {
    pass: u.includes('end=20261023') && u.includes('klt=5'),
    info: `URL=${u.slice(u.indexOf('?'))}`,
  };
});

add('日线走 fqt=0 全量（前复权早期不会变负）', async () => {
  urls.length = 0;
  emMode = 'ok';
  await EAST.klines('600519.SH', '1d', 100, END_SEC);
  const u = emUrls()[0] || '';
  return { pass: u.includes('klt=101') && u.includes('fqt=0'), info: `URL=${u.slice(u.indexOf('?'))}` };
});

add('fetchRange 翻页：腾讯日线按带横杠的 end 往前翻', async () => {
  urls.length = 0;
  emMode = 'throw';
  // 第一页只回 2 根且都早于 from，逼它再翻一页
  const bars = await fetchRange(EAST, 'eastmoney', '600519.SH', '1d', END_SEC - 10 * 86400, END_SEC);
  const ends = txUrls().map((u) => (/,day,,([0-9-]+),/.exec(u) || [])[1]);
  return {
    pass: bars.length === 6 && ends.length === 3 && ends.every((e) => /^\d{4}-\d{2}-\d{2}$/.test(e)),
    info: `翻页 end 序列=${ends.join(' → ')}，共 ${bars.length} 根`,
  };
});

/* 「指数」市场的搜索：以前 seen 集合取自 rows 本身，等于把东财返回的整份结果删掉，
 * 指数市场搜什么都搜不到；美元指数在东财又只能靠「美元指数」四个字命中
 * （联想接口把 DXY 当成「大西洋」的拼音），所以补一条本地别名。 */
add('指数搜索：DXY 命中美元指数（UDI.IDX），且不吞掉东财的其它结果', async () => {
  const rows = await searchSymbols('dxy', 'eastmoney', 'idx');
  const first = rows[0] || {};
  const keep = rows.some((r) => r.symbol === '600558.SH');
  return {
    pass: first.symbol === 'UDI.IDX' && first.base === '美元指数' && keep,
    info: rows.map((r) => r.symbol).join(' '),
  };
});

add('指数搜索：搜「美元指数」时别名与东财结果按 symbol 去重', async () => {
  const rows = await searchSymbols('美元指数', 'eastmoney', 'idx');
  const udi = rows.filter((r) => r.symbol === 'UDI.IDX');
  return { pass: udi.length === 1, info: rows.map((r) => r.symbol).join(' ') };
});

add('路由/股票后缀走东财，加密走当前源', () => {
  const cases = [
    ['AAPL.US', 'gate', 'eastmoney'],
    ['SPY.US', 'binance', 'eastmoney'],
    ['600519.SH', 'binance', 'eastmoney'],
    ['00700.HK', 'binance', 'eastmoney'],
    ['HSI.IDX', 'binance', 'eastmoney'],
    ['BTCUSDT', 'gate', 'gate'],
    ['ETHUSDT', 'binance', 'binance'],
  ];
  const bad = cases.filter(([s, cur, want]) => providerIdOf(s, cur) !== want);
  return {
    pass: bad.length === 0 && isStockSymbol('SPY.US') && !isStockSymbol('BTCUSDT'),
    info: bad.length ? `错: ${bad.map(([s]) => s).join(',')}` : `${cases.length} 个标的全部路由正确`,
  };
});

add('路由/股票只支持日线及以上，标签按市场分', () => {
  const iv = [['SPY.US', '1d', true], ['SPY.US', '1w', true], ['SPY.US', '15m', false], ['BTCUSDT', '15m', true]];
  const bad = iv.filter(([s, i, want]) => stockSupportsInterval(s, i) !== want);
  const tags = [['QQQ.US', '美股'], ['600519.SH', 'A股'], ['00700.HK', '港股'], ['BTCUSDT', '加密'], ['NDX.IDX', '指数']];
  const badTag = tags.filter(([s, t]) => marketTagOf(s) !== t);
  return {
    pass: bad.length === 0 && badTag.length === 0,
    info: `周期限制 ${iv.length - bad.length}/${iv.length} · 标签 ${tags.length - badTag.length}/${tags.length}`,
  };
});

/* ----------------------------------------------------------- 运行 */

for (const t of tests) {
  _resetEmCache();   // 日线全量/拆股缓存在用例之间必须隔离，否则「东财被墙」会命中上一条的缓存
  try {
    const r = await t.fn();
    R.push({ name: t.name, pass: !!r.pass, info: r.info || '' });
  } catch (e) {
    R.push({ name: t.name, pass: false, info: 'EXCEPTION: ' + e.message });
  }
}

const pass = R.filter((x) => x.pass).length;
const failed = R.filter((x) => !x.pass);
for (const f of failed) console.log(`FAIL ${f.name} | ${f.info}`);
for (const x of R) if (x.pass) console.log(`ok   ${x.name} | ${x.info}`);
console.log(`\ntotal ${R.length} pass ${pass} fail ${failed.length}`);
process.exit(failed.length ? 1 : 0);
