/* 贵金属单测：标的目录、新浪日线/报价解析、东财期货 K 线、指数市场搜索混排。
 *
 * 数据源分工（2026-11-20 实测）：
 *   · 东财 101.GC00Y / SI00Y / HG00Y：1m~1M 全周期 + 批量报价
 *   · 新浪 XAU / XAG：2006 年起日线 + hf_ 实时价，但没有分钟线接口
 *
 * 跑法：node test/unit-metal.mjs
 */
import {
  PROVIDERS, searchSymbols, providerIdOf, marketTagOf, isStockSymbol,
} from '../src/js/feed.js';
import {
  METALS, METAL_DEFAULT_WATCH, isMetalSymbol, metalCodeOf, metalOf, metalNameOf,
  metalDisplayOf, metalSecidOf, metalSinaOf, metalSupportsInterval, searchMetals,
  parseSinaMetalDaily, aggregateMetalDaily, parseSinaMetalQuote,
} from '../src/js/metal.js';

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

const urls = [];
const SINA_DAILY = `/*<script>location.href='//sina.com';*/
var _data=([{"date":"2026-11-18","open":"3728.040","high":"3758.420","low":"3620.110","close":"3625.010","volume":"0","position":"0","s":"0.000"},{"date":"2026-11-19","open":"3628.880","high":"3636.630","low":"3517.330","close":"3625.010","volume":"0","position":"0","s":"0.000"},{"date":"2026-11-24","open":"3630.000","high":"3660.000","low":"3600.000","close":"3640.000","volume":"0","position":"0","s":"0.000"}]);`;

globalThis.window = {
  native: {
    apiGet: async (url) => {
      urls.push(url);
      if (url.includes('searchapi.eastmoney.com')) {
        return { ok: true, status: 200, body: JSON.stringify({ QuotationCodeTable: { Data: [] } }) };
      }
      if (url.includes('GlobalFuturesService.getGlobalFuturesDailyKLine')) {
        return { ok: true, status: 200, body: SINA_DAILY };
      }
      if (url.includes('hq.sinajs.cn/list=hf_')) {
        return {
          ok: true,
          status: 200,
          body: 'var hq_str_hf_XAU="3518.62,3625.010,3518.62,3518.97,3636.63,3517.00,13:13:00,3625.01,3628.88,0,0,0,2026-11-20,伦敦金现货";\n'
            + 'var hq_str_hf_XAG="41.23,42.847,41.23,41.29,43.21,41.15,13:13:00,42.85,43.03,0,0,0,2026-11-20,伦敦银现货";\n'
          + 'var hq_str_hf_OIL="92.485,0,92.450,92.460,92.890,91.890,14:49:22,91.980,92.380,0,0,0,2026-11-20,布伦特原油";',
        };
      }
      if (url.includes('ulist.np/get')) {
        return {
          ok: true,
          status: 200,
          body: JSON.stringify({ data: { diff: [
            { f2: 3526.3, f3: -4.32, f12: 'GC00Y', f13: 101, f14: 'COMEX黄金' },
            { f2: 41.165, f3: -7.2, f12: 'SI00Y', f13: 101, f14: 'COMEX白银' },
            { f2: 83.01, f3: 0.69, f12: 'CL00Y', f13: 102, f14: 'NYMEX原油' },
          ] } }),
        };
      }
      if (url.includes('push2his.eastmoney.com') && url.includes('secid=102.CL00Y')) {
        return {
          ok: true,
          status: 200,
          body: JSON.stringify({ data: { klines: [
            '2026-11-20 14:00,83.05,83.07,83.10,82.99,120,0.0',
            '2026-11-20 15:00,83.07,83.01,83.20,82.98,98,0.0',
          ] } }),
        };
      }
      if (url.includes('push2his.eastmoney.com') && url.includes('secid=101.GC00Y')) {
        return {
          ok: true,
          status: 200,
          body: JSON.stringify({ data: { klines: [
            '2026-11-19,3730.3,3627.9,3759.5,3620.6,199890,0.0',
            '2026-11-20,3633.8,3526.2,3638.1,3518.5,240473,0.0',
          ] } }),
        };
      }
      throw new Error('未预期的 URL ' + url);
    },
  },
};

const M = PROVIDERS.metal;

/* --------------------------------------------------------- 标的目录 */

test('目录/8 个品种与默认自选', () => {
  return {
    pass: METALS.length === 8 && METAL_DEFAULT_WATCH.length === 8
      && METAL_DEFAULT_WATCH.includes('GC00Y.MT') && METAL_DEFAULT_WATCH.includes('XAU.MT')
      && METAL_DEFAULT_WATCH.includes('CL.MT') && METAL_DEFAULT_WATCH.includes('OIL.MT')
      && METAL_DEFAULT_WATCH.includes('USOIL.MT'),
    info: METALS.map((m) => m.name).join('/'),
  };
});

