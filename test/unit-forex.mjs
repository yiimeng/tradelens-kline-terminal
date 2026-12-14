/* 外汇市场：品种表、secid、两个数据源的字段序、节点注册、图表接入。
 *
 * 口径（2026-11-08 实测）：
 *   · 东财外汇 119.* 145 个 + 133.*（离岸人民币）20 个 = 165 个
 *   · 东财 K 线字段：日期,开,收,高,低,量,额,振幅（与股票同形，fqt 固定 0）
 *   · 新浪日线字段：日期,开,低,高,收 —— 顺序不同，混用会把高低画反
 *   · 两者时间都是北京时间字符串，减 8 小时转 UTC 秒
 *
 * 跑法：node test/unit-forex.mjs
 */
import {
  FOREX_PAIRS, FOREX_DEFAULT_WATCH, FOREX_INTERVALS, FOREX_SINA_INTERVALS,
  FOREX_DIGITS, isForexSymbol, fxCodeOf, fxSymbolOf, fxSecidOf, fxNameOf,
  fxDisplayCode, fxTimeSec, parseEmForexLine, parseSinaForexDay,
  normalizeForexQuery, searchForexPairs,
} from '../src/js/forex.js';
import {
  PROVIDERS, STOCK_MARKETS, marketTagOf, providerIdOf, stockSupportsInterval,
  exchangeOf, exchangeLabel, sessionExchangeOf, _aggregateBars,
} from '../src/js/feed.js';
import { FX_NODES, fxNodesOf, fxNodeById } from '../src/js/nodes.js';
import {
  FX_PAIRS as MOBILE_PAIRS, matchForex, aggregateFx,
  parseSinaForexDay as mobileParseSina, fxTimeSec as mobileTimeSec,
} from '../mobile/js/forex.js';

const R = [];
const test = (name, fn) => R.push({ name, fn });
const near = (a, b) => Math.abs(a - b) < 1e-9;

/* ------------------------------------------------------------ 品种表 / 代码 */
test('品种表：165 个、119=145 / 133=20、代码不重复', () => {
  const m119 = FOREX_PAIRS.filter((p) => p.market === 119).length;
  const m133 = FOREX_PAIRS.filter((p) => p.market === 133).length;
  const uniq = new Set(FOREX_PAIRS.map((p) => p.code)).size;
  return {
    pass: FOREX_PAIRS.length === 165 && m119 === 145 && m133 === 20 && uniq === 165,
    info: `total=${FOREX_PAIRS.length} 119=${m119} 133=${m133} uniq=${uniq}`,
  };
});

test('secid：EURUSD→119 / USDCNH→133 / 表外按 CNH 兜底', () => {
  return {
    pass: fxSecidOf('EURUSD.FX') === '119.EURUSD'
      && fxSecidOf('USDCNH.FX') === '133.USDCNH'
      && fxSecidOf('XAUUSD.FX') === '119.XAUUSD'
      && fxSecidOf('XYZCNH.FX') === '133.XYZCNH',
    info: ['EURUSD.FX', 'USDCNH.FX', 'XAUUSD.FX', 'XYZCNH.FX'].map(fxSecidOf).join(' / '),
  };
});

test('符号与显示：.FX 后缀、EUR/USD 写法、中文名', () => {
  return {
    pass: isForexSymbol('EURUSD.FX') && !isForexSymbol('AAPL.US')
      && fxCodeOf('eurusd.fx') === 'EURUSD' && fxSymbolOf('USDJPY') === 'USDJPY.FX'
      && fxDisplayCode('EURUSD') === 'EUR/USD'
      && fxNameOf('EURUSD') === '欧元兑美元'
      && fxNameOf('XAUUSD') === '黄金兑美元'
      && FOREX_DIGITS === 4,
    info: `${fxSymbolOf('USDJPY')} → ${fxDisplayCode('USDJPY')} / ${fxNameOf('EURUSD')}`,
  };
});

