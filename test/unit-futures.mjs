/* 永续合约（币安 U 本位）单测：符号后缀、接口口径、搜索混排、报价分流。
 *
 * 背景：现货与合约在交易所侧同名（都是 BTCUSDT），内部用 `.P` 后缀区分
 * （BTCUSDT.P = BTCUSDT 永续，TradingView 的写法）。这里有两条铁律：
 *   · 发到交易所的请求必须剥掉 .P（fapi 不认这个后缀）
 *   · 返回给界面的报价必须带上 .P（否则 tickerMap 查不到价）
 *
 * 跑法：node test/unit-futures.mjs
 */
import {
  PROVIDERS, TickerService, searchSymbols, fetchRange,
  isFuturesSymbol, futSymbolOf, toFutSymbol, quoteOfSymbol,
  providerIdOf, marketTagOf, isStockSymbol, stockSupportsInterval, isStaleQuote,
} from '../src/js/feed.js';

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

/* --------------------------------------------------------- 假环境 */

const store = new Map();
globalThis.localStorage = {
  getItem: (k) => (store.has(k) ? store.get(k) : null),
  setItem: (k, v) => store.set(k, String(v)),
  removeItem: (k) => store.delete(k),
};

/** 从 ?symbols=["BTCUSDT",…] 里取回请求的交易对（URL 已编码） */
const askedSymbols = (url) => {
  const m = /[?&]symbols=([^&]*)/.exec(url);
  if (!m) return [];
  try { return JSON.parse(decodeURIComponent(m[1])); } catch { return []; }
};

const urls = [];
globalThis.window = {
  native: {
    apiGet: async (url) => {
      urls.push(url);
      if (url.includes('/fapi/v1/klines')) {
        return {
          ok: true,
          status: 200,
          body: JSON.stringify([
            [1763000000000, '100', '110', '99', '105', '1234', 0, 0, 0, 0, 0, 0],
            [1763003600000, '105', '112', '104', '111', '2345', 0, 0, 0, 0, 0, 0],
          ]),
        };
      }
      if (url.includes('/fapi/v1/ticker/24hr')) {
        const asked = askedSymbols(url);
        // 不带 symbols：全量清单（symbols() 用它，并按成交额排序）
        // 注意别把「单查 ?symbol=X」也算进来，那是对象不是数组
        if (!asked.length && !/[?&]symbol=/.test(url)) {
          return {
            ok: true,
            status: 200,
            body: JSON.stringify([
              { symbol: 'BTCUSDT', lastPrice: '60000', priceChangePercent: '1', quoteVolume: '900' },
              { symbol: 'ETHUSDT', lastPrice: '3000', priceChangePercent: '2', quoteVolume: '5000' },
              { symbol: 'BTCUSDC', lastPrice: '60000', priceChangePercent: '1', quoteVolume: '10' },
            ]),
          };
        }
        // 单查（?symbol=X）返回对象，不是数组
        const one = /[?&]symbol=([^&]+)/.exec(url);
        if (one && !asked.length) {
          const sym = decodeURIComponent(one[1]);
          if (sym === 'DEADUSDT') return { ok: false, status: 400, body: '{"code":-1121}' };
          return {
            ok: true,
            status: 200,
            body: JSON.stringify({ symbol: sym, lastPrice: '100', priceChangePercent: '1.5', quoteVolume: '1000' }),
          };
        }
        // 批次里混进下架合约：币安整批 400（单查才正常）
        if (asked.length > 1 && asked.includes('DEADUSDT')) {
          return { ok: false, status: 400, body: '{"code":-1121,"msg":"Invalid symbol."}' };
        }
        if (asked.length === 1 && asked[0] === 'DEADUSDT') {
          return { ok: false, status: 400, body: '{"code":-1121,"msg":"Invalid symbol."}' };
        }
        // 交易所只认裸符号：这里回显收到的 symbol，用来断言 .P 被剥掉了
        return {
          ok: true,
          status: 200,
          body: JSON.stringify(asked.map((s, i) => ({
            symbol: s, lastPrice: String(100 + i), priceChangePercent: '1.5', quoteVolume: '1000000',
          }))),
        };
      }
      if (url.includes('/fapi/v1/ticker/price')) {
        return {
          ok: true,
          status: 200,
          body: JSON.stringify([
            { symbol: 'BTCUSDT', price: '100' },
            { symbol: 'ETHUSDT', price: '10' },
            { symbol: 'BTCUSDC', price: '100' },
            { symbol: 'BTCUSDT_251226', price: '101' },   // 交割合约：不该出现在现货式清单里
          ]),
        };
      }
      if (url.includes('/api/v3/ticker/price')) {
        return {
          ok: true,
          status: 200,
          body: JSON.stringify([
            { symbol: 'BTCUSDT', price: '100' },
            { symbol: 'ETHUSDT', price: '10' },
            { symbol: 'SOLUSDT', price: '1' },
          ]),
        };
      }
      if (url.includes('/api/v3/ticker/24hr')) {
        const asked = askedSymbols(url);
        return {
          ok: true,
          status: 200,
          body: JSON.stringify(asked.map((s) => ({
            symbol: s, lastPrice: '100', priceChangePercent: '2', quoteVolume: '500',
          }))),
        };
      }
      throw new Error('未预期的 URL ' + url);
    },
  },
};

