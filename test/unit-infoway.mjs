/* Infoway 适配层单测（不联网）
 *
 * 覆盖：符号/市场映射、周期映射、响应字段解析、错误分类、限频排队、
 * 密钥只进请求头不进 URL、缓存命中、经济数据目录。
 *
 * 跑法：node test/unit-infoway.mjs
 */
import {
  ifwCodeOf, ifwEndpointOf, ifwKlineType, ifwKlines, parseIfwKlines,
  classifyIfwRet, ifwErrorText, ifwPlanRps, IFW_PLANS, IFW_ECON,
  setInfowayKey, setInfowayPlan, __setInfowayTransport, __resetInfowayState,
  clearInfowayCache, InfowayError,
} from '../src/js/infoway.js';

const R = [];
const ok = (name, pass, info = '') => R.push({ name, pass: !!pass, info });

/* Node 里没有 localStorage：给一个最小实现，模块内部按需读写 */
const store = new Map();
globalThis.localStorage = {
  getItem: (k) => (store.has(k) ? store.get(k) : null),
  setItem: (k, v) => store.set(k, String(v)),
  removeItem: (k) => store.delete(k),
};

const throws = (fn, re) => {
  try { fn(); return false; } catch (e) { return re ? re.test(String(e.message)) : true; }
};

/* ------------------------------------------------------------ 代码映射 */

ok('加密：BTCUSDT 走 crypto 端点', (() => {
  const r = ifwCodeOf('BTCUSDT');
  return r.market === 'crypto' && r.code === 'BTCUSDT';
})());
ok('加密永续：BTCUSDT.P 保留后缀', ifwCodeOf('BTCUSDT.P').code === 'BTCUSDT.P');
ok('美股：AAPL.US 原样', ifwCodeOf('AAPL.US').code === 'AAPL.US');
ok('A股：600519.SH 原样', ifwCodeOf('600519.SH').code === '600519.SH');
ok('港股：700.HK 补足 5 位', ifwCodeOf('700.HK').code === '00700.HK');
ok('港股：00700.HK 不变', ifwCodeOf('00700.HK').code === '00700.HK');
ok('指数：SPX.IDX → US500（走 common）', (() => {
  const r = ifwCodeOf('SPX.IDX');
  return r.market === 'common' && r.code === 'US500';
})());
ok('指数：HSI.IDX → HSII', ifwCodeOf('HSI.IDX').code === 'HSII');
ok('指数：未知代码要报错，不能猜', throws(() => ifwCodeOf('FOO.IDX'), /没有对应的指数代码/));
ok('北交所：明确不支持', throws(() => ifwCodeOf('430047.BJ'), /北交所/));
ok('未知后缀：明确不支持，不当加密代码发出去', throws(() => ifwCodeOf('BTC.XX'), /不支持该代码后缀/));
ok('外汇：交给独立源', throws(() => ifwCodeOf('EURUSD.FX'), /外汇/));
ok('端点：stock / common / crypto 各一条',
  ifwEndpointOf('stock') === '/stock/v2/batch_kline'
  && ifwEndpointOf('common') === '/common/v2/batch_kline'
  && ifwEndpointOf('crypto') === '/crypto/v2/batch_kline');

/* ------------------------------------------------------------ 周期映射 */

ok('周期：1m→1 / 4h→7 / 1d→8 / 1w→9 / 1M→10 / 1Q→11',
  ifwKlineType('1m') === 1 && ifwKlineType('4h') === 7 && ifwKlineType('1d') === 8
  && ifwKlineType('1w') === 9 && ifwKlineType('1M') === 10 && ifwKlineType('1Q') === 11);
ok('周期：未支持的 3m 返回 0', ifwKlineType('3m') === 0);

/* ------------------------------------------------------------ 响应解析 */

const sample = {
  ret: 200,
  data: [{
    s: 'AAPL.US',
    respList: [
      { t: '1795582800', o: '353.475', h: '356.750', l: '345.130', c: '355.580', v: '52775187.000' },
      { t: '1795496400', o: '348.060', h: '354.400', l: '345.880', c: '354.070', v: '41270446.000' },
    ],
  }],
};
const bars = parseIfwKlines(sample, 'AAPL.US');
ok('解析：倒序响应转升序', bars.length === 2 && bars[0].t === 1795496400 && bars[1].t === 1795582800);
ok('解析：字符串字段转数字', bars[1].o === 353.475 && bars[1].h === 356.75 && bars[1].c === 355.58);
ok('解析：多标的时按 s 取自己那段', (() => {
  const multi = {
    ret: 200,
    data: [
      { s: 'MSFT.US', respList: [{ t: '1', o: '1', h: '1', l: '1', c: '1', v: '1' }] },
      { s: 'AAPL.US', respList: [{ t: '2', o: '2', h: '2', l: '2', c: '2', v: '2' }] },
    ],
  };
  const got = parseIfwKlines(multi, 'AAPL.US');
  return got.length === 1 && got[0].t === 2;
})());
ok('解析：脏数据（非数字）跳过', parseIfwKlines({
  data: [{ s: 'X', respList: [{ t: '1', o: 'a', h: '1', l: '1', c: '1' }, { t: '2', o: '1', h: '1', l: '1', c: '1' }] }],
}, 'X').length === 1);
ok('解析：同一秒重复只留最后一根', parseIfwKlines({
  data: [{ s: 'X', respList: [
    { t: '5', o: '1', h: '1', l: '1', c: '1' },
    { t: '5', o: '9', h: '9', l: '9', c: '9' },
  ] }],
}, 'X')[0].c === 9);

