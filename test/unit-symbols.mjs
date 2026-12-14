/* 交易对解析与搜索单测：非 USDT 计价（ETHBTC 这类交叉盘）必须能被搜到。
 *
 * 不联网：用 window.native.apiGet 的假实现喂 ticker/price 报文。
 *
 * 跑法：node test/unit-symbols.mjs
 */
import { quoteOfSymbol, searchSymbols, PROVIDERS } from '../src/js/feed.js';

const R = [];
const test = async (name, fn) => {
  try {
    const r = await fn();
    R.push({ name, pass: !!r.pass, info: r.info || '' });
  } catch (e) {
    R.push({ name, pass: false, info: 'EXCEPTION: ' + e.message });
  }
};

/* ----------------------------------------------------------- 假环境 */

const store = new Map();
globalThis.localStorage = {
  getItem: (k) => (store.has(k) ? store.get(k) : null),
  setItem: (k, v) => store.set(k, String(v)),
  removeItem: (k) => store.delete(k),
};

const PRICES = [
  { symbol: 'BTCUSDT', price: '77000' },
  { symbol: 'ETHUSDT', price: '2600' },
  { symbol: 'ETHBTC', price: '0.0337' },
  { symbol: 'BNBBTC', price: '0.0091' },
  { symbol: 'ETHUSDC', price: '2601' },
  { symbol: 'BTCTRY', price: '2600000' },
  { symbol: 'ETHUPUSDT', price: '1' },          // 杠杆代币要过滤
].map((x) => x);

globalThis.window = {
  native: {
    apiGet: async (url) => {
      // 只关心 ticker/price；其它端点返回空数组
      if (/ticker\/price/.test(url)) return { ok: true, status: 200, body: JSON.stringify(PRICES) };
      return { ok: true, status: 200, body: '[]' };
    },
  },
};

const reset = () => store.clear();

/* ----------------------------------------------------------- 用例 */

const tests = [];
const add = (n, f) => tests.push({ name: n, fn: f });

add('quoteOfSymbol：长后缀优先，法币对也认', () => {
  const cases = [
    ['BTCUSDT', 'USDT'], ['ETHBTC', 'BTC'], ['BNBBTC', 'BTC'], ['ETHUSDC', 'USDC'],
    ['BTCTRY', 'TRY'], ['ETHFDUSDT', 'USDT'], ['BTC', null], ['', null],
  ];
  const got = cases.map(([s]) => quoteOfSymbol(s));
  const ok = got.every((g, i) => g === cases[i][1]);
  return { pass: ok, info: cases.map(([s], i) => `${s}→${got[i]}`).join(' ') };
});

add('标的清单：不再只留 USDT，但 USDT 排前面', async () => {
  reset();
  const list = await PROVIDERS.binance.symbols();
  const syms = list.map((x) => x.symbol);
  const hasCross = syms.includes('ETHBTC') && syms.includes('BNBBTC');
  const hasUsdc = syms.includes('ETHUSDC');
  const hasTry = syms.includes('BTCTRY');
  const noLeverage = !syms.includes('ETHUPUSDT');
  const firstUsdt = list.findIndex((x) => x.quote !== 'USDT');
  const usdtFirst = firstUsdt === -1 || list.slice(firstUsdt).every((x) => x.quote !== 'USDT');
  return {
    pass: hasCross && hasUsdc && hasTry && noLeverage && usdtFirst,
    info: `${syms.length} 个 · 交叉盘=${hasCross} · USDC 对=${hasUsdc} · 法币对=${hasTry} · 杠杆已滤=${noLeverage} · USDT优先=${usdtFirst}`,
  };
});

add('搜索：ETHBTC 能搜到，拆分后 base/quote 正确', async () => {
  reset();
  const rows = await searchSymbols('ETHBTC', 'binance');
  const hit = rows[0];
  return {
    pass: hit && hit.symbol === 'ETHBTC' && hit.base === 'ETH' && hit.quote === 'BTC',
    info: rows.slice(0, 3).map((x) => `${x.symbol}(${x.base}/${x.quote})`).join(' '),
  };
});

add('搜索：ETH/BTC 这种带分隔符的写法也能命中', async () => {
  reset();
  const a = await searchSymbols('ETH/BTC', 'binance');
  const b = await searchSymbols('eth-btc', 'binance');
  const c = await searchSymbols(' eth btc ', 'binance');
  const ok = [a, b, c].every((r) => r[0] && r[0].symbol === 'ETHBTC');
  return { pass: ok, info: [a, b, c].map((r) => r[0] && r[0].symbol).join(' ') };
});

add('搜索：空查询默认列 USDT 常用对（不被交叉盘刷屏）', async () => {
  reset();
  const rows = await searchSymbols('', 'binance');
  const allUsdt = rows.length > 0 && rows.every((x) => x.quote === 'USDT');
  return { pass: allUsdt, info: `${rows.length} 条 · 首条 ${rows[0] && rows[0].symbol}` };
});

add('搜索：没有 symbols() 的源（gate）用共享清单，不是空列表', async () => {
  reset();
  const rows = await searchSymbols('ETHBTC', 'gate');
  return { pass: rows.length > 0 && rows[0].symbol === 'ETHBTC', info: `${rows.length} 条 · ${rows[0] && rows[0].symbol}` };
});

/* ----------------------------------------------------------- 运行 */
for (const t of tests) {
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