const FUT = PROVIDERS.binancefut;

/* --------------------------------------------------------- 符号 */

test('符号/后缀识别：BTCUSDT.P 是合约，BTCUSDT 不是', () => {
  return {
    pass: isFuturesSymbol('BTCUSDT.P')
      && isFuturesSymbol('btcusdt.p')
      && !isFuturesSymbol('BTCUSDT')
      && !isFuturesSymbol('600519.SH')
      && !isFuturesSymbol('EURUSD.FX'),
    info: 'BTCUSDT.P / BTCUSDT / 600519.SH / EURUSD.FX',
  };
});

test('符号/加后缀幂等，空值不产生 ".P"', () => {
  return {
    pass: toFutSymbol('BTCUSDT') === 'BTCUSDT.P'
      && toFutSymbol('btcusdt.p') === 'BTCUSDT.P'
      && toFutSymbol('') === '',
    info: `${toFutSymbol('BTCUSDT')} / ${toFutSymbol('btcusdt.p')} / "${toFutSymbol('')}"`,
  };
});

test('符号/剥后缀给交易所，大小写归一', () => {
  return { pass: futSymbolOf('btcusdt.p') === 'BTCUSDT' && futSymbolOf('ETHUSDT') === 'ETHUSDT', info: futSymbolOf('btcusdt.p') };
});

test('符号/quoteOfSymbol 不认 .P（避免把 BTCUSDT.P 当成交叉盘切片）', () => {
  return { pass: quoteOfSymbol('BTCUSDT.P') === null && quoteOfSymbol('BTCUSDT') === 'USDT', info: String(quoteOfSymbol('BTCUSDT.P')) };
});

test('路由/合约固定走 binancefut，与当前加密节点无关', () => {
  return {
    pass: providerIdOf('BTCUSDT.P', 'okx') === 'binancefut'
      && providerIdOf('BTCUSDT.P', 'gate') === 'binancefut'
      && providerIdOf('BTCUSDT', 'okx') === 'okx',
    info: `${providerIdOf('BTCUSDT.P', 'okx')} / ${providerIdOf('BTCUSDT', 'okx')}`,
  };
});

test('路由/合约不是股票，所有周期都放行', () => {
  return {
    pass: !isStockSymbol('BTCUSDT.P') && stockSupportsInterval('BTCUSDT.P', '5m') && marketTagOf('BTCUSDT.P') === '合约',
    info: `tag=${marketTagOf('BTCUSDT.P')}`,
  };
});

/* --------------------------------------------------------- 接口口径 */

await atest('接口/klines 打 fapi、剥掉 .P，endTime 走毫秒', async () => {
  urls.length = 0;
  // 走 fetchRange 才等同于真实链路（毫秒换算在那里）
  const bars = await fetchRange(FUT, 'binancefut', 'BTCUSDT.P', '1h', 1763000000, 1763003600);
  const u = urls[0] || '';
  return {
    pass: u.startsWith('https://fapi.binance.com/fapi/v1/klines?symbol=BTCUSDT&interval=1h')
      && u.includes('&endTime=1763003600000')
      && bars.length === 2 && bars[1].c === 111 && bars[0].t === 1763000000,
    info: u.slice(0, 110),
  };
});