test('查询归一：EUR/USD、eur-usd、EURUSD.FX 都归成 EURUSD', () => {
  return {
    pass: ['EUR/USD', 'eur-usd', 'EURUSD.FX', 'eur usd']
      .every((q) => normalizeForexQuery(q) === 'EURUSD'),
    info: ['EUR/USD', 'eur-usd', 'EURUSD.FX', 'eur usd'].map(normalizeForexQuery).join(','),
  };
});

test('搜索：中文名 / 代码 / 斜杠写法都能命中，空查询给默认自选', () => {
  const cn = searchForexPairs('欧元').map((x) => x.code);
  const code = searchForexPairs('USDCNH').map((x) => x.code);
  const slash = searchForexPairs('EUR/USD').map((x) => x.code);
  const empty = searchForexPairs('');
  return {
    pass: cn.includes('EURUSD') && code[0] === 'USDCNH' && slash.includes('EURUSD')
      && empty.length === FOREX_DEFAULT_WATCH.length
      && empty.every((x) => x.secid && x.name),
    info: `欧元→${cn.slice(0, 3)} / USDCNH→${code[0]} / 默认${empty.length}个`,
  };
});

/* ---------------------------------------------------------------- 时间与行解析 */
test('北京时间字符串 → UTC 秒（日线落北京 00:00 = UTC 前一日 16:00）', () => {
  const day = fxTimeSec('2026-11-06');
  const min = fxTimeSec('2026-11-06 05:59');
  const expectDay = Date.UTC(2026, 10, 5, 16, 0) / 1000;
  const expectMin = Date.UTC(2026, 10, 5, 21, 59) / 1000;
  return {
    pass: day === expectDay && min === expectMin && Number.isNaN(fxTimeSec('bad')),
    info: `day=${day} min=${min}`,
  };
});

test('东财行：开,收,高,低 顺序 + 影线不越实体', () => {
  const b = parseEmForexLine('2026-11-06,1.1219,1.1140,1.1236,1.1131,0,0.0000,0.94');
  const bad = parseEmForexLine('2026-11-06,1.1219,1.1140,1.1000,1.2000,0,0,0');
  return {
    pass: b && near(b.o, 1.1219) && near(b.c, 1.1140) && near(b.h, 1.1236) && near(b.l, 1.1131)
      && bad.h >= Math.max(bad.o, bad.c) && bad.l <= Math.min(bad.o, bad.c)
      && parseEmForexLine('x,1,1,1,1') === null,
    info: b ? `o=${b.o} c=${b.c} h=${b.h} l=${b.l}` : 'null',
  };
});

test('新浪日线：开,低,高,收 顺序，行以 | 分隔（与东财不同）', () => {
  const text = '/*<script>location.href=\'//sina.com\';</script>*/\n'
    + 'var _d("2026-11-05,1.12270,1.12020,1.12680,1.12180,|'
    + '2026-11-06,1.12170,1.11300,1.12340,1.11430,");';
  const bars = parseSinaForexDay(text);
  const b = bars[bars.length - 1];
  return {
    pass: bars.length === 2 && near(b.o, 1.1217) && near(b.l, 1.1130)
      && near(b.h, 1.1234) && near(b.c, 1.1143) && b.t > bars[0].t
      && parseSinaForexDay('var _d("");').length === 0,
    info: bars.length ? `${bars.length}根 o=${b.o} l=${b.l} h=${b.h} c=${b.c}` : 'null',
  };
});