test('目录/后缀识别与互转', () => {
  return {
    pass: isMetalSymbol('GC00Y.MT') && isMetalSymbol('xau.mt')
      && !isMetalSymbol('600519.SH') && !isMetalSymbol('BTCUSDT.P')
      && metalCodeOf('GC00Y.MT') === 'GC00Y' && metalCodeOf('XAU.MT') === 'XAU'
      && metalSecidOf('XAU.MT') === '' && metalSinaOf('XAU.MT') === 'XAU'
      && metalSecidOf('GC00Y.MT') === '101.GC00Y',
    info: `${metalCodeOf('GC00Y.MT')} / ${metalSinaOf('XAU.MT')}`,
  };
});

test('目录/中文名与展示名', () => {
  return {
    pass: metalNameOf('GC00Y.MT') === 'COMEX黄金'
      && metalDisplayOf('GC00Y.MT') === '黄金'
      && metalDisplayOf('XAU.MT') === '伦敦金'
      && metalOf('SI00Y.MT').digits === 3,
    info: `${metalDisplayOf('GC00Y.MT')} / ${metalDisplayOf('XAG.MT')}`,
  };
});

test('路由/贵金属走 metal provider，不认作股票', () => {
  return {
    pass: providerIdOf('GC00Y.MT', 'okx') === 'metal'
      && marketTagOf('XAU.MT') === '贵金属'
      && !isStockSymbol('GC00Y.MT'),
    info: `${providerIdOf('XAU.MT', 'gate')} / ${marketTagOf('XAU.MT')}`,
  };
});

test('周期/现货只有日线以上，期货全周期', () => {
  return {
    pass: metalSupportsInterval('XAU.MT', '1d') && metalSupportsInterval('XAU.MT', '1w')
      && !metalSupportsInterval('XAU.MT', '5m') && !metalSupportsInterval('XAU.MT', '1h')
      && metalSupportsInterval('GC00Y.MT', '5m') && metalSupportsInterval('GC00Y.MT', '1h'),
    info: 'XAU 1d ✓ / XAU 5m ✗ / GC 5m ✓',
  };
});

/* --------------------------------------------------------- 解析 */

test('解析/新浪日线 JSONP → 北京 00:00 的秒级时间', () => {
  const bars = parseSinaMetalDaily(SINA_DAILY);
  const first = bars[0] && new Date(bars[0].t * 1000).toISOString();
  return {
    pass: bars.length === 3 && bars[0].c === 3625.01 && bars[2].c === 3640
      && first === '2026-11-17T16:00:00.000Z',
    info: `${bars.length} 根，首根 ${first}`,
  };
});

test('解析/日线聚合周月线（t 取桶内最后一根）', () => {
  const bars = parseSinaMetalDaily(SINA_DAILY);
  const w = aggregateMetalDaily(bars, '1w');
  const m = aggregateMetalDaily(bars, '1M');
  return {
    pass: w.length === 2 && w[0].h === 3758.42 && w[0].l === 3517.33
      && m.length === 1 && m[0].c === 3640 && m[0].t === bars[2].t,
    info: `周 ${w.length} 根 / 月 ${m.length} 根`,
  };
});

test('解析/新浪实时报价：现价与昨收', () => {
  const q = parseSinaMetalQuote('var hq_str_hf_XAU="3518.62,3625.010,3518.62,3518.97,3636.63,3517.00,13:13:00,3625.01,3628.88";', 'XAU.MT');
  return {
    pass: q && q.symbol === 'XAU.MT' && q.price === 3518.62
      && Math.abs(q.changePct - (3518.62 / 3625.01 - 1) * 100) < 1e-6,
    info: q ? `${q.price} ${q.changePct.toFixed(2)}%` : '空',
  };
});

/* --------------------------------------------------------- provider */

await atest('provider/期货 klines 走东财 101，字段顺序开收高低', async () => {
  urls.length = 0;
  const bars = await M.klines('GC00Y.MT', '1d', 10);
  const u = urls[0] || '';
  return {
    pass: u.includes('secid=101.GC00Y') && u.includes('klt=101') && u.includes('fqt=0')
      && bars.length === 2 && bars[1].o === 3633.8 && bars[1].c === 3526.2
      && bars[1].h === 3638.1 && bars[1].l === 3518.5,
    info: `${bars.length} 根，末根 ${bars[1] && bars[1].c}`,
  };
});

await atest('provider/现货 klines 走新浪日线，分钟线被挡掉', async () => {
  urls.length = 0;
  const bars = await M.klines('XAU.MT', '1d', 2);
  let blocked = false;
  try { await M.klines('XAU.MT', '5m', 2); } catch { blocked = true; }
  const u = urls[0] || '';
  return {
    pass: u.includes('GlobalFuturesService.getGlobalFuturesDailyKLine?symbol=XAU')
      && bars.length === 2 && bars[1].c === 3640 && blocked,
    info: `${bars.length} 根，分钟线已拦截=${blocked}`,
  };
});