/* ------------------------------------------------------------ 错误分类 */

ok('错误：514→permission', classifyIfwRet(514) === 'permission');
ok('错误：508→symbol', classifyIfwRet(508) === 'symbol');
ok('错误：501→limit', classifyIfwRet(501) === 'limit');
ok('错误：502→quota', classifyIfwRet(502) === 'quota');
ok('错误：513→window', classifyIfwRet(513) === 'window');
ok('错误：HTTP 401→key（即使 body 是 HTML）', classifyIfwRet(500, 401) === 'key');
ok('错误：文案能落到人话', (() => {
  const e = new InfowayError(514, 'No permission：000001.SZ', 'permission');
  return /套餐/.test(ifwErrorText(e));
})());

/* -------------------------------------------------------------- 请求层 */

setInfowayKey('test-key-123');
setInfowayPlan('pro');   // 单测不要为了节流等 1 秒
__resetInfowayState();
clearInfowayCache();

let calls = [];
__setInfowayTransport(async (url, method, body, headers) => {
  calls.push({ url, method, body, headers });
  return { ok: true, status: 200, body: JSON.stringify(sample) };
});

const got = await ifwKlines('AAPL.US', '1d', 999, null);
ok('请求：POST + JSON body', calls.length === 1 && calls[0].method === 'POST' && /"klineType":8/.test(calls[0].body));
ok('请求：klineNum 被夹到 500', /"klineNum":500/.test(calls[0].body));
ok('请求：apiKey 只在请求头', calls[0].headers && calls[0].headers.apiKey === 'test-key-123'
  && !String(calls[0].url).includes('test-key-123'));
ok('请求：URL 不含密钥参数', !/[?&](apiKey|apikey|key)=/.test(calls[0].url));
ok('请求：返回 bars 已解析', got.length === 2 && got[1].c === 355.58);

const before = calls.length;
await ifwKlines('AAPL.US', '1d', 999, null);
ok('缓存：实时窗口 10s 内复用，不再发请求', calls.length === before);

/* 历史窗口要带 timestamp，并且第二次命中缓存 */
await ifwKlines('AAPL.US', '1d', 100, 1700000000);
const hist = calls[calls.length - 1];
ok('翻页：历史请求带 timestamp（秒）', /"timestamp":1700000000/.test(hist.body));
const nHist = calls.length;
await ifwKlines('AAPL.US', '1d', 100, 1700000000);
ok('缓存：历史窗口 30 分钟内复用', calls.length === nHist);

/* 业务错误：HTTP 200 + ret=514 也要抛 */
__setInfowayTransport(async () => ({
  ok: true, status: 200, body: JSON.stringify({ ret: 514, msg: 'No permission：000001.SZ' }),
}));
clearInfowayCache();
let err = null;
try { await ifwKlines('000001.SZ', '1d', 2, null); } catch (e) { err = e; }
ok('业务错误：ret=514 抛 permission', err && err.kind === 'permission' && /套餐/.test(ifwErrorText(err)));

/* 未配置 Key 时立刻报 key 错，且不发网络请求 */
setInfowayKey('');
const nNoKey = calls.length;
__setInfowayTransport(async () => { calls.push({}); return { ok: true, status: 200, body: '{}' }; });
let keyErr = null;
try { await ifwKlines('BTCUSDT', '1h', 2, null); } catch (e) { keyErr = e; }
ok('密钥：未配置时直接报 key 类错误', keyErr && keyErr.kind === 'key' && calls.length === nNoKey);

/* 限频：免费档两次请求之间至少 1 秒（允许 60ms 调度抖动） */
setInfowayKey('test-key-123');
setInfowayPlan('free');
__resetInfowayState();
clearInfowayCache();
let fake = 0;
__setInfowayTransport(async () => {
  fake += 1;
  return { ok: true, status: 200, body: JSON.stringify(sample) };
});
const t0 = Date.now();
await ifwKlines('AAPL.US', '1d', 2, null);
await ifwKlines('AAPL.US', '1d', 3, 1600000000);
const gap = Date.now() - t0;
ok('限频：免费档串行排队 ≥ 1 秒', gap >= 1000 && fake === 2, `${gap}ms / ${fake} calls`);
ok('限频：套餐 rps 生效', ifwPlanRps('free') === 1 && ifwPlanRps('pro') === 20 && Object.keys(IFW_PLANS).length === 4);

/* -------------------------------------------------------------- 经济数据 */

ok('经济数据：6 个宏观代理指标且不重复',
  IFW_ECON.length === 6 && new Set(IFW_ECON.map((x) => x.code)).size === 6);
ok('经济数据：包含美元指数 / VIX / 黄金',
  ['DXY', 'VIX', 'XAUUSD'].every((c) => IFW_ECON.some((x) => x.code === c)));

/* ---------------------------------------------------------------- 汇总 */

const fail = R.filter((x) => !x.pass);
for (const x of R) {
  if (!x.pass) console.log(`FAIL ${x.name}${x.info ? ` | ${x.info}` : ''}`);
}
console.log(`total ${R.length} pass ${R.length - fail.length} fail ${fail.length}`);
process.exit(fail.length ? 1 : 0);