test('日线聚合周/月：同一周合成一根，OHLC 取区间极值', () => {
  const daily = [
    { t: fxTimeSec('2026-11-02'), o: 1.10, h: 1.12, l: 1.09, c: 1.11, v: 1 },
    { t: fxTimeSec('2026-11-03'), o: 1.11, h: 1.15, l: 1.10, c: 1.14, v: 2 },
    { t: fxTimeSec('2026-11-06'), o: 1.14, h: 1.16, l: 1.12, c: 1.13, v: 3 },
  ];
  const week = _aggregateBars(daily, '1w');
  const month = _aggregateBars(daily, '1M');
  return {
    pass: week.length === 1 && month.length === 1
      && near(week[0].o, 1.10) && near(week[0].h, 1.16)
      && near(week[0].l, 1.09) && near(week[0].c, 1.13)
      && week[0].t === daily[2].t && near(week[0].v, 6),
    info: `week ${week.length}根 month ${month.length}根`,
  };
});

/* ---------------------------------------------------------------- 接入一致性 */
test('provider 注册：两个节点、全周期、轮询无 WS', () => {
  const a = PROVIDERS.forex;
  const b = PROVIDERS.forexsina;
  return {
    pass: Boolean(a && b) && a.id === 'forex' && b.id === 'forexsina'
      && a.isStock === true && a.isForex === true
      && a.intervals.length === 8 && a.intervals.join() === FOREX_INTERVALS.join()
      && b.intervals.join() === FOREX_INTERVALS.join()
      && FOREX_SINA_INTERVALS.join() === '1d,1w,1M'
      && a.wsUrl() === null && typeof b.klines === 'function'
      && typeof a.tickers === 'function' && typeof a.search === 'function',
    info: `${a && a.id} / ${b && b.id} · ${a && a.intervals.join(',')}`,
  };
});

test('符号分流：providerIdOf / marketTagOf / 周期 / 交易所标签', () => {
  return {
    pass: providerIdOf('EURUSD.FX') === 'forex'
      && providerIdOf('AAPL.US') === 'eastmoney'
      && marketTagOf('EURUSD.FX') === '外汇'
      && stockSupportsInterval('EURUSD.FX', '1m') === true
      && stockSupportsInterval('EURUSD.FX', '4h') === false
      && exchangeOf('EURUSD.FX') === 'FOREX'
      && exchangeLabel('EURUSD.FX') === '外汇'
      && sessionExchangeOf('EURUSD.FX') === 'FOREX',
    info: `provider=${providerIdOf('EURUSD.FX')} tag=${marketTagOf('EURUSD.FX')} ex=${exchangeLabel('EURUSD.FX')}`,
  };
});

test('默认自选与周期：10 个货币对都带 .FX，默认 1d', () => {
  const watch = STOCK_MARKETS.fx.watch;
  return {
    pass: watch.length === FOREX_DEFAULT_WATCH.length
      && watch.every(([s, n]) => isForexSymbol(s) && n)
      && watch[0][0] === 'EURUSD.FX'
      && watch.some(([s]) => s === 'USDCNH.FX'),
    info: watch.map(([s]) => s).join(','),
  };
});

test('节点清单：境内两家 + 雅虎，探活标的与周期齐备', () => {
  return {
    pass: FX_NODES.length === 3 && fxNodesOf('fx').length === 3
      && fxNodesOf('us').length === 0
      && fxNodeById('forex').probeSymbols.fx === 'EURUSD.FX'
      && fxNodeById('forexsina').probeTf === '1d'
      && fxNodeById('yahoofx').probeSymbols.fx === 'EURUSD.FX'
      && FX_NODES.filter((n) => n.region === '境内').length === 2,
    info: FX_NODES.map((n) => `${n.id}@${n.host}`).join(' / '),
  };
});