await atest('provider/WTI 原油走东财 102.CL00Y，支持小时/分钟线', async () => {
  urls.length = 0;
  const bars = await M.klines('CL.MT', '1h', 100);
  const u = urls[0] || '';
  return {
    pass: u.includes('secid=102.CL00Y') && u.includes('klt=60') && u.includes('fqt=0')
      && bars.length === 2 && bars[1].c === 83.01 && bars[1].o === 83.07
      && metalSupportsInterval('CL.MT', '5m') && metalSupportsInterval('CL.MT', '1m'),
    info: `${bars.length} 根，klt=60，末值 ${bars[1] && bars[1].c}`,
  };
});

await atest('provider/WTI 现货（长历史）走新浪 CL，只开放日线及以上', async () => {
  urls.length = 0;
  const bars = await M.klines('USOIL.MT', '1d', 3);
  const u = urls[0] || '';
  let blocked = false;
  try { await M.klines('USOIL.MT', '1h', 2); } catch { blocked = true; }
  return {
    pass: u.includes('getGlobalFuturesDailyKLine?symbol=CL') && bars.length === 3
      && metalSupportsInterval('USOIL.MT', '1d') && !metalSupportsInterval('USOIL.MT', '1h') && blocked,
    info: `${bars.length} 根，首根 ${bars[0] && bars[0].c}，分钟线已拦截=${blocked}`,
  };
});

await atest('搜索/「原油」「WTI」同时命中期货与现货，期货标签是 NYMEX', async () => {
  const byName = searchMetals('原油');
  const syms = byName.map((x) => x.symbol);
  const fut = byName.find((x) => x.symbol === 'CL.MT');
  const spot = byName.find((x) => x.symbol === 'USOIL.MT');
  const byAlias = searchMetals('usoil').map((x) => x.symbol);
  return {
    pass: syms.includes('CL.MT') && syms.includes('USOIL.MT')
      && fut && fut.quote === 'NYMEX' && spot && spot.quote === '现货'
      && byAlias.length === 1 && byAlias[0] === 'USOIL.MT',
    info: `${byName.map((x) => `${x.symbol}(${x.quote})`).join(' ')} · usoil→${byAlias.join(',')}`,
  };
});

await atest('provider/tickers 期货走东财、现货走新浪', async () => {
  urls.length = 0;
  const rows = await M.tickers(['GC00Y.MT', 'SI00Y.MT', 'HG00Y.MT', 'XAU.MT', 'XAG.MT', 'CL.MT', 'OIL.MT']);
  const em = rows.filter((r) => ['GC00Y.MT', 'SI00Y.MT', 'HG00Y.MT', 'CL.MT'].includes(r.symbol));
  const sina = rows.filter((r) => ['XAU.MT', 'XAG.MT', 'OIL.MT'].includes(r.symbol));
  const xau = sina.find((r) => r.symbol === 'XAU.MT');
  return {
    pass: em.length === 3 && sina.length === 3
      && em[0].price === 3526.3 && em[0].changePct === -4.32
      && em.some((r) => r.symbol === 'CL.MT' && r.price === 83.01 && r.changePct === 0.69)
      && xau && xau.price === 3518.62
      && sina.some((r) => r.symbol === 'OIL.MT' && r.price === 92.485)
      && urls.some((u) => u.includes('ulist.np/get')) && urls.some((u) => u.includes('hf_XAU')),
    info: `东财 ${em.length} / 新浪 ${sina.length}`,
  };
});

await atest('搜索/中文、拼音、代码都能命中贵金属', async () => {
  const gold = searchMetals('黄金').map((x) => x.symbol);
  const py = searchMetals('hj').map((x) => x.symbol);
  const byCode = searchMetals('xau').map((x) => x.symbol);
  return {
    pass: gold.includes('GC00Y.MT') && gold.includes('XAU.MT')
      && py.includes('XAU.MT') && byCode[0] === 'XAU.MT'
      && searchMetals('原油').length === 3
      && searchMetals('原油').some((x) => x.symbol === 'USOIL.MT')
      && searchMetals('wti')[0].symbol === 'CL.MT'
      && searchMetals('').length === METALS.length,
    info: `黄金 ${gold.join(',')} / hj ${py.join(',')}`,
  };
});

await atest('搜索/指数市场搜索框里能找到贵金属', async () => {
  const rows = await searchSymbols('黄金', 'eastmoney', 'idx');
  const syms = rows.map((x) => x.symbol);
  return {
    pass: syms.includes('GC00Y.MT') && syms.includes('XAU.MT'),
    info: syms.slice(0, 4).join(' / '),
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