await atest('接口/tickers 请求剥 .P，返回补回 .P', async () => {
  urls.length = 0;
  const rows = await FUT.tickers(['BTCUSDT.P', 'ETHUSDT.P']);
  const u = urls[0] || '';
  return {
    pass: u.includes('%5B%22BTCUSDT%22%2C%22ETHUSDT%22%5D')   // ["BTCUSDT","ETHUSDT"]
      && rows.map((r) => r.symbol).join(',') === 'BTCUSDT.P,ETHUSDT.P'
      && rows[0].price === 100 && rows[0].changePct === 1.5,
    info: rows.map((r) => r.symbol).join(','),
  };
});

await atest('接口/symbols 全是合约（.P）、带 kind 且按成交额排序', async () => {
  const list = await FUT.symbols();
  return {
    pass: list.length >= 2 && list.every((x) => x.symbol.endsWith('.P') && x.kind === 'fut')
      && list[0].symbol === 'ETHUSDT.P'          // 成交额 5000 > BTC 的 900
      && list.some((x) => x.symbol === 'BTCUSDT.P'),
    info: `${list.length} 条，首条 ${list[0] && list[0].symbol}`,
  };
});

test('接口/合约不做 WS（fstream 被墙时改走轮询）', () => {
  return { pass: FUT.wsUrl('BTCUSDT.P', '1h') === null && FUT.parse('{}') === null, info: 'wsUrl=null' };
});

test('状态/合约 24 小时连续交易，不按股市休市判 stale', () => {
  const now = 1763003600;
  const live = isStaleQuote('BTCUSDT.P', '1h', now - 2 * 3600, now);
  const stale = isStaleQuote('BTCUSDT.P', '1h', now - 5 * 3600, now);
  return { pass: live === false && stale === true, info: `2h=${live} 5h=${stale}` };
});

await atest('接口/批次里有下架合约时不影响其它合约报价', async () => {
  const rows = await FUT.tickers(['BTCUSDT.P', 'DEADUSDT.P']);
  return {
    pass: rows.length === 1 && rows[0].symbol === 'BTCUSDT.P',
    info: rows.map((r) => r.symbol).join(',') || '空',
  };
});

/* --------------------------------------------------------- 搜索混排 */

await atest('搜索/输入 BTC 时现货与合约相邻出现', async () => {
  const rows = await searchSymbols('BTC', 'binance', 'crypto');
  const syms = rows.map((x) => x.symbol);
  const i = syms.indexOf('BTCUSDT');
  return {
    pass: i >= 0 && syms[i + 1] === 'BTCUSDT.P' && rows[i + 1].kind === 'fut' && rows[i + 1].base === 'BTC',
    info: syms.slice(0, 6).join(' / '),
  };
});

await atest('搜索/空查询也带合约，且合约不会挤掉现货', async () => {
  const rows = await searchSymbols('', 'binance', 'crypto');
  const spot = rows.filter((x) => !isFuturesSymbol(x.symbol)).length;
  const fut = rows.filter((x) => isFuturesSymbol(x.symbol)).length;
  return { pass: spot >= 3 && fut >= 1 && rows.length <= 40, info: `现货 ${spot} / 合约 ${fut}` };
});

await atest('搜索/股票市场不掺合约', async () => {
  const rows = await searchSymbols('AAPL', 'eastmoney', 'us');
  return { pass: rows.every((x) => !isFuturesSymbol(x.symbol)), info: `${rows.length} 条` };
});

/* --------------------------------------------------------- 报价分流 */

await atest('报价/现货与合约分两批请求，各自用对源', async () => {
  urls.length = 0;
  let got = null;
  const svc = new TickerService('binance', ['BTCUSDT', 'BTCUSDT.P'], (rows) => { got = rows; });
  await svc.refresh();
  const spotReq = urls.filter((u) => u.includes('/api/v3/ticker/24hr'));
  const futReq = urls.filter((u) => u.includes('/fapi/v1/ticker/24hr'));
  return {
    pass: spotReq.length === 1 && futReq.length === 1
      && spotReq[0].includes('BTCUSDT') && futReq[0].includes('BTCUSDT')
      && got && got.length === 2
      && got.some((r) => r.symbol === 'BTCUSDT') && got.some((r) => r.symbol === 'BTCUSDT.P'),
    info: `spot ${spotReq.length} / fut ${futReq.length}，合并 ${got ? got.length : 0} 条`,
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