/* ---------------------------------------------------------------- 移动端同源 */
test('移动端：品种表同源、解析与聚合结果一致', () => {
  const daily = [
    { t: mobileTimeSec('2026-11-02'), o: 1.10, h: 1.12, l: 1.09, c: 1.11, v: 1 },
    { t: mobileTimeSec('2026-11-03'), o: 1.11, h: 1.15, l: 1.10, c: 1.14, v: 2 },
  ];
  const text = 'var _d("2026-11-06,1.12170,1.11300,1.12340,1.11430,");';
  const a = parseSinaForexDay(text)[0];
  const b = mobileParseSina(text)[0];
  const week = aggregateFx(daily, '1w');
  const hits = matchForex('欧元').map((r) => r[0]);
  return {
    pass: MOBILE_PAIRS.length === FOREX_PAIRS.length
      && mobileTimeSec('2026-11-06') === fxTimeSec('2026-11-06')
      && a && b && near(a.o, b.o) && near(a.l, b.l) && near(a.h, b.h) && near(a.c, b.c)
      && week.length === 1 && near(week[0].h, 1.15)
      && hits.includes('EURUSD'),
    info: `mobile ${MOBILE_PAIRS.length} 品种 / 欧元命中 ${hits.length} 个`,
  };
});

/* ---------------------------------------------------------------- 网络桩回归
 * 用假的 window.native.apiGet 顶掉主进程 IPC，单测不依赖外网。
 * 覆盖「请求怎么发 / 返回怎么解析」——纯解析单测最容易漏掉的正是这一层：
 * 上一轮 15 套件 + 26 单测全绿，照样放过了分钟线 end 把数据截断一天。
 */
async function withNative(handler, fn) {
  const prev = globalThis.window;
  globalThis.window = { native: { apiGet: handler } };
  try { return await fn(); }
  finally {
    if (prev === undefined) delete globalThis.window;
    else globalThis.window = prev;
  }
}
const fxJson = (klines) => ({ ok: true, status: 200, body: JSON.stringify({ data: { klines } }) });

test('P0 分钟线不把 endTime 发给上游，只做本地截断', async () => {
  const urls = [];
  const rows = [
    '2026-11-09 06:00,1.1140,1.1141,1.1142,1.1139,0,0,0',
    '2026-11-09 07:00,1.1141,1.1142,1.1143,1.1140,0,0,0',
    '2026-11-09 09:00,1.1142,1.1143,1.1144,1.1141,0,0,0', // 未来占位，应被截掉
  ];
  const now = Date.UTC(2026, 10, 8, 23, 45) / 1000;        // 北京 11-09 07:45
  let bars = [];
  await withNative(async (u) => { urls.push(u); return fxJson(rows); }, async () => {
    bars = await PROVIDERS.forex.klines('EURUSD.FX', '1h', 2000, now);
  });
  const u = urls[0] || '';
  return {
    pass: u.includes('klt=60') && u.includes('end=20500101')
      && bars.length === 2 && bars.every((b) => b.t <= now),
    info: `${(u.match(/end=\d+/) || [''])[0]} 保留 ${bars.length}/3 根`,
  };
});

test('P0 日线仍用 end=yyyymmdd 翻页（不被上面的规则误伤）', async () => {
  const urls = [];
  const rows = ['2009-12-31,1.4360,1.4400,1.4440,1.4270,0,0,0'];
  await withNative(async (u) => { urls.push(u); return fxJson(rows); }, async () => {
    await PROVIDERS.forex.klines('EURUSD.FX', '1d', 5, Date.UTC(2010, 0, 1) / 1000);
  });
  const u = urls[0] || '';
  return {
    pass: u.includes('klt=101') && u.includes('end=20100101'),
    info: (u.match(/end=\d+/) || [''])[0],
  };
});

test('P1 新浪节点 invalidate() 后重新拉日线（刷新不再吃 6h 缓存）', async () => {
  let calls = 0;
  const sina = 'var _d("2026-11-06,1.1217,1.1130,1.1234,1.1143,");';
  await withNative(async () => { calls += 1; return { ok: true, status: 200, body: sina }; }, async () => {
    await PROVIDERS.forexsina.klines('EURUSD.FX', '1d', 5, null);
    await PROVIDERS.forexsina.klines('EURUSD.FX', '1d', 5, null);   // 命中缓存
    PROVIDERS.forexsina.invalidate();
    await PROVIDERS.forexsina.klines('EURUSD.FX', '1d', 5, null);   // 重新取
  });
  return {
    pass: typeof PROVIDERS.forexsina.invalidate === 'function' && calls === 2,
    info: `取数 ${calls} 次（期望 2）`,
  };
});

