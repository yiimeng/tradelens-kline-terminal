/* 数据源节点单测：节点解析 + 节点清单 + 探活 + 已移除节点的回归守卫。
 *
 * 不联网：用 window.native.apiGet 的假实现喂固定报文。
 *
 * 跑法：node test/unit-nodes.mjs
 */
import { NODES, nodeById, friendlyReason, probeNode } from '../src/js/nodes.js';
import { PROVIDERS } from '../src/js/feed.js';

const R = [];
const test = async (name, fn) => {
  try {
    const r = await fn();
    R.push({ name, pass: !!r.pass, info: r.info || '' });
  } catch (e) {
    R.push({ name, pass: false, info: 'EXCEPTION: ' + e.message });
  }
};

/* ----------------------------------------------------------- 假网络 */

let reply = { ok: true, status: 200, body: '[]' };
const calls = [];
globalThis.window = {
  native: {
    apiGet: async (url) => {
      calls.push(url);
      if (typeof reply === 'function') return reply(url);
      return reply;
    },
  },
};

const json = (o) => ({ ok: true, status: 200, body: JSON.stringify(o) });


const tests = [];
const add = (n, f) => tests.push({ name: n, fn: f });

add('Binance US：与主站同构的数组要映射正确', async () => {
  reply = json([
    [1700000000000, '100.0', '101.5', '99.5', '101.0', '7.5', 0, '0', 10, '0', '0', '0'],
  ]);
  const bars = await PROVIDERS.binanceus.klines('BTCUSDT', '1h', 1);
  const b = bars[0];
  return {
    pass: bars.length === 1 && b.t === 1700000000 && b.o === 100 && b.h === 101.5 && b.l === 99.5 && b.c === 101 && b.v === 7.5,
    info: JSON.stringify(b),
  };
});

add('Binance US：没有 4h 之外的坑，周期表与主站一致', async () => {
  const iv = PROVIDERS.binanceus.intervals || [];
  return {
    pass: ['1m', '5m', '15m', '30m', '1h', '4h', '1d', '1w'].every((x) => iv.includes(x)),
    info: iv.join(','),
  };
});

add('节点清单里的 id 都能在 PROVIDERS 里找到（两边不许漂移）', async () => {
  const bad = NODES.filter((n) => !n.soon && !PROVIDERS[n.id]).map((n) => n.id);
  return { pass: bad.length === 0, info: bad.length ? `缺失：${bad.join(',')}` : `${NODES.length} 个节点全部对得上` };
});

add('friendlyReason：把底层报错翻译成人话', async () => {
  const cases = [
    ['您的IP未授权171.107.18.4，请前往该网址进行授权', '本机 IP 未授权'],
    ['HTTP 0 https://api.binance.us/api/v3/klines?x=1', '连不上（连接被阻断）'],
    ['超时 6000ms', '超时'],
    ['API key is required. Provide via X-API-Key header', '需要 API Key'],
    ['HTTP 422 https://query1.finance.yahoo.com/v8/finance/chart/AAPL?interval=5m', '区间超出保留期'],
  ];
  const got = cases.map(([m]) => friendlyReason(m));
  return { pass: got.every((g, i) => g === cases[i][1]), info: got.join(' | ') };
});

add('探活：拿到 1 根就算可用，并给出耗时', async () => {
  reply = json([[1700000000000, '100', '101', '99', '100.5', '3', 0, '0', 1, '0', '0', '0']]);
  const r = await probeNode(PROVIDERS.binancevision, 2000);
  return { pass: r.ok === true && Number.isFinite(r.ms), info: JSON.stringify(r) };
});

add('探活：上游挂住 → 超时返回，不能卡住菜单', async () => {
  reply = () => new Promise(() => {});
  const t0 = Date.now();
  const r = await probeNode(PROVIDERS.binancevision, 150);
  const ms = Date.now() - t0;
  return { pass: r.ok === false && /超时/.test(r.reason) && ms < 1200, info: `${r.reason} / ${ms}ms` };
});

add('探活：未接入的节点直接标不可用', async () => {
  const r = await probeNode(null, 100);
  return { pass: r.ok === false && r.reason === '未接入', info: r.reason };
});

/* ------------------------------------------------ Binance Vision（镜像） */

add('Binance Vision：走镜像域名，报文与主站同构', async () => {
  calls.length = 0;
  reply = json([[1700000000000, '100', '101', '99', '100.5', '3', 0, '0', 1, '0', '0', '0']]);
  const bars = await PROVIDERS.binancevision.klines('BTCUSDT', '1h', 1);
  const b = bars[0];
  return {
    pass: calls.length === 1 && /^https:\/\/data-api\.binance\.vision\/api\/v3\/klines/.test(calls[0])
      && b.t === 1700000000 && b.c === 100.5 && b.v === 3,
    info: `${calls[0] && calls[0].slice(0, 46)} · ${JSON.stringify(b)}`,
  };
});

add('Binance Vision：标的清单复用 ticker/price（含杠杆币过滤）', async () => {
  reply = json([
    { symbol: 'BTCUSDT', price: '1' },
    { symbol: 'ETHUSDT', price: '1' },
    { symbol: 'ETHUPUSDT', price: '1' },
    { symbol: 'BTCUSDC', price: '1' },
  ]);
  const list = await PROVIDERS.binancevision.symbols();
  // 不再只留 USDT：BTCUSDC 这类也要进清单（否则跨计价对搜不到），但 USDT 排前面、杠杆币要滤掉
  const syms = list.map((x) => x.symbol);
  const usdtFirst = list.slice(0, 2).every((x) => x.quote === 'USDT');
  return {
    pass: list.length === 3 && usdtFirst && syms.includes('BTCUSDC') && !syms.some((x) => /UPUSDT$/.test(x)),
    info: list.map((x) => `${x.symbol}(${x.quote})`).join(','),
  };
});

add('Binance Vision：WS 地址走 data-stream 镜像', async () => {
  const url = PROVIDERS.binancevision.wsUrl('BTCUSDT', '1h');
  return { pass: /data-stream\.binance\.vision/.test(url) && /btcusdt@kline_1h/.test(url), info: url };
});

add('已下线数据源不再出现在 PROVIDERS / NODES 里', async () => {
  const gone = ['hyperliquid', 'ccxt', 'cryptocompare', 'tickdb', 'aliyun'];
  const leftProviders = gone.filter((id) => PROVIDERS[id]);
  const leftNodes = gone.filter((id) => NODES.some((n) => n.id === id));
  return {
    pass: !leftProviders.length && !leftNodes.length,
    info: `provider=${leftProviders.join(',') || '无'} node=${leftNodes.join(',') || '无'}`,
  };
});

add('PulseData 已移除：PROVIDERS / NODES 里都不该再有它', async () => {
  return {
    pass: !PROVIDERS.pulsedata && !NODES.some((n) => n.id === 'pulsedata'),
    info: `节点 ${NODES.length} 个 · PROVIDERS ${Object.keys(PROVIDERS).length} 个`,
  };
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