test('P2 新浪报价缺品种时由东财补齐，且不覆盖已有报价', async () => {
  const em = JSON.stringify({ data: { diff: [
    { f2: 1.1140, f3: -0.7, f12: 'EURUSD', f14: '欧元兑美元' },
    { f2: 6.6738, f3: 0.13, f12: 'USDCNH', f14: '美元兑离岸人民币' },
  ] } });
  const sina = 'var hq_str_fx_seurusd="05:59,1.1143,1.1145,1.1143,104,1.1217,'
    + '1.1234,1.1130,1.1143,中文,-0.67,-0.0075,0.009,,1.20,1.11,,2026-11-07";\n';
  let rows = [];
  await withNative(async (u) => ({ ok: true, status: 200,
    body: u.includes('hq.sinajs.cn') ? sina : em }), async () => {
    rows = await PROVIDERS.forexsina.tickers(['EURUSD.FX', 'USDCNH.FX']);
  });
  const a = rows.find((r) => r.symbol === 'EURUSD.FX');
  const b = rows.find((r) => r.symbol === 'USDCNH.FX');
  return {
    pass: rows.length === 2 && a && near(a.price, 1.1143) && b && near(b.price, 6.6738),
    info: rows.map((r) => `${r.symbol}=${r.price}`).join(','),
  };
});

test('P2 涨跌幅缺失留 null，不伪装成 0%', async () => {
  const em = JSON.stringify({ data: { diff: [{ f2: 1.114, f12: 'EURUSD', f14: '欧元兑美元' }] } });
  let rows = [];
  await withNative(async () => ({ ok: true, status: 200, body: em }), async () => {
    rows = await PROVIDERS.forex.tickers(['EURUSD.FX']);
  });
  return {
    pass: rows.length === 1 && rows[0].changePct === null,
    info: `changePct=${rows[0] && rows[0].changePct}`,
  };
});

test('P2 JSONP 只取回调载荷，后面的引号内容不混入', () => {
  const text = 'var _d("2026-11-06,1.1217,1.1130,1.1234,1.1143,");\nvar _x="noise";';
  const a = parseSinaForexDay(text);
  const b = mobileParseSina(text);
  return {
    pass: a.length === 1 && b.length === 1 && near(a[0].c, 1.1143) && near(b[0].c, 1.1143),
    info: `桌面 ${a.length} 根 / 移动端 ${b.length} 根`,
  };
});

test('P1 移动端 .FX 归一与桌面一致', () => {
  const qs = ['EURUSD.FX', 'eurusd.fx', 'USDCNH.FX', 'EUR/USD'];
  const good = qs.every((q) => {
    const want = normalizeForexQuery(q);
    return matchForex(q, 5).some((r) => r[0] === want);
  });
  return { pass: good, info: qs.map((q) => `${q}→${normalizeForexQuery(q)}`).join(' ') };
});

/* ---------------------------------------------------------------- 汇总 */
const results = [];
for (const x of R) {
  try { results.push({ name: x.name, ...(await x.fn()) }); }
  catch (e) { results.push({ name: x.name, pass: false, info: String(e.message || e) }); }
}
const pass = results.filter((x) => x.pass).length;
const failed = results.filter((x) => !x.pass);
for (const f of failed) console.log(`FAIL ${f.name} | ${f.info}`);
for (const x of results) if (x.pass) console.log(`ok   ${x.name} | ${x.info}`);
console.log(`\ntotal ${results.length} pass ${pass} fail ${failed.length}`);
process.exit(failed.length ? 1 : 0);
